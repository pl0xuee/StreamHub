const path = require('path');
const {
  BrowserWindow,
  Menu,
  WebContentsView,
  clipboard,
  session,
  shell,
  webFrameMain,
} = require('electron');
const {
  CHROME_UA,
  CHROME_BRANDS,
  CHROME_FULL_VERSION_LIST,
  CHROME_FULL_VERSION,
  FIREFOX_UA,
  CH_PLATFORM,
  isGoogleAuthHost,
  mayBeGoogleAuthUrl,
  identityArg,
  jellyfinArg,
  needsSetup,
} = require('./services');
const { adblocker } = require('./adblock');
const { t, offlineStrings } = require('./i18n');
const { isYouTubeHost, isTwitchHost, isCrunchyrollHost, isRumbleHost } = require('./enhance');
const { controllerJs: youtubeControllerJs } = require('./enhance-youtube');
const { controllerJs: twitchControllerJs } = require('./enhance-twitch');
const { controllerJs: crunchyrollControllerJs } = require('./enhance-crunchyroll');
const { controllerJs: rumbleControllerJs } = require('./enhance-rumble');

// Rewrite the Sec-CH-* client-hint headers so the wire matches the Chrome UA the view
// presents. Only headers Chromium already decided to send are overwritten — adding ones
// it withheld (it omits them on insecure origins) would itself be an oddity. The JS-side
// half of this lives in service-preload.js.
function alignClientHints(ses) {
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders;

    // On Google's sign-in host we masquerade as Firefox (see services.js): send the Firefox
    // UA and drop every Sec-CH-UA* client hint, since Firefox emits none. The JS-visible half
    // of this identity (navigator.userAgent / userAgentData) is handled in service-preload.js.
    //
    // This callback is the main process's share of *every* request every service view makes —
    // thousands of them on a page like YouTube — and it runs on the thread that also draws the
    // app, so a URL parse per request is jank the user pays for. mayBeGoogleAuthUrl answers the
    // common "no" with a substring scan; only a hit is worth constructing a URL for.
    if (mayBeGoogleAuthUrl(details.url)) {
      let host = '';
      try {
        host = new URL(details.url).hostname;
      } catch {
        // Non-URL request target (unusual); fall through to the Chrome path.
      }
      if (isGoogleAuthHost(host)) {
        for (const name of Object.keys(headers)) {
          const lower = name.toLowerCase();
          if (lower === 'user-agent') headers[name] = FIREFOX_UA;
          else if (lower.startsWith('sec-ch-ua')) delete headers[name];
        }
        callback({ requestHeaders: headers });
        return;
      }
    }

    for (const name of Object.keys(headers)) {
      switch (name.toLowerCase()) {
        // The session's UA (ses.setUserAgent in ensureView) does not reach every webContents on
        // it: a popup a service opens is a new webContents that starts out with Electron's own
        // "… streamhub/x Electron/y" string, and sent it right next to the Sec-CH-UA below
        // claiming Google Chrome — the very contradiction this function exists to remove. The
        // wire is put right here for every request; the JS-visible half is the app-wide
        // userAgentFallback main.js sets (see guardPopup).
        case 'user-agent':
          headers[name] = CHROME_UA;
          break;
        case 'sec-ch-ua':
          headers[name] = CHROME_BRANDS;
          break;
        case 'sec-ch-ua-full-version-list':
          headers[name] = CHROME_FULL_VERSION_LIST;
          break;
        case 'sec-ch-ua-full-version':
          headers[name] = `"${CHROME_FULL_VERSION}"`;
          break;
        case 'sec-ch-ua-platform':
          headers[name] = `"${CH_PLATFORM}"`;
          break;
        case 'sec-ch-ua-mobile':
          headers[name] = '?0';
          break;
        default:
          break;
      }
    }
    callback({ requestHeaders: headers });
  });
}

// Schemes a service view is allowed to navigate to. Anything else (custom app-bridge
// schemes like sslocal:, intent:, tiktok:, … that ad/analytics SDKs on these sites poke
// at) is dropped: Chromium treats an unknown scheme as an *external protocol* and hands
// it to the OS handler, which on KDE opens a "Could not read file" KIO dialog per event.
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'about:', 'blob:', 'data:']);

function isNavigable(url) {
  try {
    return ALLOWED_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

// The narrower test for anything handed to the desktop: only an ordinary web address ever goes to
// the user's browser. isNavigable also lets about:, blob: and data: through, which are fine inside
// a view and meaningless — or worse — outside it.
function isWebUrl(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

// Sign-in pages, by the names and paths they are conventionally given: accounts.google.com,
// login.microsoftonline.com, appleid.apple.com, Facebook's /dialog/oauth and their kind. A popup
// to one of these is a sign-in flow talking back to its opener, and has to stay a child window
// however it was opened.
const SIGN_IN_HOST = /^(accounts?|login|auth|signin|sso|id|idp|oauth|appleid)\./i;
const SIGN_IN_PATH = /\/(o?auth2?|authorize|sign-?in|log-?in|sso)(\/|$)|\/ap\/signin|\/dialog\/oauth/i;

function isSignInUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return isGoogleAuthHost(u.hostname) || SIGN_IN_HOST.test(u.hostname) || SIGN_IN_PATH.test(u.pathname);
}

// Whether a window a page asked for belongs in the user's own browser rather than in the app.
//
// A popup that a sign-in flow opens with window.open(url, name, 'width=…') arrives as a
// 'new-window' with features, and has to be a real child window: it talks back to its opener, and
// that is how "Sign in with Google" finishes. An ordinary target=_blank link — a YouTube
// description, a Twitch panel, a site's Help or Terms page — arrives as a tab with no features,
// and opening that as a bare StreamHub window gave it no address bar, no back button and no way to
// tell which site was asking for what, all while carrying the service's cookies. Those go to the
// browser instead. A tab that turns out to be a sign-in page stays in the app, since some sign-in
// flows open theirs without features too.
//
// "No features" means none that shape a window. noopener and noreferrer only cut the new page off
// from this one — window.open(url, '_blank', 'noopener,noreferrer') is how sites open an outside
// link on purpose, and a page that cannot reach its opener is no sign-in flow — so they do not
// count. And a Shift+click arrives as a 'new-window' with no features at all: an ordinary link the
// user wants elsewhere, the same as the tab case. Anything else (a width, 'popup', …) is a window
// the page means to talk to, and stays a child window.
const DETACH_ONLY_FEATURES = new Set(['noopener', 'noreferrer']);

function opensOutside({ url, disposition, features }) {
  if (disposition !== 'foreground-tab' && disposition !== 'background-tab' && disposition !== 'new-window') {
    return false;
  }
  const shaping = String(features || '')
    .split(/[\s,]+/)
    .map((token) => token.split('=')[0].trim().toLowerCase())
    .filter((name) => name && !DETACH_ONLY_FEATURES.has(name));
  if (shaping.length) return false;
  if (!isWebUrl(url)) return false;
  return !isSignInUrl(url);
}

// A click or a keypress in a webContents, remembered so that a window.open can be checked against
// it (see allowOpen). Electron's window-open handler sits in front of Chromium's popup blocker —
// whatever the handler allows is opened, gesture or not — so without this any page, or any ad
// iframe inside one, could open the user's browser in a loop, or cover the app in signed-in child
// windows, without anyone touching anything.
const GESTURE_EVENTS = new Set(['mouseDown', 'mouseUp', 'keyDown', 'rawKeyDown', 'gestureTap']);

function trackGestures(wc) {
  wc.__lastGestureAt = 0;
  wc.on('input-event', (_e, input) => {
    if (input && GESTURE_EVENTS.has(input.type)) wc.__lastGestureAt = Date.now();
  });
}

// How long a gesture licenses a window.open — Chromium's own transient user activation lasts
// this long, so a sign-in button that awaits a fetch before it opens its popup still works.
const GESTURE_WINDOW_MS = 5000;

// Whether a window.open from `wc` may go ahead, and if so, spend the gesture that allowed it: one
// click opens at most one window, in the app or outside it, exactly as Chromium's blocker would
// have it. The right-click menu's "Open link in browser" does not come through here — the click on
// the menu is its own gesture.
function allowOpen(wc) {
  if (!wc || Date.now() - (wc.__lastGestureAt || 0) >= GESTURE_WINDOW_MS) return false;
  wc.__lastGestureAt = 0;
  return true;
}

// The window options for a popup a service (or one of its popups) is allowed to open. One place,
// so a popup three deep is the same browser as the view it started from: the service's session,
// the identity preload — in its iframes too — so navigator.userAgentData says Google Chrome, as
// its headers do, and the Dolby correction holds; no menu bar; and parented to the app's window
// rather than to the popup that asked, since a child closes with its parent and a flow that hands
// over to a second popup often closes the first.
function popupWindowOptions(partition, parent, zoom) {
  return {
    autoHideMenuBar: true,
    parent,
    webPreferences: {
      partition,
      preload: path.join(__dirname, 'service-preload.js'),
      nodeIntegrationInSubFrames: true,
      additionalArguments: [identityArg(), scrollbarArg()],
      contextIsolation: true,
      nodeIntegration: false,
      zoomFactor: zoom,
    },
  };
}

// A right-click menu for a service view or one of its popups.
//
// Electron shows nothing on a right-click unless the app does, so without this a sign-in field
// could not be pasted into from a password manager by mouse, a video title could not be copied,
// and a link could not be copied or taken to the browser — only the keyboard shortcuts worked. A
// site that draws its own menu (YouTube's player, say) cancels the event in the page, and then
// this never fires, which is the right way round. Shift+F10 and the menu key arrive here too.
//
// Everything acts on the contents that was clicked, never on whatever happens to have focus.
function attachContextMenu(wc, fallbackWindow) {
  wc.on('context-menu', (_e, params) => {
    const items = [];
    const separate = () => {
      if (items.length && items[items.length - 1].type !== 'separator') {
        items.push({ type: 'separator' });
      }
    };
    const flags = params.editFlags || {};

    // Spelling first, where the eye already is. Only when the spellchecker is actually on — a
    // misspelled word it was not asked to look for has no suggestions worth offering.
    if (params.misspelledWord && wc.session.isSpellCheckerEnabled()) {
      const suggestions = (params.dictionarySuggestions || []).slice(0, 5);
      for (const word of suggestions) {
        items.push({ label: word, click: () => wc.replaceMisspelling(word) });
      }
      if (!suggestions.length) items.push({ label: t('No suggestions'), enabled: false });
      items.push({
        label: t('Add to dictionary'),
        click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      });
      separate();
    }

    if (params.linkURL && isWebUrl(params.linkURL)) {
      items.push({
        label: t('Open link in browser'),
        click: () => shell.openExternal(params.linkURL).catch(() => {}),
      });
      items.push({ label: t('Copy link address'), click: () => clipboard.writeText(params.linkURL) });
      separate();
    }

    if (params.mediaType === 'image' && params.hasImageContents) {
      items.push({ label: t('Copy image'), click: () => wc.copyImageAt(params.x, params.y) });
      separate();
    }

    if (params.isEditable) {
      items.push(
        { label: t('Cut'), enabled: Boolean(flags.canCut), click: () => wc.cut() },
        { label: t('Copy'), enabled: Boolean(flags.canCopy), click: () => wc.copy() },
        { label: t('Paste'), enabled: Boolean(flags.canPaste), click: () => wc.paste() },
        { type: 'separator' },
        { label: t('Select all'), enabled: Boolean(flags.canSelectAll), click: () => wc.selectAll() },
      );
    } else if (params.selectionText && flags.canCopy) {
      items.push({ label: t('Copy'), click: () => wc.copy() });
    }

    while (items.length && items[items.length - 1].type === 'separator') items.pop();
    if (!items.length) return; // nothing to offer: no empty menu
    // A popup is a window of its own; a service view lives in the app's window, which
    // fromWebContents does not count as a BrowserWindow, hence the fallback.
    const win = BrowserWindow.fromWebContents(wc) || fallbackWindow;
    if (!win || win.isDestroyed()) return;
    Menu.buildFromTemplate(items).popup({ window: win });
  });
}

// JS injected to play, pause or toggle the currently visible <video>: a function, called with true
// to play, false to pause, null to toggle. The system media controls send all three, and "play" must
// never pause a video that is already playing.
const PLAYPAUSE_JS = `((want) => {
  const vids = Array.from(document.querySelectorAll('video'));
  const v = vids.find(x => x.readyState > 2) || vids[0];
  if (!v) return 'no-video';
  const play = want === null ? v.paused : want;
  if (play && v.paused) { const r = v.play(); if (r && r.catch) r.catch(() => {}); }
  else if (!play && !v.paused) v.pause();
  return play ? 'playing' : 'paused';
})`;

// JS injected to seek the currently visible <video> by a relative number of seconds.
const SEEK_JS = `((delta) => {
  const vids = Array.from(document.querySelectorAll('video'));
  const v = vids.find(x => x.readyState > 2) || vids[0];
  if (!v) return false;
  v.currentTime = Math.max(0, v.currentTime + (Number(delta) || 0));
  return true;
})`;

// JS injected to pause every playing <video>/<audio> on a page — run on the service being
// switched away from so it doesn't keep playing in the background. Each element we stop is
// marked, so RESUME_JS can later restart exactly those and leave alone anything the user
// had already paused. Returns true if it actually paused something.
//
// A video the site itself put into picture-in-picture is deliberately left running: it is
// floating on the user's desktop, in plain sight, which is the point of having put it there.
const PAUSE_ALL_JS = `(() => {
  let paused = false;
  for (const m of document.querySelectorAll('video, audio')) {
    if (m.paused || m.ended || m === document.pictureInPictureElement) continue;
    m.pause();
    m.__streamhubAutoPaused = true;
    paused = true;
  }
  return paused;
})()`;

// The same pause, without the mark — for media that started in a view the user had already left
// (see enforcePaused). Marking it would have RESUME_JS start a background trailer the user never
// played as soon as they came back. A film paused on the way out keeps the mark it got then, so
// one that quietly restarted itself and was silenced again here still resumes on return.
const ENFORCE_PAUSE_JS = `(() => {
  for (const m of document.querySelectorAll('video, audio')) {
    if (m.paused || m.ended || m === document.pictureInPictureElement) continue;
    m.pause();
  }
})()`;

// Ask a page that is still showing something fullscreen to stop. Run on a pane the app took out of
// fullscreen itself (see dropFullscreen): otherwise the page still believes it is fullscreen, and
// shows its own "exit fullscreen" controls when the user comes back to it.
const EXIT_FULLSCREEN_JS = `(() => {
  if (!document.fullscreenElement) return;
  const r = document.exitFullscreen();
  if (r && r.catch) r.catch(() => {});
})()`;

// Permissions no streaming site has a reason to be granted. Electron grants every request a
// session has no handler for, without asking anyone — so without this, any site, or any frame it
// embeds, could switch on the camera and microphone, read the clipboard, track location, or hand a
// URL to the desktop's external-protocol handler. The last one also covers what the navigation
// guard below cannot see: a server redirect to a custom scheme, and links inside popup windows.
//
// A denylist rather than an allowlist on purpose: what playback and sign-in need — mediaKeySystem
// for Widevine, fullscreen, pointer and keyboard lock in a fullscreen player, storage access for
// embedded sign-in — is whatever the sites ask for next, and an allowlist would break the first
// service that asks for something new. Names as Electron spells them (Session in electron.d.ts).
const DENIED_PERMISSIONS = new Set([
  'media',
  'display-capture',
  'geolocation',
  'notifications',
  'openExternal',
  'midi',
  'midiSysex',
  'hid',
  'serial',
  'usb',
  'idle-detection',
  'clipboard-read',
  'deprecated-sync-clipboard-read',
  'window-management',
  'fileSystem',
]);

// Two renderer crashes in one view closer together than this, and the second is not reloaded on its
// own — see the render-process-gone handler in ensureView.
const CRASH_REPEAT_MS = 60 * 1000;

// A popup window a service opened — a sign-in flow, usually. It shares the service's session, so the
// permission policy above already covers it; this adds the navigation rules a view gets in
// ensureView, and hands its own popups the same treatment, however deep the chain goes.
// `partition` and `zoom` are the opening view's, carried down the chain so every popup in it is
// built the same way (see popupWindowOptions).
function guardPopup(win, partition, zoom) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  // A popup is a webContents of its own, and takes neither the session's UA nor one set on it
  // here: setUserAgent only reaches navigations the main process starts (loadURL), and every
  // document a popup ever shows arrives by the page's own navigation. Its wire UA is put right by
  // alignClientHints; its navigator.userAgent is the app-wide userAgentFallback (main.js).
  trackGestures(wc);
  wc.on('will-frame-navigate', (details) => {
    if (!isNavigable(details.url)) details.preventDefault();
  });
  // Ordinary links out of a popup go to the browser too, for the same reasons as from a view (see
  // opensOutside). A sign-in popup that opens another keeps it a child window, built exactly as
  // the first one was.
  wc.setWindowOpenHandler((details) => {
    if (!isNavigable(details.url)) return { action: 'deny' };
    if (!allowOpen(wc)) return { action: 'deny' };
    if (opensOutside(details)) {
      shell.openExternal(details.url).catch(() => {});
      return { action: 'deny' };
    }
    const parent = (win.getParentWindow && win.getParentWindow()) || win;
    return { action: 'allow', overrideBrowserWindowOptions: popupWindowOptions(partition, parent, zoom) };
  });
  wc.on('did-create-window', (child) => guardPopup(child, partition, zoom));
  attachContextMenu(wc, win);
}

// Install the permission policy on a service session, once.
function restrictPermissions(ses) {
  if (ses.__streamhubPermissions) return;
  ses.__streamhubPermissions = true;
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(!DENIED_PERMISSIONS.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) => !DENIED_PERMISSIONS.has(permission));
}

// JS injected when returning to a service we auto-paused: restart just the elements
// PAUSE_ALL_JS stopped, so a background trailer we never played doesn't spring to life.
const RESUME_JS = `(() => {
  for (const m of document.querySelectorAll('video, audio')) {
    if (!m.__streamhubAutoPaused) continue;
    m.__streamhubAutoPaused = false;
    const r = m.play();
    if (r && r.catch) r.catch(() => {});
  }
})()`;

// The isolated world the enhancement controllers run in (see applyEnhancements). Any number that
// nothing else claims: 0 is the page's own world and 999 is Electron's, where the preloads run.
// The ad blocker's scriptlets go into the page's world, so they do not collide either. Each id is
// one persistent world per document, which is what lets a re-run find the controller it left.
const ENHANCE_WORLD_ID = 1001;

// A thin dark gutter between grid panes, so tiled services read as separate rather than
// bleeding into one another. The window's background colour shows through it.
const GRID_GAP = 6;

// The attribute the scroll listener stamps on whatever is scrolling. A page can see it, as it
// can see the style rules; the name is plain so that it says nothing about which app put it there.
// SCROLLBAR_JS spells it out rather than interpolating it, so build/check-shell.js can still
// parse that script as written; keep the two the same.
const SCROLLING_ATTR = 'data-sb-awake';

// The sites draw Chromium's default scrollbar: a wide pale stripe (arrows and all) down the edge
// of every pane, and the one piece of furniture in the window that never matched the app. This is
// the chrome's own treatment from styles.css — same neutral grey, same 6px, and asleep until used: the
// thumb is transparent at rest, wakes while its element is actually scrolling or under the
// pointer, and goes back to nothing a moment later, so a pane at rest is all picture.
//
// It goes in as a script rather than insertCSS for two reasons. insertCSS only ever reaches the
// top frame, and the scrollbars that stood out worst live in iframes — chat panels and the like —
// which kept the stock ~15px stripe. And "asleep until used" needs a scroll listener to stamp the
// scrolling element; CSS alone cannot know motion. The rules go in through CSSOM insertRule, which
// a site's style-src CSP cannot veto the way it can a <style> body.
//
// Still cosmetic and nothing else: no layout a site depends on changes (the gutter width is the
// one visible metric, and it only shrinks), and it stays out of the enhancement controller because
// it applies to every service rather than to one site's structure. These sites are all dark-
// themed, which is what a pale grey on transparent is picked against.
// Everything is !important because this is a blanket, not a suggestion: sites theme their own
// scrollbars with element-attached rules (body::-webkit-scrollbar and stronger) that would
// otherwise outrank these universal selectors, and the whole point is that every pane agrees.
const SCROLLBAR_RULES = [
  // The standard scrollbar-color property, when a site sets it, switches Chromium to its stock
  // scrollbar rendering and every ::-webkit-scrollbar rule below is ignored — YouTube sets it on
  // html, which is how the default bar survived the first pass at this. Forcing it back to auto
  // re-engages the custom styling. scrollbar-width is deliberately left alone: `none` is how
  // sites hide carousel scrollbars entirely, and those should stay hidden.
  '* { scrollbar-color: auto !important; }',
  '::-webkit-scrollbar { width: 6px !important; height: 6px !important; }',
  '::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent !important; }',
  '::-webkit-scrollbar-button { display: none !important; }',
  `::-webkit-scrollbar-thumb {
    background: transparent !important;
    border: 1px solid transparent !important;
    background-clip: padding-box !important;
    border-radius: 4px !important;
  }`,
  `[${SCROLLING_ATTR}]::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.18) !important;
    background-clip: padding-box !important;
  }`,
  `::-webkit-scrollbar-thumb:hover {
    background: rgba(255, 255, 255, 0.3) !important;
    background-clip: padding-box !important;
  }`,
  `::-webkit-scrollbar-thumb:active {
    background: rgba(255, 255, 255, 0.4) !important;
    background-clip: padding-box !important;
  }`,
];

// The script form, for the two views whose preload is not service-preload.js: our own setup page,
// and the Jellyfin page, whose preload is the native-player bridge (see ensureView). Every other
// service view does this from inside its preload instead — in the isolated world, which shares
// the page's DOM but none of its globals — because anything this leaves in the page's own world
// is readable by every script on it. That is how window.__streamhubScrollbars once sat in every
// frame of every service for any reCAPTCHA or anti-adblock script to find. Here, on pages that are
// ours or the user's own server's, the in-page flag is what makes a repeat injection harmless.
const SCROLLBAR_JS = `(() => {
  if (window.__streamhubScrollbars) return;
  const root = document.head || document.documentElement;
  if (!root) return;
  window.__streamhubScrollbars = true;
  const style = document.createElement('style');
  root.appendChild(style);
  for (const rule of ${JSON.stringify(SCROLLBAR_RULES)}) {
    try { style.sheet.insertRule(rule, style.sheet.cssRules.length); } catch (e) {}
  }
  // Stamp whatever is scrolling; lift the stamp a beat after the motion stops. Scroll events
  // don't bubble but do capture, so one listener covers every scroller the page ever makes. An
  // attribute rather than a class, so a framework rewriting className can't knock it off.
  const stamps = new WeakMap();
  addEventListener('scroll', (e) => {
    const el = e.target === document ? document.documentElement : e.target;
    if (!el || el.nodeType !== 1) return;
    // Only stamp an element that is not already stamped. Writing the attribute again on every
    // scroll event invalidates that element's style each time — on a page that scrolls for a
    // living (an infinite feed) that is a style recalc per frame, bought for nothing, since the
    // attribute already says what it is about to say. The timer is still restarted every event:
    // that is what keeps the thumb awake while the motion continues.
    if (!el.hasAttribute('data-sb-awake')) {
      el.setAttribute('data-sb-awake', '');
    }
    clearTimeout(stamps.get(el));
    stamps.set(el, setTimeout(() => el.removeAttribute('data-sb-awake'), 1000));
  }, { capture: true, passive: true });
})()`;

// The same rules, handed to service-preload.js — which cannot require this file (see the note at
// the top of it) — the way the identity is. Whitespace is folded so each rule is one line on the
// renderer's command line.
function scrollbarArg() {
  return `--streamhub-scrollbars=${JSON.stringify({
    attr: SCROLLING_ATTR,
    rules: SCROLLBAR_RULES.map((rule) => rule.replace(/\s+/g, ' ')),
  })}`;
}

// How many service views are kept alive while off screen.
//
// A hidden view is a whole Chromium renderer holding a whole streaming site: hundreds of
// megabytes, its own timers, its own service workers. They are kept deliberately — switching back
// to a service you were just on should be instant, and always has been — but they were kept
// *forever*, so an evening spent looking around a dozen services left a dozen of them resident and
// the machine noticeably slower than it started. That is the "it gets slow after a while" this
// bounds.
//
// So the recently-used ones stay and the rest are released, which is what every browser does with
// background tabs. Four is chosen to cover how these are actually used — people cycle between two
// or three services, not ten — and nothing on screen or still playing is ever counted here, so a
// full grid plus a stream running in the background costs nothing against it. A released view
// simply loads again next time it is chosen, exactly as it did the first time.
const MAX_IDLE_VIEWS = 4;

// The shortest gap between two attempts to put one background view's media back to sleep.
const ENFORCE_PAUSE_INTERVAL_MS = 1000;

// How the panes are arranged. 'auto' packs them into a square-ish block; 'rows' stacks them all
// vertically (two panes become one above the other, which suits two 16:9 videos far better than
// two half-width columns); 'columns' lays them all out side by side.
const GRID_LAYOUTS = ['auto', 'rows', 'columns'];

// Split `total` pixels into n integer spans separated by `gap`. The last span absorbs the
// rounding remainder, so the panes always meet the far edge exactly rather than leaving a
// stray pixel of background showing.
function splitSpans(total, n, gap) {
  const avail = Math.max(0, total - gap * (n - 1));
  const base = Math.floor(avail / n);
  const spans = [];
  for (let i = 0; i < n; i += 1) spans.push(i === n - 1 ? avail - base * (n - 1) : base);
  return spans;
}

// Lay n panes out along one axis: stacked top-to-bottom ('rows') or left-to-right ('columns').
function stripRects(n, x, y, w, h, gap, vertical) {
  const spans = splitSpans(vertical ? h : w, n, gap);
  const rects = [];
  let offset = 0;
  for (const span of spans) {
    rects.push(
      vertical
        ? { x, y: y + offset, width: w, height: span }
        : { x: x + offset, y, width: span, height: h },
    );
    offset += span + gap;
  }
  return rects;
}

// Rectangles for tiling n views (1–4) inside the area (x, y, w, h), left-to-right, top-to-
// bottom. Under 'auto': two columns once there is more than one pane, and three panes put the
// odd one across the full bottom row rather than leaving a hole. Integer pixels, since
// setBounds wants them.
function gridRects(n, x, y, w, h, gap, layout = 'auto') {
  if (n === 1) return [{ x, y, width: w, height: h }];
  if (layout === 'rows') return stripRects(n, x, y, w, h, gap, true);
  if (layout === 'columns') return stripRects(n, x, y, w, h, gap, false);
  const leftW = Math.floor((w - gap) / 2);
  const rightW = w - gap - leftW; // absorbs the rounding remainder, so the panes meet exactly
  const topH = Math.floor((h - gap) / 2);
  const botH = h - gap - topH;
  const x2 = x + leftW + gap;
  const y2 = y + topH + gap;
  switch (n) {
    case 2:
      return [
        { x, y, width: leftW, height: h },
        { x: x2, y, width: rightW, height: h },
      ];
    case 3:
      return [
        { x, y, width: leftW, height: topH },
        { x: x2, y, width: rightW, height: topH },
        { x, y: y2, width: w, height: botH },
      ];
    default: // 4 (callers cap the grid at four)
      return [
        { x, y, width: leftW, height: topH },
        { x: x2, y, width: rightW, height: topH },
        { x, y: y2, width: leftW, height: botH },
        { x: x2, y: y2, width: rightW, height: botH },
      ];
  }
}

/**
 * Owns one WebContentsView per *pane* and manages which one(s) are attached/visible in the
 * window. The app-chrome view (sidebar) sits underneath and is always visible on the left; the
 * visible service view(s) cover the area to its right — one filling it in single mode, or up to
 * four tiled in a grid. `active` is the primary pane that single-target controls (media keys,
 * back/reload) act on.
 *
 * A pane is not the same thing as a service: the grid may tile one service more than once (two
 * Twitch streams, say), and each such tile needs its own WebContentsView browsing independently.
 * So `views` is keyed by *view key* — the service id for the single-mode view, or a pane id for
 * an extra grid tile — while the session partition is still derived from the service id alone.
 * Every pane of a service therefore shares one cookie jar, and so one login.
 */
class ViewManager {
  constructor(baseWindow, sidebarWidth) {
    this.win = baseWindow;
    this.sidebarWidth = sidebarWidth;
    this.views = new Map(); // viewKey -> WebContentsView
    this.active = null; // primary pane, for single-target controls (media keys, back)
    // The pane last clicked or typed into, which Reload and Back act on. In single mode that is
    // just the active view; in a grid `active` is always the first pane, so without this Back
    // pressed while browsing pane 3 took pane 1 back. Media keys stay on `active`. See controlView.
    this.controlTarget = null;
    this.visible = new Set(); // every view currently shown — one in single mode, up to four in a grid
    this.grid = []; // ordered views when tiling more than one; empty in single mode
    this.gridLayout = 'auto'; // how those panes are arranged — see GRID_LAYOUTS
    this.fullscreenView = null; // the pane a site took HTML-fullscreen, so it alone covers the window
    this.autoPaused = new Set(); // views we paused on switch-away, to resume on return
    this.videoFullscreen = false;
    // Whether the window was already fullscreen — F11, or the compositor's key — when a site took
    // fullscreen. Leaving the site's fullscreen then leaves the window where the user put it.
    this.windowWasFullscreen = false;
    this.bounds = { width: 0, height: 0 };
    this.playing = new Set(); // views with media playing, for the screen-sleep inhibitor
    this.playerCounts = new Map(); // view -> how many of its media players are playing
    this.enhance = {}; // per-site cosmetic tweaks, from the user's settings (see enhance.js)
    this.onPlaybackChange = () => {}; // set by main.js
    this.glass = true; // service views run the full window width, with the chrome floating over them
    // Whether the Jellyfin view is built with the native-player bridge. Read when a view is
    // constructed (see ensureView), so main.js rebuilds those views when the setting changes.
    this.mpvPlayback = false;
    // main.js owns the view stack: it re-raises the chrome after we raise a service view, and hides
    // it entirely while a site is in fullscreen. ViewManager does not know what the chrome is, only
    // that something has to be told.
    this.onStackChange = () => {};
    this.onFullscreenChange = () => {};
    this.onCommandPalette = () => {}; // Ctrl+K pressed inside a service view; main.js opens ours
    this.onVisibleChange = () => {}; // the set of views on screen changed; main.js places mpv
    this.onIcons = () => {}; // a service's page listed its icons; main.js keeps its logo
    // A view's document went away — a new page committed in its main frame, or its renderer died.
    // main.js stops mpv when that view is the Jellyfin page a film belongs to: the page that comes
    // back starts knowing nothing of it, and would leave it playing with no owner and no stop
    // reported to the server. In-page (history API) navigations do not count — the document stays.
    this.onDocumentGone = () => {};
    // A hidden view main.js still needs, whatever the trim below thinks of it: the Jellyfin page
    // behind a paused mpv film, which is what that film reports its progress through.
    this.keepAlive = () => false;
    // How many *hidden* service views may stay resident. See trimIdleViews.
    this.maxIdleViews = MAX_IDLE_VIEWS;
    // A monotonic stamp per view, bumped whenever it is on screen, so the trim above can tell
    // "the one I was just on" from "the one I opened an hour ago". A counter rather than a clock
    // because it only ever has to sort.
    this.shownTick = 0;
    // When each view was last told to put its media back to sleep, and any such request still
    // waiting out the gap between two of them. See enforcePaused.
    this.lastEnforced = new WeakMap();
    this.enforceTimers = new WeakMap();
    // How much every page is zoomed so the app comes out the size the monitor wants — set by
    // main.js from display-scale.js. Chromium keeps zoom per origin, so it is applied to a view as
    // it is made and again on every navigation, or a site that moves between hosts (YouTube to its
    // sign-in page and back) would come back at 1x.
    this.zoom = 1;
  }

  // Zoom every live view, now and for every page they navigate to from here on.
  setZoom(zoom) {
    const next = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    this.zoom = next;
    for (const view of this.views.values()) this.applyZoom(view);
  }

  applyZoom(view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (Math.abs(wc.getZoomFactor() - this.zoom) > 0.001) wc.setZoomFactor(this.zoom);
  }

  // Inject the enhancement controller into a view, if the page it is on has one. Re-running the
  // controller is how it is reconfigured, so this is safe to call on every document load and on
  // every settings change alike — see enhance-youtube.js, enhance-twitch.js, enhance-crunchyroll.js
  // and enhance-rumble.js.
  applyEnhancements(view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    let host = '';
    try {
      host = new URL(wc.getURL()).hostname;
    } catch {
      return; // about:blank and the like, before the first real navigation
    }
    let source = null;
    if (isYouTubeHost(host)) source = youtubeControllerJs(this.enhance);
    else if (isTwitchHost(host)) source = twitchControllerJs(this.enhance);
    else if (isCrunchyrollHost(host)) source = crunchyrollControllerJs(this.enhance);
    else if (isRumbleHost(host)) source = rumbleControllerJs(this.enhance);
    if (!source) return; // every other service is loaded exactly as the site serves it
    // In a world of our own rather than the page's. The page shares the DOM with it — every
    // element, class and DOM event the controllers work with — but not the JavaScript globals, so
    // the site (or an ad or anti-adblock script it runs) can neither see window.__streamhubEnhance
    // to fingerprint the app by, nor replace it to make the user's settings stop applying, nor
    // patch the setInterval or MutationObserver the controllers call. See ENHANCE_WORLD_ID.
    wc.executeJavaScriptInIsolatedWorld(ENHANCE_WORLD_ID, [{ code: source }]).catch(() => {});
  }

  // The user changed the enhancement settings. The controller applies and unapplies them in
  // place, so nothing is reloaded — ticking a box mid-video is not a reason to interrupt it.
  setEnhance(settings) {
    this.enhance = settings || {};
    for (const view of this.views.values()) this.applyEnhancements(view);
  }

  // Track which views are playing and tell main.js when that set becomes empty or non-empty,
  // so it can hold or release the display-sleep inhibitor.
  //
  // Counted per player, not per view. Chromium reports each media element starting and stopping
  // on its own, so a view is playing while any of its players is. A yes/no per view took the whole
  // view out of the set the moment *one* player stopped — hovering a channel preview in Twitch's
  // sidebar was enough to release the inhibitor under a live stream, and let the screen blank.
  // `change` is +1 for a player starting, -1 for one stopping, and null for "none of them are
  // playing any more" — the view going away, or its page being replaced.
  onMediaChange(view, change) {
    const before = this.playing.size > 0;
    const count =
      change === null ? 0 : Math.max(0, (this.playerCounts.get(view) || 0) + change);
    if (count > 0) {
      this.playerCounts.set(view, count);
      this.playing.add(view);
    } else {
      this.playerCounts.delete(view);
      this.playing.delete(view);
    }
    const after = this.playing.size > 0;
    if (before !== after) this.onPlaybackChange(after);
  }

  // The "@default" suffix is a leftover from a removed multi-profile feature. It is
  // kept because it names the on-disk partition holding every service's cookies:
  // renaming it would hand each site an empty cookie jar, logging the user out and
  // making them re-verify this machine as a new device.
  key(serviceId) {
    return `${serviceId}@default`;
  }

  // `viewKey` names the pane: the plain service id for the single-mode view, or a pane id for an
  // extra grid tile of the same service. The partition below is keyed off service.id regardless,
  // so extra panes open already signed in and share the one login.
  ensureView(service, viewKey = service.id) {
    const existing = this.views.get(viewKey);
    if (existing) return existing;

    // A self-hosted service with no address yet gets a view built around our own setup page
    // rather than a site: a different preload, since that page needs a bridge to save what the
    // user types and a streaming site must never have one. Which preload a view carries is
    // fixed when it is made, so main.js rebuilds these views once an address is saved rather
    // than navigating them — see applyServerUrl there.
    const setup = needsSetup(service);
    // A self-hosted service that already has an address is the Jellyfin view proper, and it is
    // the one remote page in the app given a bridge — so that jellyfin-web can hand playback to
    // mpv instead of decoding in Chromium. See jellyfin-preload.js for why that exception is
    // safe here and nowhere else.
    //
    // Like the setup page, this is decided once when the view is made: a preload cannot be
    // swapped on a live view, so turning the setting off rebuilds the view rather than
    // reconfiguring it.
    const nativePlayer = !setup && Boolean(service.selfHosted && service.url) && this.mpvPlayback;
    const partition = `persist:${this.key(service.id)}`;
    // Set the spoofed UA at the session level so sub-resource requests match too.
    const ses = session.fromPartition(partition);
    ses.setUserAgent(CHROME_UA);
    alignClientHints(ses);
    restrictPermissions(ses);
    // Every service has its own session, so the ad blocker has to be attached to each one.
    // This is a no-op while blocking is off for this service; turning it on later reaches
    // back through the sessions registered here.
    adblocker.register(ses, service.id);

    const view = new WebContentsView({
      webPreferences: {
        partition,
        contextIsolation: true,
        nodeIntegration: false,
        // The only preload on a service view: it makes navigator.userAgentData match
        // CHROME_UA (see service-preload.js). It bridges nothing to the page, so these
        // untrusted remote sites stay isolated; they are still driven from the main
        // process via executeJavaScript. The setup page, which is ours, gets the one
        // preload here that does expose something (see setup-preload.js).
        preload: path.join(
          __dirname,
          // eslint-disable-next-line no-nested-ternary
          setup ? 'setup-preload.js' : nativePlayer ? 'jellyfin-preload.js' : 'service-preload.js',
        ),
        // A preload runs in the top frame only, unless this is on — and the identity it patches
        // is read just as much from iframes: reCAPTCHA's checkbox, Google's one-tap, Crunchyroll's
        // player. Without it those frames saw Electron's own brands under a Chrome header, and the
        // Dolby correction never reached the one player it was written for. Despite the name it
        // gives the frames no Node — the views stay sandboxed — only the preload. Service preload
        // only: the setup and Jellyfin preloads bridge things to their page, and an iframe in it
        // has no business getting that bridge as well.
        nodeIntegrationInSubFrames: !setup && !nativePlayer,
        // The scrollbar styling rides in on the service preload (see SCROLLBAR_JS for why); the
        // other two preloads do not read it, and their pages get the script form instead.
        additionalArguments: nativePlayer
          ? [identityArg(), jellyfinArg(service.url)]
          : [identityArg(), scrollbarArg()],
        zoomFactor: this.zoom,
      },
    });

    const wc = view.webContents;
    // Per view as well as per session: a webContents does not reliably take the session's UA, and
    // a popup's never does (see guardPopup).
    wc.setUserAgent(CHROME_UA);
    trackGestures(wc);
    // The pane in use, for Reload and Back (see controlTarget).
    wc.on('focus', () => {
      this.controlTarget = view;
    });
    // Zoom is per origin in Chromium, so a page that arrives at a new host arrives at 1x unless
    // it is told again. Every navigation, and the first load with it.
    wc.on('did-navigate', (_e, url) => {
      this.onDocumentGone(view);
      this.applyZoom(view);
      // A new document has none of the old one's players. Their counts go with it, in case one
      // was torn down without a "stopped" to say so — a count left behind would hold the screen
      // awake under a page with nothing playing.
      this.onMediaChange(view, null);
      // Where the service actually lives: wherever its address first landed, redirects and all —
      // Max's old play.max.com address landed on hbomax.com. That, and not a sign-in page visited later, is the
      // site whose icon the sidebar may show for it (see icons.js).
      // Web addresses only: the offline page (below) is a file, and is no service's home.
      if (!view.__homeUrl && /^https?:/.test(url)) view.__homeUrl = url;
    });

    // A site that does not load would otherwise leave the view blank white, with nothing to say
    // why. Show our own page instead, which goes back to the address once the connection returns.
    // ERR_ABORTED (-3) is not a failure: it is a navigation replaced by another, or one we stopped.
    wc.on('did-fail-load', (_e, errorCode, _desc, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || view.__setupPage || wc.isDestroyed()) return;
      if (!/^https?:/.test(validatedURL || '')) return;
      // Remembered so a reload from the offline page retries the site (see reloadView), not the
      // offline page itself.
      view.__failedUrl = validatedURL;
      wc.loadFile(path.join(__dirname, 'ui', 'offline.html'), {
        query: {
          name: service.name,
          color: service.color || '#5aa9c9',
          url: validatedURL,
          language: offlineStrings(),
        },
      });
    });

    // The Jellyfin shell runs inside the page, and a page throws where the main process cannot
    // see it — a shell that breaks jellyfin-web's bootstrap looks exactly like a server that is
    // slow to load. Behind an environment variable so it costs nothing normally:
    //   STREAMHUB_DEBUG_JELLYFIN=1 npm start
    if (nativePlayer && process.env.STREAMHUB_DEBUG_JELLYFIN) {
      // Electron changed this event's shape mid-life: older builds pass positional arguments,
      // newer ones a single event object. Read whichever arrived.
      wc.on('console-message', (...args) => {
        const first = args[0];
        const structured = first && typeof first === 'object' && 'message' in first;
        const level = structured ? first.level : args[1];
        const message = structured ? first.message : args[2];
        // eslint-disable-next-line no-console
        console.log(`[jellyfin page:${level}]`, message);
      });
      // What size the page actually finished loading at — the number jellyfin-web will have
      // measured and laid itself out from.
      wc.on('did-finish-load', () => {
        // eslint-disable-next-line no-console
        console.log(`[jellyfin view] finished load at ${JSON.stringify(view.getBounds())}`);
        wc.executeJavaScript('({w: innerWidth, h: innerHeight})')
          .then((size) => {
            // eslint-disable-next-line no-console
            console.log(`[jellyfin view] page innerWidth=${size.w} innerHeight=${size.h}`);
          })
          .catch(() => {});
      });
      wc.on('preload-error', (_e, preloadPath, error) => {
        // eslint-disable-next-line no-console
        console.error('[jellyfin preload failed]', preloadPath, error && error.message);
      });
    }

    // Let genuine popups open as real child windows so window.opener/postMessage-based
    // sign-in ("Sign in with Google/Apple", etc.) works — loading them in-place would
    // sever the opener and break the flow. The child carries the same session partition
    // and Chrome identity (UA + client hints via the shared session, userAgentData via
    // the preload), so the popup looks like the same browser. Non-web schemes are denied.
    //
    // Ordinary target=_blank links are the exception: they go to the user's browser (see
    // opensOutside). The child is parented to the app's window, so it closes with it rather than
    // being left behind as a stray window still signed in to the service.
    //
    // Only on the back of a click or a keypress in this view, and one window per gesture: see
    // allowOpen, and the popup blocker this handler otherwise bypasses.
    wc.setWindowOpenHandler((details) => {
      const { url } = details;
      if (!isNavigable(url)) return { action: 'deny' };
      if (!allowOpen(wc)) return { action: 'deny' };
      if (opensOutside(details)) {
        shell.openExternal(url).catch(() => {});
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: popupWindowOptions(partition, this.win, this.zoom),
      };
    });

    attachContextMenu(wc, this.win);

    // The popup gets the same rules as the view that opened it. Its own window.open and its own
    // navigations are otherwise unguarded — a sign-in popup that opens another, or follows a link
    // to a custom scheme, would reach the OS handler the view itself is kept away from.
    wc.on('did-create-window', (child) => guardPopup(child, partition, this.zoom));

    // Drop navigations to non-web schemes, in any frame, before Chromium can punt them
    // to the OS external-protocol handler. See ALLOWED_PROTOCOLS above.
    wc.on('will-frame-navigate', (details) => {
      if (!isNavigable(details.url)) details.preventDefault();
    });

    // A renderer that crashed (out of memory, a GPU process taking it down, a CDM fault, or a fault
    // in one of the page's own workers) leaves a blank pane with no hint of why, and Chromium never
    // sends the "paused" for media it was playing — so the display-sleep inhibitor would stay held
    // under a dead page. Forget its players, then:
    //   * the first crash in a while is reloaded straight away — a one-off fault should cost the
    //     user a second, not a click;
    //   * a crash soon after that one is not reloaded again (a page that crashes on load would
    //     spin a process up for ever), but it is not left blank either: the pane shows a page
    //     saying what happened, with a Reload button that goes back to where it was.
    // Each crash is written to the crash log by crashlog.js; nothing here needs to.
    //
    // 'killed' is handled like any other crash. On desktop Linux a renderer that died of SIGKILL is
    // reported as 'killed', not 'oom' — and SIGKILL is what the kernel's OOM killer sends, and
    // earlyoom and systemd-oomd after it, so that is the usual way a memory-heavy streaming page
    // dies here. A view we tear down ourselves cannot come back through this: the timer below
    // checks it is still the view filed under its key, and a destroyed one is not.
    let crashedAt = 0;
    wc.on('render-process-gone', (_e, details) => {
      this.onMediaChange(view, null);
      if (!details || details.reason === 'clean-exit') return;
      this.onDocumentGone(view);
      const now = Date.now();
      const again = now - crashedAt < CRASH_REPEAT_MS;
      crashedAt = now;
      // Where it was: the page's own address, or failing that the service's — a crash during the
      // very first load has no committed address of its own yet.
      let lastUrl = '';
      try {
        lastUrl = wc.getURL();
      } catch {
        lastUrl = '';
      }
      if (!/^https?:/.test(lastUrl)) lastUrl = view.__failedUrl || view.__homeUrl || service.url || '';
      setTimeout(() => {
        if (wc.isDestroyed() || this.views.get(view.__viewKey) !== view) return;
        if (!again || view.__setupPage || !/^https?:/.test(lastUrl)) {
          this.reloadView(view);
          return;
        }
        view.__failedUrl = lastUrl;
        wc.loadFile(path.join(__dirname, 'ui', 'offline.html'), {
          query: {
            name: service.name,
            color: service.color || '#5aa9c9',
            url: lastUrl,
            reason: 'crashed',
            language: offlineStrings(),
          },
        });
      }, 1000);
    });

    // A keystroke inside a service view never reaches our own renderer — the page has it. Ctrl+K is
    // the one chord we take back, because the whole point of a quick switch is that it works from
    // wherever you are, and by then the sidebar is usually resting off the edge.
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.control || input.alt || input.meta || input.shift) {
        return;
      }
      if ((input.key || '').toLowerCase() !== 'k') return;
      event.preventDefault();
      this.onCommandPalette();
    });

    // When a site enters/exits HTML5 fullscreen, let the service view own the whole
    // window (hiding the sidebar) and put the OS window into fullscreen too.
    wc.on('enter-html-full-screen', () => this.setVideoFullscreen(true, view));
    wc.on('leave-html-full-screen', () => this.setVideoFullscreen(false, view));

    // Blocked requests only identify the webContents that made them, so tie this one to its
    // service to be able to count them per service. The id is kept on the view as well, because
    // tearing the view down has to undo this binding and by then the contents may be gone.
    adblocker.bindWebContents(wc.id, service.id);
    view.__wcId = wc.id;

    // Chromium tells us when media actually starts and stops, which is what the screen-sleep
    // inhibitor keys off — far better than polling the page for a playing <video>. Note both
    // fire for muted/looping decorative video too; the inhibitor treats any playback as
    // reason enough to keep the display on, which is the safe way round.
    wc.on('media-started-playing', () => {
      this.onMediaChange(view, 1);
      // Only a view that is not on screen gets put back to sleep. A visible pane is meant to
      // play — that includes every pane of a grid, not just the primary one.
      if (!this.visible.has(view)) this.enforcePaused(view);
    });
    wc.on('media-paused', () => this.onMediaChange(view, -1));

    // The site names its icons, and one of them is the logo the sidebar shows for it (icons.js).
    // Chromium's own list is the desktop favicons only, which are mostly 16px; the page's <link>s
    // also carry the large touch icons, so those are read out of it too. Our own setup page has
    // nothing to say here.
    wc.on('page-favicon-updated', (_e, favicons) => {
      if (view.__setupPage) return;
      const pageUrl = wc.getURL();
      // Read lazily: main.js only asks once the service has no logo yet, so a page load of a
      // service whose logo is already known costs nothing here.
      const readUrls = () =>
        wc
          .executeJavaScript(
            'Array.from(document.querySelectorAll(\'link[rel*="icon" i]\'), (l) => l.href)' +
              '.slice(0, 12)',
          )
          .catch(() => [])
          .then((links) => {
            // A navigation while that ran would pair these icons with the wrong page; none, then.
            if (wc.isDestroyed() || wc.getURL() !== pageUrl) return [];
            return [...(Array.isArray(links) ? links : []), ...(favicons || [])];
          });
      this.onIcons(view.__serviceId, wc.session, pageUrl, view.__homeUrl, readUrls);
    });

    // Per document load, since the injected controller lives in the page and goes with it. It
    // survives the site's own in-page navigations, which is what YouTube does between videos. The
    // scrollbar styling rides along for the same reason — a new document draws its own — and goes
    // into every frame already present, not just the top one.
    //
    // Only for the setup and Jellyfin views: a service view's own preload draws them, in every
    // frame, without leaving anything in the page's world (see SCROLLBAR_JS).
    const scriptedScrollbars = setup || nativePlayer;
    wc.on('dom-ready', () => {
      if (scriptedScrollbars) {
        for (const frame of wc.mainFrame.framesInSubtree) {
          frame.executeJavaScript(SCROLLBAR_JS).catch(() => {});
        }
      }
      this.applyEnhancements(view);
    });

    // Chat panels and their kind are iframes that arrive after dom-ready and navigate on their
    // own, each new document drawing the stock scrollbar again. Every finished frame load gets the
    // treatment; the in-page flag makes the overlap with dom-ready harmless.
    if (scriptedScrollbars) {
      wc.on('did-frame-finish-load', (event, isMainFrame, frameProcessId, frameRoutingId) => {
        const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
        if (frame) frame.executeJavaScript(SCROLLBAR_JS).catch(() => {});
      });
    }

    view.setVisible(false);
    this.win.contentView.addChildView(view);
    // Give it the right size *before* it starts loading. A WebContentsView is born 0x0, and a
    // client that measures the window as it boots — jellyfin-web lays its whole grid out from
    // one reading and does not re-measure until something resizes it — will otherwise lay itself
    // out for the wrong width and stay that way. Sizing after the load has begun is a race
    // against the page's own startup; this is not.
    this.sizeView(view);
    this.loadService(view, service);

    // Remember what this view is, so the service-wide operations below (destroy on removal,
    // sign-out, reload-on-adblock-change) can find every pane belonging to one service.
    view.__serviceId = service.id;
    view.__viewKey = viewKey;
    // Whether this view is showing our own "where is your server?" page rather than a site. It
    // holds what the user is part-way through typing and there is no address to reload it from, so
    // it is never one of the views released to keep the resident set down. See trimIdleViews.
    view.__setupPage = setup;
    // Newest by construction: a view that has only just been made has not had a chance to be shown
    // yet, and must not read as the stalest thing in the app.
    this.shownTick += 1;
    view.__lastShown = this.shownTick;
    this.views.set(viewKey, view);
    return view;
  }

  // Point a view at its service: the site itself, or — for a self-hosted service with nowhere to
  // point yet — the built-in setup page that asks where the server is. That page is handed the
  // service's identity so it can name it, wear its colour, and save the address back onto the
  // right entry; `prev` is the address it was on before, if it is being changed rather than set.
  loadService(view, service) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (!needsSetup(service)) {
      wc.loadURL(service.url);
      return;
    }
    wc.loadFile(path.join(__dirname, 'ui', 'setup.html'), {
      query: {
        service: service.id,
        name: service.name,
        color: service.color || '#5aa9c9',
        prev: service.lastUrl || '',
      },
    });
  }

  // Every live view of one service — normally just the single-mode view, but more when the grid
  // is tiling that service several times.
  viewsForService(serviceId) {
    return Array.from(this.views.values()).filter((v) => v.__serviceId === serviceId);
  }

  // Make exactly `views` visible, with `primary` as the active pane. Anything currently shown
  // that is not in the new set is paused and hidden; anything entering is shown, brought to the
  // top of the stack, and resumed if it was one we auto-paused earlier. This is the single point
  // both single-view (one view) and grid (up to four) go through, so the two can never disagree
  // about what is on screen.
  setVisibleSet(views, primary) {
    const next = new Set(views);
    for (const v of this.visible) {
      if (!next.has(v)) {
        this.pauseView(v); // stop it playing in the background
        v.setVisible(false);
      }
    }
    for (const v of views) {
      v.setVisible(true);
      // Re-adding an existing child view moves it to the top of the stacking order, above the
      // sidebar chrome; grid panes do not overlap, so their order among themselves is moot.
      this.win.contentView.addChildView(v);
      // Freshest by definition: it is on screen. This is what keeps the trim below from ever
      // releasing something the user is looking at, or was looking at a moment ago.
      this.shownTick += 1;
      v.__lastShown = this.shownTick;
      if (this.autoPaused.has(v)) {
        this.autoPaused.delete(v);
        this.resumeView(v);
      }
    }
    this.visible = next;
    if (this.controlTarget && !next.has(this.controlTarget)) this.controlTarget = null;
    // An extra pane's view exists only to fill a grid tile, so once it is off screen — the tile
    // was closed, or the grid was left entirely — nothing can ever bring it back, and it would
    // otherwise sit there invisibly holding a stream open. Free it. A service's single-mode view
    // is deliberately kept when hidden: switching back to it should stay instant, as it always has.
    for (const v of this.views.values()) {
      if (v.__viewKey !== v.__serviceId && !next.has(v)) this.destroyByKey(v.__viewKey);
    }
    this.grid = views.length > 1 ? views.slice() : [];
    this.active = primary || views[0] || null;
    // …and, with the new arrangement settled, let go of the views nobody has been back to in a long
    // while. After `active` and `grid` rather than before, so a release can never be reasoning about
    // a set that is one line away from changing. See MAX_IDLE_VIEWS.
    this.trimIdleViews();
    // Leaving grid mode drops any lingering per-pane fullscreen so the single view lays out normally.
    if (this.videoFullscreen && !next.has(this.fullscreenView)) this.dropFullscreen();
    this.layout(this.bounds.width, this.bounds.height);
    // Raising a service view put it above the chrome; put the chrome back on top.
    this.onStackChange();
    this.onVisibleChange();
  }

  show(service) {
    const view = this.ensureView(service);
    this.setVisibleSet([view], view);
    // Size it now. Bounds come only from layout(), and layout() skips any view that was not yet
    // the active one when it last ran — so the first view shown after startup would otherwise
    // keep whatever bounds it was born with until something else happened to trigger a layout.
    // In practice that meant "until the sidebar was hidden for the first time", which is a long
    // time to show a page at the wrong size, and worst for a client like jellyfin-web that
    // measures the window once as it boots and lays itself out from that.
    this.relayout();
    return view;
  }

  // Tile up to four panes at once, each `{ paneId, service }`. The same service may appear in
  // more than one pane; each gets its own view (and so browses independently) while sharing the
  // service's session. All panes stay live (and, by design, audible); the primary pane — the
  // first — is what single-target controls act on.
  showGrid(panes) {
    // A pane id doubles as its view key. main.js gives a service's first pane the bare service
    // id, so that tile reuses the single-mode view (and the page already loaded in it); extra
    // tiles carry a suffixed id and so get views of their own.
    const views = panes.slice(0, 4).map((p) => this.ensureView(p.service, p.paneId));
    this.setVisibleSet(views, views[0]);
    this.relayout(); // see show(): a newly tiled pane has no bounds until a layout runs
  }

  // Re-apply the last known window size. Harmless before the first real layout, since layout()
  // ignores an empty size.
  relayout() {
    this.layout(this.bounds.width, this.bounds.height);
  }

  // The rectangle a single full-area view occupies, applied to one view. Used for a view that is
  // not on screen yet and so has no place in the tiling, purely so it loads at the size it will
  // be shown at. Grid tiling still comes from layout().
  sizeView(view) {
    const { width, height } = this.bounds;
    if (!width || !height) return;
    const x = this.glass ? 0 : this.sidebarWidth;
    view.setBounds({ x, y: 0, width: Math.max(0, width - x), height });
  }

  layout(width, height) {
    this.bounds = { width, height };
    if (!width || !height) return;
    // A site in HTML fullscreen owns the whole window, sidebar included — even mid-grid, where
    // its pane covers the others (which keep playing underneath).
    if (this.videoFullscreen && this.fullscreenView) {
      this.fullscreenView.setBounds({ x: 0, y: 0, width, height });
      return;
    }
    // With glass on, the picture runs the full width of the window and the chrome floats over its
    // left edge. Docked, it starts where the sidebar ends, as it always did.
    const x = this.glass ? 0 : this.sidebarWidth;
    const areaW = Math.max(0, width - x);
    const views = this.grid.length ? this.grid : this.active ? [this.active] : [];
    if (!views.length) return;
    const rects = gridRects(views.length, x, 0, areaW, height, GRID_GAP, this.gridLayout);
    views.forEach((v, i) => v.setBounds(rects[i]));
    if (process.env.STREAMHUB_DEBUG_JELLYFIN) {
      // eslint-disable-next-line no-console
      console.log(
        `[layout] window=${width}x${height} glass=${this.glass} x=${x} ` +
          `panes=${views.length} rects=${JSON.stringify(rects)}`,
      );
    }
  }

  // Re-tile the existing panes in a different arrangement. Nothing is reloaded — only the bounds
  // change — so switching layout mid-stream does not interrupt playback.
  setGridLayout(layout) {
    this.gridLayout = GRID_LAYOUTS.includes(layout) ? layout : 'auto';
    this.layout(this.bounds.width, this.bounds.height);
  }

  // Release the least-recently-shown idle views, so a long session does not end with every
  // service ever opened still resident. See MAX_IDLE_VIEWS for why this exists at all.
  //
  // Three kinds of view are never counted, let alone released:
  //   * anything on screen — that is the whole point of it being on screen;
  //   * anything still playing, which is how a stream left running in a background pane, or a
  //     video the site put into picture-in-picture, survives;
  //   * a self-hosted service sitting on its setup page, which has state the user is typing into
  //     and no address to reload from.
  trimIdleViews() {
    const idle = [];
    for (const view of this.views.values()) {
      if (this.visible.has(view)) continue;
      if (this.playing.has(view)) continue;
      if (view.__setupPage) continue;
      if (this.keepAlive(view)) continue;
      idle.push(view);
    }
    if (idle.length <= this.maxIdleViews) return;
    // Least worth keeping first. Two keys, in this order:
    //
    //   * whether we paused a video on it on the way out. That marks the one thing a release
    //     actually costs the user — a film left half-watched comes back at the site's front door
    //     instead of where it was — so those are given up last, after every view that was only
    //     ever browsed;
    //   * how long ago it was last on screen, which is the ordinary recency question.
    const cost = (v) => (this.autoPaused.has(v) ? 1 : 0);
    idle.sort((a, b) => cost(a) - cost(b) || (a.__lastShown || 0) - (b.__lastShown || 0));
    for (const view of idle.slice(0, idle.length - this.maxIdleViews)) {
      this.destroyByKey(view.__viewKey);
    }
  }

  // Leaving grid mode: make the pane the user was actually on *be* the service's single-mode view.
  //
  // Panes and single-mode views are keyed differently — a service's first pane borrows the bare
  // service id, extra ones get a suffix — and collapsing the grid asks for the bare key. So a grid
  // whose surviving primary is an extra pane (close the first of two Twitch tiles and leave grid
  // mode) would build a *second*, blank view for that service and throw away the tile that was
  // playing, which is precisely what closing a sibling pane is documented never to do. Re-keying
  // is what makes the page travel out of the grid with its tile.
  adoptAsPrimary(viewKey) {
    const view = this.views.get(viewKey);
    if (!view) return null;
    const serviceId = view.__serviceId;
    if (viewKey === serviceId) return view; // already the single-mode view
    const incumbent = this.views.get(serviceId);
    // An older single-mode view of the same service is the one being replaced: the user has been
    // watching this tile, not that one.
    if (incumbent && incumbent !== view) this.destroyByKey(serviceId);
    this.views.delete(viewKey);
    view.__viewKey = serviceId;
    this.views.set(serviceId, view);
    return view;
  }

  // Tear down every view of a service when it is removed from the list — it may hold several
  // grid panes, not just one. The persistent partition (its cookies/login) stays on disk, so
  // re-adding the service later recreates the view already signed in.
  destroyView(serviceId) {
    for (const view of this.viewsForService(serviceId)) this.destroyByKey(view.__viewKey);
  }

  // Tear down one pane's view.
  destroyByKey(key) {
    const view = this.views.get(key);
    if (!view) return;
    if (this.active === view) this.active = null;
    if (this.controlTarget === view) this.controlTarget = null;
    if (this.fullscreenView === view) this.dropFullscreen();
    this.visible.delete(view);
    this.grid = this.grid.filter((v) => v !== view);
    this.autoPaused.delete(view);
    // A deferred "go back to sleep" has nothing left to speak to.
    const enforcing = this.enforceTimers.get(view);
    if (enforcing) {
      clearTimeout(enforcing);
      this.enforceTimers.delete(view);
    }
    // A destroyed view cannot report that it stopped playing, so drop it from the playing
    // set by hand or the display-sleep inhibitor would be held forever.
    this.onMediaChange(view, null);
    // Unbind whatever the state of the contents: the id is what the blocker filed this view under,
    // and skipping it for a webContents that has already gone leaves that entry in the owners map
    // for the life of the process. Read the id first, since it cannot be read afterwards.
    const wc = view.webContents;
    const wcId = wc && !wc.isDestroyed() ? wc.id : view.__wcId;
    if (wcId !== undefined) adblocker.unbindWebContents(wcId);
    this.win.contentView.removeChildView(view);
    if (wc && !wc.isDestroyed()) wc.close();
    this.views.delete(key);
  }

  // Sign out of a service: wipe its cookies, storage and cache, then reload it so the site
  // comes back logged out. The partition itself stays (it is what makes the service's data
  // separate); only its contents go.
  async clearServiceData(service) {
    const ses = session.fromPartition(`persist:${this.key(service.id)}`);
    await ses.clearStorageData(); // cookies, localStorage, IndexedDB, service workers…
    await ses.clearCache();
    // Every pane of this service shared the cookie jar we just wiped, so every one of them has
    // to go back to the front door — leaving a sibling pane on a signed-in page would be showing
    // a session that no longer exists.
    for (const view of this.viewsForService(service.id)) this.loadService(view, service);
  }

  // Take a site out of fullscreen without it asking: the pane that held it has gone off screen or
  // been destroyed. The window has to be told as well as the flag cleared. Leaving grid mode while
  // a pane was fullscreen used to clear the flag alone, which left the OS window in fullscreen with
  // the chrome hidden until the now-hidden page happened to leave fullscreen on its own.
  dropFullscreen() {
    if (!this.videoFullscreen && !this.fullscreenView) return;
    const view = this.fullscreenView;
    this.videoFullscreen = false;
    this.fullscreenView = null;
    this.onFullscreenChange(false);
    // The page is told too, or it goes on believing it is fullscreen. Harmless on a view that is
    // being destroyed: its contents simply never run it.
    const wc = view && view.webContents;
    if (wc && !wc.isDestroyed()) this.eachFrame(wc, EXIT_FULLSCREEN_JS).catch(() => {});
    if (
      !this.windowWasFullscreen &&
      this.win.setFullScreen &&
      !this.win.isDestroyed() &&
      this.win.isFullScreen()
    ) {
      this.win.setFullScreen(false);
    }
    this.windowWasFullscreen = false;
  }

  setVideoFullscreen(on, view) {
    // Ignore a stale "leave": one from a pane that is not the one currently filling the screen —
    // in a grid, several panes can fire these, and only the one that took over should end it —
    // and one that arrives when nothing is fullscreen at all, which must not drag the window out
    // of a fullscreen the user chose with F11.
    if (!on && (!this.fullscreenView || (view && view !== this.fullscreenView))) return;
    // Remembered on the way in, before this changes it — and only then, so a second "enter" while
    // already fullscreen does not overwrite what the window was doing before the first.
    if (on && !this.videoFullscreen) {
      this.windowWasFullscreen = Boolean(this.win.isFullScreen && this.win.isFullScreen());
    }
    this.videoFullscreen = on;
    // Which pane before telling anyone: main.js reads it to decide whether mpv, in another pane,
    // has just been covered.
    this.fullscreenView = on ? view || this.active : null;
    this.onFullscreenChange(on);
    // Bring the fullscreen pane to the top so it covers its grid neighbours while it owns the window.
    if (on && this.fullscreenView) this.win.contentView.addChildView(this.fullscreenView);
    // Out of fullscreen only if the site is what put the window there.
    if (this.win.setFullScreen && (on || !this.windowWasFullscreen)) this.win.setFullScreen(on);
    if (!on) this.windowWasFullscreen = false;
    this.layout(this.bounds.width, this.bounds.height);
    if (!on) this.onStackChange();
  }

  getActiveWebContents() {
    return this.active ? this.active.webContents : null;
  }

  // Run a snippet in every frame of a view, not just the top one: several services play
  // inside a cross-origin <iframe>, and webContents.executeJavaScript only ever reaches the
  // main frame. Resolves to one result per frame; a frame that has gone away yields
  // undefined rather than rejecting the batch.
  eachFrame(wc, code) {
    if (!wc || wc.isDestroyed()) return Promise.resolve([]);
    let frames;
    try {
      frames = wc.mainFrame.framesInSubtree; // includes the main frame itself
    } catch {
      return Promise.resolve([]);
    }
    return Promise.all(frames.map((f) => f.executeJavaScript(code).catch(() => undefined)));
  }

  pauseView(view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    this.eachFrame(wc, PAUSE_ALL_JS)
      .then((results) => {
        if (!results.some(Boolean)) return; // nothing was playing; nothing to restore
        // Injection is async, so the user can be back on this service (in single view or as any
        // pane of a grid) by the time it lands. Undo it rather than leaving a visible video paused.
        if (this.visible.has(view)) this.resumeView(view);
        else this.autoPaused.add(view);
      })
      .catch(() => {});
  }

  resumeView(view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    this.eachFrame(wc, RESUME_JS).catch(() => {});
  }

  // A service we left can start playing without us: an autoplaying trailer on its home
  // page, or a player that quietly resumes itself after our pause. Chromium tells us the
  // moment any media starts, so put a background view straight back to sleep. It is not
  // recorded as auto-paused — we never chose to play it, so there is nothing to resume.
  enforcePaused(view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    // Rate-limited to once a second per view, because each round of this injects into every frame
    // of the page and some sites answer a pause by starting again a moment later — an argument with
    // one background page could otherwise spend the main process's time in a loop nobody asked for.
    //
    // Deferred rather than dropped, though. Dropping would let a second video that started just
    // after the first was silenced go on playing unheard-of in a hidden view, because nothing would
    // ever come back for it. So a request that arrives too soon is held until the gap has passed
    // and runs once then, however many arrived in the meantime.
    if (this.enforceTimers.has(view)) return; // one is already on its way
    const wait = Math.max(
      0,
      ENFORCE_PAUSE_INTERVAL_MS - (Date.now() - (this.lastEnforced.get(view) || 0)),
    );
    if (!wait) {
      this.runEnforcePaused(view);
      return;
    }
    this.enforceTimers.set(
      view,
      setTimeout(() => {
        this.enforceTimers.delete(view);
        this.runEnforcePaused(view);
      }, wait),
    );
  }

  runEnforcePaused(view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    // It may have come back on screen while this was waiting, in which case it is meant to play.
    if (this.visible.has(view)) return;
    this.lastEnforced.set(view, Date.now());
    this.eachFrame(wc, ENFORCE_PAUSE_JS).catch(() => {});
  }

  // Run a media control against the first frame in the active view that actually holds a <video>,
  // so iframe players (such as Crunchyroll's cross-origin player) respond to media keys and MPRIS
  // the same way top-frame players do, without toggling a second video in another frame.
  async runOnFirstVideoFrame(wc, buildCall, handled) {
    if (!wc || wc.isDestroyed()) return;
    let frames;
    try {
      frames = wc.mainFrame.framesInSubtree;
    } catch {
      return;
    }
    const code = buildCall();
    for (const frame of frames) {
      if (!frame || frame.detached) continue;
      const res = await frame.executeJavaScript(code).catch(() => undefined);
      if (handled(res)) return;
    }
  }

  // `want`: true plays, false pauses, anything else toggles.
  playPause(want = null) {
    const wc = this.getActiveWebContents();
    const arg = want === true || want === false ? String(want) : 'null';
    this.runOnFirstVideoFrame(
      wc,
      () => `${PLAYPAUSE_JS}(${arg})`,
      (res) => res === 'playing' || res === 'paused',
    ).catch(() => {});
  }

  seek(seconds) {
    const wc = this.getActiveWebContents();
    const delta = Number(seconds) || 0;
    this.runOnFirstVideoFrame(
      wc,
      () => `${SEEK_JS}(${delta})`,
      (res) => res === true,
    ).catch(() => {});
  }

  // Which service and pane a webContents belongs to, for the crash log (crashlog.js). Anything
  // else (a sign-in popup, DevTools) is named by its kind.
  describe(wc) {
    for (const view of this.views.values()) {
      if (view.webContents === wc) return { service: view.__serviceId, pane: view.__viewKey };
    }
    return wc && wc.getType ? wc.getType() : null;
  }

  // Reload a view — or, if it is standing on the offline page, go back to the address that failed:
  // reloading that page would only show it again.
  reloadView(view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (view.__failedUrl && wc.getURL().startsWith('file:')) wc.loadURL(view.__failedUrl);
    else wc.reload();
  }

  // The pane Reload and Back are for: the one last clicked or typed into, while it is still on
  // screen, or else the active one.
  controlView() {
    const target = this.controlTarget;
    return target && this.visible.has(target) ? target : this.active;
  }

  reloadActive() {
    this.reloadView(this.controlView());
  }

  // Reload a service's live views — used when its ad-blocking setting changes, which applies to
  // the whole session and so to every pane showing it.
  reloadService(service) {
    for (const view of this.viewsForService(service.id)) this.reloadView(view);
  }

  // Reload every live service. Toggling the ad blocker only changes how *new* requests are
  // handled, so already-rendered pages have to be re-fetched for it to take effect either
  // way. Views are created lazily, so this only touches services actually visited.
  reloadAll() {
    for (const view of this.views.values()) {
      // The setup page makes no requests the blocker could touch, and reloading it throws away
      // whatever address is half-typed into it.
      if (view.__setupPage) continue;
      // Nor the page under a film mpv is playing. Reloading it pulls jellyfin-web out from under
      // its own player: the film plays on with no page to report its progress or to stop it from,
      // and the Jellyfin page blocks no ads worth a reload for. See keepAlive in main.js.
      if (this.keepAlive(view)) continue;
      this.reloadView(view);
    }
  }

  goBack() {
    const view = this.controlView();
    const wc = view ? view.webContents : null;
    if (!wc || wc.isDestroyed()) return;
    if (wc.navigationHistory && wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    } else if (wc.canGoBack && wc.canGoBack()) {
      wc.goBack();
    }
  }
}

module.exports = { ViewManager, GRID_LAYOUTS };
