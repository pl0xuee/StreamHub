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

// Everything below is assembled into one script for the page's own world, as a list of patches
// that each take the window to amend (see the end of the list for why only this frame's).
const patches = [];

// Stop advertising Dolby audio where the engine cannot actually decode it (see HIDE_DOLBY_AUDIO
// in services.js). Every way a page can ask is answered the way Chrome on Linux answers: the MSE
// and <video> type queries, the Media Capabilities query, and the EME configuration — a
// requestMediaKeySystemAccess candidate whose audio was all Dolby is dropped, and a call left
// with no candidates is refused with the NotSupportedError the browser itself would give.
// Everything else passes through untouched.
if (identity && identity.hideDolbyAudio) {
  patches.push(`(win) => {
    const dolby = /\\b(ac-3|ec-3)\\b/i;

    // Each one only where the frame has it. This runs in every frame now, sandboxed and insecure
    // ones included, and EME in particular does not exist outside a secure context: wrapping a
    // method that is not there would make one appear, which a page could notice.
    if (typeof win.MediaSource !== 'undefined') {
      const isTypeSupported = win.MediaSource.isTypeSupported;
      win.MediaSource.isTypeSupported = function (type) {
        return dolby.test(type) ? false : isTypeSupported.call(this, type);
      };
    }

    const canPlayType = win.HTMLMediaElement.prototype.canPlayType;
    win.HTMLMediaElement.prototype.canPlayType = function (type) {
      return dolby.test(type) ? '' : canPlayType.call(this, type);
    };

    if (typeof win.MediaCapabilities !== 'undefined') {
      const decodingInfo = win.MediaCapabilities.prototype.decodingInfo;
      win.MediaCapabilities.prototype.decodingInfo = function (config) {
        if (config && config.audio && dolby.test(config.audio.contentType)) {
          return win.Promise.resolve({
            supported: false, smooth: false, powerEfficient: false, configuration: config,
          });
        }
        return decodingInfo.call(this, config);
      };
    }

    const requestAccess = win.Navigator.prototype.requestMediaKeySystemAccess;
    if (typeof requestAccess === 'function') {
      win.Navigator.prototype.requestMediaKeySystemAccess = function (keySystem, configs) {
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
          return win.Promise.reject(new win.DOMException(
            'Unsupported keySystem or supportedConfigurations.', 'NotSupportedError',
          ));
        }
        return requestAccess.call(this, keySystem, kept);
      };
    }
  }`);
}

if (identity) {
  const isAuthHost = (identity.authHosts || []).includes(host);

  if (isAuthHost) {
    // Firefox: real UA string, no Client Hints API, empty vendor. Overriding the getters in
    // the page's own world means Google's "secure browser" check reads Firefox, not Chromium.
    patches.push(`(win) => {
      const def = (name, value) => Object.defineProperty(win.Navigator.prototype, name, {
        get: () => value,
        configurable: true,
        enumerable: true,
      });
      def('userAgent', ${JSON.stringify(identity.firefoxUa)});
      def('userAgentData', undefined);
      def('vendor', '');
    }`);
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
    //
    // The values are parsed in the realm being patched (win.JSON), so a child frame's brand list
    // is that frame's own Array and Objects, as the browser's would be, not ones from its parent.
    patches.push(`(win) => {
      if (typeof win.NavigatorUAData === 'undefined') return;
      const data = (json) => win.JSON.parse(json);
      const brands = win.Object.freeze(data(${JSON.stringify(JSON.stringify(identity.brands || []))})
        .map((b) => win.Object.freeze(b)));
      const platform = ${JSON.stringify(identity.chPlatform)};
      const low = () => data(${JSON.stringify(JSON.stringify({
        brands: identity.brands || [], mobile: false, platform: identity.chPlatform,
      }))});
      // Each answer fresh per call, so a page that edits what it was given edits only its copy.
      const high = {
        architecture: () => ${JSON.stringify(identity.chArch)},
        bitness: () => ${JSON.stringify(identity.chBitness)},
        formFactors: () => data('["Desktop"]'),
        fullVersionList: () => data(${JSON.stringify(JSON.stringify(identity.fullVersionList || []))}),
        model: () => '',
        platformVersion: () => ${JSON.stringify(identity.chPlatformVersion)},
        uaFullVersion: () => ${JSON.stringify(identity.uaFullVersion || '')},
        wow64: () => false,
      };

      const proto = win.NavigatorUAData.prototype;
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
            return win.Promise.reject(new win.TypeError(
              "Failed to execute 'getHighEntropyValues' on 'NavigatorUAData': " +
              'The provided value cannot be converted to a sequence.',
            ));
          }
          const out = low();
          for (const h of wanted) {
            if (Object.prototype.hasOwnProperty.call(high, h)) out[h] = high[h]();
          }
          return win.Promise.resolve(out);
        },
        configurable: true, enumerable: true, writable: true,
      });
      Object.defineProperty(proto, 'toJSON', {
        value: function toJSON() { return low(); },
        configurable: true, enumerable: true, writable: true,
      });
    }`);
  }
}

// The patches go into this frame's own realm only. Script-made same-origin iframes (about:blank, no
// src) are fresh realms the preload never runs in, and they still answer with Electron's own brand
// list. Reaching them would mean wrapping appendChild and every other DOM insertion method on every
// page, plus Function.prototype.toString to hide that — a JS detour on every insert YouTube and
// Netflix make, and far more page-world patching than the disguise is worth. Deliberately not done.
if (patches.length) {
  webFrame.executeJavaScript(`(() => {
    const patches = [${patches.join(',\n')}];
    for (const patch of patches) {
      try { patch(window); } catch (e) {}
    }
  })()`);
}

// The pane's scrollbars, restyled to match the app (the rules and why are SCROLLBAR_RULES in
// views.js). Done here, in this preload's isolated world, rather than injected into the page: the
// two share the DOM, so the style sheet and the scroll listener work the same from either, but a
// marker left in the page's own world is one more thing a site could read to tell this app from
// Chrome. Once per document, which a preload is by nature, so no marker is needed at all.
try {
  const SCROLL_FLAG = '--streamhub-scrollbars=';
  const scrollArg = process.argv.find((a) => a.startsWith(SCROLL_FLAG));
  const scrollbars = scrollArg ? JSON.parse(scrollArg.slice(SCROLL_FLAG.length)) : null;
  if (scrollbars && Array.isArray(scrollbars.rules) && scrollbars.attr) {
    const { attr, rules } = scrollbars;
    const install = () => {
      const root = document.head || document.documentElement;
      if (!root) return;
      const style = document.createElement('style');
      root.appendChild(style);
      if (!style.sheet) return;
      for (const rule of rules) {
        try {
          style.sheet.insertRule(rule, style.sheet.cssRules.length);
        } catch {
          // A rule this engine does not take; the others still stand.
        }
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', install, { once: true });
    } else {
      install();
    }
    // Stamp whatever is scrolling; lift the stamp a beat after the motion stops — see the script
    // form in views.js for why only an unstamped element is written to.
    const stamps = new WeakMap();
    window.addEventListener('scroll', (e) => {
      const el = e.target === document ? document.documentElement : e.target;
      if (!el || el.nodeType !== 1) return;
      if (!el.hasAttribute(attr)) el.setAttribute(attr, '');
      clearTimeout(stamps.get(el));
      stamps.set(el, setTimeout(() => el.removeAttribute(attr), 1000));
    }, { capture: true, passive: true });
  }
} catch {
  // Malformed or missing: the stock scrollbars are no harm.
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
