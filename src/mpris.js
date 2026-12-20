// System media controls on Linux (MPRIS), so KDE's panel, the lock screen and the media
// applet can see what is playing and drive it.
//
// Chromium implements MPRIS, and this build of it now registers a player of its own for a page
// playing audible media. It cannot know about mpv, the grid or which service is showing, so the
// app turns it off (HardwareMediaKeyHandling, in main.js) and serves the interface itself.
//
// This is deliberately the small half of the spec: the properties a panel actually reads and
// the methods it actually calls. Everything else is declared false/unsupported rather than
// half-implemented, so a client never offers a control that does nothing.
const dbus = require('@httptoolkit/dbus-native');
const { dialog } = require('electron');

const BUS_NAME = 'org.mpris.MediaPlayer2.streamhub';
const OBJECT_PATH = '/org/mpris/MediaPlayer2';
const TRACK_ID = '/org/mpris/MediaPlayer2/streamhub/track';

// dbus-native marshals a variant as [signature, value].
const v = (signature, value) => [signature, value];

// dbus-native answers a property read by looking the name up in the interface description
// and on the implementation object, and marshalling both — with no check that either exists.
// Anything on the bus can therefore ask StreamHub for a property nobody declared and take the
// main process down with "Serialisation of JS 'undefined' type is not supported by d-bus".
// Declaring the whole spec (below) fixes every property a real client reads, but the failure
// mode is too severe to leave standing on that alone: a panel widget must not be able to
// crash the app.
//
// So swallow exactly those — errors thrown inside dbus-native — and treat every other uncaught
// exception the way Electron would have, so real bugs still surface instead of being hidden.
//
// Not by rethrowing. Electron's own handler — an error dialog, and the app carries on — stands
// down as soon as any other listener exists, and a throw from inside an uncaughtException listener
// is fatal to Node. Rethrowing here therefore turned every stray exception anywhere in the main
// process into an instant exit, skipping will-quit: mpv orphaned, the sleep inhibitor dropped, no
// stop report to Jellyfin. So this does what Electron's handler does instead.
let guarded = false;
let current = null; // the live Mpris, so the guard can put it back on the bus
let restarts = 0;
const MAX_RESTARTS = 3;

function guardAgainstDbusCrashes() {
  if (guarded) return;
  guarded = true;
  process.on('uncaughtException', (err) => {
    const stack = (err && err.stack) || '';
    if (!stack.includes('dbus-native')) {
      // eslint-disable-next-line no-console
      console.error('Uncaught exception in the main process:', err);
      try {
        dialog.showErrorBox('A JavaScript error occurred in the main process', stack || String(err));
      } catch {
        /* too early or too late for a dialog; the log has it */
      }
      return;
    }
    // eslint-disable-next-line no-console
    console.warn('[mpris] ignored a bad D-Bus request:', err.message);

    // The throw happens mid-reply, and it takes the connection down with it: the bus name
    // goes away and the media controls quietly stop working. Surviving is not enough — put
    // the player back. Capped, so a client spraying bad requests cannot spin us forever.
    if (!current || restarts >= MAX_RESTARTS) return;
    restarts += 1;
    const player = current;
    setTimeout(() => {
      // The app may have asked MPRIS to go away in the meantime — it does exactly that on quit —
      // and putting the bus name back half a second into shutting down leaves the panel holding a
      // player that is not there any more, which is the very thing stop() exists to prevent.
      if (player.retired) return;
      try {
        player.restart();
      } catch {
        /* the bus is gone; media controls stay absent, the app carries on */
      }
    }, 500);
  });
}

class Mpris {
  // `controls` is the bridge to the app: playPause/play/pause/seek/raise/quit, and optionally
  // next/previous — see Next() below for what happens without them.
  constructor(controls) {
    this.controls = controls;
    this.bus = null;
    this.playing = false;
    // Whether anything has played yet this session. Until it has there is nothing to be paused, and
    // a panel showing StreamHub as a paused player from the moment it launched is a panel offering
    // to resume something that never started.
    this.started = false;
    this.title = 'StreamHub';
    this.service = '';
    // Whether the app has finished with this player, as opposed to it merely being off the bus for
    // a moment. Only stop() sets it, and it is what keeps the crash guard from resurrecting a
    // player that was deliberately put away.
    this.retired = false;
  }

  start() {
    if (this.bus) return;
    try {
      this.bus = dbus.sessionBus();
    } catch {
      return; // no session bus (a container, a TTY) — media controls are simply absent
    }
    if (!this.bus) return;
    this.retired = false;
    current = this;
    guardAgainstDbusCrashes();
    // Errors on the bus must never take the app down; losing the panel applet is not worth
    // a crash. 0x4 = DBUS_NAME_FLAG_DO_NOT_QUEUE.
    this.bus.connection.on('error', () => {});
    this.bus.requestName(BUS_NAME, 0x4, () => {});

    this.exportRoot();
    this.exportPlayer();
  }

  // The app is finished with this player: drop the bus name, and stay off the bus. Anything the
  // guard had queued for it stands down — see `retired`.
  stop() {
    this.retired = true;
    if (current === this) current = null;
    this.closeBus();
  }

  // Off the bus and straight back on, after a bad request took the connection down with it. This
  // is deliberately not stop() + start(): stop() means "the app is done", which this is not.
  restart() {
    this.closeBus();
    this.start();
  }

  closeBus() {
    if (!this.bus) return;
    try {
      this.bus.releaseName(BUS_NAME, () => {});
      this.bus.connection.end();
    } catch {
      /* going away anyway */
    }
    this.bus = null;
  }

  // org.mpris.MediaPlayer2 — identity, and Raise so clicking the applet brings the window up.
  exportRoot() {
    const self = this;
    this.bus.exportInterface(
      {
        Raise() {
          self.call('raise');
        },
        Quit() {
          self.call('quit');
        },
        CanRaise: true,
        CanQuit: true,
        Identity: 'StreamHub',
        DesktopEntry: 'streamhub',
        // We do not open files or URIs on request, and saying so keeps clients from asking.
        HasTrackList: false,
        SupportedUriSchemes: [],
        SupportedMimeTypes: [],
        // Declared for the same reason as the Player extras: a property a client reads but
        // we never declared marshals as `undefined` and crashes the process.
        Fullscreen: false,
        CanSetFullscreen: false,
      },
      OBJECT_PATH,
      {
        name: 'org.mpris.MediaPlayer2',
        methods: { Raise: ['', ''], Quit: ['', ''] },
        properties: {
          CanRaise: 'b',
          CanQuit: 'b',
          Identity: 's',
          DesktopEntry: 's',
          HasTrackList: 'b',
          SupportedUriSchemes: 'as',
          SupportedMimeTypes: 'as',
          Fullscreen: 'b',
          CanSetFullscreen: 'b',
        },
        signals: {},
      },
    );
  }

  // org.mpris.MediaPlayer2.Player — the half that panels actually use.
  exportPlayer() {
    const self = this;
    this.bus.exportInterface(
      {
        // Each one means what it says. They used to all toggle, so a client sending Play to a video
        // that was already playing paused it, and one sending Pause to a paused video started it.
        // There is nothing to stop on a website, so Stop pauses.
        PlayPause() {
          self.call('playPause');
        },
        Play() {
          self.call('play');
        },
        Pause() {
          self.call('pause');
        },
        Stop() {
          self.call('pause');
        },
        // The sites have no notion of a next track, so these seek instead — the same ±10s the
        // app's own media-key handling does, so the hardware keys and the panel buttons agree
        // rather than doing different things. The app can do better where there is a next track
        // to go to (a Jellyfin episode with another queued behind it) by passing `next` and
        // `previous`; they decide for themselves, seeking included, so the choice is made in one
        // place for the panel and the keyboard alike.
        Next() {
          if (typeof self.controls.next === 'function') self.call('next');
          else self.call('seek', 10);
        },
        Previous() {
          if (typeof self.controls.previous === 'function') self.call('previous');
          else self.call('seek', -10);
        },

        get PlaybackStatus() {
          return self.status();
        },
        get Metadata() {
          return [
            ['mpris:trackid', v('o', TRACK_ID)],
            ['xesam:title', v('s', self.title)],
            // The service ("YouTube") reads naturally as the artist line in every applet.
            ['xesam:artist', v('as', self.service ? [self.service] : [])],
          ];
        },
        CanPlay: true,
        CanPause: true,
        CanGoNext: true,
        CanGoPrevious: true,
        CanControl: true,
        // Seeking to an absolute position is not wired up, so do not advertise a scrubber.
        CanSeek: false,

        // The rest of the Player spec. We do not act on these, but they MUST still be
        // declared and defined: a client that reads a property we left out gets `undefined`
        // for both its type and its value, and the marshaller throws on that — an uncaught
        // exception that takes the whole app down. Plasma's media applet reads Position and
        // Volume the moment it sees a player, which is exactly how that crash was found.
        Position: 0,
        Rate: 1,
        MinimumRate: 1,
        MaximumRate: 1,
        Volume: 1,
        LoopStatus: 'None',
        Shuffle: false,
      },
      OBJECT_PATH,
      {
        name: 'org.mpris.MediaPlayer2.Player',
        methods: {
          PlayPause: ['', ''],
          Play: ['', ''],
          Pause: ['', ''],
          Stop: ['', ''],
          Next: ['', ''],
          Previous: ['', ''],
        },
        properties: {
          PlaybackStatus: 's',
          Metadata: 'a{sv}',
          CanPlay: 'b',
          CanPause: 'b',
          CanGoNext: 'b',
          CanGoPrevious: 'b',
          CanControl: 'b',
          CanSeek: 'b',
          Position: 'x',
          Rate: 'd',
          MinimumRate: 'd',
          MaximumRate: 'd',
          Volume: 'd',
          LoopStatus: 's',
          Shuffle: 'b',
        },
        signals: {},
      },
    );
  }

  // Playing, paused — or stopped, before anything has played at all. See `started`.
  status() {
    if (this.playing) return 'Playing';
    return this.started ? 'Paused' : 'Stopped';
  }

  // Run one of the app's controls for a D-Bus method call. Its own errors are caught and logged
  // here, inside the call: one escaping would carry dbus-native frames in its stack, and the crash
  // guard would mistake an app bug for a bad request — swallow it, and spend a bus restart on it.
  call(name, ...args) {
    try {
      this.controls[name](...args);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[mpris] ${name} failed:`, err);
    }
  }

  // Tell the bus what changed. Without this the panel shows whatever was true when it first
  // looked, so a paused video still reads as playing.
  //
  // PropertiesChanged belongs to org.freedesktop.DBus.Properties, not to the Player interface, so
  // it is sent as a signal of its own rather than emitted from the exported object — which is what
  // this used to try, against a return value dbus-native never gives. Nothing was ever sent.
  update({ playing, title, service }) {
    if (playing !== undefined) this.playing = playing;
    if (this.playing) this.started = true;
    if (title !== undefined) this.title = title || 'StreamHub';
    if (service !== undefined) this.service = service || '';
    if (!this.bus) return;
    try {
      this.bus.sendSignal(
        OBJECT_PATH,
        'org.freedesktop.DBus.Properties',
        'PropertiesChanged',
        'sa{sv}as',
        [
          'org.mpris.MediaPlayer2.Player',
          [
            ['PlaybackStatus', v('s', this.status())],
            [
              'Metadata',
              v('a{sv}', [
                ['mpris:trackid', v('o', TRACK_ID)],
                ['xesam:title', v('s', this.title)],
                ['xesam:artist', v('as', this.service ? [this.service] : [])],
              ]),
            ],
          ],
          [],
        ],
      );
    } catch {
      /* the panel will catch up on its next read */
    }
  }
}

module.exports = { Mpris };
