const languages = ["en", "it", "fr", "de", "es", "pt", "pt-BR", "nl", "sv", "el", "pl", "uk", "ru", "tr", "ar", "hi", "zh-CN", "zh-TW", "ja", "ko"];
const rtlLanguages = new Set(["ar"]);
function cleanLanguage(value) {
  return languages.includes(value) ? value : 'auto';
}
function resolveLanguage(value, system = 'en') {
  const chosen = cleanLanguage(value);
  if (chosen !== 'auto') return chosen;
  try {
    const locale = new Intl.Locale(system).maximize();
    if (locale.language === 'zh') return locale.script === 'Hant' ? 'zh-TW' : 'zh-CN';
    if (locale.language === 'pt' && locale.region === 'BR') return 'pt-BR';
    return languages.includes(locale.language) ? locale.language : 'en';
  } catch { return 'en'; }
}
function isRtl(language) {
  return rtlLanguages.has(resolveLanguage(language));
}
function direction(language) {
  return isRtl(language) ? 'rtl' : 'ltr';
}
function catalog(language) {
  return require('./locales/' + resolveLanguage(language) + '.json');
}
module.exports = { languages, rtlLanguages, cleanLanguage, resolveLanguage, isRtl, direction, catalog };
