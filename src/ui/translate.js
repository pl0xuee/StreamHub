// Translation, shared by the main process and by the app's own pages.
//
// The English text is the key: t('Close') looks 'Close' up in the language in use and falls back
// to 'Close' itself, so a string nobody has translated shows in English rather than as a code.
// Loaded with a <script> in the pages and with require() in main (see src/i18n.js), which is why
// it knows nothing about either: whoever loads it hands it the strings.
(function expose(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.createTranslator = factory();
})(globalThis, () => {
  // The key a tooltip ends with, "Reload (Ctrl+R)". Left off the text to translate and put back
  // after, so one word is one entry and nobody has to retype a shortcut.
  const SHORTCUT = /\s\((?:Ctrl|Alt|Shift|Esc|F\d)[^)]*\)$/;
  const ATTRS = ['title', 'aria-label', 'placeholder'];
  const squash = (text) => text.replace(/\s+/g, ' ').trim();

  return function createTranslator(initial) {
    let lang = 'en';
    let rtl = false;
    let strings = {};
    let plurals = null;
    let numbers = null;

    // `use({ lang, dir, strings })` switches language; everything asked for after it follows.
    function use(next) {
      lang = (next && next.lang) || 'en';
      strings = (next && next.strings) || {};
      rtl = Boolean(next && next.dir === 'rtl');
      plurals = new Intl.PluralRules(lang);
      // Western digits in every language: they stand beside versions, addresses and shortcuts.
      numbers = new Intl.NumberFormat(lang, { numberingSystem: 'latn' });
      if (typeof document !== 'undefined') {
        document.documentElement.lang = lang;
        document.documentElement.dir = (next && next.dir) || 'ltr';
      }
    }

    function lookup(key) {
      return Object.prototype.hasOwnProperty.call(strings, key) ? strings[key] : undefined;
    }

    function fill(text, params) {
      if (!params) return text;
      return text.replace(/\{(\w+)\}/g, (whole, name) => {
        if (!Object.prototype.hasOwnProperty.call(params, name)) return whole;
        // Isolated in a right-to-left line, or "Disney+" and an address come out rearranged.
        return rtl ? `\u2068${params[name]}\u2069` : String(params[name]);
      });
    }

    function t(key, params) {
      const found = lookup(key);
      return fill(typeof found === 'string' ? found : key, params);
    }

    // A counted phrase. Its entry holds one text per plural form the language has ("1 day", "2
    // days"; Polish has three and Arabic six), and {n} is the number.
    function tn(key, n, params) {
      const forms = lookup(key);
      const text = (forms && (forms[plurals.select(n)] || forms.other)) || key;
      return fill(text, { ...params, n: numbers.format(n) });
    }

    // ---- The markup's own text ----
    //
    // Every element with words directly in it is one entry. Elements among those words (a <code>,
    // a <kbd>) stand in the entry as {0}, {1}… so a language can put them where it needs them.
    // The English is remembered, so a page can be put into another language more than once.
    // translate="no" keeps names and values out of it.
    const originals = new Map(); // element -> { key, kids, attrs }

    function remember(el) {
      if (el.getAttribute('translate') === 'no') return;
      const entry = { key: null, kids: null, attrs: {} };
      for (const name of ATTRS) {
        const value = el.getAttribute(name);
        if (value && /\p{L}/u.test(value)) entry.attrs[name] = value;
      }
      const words = [...el.childNodes].some((n) => n.nodeType === 3 && /\p{L}/u.test(n.data));
      if (words) {
        entry.kids = [...el.children];
        let i = 0;
        const parts = [...el.childNodes].map((n) => {
          if (n.nodeType === 3) return n.data;
          return n.nodeType === 1 ? `{${i++}}` : '';
        });
        entry.key = squash(parts.join(''));
      }
      if (words || Object.keys(entry.attrs).length) originals.set(el, entry);
      for (const kid of el.children) {
        if (!['svg', 'SCRIPT', 'STYLE'].includes(kid.tagName)) remember(kid);
      }
    }

    // Put an element's own text back, in the language in use: also how a line that sometimes says
    // something else returns to what the markup gave it.
    function restore(el) {
      const entry = originals.get(el);
      if (!entry) return;
      if (entry.key) {
        el.replaceChildren(
          ...t(entry.key)
            .split(/(\{\d+\})/)
            .filter(Boolean)
            .map((part) => {
              const slot = /^\{(\d+)\}$/.exec(part);
              return slot ? entry.kids[Number(slot[1])] || '' : part;
            }),
        );
      }
      for (const [name, value] of Object.entries(entry.attrs)) {
        const shortcut = (SHORTCUT.exec(value) || [''])[0];
        el.setAttribute(name, t(value.slice(0, value.length - shortcut.length)) + shortcut);
      }
    }

    function translatePage() {
      if (!originals.size) remember(document.documentElement);
      for (const el of originals.keys()) restore(el);
    }

    use(initial);
    return { t, tn, use, restore, translatePage, number: (n) => numbers.format(n) };
  };
});
