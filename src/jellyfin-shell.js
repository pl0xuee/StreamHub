// The shell half of the Jellyfin integration: what jellyfin-web is told about us.
//
// Like enhance-youtube.js, this module runs in the main process but exports no behaviour of its
// own — what it produces is the *source* of a controller that is injected into the Jellyfin view.
// Unlike that one, it is not a cosmetic tweak layered onto someone else's page: it implements an
// extension point jellyfin-web already looks for.
//
// jellyfin-web checks `window.NativeShell` at startup and, if it finds one, folds the plugins it
// returns into its own plugin list and defers to its AppHost for device identity and capabilities.
// That contract exists precisely so a desktop shell can take playback away from the browser; the
// TV and Android webview clients use the same one. So we do not patch or fight the page — we
// answer the questions it was already going to ask, and in return we get all of Jellyfin's UI,
// library browsing and server management unchanged.
//
// Two things are won here, and they are the entire point of the feature:
//
//   * A media player plugin that ranks ahead of jellyfin-web's HTML5 player, so pressing play
//     hands the stream to mpv (via the preload bridge) instead of creating a <video>.
//   * A permissive device profile, so /Items/{id}/PlaybackInfo answers "Direct Play" rather than
//     spinning up a transcode. mpv can take the original file; saying so is what stops the
//     server re-encoding MKV/H.265/TrueHD/PGS for a decoder we are not using.
//
// This code is written from scratch against the documented interface. Jellyfin Desktop and
// jellyfin-web are GPL-2.0 and this repo is MIT: nothing may be copied from either, so what
// follows is our own implementation of the same contract, not an adaptation of theirs.
//
// The page has no IPC of its own. Everything native goes through `window.__streamhubJellyfin`,
// the object the Jellyfin preload puts there. **If that object is absent the script installs
// nothing at all** and jellyfin-web keeps its own HTML5 player — that is the fallback path for
// grid mode, for the setting being off, and for anything that goes wrong before us. Failing
// safe matters more than failing loudly here: a thrown exception during the page's bootstrap
// could take the whole client down, so nothing in the injected source is allowed to escape.
//
// Timing note for whoever wires the injection: jellyfin-web reads window.NativeShell while it
// boots, so the earlier this runs the better. It is a plain expression with no dependencies, so
// the preload can evaluate the same string at document-start; the dom-ready path only works
// because the guard below makes a second run a reconfiguration rather than a second install.

const APP_VERSION = require('../package.json').version;

// Where the preload parks the native bridge, and where we park ourselves. Both are read by the
// injected source only; nothing else in the app should reach for them by name.
const BRIDGE_KEY = '__streamhubJellyfin';
const SHELL_KEY = '__streamhubJellyfinShell';

// jellyfin-web picks a player by sorting the candidates on `priority` and taking the first that
// will accept the item, so a *lower* number wins. Its own HTML5 video player sits at 1; sitting
// below that is how we get asked first, and leaving it in the list is how playback still happens
// if we ever decline an item.
const PLAYER_PRIORITY = -1;

// One tick is 100ns. Jellyfin speaks ticks, mpv and the bridge speak seconds, jellyfin-web's
// player interface speaks milliseconds — all three conversions live in the injected source.
const TICKS_PER_SECOND = 10000000;

// The permissive direct-play profile, and the whole argument of this feature in one object.
//
// A device profile is a promise to the server about what this client can take. jellyfin-web's
// browser profile is an honest account of what Chromium will decode, which is why Jellyfin
// transcodes so much for it. Ours is an account of what mpv will decode, which is very nearly
// everything, so the sensible answer for the server is to send the file untouched.
//
// The bitrate ceilings are deliberately absurd: the stream is coming off the user's own server,
// usually over a LAN, and a low cap is itself a reason for the server to transcode. Codec lists
// are given per container rather than as one blanket entry because that is the shape the server
// matches against, and an entry with no VideoCodec/AudioCodec at all is read as "any", which
// some server versions treat more conservatively than an explicit list.
//
// Subtitles are where the profile earns its keep twice over. Text formats are advertised
// External so the server hands us a URL and mpv loads the real file — no burn-in, no re-encode
// of the video just to stamp words on it. Image formats (PGS, VOBSUB) are the case that forces
// browser clients to transcode the entire video, and are advertised Embed: leave them in the
// container and mpv will render them itself.
const DEVICE_PROFILE = {
  MaxStreamingBitrate: 1000000000,
  MaxStaticBitrate: 1000000000,
  MusicStreamingTranscodingBitrate: 1280000,
  DirectPlayProfiles: [
    {
      Type: 'Video',
      Container: 'mkv,mp4,m4v,mov,avi,ts,m2ts,mpegts,webm,flv,wmv,asf,mpg,mpeg,3gp,ogv',
      VideoCodec: 'h264,hevc,h265,vp8,vp9,av1,mpeg2video,mpeg4,vc1,theora,wmv3,msmpeg4v3',
      AudioCodec:
        'aac,ac3,eac3,dts,dca,truehd,mlp,flac,alac,mp3,mp2,opus,vorbis,pcm,pcm_s16le,pcm_s24le,' +
        'wmav2,wmapro',
    },
    {
      Type: 'Audio',
      Container: 'flac,alac,aac,m4a,mp3,ogg,oga,opus,wav,wma,ape,wv,dsf,dff,mka,aiff',
    },
  ],
  // Kept deliberately thin. These exist so a genuinely exotic file still plays rather than
  // failing outright; every profile above should beat them to it. Remuxing to Matroska rather
  // than HLS keeps the server's work to a copy where it can manage one.
  TranscodingProfiles: [
    {
      Type: 'Video',
      Container: 'mkv',
      Protocol: 'http',
      VideoCodec: 'h264,hevc',
      AudioCodec: 'aac,ac3,eac3,mp3,flac,opus',
      Context: 'Streaming',
      CopyTimestamps: true,
      MaxAudioChannels: '8',
    },
    {
      Type: 'Audio',
      Container: 'mp3',
      Protocol: 'http',
      AudioCodec: 'mp3',
      Context: 'Streaming',
      MaxAudioChannels: '2',
    },
  ],
  // Nothing to say. An empty list is "no constraints"; entries here are how a client asks the
  // server to re-encode things it cannot handle, and we can handle them.
  ContainerProfiles: [],
  CodecProfiles: [],
  SubtitleProfiles: [
    { Format: 'srt', Method: 'External' },
    { Format: 'subrip', Method: 'External' },
    { Format: 'ass', Method: 'External' },
    { Format: 'ssa', Method: 'External' },
    { Format: 'vtt', Method: 'External' },
    { Format: 'webvtt', Method: 'External' },
    { Format: 'sub', Method: 'External' },
    { Format: 'idx', Method: 'External' },
    { Format: 'smi', Method: 'External' },
    { Format: 'ttml', Method: 'External' },
    { Format: 'srt', Method: 'Embed' },
    { Format: 'subrip', Method: 'Embed' },
    { Format: 'ass', Method: 'Embed' },
    { Format: 'ssa', Method: 'Embed' },
    { Format: 'mov_text', Method: 'Embed' },
    { Format: 'dvbsub', Method: 'Embed' },
    { Format: 'dvdsub', Method: 'Embed' },
    { Format: 'vobsub', Method: 'Embed' },
    { Format: 'pgs', Method: 'Embed' },
    { Format: 'pgssub', Method: 'Embed' },
  ],
  ResponseProfiles: [],
};

// The controller, as source to be injected into the Jellyfin view.
//
// `options` carries the identity the server will remember this client by: `deviceId` (stable
// across runs, or the page keeps its own — see below), `deviceName` (what shows in the server's
// Devices list and on the Dashboard's active sessions), `appName` and `appVersion`.
//
// Idempotent by design, the same way enhance-youtube.js is: it parks itself on
// window.__streamhubJellyfinShell, so a second injection into the same document reconfigures the
// controller already there rather than registering a second player and a second event
// subscription. A *new* document gets a fresh window and so installs from scratch.
function jellyfinShellJs(options) {
  const opts = options || {};
  const cfg = JSON.stringify({
    deviceId: typeof opts.deviceId === 'string' && opts.deviceId ? opts.deviceId : null,
    deviceName: opts.deviceName || 'StreamHub',
    appName: opts.appName || 'StreamHub',
    appVersion: opts.appVersion || APP_VERSION,
    bridgeKey: BRIDGE_KEY,
    shellKey: SHELL_KEY,
    playerPriority: PLAYER_PRIORITY,
    ticksPerSecond: TICKS_PER_SECOND,
  });
  const profile = JSON.stringify(DEVICE_PROFILE);

  return `(() => {
  'use strict';
  try {
    const CFG = ${cfg};
    const PROFILE = ${profile};

    // No bridge, no shell. The preload only attaches one for the user's own Jellyfin server, and
    // only when mpv playback is meant to be on, so its absence is a decision rather than a fault:
    // leave window.NativeShell untouched and jellyfin-web plays in its own HTML5 player exactly
    // as it does today.
    const bridge = window[CFG.bridgeKey];
    if (!bridge || typeof bridge.play !== 'function') return 'no-bridge';

    // Second injection into a document we have already done. Everything below is already wired,
    // so take the new identity and stop — re-running it would stack a second onEvent subscription
    // on the bridge and emit every event twice.
    const existing = window[CFG.shellKey];
    if (existing && typeof existing.configure === 'function') {
      existing.configure(CFG);
      return 'reconfigured';
    }

    let config = CFG;

    // Nothing this script does is worth breaking the client over: a page that half-loads because
    // our plugin threw is a worse outcome than one that quietly falls back. Every callback the
    // page or the bridge can reach goes through here.
    function safely(fn) {
      try {
        return fn();
      } catch (err) {
        try {
          console.warn('[StreamHub] jellyfin shell:', err);
        } catch (ignored) { /* console is not worth a second failure */ }
        return undefined;
      }
    }

    function num(value) {
      return typeof value === 'number' && isFinite(value) ? value : null;
    }

    // The device the server remembers. A device id that changes between launches shows up as a
    // new entry in the Dashboard's device list every time and loses that device's settings, so
    // if the main process did not supply a stable one the page keeps its own rather than inventing
    // a fresh id per run. localStorage is per-partition and the Jellyfin view has its own, so this
    // is as durable as the login sitting beside it.
    const DEVICE_ID_KEY = 'streamhub-jellyfin-device-id';
    function deviceId() {
      if (config.deviceId) return config.deviceId;
      const stored = safely(() => window.localStorage.getItem(DEVICE_ID_KEY));
      if (stored) return stored;
      const made =
        'streamhub-' +
        Math.random().toString(36).slice(2, 10) +
        Math.random().toString(36).slice(2, 10);
      safely(() => window.localStorage.setItem(DEVICE_ID_KEY, made));
      return made;
    }

    // A private copy per caller. The profile is handed to jellyfin-web, which merges and mutates
    // profiles on its way to the server; sharing one object would let one playback's edits leak
    // into the next.
    function deviceProfile() {
      return JSON.parse(JSON.stringify(PROFILE));
    }

    // ---- events -------------------------------------------------------------------------
    //
    // jellyfin-web subscribes to its players two different ways depending on how it was built:
    // through a global event helper that parks callbacks on the player object itself, and — for
    // shell-supplied plugins — through the plugin's own on/off. Support both, because which one
    // we get is not ours to choose, and dispatch through exactly one of them per event so a
    // handler registered once is never called twice.
    const listeners = new Map();

    function on(name, fn) {
      if (typeof fn !== 'function') return;
      const list = listeners.get(name) || [];
      list.push(fn);
      listeners.set(name, list);
    }

    function off(name, fn) {
      const list = listeners.get(name);
      if (!list) return;
      const at = list.indexOf(fn);
      if (at !== -1) list.splice(at, 1);
    }

    // The host's helper hands handlers an event object first and the extras after, so ours does
    // too — a handler written for one must work when called by the other.
    function emit(name, detail) {
      const event = { type: name };
      const own = listeners.get(name);
      if (own) {
        for (const fn of own.slice()) safely(() => fn(event, detail));
      }

      const host = window.Events || window.events;
      if (host && typeof host.trigger === 'function') {
        safely(() => host.trigger(player, name, detail === undefined ? [] : [detail]));
        return;
      }

      // No helper on the window, so the page attached straight to us. Whatever it parked is a
      // plain map of arrays keyed by event name; some builds prefix the key.
      const parked = player._callbacks;
      if (!parked) return;
      const direct = parked[name] || parked['$' + name];
      if (!direct || typeof direct.slice !== 'function') return;
      for (const fn of direct.slice()) {
        if (typeof fn === 'function') safely(() => fn.call(player, event, detail));
      }
    }

    // ---- playback state -----------------------------------------------------------------
    //
    // Position and duration live over IPC, and jellyfin-web asks for them far more often than a
    // round trip is worth — every progress report, every OSD tick. So the events pushed from
    // main keep a local mirror, and every read answers from it — including currentTime(), which
    // has to come back as a number the instant it is asked. Main pushes a position every second
    // to keep the mirror close enough for a resume point.
    const state = {
      started: false,
      paused: true,
      positionMs: 0,
      durationMs: 0,
      volume: 100,
      muted: false,
      src: null,
      stopping: false,
      advancing: false,
    };

    // Take whatever a bridge event or getState() happened to include. Both speak seconds; both
    // send only the fields they know, so a missing one must leave the mirror alone rather than
    // zeroing it.
    function absorb(data) {
      if (!data || typeof data !== 'object') return;
      const position = num(data.positionSeconds);
      if (position !== null) state.positionMs = position * 1000;
      const duration = num(data.durationSeconds);
      if (duration !== null && duration > 0) state.durationMs = duration * 1000;
      if (typeof data.paused === 'boolean') state.paused = data.paused;
      // Volume and mute arrive with every 'timeupdate', and change there when they were changed in
      // mpv (its keys, the wheel) rather than here. Said at once when they do, so jellyfin-web's
      // OSD slider and a remote's follow without waiting for their next poll.
      let louder = false;
      const volume = num(data.volume);
      if (volume !== null && volume !== state.volume) {
        state.volume = volume;
        louder = true;
      }
      if (typeof data.muted === 'boolean' && data.muted !== state.muted) {
        state.muted = data.muted;
        louder = true;
      }
      if (louder && state.started) emit('volumechange');
    }

    // One 'stopped' per session, whoever notices first — the bridge pushing the event, or
    // jellyfin-web calling stop(). The position is deliberately left standing: jellyfin-web reads
    // currentTime() *after* the stop to decide the resume point, and a zeroed mirror there would
    // report every stopped item as watched from the beginning.
    // The next-episode request is over: the next item has been asked to play, or nothing came of it.
    function endAdvance() {
      state.advancing = false;
      if (advanceTimer) clearTimeout(advanceTimer);
      advanceTimer = null;
    }

    function endSession() {
      state.stopping = false;
      endAdvance();
      if (!state.started) return;
      state.started = false;
      state.paused = true;
      state.src = null;
      emit('stopped');
    }

    // ---- the next episode ---------------------------------------------------------------
    //
    // mpv's controls offer a next-episode button, but the queue is jellyfin-web's: it builds it
    // when an episode is played (the rest of the season after it) and it is what plays next when a
    // film runs out. So the controls are told what that queue has next, and the button comes back
    // here as a 'next' event that moves the same queue on. One queue, whichever way it advances.
    //
    // NOTE: no backticks in here, and no dollar-brace — this is inside a template literal.
    let nextGen = 0;
    let announcePending = false; // play() has resolved; say what is next once 'playing' is in
    let advanceTimer = null;

    function episodeName(item) {
      const name = typeof item.Name === 'string' ? item.Name : '';
      if (item.Type !== 'Episode') return name;
      const season = num(item.ParentIndexNumber);
      const episode = num(item.IndexNumber);
      let tag = '';
      if (season !== null && episode !== null) tag = 'S' + season + ':E' + episode;
      else if (episode !== null) tag = 'E' + episode;
      return tag && name ? tag + '  ·  ' + name : tag || name;
    }

    function queuedNext() {
      const pm = playbackManager;
      if (!pm) return null;
      let info = null;
      if (typeof pm.getNextItem === 'function') info = pm.getNextItem();
      else if (pm._playQueueManager && typeof pm._playQueueManager.getNextItemInfo === 'function') {
        info = pm._playQueueManager.getNextItemInfo();
      }
      const item = info && info.item;
      if (!item) return null;
      // A film followed by a song is not a next episode, and our player would not play it anyway.
      if (item.MediaType && String(item.MediaType).toLowerCase() !== 'video') return null;
      return item;
    }

    // Whether jellyfin-web will go on to the next item by itself when this one ends. It checks the
    // user's "play next episode automatically" setting at that point, so the countdown asks the same.
    function autoplayOn() {
      const api = window.ApiClient;
      if (!api || typeof api.getCurrentUser !== 'function') return Promise.resolve(false);
      return Promise.resolve(api.getCurrentUser()).then(function (user) {
        return Boolean(user && user.Configuration && user.Configuration.EnableNextEpisodeAutoPlay);
      }, function () {
        return false;
      });
    }

    function announceNext() {
      const gen = ++nextGen;
      let item = null;
      safely(function () {
        item = queuedNext();
      });
      const title = item ? episodeName(item) : '';
      if (!title) {
        call('setNext', null);
        return;
      }
      announcePending = false;
      autoplayOn().then(function (autoplay) {
        // Another item may have started while the user was being looked up.
        if (gen !== nextGen || !state.started) return;
        call('setNext', { title: title, autoplay: autoplay });
      });
    }

    // ---- the player plugin --------------------------------------------------------------

    // Everything jellyfin-web needs to hand a stream over, dug out of the options object it
    // passes to play(). Which fields are present varies with the version and with how playback
    // was started, so each one is looked for in the places it has been known to be rather than
    // assumed.
    function resolveStream(options) {
      const opts = options || {};
      const source = opts.mediaSource || {};
      const item = opts.item || {};

      const raw = opts.url || source.TranscodingUrl || source.Path || null;
      if (!raw) return null;

      // Which of the two the server gave us, and the session it opened to give it.
      //
      // Both have to travel with every report. Without the session id the server is never told
      // that this particular playback ended, so a transcode it started for us goes on running
      // after the user has stopped watching — an ffmpeg burning their CPU with nobody there. And
      // reporting DirectPlay for a stream that is really being transcoded misdescribes it on the
      // dashboard, which is the one place they would look to find out.
      //
      // static=true is the marker for the untouched file; a transcode is served from a different
      // endpoint entirely, so its absence is what identifies one.
      const transcoding =
        raw === source.TranscodingUrl || !/[?&]static=true/i.test(String(raw));
      const playSessionId = opts.playSessionId || source.PlaySessionId || null;

      // mpv is a separate process with no notion of the page's location, and the server may sit
      // under a path on a reverse proxy, so every URL leaves here absolute. Same reason
      // AppHost.useFullSubtitleUrls is set: relative subtitle URLs would be unresolvable.
      let url = raw;
      safely(() => {
        url = new URL(raw, document.baseURI).href;
      });

      const startTicks =
        num(opts.playerStartPositionTicks) !== null
          ? opts.playerStartPositionTicks
          : num(opts.startPositionTicks) !== null
            ? opts.startPositionTicks
            : 0;

      // Stream indices as Jellyfin numbers them within the media source. Mapping those onto mpv's
      // own track ids is main's job — it is the side that can see mpv's track list.
      const audioIndex =
        num(opts.audioStreamIndex) !== null
          ? opts.audioStreamIndex
          : num(source.DefaultAudioStreamIndex);
      const subtitleIndex =
        num(opts.subtitleStreamIndex) !== null
          ? opts.subtitleStreamIndex
          : num(source.DefaultSubtitleStreamIndex);

      return {
        url: url,
        // What mpv should call this. Without it mpv falls back to the file name it was handed,
        // which for a Jellyfin stream is the raw /Videos/.../stream.mkv?Static=true... URL —
        // query string and all — displayed across the top of the picture.
        //
        // An episode gets its series and its S1:E3 tag too, in the same shape the next-episode
        // button uses, because 'Pilot' on its own says nothing about what is playing.
        title: (item.Type === 'Episode' && item.SeriesName
          ? item.SeriesName + ' — ' + episodeName(item)
          : item.Name) || null,
        itemId: item.Id || opts.itemId || null,
        playSessionId: playSessionId,
        playMethod: transcoding ? 'Transcode' : 'DirectPlay',
        mediaSourceId: source.Id || opts.mediaSourceId || null,
        startPositionTicks: startTicks,
        audioIndex: audioIndex,
        subtitleIndex: subtitleIndex,
        externalSubtitles: externalSubtitles(source),
        streams: streamLayout(source),
        headers: authHeaders(),
        // Who main reports to. jellyfin-web reports the start, progress and stop of this player
        // itself, reading the position out of the mirror kept below from mpv's 'timeupdate'
        // events — main sends no start of its own. What main adds is what the page cannot be
        // relied on for: progress straight from mpv, the exact position on the stop, a stop when
        // the page itself is gone (a quit, a closed pane), and marking watched an item mpv ended a
        // second short. For those it needs the address, the token and the user.
        server: serverInfo(),
      };
    }

    // Subtitle files that sit beside the film on the server rather than inside it — a .srt next to
    // the .mkv. They are not in the file mpv is handed, so mpv never sees them unless it is told
    // where they are, and the subtitle menu offers nothing but Off. The device profile asks for
    // text formats External, which is what makes the server give each one a DeliveryUrl.
    //
    // Only IsExternal streams. A text track inside the container can carry a DeliveryUrl too, but
    // mpv already has it from the file, and fetching it again would have the server extract it.
    function externalSubtitles(source) {
      const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams : [];
      const out = [];
      streams.forEach(function (s) {
        if (!s || s.Type !== 'Subtitle' || !s.IsExternal || !s.DeliveryUrl) return;
        if (num(s.Index) === null) return;
        const url = serverUrl(s.DeliveryUrl);
        if (!url) return;
        out.push({
          index: s.Index,
          url: url,
          title: s.DisplayTitle || s.Title || null,
          language: s.Language || null,
        });
      });
      return out;
    }

    // The source's audio and subtitle streams as Jellyfin numbers them, and which of them are
    // files of their own. Main matches the file's own streams to mpv's tracks by their order
    // among streams of the same kind, because Jellyfin's numbering is not the file's: it puts
    // external files first and numbers the file's streams after them, so with a sidecar .srt
    // every embedded stream is one higher than its place in the file.
    function streamLayout(source) {
      const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams : [];
      const out = [];
      streams.forEach(function (s) {
        if (!s || (s.Type !== 'Audio' && s.Type !== 'Subtitle')) return;
        if (num(s.Index) === null) return;
        out.push({ index: s.Index, type: s.Type, external: s.IsExternal === true });
      });
      return out;
    }

    // The source's audio and subtitle streams by Jellyfin index, with only what decides whether
    // the playback manager can switch to one in place: an audio stream's codec, and a subtitle's
    // delivery method worked out the way jellyfin-web works it out (getDeliveryMethod) — its own
    // DeliveryMethod, or failing that External for a file of its own and Embed for the rest.
    function trackTable(options) {
      const source = (options && options.mediaSource) || {};
      const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams : [];
      const out = { audio: {}, subtitle: {} };
      streams.forEach(function (s) {
        if (!s || num(s.Index) === null) return;
        if (s.Type === 'Audio') {
          out.audio[s.Index] = { codec: String(s.Codec || '').toLowerCase() };
        } else if (s.Type === 'Subtitle') {
          out.subtitle[s.Index] = {
            delivery: s.DeliveryMethod || (s.IsExternal ? 'External' : 'Embed'),
          };
        }
      });
      return out;
    }

    // Whether handing an audio change made in mpv to the playback manager leaves the stream
    // alone. It only switches in place for a direct-played file, and then only to a codec the
    // device profile direct-plays; anything else it answers with changeStream — a fresh
    // PlaybackInfo and a transcode, restarting the film the user only wanted to hear in French.
    function audioSwitchInPlace(index) {
      if (state.playMethod !== 'DirectPlay') return false;
      const track = state.tracks && state.tracks.audio[index];
      if (!track || !track.codec) return false;
      const video = PROFILE.DirectPlayProfiles.filter(function (p) {
        return p.Type === 'Video';
      })[0];
      const codecs = String((video && video.AudioCodec) || '').toLowerCase().split(',');
      return codecs.indexOf(track.codec) !== -1;
    }

    // The same for subtitles, following setSubtitleStreamIndex's own rules for a direct-played
    // file: a track it can show in place is External or Embed, and so must the one it is leaving
    // be — except when switching off, where only a burned-in (Encode) track needs a restart.
    // 'from' is the playback manager's idea of the current track, not the mirror: it is its
    // rules being predicted, and the two differ after any change skipped here.
    function subtitleSwitchInPlace(from, to) {
      if (state.playMethod !== 'DirectPlay') return false;
      const table = (state.tracks && state.tracks.subtitle) || {};
      const current = from === null || from === -1 ? null : table[from] || null;
      if (to === -1) return !current || current.delivery !== 'Encode';
      const target = table[to];
      const inPlace = function (t) {
        return t.delivery === 'External' || t.delivery === 'Embed';
      };
      return Boolean(target) && inPlace(target) && (!current || inPlace(current));
    }

    // A server path made absolute. DeliveryUrl comes back as /Videos/..., rooted at the server
    // rather than the page, so a server under a path on a reverse proxy needs its own address
    // prefixed — which is what ApiClient.getUrl does — not the page's origin.
    function serverUrl(path) {
      if (/^https?:/i.test(path)) return path;
      let out = null;
      safely(() => {
        const api = window.ApiClient;
        if (api && typeof api.getUrl === 'function') out = new URL(api.getUrl(path)).href;
      });
      if (!out) {
        safely(() => {
          out = new URL(path, document.baseURI).href;
        });
      }
      return out;
    }

    // Address, token and user id, read from the client the page is already signed in with. All
    // three come from ApiClient rather than being configured anywhere, so they follow the user
    // switching server or account without StreamHub having to be told.
    function serverInfo() {
      const api = window.ApiClient;
      if (!api) return null;
      const info = {};
      safely(() => {
        info.serverUrl = typeof api.serverAddress === 'function' ? api.serverAddress() : null;
      });
      safely(() => {
        info.token = typeof api.accessToken === 'function' ? api.accessToken() : null;
      });
      safely(() => {
        info.userId = typeof api.getCurrentUserId === 'function' ? api.getCurrentUserId() : null;
      });
      // The same device id this client identifies itself with, so the app's progress reports join
      // the session jellyfin-web already opened rather than opening a second, nameless one. An
      // empty device id is refused by the server outright.
      safely(() => {
        info.deviceId = deviceId();
      });
      return info.serverUrl && info.token ? info : null;
    }

    // Stream URLs built by jellyfin-web usually carry the token as a query parameter already, but
    // subtitle and attachment URLs do not always, and a server behind auth-enforcing middleware
    // wants the header regardless. Cheap to send, and mpv is talking to the user's own server.
    function authHeaders() {
      const headers = {};
      const api = window.ApiClient;
      if (!api) return headers;
      safely(() => {
        const token = typeof api.accessToken === 'function' ? api.accessToken() : null;
        if (token) headers['X-Emby-Token'] = token;
      });
      return headers;
    }

    // A bridge call that must never reject into jellyfin-web. The native side reports real
    // failures as an 'error' event, which is the path the client already knows how to handle.
    function call(name, arg) {
      return new Promise((resolve) => {
        if (typeof bridge[name] !== 'function') {
          resolve(undefined);
          return;
        }
        let result;
        try {
          result = arg === undefined ? bridge[name]() : bridge[name](arg);
        } catch (err) {
          safely(() => console.warn('[StreamHub] jellyfin bridge ' + name + ':', err));
          resolve(undefined);
          return;
        }
        Promise.resolve(result).then(resolve, () => resolve(undefined));
      });
    }

    // The plugin object itself. jellyfin-web's pluginManager accepts either an instance or a
    // constructor from getPlugins(); the factory below covers both, and every call to it hands
    // back this same object so the event wiring stays in one place however many times the manager
    // decides to build one.
    const player = {
      name: (typeof window !== 'undefined' && window.__streamhubI18n && window.__streamhubI18n['MPV Video Player']) || 'MPV Video Player',
      id: 'mpvvideoplayer',
      type: 'mediaplayer',
      priority: config.playerPriority,

      // Playing on this machine, not casting to another one — this is what keeps jellyfin-web
      // driving us directly instead of routing through its remote-control paths.
      isLocalPlayer: true,

      // Video only, and on purpose: music is short, always direct-plays in the browser anyway,
      // and routing it through mpv would mean hiding the page (and so the queue and the now-
      // playing bar) to show a black rectangle. jellyfin-web keeps its own audio player.
      canPlayMediaType: function (mediaType) {
        return String(mediaType || '').toLowerCase() === 'video';
      },

      // The media type check above has already run by the time this is asked; anything that gets
      // here is a video item, and the whole point of the profile is that we take all of them.
      canPlayItem: function () {
        return true;
      },

      // Optional player features, none of which we claim. Playback speed, brightness and aspect
      // ratio are all things mpv could do, but the bridge has no call for them yet and jellyfin-
      // web hides the controls for anything answered false — better a missing button than one
      // that does nothing.
      supports: function () {
        return false;
      },

      getDeviceProfile: function () {
        return Promise.resolve(deviceProfile());
      },

      currentSrc: function () {
        return state.src;
      },

      // Hand the stream to mpv. No 'playing' is emitted here: main pushes that once the file is
      // actually open, and emitting it optimistically would have jellyfin-web report playback
      // started for a file that turned out not to open.
      play: function (options) {
        const stream = resolveStream(options);
        if (!stream) return Promise.reject(new Error('No playable URL in play options'));
        nextGen += 1; // whatever was being worked out as next belonged to the item before
        state.stopping = false;
        endAdvance(); // the change-over this was waiting for has come
        state.src = stream.url;
        // How it is being served, and what its tracks are, for a track changed in mpv's own menus
        // to be handed on to the playback manager — see the 'tracks' event.
        state.playMethod = stream.playMethod;
        state.tracks = trackTable(options);
        // The tracks this item starts on, so the menus tick them before anything is changed.
        if (num(stream.audioIndex) !== null) state.audioIndex = stream.audioIndex;
        if (num(stream.subtitleIndex) !== null) state.subtitleIndex = stream.subtitleIndex;
        state.positionMs = (stream.startPositionTicks || 0) / config.ticksPerSecond * 1000;
        state.durationMs = 0;
        state.paused = false;
        const gen = nextGen;
        // What is next is read from jellyfin-web's queue, and jellyfin-web only moves its queue on
        // to this item once this promise has resolved. Asked any sooner, the queue still pointed
        // at the previous episode: the button named the one now playing, and on the last episode it
        // offered one that did not exist. So: after this resolves, and after the page's own handler
        // for it has run, which the zero-delay timeout guarantees.
        return call('play', stream).then(function (result) {
          setTimeout(function () {
            if (gen !== nextGen) return;
            if (state.started) announceNext();
            else announcePending = true; // 'playing' has not arrived yet; it announces instead
          }, 0);
          return result;
        });
      },

      // destroyPlayer is jellyfin-web saying it is finished with this player entirely, not just
      // with this item. There is nothing of ours to tear down — the bridge belongs to the
      // document — so it only decides whether the stop is final.
      stop: function (destroyPlayer) {
        // jellyfin-web stopping us itself — changing to the next item, or its own stop. The
        // 'stopped' the bridge sends back for this is that stop arriving, not the user leaving,
        // and must not be answered with another stop through the playback manager: when this is
        // the queue moving on, that second stop is what would cancel the next item.
        state.stopping = true;
        return call('stop').then(function () {
          endSession();
          if (destroyPlayer) player.destroy();
        });
      },

      destroy: function () {
        state.src = null;
      },

      pause: function () {
        state.paused = true;
        return call('pause');
      },

      unpause: function () {
        state.paused = false;
        return call('unpause');
      },

      togglePause: function () {
        return state.paused ? player.unpause() : player.pause();
      },

      paused: function () {
        return state.paused;
      },

      // Getter and setter in one, as jellyfin-web's player interface expects, in milliseconds.
      // The setter updates the mirror before the seek lands, so a read in between does not answer
      // with the position we just left.
      //
      // The getter MUST be synchronous and MUST return a number. jellyfin-web builds every
      // playback report with Math.floor(10000 * player.currentTime()) — no await anywhere near it
      // — so a promise there becomes NaN, which serialises to a null PositionTicks. And a stop
      // report with no position is not "position unknown" to Jellyfin: the server takes it as a
      // client that cannot report one, assumes the item ran to the end, and marks it watched.
      // That is what made leaving a film halfway tick it off as finished.
      //
      // So this answers from the mirror, which main refreshes every second. Once the session is
      // over the mirror is the only truth there is: jellyfin-web reads this after 'stopped' to
      // work out the resume point, and by then mpv has no position to report.
      currentTime: function (ms) {
        if (ms !== null && ms !== undefined) {
          const seconds = Number(ms) / 1000;
          if (!isFinite(seconds)) return undefined;
          state.positionMs = seconds * 1000;
          call('seek', seconds);
          return undefined;
        }
        return state.positionMs;
      },

      duration: function () {
        return state.durationMs || null;
      },

      volume: function (value) {
        if (value !== null && value !== undefined) {
          player.setVolume(value);
          return undefined;
        }
        return state.volume;
      },

      getVolume: function () {
        return state.volume;
      },

      // Volume changes are echoed straight back rather than waited on: the slider under the
      // pointer has to move now, and main is not going to disagree about a number it was given.
      setVolume: function (value) {
        const wanted = Math.max(0, Math.min(100, Number(value)));
        if (!isFinite(wanted)) return;
        state.volume = wanted;
        call('setVolume', wanted);
        emit('volumechange');
      },

      volumeUp: function () {
        player.setVolume(state.volume + 5);
      },

      volumeDown: function () {
        player.setVolume(state.volume - 5);
      },

      setMute: function (muted) {
        state.muted = Boolean(muted);
        call('setMuted', state.muted);
        emit('volumechange');
      },

      isMuted: function () {
        return state.muted;
      },

      toggleMute: function () {
        player.setMute(!state.muted);
      },

      // Track selection, in Jellyfin's stream indices. The mirrors are kept so jellyfin-web's
      // menus show a tick against the track that is playing without another round trip.
      // Asked, unguarded, before any audio change jellyfin-web routes through the player — its own
      // menu, or remote control from the dashboard or a phone. Missing, every one of them threw.
      canSetAudioStreamIndex: function () {
        return true;
      },

      getAudioStreamIndex: function () {
        return state.audioIndex === undefined ? null : state.audioIndex;
      },

      setAudioStreamIndex: function (index) {
        state.audioIndex = index;
        return call('setAudioTrack', index);
      },

      getSubtitleStreamIndex: function () {
        return state.subtitleIndex === undefined ? null : state.subtitleIndex;
      },

      // -1 is Jellyfin's "no subtitles"; it is passed through rather than translated, because
      // main is the side that knows what mpv calls off.
      setSubtitleStreamIndex: function (index) {
        state.subtitleIndex = index;
        return call('setSubtitleTrack', index);
      },

      on: on,
      off: off,
      once: function (name, fn) {
        const wrapped = function (event, detail) {
          off(name, wrapped);
          fn(event, detail);
        };
        on(name, wrapped);
      },
      addEventListener: on,
      removeEventListener: off,
    };

    state.audioIndex = null;
    state.subtitleIndex = null;

    // jellyfin-web's own playback manager, once the plugin manager has handed it over (see
    // getPlugins). Needed to stop the way jellyfin-web itself stops — see the 'stopped' event.
    let playbackManager = null;

    // What getPlugins() hands over. Returning an object from a constructor is what makes this
    // work whether the plugin manager calls it plainly or with 'new', and either way it is the
    // one player above rather than a fresh one. The manager passes its dependencies in, and the
    // playback manager is kept from them.
    function MpvVideoPlayer(deps) {
      if (deps && deps.playbackManager) playbackManager = deps.playbackManager;
      return player;
    }
    MpvVideoPlayer.prototype = player;

    // Where the plugin manager finds the factory by name. See getPlugins.
    const PLUGIN_NAME = '__streamhubMpvVideoPlayer';
    window[PLUGIN_NAME] = function () {
      return Promise.resolve(MpvVideoPlayer);
    };

    // ---- the bridge's events ------------------------------------------------------------
    //
    // Subscribed once, for the life of the document. main is the authority on what playback is
    // doing — it is the side holding mpv's IPC socket — so these drive the mirror and the
    // outgoing events, and the methods above only ever ask for things to happen.
    if (typeof bridge.onEvent === 'function') {
      safely(function () {
        bridge.onEvent(function (event) {
          if (!event || typeof event !== 'object') return;
          // Main speaks to every Jellyfin pane, and only one of them started this playback. A pane
          // with nothing of its own playing must not answer — a stop from it, or its idea of what
          // is next, would land on the other pane's film.
          if (!state.src && !state.started) return;
          absorb(event);
          switch (event.type) {
            case 'timeupdate':
              if (state.started) emit('timeupdate');
              break;
            // 'playing' arrives both when a file opens and when a paused one resumes; jellyfin-web
            // means two different things by those. Reporting a resume as a start would have it
            // begin a second playback session against the server for the same item.
            case 'playing':
              state.paused = false;
              if (!state.started) {
                state.started = true;
                emit('playing');
                if (announcePending) announceNext();
              } else {
                emit('unpause');
              }
              break;
            case 'paused':
              state.paused = true;
              emit('pause');
              break;
            // A film that played to its end is the one stop jellyfin-web may follow with the next
            // episode, and a bare 'stopped' is how it hears that. Any other stop — Escape, q, the
            // close button, mpv going away — has to reach it the way its own stop button does,
            // through the playback manager, which is what tells it not to go on to the next item.
            // Sent as a bare 'stopped', leaving a film started the next episode.
            case 'stopped':
              // Moving on to the next episode: jellyfin-web stops this item itself as it changes
              // over, and ends the session then. Ending it here as well — the film reaching its end
              // in the meantime — had jellyfin-web's own end-of-item handler start the next one a
              // second time.
              if (state.advancing) break;
              if (event.ended === false && state.started && !state.stopping && playbackManager &&
                  typeof playbackManager.stop === 'function') {
                Promise.resolve(playbackManager.stop(player)).catch(function () {
                  endSession();
                });
              } else {
                endSession();
              }
              break;
            // The controls' next-episode button. Moved on the way jellyfin-web moves on by itself,
            // so the server, the queue and the now-playing bar all follow.
            case 'next':
              if (state.advancing || !state.started || !playbackManager ||
                  typeof playbackManager.nextTrack !== 'function') break;
              if (!queuedNext()) break;
              state.advancing = true;
              // If the change-over never comes, stop waiting for it and behave normally again.
              advanceTimer = setTimeout(endAdvance, 20000);
              safely(function () {
                playbackManager.nextTrack(player);
              });
              break;
            // No 'stopped' alongside this one: jellyfin-web's error handling tears the session
            // down itself, and a second teardown behind it reports the item stopped twice.
            //
            // The error has to go over as an object with a type, not as the bare message. Given a
            // string, jellyfin-web reads error.type as undefined, quietly retries the item as a
            // server transcode — twice — and then shows the untranslated key
            // 'PlaybackError.undefined'. Main tags each failure with a short code, and it is
            // mapped here onto the types jellyfin-web has translated messages for. A refusal
            // (main will not play a URL from anywhere but the configured server) also carries an
            // empty streamInfo: retrying as a transcode would only be refused again, so this is
            // what tells jellyfin-web not to bother.
            //
            // So does a failure of mpv itself — it would not start, its socket died, it went away.
            // jellyfin-web decides to retry by the stream alone, never the error's type, and a
            // transcode cannot mend a player that will not run. Retried, each attempt opened a new
            // play session that the server counted as a play — two extra plays and the watched
            // mark cleared — and spawned mpv again, all before the error was finally shown. A file
            // mpv could not decode is main's 'decode', and keeps its retry: that one a transcode
            // can fix.
            case 'error': {
              state.started = false;
              state.paused = true;
              // Nothing is loaded any more, so nothing is this pane's: currentSrc() answering with
              // the dead stream kept jellyfin-web treating the player as busy with it, and the gate
              // at the top of this handler kept listening to main for a film that was over. Any
              // change-over to the next episode, or a pending announcement of it, died with it too.
              state.src = null;
              state.stopping = false;
              announcePending = false;
              nextGen += 1;
              endAdvance();
              const code = typeof event.code === 'string' ? event.code : '';
              const err = {
                type: code === 'network' ? 'NETWORK_ERROR'
                  : code === 'refused' ? 'MEDIA_NOT_SUPPORTED'
                    : code === 'decode' ? 'MEDIA_DECODE_ERROR'
                      : 'PLAYER_ERROR',
              };
              if (code === 'refused' || code === 'player') err.streamInfo = { url: '' };
              emit('error', err);
              break;
            }
            // The user picked another track in mpv's own menus (a, c). The mirrors are what the
            // player's getters answer from, but jellyfin-web never asks them: a player it manages
            // the playlist for has its track state kept in the playback manager, and its menus
            // and every progress and stop report the page sends are read from there. Changed
            // only here, the page went on ticking and reporting the old track, the server's
            // session flipped between that and main's reports, and the page's stop — the last
            // word — recorded the wrong one. So the change goes through the playback manager's
            // own setters, which set its state, call back into the player (main is already on
            // that track, so it is a no-op there) and raise the change event themselves.
            //
            // Only where they would switch in place, though. Where they would not, they answer
            // with changeStream — a fresh PlaybackInfo and a restart as a transcode — for a track
            // mpv is already playing. There only the bare event goes out, and the page's reports
            // stay behind on that one change.
            case 'tracks': {
              const pm = playbackManager;
              const audio = num(event.audioIndex);
              if (audio !== null && audio !== state.audioIndex) {
                state.audioIndex = audio;
                let handed = false;
                if (pm && typeof pm.setAudioStreamIndex === 'function' && audioSwitchInPlace(audio)) {
                  safely(function () {
                    pm.setAudioStreamIndex(audio, player);
                    handed = true;
                  });
                }
                if (!handed) emit('audiotrackchange');
              }
              const subtitle = num(event.subtitleIndex);
              if (subtitle !== null && subtitle !== state.subtitleIndex) {
                const before = state.subtitleIndex;
                state.subtitleIndex = subtitle;
                let handed = false;
                if (pm && typeof pm.setSubtitleStreamIndex === 'function') {
                  let from = before;
                  if (typeof pm.getSubtitleStreamIndex === 'function') {
                    safely(function () {
                      const theirs = num(pm.getSubtitleStreamIndex(player));
                      from = theirs;
                    });
                  }
                  if (subtitleSwitchInPlace(num(from), subtitle)) {
                    safely(function () {
                      pm.setSubtitleStreamIndex(subtitle, player);
                      handed = true;
                    });
                  }
                }
                if (!handed) emit('subtitletrackchange');
              }
              break;
            }
            default:
              break;
          }
        });
      });
    }

    // ---- NativeShell --------------------------------------------------------------------
    //
    // The object jellyfin-web goes looking for. Members are individually optional — anything
    // absent falls back to the client's own browser behaviour — so this is deliberately only what
    // StreamHub can actually honour.
    const appHost = {
      // Identity, as the server's Dashboard will show it. Returned plainly rather than as a
      // promise because callers read the fields straight off it.
      init: function () {
        return { deviceId: deviceId(), deviceName: config.deviceName };
      },

      deviceId: deviceId,
      deviceName: function () {
        return config.deviceName;
      },
      appName: function () {
        return config.appName;
      },
      appVersion: function () {
        return config.appVersion;
      },

      // Which layout the client should start in. jellyfin-web calls this during bootstrap and
      // does not guard the call, so leaving it out throws before the app finishes starting and
      // the page sits on the splash screen forever — which is exactly what happened.
      //
      // 'desktop' because that is what this is: a mouse and a keyboard at a normal viewing
      // distance. 'tv' would give the ten-foot layout, which is wrong for a desktop window.
      getDefaultLayout: function () {
        return 'desktop';
      },

      // Screen geometry, used to decide image sizes to request from the server. Reported from
      // the window rather than guessed, and null when there is nothing to report, which is the
      // shape jellyfin-web expects when a shell cannot answer.
      screen: function () {
        try {
          if (!window.screen) return null;
          return {
            width: window.screen.width,
            height: window.screen.height,
          };
        } catch (err) {
          return null;
        }
      },

      // Capabilities, each a claim jellyfin-web will act on by showing or hiding UI. The rule
      // for adding to this list is that the app must genuinely do the thing — an unchecked true
      // here becomes a button that silently does nothing.
      supports: function (command) {
        const name = String(command || '').toLowerCase();
        switch (name) {
          // Links and downloads leave the page: the window-open handler sends them to a real
          // child window, which is where a login or a file save belongs.
          case 'externallinks':
          case 'targetblank':
          case 'filedownload':
            return true;
          // The page's language is the page's own setting, and it does take effect.
          case 'displaylanguage':
            return true;
          // Not 'multiserver', though. Switching servers inside the page would leave the view on
          // the configured origin while ApiClient talks to another one, and main only plays
          // streams from the configured server — so every play would fail. The server is chosen
          // in StreamHub's setup page, or through 'Change server…' on the sidebar menu.
          case 'multiserver':
            return false;
          // mpv is not gated behind a user gesture the way a browser's <video> is.
          case 'htmlvideoautoplay':
          case 'htmlaudioautoplay':
            return true;
          // Everything else — quitting the app, fullscreen, screensavers, subtitle appearance,
          // physical volume, remote control. Some are StreamHub's own chrome to own rather than
          // the page's; the rest are settings that would not reach mpv.
          default:
            return false;
        }
      },

      // jellyfin-web offers its own profile builder here; ours is a fixed answer, so it is
      // ignored. This is the reply that decides Direct Play versus transcode.
      getDeviceProfile: function () {
        return deviceProfile();
      },

      // Advertised as unsupported above, so nothing should call this. Defined anyway because a
      // missing member on an object the client pokes at is a harder failure than a no-op.
      exit: function () {},

      // mpv loads external subtitles itself and has no page to resolve a relative URL against,
      // so the server must be asked for absolute ones.
      useFullSubtitleUrls: true,

      // NOT set: currentTimeAsync. It was, on the reasoning that the position is a round trip
      // away — but jellyfin-web reads currentTime() synchronously when it builds a playback
      // report regardless of this flag, so the promise it got became a null position and the
      // server marked half-watched films as finished. currentTime() answers from a mirror now.
      // See the note on it.
    };

    const nativeShell = {
      AppHost: appHost,

      // Straight to a real window rather than anything native: the app's window-open handler
      // already decides what may open and gives the child the same session, which is what makes
      // an OAuth or a payment flow work.
      openUrl: function (url, target) {
        if (!url) return;
        safely(function () {
          window.open(url, target || '_blank');
        });
      },

      // Same route. Chromium's download handling is what actually saves the file; the page only
      // needs the URL to reach a context that can start one.
      downloadFile: function (info) {
        const url = typeof info === 'string' ? info : info && info.url;
        if (!url) return;
        nativeShell.openUrl(url, '_blank');
      },

      // StreamHub's settings live in its own chrome, not in a dialog raised from inside a
      // service's page. Present but empty, because jellyfin-web offers a client-settings entry
      // whenever a NativeShell exists at all and a missing method there would throw at the click.
      openClientSettings: function () {},

      // NOTE: no backticks anywhere in this comment. It lives inside the template literal that
      // builds the injected source, so one would close that literal and break the whole module.
      //
      // By name: the plugin manager looks the name up on window, awaits the function it finds
      // there, and constructs what that resolves to with its own dependencies passed in — the
      // playback manager among them, which this player needs (see the 'stopped' event). It is
      // the route desktop shells such as Jellyfin Media Player use, present from 10.8 onwards.
      // Handing over a Promise of a module namespace instead also works, but is constructed with
      // nothing passed in.
      //
      // Getting the shape wrong fails quietly in the worst way: the manager logs a warning, drops
      // our player, and falls back to the HTML5 one — which then hands Chromium an MKV it cannot
      // decode, so the page sits on a loading spinner with nothing to say why.
      getPlugins: function () {
        return [PLUGIN_NAME];
      },
    };

    window.NativeShell = nativeShell;

    // Parked last, so a partial install can never be mistaken for a finished one by the guard at
    // the top. configure() is the whole of what a re-injection is allowed to change: identity,
    // never wiring.
    window[CFG.shellKey] = {
      configure: function (next) {
        if (!next) return;
        config = next;
        player.priority = next.playerPriority;
      },
      player: player,
      nativeShell: nativeShell,
    };

    return 'installed';
  } catch (err) {
    // The last line of defence. jellyfin-web is mid-bootstrap when this runs and an exception
    // escaping into it could take the client down; a Jellyfin that plays in the browser is a far
    // better outcome than one that does not load.
    try {
      console.warn('[StreamHub] jellyfin shell failed to install:', err);
    } catch (ignored) { /* nothing left to try */ }
    return 'failed';
  }
})()`;
}

module.exports = { jellyfinShellJs, DEVICE_PROFILE };
