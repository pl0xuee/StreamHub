const { globalShortcut } = require('electron');

let registered = false;

/**
 * Register OS media keys and forward them to whatever is playing in front — the page, or mpv.
 *
 * globalShortcut is system-wide: while registered, the media keys are captured even
 * when this app is in the background, stealing them from whatever the user is actually
 * playing (Spotify, etc.). So the caller registers these only while the app window is
 * focused and unregisters on blur — see the focus/blur wiring in main.js. Registration
 * is idempotent so repeated focus events are harmless.
 *
 * The keys go to `controls` rather than straight to a page, because what is in front may be mpv,
 * which no page can reach. Most web players have no real "next track", so next and previous seek —
 * unless the caller passes `next`/`previous`, which then decide for themselves (a Jellyfin episode
 * queued behind the film in mpv), the same ones MPRIS is given so the panel and the keys agree.
 *
 * @param {{ playPause: () => void, seek: (seconds: number) => void,
 *   next?: () => void, previous?: () => void }} controls
 */
function registerMediaKeys(controls) {
  if (registered) return;
  // Counted as registered only if at least one key was actually taken. register() returns false
  // when another app is holding the key, and marking that as done meant the next focus never
  // tried again — so the keys stayed dead after that app had let go of them.
  const got = [
    globalShortcut.register('MediaPlayPause', () => controls.playPause()),
    globalShortcut.register('MediaNextTrack', () =>
      controls.next ? controls.next() : controls.seek(10),
    ),
    globalShortcut.register('MediaPreviousTrack', () =>
      controls.previous ? controls.previous() : controls.seek(-10),
    ),
  ];
  registered = got.some(Boolean);
}

function unregisterMediaKeys() {
  // Not gated on `registered`: a partial registration (some keys taken, some not) still has keys
  // to give back, and unregistering nothing is harmless.
  globalShortcut.unregisterAll();
  registered = false;
}

module.exports = { registerMediaKeys, unregisterMediaKeys };
