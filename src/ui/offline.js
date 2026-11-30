// The page a service view shows when its site did not load — offline, or the server not
// answering. views.js loads it with the service's name and colour and the address that was being
// loaded; "Try again", or the connection coming back, goes straight back to that address.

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

// Offline is by far the common case, and it gets the calm wording. Online but still not loaded
// means the site or server itself did not answer — a Jellyfin server that is switched off, say.
if (navigator.onLine) {
  document.getElementById('title').textContent = `Can't reach ${serviceName} right now`;
  document.getElementById('lede').textContent =
    'The site did not answer. It may be down for a moment, or the address may have changed.';
} else {
  document.getElementById('lede').textContent =
    `${serviceName} will load as soon as you're connected again.`;
}
document.title = serviceName;

function retry() {
  if (target) location.replace(target);
}

const retryEl = document.getElementById('retry');
retryEl.disabled = !target;
retryEl.addEventListener('click', retry);
window.addEventListener('online', retry);
