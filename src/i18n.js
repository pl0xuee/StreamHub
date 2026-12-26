// Which language the app speaks, and its strings. The looking up is src/ui/translate.js, shared
// with the pages; the catalogs are src/locales/<code>.json, keyed by the English text.
// `npm run check` holds every catalog to exactly the strings the source uses.
const createTranslator = require('./ui/translate');

// Each named in its own language, which is how someone looking for theirs will look for it.
const LANGUAGES = {
  en: 'English',
  ar: 'العربية',
  de: 'Deutsch',
  el: 'Ελληνικά',
  es: 'Español',
  fr: 'Français',
  hi: 'हिन्दी',
  it: 'Italiano',
  ja: '日本語',
  ko: '한국어',
  nl: 'Nederlands',
  pl: 'Polski',
  pt: 'Português (Portugal)',
  'pt-BR': 'Português (Brasil)',
  ru: 'Русский',
  sv: 'Svenska',
  tr: 'Türkçe',
  uk: 'Українська',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
};
const RTL = new Set(['ar']);

// The offline page stands in a service's own view, which is given no bridge to ask over, so what
// it says travels in its address (see offlineStrings).
const OFFLINE_KEYS = [
  'Offline',
  "You're offline",
  'Try again',
  'Reload',
  'This service',
  '{name} stopped working',
  'The page crashed twice in a row, so it was not reloaded again on its own. Reload to go back to where you were.',
  "Can't reach {name} right now",
  'The site did not answer. It may be down for a moment, or the address may have changed.',
  "{name} will load as soon as you're connected again.",
];

function cleanLanguage(value) {
  return Object.prototype.hasOwnProperty.call(LANGUAGES, value) ? value : 'auto';
}

// The setting, or for 'auto' the nearest language there is to the system's. Written forms decide
// for Chinese (Hong Kong reads traditional, Singapore simplified), and only Brazil gets pt-BR.
function resolveLanguage(value, system) {
  const chosen = cleanLanguage(value);
  if (chosen !== 'auto') return chosen;
  try {
    const { language, script, region } = new Intl.Locale(system).maximize();
    if (language === 'zh') return script === 'Hant' ? 'zh-TW' : 'zh-CN';
    if (language === 'pt') return region === 'BR' ? 'pt-BR' : 'pt';
    return cleanLanguage(language) === 'auto' ? 'en' : language;
  } catch {
    return 'en'; // "C", or nothing at all
  }
}

let current = { lang: 'en', dir: 'ltr', strings: require('./locales/en.json') };
const translator = createTranslator(current);

function setLanguage(value, system) {
  const lang = resolveLanguage(value, system);
  let strings = {};
  try {
    strings = require(`./locales/${lang}.json`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[i18n] ${lang} could not be loaded:`, err);
  }
  current = { lang, dir: RTL.has(lang) ? 'rtl' : 'ltr', strings };
  translator.use(current);
  return current;
}

function offlineStrings() {
  const strings = {};
  for (const key of OFFLINE_KEYS) strings[key] = translator.t(key);
  return JSON.stringify({ lang: current.lang, dir: current.dir, strings });
}

module.exports = {
  LANGUAGES,
  OFFLINE_KEYS,
  cleanLanguage,
  resolveLanguage,
  setLanguage,
  offlineStrings,
  current: () => current,
  t: translator.t,
  tn: translator.tn,
};
