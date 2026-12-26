// The setup page's own script. It knows which service it is standing in for from the query
// string views.js loaded it with, and does exactly two things through the `setup` bridge
// (setup-preload.js): ask the main process whether a server answers at an address, and save the
// one the user settles on. Nothing here talks to the network itself.

const { t, translatePage } = createTranslator(window.setup && window.setup.language);
translatePage();

const params = new URLSearchParams(location.search);
const serviceId = params.get('service') || '';
const serviceName = params.get('name') || 'Jellyfin';
const serviceColor = params.get('color') || '';
const previousUrl = params.get('prev') || '';

const iconEl = document.getElementById('icon');
const markNameEl = document.getElementById('mark-name');
const titleEl = document.getElementById('title');
const formEl = document.getElementById('form');
const inputEl = document.getElementById('address');
const connectEl = document.getElementById('connect');
const anywayEl = document.getElementById('anyway');
const keepEl = document.getElementById('keep');
const statusEl = document.getElementById('status');

// Wear the service's own name and colour — the same initial-on-colour mark the sidebar draws,
// so the page reads as that service's rather than as a stray dialog.
iconEl.textContent = serviceName.replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase() || '?';
if (serviceColor) iconEl.style.background = serviceColor;
markNameEl.textContent = serviceName;
titleEl.textContent = t('Where is your {name} server?', { name: serviceName });
document.title = t('Set up {name}', { name: serviceName });

// Changing the server rather than setting it for the first time: offer the old address back,
// selected, so a changed port is a few keystrokes instead of the whole thing again.
if (previousUrl) {
  inputEl.value = previousUrl;
  inputEl.select();
}
inputEl.focus();

let checking = false;
// The address the last failed check actually tried, which is what "use it anyway" would save —
// the normalised form, not the raw typing, so the two paths save the same thing.
let unverified = '';

// The save that ends this page. On success the view is replaced and nothing after it runs; a false
// back means the address was refused, and the page is still here — so it has to come back to life
// rather than sitting on "Opening it…" with Connect disabled for good.
async function save(url) {
  let saved = false;
  try {
    saved = await window.setup.save(serviceId, url);
  } catch {
    saved = false;
  }
  if (saved !== false) return;
  checking = false;
  connectEl.disabled = false;
  syncKeep();
  setStatus(t('StreamHub could not use that address. Check it and try again.'), 'bad');
  inputEl.focus();
}

function setStatus(text, kind) {
  statusEl.textContent = text;
  if (kind) statusEl.dataset.kind = kind;
  else delete statusEl.dataset.kind;
}

// The bridge is missing only if this page somehow loaded outside its own view, in which case
// there is nothing it can do — say so rather than offering buttons that do nothing.
if (!window.setup) {
  connectEl.disabled = true;
  inputEl.disabled = true;
  setStatus(t('This page is not connected to the app.'), 'bad');
}

formEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (checking || !window.setup) return;
  const typed = inputEl.value.trim();
  if (!typed) {
    setStatus(t('Type the address your server answers on.'), 'bad');
    inputEl.focus();
    return;
  }

  checking = true;
  connectEl.disabled = true;
  anywayEl.hidden = true;
  keepEl.hidden = true;
  unverified = '';
  setStatus(t('Looking for a server there…'), 'busy');

  let result = null;
  try {
    result = await window.setup.probe(typed);
  } catch {
    result = null;
  }

  if (result && result.ok) {
    // Show what was found before the page goes: the view is rebuilt on the server the moment
    // this saves, and being told which server it reached is the confirmation that it is yours.
    setStatus(
      t('Found {name} — Jellyfin {version}. Opening it…', {
        name: result.name,
        version: result.version,
      }),
      'good',
    );
    inputEl.value = result.url;
    await save(result.url);
    return;
  }

  checking = false;
  connectEl.disabled = false;
  syncKeep();
  setStatus((result && result.error) || t('Could not reach that address.'), 'bad');
  // A server can be perfectly reachable and still not answer the check — behind an auth proxy,
  // or an older version. Let the user overrule us, as long as what they typed was an address
  // at all (a null url means it could not even be read as one).
  if (result && result.url) {
    unverified = result.url;
    anywayEl.hidden = false;
  }
});

// Changing the server sends the view here at once, clearing the old address on the way — so
// without this, someone who only wanted to see which server they were on would have to connect to
// it all over again, and sit through the check failing if it happened to be down just then. That
// address was accepted once already; it goes straight back without being asked about again.
if (previousUrl && window.setup) {
  keepEl.textContent = t('Keep {url}', { url: previousUrl });
  keepEl.hidden = false;
}

keepEl.addEventListener('click', () => {
  if (checking || !previousUrl || !window.setup) return;
  checking = true;
  connectEl.disabled = true;
  anywayEl.hidden = true;
  keepEl.hidden = true;
  setStatus(t('Going back to {url}…', { url: previousUrl }), 'busy');
  save(previousUrl);
});

anywayEl.addEventListener('click', () => {
  if (checking || !unverified || !window.setup) return;
  checking = true;
  connectEl.disabled = true;
  anywayEl.hidden = true;
  setStatus(t('Opening {url}…', { url: unverified }), 'busy');
  save(unverified);
});

// "Keep" is offered only while the box still holds the old address, or is empty: once something
// else has been typed, the user is clearly going somewhere new, and a second way to submit beside
// Connect would only be a way to throw that typing away by accident.
function syncKeep() {
  const typed = inputEl.value.trim();
  keepEl.hidden = !previousUrl || !window.setup || (typed !== '' && typed !== previousUrl);
}

// Typing again after a failure clears the verdict — it applies to the old address, not this one.
inputEl.addEventListener('input', () => {
  if (checking) return;
  anywayEl.hidden = true;
  syncKeep();
  setStatus('');
});
