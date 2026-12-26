// mpv, driven as a separate process over its JSON IPC socket.
//
// This is the playback engine for Jellyfin, and only for Jellyfin: the user's own server has
// no DRM, so there is nothing stopping us handing the original file to a real player instead
// of asking Chromium to decode it. MKV, H.265, DTS/TrueHD, PGS subtitles and 10-bit video all
// direct-play this way, where the browser player forces the server to transcode them.
//
// Two deliberate choices, both load-bearing:
//
//   * A child process over a socket, not libmpv linked into a native addon. mpv is GPLv2+;
//     spawning it is aggregation, and StreamHub's own code stays MIT. Linking it would make
//     the combined binary GPL. It also means no native module to compile per Electron ABI.
//   * One process per viewing session, kept alive with --idle, rather than one per file.
//     Respawning between episodes would tear the video window down and build it again, which
//     the user sees as a flash of the page behind it.
//
// The window: mpv renders into StreamHub's own window by X11 reparenting (--wid). That is
// proven to work here, and it is also why the Jellyfin web view has to be *hidden* while mpv
// is up rather than layered under it — an X11 child window always draws above its parent's
// content. The controls are drawn by mpv itself, from src/mpv-osc.lua, for the same reason.
const { spawn } = require('child_process');
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');
const i18n = require('./i18n');

const { t } = i18n;
const { EventEmitter } = require('events');

// How long to wait for mpv to create its socket before giving up on it.
const CONNECT_TIMEOUT_MS = 5000;
const CONNECT_RETRY_MS = 50;
// A command that never comes back should not leave a promise pending forever.
const COMMAND_TIMEOUT_MS = 10000;
// mpv whose --wid parent window has gone ignores SIGTERM: it is wedged waiting on an X11
// window that no longer exists. Verified. So teardown escalates rather than trusting it.
const KILL_GRACE_MS = 1500;

// Properties worth hearing about unprompted. Everything the OSD, the sleep inhibitor and the
// Jellyfin progress reporting need, and nothing that fires per frame for no reason.
//
// The ids are ours: mpv echoes them back on every change, and they are how a property-change
// event is turned back into a name.
// Note what is deliberately *not* here: `eof-reached`. It only latches while mpv is holding
// the last frame, which is a thing --keep-open=no explicitly stops it doing — verified, it
// never fires for us. "This item finished" is the 'end-file' event with reason 'eof', which is
// what the caller should mark played on.
const OBSERVED = [
  'time-pos',
  'duration',
  'pause',
  'track-list',
  'volume',
  'mute',
  'core-idle',
  'paused-for-cache',
  'media-title',
  // Which audio and subtitle tracks are playing. The controls' own menus and mpv's keys (#, j, v)
  // change these without the app having asked, and the app has to hear about it: the progress
  // reports name the tracks playing, and Jellyfin remembers that choice for the next episode.
  'aid',
  'sid',
  // Embedded, mpv cannot take the screen for itself — the window it draws into is not its own.
  // Its fullscreen button and 'f' key still toggle this property though, so watching it is how
  // that intent reaches the app, which *can* do something about it.
  'fullscreen',
];

// Where to put the IPC socket. XDG_RUNTIME_DIR is the right home for one — it is per-user,
// already mode 0700, and cleaned up at logout — and it is short, which matters because a unix
// socket path has a hard length limit far below PATH_MAX. Fall back to the temp dir when it is
// absent (a bare container, some CI).
//
// The socket carries full control of the player, so it must not be world-writable. mpv creates
// it with the process umask; the containing directory is what actually protects it, hence the
// private subdirectory below.
//
// In the shared temp dir the name is per-user, and the directory is checked rather than trusted:
// /tmp is everyone's, so another user could have made "streamhub" first — or a symlink by that
// name — and mkdir with recursive: true would quietly accept it and put our socket and controller
// script in a place they control.
function socketDir() {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime && path.isAbsolute(runtime)) return path.join(runtime, 'streamhub');
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  return path.join(os.tmpdir(), uid === null ? 'streamhub' : `streamhub-${uid}`);
}

// Make the socket directory if it is missing, and refuse it unless it is a real directory that
// belongs to this user and no one else can get into.
function ensureSocketDir() {
  const dir = socketDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (typeof process.getuid === 'function') {
    if (st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  }
  return dir;
}

// Resolve the mpv to run: the one packaged inside the app if it is there, otherwise whatever
// the system provides. Task 8 ships a bundled binary so this works on a machine with no mpv
// installed; until then, and when running from source, the system one is used.
//
// `process.resourcesPath` is only meaningful in a packaged app, so guard it.
function resolveBinary() {
  const bundled =
    process.resourcesPath && path.join(process.resourcesPath, 'mpv', 'mpv');
  if (bundled) {
    try {
      fs.accessSync(bundled, fs.constants.X_OK);
      return bundled;
    } catch {
      // Not packaged, or packaged without mpv: fall through to the system one.
    }
  }
  return 'mpv';
}

// StreamHub's own on-screen controller, if it is there.
//
// mpv's built-in OSC cannot be recoloured — it exposes layout and transparency and nothing else —
// so matching the app's chrome means replacing it with a script of our own. This finds that
// script and, if it exists, hands back a path mpv can actually open.
//
// The copy is the point. mpv is a separate process, and a packaged app keeps its source inside an
// asar archive, which only this process can read: pointing mpv at a path inside the archive gives
// it a file that does not exist as far as it is concerned. Electron's fs can read out of the
// archive, so the script is copied into the runtime directory once and mpv is pointed at the copy.
//
// Returns null when there is no script, and the caller falls back to mpv's own OSC.
function oscScriptPath() {
  const source = path.join(__dirname, 'mpv-osc.lua');
  try {
    fs.accessSync(source, fs.constants.R_OK);
  } catch {
    return null; // not shipped (yet) — mpv's own controller it is
  }
  try {
    const dir = ensureSocketDir();
    const dest = path.join(dir, 'streamhub-osc.lua');
    fs.copyFileSync(source, dest);
    return dest;
  } catch {
    return null;
  }
}

// The words mpv-osc.lua draws. Kept here as well as there because the script cannot reach the
// catalogs: they are inside the archive, like the script itself was.
function oscStrings() {
  return {
    'Next episode': t('Next episode'),
    'No next episode': t('No next episode'),
    Next: t('Next'),
    'Watch credits': t('Watch credits'),
    Off: t('Off'),
    Track: t('Track'),
    Chapter: t('Chapter'),
    'Ends at': t('Ends at'),
    Audio: t('Audio'),
    Subtitles: t('Subtitles'),
    // The small capitals. Upper-cased here because Lua's upper() only knows ASCII, and by the
    // language's own rules (Turkish i, Greek accents).
    AUDIO: t('Audio').toLocaleUpperCase(i18n.current().lang),
    SUBTITLES: t('Subtitles').toLocaleUpperCase(i18n.current().lang),
    SUBS: t('SUBS'),
    TIMING: t('TIMING'),
    OFF: t('OFF'),
    ON: t('ON'),
    'in sync with the file': t('in sync with the file'),
    '%.1f s later': t('%.1f s later'),
    '%.1f s earlier': t('%.1f s earlier'),
  };
}

// The oldest mpv everything here is known to work against. Older ones still play: what goes
// missing is at the edges — the keys the controls rebind lean on script bindings, and an mpv that
// predates 0.35 has been seen to lack properties the controls read. So it is said in the log, where
// someone diagnosing "the controls do not quite work" will look, rather than refused.
const MIN_VERSION = [0, 35];

// "mpv 0.35.1", "mpv v0.38.0-dirty", "mpv 0.36.0-git-1234abc": the major and minor, or null for a
// build that does not say (a git snapshot with only a hash, say), which is given the benefit of the
// doubt.
function parseVersion(text) {
  const m = /\bv?(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? [Number(m[1]), Number(m[2])] : null;
}

// Whether the user reads a 24-hour clock, for the "Ends at" line in the controls. mpv has no
// reliable idea — what strftime does with %p under it depends on a C locale it may not have — so
// the app works it out from its own locale and passes the answer in. Electron is asked for that
// locale when it is there; the harness that runs this without Electron gets the environment's.
function clockPreference() {
  let locale;
  try {
    // eslint-disable-next-line global-require
    const { app } = require('electron');
    if (app && typeof app.getLocale === 'function') locale = app.getLocale() || undefined;
  } catch {
    /* not under Electron */
  }
  try {
    const cycle = new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions().hourCycle;
    return cycle === 'h23' || cycle === 'h24' ? '24h' : '12h';
  } catch {
    return '12h';
  }
}

// Is there an mpv we can actually run? Used to decide whether to offer mpv playback at all,
// so the Jellyfin view can fall back to the browser player instead of failing at play time.
function isAvailable() {
  const bin = resolveBinary();
  if (bin !== 'mpv') return true; // the bundled one, already checked executable
  const dirs = (process.env.PATH || '').split(path.delimiter);
  return dirs.some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, 'mpv'), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

// Clear up after a StreamHub that did not exit cleanly.
//
// mpv outlives us if the app is killed rather than closed — the 'closed' handler that would have
// stopped it never runs — and an mpv whose --wid window has been destroyed sits there ignoring
// SIGTERM, holding the GPU and the audio device indefinitely. Verified: one was found still
// running eleven minutes after its parent had gone.
//
// Each socket is named for the app process that created it, so a socket whose owner is no longer
// alive names an mpv nobody is driving. Only a process whose command line contains that exact
// socket path — inside our own runtime directory — is touched, so this cannot reach an mpv the
// user started themselves.
function sweepOrphans() {
  if (process.platform !== 'linux') return;
  const dir = socketDir();
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return; // no directory yet, nothing to clean
  }

  for (const name of names) {
    const match = /^mpv-(\d+)-\d+\.sock$/.exec(name);
    if (!match) continue;
    const owner = Number(match[1]);
    try {
      process.kill(owner, 0);
      continue; // the app that made this socket is still running; leave it alone
    } catch {
      // owner is gone — this socket is stale
    }

    const socketPath = path.join(dir, name);
    try {
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        let cmdline = '';
        try {
          cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8');
        } catch {
          continue; // process vanished, or not ours to read
        }
        if (!cmdline.includes(socketPath)) continue;
        try {
          // SIGKILL rather than SIGTERM: this is precisely the state mpv refuses to leave politely.
          process.kill(Number(entry), 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* /proc unreadable; the socket is still worth removing */
    }
    try {
      fs.rmSync(socketPath, { force: true });
    } catch {
      /* nothing more to do about it */
    }
  }
}

/**
 * One mpv process and the socket that drives it.
 *
 * Emits:
 *   'property'  (name, value) — an observed property changed
 *   'file-loaded'             — a file is open and its tracks are known
 *   'end-file'   (reason)     — playback of one file finished ('eof', 'stop', 'error', …)
 *   'error'      (Error)      — mpv could not be started, or the socket died mid-session
 *   'exit'       (code)       — the process is gone, for any reason
 *
 * Nothing here knows what Jellyfin is: it takes a URL and reports what mpv says about it.
 */
class Mpv extends EventEmitter {
  // `extraArgs` is appended last, so it can override anything above it. It exists for the two
  // cases that genuinely need to differ from the defaults: a harness running without a window
  // (--vo=null), and any per-machine tuning a later setting might expose. It is not a general
  // pass-through for user input — nothing reaches it from a web view.
  constructor({ wid, binary, extraArgs, hwdec } = {}) {
    super();
    this.wid = wid;
    this.hwdec = hwdec;
    this.binary = binary || resolveBinary();
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs : [];
    this.proc = null;
    this.socket = null;
    this.socketPath = null;
    this.nextRequestId = 1;
    this.pending = new Map(); // request_id -> { resolve, reject, timer }
    this.buffer = '';
    this.stopping = false;
  }

  // Spawn mpv and connect to its socket. Resolves once the socket is answering, so callers can
  // issue commands immediately afterwards.
  async start() {
    if (this.proc) throw new Error('mpv already started');
    this.stopping = false;

    // 0o700 and ours: the socket inside is the player's full control surface, and the directory
    // is what keeps other users off it.
    const dir = ensureSocketDir();
    // Before adding one of our own, clear out any left by an app instance that died.
    sweepOrphans();
    this.socketPath = path.join(dir, `mpv-${process.pid}-${Date.now()}.sock`);
    // A stale socket from a crashed run would make mpv refuse to bind.
    await fs.promises.rm(this.socketPath, { force: true });

    const args = [
      `--input-ipc-server=${this.socketPath}`,
      // Never read the user's ~/.config/mpv. Their own config can set a video output, a
      // profile or a script that breaks playback in here, and they would reasonably blame
      // StreamHub for it. This player is ours; theirs is untouched.
      '--no-config',
      // mpv draws its own controls and takes its own keys.
      //
      // This is the opposite of what it looked like at first. The intent was for StreamHub to
      // draw the player UI in a transparent window over the video, and for mpv to render
      // nothing but frames. That is not possible here: an Electron window cannot be made to
      // composite above the window mpv is rendering into — tested against every combination of
      // parenting, always-on-top and window type. mpv's own OSC is drawn *inside* mpv's window,
      // so it is the one overlay that works by construction.
      '--input-default-bindings',
      '--input-vo-keyboard=yes',
      // Stay alive between files so switching episodes does not tear the window down.
      '--idle=yes',
      // Keep the window up while idle, so there is never a hole where the page shows through.
      '--force-window=yes',
      '--keep-open=no',
      // Inside another app's window, mpv must not try to own the screen. When it has a window of
      // its own instead this is dropped: a borderless top-level window is one the user cannot
      // move or close by hand, and some window managers will not fullscreen it properly either.
      ...(this.wid !== undefined && this.wid !== null ? ['--no-border'] : []),
      '--fullscreen=no',
      // Decode on the graphics card, which --no-config above would otherwise leave off: mpv's own
      // default is software, and a 4K HEVC remux decoded on the processor is several cores for the
      // length of a film. auto-safe only picks the decoders mpv considers reliable (VA-API, NVDEC)
      // and falls back to software for anything they cannot take, so it cannot cost a film. The
      // app's "decode on the graphics card" setting turns this off along with Chromium's.
      `--hwdec=${this.hwdec === false ? 'no' : 'auto-safe'}`,
      // A network stream off the user's own server: read well ahead so a busy NAS or a Wi-Fi
      // hiccup is absorbed by the cache rather than seen as a stall.
      '--cache=yes',
      '--demuxer-max-bytes=512MiB',
      '--demuxer-max-back-bytes=128MiB',
      // Quiet, but not silent: errors still reach the log, which is how a failed direct play
      // gets diagnosed.
      '--msg-level=all=error',
      // No yt-dlp. Every file here is a stream off the user's own server, and on any failed open
      // — a 401, a 404, the server down — mpv would otherwise hand the token-bearing URL to
      // yt-dlp, on a command line every local user can read, and make the error seconds late.
      '--ytdl=no',
    ];
    // Under XWayland the X11 EGL context is the one that works; letting mpv autodetect can
    // land it on a Wayland context that cannot reparent into an X11 window id.
    // Whose controls to draw. Ours if we have them — mpv's built-in OSC cannot be given the
    // app's colours — otherwise mpv's, which is a working player rather than no player at all.
    const osc = oscScriptPath();
    this.ownControls = Boolean(osc);
    if (osc) {
      args.push(
        '--no-osc',
        `--script=${osc}`,
        `--script-opts=streamhub-clock=${clockPreference()}`,
      );
    } else {
      // mpv's OSC draws a title bar with minimise/maximise/close buttons whenever it believes it
      // owns a borderless window, which it does here because of --no-border above. Inside
      // StreamHub's own window those control a window with no visible edges, and "close" would
      // close our host out from under the video.
      args.push('--osc', '--script-opts=osc-windowcontrols=no');
    }

    if (this.wid !== undefined && this.wid !== null) {
      args.push(`--wid=${this.wid}`, '--gpu-context=x11egl');
    }
    args.push(...this.extraArgs);

    this.spawnError = null;
    this.proc = spawn(this.binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // What our controls say, in the app's language: read by tr() in mpv-osc.lua.
      env: { ...process.env, STREAMHUB_STRINGS: JSON.stringify(oscStrings()) },
    });

    // Both pipes are read, and stdout matters more than it looks: with no terminal to write to,
    // mpv sends its log to stdout, not stderr. Left unread, the pipe fills — 64 KiB of decode
    // warnings over a long session is enough — and mpv's core blocks on the write: the film
    // freezes and every command times out.
    //
    // Jellyfin's URLs carry the access token as a query parameter (api_key, or ApiKey in current
    // releases), and mpv prints the URL it failed to open. That would put a working credential
    // into the journal, so it is taken out on the way past.
    //
    // A line at a time, not a pipe chunk at a time. Where a chunk ends is up to the kernel, not
    // mpv, and one that ended inside "api_key=" left neither half matching the pattern — the whole
    // token went to the journal — while one ending inside the token let its tail through. Each pipe
    // keeps its own unfinished line, so stdout and stderr cannot splice into each other, and a run
    // of output with no newline at all is let out once it is large rather than held without limit.
    const log = (line) => {
      const text = String(line)
        .replace(/([?&](?:api_key|apikey|X-Emby-Token)=)[^&\s]+/gi, '$1[redacted]')
        .trim();
      // eslint-disable-next-line no-console
      if (text) console.warn('[mpv]', text);
    };
    const lineLogger = (stream) => {
      let rest = '';
      const flush = () => {
        if (rest) log(rest);
        rest = '';
      };
      stream.on('data', (d) => {
        rest += String(d);
        const lines = rest.split('\n');
        rest = lines.pop();
        lines.forEach(log);
        if (rest.length > 65536) flush();
      });
      stream.on('end', flush);
      stream.on('close', flush);
    };
    lineLogger(this.proc.stdout);
    lineLogger(this.proc.stderr);
    this.proc.on('error', (err) => {
      // A binary that could not be started at all (ENOENT, EACCES) gets 'error' and never 'exit'.
      // Let go of it now, so connect() stops waiting on a process that does not exist; start()
      // rejects with the reason, and that is the one error the caller reports.
      if (this.proc && this.proc.pid === undefined) {
        this.proc = null;
        this.spawnError = err;
        return;
      }
      this.emit('error', err);
    });
    this.proc.on('exit', (code) => {
      this.proc = null;
      this.failAllPending(new Error('mpv exited'));
      // Take the socket file with it. mpv does not remove its own when it is killed or crashes, and
      // a quit that did not come through stop() — mpv falling over, a key that still ends it —
      // otherwise left a dead mpv-<pid>-<time>.sock behind for every one, which sweepOrphans will
      // not touch while this app is still running. Taken out of the field before the removal is
      // started, so a stop() finishing at the same moment and the next start() cannot both act on
      // the same name.
      const sock = this.socketPath;
      this.socketPath = null;
      if (sock) fs.rm(sock, { force: true }, () => {});
      this.emit('exit', code);
    });

    await this.connect();
    await this.observeAll();
    await this.bindKeys();
    this.checkVersion();
  }

  // Say so, once, when this mpv is older than the one the app is built against. See MIN_VERSION.
  // Asked over the socket rather than by running `mpv --version`: the process is already up, and
  // a second spawn on the main process's path to the first frame is a cost for a log line.
  checkVersion() {
    this.getProperty('mpv-version')
      .then((text) => {
        const version = parseVersion(text);
        if (!version) return;
        const [major, minor] = version;
        if (major > MIN_VERSION[0] || (major === MIN_VERSION[0] && minor >= MIN_VERSION[1])) return;
        // eslint-disable-next-line no-console
        console.warn(
          `[mpv] ${text} is older than ${MIN_VERSION.join('.')}; playback works, but some of the ` +
            'player controls may not. A newer mpv fixes it.',
        );
      })
      .catch(() => {});
  }

  /**
   * Keys that have to mean something different in here than they do in a standalone mpv.
   *
   * While a film is playing mpv has the keyboard, so mpv's idea of "quit" is the quickest way
   * back to the library — and mpv's default for it is to
   * end the process, which would leave nothing to start the next episode with.
   *
   * So both of the keys a person reaches for to get out of something are turned into a message
   * to the app instead. The app decides what leaving means (see the handler in player.js): out of
   * fullscreen if it is fullscreen, otherwise back to the library, with mpv left running and idle.
   *
   * This is the fallback now, not the mechanism. The `keybind` command only exists from mpv 0.37,
   * and the mpv a Debian or Ubuntu user gets from apt is older — there every one of these failed in
   * silence and Escape went back to meaning "leave fullscreen", q to "quit". StreamHub's own
   * controls (src/mpv-osc.lua) bind the same keys as script bindings, which work on any mpv, and
   * which win over these where both exist; they also own the quietened subtitle-timing and volume
   * keys, which used to be set here. What is left here covers mpv's built-in controller, when the
   * app's could not be loaded, on an mpv new enough to take it.
   */
  bindKeys() {
    return Promise.all(
      // Q quits and writes a resume file into the user's own mpv state, STOP and POWER end the
      // process, and closing mpv's own window (Wayland) does too — all of them read by the app as
      // mpv going away — so they mean the same as Escape here. So do Ctrl+W and Ctrl+C, which mpv
      // also binds to quit: Ctrl+W is what anyone used to a browser presses to close something,
      // and inside the film it killed mpv outright rather than leaving fullscreen or the film.
      ['ESC', 'q', 'Q', 'STOP', 'POWER', 'CLOSE_WIN', 'ctrl+w', 'ctrl+c'].map((key) =>
        this.command('keybind', key, 'script-message streamhub-escape').catch(() => {}),
      ),
    );
  }

  // mpv creates the socket a moment after it starts, so connecting is a retry loop rather than
  // a single attempt. Bounded, so a binary that dies immediately fails fast instead of hanging.
  async connect() {
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    for (;;) {
      if (!this.proc) {
        throw new Error(
          this.spawnError
            ? `could not start mpv: ${this.spawnError.message}`
            : 'mpv exited before its socket appeared',
        );
      }
      try {
        this.socket = await this.tryConnectOnce();
        break;
      } catch (err) {
        if (Date.now() >= deadline) {
          throw new Error(`could not connect to mpv: ${err.message}`);
        }
        await new Promise((r) => setTimeout(r, CONNECT_RETRY_MS));
      }
    }

    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk) => this.onData(chunk));
    this.socket.on('error', (err) => {
      if (!this.stopping) this.emit('error', err);
    });
    this.socket.on('close', () => {
      this.socket = null;
      this.failAllPending(new Error('mpv socket closed'));
    });
  }

  tryConnectOnce() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      const onError = (err) => {
        sock.destroy();
        reject(err);
      };
      sock.once('error', onError);
      sock.once('connect', () => {
        sock.removeListener('error', onError);
        resolve(sock);
      });
    });
  }

  // mpv speaks line-delimited JSON in both directions. A read can split mid-line, so hold the
  // remainder until its newline arrives.
  onData(chunk) {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.onLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // not JSON; mpv occasionally writes a stray line, and it is not ours to act on
    }

    // A reply to something we asked.
    if (msg.request_id !== undefined && this.pending.has(msg.request_id)) {
      const entry = this.pending.get(msg.request_id);
      this.pending.delete(msg.request_id);
      clearTimeout(entry.timer);
      if (msg.error && msg.error !== 'success') {
        entry.reject(new Error(`mpv: ${msg.error}`));
      } else {
        entry.resolve(msg.data);
      }
      return;
    }

    if (!msg.event) return;
    if (msg.event === 'property-change') {
      this.emit('property', msg.name, msg.data);
      return;
    }
    if (msg.event === 'file-loaded') {
      this.emit('file-loaded');
      return;
    }
    if (msg.event === 'end-file') {
      // mpv's own words for why, on an error: 'loading failed', 'unrecognized file format' and
      // the like. Passed along so the player can tell the page a network failure from a file it
      // cannot decode.
      this.emit('end-file', msg.reason, typeof msg.file_error === 'string' ? msg.file_error : '');
      return;
    }
    // A key bound to `script-message` arrives as a client-message. It is how mpv, which owns the
    // keyboard while it is on screen, hands an intention back to the app.
    if (msg.event === 'client-message' && Array.isArray(msg.args) && msg.args.length) {
      this.emit('client-message', msg.args[0], msg.args.slice(1));
    }
  }

  // Send a command and wait for its reply. Every command carries a request_id so replies can be
  // matched even though several may be in flight at once.
  command(...args) {
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new Error('mpv is not connected'));
        return;
      }
      const requestId = this.nextRequestId;
      this.nextRequestId += 1;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`mpv command timed out: ${args[0]}`));
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, reject, timer });
      this.socket.write(`${JSON.stringify({ command: args, request_id: requestId })}\n`);
    });
  }

  observeAll() {
    return Promise.all(
      OBSERVED.map((name, i) => this.command('observe_property', i + 1, name).catch(() => {})),
    );
  }

  getProperty(name) {
    return this.command('get_property', name);
  }

  setProperty(name, value) {
    return this.command('set_property', name, value);
  }

  /**
   * Open a URL.
   *
   * Start position, track selection and HTTP headers are set as properties *before* loadfile
   * rather than passed as its per-file options argument. That is deliberate: mpv changed
   * loadfile's signature (an `index` parameter was inserted before `options` in 0.38), so the
   * positional form means something different depending on the mpv in play. Properties have
   * been stable throughout, and this module has to work against both a bundled mpv and
   * whatever the system happens to have.
   */
  async load(url, { startSeconds = 0, audioId, subtitleId, headers, transcoding = false } = {}) {
    // A header list is how the Jellyfin access token reaches the server: the stream URL is
    // authenticated, and mpv is a separate process that knows nothing about the web view's
    // session.
    // Always set this, even to nothing.
    //
    // It is a persistent property, so headers left from the last item are still armed for the
    // next one — after signing into a different account the previous token would ride along with
    // the new stream's own credentials, which some servers answer with a 401.
    //
    // Names and values are filtered rather than trusted. They arrive from a web page and mpv
    // joins them with CRLF into ffmpeg's header option, so a newline in a value writes headers of
    // the page's choosing into the request.
    const fields = [];
    for (const [name, value] of Object.entries(headers || {})) {
      const key = String(name).replace(/[^A-Za-z0-9!#$%&'*+.^_`|~-]/g, '');
      const val = String(value).replace(/[\r\n]/g, ' ').trim();
      if (key && val) fields.push(`${key}: ${val}`);
    }
    await this.setProperty('http-header-fields', fields).catch(() => {});
    // Unpaused, always. pause is a player-wide property and survives the file it was set on, so a
    // film paused before it was left (or paused by the app when the user switched away) made the
    // next one open paused — with the page showing it as playing.
    await this.setProperty('pause', false).catch(() => {});
    // The position is the file's own clock for a transcode. The server starts a resumed
    // transcode at the resume point with its timestamps kept (CopyTimestamps), and mpv's default
    // rebases them to zero — so it reported the time since the transcode began, and the resume
    // point went back to the start. A transcode also cannot be seeked into, so no start position.
    await this.setProperty('rebase-start-time', transcoding ? 'no' : 'yes').catch(() => {});
    await this.setProperty(
      'start',
      !transcoding && startSeconds > 0 ? String(startSeconds) : 'none',
    ).catch(() => {});
    // 'auto' rather than 'no': the server's default track is the right one until the user says
    // otherwise, and mpv picks it the same way any player would.
    await this.setProperty('aid', audioId === undefined ? 'auto' : audioId).catch(() => {});
    await this.setProperty('sid', subtitleId === undefined ? 'auto' : subtitleId).catch(
      () => {},
    );
    await this.command('loadfile', url, 'replace');
  }

  play() {
    return this.setProperty('pause', false);
  }

  pause() {
    return this.setProperty('pause', true);
  }

  // Absolute seek, in seconds. 'exact' because a seek bar the user dragged should land where
  // they dropped it rather than at the nearest keyframe.
  seek(seconds) {
    return this.command('seek', seconds, 'absolute+exact');
  }

  setVolume(percent) {
    return this.setProperty('volume', Math.max(0, Math.min(100, percent)));
  }

  setMuted(muted) {
    return this.setProperty('mute', Boolean(muted));
  }

  setAudioTrack(id) {
    return this.setProperty('aid', id === null ? 'no' : id);
  }

  setSubtitleTrack(id) {
    return this.setProperty('sid', id === null ? 'no' : id);
  }

  // Stop playing but leave the process up, so the next item does not pay to start mpv again.
  stopPlayback() {
    return this.command('stop').catch(() => {});
  }

  /**
   * Shut mpv down and clean up after it.
   *
   * Escalates deliberately: 'quit' over the socket is the polite exit, SIGTERM if the socket
   * has already gone, and SIGKILL if neither lands. That last step is not paranoia — an mpv
   * whose --wid parent window has been destroyed sits there ignoring SIGTERM, which would
   * otherwise leave a stray process holding the GPU every time the window closed.
   */
  async stop() {
    this.stopping = true;
    const proc = this.proc;

    if (this.socket) {
      try {
        this.socket.write(`${JSON.stringify({ command: ['quit'] })}\n`);
      } catch {
        // socket already gone; the signals below are the fallback
      }
    }

    if (proc) {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(term);
          clearTimeout(hard);
          resolve();
        };
        proc.once('exit', done);
        const term = setTimeout(() => {
          try {
            proc.kill('SIGTERM');
          } catch {
            /* already gone */
          }
        }, KILL_GRACE_MS / 2);
        const hard = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            /* already gone */
          }
          done();
        }, KILL_GRACE_MS);
      });
    }

    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.proc = null;
    this.failAllPending(new Error('mpv stopped'));

    if (this.socketPath) {
      await fs.promises.rm(this.socketPath, { force: true }).catch(() => {});
      this.socketPath = null;
    }
  }

  failAllPending(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}

module.exports = { Mpv, isAvailable, resolveBinary };
