const { contextBridge, ipcRenderer } = require('electron');

// Minimal, safe bridge exposed to the sidebar UI only (not to the streaming sites).
contextBridge.exposeInMainWorld('shell', {
  // The language to speak and its strings, { lang, dir, strings }. Asked for synchronously, once,
  // while the page loads: anything later would show it in English first.
  language: ipcRenderer.sendSync('ui-language'),
  setLanguage: (value) => ipcRenderer.invoke('set-language', value),
  onLanguage: (cb) => ipcRenderer.on('language', (_e, language) => cb(language)),
  getConfig: () => ipcRenderer.invoke('get-config'),
  switchService: (id) => ipcRenderer.send('switch-service', id),
  // Multi-view grid: toggle the mode, and (while on) add a pane for a service or close one by
  // pane id. Adding is per click, so the same service can be tiled into several panes at once.
  toggleGrid: () => ipcRenderer.send('toggle-grid'),
  addGridPane: (serviceId) => ipcRenderer.send('add-grid-pane', serviceId),
  removeGridPane: (paneId) => ipcRenderer.send('remove-grid-pane', paneId),
  // Move panes around the grid: the pane ids in their new tiling order.
  reorderGridPanes: (paneIds) => ipcRenderer.send('reorder-grid-panes', paneIds),
  // How the panes are arranged: 'auto' (packed), 'rows' (stacked) or 'columns' (side by side).
  setGridLayout: (layout) => ipcRenderer.send('set-grid-layout', layout),
  // Service-list management (drag reorder, remove, restore).
  reorderServices: (orderedIds) => ipcRenderer.send('reorder-services', orderedIds),
  removeService: (id) => ipcRenderer.send('remove-service', id),
  restoreService: (id) => ipcRenderer.send('restore-service', id),
  // Delete a removed site of the user's own for good, its sign-in with it. Built-in services cannot
  // be forgotten, only removed. Resolves true once it is gone, false if main would not.
  forgetService: (id) => ipcRenderer.invoke('forget-service', id),
  // A site of the user's own. Resolves to {ok: true, id} once it is in the sidebar (main has
  // already switched to it), or {ok: false, error} with a sentence fit to show as it is.
  addService: (name, url) => ipcRenderer.invoke('add-service', name, url),
  // Self-hosted services only (Jellyfin): forget the server address and go back to the setup
  // page that asks for one. The login is left alone.
  changeServer: (id) => ipcRenderer.send('change-server', id),
  toggleSidebar: () => ipcRenderer.send('toggle-sidebar'),
  // Which slice of the window the chrome view occupies: 'peek' | 'rail' | 'sidebar' | 'full'.
  // A native view eats mouse events across its whole rect, so the chrome is only ever as wide as
  // the part of it that is meant to be clickable. `inset` is the same measure minus the overlays —
  // how much the sidebar itself is holding — which is what the docked layout insets the page by.
  setChromeRegion: (region, inset) => ipcRenderer.send('set-chrome-region', region, inset),
  toggleFullscreen: () => ipcRenderer.send('toggle-fullscreen'),
  reload: () => ipcRenderer.send('reload-active'),
  focusPage: () => ipcRenderer.send('focus-page'),
  back: () => ipcRenderer.send('go-back'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  // Quit and start again, for the settings that only take effect at launch.
  restartApp: () => ipcRenderer.invoke('restart-app'),
  // Resolves to the blocker's real state, which is not always the one that was asked for
  // (turning it on can fail if the filter engine cannot be fetched).
  setAdblock: (on) => ipcRenderer.invoke('set-adblock', on),
  // Per-service: turn blocking off for one site without losing it everywhere else.
  setServiceAdblock: (id, on) => ipcRenderer.invoke('set-service-adblock', id, on),
  // Wipes one service's cookies/storage/cache. Confirmed in the main process first.
  clearServiceData: (id) => ipcRenderer.invoke('clear-service-data', id),
  refreshFilters: () => ipcRenderer.invoke('refresh-filters'),
  // Per-site cosmetic enhancements (see enhance.js), one key at a time.
  setEnhance: (key, on) => ipcRenderer.invoke('set-enhance', key, on),
  setTray: (on) => ipcRenderer.invoke('set-tray', on),
  // Whether the sidebar slides out of the window while something is playing.
  setAutoHideSidebar: (on) => ipcRenderer.invoke('set-auto-hide-sidebar', on),
  // Whether the sidebar is tinted glass over the page, or docked opaque beside it.
  setGlassSidebar: (on) => ipcRenderer.invoke('set-glass-sidebar', on),
  setMpvPlayback: (on) => ipcRenderer.invoke('set-mpv-playback', on),
  // How large the app is drawn: 'auto' (follow the monitor) or a fixed factor. Applied at once.
  setDisplayScale: (value) => ipcRenderer.invoke('set-display-scale', value),
  // Decode video on the GPU. A launch flag, so it takes effect on the next start.
  setHwDecode: (on) => ipcRenderer.invoke('set-hw-decode', on),
  // Draw without the graphics card at all. Also a launch flag.
  setSoftwareRendering: (on) => ipcRenderer.invoke('set-software-rendering', on),
  // Stop waiting on XWayland's vsync. Also a launch flag.
  setSmoothPlayback: (on) => ipcRenderer.invoke('set-smooth-playback', on),
  // Ctrl+, from the app menu and Ctrl+K from inside a service view: both are keystrokes the
  // renderer could never have seen for itself, forwarded by the main process.
  onOpenSheet: (cb) => ipcRenderer.on('open-sheet', (_e, name) => cb(name)),
  onOpenPalette: (cb) => ipcRenderer.on('open-palette', () => cb()),
  // Ctrl+Shift+B from the app menu while the auto-hide sidebar is stowed: main has just given this
  // view the keyboard, and the sidebar comes out to meet it.
  onRevealSidebar: (cb) => ipcRenderer.on('reveal-sidebar', () => cb()),
  // Running count of blocked requests, pushed every couple of seconds while blocking is on.
  onAdblockStats: (cb) => ipcRenderer.on('adblock-stats', (_e, stats) => cb(stats)),
  // Download percentage while an update is being fetched; null when it finishes or fails.
  onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (_e, percent) => cb(percent)),
  // Whether anything is playing. Its own channel rather than the state payload, so the sidebar
  // can dim and lift without re-rendering the service list mid-drag.
  onPlayback: (cb) => ipcRenderer.on('playback', (_e, playing) => cb(playing)),
  // Whether mpv is showing a film beside the sidebar. The chrome cannot be seen through to it, so
  // the sidebar's edge is drawn on black instead of over the page.
  onPlayerActive: (cb) => ipcRenderer.on('player-active', (_e, on) => cb(on)),
  onState: (cb) => ipcRenderer.on('state', (_e, state) => cb(state)),
});
