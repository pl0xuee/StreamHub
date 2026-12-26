// Persists the user's service list (order, additions, removals) to their own machine.
//
// The file lives under app.getPath('userData') — i.e. ~/.config/streamhub/services.json
// on Linux — NOT in the source tree and never committed. This is the only place the
// customised list is stored, alongside the per-service logins in the same userData dir.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { DEFAULT_SERVICES } = require('./services');
const { defaultEnhance, cleanEnhance } = require('./enhance');
const { cleanChoice: cleanDisplayScale } = require('./display-scale');
const { cleanLanguage } = require('./i18n');

function configPath() {
  return path.join(app.getPath('userData'), 'services.json');
}

// App settings, as opposed to the service list. Ad blocking ships off: it is experimental,
// and an over-broad filter rule breaking playback should be something the user opts into.
//
// `adblockOff` lists the services the blocker is NOT applied to while it is globally on.
// A deny-list rather than an allow-list, so that a service added later inherits the setting
// instead of silently going unblocked.
function defaultSettings() {
  return {
    adblock: false,
    adblockOff: [],
    sidebarCollapsed: false,
    minimizeToTray: false,
    // The sidebar floats over the video as tinted glass. Off docks it beside the video instead,
    // the way it used to sit: some people would rather have nothing at all over the picture, and
    // it is also the way out if a compositor will not composite one view over another.
    glassSidebar: true,
    mpvPlayback: true,
    // Keep the sidebar off the left edge until the pointer reaches for it. On by default: the
    // chrome floats over the page now, so resting out of the way is the whole point of it — off
    // pins it open, for anyone who would rather give up the space than reach.
    autoHideSidebar: true,
    // Per-site cosmetic tweaks, each switchable on its own — see enhance.js.
    enhance: defaultEnhance(),
    // How large to draw the app: 'auto' follows the monitor (see display-scale.js), or a fixed
    // factor the user picked.
    displayScale: 'auto',
    // Decode video on the GPU where the driver allows it. On by default: a streaming app spends
    // most of its life decoding video, and on the CPU a 4K VP9 or AV1 stream is a whole core. The
    // switch exists because a driver that gets it wrong shows green or black frames, and the way
    // out of that has to be one click rather than a reinstall.
    hwDecode: true,
    // Draw everything on the processor instead of the graphics card. Off by default, since it costs
    // speed everywhere; it is for a machine whose graphics driver cannot draw the app at all well.
    softwareRendering: false,
    // The app's own language: 'auto' (the system's) or one of the codes in i18n.js. The sites keep
    // whatever language each of them is set to.
    language: 'auto',
    // Present frames without waiting on vsync, under XWayland only — see main.js for what it fixes
    // and what it costs. On by default because what it fixes is video dropping frames, and the
    // streaming sites answering that by lowering the picture quality; the switch is there for a
    // machine where it does more harm than good.
    smoothPlayback: true,
  };
}

function cleanSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    adblock: s.adblock === true,
    adblockOff: Array.isArray(s.adblockOff) ? s.adblockOff.filter((x) => typeof x === 'string') : [],
    sidebarCollapsed: s.sidebarCollapsed === true,
    minimizeToTray: s.minimizeToTray === true,
    glassSidebar: s.glassSidebar !== false,
    // Play Jellyfin through mpv rather than the browser player. Defaults on, like the other
    // behaviour switches: a config written before this shipped should get the better playback,
    // and the switch is there for when a machine's mpv misbehaves. Whether it can actually be
    // honoured is a separate question — main.js also requires an mpv to exist.
    mpvPlayback: s.mpvPlayback !== false,
    // Defaults on, so an absent key (a config written before this shipped) keeps the behaviour.
    // `dimWhilePlaying` is what this was called when the sidebar faded rather than slid away, so a
    // config written before the rename still carries the user's choice: honour it.
    autoHideSidebar:
      s.autoHideSidebar !== undefined ? s.autoHideSidebar !== false : s.dimWhilePlaying !== false,
    enhance: cleanEnhance(s.enhance),
    displayScale: cleanDisplayScale(s.displayScale),
    hwDecode: s.hwDecode !== false,
    softwareRendering: s.softwareRendering === true,
    language: cleanLanguage(s.language),
    smoothPlayback: s.smoothPlayback !== false,
  };
}

// Where the window was last time. Position is allowed to be absent (let the WM place it),
// but a size is always returned so the caller never has to special-case a first run.
function defaultWindow() {
  return { width: 1280, height: 800, maximized: false };
}

function cleanWindow(raw) {
  const w = raw && typeof raw === 'object' ? raw : {};
  const num = (v, min) => (Number.isFinite(v) && v >= min ? Math.round(v) : undefined);
  const out = {
    width: num(w.width, 320) || 1280,
    height: num(w.height, 240) || 800,
    maximized: w.maximized === true,
  };
  // Only carry a position if both halves are there — half a position is not a position.
  const x = num(w.x, -32000);
  const y = num(w.y, -32000);
  if (x !== undefined && y !== undefined) {
    out.x = x;
    out.y = y;
  }
  return out;
}

function defaults() {
  return {
    services: DEFAULT_SERVICES.map((s) => ({ ...s })),
    removed: [],
    settings: defaultSettings(),
    window: defaultWindow(),
    lastServiceId: null,
    // Multi-view grid, remembered across launches like lastServiceId: whether grid mode was
    // on, and which panes (up to four) were tiled in it.
    gridMode: false,
    gridPanes: [],
    gridLayout: 'auto',
  };
}

// How the grid arranges its panes. Anything unrecognised falls back to the packed default
// rather than leaving the view manager with a layout it cannot lay out.
const GRID_LAYOUTS = ['auto', 'rows', 'columns'];

function cleanGridLayout(value) {
  return GRID_LAYOUTS.includes(value) ? value : 'auto';
}

// A remembered grid is at most four panes. A pane is a {paneId, serviceId} pair rather than a
// bare service id, because the same service may be tiled more than once — two Twitch streams
// side by side, say. `paneId` is what gives each tile a stable identity: it survives removing a
// *sibling* pane, so closing Twitch #1 leaves Twitch #2 showing the same page instead of
// shuffling views between tiles. main.js reconciles serviceIds against the current service list
// (a since-removed one just falls out).
function cleanGridPanes(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const { paneId, serviceId } = p;
    if (typeof paneId !== 'string' || typeof serviceId !== 'string') continue;
    if (seen.has(paneId)) continue; // duplicate paneIds would collide over one view
    seen.add(paneId);
    out.push({ paneId, serviceId });
    if (out.length === 4) break;
  }
  return out;
}

// Grids saved by versions before panes existed are a plain array of service ids. Read those as
// one pane each so an upgrade keeps the user's tiling rather than silently dropping it.
function migrateGridIds(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const id of list) {
    if (typeof id !== 'string' || out.some((p) => p.paneId === id)) continue;
    out.push({ paneId: id, serviceId: id });
    if (out.length === 4) break;
  }
  return out;
}

// Which shipped services keep their address on the user's own machine rather than on the web.
//
// This is a property of the *catalog*, never of the saved file: any writer that does not know the
// flag — an older build, a hand-edited services.json — drops it, and a Jellyfin demoted to an
// ordinary service is stuck for good, with no way back to its setup page and no way to change the
// server. So it is re-derived from the shipped list on every load, and the file is left carrying
// only the part that is genuinely the user's: the address itself.
const SELF_HOSTED_IDS = new Set(DEFAULT_SERVICES.filter((s) => s.selfHosted).map((s) => s.id));

function isWebUrl(value) {
  try {
    const p = new URL(value).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

// A service entry is only trusted if it has an id, a name, and an http(s) url.
//
// The one exception is a self-hosted service (Jellyfin — see services.js), whose address is the
// user's own server rather than anything this app can know: it is allowed to carry no url at
// all, which is what makes its view show the setup page asking for one.
function sanitize(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const { id, name, url, color, selfHosted, lastUrl } = entry;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof url !== 'string') return null;
  // The shipped catalog decides this, with the file's own claim only able to add to it — that is
  // what makes the flag survive a build that has never heard of it. See SELF_HOSTED_IDS above.
  const self = SELF_HOSTED_IDS.has(id) || selfHosted === true;
  if (!(self && url === '') && !isWebUrl(url)) return null;
  const out = { id, name, url, color: typeof color === 'string' ? color : '#5aa9c9' };
  if (self) {
    out.selfHosted = true;
    // The address it was last pointed at, kept so that changing server offers the old one back
    // instead of making it be typed out again from nothing.
    if (typeof lastUrl === 'string' && isWebUrl(lastUrl)) out.lastUrl = lastUrl;
  }
  return out;
}

function cleanList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const s = sanitize(raw);
    if (s && !seen.has(s.id)) {
      seen.add(s.id);
      out.push(s);
    }
  }
  return out;
}

// Load the saved config, falling back to defaults, bring the built-in entries' names and
// addresses up to date with the catalog, and fold in any newly shipped built-in services the
// user has not already seen (so app updates that add sites show them) without resurrecting ones
// the user deliberately removed.
function load() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch (err) {
    // A file that exists but will not parse is the user's whole setup — services, order, server,
    // settings — and the defaults about to replace it get saved over it at the first window move.
    // Keep the damaged copy beside it, so it can be recovered by hand.
    if (err && err.code !== 'ENOENT') {
      try {
        fs.copyFileSync(configPath(), `${configPath()}.bad`);
      } catch {
        /* unreadable as well as unparseable; nothing to keep */
      }
    }
    return defaults();
  }
  const cfg = {
    services: cleanList(raw && raw.services),
    removed: cleanList(raw && raw.removed),
    settings: cleanSettings(raw && raw.settings),
    window: cleanWindow(raw && raw.window),
    lastServiceId: typeof (raw && raw.lastServiceId) === 'string' ? raw.lastServiceId : null,
    gridMode: (raw && raw.gridMode) === true,
    // Prefer the pane list; fall back to the pre-pane `gridIds` format on first run after upgrade.
    gridPanes: raw && raw.gridPanes ? cleanGridPanes(raw.gridPanes) : migrateGridIds(raw && raw.gridIds),
    gridLayout: cleanGridLayout(raw && raw.gridLayout),
  };
  // An empty list means a corrupt or hand-emptied file: reset the catalog, but keep the
  // settings and window the user chose — they are independent of which services are listed.
  if (cfg.services.length === 0 && cfg.removed.length === 0) {
    return { ...defaults(), settings: cfg.settings, window: cfg.window };
  }

  // A built-in service's name, address and colour belong to the catalog, not to the file. Saved
  // entries are copies frozen at the time they were saved, and there is nowhere in the app to edit
  // one — so without this, a service that renames itself or moves (Max back to HBO Max, at a new
  // address) would keep its old name and its redirect for good on every existing install. The
  // removed list is refreshed too, so a service restored later comes back under its current name.
  //
  // Only those three fields, and never for a self-hosted entry: Jellyfin's address is the user's
  // own server, which the catalog knows nothing about. Everything else on the entry is left alone.
  const catalog = new Map(DEFAULT_SERVICES.map((d) => [d.id, d]));
  for (const entry of [...cfg.services, ...cfg.removed]) {
    const d = catalog.get(entry.id);
    if (!d || d.selfHosted || entry.selfHosted) continue;
    entry.name = d.name;
    entry.url = d.url;
    entry.color = d.color;
  }

  const known = new Set([...cfg.services, ...cfg.removed].map((s) => s.id));
  for (const d of DEFAULT_SERVICES) {
    if (!known.has(d.id)) cfg.services.push({ ...d });
  }
  return cfg;
}

// Written to a temporary file and renamed into place, which replaces the file in one step. Writing
// in place truncates it first, so a crash or a power cut mid-write — and this runs on every switch
// and window move — left an empty file, which load() then reads as no config at all.
function save(cfg) {
  const tmp = `${configPath()}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          services: cfg.services,
          removed: cfg.removed,
          settings: cleanSettings(cfg.settings),
          window: cleanWindow(cfg.window),
          lastServiceId: typeof cfg.lastServiceId === 'string' ? cfg.lastServiceId : null,
          gridMode: cfg.gridMode === true,
          gridPanes: cleanGridPanes(cfg.gridPanes),
          gridLayout: cleanGridLayout(cfg.gridLayout),
        },
        null,
        2,
      ),
    );
    fs.renameSync(tmp, configPath());
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[config] failed to save services.json:', err);
  }
}

module.exports = { load, save, sanitize, configPath };
