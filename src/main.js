const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');
const {
  app,
  BaseWindow,
  BrowserWindow,
  WebContentsView,
  components,
  ipcMain,
  dialog,
  Menu,
  Tray,
  nativeImage,
  net,
  powerSaveBlocker,
  screen,
  session,
  shell,
} = require('electron');

const { autoUpdater } = require('electron-updater');

const configStore = require('./config');
const { normalizeServerUrl, needsWidevine, CHROME_UA } = require('./services');
const { ViewManager, GRID_LAYOUTS } = require('./views');
const { adblocker } = require('./adblock');
const { cleanEnhance } = require('./enhance');
const { Mpris } = require('./mpris');
const { registerMediaKeys, unregisterMediaKeys } = require('./shortcuts');
const { Player } = require('./player');
const { jellyfinShellJs } = require('./jellyfin-shell');
const { JellyfinApi } = require('./jellyfin-api');
const displayScale = require('./display-scale');
const icons = require('./icons');
const crashlog = require('./crashlog');
const i18n = require('./i18n');

const { t } = i18n;

// The browser every webContents claims to be when nothing more specific was set on it. A popup a
// service opens — a sign-in window, mostly — is a webContents of its own that takes neither its
// session's UA nor one set on it afterwards (setUserAgent only reaches navigations main starts), so
// its navigator.userAgent said "… streamhub/x Electron/y" under Sec-CH-UA headers and a
// userAgentData claiming Google Chrome. Set before any window or view exists, so none of them
// starts out with the old one. Nothing in src/ui reads navigator.userAgent.
app.userAgentFallback = CHROME_UA;

// StreamHub runs natively on Wayland wherever there is a Wayland session — Electron's own choice
// when no --ozone-platform is given — and on X11 everywhere else.
//
// It used to move itself onto X11 on every Wayland session, so that Jellyfin's mpv could draw
// inside the app: mpv can only be handed another program's window on X11 (--wid), with no such
// support on Wayland and none planned. That cost every other service its playback. Under XWayland
// Chromium has no trustworthy vblank to schedule frames against, and even with vsync off (see
// smoothPlaybackApplies below) Netflix dropped 1–2% of its frames in phases that came and went
// every few minutes — read by Netflix as a player that cannot keep up, so it flushed its buffer,
// paused, and stepped a 1080p film down to 342p. The same AppImage on native Wayland, measured on
// the same 60Hz 4K monitor under Hyprland: no dropped frames in 27 minutes, no stalls, 1080p
// throughout.
//
// What Wayland costs is Jellyfin's embedding: there mpv opens a window of its own beside the app
// instead (see player.js). Anyone who would rather have it embedded can still ask for X11 on the
// command line with --ozone-platform=x11, and everything X11-specific — the XWayland vsync
// workaround, the Hyprland scale detection, mpv's --wid — keys off that flag, not off the session.


// Name the keyring to use, rather than letting Chromium work it out each launch.
//
// Cookies — the logins — are encrypted with a key kept in the desktop's secret store, and the
// ciphertext records which one was used: v11 for a real key from the keyring, v10 for the
// hardcoded fallback. Chromium picks the backend by sniffing the desktop at startup. If that
// sniff ever comes out differently, the key it goes looking for is not the key the cookies were
// written with, they cannot be decrypted, and they are dropped — which the user experiences as
// being silently signed out of the services that had been signed in.
//
// Only some services are affected, which is what makes it look arbitrary: measured here, the
// YouTube partition holds v11 cookies and the Twitch one holds none, and it is YouTube that gets
// lost. So the backend is stated outright instead of being detected. An explicit --password-store
// on the command line still wins, for anyone who needs to override it.
if (process.platform === 'linux' && !process.argv.some((a) => a.startsWith('--password-store'))) {
  const desktop = `${process.env.XDG_CURRENT_DESKTOP || ''}`.toLowerCase();
  let store = null;
  if (desktop.includes('kde')) {
    store = process.env.KDE_SESSION_VERSION === '6' ? 'kwallet6' : 'kwallet5';
  } else if (/gnome|unity|cinnamon|mate|xfce/.test(desktop)) {
    store = 'gnome-libsecret';
  }
  // Nothing recognised means nothing is pinned: Chromium's own detection is still a better guess
  // than a wrong answer stated confidently.
  if (store) app.commandLine.appendSwitch('password-store', store);
}

// Only one copy of the app may run at a time, and this has to be settled before anything else:
// Chromium's on-disk session storage assumes a single process owns the profile. Two instances
// sharing one userData dir fight over the cookie store, the quota database and the service-worker
// state, and Chromium's recovery from that is to reset the storage it cannot open — which
// presents as being signed out of every service at once, with the logins unrecoverable.
//
// So a second launch never opens a window. It hands its request to the instance already running,
// which surfaces itself (it may be minimised, or hidden in the tray), and then exits. Asked for
// the lock this early so a losing instance quits before it can touch the profile at all.
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    // A second launch carrying the crash-debugging flags (docs/crash-debugging.md) changes nothing
    // here: they are read once, as this process started. Said in the crash log, which is where
    // someone following those steps looks to see whether a flag took, rather than leaving the
    // missing "started" line as the only clue.
    const ignored = (Array.isArray(argv) ? argv : []).filter(
      (a) =>
        typeof a === 'string' &&
        (a === '--streamhub-log-workers' || a.startsWith('--js-flags=') || a.startsWith('--disable-features=')),
    );
    if (ignored.length) {
      crashlog.append('crashes.log', {
        event: 'flags-ignored',
        flags: ignored.map((a) => a.slice(0, 200)),
        why: 'StreamHub was already running; quit it fully (tray menu, Quit) and launch again',
      });
    }
    showWindow();
  });
  // Crashpad and the crash log, before any child process exists to crash. See crashlog.js.
  crashlog.startCrashReporter();
  crashlog.watchCrashes((wc) => {
    if (chromeView && chromeView.webContents === wc) return 'sidebar';
    return viewManager ? viewManager.describe(wc) : null;
  });
}

// The user's list and settings, from their userData dir. Read this early — before the app is
// ready — because two of the settings are Chromium command-line switches, and those have to be
// set before Chromium starts.
let config = gotInstanceLock ? configStore.load() : { services: [], removed: [], settings: {} };

// The launch-flag settings as this process actually started with them. The settings sheet
// offers a restart while a switch differs from these; it used to work that out from the first
// state its own page was sent, which after the sidebar's renderer crashed and was reloaded was the
// already-changed setting — so the prompt vanished with the change still unapplied.
const launchHwDecode = config.settings.hwDecode !== false;
const launchSmoothPlayback = config.settings.smoothPlayback !== false;
const launchSoftwareRendering = config.settings.softwareRendering === true;

// Draw on the processor, for a graphics driver that garbles or crashes the whole app rather than
// only its video. Must be asked for before ready. The two switches below tune the graphics card's
// path, so with it out of use neither is applied; what they are set to is left alone for later.
// A window too broken to reach Settings in can be started once with Chromium's own --disable-gpu.
if (gotInstanceLock && launchSoftwareRendering) app.disableHardwareAcceleration();

// Decode video on the GPU. Chromium ships with this off on Linux — not because it does not
// work, but because a driver that gets it wrong shows garbage and Google would rather not field
// the bug — and a streaming app is the one kind of program where it matters: a 4K VP9 or AV1
// stream decoded in software is a whole CPU core, fans and all, for the length of a film. Both
// feature names are given because Chromium renamed it; the one this build does not know is
// ignored. Widevine playback is unaffected either way — the CDM decodes what it decrypts itself.
// The switch is in Settings, for the driver that gets it wrong.
if (process.platform === 'linux' && gotInstanceLock && launchHwDecode && !launchSoftwareRendering) {
  const existing = app.commandLine.getSwitchValue('enable-features');
  const wanted = ['AcceleratedVideoDecodeLinuxGL', 'VaapiVideoDecodeLinuxGL', 'VaapiVideoDecoder'];
  const merged = (existing ? existing.split(',') : []).concat(wanted).filter(Boolean);
  app.commandLine.appendSwitch('enable-features', Array.from(new Set(merged)).join(','));
}

// One set of media controls, not two.
//
// This build of Chromium now serves MPRIS on Linux by itself — an org.mpris.MediaPlayer2.chromium.*
// player appears on the bus as soon as a page plays audible media — and grabs the media keys for
// the page in front. StreamHub has always served its own (mpris.js, shortcuts.js), because only the
// app knows about mpv, the grid and which service is showing. With both, the desktop sees two
// players for one film and a play/pause can reach both: one toggle each, and the video stops and
// starts again on its own. Electron's guidance for an app that handles media keys itself is to turn
// Chromium's handling off, which takes its MPRIS player with it.
if (process.platform === 'linux' && gotInstanceLock) {
  const existing = app.commandLine.getSwitchValue('disable-features');
  const merged = (existing ? existing.split(',') : []).concat(['HardwareMediaKeyHandling']);
  app.commandLine.appendSwitch('disable-features', Array.from(new Set(merged)).join(','));
}

// Stop Chromium waiting on vsync, where the vsync it waits on is XWayland's.
//
// Under XWayland Chromium cannot get a trustworthy vblank signal: the timestamps it is handed are
// inconsistent — its own log says "Frame latency is negative" over and over — so it schedules
// frames against a clock that is wrong and misses the deadlines. On a video that is dropped frames,
// steadily, and the streaming sites all watch for exactly that: YouTube and Netflix treat a player
// that cannot keep up as one that should be sent a lower quality, and step the picture down, then
// back up, then down again. Measured on a 60Hz monitor under Hyprland, a 720p60 YouTube stream
// dropped 3–8% of its frames with vsync on; with it off, none, over the same forty seconds, with GPU
// decoding still in use and a percent or two more CPU — the cost of drawing the frames it had been
// dropping.
//
// It cannot tear: an X11 window on a Wayland desktop is always composited, so the compositor still
// presents on vblank — only Chromium's own wait on a vblank it cannot see properly goes. The cost is
// that a page's own animations run at the fastest monitor's rate rather than this one's, which is a
// little more GPU while something on the page is animating and nothing otherwise.
//
// So only there. On a real X11 session nothing is guaranteed to composite and this would tear;
// natively on Wayland Chromium has a vblank signal of its own and nothing needs fixing. Like GPU
// decoding it is a launch flag, so it is read from the config before ready and the switch in
// Settings applies on the next start.
const smoothPlaybackApplies = gotInstanceLock && displayScale.onXWayland();
if (smoothPlaybackApplies && launchSmoothPlayback && !launchSoftwareRendering) {
  app.commandLine.appendSwitch('disable-gpu-vsync');
}

// Whether this launch is running with Chromium's sandbox switched off.
//
// Nothing in the app asks for that, but the AppImage's own launcher does: AppRun probes for
// unprivileged user namespaces (`unshare -Ur true`) and, when the probe fails, adds --no-sandbox to
// the command line, because the setuid chrome-sandbox cannot help from a nosuid FUSE mount. Ubuntu
// 23.10 and later fail that probe out of the box (AppArmor's apparmor_restrict_unprivileged_userns),
// as do hardened kernels with unprivileged namespaces turned off. Every service page then runs with
// no OS sandbox around it — the streaming sites, their ad scripts, the Jellyfin page — in the same
// account as the logins and the Widevine module.
//
// Not something the app can undo from here: the fix is an AppArmor profile granting userns to the
// AppImage, or the sysctl. So it is said, quietly — a line in the log and a note in Settings — and
// never a dialog on every launch.
const sandboxOff =
  process.argv.includes('--no-sandbox') || app.commandLine.hasSwitch('no-sandbox');

// Ask the compositor how big the monitor wants things, where Chromium cannot find out for itself.
// Blocking and before ready, so the very first frame is drawn at the right size. See
// display-scale.js for the desktop this exists for.
if (gotInstanceLock) displayScale.detectSync();

// Updates are always user-initiated (the settings window's update button), so never
// download in the background — decide first, then fetch.
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

// Where the new build actually landed. Normally it replaces the running file, but a build
// still running under an older, versioned filename gets written beside it under the new name
// (see appImageWillBeRenamed) — and it is the new file we have to restart into, not the path
// we were launched from, which by then no longer exists.
let installedAppImage = null;
autoUpdater.on('appimage-filename-updated', (file) => {
  installedAppImage = file;
});

const REPO = 'pl0xuee/StreamHub'; // for the update check
// Read from package.json directly — app.getVersion() returns Electron's version when the
// app is started as a bare script rather than a packaged app / `electron .`.
// eslint-disable-next-line global-require
const APP_VERSION = require('../package.json').version;

const SIDEBAR_WIDTH = 220;
// Collapsed, the sidebar keeps a narrow rail rather than disappearing: the service view
// is layered over the app chrome, so a zero-width sidebar would leave nothing on screen
// to click to bring it back.
const SIDEBAR_RAIL_WIDTH = 56;

// How wide a slice of the window the chrome view occupies, by name.
//
// This exists because a native view swallows mouse events across its whole rectangle whatever CSS
// does with transparency: a full-window transparent chrome would eat every click meant for the
// video. So the chrome is never wider than the part of it that is actually meant to be clickable —
// a hover strip while it is stowed, the rail or the sidebar while it is out, and the whole window
// only while something (a sheet, the palette, a context menu) genuinely needs to be over the
// picture. The renderer asks for a region by name; this is the only place bounds are set.
// `peek` must match --peek-width in styles.css: it is the same strip, described once as a reach
// target and once as a slice of window taken away from the page.
const CHROME_REGIONS = { peek: 24, rail: SIDEBAR_RAIL_WIDTH, sidebar: SIDEBAR_WIDTH, full: null };
let chromeRegion = 'sidebar';
// How much of the window the sidebar itself is holding — the same measure without the overlays,
// since a sheet drawn over the page does not push the page aside. Docked (glass off) this is what
// the page is inset by, so it has to shrink to the strip when the sidebar stows: reserving the full
// width for a sidebar that has left is what leaves a bare band of background down the side.
let dockInsetWidth = SIDEBAR_WIDTH;

// How much every view is zoomed so the app comes out the size the monitor wants — see
// display-scale.js. The chrome's widths above are CSS pixels; the window's bounds are DIPs; at any
// zoom but 1 the two differ by exactly this, so every width handed to setBounds goes through it.
let uiZoom = 1;
// What the zoom was worked out from, for the settings sheet to say what "Auto" currently means.
let uiScale = { scale: 1, source: 'system', zoom: 1, systemScale: 1 };

function chromeRegionWidth(windowWidth) {
  const width = CHROME_REGIONS[chromeRegion];
  return width === null || width === undefined ? windowWidth : Math.round(width * uiZoom);
}

// NOTE: cookies — i.e. the logins — live in <userData>/Partitions/<service>@default/Cookies.
// They are encrypted through the OS secret store (kwallet/gnome-libsecret on Linux), which is
// switched on by the EnableCookieEncryption fuse flipped at package time — see
// build/afterPack.js. It is a property of the binary, so it cannot be turned on from here,
// and neither --password-store nor safeStorage substitutes for it.
//
// Two things this does NOT do:
//   * It does not reach back. Cookies already written in plaintext stay that way until the
//     site rewrites them; "Sign out / clear data" on a service and signing in again is what
//     converts one wholesale.
//   * With no secret store available (a bare WM, a container), Chromium falls back to its
//     "basic" store, which encrypts with a hardcoded key — cosmetic, not protection. A "v10"
//     prefix on the ciphertext means that fallback; "v11" means a real key from the keyring.
//
// The file is mode 0600 either way, so the exposure was always to this user's own processes
// and to anything copying the directory wholesale (backups, cloud sync, disk images).

let baseWindow;
let chromeView; // the app's own UI (sidebar), hosted in its own view
let viewManager;
let activeServiceId = null;
// Multi-view grid: whether it is on, and the ordered panes tiled in it (up to four). A pane is
// `{ paneId, serviceId }` rather than a bare id, because one service may be tiled more than once
// — two Twitch streams side by side, say — and each tile browses independently. In grid mode
// `activeServiceId` tracks the primary pane (gridPanes[0]) for single-target controls.
let gridMode = false;
let gridPanes = [];
let gridLayout = 'auto'; // how those panes are arranged — see GRID_LAYOUTS in views.js
const MAX_GRID_PANES = 4; // the most the tiling layout in views.js lays out

// A fresh pane id for a service, unique within the grid. Ids are derived from the service rather
// than a running counter so they stay meaningful in the saved config, and stable across restarts.
//
// A service's first pane is deliberately given the bare service id, because views.js reads that
// key as "the service's ordinary single-mode view" and hands the tile the page the user was
// already on. Later panes get `~2`, `~3`… and views of their own. Note this is a property of the
// *pane id*, not of the pane's position: closing the first of two Twitch tiles must leave the
// second one showing exactly what it was, not promote it onto a different view.
function newPaneId(serviceId) {
  if (!gridPanes.some((p) => p.paneId === serviceId)) return serviceId;
  for (let n = 2; ; n += 1) {
    const id = `${serviceId}~${n}`;
    if (!gridPanes.some((p) => p.paneId === id)) return id;
  }
}
let sidebarCollapsed = false;
let adblockStatsTimer = null;
let pendingUpdate = null; // version string of a newer release we already know about, else null
let tray = null;
let quitting = false; // distinguishes a real quit from a close-to-tray
let sleepBlockerId = null; // powerSaveBlocker id held while something is playing
let sleepBlockerType = null; // …and which kind of hold it is — see setPlaybackInhibitor
let mediaPlaying = false; // is anything playing right now — drives the sidebar's house lights
// The two things that can be playing, tracked apart so neither can cancel the other out: a
// site's own <video> in a service view, and mpv on the Jellyfin player. See reportPlaying.
let viewsPlaying = false;
let mpvPlaying = false; // mpv has a film loaded, playing or paused
let mpvPaused = false; // …and that film is paused
let saveWindowTimer = null;
let mpris = null; // Linux system media controls (KDE panel, lock screen)
// mpv, and the window it draws into, for Jellyfin. Made on first play and kept afterwards —
// see player.js for why the video gets a window of its own rather than sharing the main one.
let jellyfinPlayer = null;
// Stop reports still on their way to the server. Quitting waits a moment for them (see
// before-quit): a stop is what writes the resume point, and an exit mid-request loses it.
const stopReports = new Set();
// How long a quit will wait for that. Long enough for a server on the LAN, short enough that a
// server that has gone away does not hold the app open.
const QUIT_REPORT_GRACE_MS = 2500;
// Set once the quit has waited, so the app.quit() that follows goes straight through.
let quitDrained = false;
// Telling the server where we have got to. jellyfin-web reports the start, progress and stop of a
// player plugin itself, reading the position out of the mirror jellyfin-shell.js keeps from mpv's
// 'timeupdate' events — so the start is left entirely to the page (a second one from here counted
// every play twice). What this adds is what the page cannot be relied on for: progress straight
// from mpv, the exact position on the stop, a stop when the page itself is gone (quit, a closed
// pane), and marking an item watched that mpv ended a second short. Built when a play starts, from
// credentials the page hands over, so it follows whatever server and account the user is signed in to.
let jellyfinApi = null;
// The title the page gave the film mpv is playing, for the desktop's media controls. The page's own
// document title is only "Jellyfin" while mpv holds the film. Cleared when playback ends.
let jellyfinTitle = null;

function layout() {
  // Reachable from IPC as well as from window events, and the chrome view outlives the window by a
  // moment while it is being torn down — so a late message must not throw its way out of here.
  if (!baseWindow || baseWindow.isDestroyed() || !chromeView || !viewManager) return;
  const { width, height } = baseWindow.getContentBounds();
  chromeView.setBounds({ x: 0, y: 0, width: chromeRegionWidth(width), height });
  // Docked, the page starts where the sidebar actually ends. On glass this is ignored — the page
  // runs the full width and the sidebar floats over it.
  viewManager.sidebarWidth = Math.round(dockInsetWidth * uiZoom);
  viewManager.layout(width, height);
  // The player's window is a separate top-level window, so it is positioned in screen
  // coordinates and has to be told to follow rather than being laid out by the parent.
  syncPlayer();
}

// What the media keys and the desktop's play/pause act on: mpv while it holds the film in front,
// otherwise the page in front. `want` is true to play, false to pause, null to toggle.
function mediaPlayPause(want = null) {
  if (jellyfinPlayer && jellyfinPlayer.inFront()) {
    jellyfinPlayer.setPlaying(want).catch(() => {});
    return;
  }
  if (viewManager) viewManager.playPause(want);
}

function mediaSeek(seconds) {
  if (jellyfinPlayer && jellyfinPlayer.inFront()) {
    jellyfinPlayer.seekBy(seconds).catch(() => {});
    return;
  }
  if (viewManager) viewManager.seek(seconds);
}

// Hold the display awake while a service is playing. Watching a film is the one time a
// desktop sees no input for two hours, which is exactly when the screensaver fires — the
// sites' own wake locks do not reliably carry through Electron, so hold one ourselves.
// 'prevent-display-sleep' also implies preventing system suspend.
//
// Only while there is a picture to look at, though. With the window hidden in the tray or
// minimised, what is playing is being listened to — a stream left running overnight, a mix in the
// background — and keeping the monitor lit for it is a screen that never blanks with nothing on
// it. Then the hold drops to 'prevent-app-suspension': the machine stays up so the sound does not
// stop, and the display is free to sleep. The window's hide/show/minimize/restore events call back
// in here, so a hold already taken changes kind as the window comes and goes.
// The desktop's "next track" — the panel's button and the keyboard's key alike, so the two never
// disagree. A Jellyfin film in front with an episode queued behind it goes to that episode; the
// sites have no next track, so everything else seeks forward, as it always has. playNext() says
// whether it took the request.
function mediaNext() {
  if (jellyfinPlayer && jellyfinPlayer.inFront() && jellyfinPlayer.playNext()) return;
  mediaSeek(10);
}

// "Previous" has no episode to go back to (the page's queue is not ours to walk backwards), so it
// seeks, wherever it is pressed.
function mediaPrevious() {
  mediaSeek(-10);
}

function setPlaybackInhibitor(playing) {
  if (playing) {
    const unseen = !baseWindow || baseWindow.isDestroyed() || !baseWindow.isVisible() ||
      baseWindow.isMinimized();
    const wanted = unseen ? 'prevent-app-suspension' : 'prevent-display-sleep';
    if (sleepBlockerId !== null && sleepBlockerType === wanted) return;
    // Take the new one before letting the old one go, so there is no instant with neither held.
    const previous = sleepBlockerId;
    sleepBlockerId = powerSaveBlocker.start(wanted);
    sleepBlockerType = wanted;
    if (previous !== null) powerSaveBlocker.stop(previous);
    return;
  }
  if (sleepBlockerId !== null) {
    powerSaveBlocker.stop(sleepBlockerId);
    sleepBlockerId = null;
    sleepBlockerType = null;
  }
}

// Whatever is playing also drives the system media controls, so the panel and the lock
// screen show the right thing. The page title is the closest we get to a track name — the
// sites do set navigator.mediaSession, but that lives in the page and Electron does not
// surface it to the main process.
async function onPlaybackChange(playing) {
  setPlaybackInhibitor(playing);
  mediaPlaying = playing;
  // Its own channel rather than the full state payload: a video starting or stopping must not
  // re-render the sidebar's service list, which would cancel an in-progress drag. Same reasoning
  // as the ad blocker's tally below.
  sendToUi('playback', playing);
  if (!mpris) return;

  // A film in mpv is what is playing, whatever pane is focused: name it and Jellyfin, not the page
  // in front — which is jellyfin-web's bare "Jellyfin", or another service's page in a grid.
  const film = jellyfinService();
  if (mpvPlaying && film && jellyfinPlayer && jellyfinPlayer.isActive()) {
    mpris.update({ playing, title: jellyfinTitle || film.name, service: film.name });
    return;
  }

  const service = config.services.find((s) => s.id === activeServiceId);
  let title = service ? service.name : 'StreamHub';
  const wc = viewManager.getActiveWebContents();
  if (wc && !wc.isDestroyed()) {
    // Strip the site's own suffix ("… - YouTube") so the panel does not say it twice.
    const raw = wc.getTitle() || '';
    const cleaned = raw.replace(/\s*[-|–]\s*(YouTube|Twitch|Rumble|Netflix|Hulu|Prime Video)\s*$/i, '');
    if (cleaned.trim()) title = cleaned.trim();
  }
  mpris.update({ playing, title, service: service ? service.name : '' });
}

// Lay out now, and keep re-reading the bounds until they hold still.
//
// Maximising, going fullscreen and being tiled are none of them synchronous, and Electron's cached
// bounds lag behind the window manager: with the window already carrying
// _NET_WM_STATE_MAXIMIZED_HORZ/VERT, getContentBounds() still reported the size the window had
// *before* it was maximised — verified on KDE/X11 — and under Hyprland a 'resize' arrives with the
// old size still readable and the new one only there some 50ms later. Laying out on a stale number
// sizes every view to a window that no longer exists: the page fills part of a wider frame with a
// band of empty background beside it, until something else happens to force a layout.
//
// There is no event for "the window manager has finished", and a fixed pair of delays (this used
// to re-read at 50ms and 300ms) is a guess about how slow the slowest compositor is — an animated
// tiling layout can take longer than that to settle. So this polls: every 50ms, lay out again if
// the bounds have changed, and stop once they have read the same four times running, or after a
// second regardless. The repeats are cheap — layout() only sets bounds — and idempotent.
const SETTLE_TICK_MS = 50;
const SETTLE_STABLE_READS = 4;
const SETTLE_MAX_MS = 1200;
let settleTimer = null;
let settleDeadline = 0;
let settleStable = 0;
let settleLast = '';

function boundsKey() {
  if (!baseWindow || baseWindow.isDestroyed()) return '';
  const { width, height } = baseWindow.getContentBounds();
  return `${width}x${height}`;
}

function layoutSettled() {
  layout();
  settleLast = boundsKey();
  settleStable = 0;
  settleDeadline = Date.now() + SETTLE_MAX_MS;
  if (settleTimer) return; // already polling; the deadline above extends it
  const tick = () => {
    settleTimer = null;
    if (!baseWindow || baseWindow.isDestroyed()) return;
    const key = boundsKey();
    if (key !== settleLast) {
      settleLast = key;
      settleStable = 0;
      layout();
    } else {
      settleStable += 1;
    }
    if (settleStable < SETTLE_STABLE_READS && Date.now() < settleDeadline) {
      settleTimer = setTimeout(tick, SETTLE_TICK_MS);
    }
  };
  settleTimer = setTimeout(tick, SETTLE_TICK_MS);
}

// Work out how large the app should be drawn on the monitor the window is on, and apply it.
//
// Called whenever the window moves or a display changes, and cheap when nothing has: zoom is only
// touched when the answer differs. Applying it means every view — the chrome and each service —
// and then a layout, since the chrome's widths in DIPs have just changed with it.
function applyDisplayScale() {
  if (!baseWindow || baseWindow.isDestroyed() || !viewManager) return;
  const found = displayScale.zoomFor(baseWindow.getBounds(), config.settings.displayScale);
  const changed = Math.abs(found.zoom - uiZoom) > 0.001;
  const described = found.scale !== uiScale.scale || found.source !== uiScale.source;
  uiScale = found;
  if (changed) {
    uiZoom = found.zoom;
    if (chromeView && !chromeView.webContents.isDestroyed()) {
      chromeView.webContents.setZoomFactor(uiZoom);
    }
    viewManager.setZoom(uiZoom);
    layout();
  }
  // The settings sheet names the scale in use, so it has to hear about a change even when the
  // zoom itself came out the same (a manual 150% on a 150% monitor, say).
  if (changed || described) broadcast();
}

let displayScaleTimer = null;
function applyDisplayScaleSoon() {
  clearTimeout(displayScaleTimer);
  displayScaleTimer = setTimeout(applyDisplayScale, 120);
}

// Two unrelated things want the sidebar out of the way: a site that has gone HTML-fullscreen, and
// mpv covering the content area. Neither may simply set the visibility, for the same reason the
// playing flags below are kept apart — whichever spoke last would win. A site in fullscreen while
// Jellyfin stops (its page does that on navigation) would otherwise put the sidebar back, floating
// over a film that still owns the whole window.
let siteFullscreen = false;

// mpv only takes the chrome with it when it has taken the screen. Otherwise the sidebar stays, and
// the video makes room for it — see insetLeft in player.js.
function chromeHidden() {
  return siteFullscreen || Boolean(mpvPlaying && jellyfinPlayer && jellyfinPlayer.coversWindow());
}

function updateChromeVisible() {
  if (!chromeView || chromeView.webContents.isDestroyed()) return;
  chromeView.setVisible(!chromeHidden());
}

// Everything the app does that changes whether mpv's window may be on screen, and where.
//
// mpv draws into a top-level window of its own, above the main window, so nothing the app draws
// can go over it. Three things the app has to draw therefore take it off screen for as long as they
// last: an overlay the chrome needs the whole window for (a sheet, the quick switch, a menu), the
// Jellyfin view not being on screen at all (another service was picked — the film pauses, as any
// service's video does), and a site in another grid pane having gone fullscreen.
// The Jellyfin view the film belongs to: the one that pressed play, while it exists. A grid can
// hold more than one Jellyfin pane, and the film is that pane's, not merely the first one's.
let jellyfinOwnerId = null;

function jellyfinViews() {
  const service = jellyfinService();
  return service && viewManager ? viewManager.viewsForService(service.id) : [];
}

function jellyfinOwnerView() {
  const views = jellyfinViews();
  if (jellyfinOwnerId === null) return views[0] || null;
  const owns = (v) =>
    v.webContents && !v.webContents.isDestroyed() && v.webContents.id === jellyfinOwnerId;
  return views.find(owns) || null;
}

// The owning page starting over is the film losing its owner too, though the view is still there.
//
// syncPlayer stops the film when the owner's view is gone, but a reload keeps the same webContents
// and the same id: Ctrl+R, or the crash recovery in views.js reloading the page or putting up the
// offline page. The new jellyfin-web knows nothing of the film — no source, never started — so it
// drops every event mpv sends it: 'next' marked the item played and went nowhere, an episode that
// ended never led to the next one, and the film went on playing over a page with no controls for
// it. So the film stops when its page navigates away or its renderer dies, as it does when the
// pane closes.
//
// Told by views.js (onDocumentGone), which hears every main-frame document commit and every renderer
// death of a view, and not the in-page navigations jellyfin-web routes by: those keep the page and
// the film with it. Watching the commit rather than the start of a navigation matters too — one
// that never commits (a download, a 204, one the will-navigate guard turns away) leaves the page
// exactly where it was, film and all.
function jellyfinOwnerLeft(view) {
  const wc = view && view.webContents;
  if (!wc || wc.isDestroyed() || jellyfinOwnerId === null || wc.id !== jellyfinOwnerId) return;
  if (jellyfinPlayer && jellyfinPlayer.isActive()) {
    // The same stop the page's own Stop sends, so 'active' false goes out and the server hears the
    // old item's play session end where it was.
    jellyfinPlayer.stop().catch(() => {});
  }
}

// Whether the renderer was last told a film is beside the sidebar. See 'player-active'.
let filmBesideChrome = false;

function syncPlayer() {
  if (!jellyfinPlayer || !viewManager) return;
  // The page that started the film is gone — its pane was closed, Jellyfin was removed from the
  // list. Nothing can report on the film or bring it back, so it stops rather than playing unseen.
  const owner = jellyfinOwnerView();
  if (!owner && jellyfinPlayer.isActive()) {
    jellyfinPlayer.stop().catch(() => {});
    return;
  }
  const fsView = viewManager.videoFullscreen ? viewManager.fullscreenView : null;
  // Only while the sheet is actually there to be seen: with the chrome hidden for a fullscreen film,
  // a sheet asked for from the menu would otherwise take the film away for nothing.
  jellyfinPlayer.setHidden('overlay', chromeRegion === 'full' && !chromeHidden());
  jellyfinPlayer.setHidden('covered', Boolean(fsView && fsView !== owner));
  jellyfinPlayer.setAway(!(owner && viewManager.visible.has(owner)));
  jellyfinPlayer.layout();
  // The chrome goes when the film has taken the screen, which is only knowable once the window
  // has actually got there — this runs on every layout, so it is where that is caught.
  updateChromeVisible();
  // The sidebar's edge is drawn on black only while a film is actually beside it. A film paused
  // behind another service leaves that service's page to be seen through the glass as usual.
  const beside = Boolean(
    mpvPlaying &&
      jellyfinPlayer.embedded &&
      !jellyfinPlayer.hiddenFor.has('away') &&
      !jellyfinPlayer.hiddenFor.has('covered'),
  );
  if (beside !== filmBesideChrome) {
    filmBesideChrome = beside;
    sendToUi('player-active', beside);
  }
}

// Something is playing if either source says so. Both call this instead of onPlaybackChange
// directly, so the inhibitor and the media controls see the union rather than the last opinion.
//
// Stopping is held for a beat; starting is not.
//
// A background page the app has put to sleep does not always stay asleep — a site's own player
// resumes itself, we pause it again, and it tries once more. Each round of that used to travel all
// the way out: the display-sleep inhibitor released and re-taken, a PropertiesChanged onto the
// session bus, and the sidebar told to re-render its on-air state. On the desktop that reads as the
// panel's media widget flickering and the seam blinking while nothing the user can see has changed.
//
// A film really stopping is not a hurry, so a stop only counts once it has held for the grace
// period below; anything that starts again inside it never becomes an event at all. Starting stays
// immediate, because that one *is* a hurry — it is what stops the screen blanking.
const PLAYBACK_SETTLE_MS = 900;
let playbackSettleTimer = null;

function reportPlaying() {
  // A film that is loaded but paused is not playing: it should not hold the screen awake, and the
  // desktop's controls should offer play. Left paused behind another service, it otherwise kept the
  // display on for as long as the app was open.
  const playing = viewsPlaying || (mpvPlaying && !mpvPaused);
  clearTimeout(playbackSettleTimer);
  playbackSettleTimer = null;
  // A start goes out at once, and goes out again even if something was already playing: the title
  // the panel shows is read here, and what is playing may have changed under it.
  if (playing) return onPlaybackChange(true);
  if (!mediaPlaying) return Promise.resolve(); // already stopped; nothing to say
  playbackSettleTimer = setTimeout(() => {
    playbackSettleTimer = null;
    // Re-read rather than trusting the reading that scheduled this: something may have started in
    // the meantime through a path that did not come back here.
    if (!(viewsPlaying || (mpvPlaying && !mpvPaused))) onPlaybackChange(false);
  }, PLAYBACK_SETTLE_MS);
  return Promise.resolve();
}

// Remember the window's geometry. Debounced: resize and move fire continuously while the
// user drags, and this writes a file.
function rememberWindowLater() {
  clearTimeout(saveWindowTimer);
  saveWindowTimer = setTimeout(() => {
    saveWindowTimer = null;
    rememberWindowNow();
  }, 600);
}

// Save a pending geometry change straight away rather than when its debounce runs out. Called
// as the window closes, while it still has bounds to read.
function flushWindowGeometry() {
  if (!saveWindowTimer) return;
  clearTimeout(saveWindowTimer);
  saveWindowTimer = null;
  rememberWindowNow();
}

function rememberWindowNow() {
  if (!baseWindow || baseWindow.isDestroyed()) return;
  // A maximized/fullscreen window's bounds are the screen's, not the size to restore to,
  // so keep the last normal geometry and record the maximized state separately.
  const maximized = baseWindow.isMaximized();
  if (!maximized && !baseWindow.isFullScreen()) {
    const { x, y, width, height } = baseWindow.getBounds();
    config.window = { ...config.window, x, y, width, height };
  }
  config.window = { ...config.window, maximized };
  persist();
}

// The single source of truth pushed to every window (main sidebar + removed window).
function statePayload() {
  return {
    services: config.services,
    removed: config.removed,
    activeServiceId,
    sidebarCollapsed,
    fullscreen: Boolean(baseWindow && !baseWindow.isDestroyed() && baseWindow.isFullScreen()),
    version: APP_VERSION,
    adblock: adblocker.status(),
    updateAvailable: pendingUpdate,
    lastServiceId: config.lastServiceId,
    language: config.settings.language,
    languages: i18n.LANGUAGES,
    minimizeToTray: config.settings.minimizeToTray === true,
    glassSidebar: config.settings.glassSidebar !== false,
    mpvPlayback: config.settings.mpvPlayback !== false,
    // Whether there is an mpv to run at all. The checkbox is disabled without one, since ticking
    // it would silently do nothing — the Jellyfin view falls back to the browser player.
    mpvAvailable: Player.available(),
    autoHideSidebar: config.settings.autoHideSidebar !== false,
    // Only the opening value — after this it is pushed on the 'playback' channel above.
    playing: mediaPlaying,
    // Each service's own logo, where its site has been visited to learn one (icons.js).
    icons: icons.all(),
    // Likewise, pushed on 'player-active' afterwards.
    playerActive: filmBesideChrome,
    enhance: cleanEnhance(config.settings.enhance),
    gridMode,
    gridPanes,
    gridLayout,
    gridFull: gridPanes.length >= MAX_GRID_PANES,
    // How large the app is drawn: the user's choice, and what that currently resolves to on the
    // monitor the window is on, so the sheet can say "Auto — 150%" rather than just "Auto".
    displayScale: config.settings.displayScale,
    displayScaleChoices: displayScale.SCALE_CHOICES,
    displayScaleInfo: {
      scale: uiScale.scale,
      source: uiScale.source,
      monitor: uiScale.monitor || null,
      detectable: displayScale.canDetect(),
    },
    hwDecode: config.settings.hwDecode !== false,
    smoothPlayback: config.settings.smoothPlayback !== false,
    softwareRendering: config.settings.softwareRendering === true,
    // What those were when this process started (see launchHwDecode): the sheet compares the
    // switches against these to know whether a restart is still owed.
    launchFlags: {
      hwDecode: launchHwDecode,
      smoothPlayback: launchSmoothPlayback,
      softwareRendering: launchSoftwareRendering,
    },
    // The switch only means anything under XWayland, so the sheet hides it everywhere else.
    smoothPlaybackApplies,
    // Running without Chromium's sandbox (see sandboxOff); the sheet explains why and what fixes it.
    sandboxOff,
  };
}

// Everything that renders app state. Settings and the removed list are panels in the chrome now
// rather than windows of their own, so the sidebar's view is the only one left.
function uiWebContents() {
  const out = [];
  if (chromeView && !chromeView.webContents.isDestroyed()) out.push(chromeView.webContents);
  return out;
}

function broadcast() {
  const payload = statePayload();
  for (const wc of uiWebContents()) wc.send('state', payload);
}

// Live counters and progress, which have their own channels rather than riding the full state
// payload — the ad blocker's tally and an update's download percentage.
function sendToUi(channel, payload) {
  for (const wc of uiWebContents()) wc.send(channel, payload);
}

// The controls that raise these dialogs live in the main window now, so that is where they belong.
function uiParent() {
  return baseWindow;
}

function persist() {
  // Fold the live grid state into the config on every save, so the grid is remembered across
  // launches and no individual handler has to remember to copy it over.
  config.gridMode = gridMode;
  config.gridPanes = gridPanes;
  config.gridLayout = gridLayout;
  configStore.save(config);
}

// The blocked-request count moves constantly, so it gets its own channel: pushing the full
// state payload on every tick would re-render the whole service list (and cancel an
// in-progress drag) several times a second for the sake of one number.
function startAdblockStats() {
  if (adblockStatsTimer) return;
  let last = -1;
  adblockStatsTimer = setInterval(() => {
    const { blocked, counts } = adblocker.status();
    if (blocked === last) return;
    last = blocked;
    // The per-service counts ride along, so each row's number keeps up with the total.
    sendToUi('adblock-stats', { blocked, counts });
  }, 2000);
}

function stopAdblockStats() {
  clearInterval(adblockStatsTimer);
  adblockStatsTimer = null;
}

// Set when the Widevine CDM failed to download or verify at startup. Reported lazily, by
// warnWidevineIfNeeded, rather than in a modal at launch: a blocking error box there held up the
// whole window, so starting offline showed nothing but the error — and nothing would have played
// offline anyway. Reported at most once a session.
let widevineError = null;
let widevineWarned = false;

// Tell the user protected video will not play, the first time they open a service that needs
// Widevine while it is missing. Only while online: offline, the view shows its offline page
// instead (views.js), and the warning would be noise. Non-blocking, and offers the restart that
// fetches it again.
async function warnWidevineIfNeeded(service) {
  if (!widevineError || widevineWarned || !needsWidevine(service) || !net.isOnline()) return;
  widevineWarned = true;
  const r = await dialog.showMessageBox(uiParent(), {
    type: 'warning',
    message: t('Protected video may not play'),
    detail:
      t(
        'The Widevine module could not be downloaded or verified when StreamHub started, so ' +
          '{name} may refuse to play. Restarting the app downloads it again.',
        { name: service.name },
      ) + `\n\n${widevineError}`,
    buttons: [t('Restart now'), t('Later')],
    defaultId: 0,
    cancelId: 1,
  });
  if (r.response === 0) restartApp();
}

function switchService(serviceId) {
  const service = config.services.find((s) => s.id === serviceId);
  if (!service) return;
  // Leaving the grid for one of its own services keeps the tile that was being watched, as turning
  // the grid off does (see setGridMode): with that service's single-mode pane closed and only an
  // extra tile of it left, show() would otherwise destroy the tile and bring back the old hidden
  // view in its place.
  const pane = gridMode && gridPanes.find((p) => p.serviceId === serviceId);
  if (pane && !gridPanes.some((p) => p.paneId === serviceId)) viewManager.adoptAsPrimary(pane.paneId);
  // Picking a single service leaves grid mode: this is the way back to one view.
  gridMode = false;
  gridPanes = [];
  activeServiceId = serviceId;
  // Reopen on this service next launch rather than always landing on the first one.
  config.lastServiceId = serviceId;
  persist();
  viewManager.show(service);
  broadcast();
  warnWidevineIfNeeded(service);
}

// The panes currently tiled in the grid, in order, resolved to their service objects and
// skipping any that no longer names a live service (e.g. one removed while gridded).
function gridTiles() {
  const out = [];
  for (const pane of gridPanes) {
    const service = config.services.find((s) => s.id === pane.serviceId);
    if (!service) continue;
    out.push({ paneId: pane.paneId, service });
  }
  return out;
}

// Drop panes whose service has gone away and re-point activeServiceId at the primary pane.
// Returns the surviving tiles, so callers can hand them straight to the view manager.
function reconcileGrid() {
  const tiles = gridTiles();
  gridPanes = tiles.map((t) => ({ paneId: t.paneId, serviceId: t.service.id }));
  activeServiceId = gridPanes.length ? gridPanes[0].serviceId : null;
  return tiles;
}

// Turn grid mode on or off. Turning it on seeds the grid with the service that was showing;
// turning it off collapses back to the grid's primary pane as the single view.
function setGridMode(on) {
  if (on) {
    // Nothing to tile: every service has been removed. Turning the grid on anyway left an empty
    // preview and 'Click a service to add a pane' over a list with nothing in it. The broadcast
    // still goes out, so the toggle the user just pressed re-renders as off.
    if (!gridPanes.length && !(activeServiceId || config.services[0])) {
      broadcast();
      return;
    }
    gridMode = true;
    if (!gridPanes.length) {
      const seed = activeServiceId || (config.services[0] && config.services[0].id);
      if (seed) gridPanes = [{ paneId: newPaneId(seed), serviceId: seed }];
    }
    const tiles = reconcileGrid();
    if (tiles.length) viewManager.showGrid(tiles);
  } else {
    const primaryPane = gridPanes[0] || null;
    const primary = (primaryPane && primaryPane.serviceId) || activeServiceId;
    gridMode = false;
    gridPanes = [];
    const service = config.services.find((s) => s.id === primary);
    if (service) {
      activeServiceId = service.id;
      config.lastServiceId = service.id;
      // Hand the primary tile's own view over as the service's single view before showing it.
      // Without this, a grid whose first pane had been closed (two Twitch tiles, close #1) would
      // collapse onto a *fresh* Twitch view and throw away the tile that was playing — see
      // adoptAsPrimary in views.js.
      if (primaryPane) viewManager.adoptAsPrimary(primaryPane.paneId);
      viewManager.show(service);
      warnWidevineIfNeeded(service);
    }
  }
  persist();
  broadcast();
}

// The smallest the window may be, and the size it opens at when there is none to restore.
const MIN_WINDOW = { width: 940, height: 600 };
const DEFAULT_WINDOW = { width: 1280, height: 800 };

// The smallest the window may be on a given display. A minimum larger than the screen — a tablet
// held upright, a small laptop — leaves part of the window permanently out of reach.
function minimumSizeOn(display) {
  const { width, height } = display.workArea;
  return {
    width: width > 0 ? Math.min(MIN_WINDOW.width, width) : MIN_WINDOW.width,
    height: height > 0 ? Math.min(MIN_WINDOW.height, height) : MIN_WINDOW.height,
  };
}

// Keep the window usable when the screen changes shape under it: a tablet turned, a dock unplugged.
function fitToDisplay() {
  if (!baseWindow || baseWindow.isDestroyed()) return;
  const bounds = baseWindow.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const min = minimumSizeOn(display);
  baseWindow.setMinimumSize(min.width, min.height);
  // Shrinking is only for a lone screen. With several, a window larger than one of them may be
  // spread across two on purpose. Maximised and fullscreen windows are the window manager's to size.
  if (screen.getAllDisplays().length !== 1) return;
  if (baseWindow.isMaximized() || baseWindow.isFullScreen()) return;
  const area = display.workArea;
  if (!(area.width > 0 && area.height > 0)) return;
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  if (width === bounds.width && height === bounds.height) return;
  baseWindow.setBounds({
    x: Math.min(Math.max(bounds.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - height),
    width,
    height,
  });
  layoutSettled();
}

function createWindow() {
  const saved = { ...(config.window || {}) };
  // A position on a monitor that is no longer there — closed on a second screen that has since
  // been unplugged — would open the window off screen wherever the window manager honours it.
  // Kept only if the saved rectangle still overlaps some display's work area.
  if (saved.x !== undefined && saved.y !== undefined) {
    const rect = { x: saved.x, y: saved.y, width: saved.width || 1280, height: saved.height || 800 };
    const visible = screen.getAllDisplays().some(({ workArea: w }) => {
      const across = Math.min(rect.x + rect.width, w.x + w.width) - Math.max(rect.x, w.x);
      const down = Math.min(rect.y + rect.height, w.y + w.height) - Math.max(rect.y, w.y);
      return across >= 100 && down >= 50;
    });
    if (!visible) {
      delete saved.x;
      delete saved.y;
    }
  }
  // Never larger than the screen it opens on, unless it was left spread over several.
  const placed = saved.x !== undefined && saved.y !== undefined;
  const size = {
    width: saved.width || DEFAULT_WINDOW.width,
    height: saved.height || DEFAULT_WINDOW.height,
  };
  const display = placed
    ? screen.getDisplayMatching({ x: saved.x, y: saved.y, ...size })
    : screen.getPrimaryDisplay();
  if (!placed || screen.getAllDisplays().length === 1) {
    if (display.workArea.width > 0) size.width = Math.min(size.width, display.workArea.width);
    if (display.workArea.height > 0) size.height = Math.min(size.height, display.workArea.height);
  }
  const min = minimumSizeOn(display);
  baseWindow = new BaseWindow({
    ...size,
    // x/y are absent on a first run; leaving them undefined lets the WM place the window.
    ...(placed ? { x: saved.x, y: saved.y } : {}),
    minWidth: min.width,
    minHeight: min.height,
    backgroundColor: '#0d1015',
    title: 'StreamHub',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
  });
  // NOTE: restoring a maximised window happens further down, once the layout listeners exist.
  // Maximising here would resize the window before anything is listening, and the new size would
  // never reach the views.

  // The zoom is settled before the window exists, so the first frame of the chrome is already at
  // the right size rather than jumping there. See applyDisplayScale.
  uiScale = displayScale.zoomFor(
    { x: saved.x ?? display.workArea.x, y: saved.y ?? display.workArea.y, ...size },
    config.settings.displayScale,
  );
  uiZoom = uiScale.zoom;

  chromeView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      zoomFactor: uiZoom,
    },
  });
  // Chromium keeps zoom per origin and can forget the one asked for above once the page is really
  // there; say it again when it is.
  chromeView.webContents.on('did-finish-load', () => {
    if (chromeView && !chromeView.webContents.isDestroyed()) {
      chromeView.webContents.setZoomFactor(uiZoom);
    }
  });
  // The chrome is the app's own page and carries the app's whole bridge (preload.js), so it never
  // goes anywhere else. Without this a link or a file dropped on the sidebar navigates it — the
  // sidebar is gone until a restart, and whatever page was dropped is handed window.shell.
  chromeView.webContents.on('will-navigate', (e) => e.preventDefault());
  chromeView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // A chrome whose renderer has died is a window with no sidebar and nothing to click to get one
  // back, so it is always loaded again — never left blank, as it used to be after a second crash.
  // Not in a tight loop, though: each crash soon after the last waits twice as long before the
  // reload (half a second, then 1, 2, 4… up to a minute), and a quiet minute starts it over.
  let chromeCrashedAt = 0;
  let chromeCrashDelay = 0;
  chromeView.webContents.on('render-process-gone', (_e, details) => {
    if (!details || details.reason === 'clean-exit') return;
    const now = Date.now();
    chromeCrashDelay =
      now - chromeCrashedAt < 60000 ? Math.min(Math.max(chromeCrashDelay * 2, 1000), 60000) : 500;
    chromeCrashedAt = now;
    setTimeout(() => {
      if (chromeView && !chromeView.webContents.isDestroyed()) {
        // A fresh renderer starts out believing it holds the sidebar's region, and only says so
        // when that changes. Agree with it now, or a sheet that was open when it crashed leaves the
        // chrome covering the whole window — eating every click meant for the page.
        chromeRegion = 'sidebar';
        dockInsetWidth = SIDEBAR_WIDTH;
        layout();
        chromeView.webContents.loadFile(path.join(__dirname, 'ui', 'index.html'));
      }
    }, chromeCrashDelay);
  });
  baseWindow.contentView.addChildView(chromeView);
  // Transparent so the picture shows through the chrome. The page sets its own background to
  // `transparent` too — both halves are needed, or Chromium paints the view's base colour first.
  chromeView.setBackgroundColor('#00000000');
  chromeView.webContents.loadFile(path.join(__dirname, 'ui', 'index.html'));

  viewManager = new ViewManager(baseWindow, Math.round(SIDEBAR_WIDTH * uiZoom));
  viewManager.setZoom(uiZoom);
  // Playing/stopping drives both the display-sleep inhibitor and the system media controls.
  // Two things can be playing now — a site's own <video>, and mpv — and they report separately,
  // so combine them rather than letting whichever spoke last win. Otherwise stopping a Jellyfin
  // item releases the screen-sleep inhibitor while a stream is still running in a grid pane.
  viewManager.onPlaybackChange = (on) => {
    viewsPlaying = on;
    return reportPlaying();
  };
  viewManager.mpvPlayback = config.settings.mpvPlayback !== false && Player.available();

  const player = new Player({
    baseWindow,
    // The same switch as Chromium's GPU decoding: a driver that gets one wrong gets both wrong.
    hwdec: config.settings.hwDecode !== false && !launchSoftwareRendering,
    // Where the video belongs. Only interesting once the grid is tiling more than one thing: on
    // its own, the Jellyfin view already fills the content area, and null says exactly that.
    // Otherwise mpv would cover the whole window and hide the services beside it.
    paneBounds: () => {
      if (!gridMode || gridPanes.length < 2 || !viewManager) return null;
      const view = jellyfinOwnerView();
      if (!view) return null;
      const b = view.getBounds();
      return b && b.width && b.height ? b : null;
    },
    // The slice of the window the sidebar is holding: the strip while it is stowed, the rail or
    // the whole sidebar while it is out. The chrome cannot be drawn over mpv, so the video starts
    // where this ends — which is what keeps the sidebar usable while a film plays. Nothing when
    // the chrome is hidden, since there is then nothing to make room for.
    insetLeft: () => (chromeHidden() ? 0 : Math.round(dockInsetWidth * uiZoom)),
  });
  jellyfinPlayer = player;
  // While mpv is up the sidebar stays: the video steps aside for it rather than the other way
  // round. It only goes when mpv takes the screen, the same way it goes for a site in fullscreen.
  jellyfinPlayer.on('active', (on, was, reason) => {
    mpvPlaying = on;
    if (!on) {
      mpvPaused = false;
      jellyfinTitle = null;
    }
    syncPlayer(); // the chrome, and whether the sidebar's edge sits beside a film
    reportPlaying();
    // The position is read off the player that raised this (`player`, above), not off the
    // module-level one: closing the window clears that reference as it destroys the player, and
    // reading it here used to find null and drop the stop report — the resume point for whatever
    // was playing when the app was closed.

    // The position rides along with the stop. jellyfin-web reports the stop to the server itself,
    // reading the position out of its own mirror as it does — and a stop lands between ticks, so
    // without this the mirror is up to a second behind and the resume point is that much short.
    if (on) sendToJellyfin({ type: 'playing' });
    else {
      const positionSeconds = player ? player.state.positionSeconds : undefined;
      // `ended` says whether the film played to its end — the one stop the page may follow with
      // the next episode. See the 'stopped' handling in jellyfin-shell.js.
      sendToJellyfin({ type: 'stopped', positionSeconds, ended: reason === 'eof' });
    }

    // Stopping is the report that must not be missed: it is what writes the resume point, and
    // what tells the server to tear down anything it had set up for this session.
    if (!on && jellyfinApi && was && was.itemId) {
      // Held on to until it settles, so quitting can wait for it (see before-quit).
      const report = jellyfinApi
        .reportStopped({
          itemId: was.itemId,
          mediaSourceId: was.mediaSourceId,
          positionSeconds: player.state.positionSeconds,
          playSessionId: was.playSessionId,
        })
        .catch(() => {});
      stopReports.add(report);
      report.finally(() => stopReports.delete(report));
    }
  });

  // Where we have got to, on a timer. This is what "Continue Watching" is built from, so it goes
  // to the server as well as to the page.
  // Pausing in mpv's controls is invisible to the page otherwise, so its transport goes on
  // showing the item as playing. Tell it, and tell the server, without waiting for the tick.
  jellyfinPlayer.on('paused', (paused, current) => {
    sendToJellyfin({ type: paused ? 'paused' : 'playing' });
    // The screen-sleep inhibitor and the desktop's media controls follow a pause too.
    mpvPaused = paused;
    reportPlaying();
    if (!jellyfinApi || !current || !current.itemId) return;
    jellyfinApi
      .reportProgress({
        itemId: current.itemId,
        mediaSourceId: current.mediaSourceId,
        positionSeconds: player ? player.state.positionSeconds : 0,
        isPaused: paused,
        playSessionId: current.playSessionId,
        playMethod: current.playMethod,
        eventName: paused ? 'pause' : 'unpause',
      })
      .catch(() => {});
  });

  // Every second, and only to the page: it answers jellyfin-web's own position reads out of this,
  // so how fresh it is decides where a film resumes from.
  jellyfinPlayer.on('position', (state) => {
    sendToJellyfin({ type: 'timeupdate', ...state });
  });

  jellyfinPlayer.on('progress', (state, current) => {
    if (!jellyfinApi || !current || !current.itemId) return;
    jellyfinApi
      .reportProgress({
        itemId: current.itemId,
        mediaSourceId: current.mediaSourceId,
        positionSeconds: state.positionSeconds,
        isPaused: state.paused,
        audioStreamIndex: current.audioIndex,
        subtitleStreamIndex: current.subtitleIndex,
        playSessionId: current.playSessionId,
        playMethod: current.playMethod,
      })
      .catch(() => {});
  });

  // The controls' next-episode button. The page owns the queue, so it is the page that moves it on.
  // Skipped from the credits, this one is marked watched first — that is finishing it. Skipped
  // earlier, it keeps its real resume point.
  jellyfinPlayer.on('next', (current, completed) => {
    if (completed && jellyfinApi && current && current.itemId) {
      jellyfinApi.markPlayed(current.itemId).catch(() => {});
    }
    // The position rides along so the page's own stop report agrees with ours (see Player).
    const positionSeconds = jellyfinPlayer ? jellyfinPlayer.state.positionSeconds : undefined;
    sendToJellyfin({ type: 'next', positionSeconds });
  });

  jellyfinPlayer.on('finished', (reason, current) => {
    if (reason !== 'eof') return;
    sendToJellyfin({ type: 'ended' });
    // Watched to the end. Jellyfin can infer this from a stop report near the runtime, but mpv's
    // last position is often a second or two short of its threshold, which leaves an episode
    // sitting at 99% instead of greying out.
    if (jellyfinApi && current && current.itemId) {
      jellyfinApi.markPlayed(current.itemId).catch(() => {});
    }
  });
  // mpv took the screen or gave it back: the chrome goes or returns with it, and the picture is
  // placed again for whichever it now is.
  jellyfinPlayer.on('fullscreen', () => {
    updateChromeVisible();
    syncPlayer();
  });
  jellyfinPlayer.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.warn('[jellyfin] player:', err && err.message);
    // Tell the page as well. jellyfin-web opened a playback session when it handed the item over,
    // and if it is never told the playback failed it leaves that session open and goes on showing
    // the item as playing.
    // With a code, so the page can tell a stream that did not arrive from a file mpv cannot read
    // from mpv itself failing (see the 'error' case in jellyfin-shell.js) — and does not answer all
    // three by asking the server for a transcode.
    const code = err && typeof err.code === 'string' && ['network', 'decode', 'player'].includes(err.code)
      ? err.code
      : 'player';
    sendToJellyfin({ type: 'error', code, message: (err && err.message) || 'playback failed' });
  });
  // The user picked another audio or subtitle track in mpv's own menus: tell the page, so its
  // track menu and what it reports to the server say the same as what is being heard and shown.
  jellyfinPlayer.on('tracks', (t) => {
    sendToJellyfin({ type: 'tracks', audioIndex: t.audioIndex, subtitleIndex: t.subtitleIndex });
  });
  viewManager.glass = config.settings.glassSidebar !== false;
  // Raising a service view puts it above the chrome; this puts the chrome back on top.
  viewManager.onStackChange = () => {
    if (chromeView && !chromeView.webContents.isDestroyed()) {
      baseWindow.contentView.addChildView(chromeView);
    }
  };
  // A site in fullscreen owns the window outright — a strip of sidebar floating over it would be
  // the one thing left on screen that isn't the film.
  viewManager.onFullscreenChange = (on) => {
    siteFullscreen = on;
    updateChromeVisible();
    syncPlayer();
  };
  // A different set of views on screen: the Jellyfin view may just have left it, or come back.
  viewManager.onVisibleChange = () => syncPlayer();
  // A view's page started over or its renderer died: if it was the one a film belongs to, the film
  // goes with it (see jellyfinOwnerLeft).
  viewManager.onDocumentGone = (view) => jellyfinOwnerLeft(view);
  // A film paused because the user switched away still belongs to the Jellyfin page behind it —
  // that page is how its progress is reported and how it is resumed — so the page is not one of
  // the idle views the manager may release while there is a film in it.
  viewManager.keepAlive = (view) => {
    const service = jellyfinService();
    if (!service || view.__serviceId !== service.id) return false;
    return Boolean(jellyfinPlayer && jellyfinPlayer.isActive());
  };
  // A page told us its icons: keep the service's logo, and show it once there is a new one.
  viewManager.onIcons = (serviceId, ses, pageUrl, homeUrl, readUrls) => {
    const service = config.services.find((s) => s.id === serviceId);
    if (!service || !icons.wants(serviceId)) return;
    readUrls()
      .then((urls) => icons.learn(service, ses, pageUrl, homeUrl, urls))
      .then((changed) => {
        if (changed) broadcast();
      })
      .catch(() => {});
  };
  // Ctrl+K pressed inside a service view: the page owns the keystroke, so views.js takes this one
  // chord back and hands it here.
  viewManager.onCommandPalette = () => {
    if (chromeView && !chromeView.webContents.isDestroyed()) {
      // The keyboard is still the page's at this point, and focusing the input from inside the
      // chrome does not move it across views — so the typing would go on reaching the service.
      chromeView.webContents.focus();
      chromeView.webContents.send('open-palette');
    }
  };

  // Settle after every resize, not just on it — see layoutSettled for why a single layout on the
  // event is not enough, and why a tiling compositor makes that unmissable: it resizes the window
  // the moment it is mapped, so the very first layout of a session is the one that reads the wrong
  // size, and the app used to open with the page drawn to some other window's dimensions until
  // something else happened to force a layout. Immediate as well, so a drag stays responsive.
  layoutSettled();
  baseWindow.on('resize', layoutSettled);
  baseWindow.on('enter-full-screen', () => {
    layoutSettled();
    broadcast();
  });
  baseWindow.on('leave-full-screen', () => {
    // Left by F11 or the compositor while a site was fullscreen: the site has to come out too, or
    // its pane goes on covering a now-windowed window with the sidebar hidden. When the site's own
    // exit caused this, the flag is already clear and this does nothing.
    if (viewManager && viewManager.videoFullscreen) viewManager.dropFullscreen();
    layoutSettled();
    if (jellyfinPlayer) jellyfinPlayer.windowLeftFullscreen();
    broadcast();
  });
  baseWindow.on('maximize', layoutSettled);
  baseWindow.on('unmaximize', layoutSettled);

  // The monitor the window is on decides how large everything is drawn. It changes when the
  // window is moved — or, under a tiling compositor, sent — to another monitor, and when a monitor
  // is plugged in, unplugged or reconfigured; the compositor is asked again for the latter.
  baseWindow.on('move', applyDisplayScaleSoon);
  baseWindow.on('resize', applyDisplayScaleSoon);
  const onDisplayChange = () => {
    fitToDisplay();
    displayScale.refresh().then(applyDisplayScaleSoon);
  };
  screen.on('display-added', onDisplayChange);
  screen.on('display-removed', onDisplayChange);
  screen.on('display-metrics-changed', onDisplayChange);
  baseWindow.on('closed', () => {
    screen.off('display-added', onDisplayChange);
    screen.off('display-removed', onDisplayChange);
    screen.off('display-metrics-changed', onDisplayChange);
    clearTimeout(displayScaleTimer);
    clearTimeout(settleTimer);
    settleTimer = null;
  });

  // Only now restore a maximised window, with the listeners above in place to catch the size it
  // lands on. Doing it at construction meant the window grew before anything was watching: every
  // view kept the size the window was *created* at, and the app sat with the page filling part of
  // a wider window until something else happened to force a layout — hiding the sidebar, say.
  // The saved width is the restored-down size, so it is genuinely smaller than the screen.
  if (saved.maximized) {
    baseWindow.maximize();
    layoutSettled();
  }

  // Moving the window does not change the layout of anything inside it, but the player's window
  // is a sibling in screen coordinates — without this it stays where the window used to be.
  baseWindow.on('move', () => {
    if (jellyfinPlayer) jellyfinPlayer.layout();
  });

  baseWindow.on('resize', rememberWindowLater);
  baseWindow.on('move', rememberWindowLater);
  baseWindow.on('maximize', rememberWindowLater);
  baseWindow.on('unmaximize', rememberWindowLater);

  // Hold the media keys only while our window is focused, so they pass through to
  // other players (Spotify, etc.) when the app is in the background. The window opens
  // focused, so register now; then track focus/blur.
  const wireMediaKeys = () =>
    registerMediaKeys({
      playPause: () => mediaPlayPause(null),
      seek: (s) => mediaSeek(s),
      next: mediaNext,
      previous: mediaPrevious,
    });
  wireMediaKeys();
  baseWindow.on('focus', wireMediaKeys);
  baseWindow.on('blur', unregisterMediaKeys);

  // With "minimize to tray" on, closing the window hides it and playback carries on — the
  // point of the setting is to keep a stream running with the window out of the way. Quit
  // still quits: the tray menu and app.quit() set `quitting` first.
  baseWindow.on('close', (e) => {
    // A move or resize just before closing is still waiting on its debounce; save it while the
    // window still has bounds to read.
    flushWindowGeometry();
    if (quitting || !config.settings.minimizeToTray || !tray) return;
    e.preventDefault();
    baseWindow.hide();
  });

  // The window going out of sight — hidden to the tray, minimised — and coming back.
  //
  // Two things follow it. The sleep hold changes kind (see setPlaybackInhibitor): nothing on screen
  // is nothing to keep the monitor lit for. And mpv's window goes with it: embedded, the film is
  // drawn in a frameless, unmovable window of its own above this one, and neither Electron nor the
  // X server reliably takes a child window down with its parent — closing to the tray could leave a
  // borderless rectangle of film on the desktop that nothing can move, close or find. Hidden for a
  // reason of its own, alongside the overlay and away reasons, so coming back only shows it if
  // nothing else is still holding it down.
  const windowOutOfSight = (gone) => {
    setPlaybackInhibitor(mediaPlaying);
    if (!jellyfinPlayer) return;
    jellyfinPlayer.setHidden('window', gone);
    if (!gone) syncPlayer();
  };
  baseWindow.on('hide', () => windowOutOfSight(true));
  baseWindow.on('minimize', () => windowOutOfSight(true));
  baseWindow.on('show', () => windowOutOfSight(false));
  baseWindow.on('restore', () => windowOutOfSight(false));
  // And focus, as a backstop: some window managers bring a minimised window back without a
  // 'restore' Electron can see, and a window with the keyboard is a window on screen. Without it the
  // film's window would stay down behind a window the user is looking at.
  baseWindow.on('focus', () => windowOutOfSight(false));

  baseWindow.on('closed', () => {
    baseWindow = null;
    // Closing the window is quitting (with the tray off — on, the window only hides). Windows a
    // site opened on its own — a sign-in popup, a link from a chat — have no parent here, and any
    // left open would keep the app running with no window to control it.
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.close();
    }
    // The player holds a child window and an mpv process. Neither is reachable once this window
    // is gone, and an mpv whose parent window died ignores SIGTERM, so it has to be let go here
    // rather than left to the process exit.
    if (jellyfinPlayer) {
      jellyfinPlayer.destroy().catch(() => {});
      jellyfinPlayer = null;
    }
  });
}

// Tray icon: only useful alongside "minimize to tray", so it exists exactly while that is on
// — a tray icon that does nothing is clutter.
function showWindow() {
  if (!baseWindow || baseWindow.isDestroyed()) return;
  // A minimised window ignores show()/focus() on some window managers, so lift it out of the
  // taskbar first. This is the path a second launch takes to surface the running instance.
  if (baseWindow.isMinimized()) baseWindow.restore();
  baseWindow.show();
  baseWindow.focus();
}

function buildTray() {
  if (tray) return;
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'));
  tray = new Tray(icon.resize({ width: 22, height: 22 }));
  tray.setToolTip('StreamHub');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: t('Show StreamHub'), click: showWindow },
      // The tray is there to keep a stream running with the window out of the way, so pausing it
      // should not mean bringing the window back — nor depend on the panel having media controls.
      { label: t('Play / Pause'), click: () => mediaPlayPause(null) },
      { type: 'separator' },
      {
        label: t('Quit'),
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on('click', showWindow);
}

function destroyTray() {
  if (!tray) return;
  tray.destroy();
  tray = null;
}

function applyTraySetting() {
  if (config.settings.minimizeToTray) buildTray();
  else destroyTray();
}

// Settings and the removed list are panels in the chrome now, so opening one is a message to the
// renderer rather than a window to build. Same for the quick switch, which the app menu and any
// service view both need a way to raise.
function openSheet(name) {
  if (chromeView && !chromeView.webContents.isDestroyed()) {
    // Given the keyboard as well, so Escape closes the sheet rather than reaching the page under it.
    chromeView.webContents.focus();
    chromeView.webContents.send('open-sheet', name);
  }
}

// A tiny menu that keeps useful accelerators (F11 fullscreen, reload) without the
// sprawling default template. autoHideMenuBar keeps it hidden until Alt is pressed.
//
// The toolbar's controls each have a key here too. With the sidebar resting off the edge by
// default, a keyboard user otherwise had the palette and nothing else — and Back in particular is
// a control a site may not offer an equivalent of at all.
function buildAppMenu() {
  // Ctrl+1 … Ctrl+9: the Nth service in the sidebar, as a browser's tabs. Read at the moment of the
  // keystroke, so reordering or removing services needs no menu rebuild.
  const serviceKeys = [];
  for (let n = 1; n <= 9; n += 1) {
    serviceKeys.push({
      label: t('Service {n}', { n }),
      accelerator: `CmdOrCtrl+${n}`,
      click: () => {
        const service = config.services[n - 1];
        if (!service || !viewManager) return;
        // In grid mode a service is picked by tiling it, as its sidebar row does; switching here
        // instead tore the whole grid down and cut off every other pane's stream.
        if (gridMode) addGridPane(service.id);
        else switchService(service.id);
      },
    });
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: t('View'),
        submenu: [
          { role: 'togglefullscreen', label: t('Fullscreen') },
          {
            label: t('Reload'),
            accelerator: 'CmdOrCtrl+R',
            click: () => {
              if (viewManager) viewManager.reloadActive();
            },
          },
          {
            label: t('Back'),
            accelerator: 'Alt+Left',
            click: () => {
              if (viewManager) viewManager.goBack();
            },
          },
          { type: 'separator' },
          {
            label: t('Toggle sidebar'),
            accelerator: 'CmdOrCtrl+Shift+B',
            click: () => revealOrToggleSidebar(),
          },
          {
            label: t('Grid view'),
            accelerator: 'CmdOrCtrl+Shift+G',
            click: () => {
              if (viewManager) setGridMode(!gridMode);
            },
          },
          { type: 'separator' },
          ...serviceKeys,
          { type: 'separator' },
          {
            label: t('Removed services'),
            click: () => openSheet('removed'),
          },
          {
            label: t('Settings'),
            accelerator: 'CmdOrCtrl+,',
            click: () => openSheet('settings'),
          },
          { type: 'separator' },
          { role: 'quit', label: t('Quit') },
        ],
      },
    ]),
  );
}

// ---- IPC from the sidebar UI ----
//
// Only the chrome carries preload.js, so in normal running nothing else can send on these channels.
// That is a property of which preload each view was given, though, not of the channels themselves:
// a service renderer that has been compromised can send on any channel it likes. Checking the
// sender makes it structural — every one of these is the sidebar's, and answers nobody else. The
// setup page and the Jellyfin view have their own channels, below, with their own checks.
function fromChrome(event) {
  const sender = event && event.sender;
  if (!sender || !chromeView || chromeView.webContents.isDestroyed()) return false;
  if (sender !== chromeView.webContents) return false;
  const frame = event.senderFrame;
  return !frame || !frame.parent;
}

function onChrome(channel, listener) {
  ipcMain.on(channel, (event, ...args) => {
    if (fromChrome(event)) listener(event, ...args);
  });
}

function handleChrome(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => (fromChrome(event) ? handler(event, ...args) : null));
}

handleChrome('get-config', () => statePayload());

// ---- Language ----
// Asked by the preloads of the app's own pages as they load. Nothing in it is private, so whoever
// has the bridge may have the answer.
ipcMain.on('ui-language', (event) => {
  event.returnValue = i18n.current();
});

function systemLanguage() {
  return app.getPreferredSystemLanguages()[0] || app.getLocale();
}

handleChrome('set-language', (_e, value) => {
  config.settings.language = i18n.cleanLanguage(value);
  persist();
  sendToUi('language', i18n.setLanguage(config.settings.language, systemLanguage()));
  // The menus are built with their words in them.
  buildAppMenu();
  destroyTray();
  applyTraySetting();
  broadcast();
  return config.settings.language;
});

onChrome('switch-service', (_e, serviceId) => switchService(serviceId));

// Flip the multi-view grid on or off (the sidebar's grid button).
onChrome('toggle-grid', () => setGridMode(!gridMode));

// While grid mode is on, clicking a sidebar service adds a pane for it. Clicking one already in
// the grid adds *another* pane rather than removing it, so a service can be tiled several times
// over — two Twitch streams at once, say. Removal is per pane, below.
onChrome('add-grid-pane', (_e, serviceId) => addGridPane(serviceId));

// Also what Ctrl+1…9 and adding a site do while gridded, so that every way of picking a service
// in grid mode means the same thing the sidebar row does.
function addGridPane(serviceId) {
  if (!config.services.some((s) => s.id === serviceId)) return;
  // Asking for a pane from single view is a way *into* the grid, not a no-op: seed the grid with
  // whatever is showing, then tile the chosen service beside it. This is what Shift+Enter in the
  // quick switch means — it promised a pane and did nothing at all until the grid had first been
  // turned on by hand.
  if (!gridMode) setGridMode(true);
  if (gridPanes.length >= MAX_GRID_PANES) return;
  gridPanes.push({ paneId: newPaneId(serviceId), serviceId });
  viewManager.showGrid(reconcileGrid());
  persist();
  broadcast();
  warnWidevineIfNeeded(config.services.find((s) => s.id === serviceId));
}

// Close one pane, identified by pane id so that closing the first of two Twitch tiles leaves the
// other one exactly as it was. The last pane is kept — the grid toggle is how you leave the mode,
// and an empty grid would show nothing at all.
// Rearrange the panes: packed, stacked one above another, or side by side. Only bounds change,
// so the layout can be switched mid-stream without interrupting anything that is playing.
onChrome('set-grid-layout', (_e, layout) => {
  if (!GRID_LAYOUTS.includes(layout)) return;
  gridLayout = layout;
  viewManager.setGridLayout(layout);
  // The tiles moved, and mpv's window is not one of the views that just followed them.
  syncPlayer();
  persist();
  broadcast();
});

// Move panes around the grid. The sidebar sends the pane ids in their new tiling order after a
// drag. Reordering panes rather than services is what makes a tile carry its page with it: each
// pane keeps its own view, so nothing reloads and nothing playing is interrupted — only the
// bounds each view is given change, exactly as with the layout picker.
onChrome('reorder-grid-panes', (_e, orderedIds) => {
  if (!gridMode || !Array.isArray(orderedIds)) return;
  const byId = new Map(gridPanes.map((p) => [p.paneId, p]));
  const next = [];
  for (const id of orderedIds) {
    const pane = byId.get(id);
    if (!pane) continue; // unknown or already taken — a stale id, or the same one listed twice
    next.push(pane);
    byId.delete(id);
  }
  // Anything the sidebar did not name — a pane that appeared between the drag starting and
  // ending — keeps its place at the end rather than being dropped on the floor.
  for (const pane of byId.values()) next.push(pane);
  if (next.every((p, i) => p === gridPanes[i])) return; // a drag that put everything back
  gridPanes = next;
  viewManager.showGrid(reconcileGrid());
  persist();
  broadcast();
});

onChrome('remove-grid-pane', (_e, paneId) => {
  if (!gridMode || gridPanes.length <= 1) return;
  const i = gridPanes.findIndex((p) => p.paneId === paneId);
  if (i === -1) return;
  gridPanes.splice(i, 1);
  viewManager.showGrid(reconcileGrid());
  persist();
  broadcast();
});

// The quick switch closed: hand the keyboard back from the chrome to what is now showing — the film
// if mpv is in front, otherwise the page — so Space and the arrows work without a click first. Only
// while the chrome still has it; if the user has already clicked somewhere, that is theirs.
onChrome('focus-page', (e) => {
  if (!chromeView || e.sender !== chromeView.webContents) return;
  if (!chromeView.webContents.isFocused()) return;
  if (jellyfinPlayer && jellyfinPlayer.inFront()) {
    jellyfinPlayer.focusVideo();
    return;
  }
  const wc = viewManager && viewManager.getActiveWebContents();
  if (wc && !wc.isDestroyed()) wc.focus();
});

// The renderer knows what the chrome is showing; main.js knows what that costs in mouse events.
// See CHROME_REGIONS.
onChrome('set-chrome-region', (_e, region, inset) => {
  if (!Object.prototype.hasOwnProperty.call(CHROME_REGIONS, region)) return;
  const insetWidth = CHROME_REGIONS[inset];
  const nextInset = typeof insetWidth === 'number' ? insetWidth : dockInsetWidth;
  if (region === chromeRegion && nextInset === dockInsetWidth) return;
  const was = chromeRegion;
  chromeRegion = region;
  dockInsetWidth = nextInset;
  layout();
  // The sidebar (or a sheet) has just gone back to the edge with a film in front. Using it took the
  // keyboard from mpv, so give it back: space and the arrows should go on working without a click
  // on the picture first.
  // Only from the chrome itself, though: in a grid the user may have moved from the sidebar into a
  // neighbouring pane's chat, and the keyboard is theirs there.
  if (region === 'peek' && was !== 'peek' && jellyfinPlayer && jellyfinPlayer.inFront()) {
    if (chromeView && !chromeView.webContents.isDestroyed() && chromeView.webContents.isFocused()) {
      jellyfinPlayer.focusVideo();
    }
  }
});

// ---------------------------------------------------------------------------------------------
// The Jellyfin native player.
//
// Only the Jellyfin view may reach any of this. The check is against the live view rather than
// the sender's URL, because the shell is installed from a preload at document start, when the
// webContents may still be reporting about:blank — matching the webContents itself is both
// stricter and not dependent on that timing.
const JELLYFIN_TICKS_PER_SECOND = 10000000;

function jellyfinService() {
  return config.services.find((s) => s.selfHosted && s.url);
}

// The origin of the server the user actually configured. Everything the page claims about where
// its server is has to be measured against this rather than believed.
function jellyfinOrigin() {
  const service = jellyfinService();
  if (!service || !service.url) return null;
  try {
    return new URL(service.url).origin;
  } catch {
    return null;
  }
}

function fromJellyfinView(event) {
  const sender = event && event.sender;
  if (!sender || sender.isDestroyed() || !viewManager) return false;
  const service = jellyfinService();
  if (!service) return false;
  const isTheView = viewManager
    .viewsForService(service.id)
    .some((v) => v.webContents && !v.webContents.isDestroyed() && v.webContents.id === sender.id);
  if (!isTheView) return false;

  // The right view is not yet the right *frame*. A webContents is one object for every frame in
  // it, so on its own the check above accepts a subframe just as readily as the page itself —
  // and a Jellyfin view that has been navigated elsewhere could hold the real server in an
  // iframe, putting a live bridge inside a document tree someone else controls.
  //
  // So: the top frame only, and its origin has to be the configured one.
  //
  // The origin is the frame's committed security origin, not one parsed out of its URL. A preload
  // only runs once a navigation has committed, so by the time anything here is asked the origin is
  // already settled — and it is the honest answer where the URL is not: an about:blank document
  // reports the origin of whoever made it, where its URL parses to the opaque 'null'. Reading the
  // URL, and letting an unreadable or non-web origin through as "document start", meant a Jellyfin
  // view sent to someone else's page could step onto about:blank and be waved past this lock. The
  // preload does its own origin check before exposing anything; this is the second lock, and it
  // has to hold on its own.
  const frame = event.senderFrame;
  if (!frame || frame.parent) return false;
  const expected = jellyfinOrigin();
  if (!expected) return false;
  if (typeof frame.origin === 'string') return frame.origin === expected;
  // A build without WebFrameMain.origin: the URL is all there is, and anything it cannot vouch
  // for is refused rather than assumed.
  try {
    const origin = new URL(frame.url).origin;
    if (!origin.startsWith('http:') && !origin.startsWith('https:')) return false;
    return origin === expected;
  } catch {
    return false;
  }
}

// Push player state back to the page, so jellyfin-web's own progress reporting and UI follow
// what mpv is actually doing.
//
// Only to the pane the film belongs to. A grid can hold several Jellyfin panes, and each one's
// jellyfin-web believes whatever it hears: broadcast, a pane that had played something earlier took
// another pane's position for its own item's and reported it to the server — overwriting its
// resume point — and moved its own queue on when the other film's next-episode button was pressed.
function sendToJellyfin(event) {
  const view = jellyfinOwnerView();
  const wc = view && view.webContents;
  if (wc && !wc.isDestroyed()) wc.send('jellyfin-event', event);
}

// The shell source, handed to the preload synchronously because the page reads window.NativeShell
// while it boots and there is no later point to wait at. Not passed on the command line: it is
// far too big for argv.
// Built once. Every frame on the page asks for this over a *blocking* channel, so rebuilding
// ~37KB of source per request lets a page with many frames stall the main process; and the answer
// depends only on the machine's name and the app version, neither of which changes while running.
let jellyfinShellSource = null;

ipcMain.on('jellyfin-shell-source', (event) => {
  if (!fromJellyfinView(event)) {
    event.returnValue = null;
    return;
  }
  if (jellyfinShellSource === null) {
    jellyfinShellSource = jellyfinShellJs({ deviceName: os.hostname(), appVersion: APP_VERSION });
  }
  event.returnValue = jellyfinShellSource;
});

ipcMain.handle('jellyfin-player', async (event, method, payload) => {
  if (!fromJellyfinView(event) || !jellyfinPlayer) return null;
  const p = payload || {};
  try {
    // Everything but starting a film and asking after it acts on the one mpv, and so is the owning
    // pane's alone. Without this a pane whose film had just been taken over could stop the new
    // one: the 'stopped' it is sent as its own ends makes jellyfin-web call stop straight back,
    // which arrived while the other pane's play was still loading and tore it down. A stray seek,
    // volume, track or next-episode call from a non-owner pane likewise landed on someone else's
    // film.
    if (method !== 'play' && method !== 'getState' && jellyfinOwnerId !== null && event.sender.id !== jellyfinOwnerId) {
      return null;
    }
    switch (method) {
      case 'play': {
        // Only a media URL from the server the user configured.
        //
        // Everything here arrives from a web page. mpv opens whatever it is handed, so an
        // unchecked URL is an unchecked file open: file:// or a bare path would display any file
        // the user can read, and the replies to getState and the track calls would report back
        // whether it exists and how long it is. A non-media URL falls through to mpv's ytdl hook,
        // which runs yt-dlp against an address of the page's choosing.
        //
        // The page has no business naming anything but a stream on its own server, so that is all
        // it may name.
        //
        // A refusal is also said as an error event. The page has already reported the start by
        // the time this answers, and with no event it waits for 'playing' indefinitely — which is
        // what pointing the page at a second server looked like: every play hung, silently.
        const expected = jellyfinOrigin();
        // Said to the pane that asked, not to the film's owner: a refused play changes nothing
        // about whose film is playing, and the pane that is playing it has nothing to hear.
        const refuse = () => {
          if (!event.sender.isDestroyed()) {
            event.sender.send('jellyfin-event', {
              type: 'error',
              code: 'refused',
              message: t('StreamHub only plays from the server it is set up for'),
            });
          }
          return false;
        };
        let target = null;
        try {
          target = new URL(String(p.url || ''));
        } catch {
          return refuse();
        }
        if (!expected || target.origin !== expected) return refuse();
        if (target.protocol !== 'http:' && target.protocol !== 'https:') return refuse();
        // Another pane's film is playing: stop it properly before this pane takes mpv over. Loading
        // over it would leave that pane never told its film ended — still started, still reporting
        // progress for its own item at whatever position mpv now has — and the server never sent
        // the stop that writes its resume point. Stopped while it is still the owner, so the
        // 'stopped' goes to the pane it belongs to.
        if (jellyfinPlayer.isActive() && jellyfinOwnerId !== null && jellyfinOwnerId !== event.sender.id) {
          await jellyfinPlayer.stop().catch(() => {});
        }
        // This pane is the film's from now on: where it is tiled, whether it is on screen.
        jellyfinOwnerId = event.sender.id;
        syncPlayer();
        const startSeconds = Number(p.startPositionTicks || 0) / JELLYFIN_TICKS_PER_SECOND;
        // audioIndex/subtitleIndex are Jellyfin's stream numbering, not mpv's track ids; the
        // player maps them once the file is open. See trackIdForStreamIndex in player.js.
        // Credentials travel with each play rather than being held once: the user can sign out,
        // change account or repoint the server without the app restarting.
        const service = jellyfinService();
        if (service && service.url && p.server && p.server.token) {
          const opts = {
            // The configured address, never the one the page names. Reports go out from the main
            // process with an Authorization header, which is a request no web page can make
            // across origins on its own — letting the page choose the destination would hand it
            // exactly that, aimed anywhere it liked, including this machine and the local network.
            serverUrl: service.url,
            token: p.server.token,
            userId: p.server.userId,
            // The id jellyfin-web identifies itself with, so these reports join the session it
            // already opened. Sent empty, the server refuses to open one at all.
            deviceId: p.server.deviceId,
            deviceName: os.hostname(),
            version: APP_VERSION,
          };
          if (jellyfinApi) jellyfinApi.update(opts);
          else jellyfinApi = new JellyfinApi(opts);
        }

        // Sidecar subtitle files are fetched by mpv with the same token as the stream, so they
        // are held to the same rule: on the user's own server, or not at all.
        const externalSubtitles = (Array.isArray(p.externalSubtitles) ? p.externalSubtitles : [])
          .filter((s) => {
            if (!s || !Number.isInteger(Number(s.index))) return false;
            try {
              const u = new URL(String(s.url || ''));
              return u.origin === expected && (u.protocol === 'http:' || u.protocol === 'https:');
            } catch {
              return false;
            }
          })
          .map((s) => ({
            index: Number(s.index),
            url: new URL(String(s.url)).href,
            title: s.title ? String(s.title) : '',
            language: s.language ? String(s.language) : '',
          }));

        // Set before the play rather than after: mpv's 'active' arrives while play() is still
        // running, and that is when the desktop's media controls are told what is playing.
        jellyfinTitle = p.title ? String(p.title).slice(0, 200) : null;

        // The URL as parsed and checked above, not the string as sent: what mpv is given is then
        // exactly what was vetted.
        const started = await jellyfinPlayer.play(target.href, {
          startSeconds: Number.isFinite(startSeconds) ? startSeconds : 0,
          headers: p.headers,
          title: p.title,
          audioIndex: p.audioIndex,
          subtitleIndex: p.subtitleIndex,
          externalSubtitles,
          // Jellyfin's numbering of the source's audio and subtitle streams, for the player to
          // map onto mpv's tracks (see trackIdForStreamIndex). Shape-checked; nothing is fetched.
          streams: (Array.isArray(p.streams) ? p.streams : [])
            .filter((s) => s && Number.isInteger(Number(s.index)))
            .map((s) => ({
              index: Number(s.index),
              type: s.type === 'Audio' ? 'audio' : s.type === 'Subtitle' ? 'sub' : null,
              external: s.external === true,
            }))
            .filter((s) => s.type),
          meta: {
            itemId: p.itemId,
            mediaSourceId: p.mediaSourceId,
            audioIndex: p.audioIndex,
            subtitleIndex: p.subtitleIndex,
            // Carried so the progress and stop reports can name the same session the server
            // opened. Without it the server is never told this playback ended, and a transcode
            // it started for us keeps running after the user has walked away.
            playSessionId: p.playSessionId,
            playMethod: p.playMethod,
          },
        });

        // No start report from here. jellyfin-web sends its own the moment this resolves
        // (playbackmanager's onPlaybackStarted), for the same item, token and device — so the same
        // server session — and the server counts every start it is sent: a second one here made
        // each film's play count go up by two, and every webhook and scrobbler see two starts.
        return started;
      }
      // NOTE: every one of these is `return await`, deliberately. A bare `return somePromise`
      // inside a try settles *after* the try/catch has been left, so a rejection escapes the
      // catch below and rejects the ipcMain.handle instead — the exact thing that comment says
      // must never happen. Awaiting first keeps the failure inside the block.
      case 'pause':
        return jellyfinPlayer.mpv ? await jellyfinPlayer.mpv.pause() : null;
      case 'unpause':
        return jellyfinPlayer.mpv ? await jellyfinPlayer.mpv.play() : null;
      case 'stop':
        return await jellyfinPlayer.stop();
      case 'seek':
        // Through the player, not straight to mpv: a seek of the page's own means the user is still
        // watching, and lets go of a credits skip's pin on the position (see Player.seek).
        return await jellyfinPlayer.seek(Number(p.seconds) || 0);
      case 'setVolume':
        return jellyfinPlayer.mpv ? await jellyfinPlayer.mpv.setVolume(Number(p.volume)) : null;
      case 'setMuted':
        return jellyfinPlayer.mpv ? await jellyfinPlayer.mpv.setMuted(Boolean(p.muted)) : null;
      // The page speaks Jellyfin stream indices here too, so these go through the same mapping
      // as the initial selection rather than being passed to mpv as if they were track ids.
      //
      // What was picked is also remembered on the item, so the progress reports name the tracks
      // actually playing rather than the ones the film started with.
      case 'setAudioTrack': {
        if (!jellyfinPlayer.mpv) return null;
        const id = await jellyfinPlayer.trackIdForStreamIndex('audio', p.id);
        if (id === null) return null;
        if (jellyfinPlayer.current) jellyfinPlayer.current.audioIndex = Number(p.id);
        return await jellyfinPlayer.mpv.setAudioTrack(id);
      }
      case 'setSubtitleTrack': {
        if (!jellyfinPlayer.mpv) return null;
        if (p.id === null || Number(p.id) < 0) {
          if (jellyfinPlayer.current) jellyfinPlayer.current.subtitleIndex = -1;
          return await jellyfinPlayer.mpv.setSubtitleTrack(null);
        }
        const id = await jellyfinPlayer.trackIdForStreamIndex('sub', p.id);
        if (id === null) return null;
        if (jellyfinPlayer.current) jellyfinPlayer.current.subtitleIndex = Number(p.id);
        return await jellyfinPlayer.mpv.setSubtitleTrack(id);
      }
      case 'getState':
        return { ...jellyfinPlayer.state, active: jellyfinPlayer.isActive() };
      // What the page's queue has after the item playing, for the controls' next-episode button.
      // Shape-checked in the player; only a title and a flag cross over.
      case 'setNext':
        if (!jellyfinPlayer.isActive()) return null;
        jellyfinPlayer.setNext(p && typeof p === 'object' ? p : null);
        return null;
      default:
        return null;
    }
  } catch (err) {
    // A failed player call must never reject into the page: jellyfin-web would surface it as a
    // playback error and tear the session down, when the right outcome is usually a no-op.
    // eslint-disable-next-line no-console
    console.warn('[jellyfin] player call failed:', method, err && err.message);
    return null;
  }
});

// The sidebar's collapse button, and Ctrl+Shift+B from the app menu.
onChrome('toggle-sidebar', () => toggleSidebar());

// The menu's half. With auto-hide on, which is the default, the sidebar is usually stowed off the
// edge, and flipping full/rail there changed a preference nobody could see — the one shortcut that
// sounds like it brings the sidebar out did nothing visible, and the next peek came out as the
// rail. So from a stowed sidebar it brings it out instead, with the keyboard, the way the quick
// switch does; once it is out, the same keys toggle it as before. The sidebar's own collapse button
// can only be clicked while it is out, so it goes straight to toggleSidebar.
function revealOrToggleSidebar() {
  const stowed = config.settings.autoHideSidebar !== false && chromeRegion === 'peek';
  if (stowed && chromeView && !chromeView.webContents.isDestroyed()) {
    chromeView.webContents.focus();
    chromeView.webContents.send('reveal-sidebar');
    return;
  }
  toggleSidebar();
}

function toggleSidebar() {
  sidebarCollapsed = !sidebarCollapsed;
  // No layout call here: the renderer reports how much of the window the sidebar is holding once it
  // has re-rendered, and that is the one thing the docked inset is allowed to come from — see
  // set-chrome-region. Two sources for it is how the inset ends up disagreeing with the sidebar.
  config.settings.sidebarCollapsed = sidebarCollapsed;
  persist();
  broadcast();
}

// Reorder the enabled list to match the ids the sidebar sends after a drag.
onChrome('reorder-services', (_e, orderedIds) => {
  if (!Array.isArray(orderedIds)) return;
  const byId = new Map(config.services.map((s) => [s.id, s]));
  const next = [];
  for (const id of orderedIds) {
    if (byId.has(id)) {
      next.push(byId.get(id));
      byId.delete(id);
    }
  }
  for (const leftover of byId.values()) next.push(leftover); // keep any not mentioned
  config.services = next;
  persist();
  broadcast();
});

// Remove a service to the "removed" list (its login partition is kept on disk, so
// restoring later keeps the session). If it was active, fall back to another service.
onChrome('remove-service', (_e, serviceId) => {
  const idx = config.services.findIndex((s) => s.id === serviceId);
  if (idx === -1) return;
  const [service] = config.services.splice(idx, 1);
  if (!config.removed.some((s) => s.id === service.id)) config.removed.push(service);
  viewManager.destroyView(serviceId);

  // Drop its panes from the grid if it was tiled there — possibly several of them. A still-
  // populated grid just re-tiles; an emptied one falls through to single-view handling below.
  const wasGridded = gridPanes.some((p) => p.serviceId === serviceId);
  gridPanes = gridPanes.filter((p) => p.serviceId !== serviceId);
  if (gridMode && gridPanes.length) {
    const tiles = reconcileGrid();
    if (wasGridded) viewManager.showGrid(tiles);
  } else {
    gridMode = false;
    if (activeServiceId === serviceId || wasGridded) {
      activeServiceId = null;
      if (config.services[0]) switchService(config.services[0].id);
      else config.lastServiceId = null;
    }
  }
  // If this was the pane a film was playing from, off screen, nothing above noticed: the player
  // is told its owner is gone, so it stops and the resume point is reported.
  syncPlayer();
  persist();
  broadcast();
});

// Move a service back from the removed list to the end of the enabled list.
onChrome('restore-service', (_e, serviceId) => {
  const idx = config.removed.findIndex((s) => s.id === serviceId);
  if (idx === -1) return;
  const [service] = config.removed.splice(idx, 1);
  if (!config.services.some((s) => s.id === service.id)) config.services.push(service);
  persist();
  // If nothing is currently showing (e.g. the list had been emptied), open the restored
  // one so the content area isn't left blank; otherwise just refresh the lists.
  if (!activeServiceId) switchService(service.id);
  else broadcast();
});

// Delete a site the user added, for good: the undo for add-a-site. Removing one only moves it to the
// removed list, and that list offers nothing but restore, so a mistyped address sat there for ever
// with a login partition of its own — and adding it again was refused as already removed.
//
// Only a custom site, and only from the removed list. The built-in services are the catalog: those
// are removed and restored, never forgotten, and a service still in the sidebar has to be removed
// first, which is what tears its views and grid panes down.
handleChrome('forget-service', async (_e, serviceId) => {
  if (typeof serviceId !== 'string' || !serviceId.startsWith('custom-')) return false;
  const idx = config.removed.findIndex((s) => s.id === serviceId);
  if (idx === -1) return false;
  config.removed.splice(idx, 1);
  viewManager.destroyView(serviceId);
  // Its sign-in goes with it. The partition directory itself stays — Chromium has no way to delete
  // one from a running app — but nothing is left in it.
  try {
    const ses = session.fromPartition(`persist:${viewManager.key(serviceId)}`);
    await ses.clearStorageData();
    await ses.clearCache();
  } catch {
    // Nothing to sign out of is no reason to keep the entry.
  }
  if (Array.isArray(config.settings.adblockOff) && config.settings.adblockOff.includes(serviceId)) {
    config.settings.adblockOff = config.settings.adblockOff.filter((id) => id !== serviceId);
    adblocker.setExcluded(config.settings.adblockOff);
  }
  icons.forget(serviceId);
  persist();
  broadcast();
  return true;
});

// Add a site of the user's own — Pluto TV, Nebula, whatever the built-in list does not have. The
// README has always promised "any others you add", and config.sanitize has always been able to
// hold one; until now the only way in was hand-editing services.json.
//
// The address is read the way a browser's address bar reads it: no scheme means https, and only
// http or https is accepted at all — a service view will load whatever it is given, and this one
// arrives as typed text. Anything after a '#' is dropped; a login in the URL is refused rather than
// saved in plain text in the config. The id carries a timestamp, so it can never land on one of
// the shipped services' ids (or a removed custom one's) and inherit that service's partition or
// its Widevine and self-hosted treatment; views.key() gives it a login partition of its own, and
// its logo is learned on the first visit like any other.
const CUSTOM_COLORS = ['#5aa9c9', '#c9805a', '#8a6bd1', '#5ac98f', '#c95a7d', '#c9b25a'];

function readSiteAddress(input) {
  if (typeof input !== 'string') return null;
  let raw = input.trim();
  if (!raw || raw.length > 2048) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  url.hash = '';
  return url;
}

handleChrome('add-service', (_e, name, input) => {
  const url = readSiteAddress(input);
  if (!url) return { ok: false, error: t('That cannot be read as a web address.') };
  // Already in the list, or in the removed one: point at it rather than adding a twin that would
  // share nothing with it — not even the login.
  //
  // Compared by host, not by origin: the shipped entries are www hosts (https://www.netflix.com) and
  // people type the bare domain, and http and https of one host are the same site. An exact origin
  // match let 'netflix.com' in as a second, signed-out Netflix with a partition of its own.
  const siteKey = (u) => u.hostname.toLowerCase().replace(/^www\./, '') + (u.port ? `:${u.port}` : '');
  const same = (s) => {
    try {
      return siteKey(new URL(s.url)) === siteKey(url);
    } catch {
      return false;
    }
  };
  const existing = config.services.find(same);
  if (existing) return { ok: false, error: t('{name} is already in the sidebar.', { name: existing.name }) };
  const removed = config.removed.find(same);
  if (removed) return { ok: false, error: t('{name} is in the removed list — restore it from there.', { name: removed.name }) };

  const host = url.hostname.replace(/^www\./, '');
  const label = (typeof name === 'string' ? name.trim() : '').slice(0, 40) || host.slice(0, 40);
  const slug = host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'site';
  const id = `custom-${slug}-${Date.now().toString(36)}`;
  const count = config.services.length + config.removed.length;
  const service = configStore.sanitize({
    id,
    name: label,
    url: url.href,
    color: CUSTOM_COLORS[count % CUSTOM_COLORS.length],
  });
  if (!service) return { ok: false, error: t('That cannot be read as a web address.') };
  config.services.push(service);
  persist();
  // Opened at once: adding a site is asking to go there, and its first visit is what signs in and
  // teaches the sidebar its logo. Both of these persist and broadcast on their own.
  //
  // While gridded it goes in as a pane, as any service picked in grid mode does. switchService
  // would leave the grid and stop every stream in it, which nothing in the form warns of. A grid
  // that is already full is left alone: the site is in the sidebar, ready for when there is room.
  if (gridMode) {
    if (gridPanes.length < MAX_GRID_PANES) addGridPane(service.id);
    else broadcast();
  } else switchService(service.id);
  return { ok: true, id: service.id };
});

// Quit and start again — the settings that are launch flags (hardware decoding, smooth playback)
// offer it once they are changed. Inside an AppImage app.relaunch() would start the mounted copy,
// which is unmounted as this one exits, so the AppImage itself is started instead, the same way an
// installed update is (see relaunchAfterExit).
//
// Outside an AppImage it is app.relaunch(), which starts the successor with this process's own
// environment — and that environment has CHROME_DESKTOP in it, set by Chromium on itself, which
// kills a starting Electron at the zygote (see relaunchAfterExit). Left in, Restart quit the app
// from `npm start` or the pacman package and nothing ever came back.
function restartApp() {
  quitting = true;
  if (process.env.APPIMAGE) relaunchAfterExit(process.env.APPIMAGE);
  else {
    // Deleting it from process.env unsets it for real, and app.relaunch() passes on what is left.
    delete process.env.CHROME_DESKTOP;
    app.relaunch();
  }
  app.quit();
}

handleChrome('restart-app', () => restartApp());

// ---- Self-hosted services (Jellyfin) ----
//
// A self-hosted service has no address until the user gives one, and until then its view shows
// the setup page (src/ui/setup.html) asking for it. This is that page's other end.

// The setup page as the URL its view actually reports. The two handlers below are the only ones
// reachable from a *service* view rather than from our own chrome, so each one checks it is
// really that page calling — a site can never hold this bridge (views.js only attaches the setup
// preload to a view showing this file), and this makes that structural rather than incidental.
const SETUP_PAGE_URL = pathToFileURL(path.join(__dirname, 'ui', 'setup.html')).href;

function fromSetupPage(event) {
  const sender = event && event.sender;
  if (!sender || sender.isDestroyed()) return false;
  return sender.getURL().startsWith(SETUP_PAGE_URL);
}

// Jellyfin's unauthenticated "who am I" endpoint. Asking before saving is what turns a typo into
// a sentence rather than a blank page, and naming the server it found is how the user can see
// they reached their own and not, say, the router's web interface.
const JELLYFIN_PUBLIC_INFO = '/System/Info/Public';
const PROBE_TIMEOUT_MS = 8000;

// Say what actually went wrong in the terms the user can act on — the wrong port, a machine that
// is off, a certificate the app will not accept — rather than handing over a stack of an error.
function describeProbeError(err, url) {
  const name = (err && err.name) || '';
  const code = (err && err.cause && err.cause.code) || (err && err.code) || '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return t(
      'No answer from {url} within {n} seconds. Is the server on, and reachable from this machine?',
      { url, n: PROBE_TIMEOUT_MS / 1000 },
    );
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return t('No such host as {url}.', { url });
  if (code === 'ECONNREFUSED') {
    return t(
      "Nothing is listening at {url}. Check the port — Jellyfin's own default is 8096.",
      { url },
    );
  }
  if (code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return t('Could not reach {url} from this machine.', { url });
  }
  if (/CERT|SSL|TLS/i.test(code)) {
    return t(
      "The server's HTTPS certificate is not one this app will accept. Over the local network " +
        'use plain http, or give the server a real certificate.',
    );
  }
  return t('Could not reach {url}.', { url });
}

// Is there a Jellyfin server at this address? Never throws at the page: a failure is a message.
ipcMain.handle('probe-server', async (event, input) => {
  if (!fromSetupPage(event)) return { ok: false, url: '', error: t('Not allowed.') };
  const url = normalizeServerUrl(input);
  if (!url) return { ok: false, url: '', error: t('That cannot be read as an address.') };
  try {
    const res = await fetch(`${url}${JELLYFIN_PUBLIC_INFO}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        ok: false,
        url,
        error: t(
          'Something answered at {url}, but with {status}. ' +
            'If Jellyfin is served under a path, include it.',
          { url, status: res.status },
        ),
      };
    }
    const info = await res.json().catch(() => null);
    if (!info || typeof info.Version !== 'string') {
      return {
        ok: false,
        url,
        error: t('Something answered at {url}, but it was not a Jellyfin server.', { url }),
      };
    }
    return {
      ok: true,
      url,
      name: typeof info.ServerName === 'string' && info.ServerName ? info.ServerName : 'Jellyfin',
      version: info.Version,
    };
  } catch (err) {
    return { ok: false, url, error: describeProbeError(err, url) };
  }
});

// Point a self-hosted service at an address — or, with '', send it back to its setup page.
//
// Its views are rebuilt rather than navigated: which preload a view carries is settled when it is
// made, and the setup page holds a bridge that a website must never be handed. Rebuilding is also
// what makes the switch immediate, since the page the user is looking at is the one being replaced.
async function applyServerUrl(serviceId, url) {
  const service = config.services.find((s) => s.id === serviceId);
  if (!service || !service.selfHosted) return false;
  // A film from the old server is stopped while there is still a client for that server to report
  // the stop to — below, that client is thrown away. Stopping after would leave the old server's
  // session (and any transcode) running, and the film without a resume point.
  if (jellyfinPlayer && jellyfinPlayer.isActive()) await jellyfinPlayer.stop().catch(() => {});
  // Whatever icon was kept came from the old address.
  icons.forget(service.id);
  if (url) {
    service.url = url;
  } else {
    if (service.url) service.lastUrl = service.url; // offer it back on the setup page
    service.url = '';
  }
  persist();

  // Whatever we were holding was issued by the *previous* server, for the previous account. It is
  // rebuilt from what the page hands over on the next play; until then there must be nothing here,
  // or a report about the item that was playing would go out to the old address carrying the old
  // token.
  jellyfinApi = null;

  viewManager.destroyView(service.id);
  if (gridMode && gridPanes.some((p) => p.serviceId === service.id)) {
    const tiles = reconcileGrid();
    if (tiles.length) viewManager.showGrid(tiles);
  } else if (activeServiceId === service.id) {
    viewManager.show(service);
  }
  broadcast();
  return true;
}

// From the setup page: this is the address, open it.
ipcMain.handle('set-server-url', (event, serviceId, input) => {
  if (!fromSetupPage(event)) return false;
  const url = normalizeServerUrl(input);
  if (!url) return false;
  return applyServerUrl(serviceId, url);
});

// From the sidebar's right-click menu: forget the address and go back to the setup page. The old
// one is kept to be offered there, and nothing else about the service — its login above all — is
// touched, so pointing it at the same server again picks up exactly where it left off.
onChrome('change-server', (_e, serviceId) => {
  applyServerUrl(serviceId, '').catch(() => {});
});

// Play Jellyfin through mpv, or leave it to the browser player.
//
// Unlike the glass switch above, this one cannot be applied in place: which preload a view
// carries — and so whether jellyfin-web is offered a native player at all — is fixed when the
// view is constructed. So the Jellyfin views are torn down and rebuilt, exactly as changing the
// server address does. The login is untouched, because that lives in the session partition
// rather than the view.
handleChrome('set-mpv-playback', async (_e, on) => {
  config.settings.mpvPlayback = on === true;
  viewManager.mpvPlayback = config.settings.mpvPlayback && Player.available();

  // Whatever is playing was started by the view about to be destroyed, so stop it first rather
  // than leaving mpv covering a page that no longer exists.
  // Let mpv go entirely, not just stop it. stop() deliberately keeps the process alive and idle
  // so the next item starts quickly — but the user has just said they do not want mpv used, and
  // leaving it holding the GPU for the rest of the session is not what that means.
  // Kept, not discarded: destroy() releases the process and the window but leaves the object
  // usable, and it is only ever built once at startup — dropping the reference here would leave
  // nothing to play with if the setting were turned back on.
  if (jellyfinPlayer) await jellyfinPlayer.destroy().catch(() => {});
  // The view that opened this session is about to be rebuilt, so the session is over: drop the
  // credentials with it rather than reporting into it from the next one.
  jellyfinApi = null;

  const service = jellyfinService();
  if (service) {
    viewManager.destroyView(service.id);
    if (gridMode && gridPanes.some((p) => p.serviceId === service.id)) {
      const tiles = reconcileGrid();
      if (tiles.length) viewManager.showGrid(tiles);
    } else if (activeServiceId === service.id) {
      viewManager.show(service);
    }
  }

  persist();
  broadcast();
  return config.settings.mpvPlayback;
});

handleChrome('set-glass-sidebar', (_e, on) => {
  config.settings.glassSidebar = on === true;
  // The picture either runs the full width of the window with the chrome over it, or starts where
  // the sidebar ends. Re-laying out is all it takes; nothing reloads.
  viewManager.glass = config.settings.glassSidebar;
  layout();
  persist();
  broadcast();
  return config.settings.glassSidebar;
});

// Toggle ad blocking across every service session. Turning it on for the first time has to
// fetch the filter engine, which can fail (offline, upstream down) — setEnabled reports the
// state it actually reached rather than the one that was asked for, so the checkbox can
// snap back instead of lying.
handleChrome('set-adblock', async (_e, on) => {
  const was = adblocker.status().enabled;
  const enabled = await adblocker.setEnabled(on);
  config.settings.adblock = enabled;
  persist();
  if (enabled) startAdblockStats();
  else stopAdblockStats();
  // Blocking only affects requests made from now on, so re-fetch what is already rendered — but
  // only if blocking actually changed. A switch that snapped back (ticked offline, the engine
  // download failed) changed nothing, and reloading every service for it cut off whatever was
  // playing for no effect at all.
  if (enabled !== was) viewManager.reloadAll();
  broadcast();
  return adblocker.status();
});

// Turn blocking off for a single service while leaving it on everywhere else. This is the
// escape hatch when a filter rule breaks one site: it should cost you that site's blocking,
// not all of it.
handleChrome('set-service-adblock', async (_e, serviceId, on) => {
  // Only a service the app knows: the exclusion list is saved, and an id nobody has would sit in
  // the config for good.
  const known = (list) => list.some((s) => s.id === serviceId);
  if (typeof serviceId !== 'string' || !(known(config.services) || known(config.removed))) {
    return adblocker.status();
  }
  await adblocker.setServiceEnabled(serviceId, on !== false);
  config.settings.adblockOff = adblocker.status().excluded;
  persist();
  const service = config.services.find((s) => s.id === serviceId);
  if (service) viewManager.reloadService(service); // blocking only affects new requests
  broadcast();
  return adblocker.status();
});

// Sign out of a service by wiping its cookies/storage/cache. Destructive and easy to hit by
// accident from a context menu, so confirm first and name the service being wiped.
handleChrome('clear-service-data', async (_e, serviceId) => {
  const service = config.services.find((s) => s.id === serviceId);
  if (!service) return false;
  const r = await dialog.showMessageBox(baseWindow, {
    type: 'warning',
    message: t('Sign out of {name}?', { name: service.name }),
    detail: t(
      "This clears {name}'s cookies, storage and cache, so you will be signed out " +
        'and it may ask you to verify this device again next time. Nothing else is affected.',
      { name: service.name },
    ),
    buttons: [t('Sign out'), t('Cancel')],
    defaultId: 1,
    cancelId: 1,
  });
  if (r.response !== 0) return false;
  // Signing out of Jellyfin ends the film mpv is playing from it, while the client that reports the
  // stop still holds the account being signed out of — and then that client goes too. A Jellyfin
  // token is a session on the server, not a cookie: wiping the page's storage does not revoke it,
  // so a client kept here would go on reporting as the user who just signed out.
  if (service.selfHosted) {
    if (jellyfinPlayer && jellyfinPlayer.isActive()) await jellyfinPlayer.stop().catch(() => {});
    jellyfinApi = null;
  }
  await viewManager.clearServiceData(service);
  return true;
});

// Pull fresh filter lists now. The fix for a site's new anti-adblock arrives as a list
// update, so waiting out the weekly refresh is not always acceptable.
handleChrome('refresh-filters', async () => {
  const ok = await adblocker.refresh();
  if (ok) viewManager.reloadAll();
  broadcast();
  return adblocker.status();
});

handleChrome('set-tray', (_e, on) => {
  config.settings.minimizeToTray = on === true;
  persist();
  applyTraySetting();
  broadcast();
  return config.settings.minimizeToTray;
});

handleChrome('set-auto-hide-sidebar', (_e, on) => {
  config.settings.autoHideSidebar = on === true;
  persist();
  broadcast();
  return config.settings.autoHideSidebar;
});

// How large the app is drawn. Applied at once — it is zoom, not a device scale factor, so nothing
// has to restart — and applyDisplayScale broadcasts what it settled on.
handleChrome('set-display-scale', (_e, value) => {
  config.settings.displayScale = displayScale.cleanChoice(value);
  persist();
  applyDisplayScale();
  broadcast();
  return config.settings.displayScale;
});

// GPU video decoding is a Chromium command-line switch, set before the app is ready (see the top
// of this file), so a change here only takes effect on the next launch. The sheet says so.
handleChrome('set-hw-decode', (_e, on) => {
  config.settings.hwDecode = on === true;
  persist();
  broadcast();
  return config.settings.hwDecode;
});

// Drawing without the graphics card (see the top of this file). A launch flag too, same as above.
handleChrome('set-software-rendering', (_e, on) => {
  config.settings.softwareRendering = on === true;
  persist();
  broadcast();
  return config.settings.softwareRendering;
});

// The XWayland vsync workaround (see the top of this file). A launch flag too, same as above.
handleChrome('set-smooth-playback', (_e, on) => {
  config.settings.smoothPlayback = on === true;
  persist();
  broadcast();
  return config.settings.smoothPlayback;
});

handleChrome('set-enhance', (_e, key, on) => {
  // Round-trip through cleanEnhance so an unknown key from the UI cannot write itself into the
  // saved settings, and the stored object always has exactly the keys this build knows about.
  config.settings.enhance = cleanEnhance({ ...config.settings.enhance, [key]: on === true });
  persist();
  viewManager.setEnhance(config.settings.enhance);
  broadcast();
  return config.settings.enhance;
});

onChrome('toggle-fullscreen', () => {
  if (!baseWindow || baseWindow.isDestroyed()) return;
  baseWindow.setFullScreen(!baseWindow.isFullScreen());
});

onChrome('reload-active', () => viewManager.reloadActive());
onChrome('go-back', () => viewManager.goBack());

// Numeric version compare: is `latest` newer than `current`? (e.g. "0.2.0" > "0.1.0")
function isNewerVersion(latest, current) {
  const a = String(latest).split('.').map((n) => parseInt(n, 10) || 0);
  const b = String(current).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return false;
}

// ---- Updates ----
// Whether electron-updater can install a new build in place, as opposed to only pointing the
// user at the download page.
//   * Windows: the packaged NSIS installer does the swap and relaunch itself.
//   * Linux: only the AppImage build can replace itself — it overwrites the file at $APPIMAGE,
//     which the AppImage runtime sets. Started any other way (`npm start`, an unpacked tree, a
//     distro package), there is nothing to swap.
function canSelfUpdate() {
  if (!app.isPackaged) return false;
  if (process.platform === 'win32') return true;
  // APPIMAGE is only an environment variable, and the updater writes to whatever file it names.
  // Believe it only when this process really is running out of a mounted AppImage.
  const appImage = process.env.APPIMAGE;
  const appDir = process.env.APPDIR;
  return Boolean(
    appImage && path.isAbsolute(appImage) && appDir && process.execPath.startsWith(appDir + path.sep)
  );
}

// The release page GitHub's API named, if it really is one of this repo's — otherwise the latest
// release page. The address arrives in a network response and goes to the desktop's URL handler,
// which will open any scheme it knows; only a GitHub page of our own has any business there.
function openDownloadPage(url) {
  const fallback = `https://github.com/${REPO}/releases/latest`;
  let target = fallback;
  try {
    const u = new URL(String(url || ''));
    if (u.protocol === 'https:' && u.host === 'github.com' && u.pathname.startsWith(`/${REPO}/`)) {
      target = u.href;
    }
  } catch {
    target = fallback;
  }
  shell.openExternal(target).catch(() => {});
}

// Ask GitHub what the newest release is, without downloading anything. Used for the
// fallback path, where we only need a version number and a page to send the user to.
//
// With a deadline of its own. Node's fetch has none worth the name — on a connection that has
// stalled rather than been refused (a captive portal, a half-open socket) it waits out a five-minute
// headers timeout — and for all that time the check counts as in flight: the button sits on
// "Checking…" and every further click is turned away as busy. Same reasoning as FETCH_TIMEOUT_MS in
// adblock.js. A timeout throws like any other failure, so the interactive check offers the download
// page and the quiet one keeps what it already knew.
const RELEASE_CHECK_TIMEOUT_MS = 15000;

async function fetchLatestRelease() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'StreamHub' },
    signal: AbortSignal.timeout(RELEASE_CHECK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
  const data = await res.json();
  return { version: String(data.tag_name || '').replace(/^v/, ''), url: data.html_url };
}

// electron-updater deletes the running AppImage and writes the new one beside it. It keeps
// the SAME path — so desktop entries, docks and pinned icons keep working — only when the
// current filename carries no version number; otherwise it names the new file after the new
// version, and every launcher the user set up points at a file that no longer exists. We
// ship "StreamHub.AppImage" (see build.artifactName) precisely to take the in-place branch.
//
// The one exception is a build still running under an older, versioned name: that update has
// to rename the file once. Detect it so we can say so up front rather than silently breaking
// their launchers again. See AppImageUpdater.doInstall in electron-updater.
function appImageWillBeRenamed() {
  const current = process.env.APPIMAGE;
  return Boolean(current) && /\d+\.\d+\.\d+/.test(path.basename(current));
}

// Ask whether a newer release exists, quietly: no dialogs, no download, and failures
// (offline, GitHub rate-limited, castLabs down) resolve to null rather than throwing. This
// runs unprompted in the background, so it must never interrupt the user — the only thing it
// is allowed to do is light up the sidebar button.
async function checkQuietly() {
  try {
    if (!canSelfUpdate()) {
      const latest = await fetchLatestRelease();
      return isNewerVersion(latest.version, APP_VERSION) ? latest.version : null;
    }
    const result = await autoUpdater.checkForUpdates();
    const latest = result && result.updateInfo && result.updateInfo.version;
    return latest && isNewerVersion(latest, APP_VERSION) ? latest : null;
  } catch {
    // A background check that cannot reach the network is not an error — and not news either:
    // undefined, unlike null ("nothing newer"), leaves an update already found standing.
    return undefined;
  }
}

// autoDownload is off, so this only ever fetches release metadata — the ~130MB AppImage is
// still not touched until the user asks for it.
const UPDATE_POLL_MS = 6 * 60 * 60 * 1000;

async function pollForUpdate() {
  const latest = await checkQuietly();
  if (latest === undefined) return; // could not ask; what we knew still stands
  if (latest === pendingUpdate) return; // nothing changed; don't churn the UI
  pendingUpdate = latest;
  broadcast();
}

// Start the new AppImage once this process is gone.
//
// The obvious ways to do this — electron-updater's own run-after-install, or app.relaunch() —
// both launch the successor from inside a process that is about to disappear, and everything
// this process runs from (the Electron binary, its libraries) lives in the AppImage's mount
// under /tmp/.mount_*, which the runtime tears down the moment we exit. That race is why
// "Restart now" could leave the user with no app running at all.
//
// So the job goes to /bin/sh, which is a real file on the host and outlives us: it waits for
// our pid to disappear, then execs the new build. Its environment is stripped of the old
// mount's variables — they point into a directory that is about to stop existing — and the
// new AppImage's runtime sets its own on the way up.
function relaunchAfterExit(appImagePath) {
  const env = { ...process.env };
  for (const key of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD', 'LD_LIBRARY_PATH', 'LD_PRELOAD']) {
    delete env[key];
  }
  // CHROME_DESKTOP has to go too, and it is not one of the AppImage's.
  //
  // Chromium sets it on *itself* at runtime, for desktop integration — it is absent from the
  // environment the app was launched with (/proc/self/environ does not have it) and present in
  // process.env, which is what this copies. So the successor is started carrying it.
  //
  // An Electron process that starts with CHROME_DESKTOP already set dies before it draws
  // anything: "FATAL zygote_host_impl_linux.cc Check failed: . : Invalid argument (22)".
  // Reproduced on this build every time, with any value, packaged or from source; take the
  // variable away and the very same environment starts cleanly.
  //
  // It is silent, because the successor is detached with its output discarded — so the whole
  // failure the user sees is an app that quits to install an update and never comes back.
  delete env.CHROME_DESKTOP;

  // The successor is started with the arguments this one was given. They are how the user asked
  // for X11 (--ozone-platform=x11, which embedded mpv and the XWayland and Hyprland handling all key
  // off) or named a keyring (--password-store, which decides whether the cookies can be decrypted
  // at all) — coming back without them is coming back as a different app, or signed out.
  // app.relaunch(), the path outside an AppImage, keeps argv the same way.
  //
  // Two kinds are left behind: Chromium's own --type= (never on a browser process's line, but
  // cheap to be sure of), and --no-sandbox, which the AppImage's AppRun adds by itself when this
  // machine needs it — passing ours on would switch the sandbox off on a machine that has since
  // stopped needing that.
  const args = process.argv
    .slice(1)
    .filter((a) => typeof a === 'string' && !a.startsWith('--type=') && a !== '--no-sandbox');

  const child = spawn(
    '/bin/sh',
    [
      '-c',
      'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; shift; exec "$@"',
      'streamhub-relaunch', // $0
      String(process.pid), //  $1: wait for us to exit…
      appImagePath, //         $2: …then become the new build…
      ...args, //              $3…: …started the way this one was
    ],
    {
      detached: true, // its own session, so our exit doesn't take it down with us
      stdio: 'ignore',
      env,
      cwd: os.homedir(), // our cwd may itself be inside the mount that is about to go away
    },
  );
  child.unref();
}

// Download the new build, then restart into it. Progress goes to the update button so a
// 120MB download isn't a silently frozen UI.
async function downloadAndInstall(info) {
  // Attached for this download and taken off again afterwards. It used to be added here and never
  // removed, so a second attempt in the same session (a failed download, a "Later" followed by a
  // change of mind) left two listeners pushing the same percentage, then three — and eventually
  // Node's max-listeners warning on top of it.
  const onProgress = (p) => sendToUi('update-progress', Math.round(p.percent));
  autoUpdater.on('download-progress', onProgress);

  try {
    await autoUpdater.downloadUpdate();
  } catch (err) {
    sendToUi('update-progress', null);
    throw err;
  } finally {
    autoUpdater.off('download-progress', onProgress);
  }
  sendToUi('update-progress', 'done');

  // Windows: hand off to the NSIS installer, which swaps the files and relaunches the app
  // itself, so none of the AppImage in-place / manual-relaunch handling below applies.
  if (process.platform === 'win32') {
    const r = await dialog.showMessageBox(uiParent(), {
      type: 'info',
      message: t('StreamHub v{version} is ready', { version: info.version }),
      detail: t('Restart now to finish updating?'),
      buttons: [t('Restart now'), t('Later')],
      defaultId: 0,
      cancelId: 1,
    });
    // "Later" is safe: the download is cached and autoInstallOnAppQuit applies it on the next
    // real quit. isSilent: true runs the installer without its wizard; isForceRunAfter: true
    // relaunches the app once it finishes.
    if (r.response !== 0) return;
    autoUpdater.quitAndInstall(true, true);
    return;
  }

  const renamed = appImageWillBeRenamed();
  const r = await dialog.showMessageBox(uiParent(), {
    type: 'info',
    message: t('StreamHub v{version} is ready', { version: info.version }),
    detail:
      t('Restart now to finish updating?') +
      (renamed
        ? `\n\n${t(
            'This update also drops the version number from the AppImage\'s filename (it becomes ' +
              '"StreamHub.AppImage"), so shortcuts and pinned icons will need pointing at it one ' +
              'last time. From then on the file keeps its name and path, and updates will no ' +
              'longer break them.',
          )}`
        : ''),
    buttons: [t('Restart now'), t('Later')],
    defaultId: 0,
    cancelId: 1,
  });
  // "Later" is safe to take: the download is cached, and autoInstallOnAppQuit applies it the
  // next time the app is closed (without restarting into it, which is what "later" means).
  if (r.response !== 0) return;

  // isSilent: true — there is no installer UI to show on Linux; this just swaps the AppImage.
  // isForceRunAfter: false — we relaunch ourselves, below, rather than letting electron-updater
  // spawn the new build from this dying process.
  //
  // The swap is synchronous (the quit it triggers is not), so once this returns the new file
  // is on disk and we know its final path, including the one-off rename case.
  let installError = null;
  const onError = (err) => {
    installError = err;
  };
  autoUpdater.once('error', onError);
  autoUpdater.quitAndInstall(true, false);
  autoUpdater.off('error', onError);
  if (installError) throw installError; // no new build to restart into; offer the download page

  relaunchAfterExit(installedAppImage || process.env.APPIMAGE);
}

// Check for a newer release and, when we can, install it in place rather than making the
// user download it from a browser. Whatever this learns also settles the sidebar button's
// highlight: finding nothing must clear it, or it would keep flashing at an update the user
// has just been told they do not have.
// One check at a time. The button is disabled while one runs, but a second request arriving anyway
// would stack a second set of dialogs and, past "Install", a second download of the same file.
let updateCheckInFlight = false;

handleChrome('check-for-updates', async () => {
  if (updateCheckInFlight) return { busy: true };
  updateCheckInFlight = true;
  try {
    return await checkForUpdatesInteractive();
  } finally {
    updateCheckInFlight = false;
  }
});

async function checkForUpdatesInteractive() {
  const current = APP_VERSION;
  try {
    if (!canSelfUpdate()) {
      const latest = await fetchLatestRelease();
      const newer = Boolean(latest.version) && isNewerVersion(latest.version, current);
      pendingUpdate = newer ? latest.version : null;
      broadcast();
      if (newer) {
        const r = await dialog.showMessageBox(uiParent(), {
          type: 'info',
          message: t('Update available: v{version}', { version: latest.version }),
          detail: `${t(
            "You're on v{current}. This copy of StreamHub can't update itself, so the new " +
              'build has to be downloaded manually.',
            { current },
          )}\n\n${t('Open the download page?')}`,
          buttons: [t('Download'), t('Later')],
          defaultId: 0,
          cancelId: 1,
        });
        if (r.response === 0) openDownloadPage(latest.url);
        return { hasUpdate: true, latest: latest.version, current, selfUpdate: false };
      }
      dialog.showMessageBox(uiParent(), {
        type: 'info',
        message: t("You're up to date"),
        detail: t('StreamHub v{version} is the latest version.', { version: current }),
      });
      return { hasUpdate: false, latest: latest.version, current };
    }

    const result = await autoUpdater.checkForUpdates();
    const latest = result?.updateInfo?.version;
    const newer = Boolean(latest) && isNewerVersion(latest, current);
    pendingUpdate = newer ? latest : null;
    broadcast();
    if (!newer) {
      dialog.showMessageBox(uiParent(), {
        type: 'info',
        message: t("You're up to date"),
        detail: t('StreamHub v{version} is the latest version.', { version: current }),
      });
      return { hasUpdate: false, latest, current };
    }

    const r = await dialog.showMessageBox(uiParent(), {
      type: 'info',
      message: t('Update available: v{version}', { version: latest }),
      detail: t("You're on v{current}. Download and install it now?", { current }),
      buttons: [t('Install'), t('Later')],
      defaultId: 0,
      cancelId: 1,
    });
    if (r.response !== 0) return { hasUpdate: true, latest, current, installing: false };

    await downloadAndInstall(result.updateInfo);
    return { hasUpdate: true, latest, current, installing: true };
  } catch (err) {
    const message = (err && err.message) || String(err);
    // A failed self-update must not be a dead end (read-only AppImage path, no release
    // metadata, flaky network) — offer the browser download instead.
    const r = await dialog.showMessageBox(uiParent(), {
      type: 'error',
      message: t('Update failed'),
      detail: `${message}\n\n${t('Open the download page instead?')}`,
      buttons: [t('Open download page'), t('Close')],
      defaultId: 0,
      cancelId: 1,
    });
    if (r.response === 0) openDownloadPage();
    return { error: message };
  }
}

// ---- App lifecycle ----
// A site asking for a client certificate gets none. Electron's default is to hand over the first
// certificate in the user's store without asking, which would identify them to any page that
// thinks to request one.
app.on('select-client-certificate', (event, _webContents, _url, _list, callback) => {
  event.preventDefault();
  callback();
});

app.whenReady().then(async () => {
  // A losing instance has already called app.quit() above. Should it get here first anyway, stop
  // before Widevine, the config and the service views — none of the profile may be touched.
  if (!gotInstanceLock) return;
  // First, so that anything said from here on is said in it.
  i18n.setLanguage(config.settings.language, systemLanguage());
  if (sandboxOff) {
    // eslint-disable-next-line no-console
    console.warn(
      '[sandbox] running with --no-sandbox: unprivileged user namespaces are unavailable here ' +
        '(on Ubuntu 23.10+, AppArmor restricts them), so service pages are not OS-sandboxed. ' +
        'An AppArmor profile granting userns to the AppImage restores the sandbox.',
    );
  }
  // Download + verify the Widevine CDM bundled by castLabs ECS before any playback.
  // If it fails (offline, flaky network, castLabs outage) the window must still open; the
  // user is told when they open a service that needs it (warnWidevineIfNeeded).
  try {
    await components.whenReady();
    // eslint-disable-next-line no-console
    console.log('[widevine] components ready:', components.status());
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[widevine] failed to initialize:', err);
    // No dialog here — see warnWidevineIfNeeded. The window still opens normally.
    widevineError = err;
  }
  // `config` was read before ready (see the top of this file); the rest of the state comes from it.
  sidebarCollapsed = config.settings.sidebarCollapsed === true;
  // The sidebar starts collapsed if that is how it was left, so a docked page has to start at the
  // rail's edge rather than the full sidebar's. Set before the window is made, which lays the
  // first frame out — set after, pages booted at the wrong width, and some (jellyfin-web) measure
  // only once.
  if (sidebarCollapsed) dockInsetWidth = SIDEBAR_RAIL_WIDTH;
  gridMode = config.gridMode === true;
  gridPanes = Array.isArray(config.gridPanes) ? config.gridPanes.slice(0, MAX_GRID_PANES) : [];
  gridLayout = GRID_LAYOUTS.includes(config.gridLayout) ? config.gridLayout : 'auto';

  // Restore the per-service exclusions before anything is attached, or a service the user
  // turned blocking off for would get the engine for the first page load and then lose it.
  adblocker.setExcluded(config.settings.adblockOff);

  // Bring the filter engine up *before* the first service view exists. Attaching it after
  // the window opens would race the first page load, letting exactly the requests we mean
  // to block through. Cached, this is a file read; on a first run it is a small download,
  // and if it fails the app still opens — just without blocking.
  if (config.settings.adblock) {
    const enabled = await adblocker.setEnabled(true);
    config.settings.adblock = enabled;
    if (enabled) startAdblockStats();
  }

  buildAppMenu();
  createWindow();
  // The view manager is built by createWindow, so its copy of the enhancement settings is seeded
  // here rather than at load. Injection happens per document load, which is still ahead.
  viewManager.setEnhance(cleanEnhance(config.settings.enhance));
  applyTraySetting();

  // System media controls. Electron gives us none on Linux, so serve MPRIS ourselves — the
  // hardware media keys already work (see shortcuts.js); this is what makes the *panel*,
  // the lock screen and the media applet show and drive what is playing. Absent (not fatal)
  // where there is no session bus.
  //
  // MPRIS is a Linux/D-Bus interface, so it only runs there. On Windows `mpris` stays null;
  // onPlaybackChange already no-ops when it is, and the hardware media keys still work through
  // shortcuts.js. (Windows' own SMTC overlay is a possible future addition, not wired here.)
  if (process.platform === 'linux') {
    mpris = new Mpris({
      playPause: () => mediaPlayPause(null),
      play: () => mediaPlayPause(true),
      pause: () => mediaPlayPause(false),
      seek: (seconds) => mediaSeek(seconds),
      next: mediaNext,
      previous: mediaPrevious,
      raise: () => showWindow(),
      quit: () => {
        quitting = true;
        app.quit();
      },
    });
    mpris.start();
  }

  // Restore a grid that was open at last quit. Reconcile the saved panes against the current
  // list first (a service removed since could have fallen out); if nothing survives, drop back
  // to single view and let the sidebar open the last-watched service as usual.
  // The arrangement is restored even with the grid off, so turning it on later tiles the way the
  // picker says. And before tiling a restored grid, or it would lay out packed for a frame and
  // then jump into the layout the user actually chose.
  viewManager.setGridLayout(gridLayout);
  if (gridMode) {
    const tiles = reconcileGrid();
    if (tiles.length) viewManager.showGrid(tiles);
    else gridMode = false;
    const drmTile = tiles.find((t) => needsWidevine(t.service));
    if (drmTile) warnWidevineIfNeeded(drmTile.service);
  }

  // Look for a new release in the background so the sidebar button can announce one instead
  // of the user having to think to go and ask. Deferred a little: startup is already busy
  // fetching Widevine, the filter engine and the first service, and nothing here is urgent.
  setTimeout(pollForUpdate, 10000);
  setInterval(pollForUpdate, UPDATE_POLL_MS);
});

app.on('window-all-closed', () => {
  // With "minimize to tray" on, closing the window only hides it, so this fires only on a
  // real quit. Without it, closing the window is quitting, as before.
  unregisterMediaKeys();
  app.quit();
});

// Any route to quitting (menu, Ctrl+Q, session logout) has to get past the close-to-tray
// handler, which only stands aside once this is set.
//
// A film still playing is stopped first, and the stop report given a moment to reach the server:
// otherwise the process exits mid-request and the resume point is lost. Closing the window gets
// here the same way — the window's closed handler stops the player, and window-all-closed quits.
app.on('before-quit', (e) => {
  quitting = true;
  if (quitDrained) return;
  const filmPlaying = Boolean(jellyfinPlayer && jellyfinPlayer.isActive());
  if (!filmPlaying && stopReports.size === 0) return;
  e.preventDefault();
  quitDrained = true;
  const stopped = filmPlaying ? jellyfinPlayer.stop().catch(() => {}) : Promise.resolve();
  const drained = stopped.then(() => Promise.allSettled([...stopReports]));
  const grace = new Promise((resolve) => setTimeout(resolve, QUIT_REPORT_GRACE_MS));
  Promise.race([drained, grace]).then(() => app.quit());
});

app.on('will-quit', () => {
  unregisterMediaKeys();
  clearTimeout(playbackSettleTimer); // a stop still settling has nothing left to settle into
  setPlaybackInhibitor(false); // never leave the display-sleep inhibitor held after we exit
  destroyTray();
  if (mpris) mpris.stop(); // drop the bus name, or the panel keeps a dead player around
  // Take mpv with us. It is a separate process, so quitting mid-film otherwise leaves it playing
  // audio with no window and no way to reach it — and an mpv whose parent window has gone ignores
  // SIGTERM, so it survives until the next launch sweeps it. The quit sequence will not wait for
  // this to finish, but the socket write that asks mpv to exit goes out before the first await.
  if (jellyfinPlayer) {
    jellyfinPlayer.destroy().catch(() => {});
    jellyfinPlayer = null;
  }
});
