// What a crash leaves behind, on this machine and nowhere else.
//
// A renderer that dies takes its evidence with it. Chromium has its own crash handler (Crashpad),
// but Electron only starts it when asked, and until it was asked there was nothing: no minidump, a
// truncated core in systemd-coredump at best, and a blank pane. So three things, all local:
//
//   * Crashpad, started with uploading off. A crash in any process — the main one, the GPU one, a
//     renderer, a utility process — writes a minidump into app.getPath('crashDumps')
//     (~/.config/streamhub/Crashpad), which can be symbolized against Electron's published symbols.
//     Nothing is sent anywhere: there is no submitURL, and uploadToServer is false.
//
//   * A crash log, ~/.config/streamhub/logs/crashes.log, one JSON object per line: which process,
//     why (Chromium's reason and exit code), which page it was showing, and the minidump it left.
//     The minidump says *where* it crashed; this says what the app was doing at the time, which a
//     stack alone does not.
//
//   * Optionally, the workers a page starts (see trackWorkers), because the crashes this was
//     written for all died on a page's DedicatedWorker thread, and nothing else in the app can see
//     which worker that was.
//
// Every write here is synchronous and swallowed on failure. These are rare events, and the one
// thing a crash log must never do is take the app down with it.

const fs = require('fs');
const path = require('path');
const { app, crashReporter } = require('electron');

// Kept small and rotated once: the log is for the last few crashes, not a history.
const MAX_LOG_BYTES = 512 * 1024;
// A worker URL can be a data: URL the size of a script. The log wants the address, not the code.
const MAX_URL_CHARS = 400;

// Opt in to the worker log with either of these. Off by default because it attaches the DevTools
// protocol to every service view, which is cheap but not free, and is exactly the kind of change
// that could make a crash go away while it is being looked for.
const LOG_WORKERS =
  process.argv.includes('--streamhub-log-workers') || process.env.STREAMHUB_LOG_WORKERS === '1';

function logDir() {
  return path.join(app.getPath('userData'), 'logs');
}

// An address as the logs keep it: where the page was, never what it was carrying.
//
// The docs ask for these files in bug reports, and a renderer is quite likely to go down mid sign-in
// — a popup sitting on an OAuth redirect has its credential in the address itself (?code=,
// #access_token=, id_token=, a magic link's token), and an ad frame's query is the account's
// membership, country and request ids. So the query and fragment are dropped, and only marked as
// having been there. Anything that is not http(s) keeps only its scheme, bar about: (about:blank is
// worth knowing) and the app's own file: pages, which keep their file name but not the home folder
// leading to it. A blob: keeps the origin it was made by. A string that is not a URL at all — the
// 'iframe' placeholder — is kept as it is.
function clip(s) {
  const str = typeof s === 'string' ? s : '';
  let out = str;
  try {
    const u = new URL(str);
    const rest = u.search || u.hash ? '?…' : '';
    if (u.protocol === 'http:' || u.protocol === 'https:') out = `${u.origin}${u.pathname}${rest}`;
    else if (u.protocol === 'blob:') {
      let origin = '';
      try {
        origin = new URL(u.pathname).origin;
      } catch {
        // An opaque blob: nothing more to say about where it came from.
      }
      out = `blob:${origin}`;
    } else if (u.protocol === 'about:') out = `about:${u.pathname}${rest}`;
    else if (u.protocol === 'file:') out = `file:…/${u.pathname.split('/').pop()}${rest}`;
    else out = `${u.protocol}…`;
  } catch {
    // Not a URL: kept.
  }
  return out.length > MAX_URL_CHARS ? `${out.slice(0, MAX_URL_CHARS)}…` : out;
}

function append(name, entry) {
  try {
    const dir = logDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      // No file yet: nothing to rotate.
    }
    const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    // A full disk or a read-only profile. The crash still happened; it just goes unrecorded.
  }
}

// The versions a minidump has to be symbolized against, in every entry, so a log copied off the
// machine on its own still says which symbols to fetch.
function versions() {
  return {
    app: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  };
}

// Crashpad, before anything else starts a child process: a renderer or GPU process started before
// this has no handler watching it. Called from the top of main.js, once the single-instance lock is
// held (a second instance quits straight away, and has nothing worth catching).
function startCrashReporter() {
  try {
    crashReporter.start({
      uploadToServer: false,
      // The system's handler too (systemd-coredump on most distributions). Crashpad writes its
      // minidump first and then hands the signal on, so this keeps the core dumps coming as well.
      ignoreSystemCrashHandler: false,
      globalExtra: { appimage: process.env.APPIMAGE ? 'yes' : 'no' },
    });
  } catch (err) {
    append('crashes.log', { event: 'crash-reporter-failed', error: String(err && err.message) });
  }
}

// The minidumps Crashpad has written since a given moment. A dump is written while the process is
// dying, so the event below usually arrives before it is on disk — this is asked a few seconds
// later. Uploads are off, so reports stay in "pending" (or "completed" in some builds); both are
// looked in.
function dumpsSince(sinceMs) {
  const root = app.getPath('crashDumps');
  const found = [];
  for (const sub of ['pending', 'completed', 'new']) {
    const dir = path.join(root, sub);
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.dmp')) continue;
      const file = path.join(dir, name);
      try {
        if (fs.statSync(file).mtimeMs >= sinceMs - 2000) found.push(file);
      } catch {
        // Moved between the listing and the stat (pending → completed): the next look finds it.
      }
    }
  }
  return found;
}

function noteDumps(id, sinceMs) {
  setTimeout(() => {
    const dumps = dumpsSince(sinceMs);
    append('crashes.log', { event: 'minidumps', for: id, dumps: dumps.length ? dumps : 'none found' });
  }, 5000);
}

// Live workers per webContents, filled in by trackWorkers. Read when a page's renderer dies, so the
// crash entry can say which workers it had running at the time.
const liveWorkers = new Map();

let crashCount = 0;

// Every process death the app can hear about, written down. `describe(wc)` is the app's own name
// for a webContents (which service, which pane) — passed in so this module knows nothing about
// views.
function watchCrashes(describe) {
  app.on('render-process-gone', (_e, wc, details) => {
    if (!details || details.reason === 'clean-exit') return;
    const id = `renderer-${Date.now()}-${(crashCount += 1)}`;
    let url = '';
    let label = null;
    try {
      url = wc.getURL();
      label = describe ? describe(wc) : null;
    } catch {
      // The webContents went with it; the reason is still worth having.
    }
    const workers = liveWorkers.get(wc.id);
    append('crashes.log', {
      event: 'render-process-gone',
      id,
      reason: details.reason,
      exitCode: details.exitCode,
      url: clip(url),
      view: label,
      workers: workers
        ? Array.from(workers.values()).map((w) => ({
            type: w.type,
            url: w.url,
            // 'page' is in the process that died; an iframe's address means it ran in another.
            frame: w.frame,
            ageS: Math.round(((w.ended || Date.now()) - w.started) / 1000),
            // Ended in the last few seconds: almost always with the process, just before the
            // crash was reported.
            ...(w.ended ? { endedWithCrash: true } : {}),
          }))
        : LOG_WORKERS
          ? []
          : 'not tracked (start with --streamhub-log-workers)',
      ...versions(),
    });
    noteDumps(id, Date.now());
  });

  app.on('child-process-gone', (_e, details) => {
    if (!details || details.reason === 'clean-exit') return;
    const id = `child-${Date.now()}-${(crashCount += 1)}`;
    append('crashes.log', {
      event: 'child-process-gone',
      id,
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      serviceName: details.serviceName,
      name: details.name,
      ...versions(),
    });
    noteDumps(id, Date.now());
  });

  // Every webContents the app makes — service views, their sign-in popups, the sidebar — from
  // before its first load, which is before any page script can have started a worker.
  if (LOG_WORKERS) app.on('web-contents-created', (_e, wc) => trackWorkers(wc));

  append('crashes.log', {
    event: 'started',
    crashDumps: app.getPath('crashDumps'),
    workerLog: LOG_WORKERS,
    sandbox: !process.argv.includes('--no-sandbox'),
    ...versions(),
  });
}

// Which workers a page starts, and what they load — through the DevTools protocol's auto-attach,
// which sees every dedicated worker the moment it is created, blob: and data: ones included, and in
// cross-origin iframes as well as the page. Nothing is put into the page: no constructor is
// wrapped, nothing runs in its world, and no Debugger or Runtime domain is enabled (which is what
// would change how V8 compiles the page). Workers are not paused at start.
//
// Written to ~/.config/streamhub/logs/workers.log. Only with --streamhub-log-workers.
function trackWorkers(wc) {
  if (!LOG_WORKERS || !wc || wc.isDestroyed()) return;
  const dbg = wc.debugger;
  const workers = new Map(); // sessionId → { type, url, frame, started, ended }
  liveWorkers.set(wc.id, workers);

  const autoAttach = (sessionId) =>
    dbg
      .sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId)
      .catch(() => {});

  const ensure = () => {
    if (wc.isDestroyed()) return;
    if (!dbg.isAttached()) {
      try {
        dbg.attach('1.3');
      } catch (err) {
        // DevTools open on it already, or the renderer gone. Said once per load, not retried.
        append('workers.log', { event: 'attach-failed', page: clip(wc.getURL()), error: String(err && err.message) });
        return;
      }
    }
    autoAttach(undefined);
  };

  // Cross-origin iframes by session, so a worker can be said to belong to one. That matters for
  // reading a crash: an iframe from another site runs in a process of its own, and so do its
  // workers — a page's crash entry lists them, but they were not in the process that died. An
  // iframe is attached before it has navigated (its address is still empty then), so its address
  // is asked for when a worker turns up in it.
  const frames = new Map(); // sessionId → targetId

  const frameUrl = (targetId) =>
    dbg
      .sendCommand('Target.getTargetInfo', { targetId })
      .then((r) => clip((r && r.targetInfo && r.targetInfo.url) || 'iframe'))
      .catch(() => 'iframe');

  // A dead renderer's workers detach a moment *before* render-process-gone arrives, so a worker is
  // kept for a few seconds after it ends — long enough for the crash entry to still list it, marked
  // as having ended with the process.
  const ENDED_KEEP_MS = 5000;

  dbg.on('message', (_e, method, params, parentSession) => {
    if (method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = params || {};
      if (!targetInfo) return;
      // Workers start workers, and cross-origin iframes have their own: follow every level down.
      autoAttach(sessionId);
      if (targetInfo.type === 'iframe') {
        frames.set(sessionId, targetInfo.targetId);
        return;
      }
      const parentWorker = parentSession ? workers.get(parentSession) : null;
      const info = {
        type: targetInfo.type,
        url: clip(targetInfo.url),
        frame: parentWorker ? parentWorker.frame : 'page',
        started: Date.now(),
        ended: 0,
      };
      workers.set(sessionId, info);
      const inFrame = parentSession && frames.get(parentSession);
      Promise.resolve(inFrame ? frameUrl(inFrame) : info.frame).then((frame) => {
        info.frame = frame;
        append('workers.log', {
          event: 'worker-start',
          page: wc.isDestroyed() ? '' : clip(wc.getURL()),
          wc: wc.id,
          type: info.type,
          url: info.url,
          frame,
        });
      });
    } else if (method === 'Target.detachedFromTarget') {
      const sessionId = params && params.sessionId;
      frames.delete(sessionId);
      const info = workers.get(sessionId);
      if (!info || info.ended) return;
      info.ended = Date.now();
      setTimeout(() => {
        if (workers.get(sessionId) === info) workers.delete(sessionId);
      }, ENDED_KEEP_MS);
      append('workers.log', {
        event: 'worker-end',
        wc: wc.id,
        type: info.type,
        url: info.url,
        frame: info.frame,
        ageS: Math.round((info.ended - info.started) / 1000),
      });
    }
  });

  // A crashed renderer drops the attachment with it. Each new load attaches again (a no-op when it
  // still is); a navigation's old workers are removed by their own detach events.
  wc.on('did-start-loading', ensure);
  // A dead renderer sends no detach for its workers. The crash entry (watchCrashes) reads the list
  // first — it is cleared a turn later, whichever order the two listeners run in.
  wc.on('render-process-gone', () =>
    setImmediate(() => {
      workers.clear();
      frames.clear();
    }),
  );
  wc.once('destroyed', () => liveWorkers.delete(wc.id));
}

module.exports = { startCrashReporter, watchCrashes, trackWorkers, LOG_WORKERS, append };
