// i18n helper for offline.html (safe fallback to English key)
let _i18nDict = {};
function _t(key, vars = {}) {
  let text = _i18nDict[key] || key;
  for (const [k, v] of Object.entries(vars)) text = text.split(`{${k}}`).join(String(v));
  return text;
}
function _applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = _t(key);
  });
}
function _renderOfflineCopy() {
  _applyI18n();
  if (crashed) {
    document.getElementById('title').textContent = _t('{name} stopped working', { name: serviceName });
    document.getElementById('lede').textContent = _t('The page crashed twice in a row, so it was not reloaded again on its own. Reload to go back to where you were.');
    document.getElementById('retry').textContent = _t('Reload');
  } else if (navigator.onLine) {
    document.getElementById('title').textContent = _t("Can't reach {name} right now", { name: serviceName });
    document.getElementById('lede').textContent = _t('The site did not answer. It may be down for a moment, or the address may have changed.');
  } else {
    document.getElementById('title').textContent = _t("You're offline");
    document.getElementById('lede').textContent = _t("{name} will load as soon as you're connected again.", { name: serviceName });
    document.getElementById('retry').textContent = _t('Try again');
  }
}

// The page a service view shows when its site did not load — offline, or the server not
// answering. views.js loads it with the service's name and colour and the address that was being
// loaded; "Try again", or the connection coming back, goes straight back to that address — and
// when the connection was never the problem, it goes back on its own every so often to look.

const params = new URLSearchParams(location.search);
const serviceName = params.get('name') || 'This service';
const serviceColor = params.get('color') || '';
const rawUrl = params.get('url') || '';

// Only ever back to a web address: this page must not become a way to open anything else.
let target = '';
try {
  const u = new URL(rawUrl);
  if (u.protocol === 'https:' || u.protocol === 'http:') target = u.href;
} catch {
  target = '';
}

const iconEl = document.getElementById('icon');
iconEl.textContent = serviceName.replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase() || '?';
if (serviceColor) iconEl.style.background = serviceColor;
document.getElementById('mark-name').textContent = serviceName;

// The same page stands in for a page whose renderer crashed twice in a row (views.js,
// render-process-gone): there it is not the connection that failed, so it says so, and it waits for
// the user rather than trying again by itself — going back on its own is what crashed it the
// second time.
const crashed = params.get('reason') === 'crashed';

// Offline is by far the common case, and it gets the calm wording. Online but still not loaded
// means the site or server itself did not answer — a Jellyfin server that is switched off, say.
if (crashed) {
  document.getElementById('title').textContent = _t('{name} stopped working', { name: serviceName });
  document.getElementById('lede').textContent =
    _t('The page crashed twice in a row, so it was not reloaded again on its own. Reload to go back to where you were.');
  document.getElementById('retry').textContent = _t('Reload');
} else if (navigator.onLine) {
  document.getElementById('title').textContent = _t("Can't reach {name} right now", { name: serviceName });
  document.getElementById('lede').textContent =
    _t('The site did not answer. It may be down for a moment, or the address may have changed.');
} else {
  document.getElementById('lede').textContent =
    _t("{name} will load as soon as you're connected again.", { name: serviceName });
}
document.title = serviceName;

// How many times this page has gone back to the address by itself, kept per address across the
// reloads that trying again is — each attempt that fails lands back here as a fresh page, and a
// count that started from nothing every time would retry every five seconds for ever.
const ATTEMPT_KEY = `streamhub-offline-attempts:${target}`;
// Quick at first, because a server that was rebooting is usually back within the minute, then
// settling at once a minute — often enough to notice it is back, rare enough not to hammer a
// box that is simply switched off.
const RETRY_DELAYS_S = [5, 15, 30, 60];

// A count from a while ago belongs to an earlier outage that ended — the site loaded in between,
// and nothing on the site's side can clear a count kept here. The longest wait is a minute, so a
// try that failed lands back on this page well inside five.
const ATTEMPT_STALE_MS = 5 * 60 * 1000;

function attempts() {
  try {
    const [n, at] = (sessionStorage.getItem(ATTEMPT_KEY) || '').split(':').map(Number);
    if (!n || !at || Date.now() - at > ATTEMPT_STALE_MS) return 0;
    return n;
  } catch {
    return 0;
  }
}

function retry() {
  if (target) location.replace(target);
}

// A deliberate click is a fresh start: the next automatic try after it should be the quick one
// again, not wherever the back-off had got to.
function retryNow() {
  clearTimeout(retryTimer);
  try {
    sessionStorage.removeItem(ATTEMPT_KEY);
  } catch {
    // Storage refused — the back-off simply starts from the top next time, which is harmless.
  }
  retry();
}

const retryEl = document.getElementById('retry');
retryEl.disabled = !target;
retryEl.addEventListener('click', retryNow);
if (!crashed) window.addEventListener('online', retry);

// Online but not loaded is the case 'online' never fires for: the machine was connected all
// along, and it is the site or the server that has to come back. Nothing here can ask whether it
// has — the page's policy lets it reach nowhere, on purpose — so it simply goes back and looks,
// on a back-off. Only while the pane is on screen: a tab nobody is looking at has no reason to
// keep knocking, and coming back into view picks the timer up again.
let retryTimer = null;

function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (crashed || !target || !navigator.onLine || document.visibilityState !== 'visible') return;
  const n = attempts();
  const delay = RETRY_DELAYS_S[Math.min(n, RETRY_DELAYS_S.length - 1)];
  retryTimer = setTimeout(() => {
    try {
      sessionStorage.setItem(ATTEMPT_KEY, `${n + 1}:${Date.now()}`);
    } catch {
      // Without storage every attempt is the first, so it settles at five seconds — still a retry.
    }
    retry();
  }, delay * 1000);
}

document.addEventListener('visibilitychange', scheduleRetry);
// Going offline mid-wait: the 'online' listener above is the one to wait for now.
window.addEventListener('offline', scheduleRetry);
scheduleRetry();

// The one thing on the page to do, so the keyboard starts on it rather than having to find it.
if (!retryEl.disabled) retryEl.focus();

// The language is supplied by the main process. No privileged bridge is needed.
const supportedLanguages = ['en', 'it', 'fr', 'de', 'es', 'pt', 'pt-BR', 'nl', 'sv', 'el', 'pl', 'uk', 'ru', 'tr', 'ar', 'hi', 'zh-CN', 'zh-TW', 'ja', 'ko'];
const requestedLanguage = params.get('language');
const language = supportedLanguages.includes(requestedLanguage) ? requestedLanguage : 'en';
document.documentElement.lang = language;
document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
fetch('../locales/' + language + '.json')
  .then((response) => {
    if (!response.ok) throw new Error('Locale unavailable');
    return response.json();
  })
  .then((dict) => {
    _i18nDict = dict;
    _renderOfflineCopy();
  })
  .catch(() => _renderOfflineCopy());
