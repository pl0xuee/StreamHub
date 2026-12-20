// The slice of Jellyfin's HTTP API that playing a file through mpv needs, and nothing else.
//
// StreamHub is not a Jellyfin client: jellyfin-web is, and it stays the thing that browses the
// library, remembers where you were and knows what a season is. It is also the thing that picks
// the stream: jellyfin-web asks the server for PlaybackInfo exactly as it would for its own
// <video>, and the injected shell passes the URL it settled on through to main. So stream
// selection does not live here, and a fix to it belongs in the shell, not in this file.
//
// What does become ours the moment playback leaves the browser for mpv is the reporting the page
// cannot be relied on for: where mpv has got to, that it stopped (with the exact position, and
// when the page itself is gone), and — at the end — that the item was watched. The start is left
// to jellyfin-web. That is all this module does, using the credentials the
// signed-in page hands over. Everything else is still jellyfin-web's.
//
// Two consequences run through the whole file:
//
//   * We never sign in. The base URL and the access token are lifted from the already
//     signed-in page (see the injected shell) and handed here. No password ever reaches this
//     process, and nothing here is persisted — if the user signs out of the page, the token we
//     were given simply stops working, which is the correct outcome.
//   * Nothing here may take playback down. A progress report that times out because the
//     server is briefly busy must not interrupt a film. So every call is bounded by a timeout
//     and every failure comes back as `null` or `false` for the caller to shrug at, never as a
//     rejection escaping into the main process.
//
// Written against Jellyfin's documented HTTP API. No code is taken from Jellyfin's own clients,
// which are GPL-2.0 while this repo is MIT.
const { normalizeServerUrl } = require('./services');

// Read from package.json for the same reason main.js does — app.getVersion() reports Electron's
// version rather than the app's under some packaging.
const APP_VERSION = require('../package.json').version;

// Jellyfin measures every position, duration and resume point in "ticks" of 100 nanoseconds,
// while mpv (and everything else in this app) speaks seconds. Mixing the two silently is the
// classic way to break resume points: a position off by a factor of ten million reads as either
// "the very start" or "past the end", and either way "Continue Watching" quietly stops working.
// Here it is done in one place: every position this module sends goes through
// secondsToTicks() (via positionTicks() below), so a report can never carry raw seconds.
const TICKS_PER_SECOND = 10000000;

function secondsToTicks(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * TICKS_PER_SECOND);
}

// A position can arrive either way round: mpv's `time-pos` is seconds, while anything read back
// out of a Jellyfin item is already ticks. Both are accepted at the door and resolved here, so
// the conversion happens once per report rather than zero or two times.
function positionTicks(opts) {
  if (!opts) return 0;
  if (opts.positionTicks !== undefined && opts.positionTicks !== null) {
    const n = Number(opts.positionTicks);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }
  return secondsToTicks(opts.positionSeconds);
}

// Keep the reports on a short leash, so a stalled one is abandoned long before the next tick
// of progress is due.
const REPORT_TIMEOUT_MS = 6000;

// What we tell the server we did with the stream. It is what the dashboard shows and what the
// server uses to decide whether a transcode session is still needed, so it has to be honest.
const PLAY_METHOD_DIRECT = 'DirectPlay';
const PLAY_METHOD_TRANSCODE = 'Transcode';

// Jellyfin's own header parser reads `key="value"` pairs separated by commas, so a value
// containing a quote, a backslash or a comma does not merely look untidy — it splits the header
// in the wrong place and the request comes back 401. Device names are user-visible strings
// ("James's Desktop, spare"), so they get scrubbed rather than trusted.
function authValue(value) {
  return String(value === undefined || value === null ? '' : value).replace(/["\\,\r\n]/g, ' ').trim();
}

class JellyfinApi {
  // `serverUrl` and `token` come from the signed-in page. `userId` is that page's current user;
  // it is needed for marking an item played, which is recorded per user.
  constructor(options = {}) {
    this.client = options.client || 'StreamHub';
    this.version = options.version || APP_VERSION;
    this.deviceName = options.deviceName || 'StreamHub';
    this.deviceId = options.deviceId || '';
    this.update(options);
  }

  // The page can hand over new credentials at any time — signing out and back in, or pointing
  // the service at a different server — so this is deliberately re-callable rather than a thing
  // settled once in the constructor.
  update(options = {}) {
    if (options.serverUrl !== undefined) {
      // The single source of truth for what a server address means, shared with the setup page
      // and the view that loads it. A server behind a reverse proxy under a sub-path is normal,
      // and this is what keeps that path attached to every request below.
      this.baseUrl = normalizeServerUrl(options.serverUrl) || '';
    }
    if (options.token !== undefined) this.token = options.token || '';
    if (options.userId !== undefined) this.userId = options.userId || '';
    if (options.deviceId !== undefined && options.deviceId) this.deviceId = options.deviceId;
    if (options.deviceName !== undefined && options.deviceName) this.deviceName = options.deviceName;
    if (options.client !== undefined && options.client) this.client = options.client;
    if (options.version !== undefined && options.version) this.version = options.version;
  }

  // Is there enough here to talk to a server at all? Callers use this to stay on the browser
  // player rather than trying and failing.
  get ready() {
    return Boolean(this.baseUrl && this.token);
  }

  // Jellyfin's own authorisation scheme. The token could also go in the older `X-Emby-Token`
  // header, but the full `MediaBrowser` form is what identifies the session in the dashboard
  // and in "Devices" — without Client/Device/DeviceId the user sees an anonymous session and
  // cannot tell which machine is playing.
  //
  // DeviceId in particular must be stable across runs: it is the identity the server ties
  // playback state and remote-control to, so a fresh random one each launch litters the
  // device list. The caller supplies it; this module does not invent one.
  authHeader() {
    const parts = [
      `Token="${authValue(this.token)}"`,
      `Client="${authValue(this.client)}"`,
      `Device="${authValue(this.deviceName)}"`,
      `DeviceId="${authValue(this.deviceId)}"`,
      `Version="${authValue(this.version)}"`,
    ];
    return `MediaBrowser ${parts.join(', ')}`;
  }

  headers(extra) {
    return {
      accept: 'application/json',
      authorization: this.authHeader(),
      ...(extra || null),
    };
  }

  // Build an absolute URL for one of our own API calls. `pathname` is written root-relative
  // ('/Sessions/Playing') and the server's base path, if it has one, is in this.baseUrl already.
  url(pathname, query) {
    if (!this.baseUrl) return '';
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null || value === '') continue;
      search.set(key, String(value));
    }
    const qs = search.toString();
    return `${this.baseUrl}${pathname}${qs ? `?${qs}` : ''}`;
  }

  // Every network call in this file goes through here, which is where the promise of "no
  // unhandled rejection, ever" is actually kept. A failure — offline, 401 after a sign-out, a
  // server mid-restart — is a warning on the console and a null return, and the caller decides
  // whether that matters. For a progress report it does not.
  async request(method, pathname, options = {}) {
    if (!this.ready) return null;
    const target = this.url(pathname, options.query);
    if (!target) return null;
    const hasBody = options.body !== undefined;
    try {
      const res = await fetch(target, {
        method,
        headers: this.headers(hasBody ? { 'content-type': 'application/json' } : null),
        body: hasBody ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(options.timeoutMs || REPORT_TIMEOUT_MS),
      });
      if (!res.ok) {
        // eslint-disable-next-line no-console
        console.warn('[jellyfin]', method, pathname, 'answered', res.status);
        return null;
      }
      // Most of these answer 204 with no body at all; an empty object still means "it worked",
      // so callers can test the result rather than the status.
      const text = await res.text().catch(() => '');
      if (!text) return {};
      try {
        return JSON.parse(text);
      } catch {
        return {};
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[jellyfin]', method, pathname, 'failed:', (err && err.message) || err);
      return null;
    }
  }

  // ---- Telling the server what is happening ----
  //
  // Without these three the integration silently breaks the library: nothing resumes, "Continue
  // Watching" never fills, nothing is ever marked played, and — worse — a transcode the server
  // started for us keeps running because nobody said stop. All three take the same shape, so
  // they share a body builder; the differences between them are only which fields the endpoint
  // reads and how often it is called.

  playbackBody(options = {}) {
    return {
      ItemId: options.itemId,
      MediaSourceId: options.mediaSourceId || options.itemId,
      PlaySessionId: options.playSessionId || undefined,
      LiveStreamId: options.liveStreamId || undefined,
      PositionTicks: positionTicks(options),
      // mpv can always seek in a file it has fetched, and saying so is what puts a scrubber in
      // the remote-control clients rather than a dead bar.
      CanSeek: options.canSeek !== false,
      IsPaused: options.isPaused === true,
      IsMuted: options.isMuted === true,
      VolumeLevel: options.volumeLevel === undefined ? undefined : Math.round(options.volumeLevel),
      AudioStreamIndex: options.audioStreamIndex,
      SubtitleStreamIndex: options.subtitleStreamIndex,
      PlayMethod: options.playMethod || PLAY_METHOD_DIRECT,
      RepeatMode: 'RepeatNone',
    };
  }

  // "I have started playing this." Sent once, as playback begins, and it is what makes the item
  // appear as an active session on the server's dashboard.
  //
  // Not called at present: jellyfin-web sends the start itself (see the note where main.js plays a
  // film), and a second one from here counted every play twice. Kept for a playback path with no
  // page behind it, which would have to say it started for itself.
  async reportStart(options = {}) {
    if (!options.itemId) return false;
    const body = this.playbackBody(options);
    return Boolean(await this.request('POST', '/Sessions/Playing', { body }));
  }

  // "I am still here, and this is where." Sent on a timer and on every pause, seek and track
  // change. This is what the resume point is made of, so it is also the call most likely to be
  // in flight when something goes wrong — hence the short timeout and the shrug on failure.
  async reportProgress(options = {}) {
    if (!options.itemId) return false;
    const body = this.playbackBody(options);
    // The server passes EventName on to remote-control clients so their buttons follow ours;
    // 'timeupdate' is the right thing for the periodic tick.
    body.EventName = options.eventName || 'timeupdate';
    return Boolean(await this.request('POST', '/Sessions/Playing/Progress', { body }));
  }

  // "I have stopped." The one report that must not be skipped: it writes the final resume
  // position and it is what tears down a transcode. Send it on every way out — the user
  // stopping, the item ending, mpv dying, the app quitting.
  async reportStopped(options = {}) {
    if (!options.itemId) return false;
    const body = {
      ItemId: options.itemId,
      MediaSourceId: options.mediaSourceId || options.itemId,
      PlaySessionId: options.playSessionId || undefined,
      LiveStreamId: options.liveStreamId || undefined,
      PositionTicks: positionTicks(options),
      Failed: options.failed === true,
    };
    return Boolean(await this.request('POST', '/Sessions/Playing/Stopped', { body }));
  }

  // Mark an item watched, for when it reached the end.
  //
  // Jellyfin will do this itself from a stop report near the end of the runtime, but only if the
  // position it is given is close enough to the runtime for its own threshold — and mpv's last
  // reported position can be a second or two short of it. Saying so explicitly at EOF is the
  // difference between an episode that greys out and one that sits at 99% forever.
  async markPlayed(itemId, userId) {
    const user = userId || this.userId;
    if (!itemId || !user) return false;
    const path = `/Users/${encodeURIComponent(user)}/PlayedItems/${encodeURIComponent(itemId)}`;
    return Boolean(await this.request('POST', path, { body: {} }));
  }
}

module.exports = {
  JellyfinApi,
  secondsToTicks,
  TICKS_PER_SECOND,
  PLAY_METHOD_DIRECT,
  PLAY_METHOD_TRANSCODE,
};
