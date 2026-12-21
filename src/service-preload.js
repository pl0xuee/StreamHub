// Runs in every service view, and in every frame of it — views.js turns on
// nodeIntegrationInSubFrames for this preload alone (the name is misleading: it is what lets a
// preload run in iframes; Node stays off everywhere). Its job is to make the JS-visible browser
// identity agree with the User-Agent the view presents (see CHROME_UA / FIREFOX_UA in
// services.js). Frames matter as much as the page: reCAPTCHA's checkbox, Google's one-tap and
// Crunchyroll's player all live in cross-origin iframes, and each decides from its own frame.
// Each frame reads its own host below, so a Google sign-in iframe inside YouTube wears Firefox
// while the page around it stays Chrome, exactly as the headers for the two do.
//
// Electron reports brands like [Chromium, Not;A=Brand] with no "Google Chrome" entry,
// and at the engine's real version — so a page could read navigator.userAgentData and
// see a different browser than the UA string claims. reCAPTCHA on the streaming sign-in
// pages reads both, and treats the disagreement as an automation signal.
//
// On Google's sign-in host the view instead masquerades as Firefox (the header half of
// this lives in views.js), so here we mirror what Firefox exposes to JS: the Firefox UA
// string, no userAgentData, and an empty navigator.vendor.
//
// The patch is applied via webFrame.executeJavaScript so it lands in the page's own
// world (this preload runs in an isolated one) before any page script runs. No app
// privileges are exposed to the page: nothing is bridged, only navigator is amended.
//
// IMPORTANT: service views are sandboxed, which is worth keeping for sites we do not control.
// A sandboxed preload cannot `require` a local module, so everything this file needs is handed
// to it by views.js through additionalArguments rather than imported from services.js. Adding a
// `require('./…')` here would throw before any of the below runs — silently, since the failure
// is reported to the page's console and not the app's — and the view would go back to
// advertising itself as Electron.
const { webFrame } = require('electron');

const FLAG = '--streamhub-identity=';
const arg = process.argv.find((a) => a.startsWith(FLAG));

let identity = null;
try {
  identity = arg ? JSON.parse(arg.slice(FLAG.length)) : null;
} catch {
  // Malformed payload: leave the identity alone rather than patching in half of one.
}

let host = '';
try {
  host = window.location.hostname;
} catch {
  // location unavailable this early on some about:/blank docs; treat as non-auth.
}

// Stop advertising Dolby audio where the engine cannot actually decode it (see HIDE_DOLBY_AUDIO
// in services.js). Every way a page can ask is answered the way Chrome on Linux answers: the MSE
// and <video> type queries, the Media Capabilities query, and the EME configuration — a
// requestMediaKeySystemAccess candidate whose audio was all Dolby is dropped, and a call left
// with no candidates is refused with the NotSupportedError the browser itself would give.
// Everything else passes through untouched.
if (identity && identity.hideDolbyAudio) {
  webFrame.executeJavaScript(`(() => {
    const dolby = /\\b(ac-3|ec-3)\\b/i;

    // Each one only where the frame has it. This runs in every frame now, sandboxed and insecure
    // ones included, and EME in particular does not exist outside a secure context: wrapping a
    // method that is not there would make one appear, which a page could notice.
    if (typeof MediaSource !== 'undefined') {
      const isTypeSupported = MediaSource.isTypeSupported;
      MediaSource.isTypeSupported = function (type) {
        return dolby.test(type) ? false : isTypeSupported.call(this, type);
      };
    }

    const canPlayType = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function (type) {
      return dolby.test(type) ? '' : canPlayType.call(this, type);
    };

    if (typeof MediaCapabilities !== 'undefined') {
      const decodingInfo = MediaCapabilities.prototype.decodingInfo;
      MediaCapabilities.prototype.decodingInfo = function (config) {
        if (config && config.audio && dolby.test(config.audio.contentType)) {
          return Promise.resolve({
            supported: false, smooth: false, powerEfficient: false, configuration: config,
          });
        }
        return decodingInfo.call(this, config);
      };
    }

    const requestAccess = Navigator.prototype.requestMediaKeySystemAccess;
    if (typeof requestAccess === 'function') {
      Navigator.prototype.requestMediaKeySystemAccess = function (keySystem, configs) {
        const kept = Array.from(configs || []).filter((config) => {
          const audio = config && config.audioCapabilities;
          if (!audio || audio.length === 0) return true;
          return audio.some((c) => !dolby.test(c && c.contentType));
        }).map((config) => {
          const audio = config && config.audioCapabilities;
          if (!audio || audio.length === 0) return config;
          return { ...config, audioCapabilities: audio.filter((c) => !dolby.test(c && c.contentType)) };
        });
        if (configs && configs.length && !kept.length) {
          return Promise.reject(new DOMException(
            'Unsupported keySystem or supportedConfigurations.', 'NotSupportedError',
          ));
        }
        return requestAccess.call(this, keySystem, kept);
      };
    }
  })()`);
}

if (identity) {
  const isAuthHost = (identity.authHosts || []).includes(host);

  if (isAuthHost) {
    // Firefox: real UA string, no Client Hints API, empty vendor. Overriding the getters in
    // the page's own world means Google's "secure browser" check reads Firefox, not Chromium.
    webFrame.executeJavaScript(`(() => {
      const def = (name, value) => Object.defineProperty(Navigator.prototype, name, {
        get: () => value,
        configurable: true,
        enumerable: true,
      });
      def('userAgent', ${JSON.stringify(identity.firefoxUa)});
      def('userAgentData', undefined);
      def('vendor', '');
    })()`);
  } else {
    // Chrome: the brand lists, full version and platform come from services.js, where the
    // Sec-CH-UA headers are built from the same values (views.js), so wire and JS cannot differ.
    //
    // The getters are replaced on NavigatorUAData.prototype rather than navigator.userAgentData
    // being swapped for a plain object. A stand-in object is easy to spot — it is not a
    // NavigatorUAData, its methods are not on the prototype, and it has none of the hints a real
    // one answers — whereas this leaves the browser's own object in place and changes only what
    // it says. The interface exists only in secure contexts, as in Chrome, so an http page or
    // frame (which has no navigator.userAgentData at all) is left exactly as it is.
    webFrame.executeJavaScript(`(() => {
      if (typeof NavigatorUAData === 'undefined') return;
      const freeze = (list) => Object.freeze(list.map((b) => Object.freeze({ ...b })));
      const brands = freeze(${JSON.stringify(identity.brands || [])});
      const fullVersionList = ${JSON.stringify(identity.fullVersionList || [])};
      const platform = ${JSON.stringify(identity.chPlatform)};
      const low = () => ({ brands: brands.map((b) => ({ ...b })), mobile: false, platform });
      const high = {
        architecture: ${JSON.stringify(identity.chArch)},
        bitness: ${JSON.stringify(identity.chBitness)},
        formFactors: ['Desktop'],
        fullVersionList,
        model: '',
        platformVersion: ${JSON.stringify(identity.chPlatformVersion)},
        uaFullVersion: ${JSON.stringify(identity.uaFullVersion || '')},
        wow64: false,
      };
      const clone = (v) => (Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? { ...x } : x)) : v);

      const proto = NavigatorUAData.prototype;
      const getter = (name, get) => Object.defineProperty(proto, name, {
        get, configurable: true, enumerable: true,
      });
      getter('brands', () => brands);
      getter('mobile', () => false);
      getter('platform', () => platform);
      Object.defineProperty(proto, 'getHighEntropyValues', {
        value: function getHighEntropyValues(hints) {
          let wanted;
          try {
            wanted = Array.from(hints);
          } catch (e) {
            return Promise.reject(new TypeError(
              "Failed to execute 'getHighEntropyValues' on 'NavigatorUAData': " +
              'The provided value cannot be converted to a sequence.',
            ));
          }
          const out = low();
          for (const h of wanted) {
            if (Object.prototype.hasOwnProperty.call(high, h)) out[h] = clone(high[h]);
          }
          return Promise.resolve(out);
        },
        configurable: true, enumerable: true, writable: true,
      });
      Object.defineProperty(proto, 'toJSON', {
        value: function toJSON() { return low(); },
        configurable: true, enumerable: true, writable: true,
      });
    })()`);
  }
}

// Which site this renderer was showing, written into any minidump it leaves (see crashlog.js). Top
// frame only: a cross-origin iframe shares the process only when it shares the site, and one
// frame's host overwriting another's would make the note lie. Last, and on its own, so that nothing
// it does can stop the identity above from being applied.
try {
  if (process.isMainFrame && host) {
    require('electron').crashReporter.addExtraParameter('page_host', host.slice(0, 120));
  }
} catch {
  // An Electron without the crash reporter in sandboxed preloads: the minidump simply lacks it.
}
