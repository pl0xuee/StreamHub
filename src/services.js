// Built-in default catalog. Each entry is loaded as the official website inside its own
// persistent, isolated WebContentsView (see views.js); `color` tints the sidebar icon.
//
// This is only the SHIPPED starting list. The user's actual list — reordered, with sites
// added or removed — is stored per-user on their own machine (see config.js), never in
// this source file. Logins likewise live only in that per-user data dir.
const DEFAULT_SERVICES = [
  { id: 'netflix',     name: 'Netflix',     url: 'https://www.netflix.com',       color: '#e50914' },
  { id: 'prime',       name: 'Prime Video', url: 'https://www.primevideo.com',    color: '#1399ff' },
  { id: 'disney',      name: 'Disney+',     url: 'https://www.disneyplus.com',    color: '#1f80e0' },
  // The id stays 'max' whatever the service is called this year: it names the partition holding
  // the user's login (views.js), and config.js refreshes the name and address of saved entries.
  { id: 'max',         name: 'HBO Max',     url: 'https://play.hbomax.com',       color: '#3b5bff' },
  { id: 'hulu',        name: 'Hulu',        url: 'https://www.hulu.com',          color: '#1ce783' },
  { id: 'youtube',     name: 'YouTube',     url: 'https://www.youtube.com',       color: '#ff0033' },
  { id: 'youtubetv',   name: 'YouTube TV',  url: 'https://tv.youtube.com',        color: '#cc0000' },
  { id: 'appletv',     name: 'Apple TV',    url: 'https://tv.apple.com',          color: '#457fe6' },
  { id: 'paramount',   name: 'Paramount+',  url: 'https://www.paramountplus.com', color: '#0064ff' },
  { id: 'peacock',     name: 'Peacock',     url: 'https://www.peacocktv.com',     color: '#8b5cf6' },
  { id: 'crunchyroll', name: 'Crunchyroll', url: 'https://www.crunchyroll.com',   color: '#f47521' },
  { id: 'twitch',      name: 'Twitch',      url: 'https://www.twitch.tv',         color: '#9146ff' },
  { id: 'rumble',      name: 'Rumble',      url: 'https://rumble.com',            color: '#85c742' },
  { id: 'tubi',        name: 'Tubi',        url: 'https://tubitv.com',            color: '#fa382f' },
  // Jellyfin is the one entry here that is not a website: it is the user's own server, so there
  // is no address to ship with the app. `selfHosted` says exactly that — the entry starts with
  // no url, and its view shows the built-in setup page (src/ui/setup.html) asking where the
  // server is until the user has said. See needsSetup below.
  { id: 'jellyfin',    name: 'Jellyfin',    url: '',                              color: '#aa5cc3', selfHosted: true },
];

// Built-in services whose video is Widevine-protected, so they cannot play without the CDM that
// castLabs downloads at startup. Matched by id rather than stored on the entry: the user's list
// is a saved copy (config.js), so a new field here would never reach entries saved before it.
// A site the user added themselves is unknown, and is not warned about.
const DRM_SERVICE_IDS = new Set([
  'netflix', 'prime', 'disney', 'max', 'hulu', 'youtubetv', 'appletv', 'paramount', 'peacock',
  'crunchyroll',
]);

function needsWidevine(service) {
  return Boolean(service && DRM_SERVICE_IDS.has(service.id));
}

// A self-hosted service that has not been pointed at a server yet. Its view loads the setup
// page instead of a site (views.js), and the address the user gives there is saved onto the
// entry as its `url` (main.js), after which it behaves like every other service.
function needsSetup(service) {
  return Boolean(service && service.selfHosted && !service.url);
}

// Turn what someone types on the setup page into a base URL the app can load, or null if it
// cannot be read as an address at all.
//
// Three things are forgiven, because all three are what people actually type or paste:
//   * no scheme — a bare `192.168.1.10:8096` is assumed to be http, which is what a server on
//     the local network speaks;
//   * a trailing slash;
//   * the web client's own entry point. Copying the address out of a browser gives you
//     `…/web/index.html#/home.html`, while the server (and its API) sits at the root above it.
// A path is otherwise kept, since a server behind a reverse proxy often lives under one —
// `https://media.example.com/jellyfin`.
function normalizeServerUrl(input) {
  if (typeof input !== 'string') return null;
  let raw = input.trim();
  if (!raw) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  const basePath = url.pathname.replace(/\/+$/, '').replace(/\/web(\/index\.html)?$/i, '');
  return `${url.origin}${basePath}`;
}

// Desktop Chrome identity. Several services block the default "Electron/..." UA, so
// every service view presents itself as Chrome instead.
//
// The version is read from the engine we are actually running rather than hardcoded:
// a UA string that disagrees with the Chromium version reported by the User-Agent
// Client Hints API (navigator.userAgentData / Sec-CH-UA) is a bot signal, and it is
// what reCAPTCHA on the streaming sign-in pages trips over. UA and client hints must
// tell the same story — see the header rewrite and preload wired up in views.js.
const CHROME_MAJOR = process.versions.chrome.split('.')[0];

// Present the host OS honestly. On Windows the app really is Chromium-on-Windows, and — unlike
// Linux — Windows has Widevine L1, so a Windows identity is also what lets the DRM services
// offer their higher-quality tiers rather than the ~720p Linux ceiling. The UA string, the
// Sec-CH-UA-Platform header (views.js) and navigator.userAgentData (service-preload.js) all
// read from these, so the three never disagree about which platform this is.
const IS_WIN = process.platform === 'win32';
const UA_OS = IS_WIN ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64';
// Sec-CH-UA-Platform / navigator.userAgentData.platform.
const CH_PLATFORM = IS_WIN ? 'Windows' : 'Linux';
// High-entropy platformVersion. UA-CH reports Windows 10/11 as "15.0.0" (they share NT 10.0);
// Linux keeps a plausible kernel-ish value.
const CH_PLATFORM_VERSION = IS_WIN ? '15.0.0' : '6.1.0';
const CH_ARCH = 'x86';
const CH_BITNESS = '64';

// The UA string carries the *reduced* version — MAJOR.0.0.0 — because that is all Chrome itself
// has put there since UA reduction. The real build number only ever travels in the high-entropy
// hints below, and there Chrome sends the real one, so those read it from the engine.
const CHROME_UA =
  `Mozilla/5.0 (${UA_OS}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;

// What Sec-CH-UA-Full-Version and navigator.userAgentData's uaFullVersion report: the engine's
// own build, e.g. 142.0.7444.59. Real Chrome never says 142.0.0.0 there, so a hint that did
// would be a disguise announcing itself.
const CHROME_FULL_VERSION = process.versions.chrome;

// The brand list, worked out the way Chromium works it out.
//
// Every Chrome carries one deliberately nonsense "GREASE" brand (so sites cannot hard-code the
// list), and the nonsense is not random: its punctuation, its version and where it sits in the
// list are all derived from the major version. That makes it a fingerprint of its own — a list
// that is right for Chrome 117 ("Not;A=Brand" v8, first) sitting next to a Chrome 142 UA is a
// combination no real browser ever sent, and reCAPTCHA knows what each version sends. So this is
// a port of GetGreasedUserAgentBrandVersion and GenerateBrandVersionList from Chromium's
// components/embedder_support/user_agent_utils.cc, seeded with the major version as they are.
// Electron's own list omits "Google Chrome" altogether, which gives the game away on its own.
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];
// The six orders three brands can stand in, indexed by seed % 6. Each row says which slot the
// GREASE brand, Chromium and Google Chrome go into, in that order.
const BRAND_ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

// `full` picks the version shape: false for Sec-CH-UA / userAgentData.brands (major only), true
// for the full-version list. The GREASE entry has no build of its own, so Chromium pads it.
function chromeBrands(full) {
  const seed = Number(CHROME_MAJOR) || 0;
  const grease = {
    brand: `Not${GREASE_CHARS[seed % GREASE_CHARS.length]}A` +
      `${GREASE_CHARS[(seed + 1) % GREASE_CHARS.length]}Brand`,
    version: GREASE_VERSIONS[seed % GREASE_VERSIONS.length] + (full ? '.0.0.0' : ''),
  };
  const version = full ? CHROME_FULL_VERSION : String(CHROME_MAJOR);
  const order = BRAND_ORDERS[seed % BRAND_ORDERS.length];
  const list = new Array(3);
  list[order[0]] = grease;
  list[order[1]] = { brand: 'Chromium', version };
  list[order[2]] = { brand: 'Google Chrome', version };
  return list;
}

const BRANDS = chromeBrands(false);
const FULL_VERSION_BRANDS = chromeBrands(true);

// The same two lists, spelled the way the headers spell them.
const brandHeader = (list) => list.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
const CHROME_BRANDS = brandHeader(BRANDS);
const CHROME_FULL_VERSION_LIST = brandHeader(FULL_VERSION_BRANDS);

// Google refuses to accept a password when it decides sign-in is happening inside an
// embedded Chromium browser — "This browser or app may not be secure" — which is exactly
// what every service view is. The block is aimed at embedded Chromium specifically, so on
// Google's sign-in host alone we drop the Chrome disguise above and present Firefox, a
// browser Google's check waves through. Everywhere else stays Chrome, which the streaming
// sites' reCAPTCHA and DRM want. Firefox sends no Sec-CH-UA client hints and no
// navigator.userAgentData, so those are stripped alongside the UA swap (see views.js and
// service-preload.js); a Firefox UA carrying Chrome hints would be its own automation tell.
//
// The Firefox version is worked out from the date rather than written down. A pinned one only
// ever ages — every month the app would present a staler Firefox, and Google's sign-in trusts an
// unsupported browser less, which is the very check this disguise is for. Firefox ships on a
// four-week train (140 went out on 24 June 2025), so counting trains since then lands on the
// current release. Two trains are held back: the schedule drifts towards five-week gaps over a
// year, and naming a Firefox that has not shipped yet would be a worse tell than one a month old.
// Floored at 140, so a clock set in the past cannot produce something older than we started with.
const FIREFOX_BASE = { version: 140, released: Date.UTC(2025, 5, 24) };
const FIREFOX_TRAIN_MS = 28 * 24 * 60 * 60 * 1000;
const FIREFOX_MARGIN = 2;
const FIREFOX_VERSION = Math.max(
  FIREFOX_BASE.version,
  FIREFOX_BASE.version +
    Math.floor((Date.now() - FIREFOX_BASE.released) / FIREFOX_TRAIN_MS) -
    FIREFOX_MARGIN,
);
const FIREFOX_UA =
  `Mozilla/5.0 (${UA_OS}; rv:${FIREFOX_VERSION}.0) Gecko/20100101 Firefox/${FIREFOX_VERSION}.0`;

// Only the account/sign-in host wears the Firefox disguise, so it never touches playback.
const GOOGLE_AUTH_HOSTS = new Set(['accounts.google.com', 'accounts.youtube.com']);

function isGoogleAuthHost(hostname) {
  return GOOGLE_AUTH_HOSTS.has(hostname);
}

// A cheap pre-test for the check above, for callers on a hot path.
//
// views.js runs a header rewrite on *every* request every service view makes, in the main
// process — the same thread that draws the app. Parsing each of those URLs to ask a question
// that is almost always "no" is work the UI pays for; a substring scan answers it for a
// fraction of the cost, and only a hit is worth a real parse. Deliberately derived from the
// set above rather than restating the hosts, so the two cannot drift apart.
function mayBeGoogleAuthUrl(url) {
  for (const host of GOOGLE_AUTH_HOSTS) {
    if (url.includes(host)) return true;
  }
  return false;
}

// This engine claims it can decode Dolby audio (AC-3 / E-AC-3, the codecs behind "Dolby Digital"
// and "Atmos") on every platform: castLabs builds Chromium with the Dolby codecs switched on,
// which upstream keeps off for anything but cast devices. On Windows and macOS the claim is
// checked against the OS decoder before it is made. On Linux there is no such decoder and the
// check is skipped, so MediaSource.isTypeSupported and mediaCapabilities.decodingInfo answer yes
// to a codec the pipeline cannot start. A site that believes them — Apple TV picks its Atmos
// track on exactly that answer — gets "audio decoder initialization failed" and a player that
// never leaves the first frame. Real Chrome on Linux says no, so saying no here is not a lie but
// the correction of one; the sites then fall back to AAC as they do in Chrome.
const HIDE_DOLBY_AUDIO = process.platform === 'linux';

// Everything service-preload.js needs to patch the JS-visible identity, as a command-line
// argument for it to parse.
//
// It is handed over this way rather than imported because service views are sandboxed — worth
// keeping for sites we do not control — and a sandboxed preload cannot `require` a local module.
// The constants above stay the single source of truth for the UA string, the Sec-CH-* headers
// (views.js) and navigator.userAgentData alike, so the three cannot drift apart.
function identityArg() {
  return `--streamhub-identity=${JSON.stringify({
    chromeMajor: CHROME_MAJOR,
    // The brand lists themselves rather than the recipe for them, so the header (views.js) and
    // navigator.userAgentData cannot come out different.
    brands: BRANDS,
    fullVersionList: FULL_VERSION_BRANDS,
    uaFullVersion: CHROME_FULL_VERSION,
    firefoxUa: FIREFOX_UA,
    chPlatform: CH_PLATFORM,
    chPlatformVersion: CH_PLATFORM_VERSION,
    chArch: CH_ARCH,
    chBitness: CH_BITNESS,
    authHosts: Array.from(GOOGLE_AUTH_HOSTS),
    hideDolbyAudio: HIDE_DOLBY_AUDIO,
  })}`;
}

// What the Jellyfin preload needs to decide whether to bridge anything: the origin of the server
// the user actually configured.
//
// Handed over the same way as identityArg, and for the same reason — that view is sandboxed and
// cannot require a local module. The origin rather than the full URL because that is what the
// check is against: a server under a reverse-proxy path still serves its client from one origin,
// and a page that has wandered off it is no longer the server we agreed to trust.
function jellyfinArg(serverUrl) {
  let origin = '';
  try {
    origin = new URL(serverUrl).origin;
  } catch {
    origin = '';
  }
  return `--streamhub-jellyfin=${JSON.stringify({ origin })}`;
}

module.exports = {
  DEFAULT_SERVICES,
  needsSetup,
  needsWidevine,
  normalizeServerUrl,
  identityArg,
  jellyfinArg,
  CHROME_UA,
  CHROME_MAJOR,
  CHROME_BRANDS,
  CHROME_FULL_VERSION_LIST,
  CHROME_FULL_VERSION,
  FIREFOX_UA,
  CH_PLATFORM,
  CH_PLATFORM_VERSION,
  CH_ARCH,
  CH_BITNESS,
  isGoogleAuthHost,
  mayBeGoogleAuthUrl,
};
