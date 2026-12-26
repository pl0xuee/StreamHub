// Hold every catalog in src/locales to the strings the app really uses.
//
// The English text is the key (see src/ui/translate.js), which makes a stale entry invisible: change
// a word in the markup and the other nineteen languages quietly fall back to English for that line.
// So: collect every string from the source — t('…') and tn('…') in the scripts, the words and
// tooltips in the pages — and require each catalog to have exactly those, with the same {slots}.
//
//   npm run check                              what CI runs
//   node build/check-locales.js --missing de   the entries one language still needs, as JSON
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');
const LOCALES = path.join(SRC, 'locales');
const { LANGUAGES, OFFLINE_KEYS } = require(path.join(SRC, 'i18n.js'));

const used = new Map(); // key -> { where, plural }
const problems = [];
const add = (key, where, plural = false) => {
  if (!used.has(key)) used.set(key, { where, plural });
};

// ---- Scripts ----
const LITERAL = String.raw`(?:'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")`;
const CALL = new RegExp(String.raw`(?<![\w.$])(tn?)\(\s*(${LITERAL}(?:\s*\+\s*${LITERAL})*)?`, 'g');
for (const dir of [SRC, path.join(SRC, 'ui')]) {
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    if (name === 'translate.js' || name === 'i18n.js') continue;
    const source = fs.readFileSync(path.join(dir, name), 'utf8');
    if (!/createTranslator\(|require\('\.\/i18n'\)/.test(source)) continue;
    for (const [, fn, literal] of source.matchAll(CALL)) {
      if (literal) add(vm.runInNewContext(literal), name, fn === 'tn');
      else problems.push(`${name}: ${fn}() called with something other than a plain string`);
    }
  }
}

// ---- Pages ----
// Just enough HTML to walk our own three files by the rules translate.js walks them by.
const VOID = new Set(['meta', 'link', 'input', 'br', 'use', 'path', 'rect', 'circle']);
const ENTITIES = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"' };
const decode = (s) => s.replace(/&(?:lt|gt|amp|quot);/g, (e) => ENTITIES[e]);
const SHORTCUT = /\s\((?:Ctrl|Alt|Shift|Esc|F\d)[^)]*\)$/;

for (const name of ['index.html', 'setup.html', 'offline.html']) {
  const html = fs
    .readFileSync(path.join(SRC, 'ui', name), 'utf8')
    .replace(/<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/g, '');
  const stack = [{ text: '', words: false, kids: 0, skip: false }];
  for (const [token, close, tag, attrs] of html.matchAll(
    /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>|[^<]+/g,
  )) {
    const top = stack[stack.length - 1];
    if (!tag) {
      top.text += decode(token);
      if (/\p{L}/u.test(decode(token))) top.words = true;
    } else if (close) {
      const el = stack.pop();
      if (el.words && !el.skip) add(el.text.replace(/\s+/g, ' ').trim(), name);
    } else {
      top.text += `{${top.kids++}}`;
      const skip =
        top.skip || /\stranslate="no"/.test(attrs) || ['svg', 'script', 'style'].includes(tag);
      for (const [, attr, value] of attrs.matchAll(/\s([\w-]+)="([^"]*)"/g)) {
        if (skip || !['title', 'aria-label', 'placeholder'].includes(attr)) continue;
        if (/\p{L}/u.test(value)) add(decode(value).replace(SHORTCUT, ''), name);
      }
      if (!VOID.has(tag) && !token.endsWith('/>')) {
        stack.push({ text: '', words: false, kids: 0, skip });
      }
    }
  }
  if (stack.length !== 1) problems.push(`${name}: could not be followed to its end`);
}

for (const key of OFFLINE_KEYS) {
  if (!used.has(key)) problems.push(`i18n.js: OFFLINE_KEYS has "${key}", which nothing uses`);
}
for (const [key, { where }] of used) {
  if (where.startsWith('offline.') && !OFFLINE_KEYS.includes(key)) {
    problems.push(`i18n.js: OFFLINE_KEYS is missing "${key}" from ${where}`);
  }
}

// ---- Catalogs ----
const slots = (s) => (s.match(/\{\w+\}|%[.\d]*[a-z]/g) || []).sort().join(' ');
const read = (lang) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(LOCALES, `${lang}.json`), 'utf8'));
  } catch (err) {
    problems.push(`${lang}.json: ${err.message}`);
    return {};
  }
};

if (process.argv[2] === '--missing') {
  const have = read(process.argv[3]);
  const forms = new Intl.PluralRules(process.argv[3]).resolvedOptions().pluralCategories;
  const out = {};
  for (const [key, { plural }] of used) {
    if (!(key in have)) out[key] = plural ? Object.fromEntries(forms.map((f) => [f, key])) : key;
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exit(0);
}

for (const lang of Object.keys(LANGUAGES)) {
  const catalog = read(lang);
  const forms = new Intl.PluralRules(lang).resolvedOptions().pluralCategories;
  for (const [key, { where, plural }] of used) {
    const entry = catalog[key];
    // English says a plain string by falling back to the key; it only needs its plurals written.
    if (entry === undefined && (plural || lang !== 'en')) {
      problems.push(`${lang}.json: missing "${key}" (${where})`);
    } else if (plural) {
      for (const form of forms) {
        const text = entry[form];
        // A form that stands for exactly one number may say it in words, without {n}.
        const want = slots(key);
        const fits = text && [want, want.replace(/\{n\} ?/, '').trim()].includes(slots(text));
        if (!fits) problems.push(`${lang}.json: "${key}" has no good "${form}" form`);
      }
    } else if (entry !== undefined && (typeof entry !== 'string' || !entry.trim())) {
      problems.push(`${lang}.json: "${key}" is empty`);
    } else if (entry !== undefined && slots(entry) !== slots(key)) {
      problems.push(`${lang}.json: "${key}" does not keep its {slots}`);
    }
  }
  for (const key of Object.keys(catalog)) {
    if (!used.has(key)) problems.push(`${lang}.json: nothing uses "${key}" any more`);
  }
}
for (const file of fs.readdirSync(LOCALES)) {
  if (!LANGUAGES[file.replace(/\.json$/, '')]) problems.push(`${file}: not in LANGUAGES (i18n.js)`);
}

/* eslint-disable no-console */
if (problems.length) {
  for (const problem of problems.slice(0, 40)) console.error(`FAIL  ${problem}`);
  if (problems.length > 40) console.error(`FAIL  …and ${problems.length - 40} more`);
  process.exit(1);
}
console.log(`PASS  ${Object.keys(LANGUAGES).length} languages have all ${used.size} strings`);
