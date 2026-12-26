// Renders the sidebar and wires it to the main process via the `shell` bridge exposed
// in preload.js. This script never touches the streaming sites themselves. The user's
// list lives in the main process (persisted to their userData); the sidebar just
// reflects the state it is sent and reports user actions back.

const { t, tn, use, restore, translatePage, number } = createTranslator(window.shell.language);
translatePage(); // before anything below fills in the parts of it that change

const listEl = document.getElementById('service-list');
const removedCountEl = document.getElementById('removed-count');
const settingsBtn = document.getElementById('btn-settings');
const fullscreenBtn = document.getElementById('btn-fullscreen');
const gridBtn = document.getElementById('btn-grid');
const gridPanelEl = document.getElementById('grid-panel');
const gridLayoutEl = document.getElementById('grid-layout');
const gridPreviewEl = document.getElementById('grid-preview');
const menuEl = document.getElementById('service-menu');
const menuTitleEl = document.getElementById('menu-title');
const menuAdblockEl = document.getElementById('menu-adblock');
const menuServerEl = document.getElementById('menu-server');
const menuSignoutEl = document.getElementById('menu-signout');
const menuRemoveEl = document.getElementById('menu-remove');
const menuClosePaneEl = document.getElementById('menu-close-pane');
const removedBtn = document.getElementById('btn-removed');
const settingsNoteEl = document.getElementById('settings-update-note');
const paletteStatusEl = document.getElementById('palette-status');

let state = {
  services: [],
  removed: [],
  activeServiceId: null,
  sidebarCollapsed: false,
  gridMode: false,
  gridPanes: [],
};
const edgeStripEl = document.getElementById('edge-strip');
const sidebarEl = document.getElementById('sidebar');

let menuServiceId = null; // the service the context menu is currently open for
let menuWanted = null; // where that menu was asked for, so it can be re-placed when the view resizes
// Whether a service is playing right now. It arrives on its own channel rather than in the state
// payload (see 'playback' in main.js) so that starting or stopping a video does not re-render the
// service list — which would cancel an in-progress drag.
let playing = false;
// Whether the sidebar has slid out of the window, and whether the pointer is currently holding it
// back in. Kept out of `state` because they change on hover and on playback, neither of which is a
// reason to re-render the service list — that would cancel an in-progress drag.
let stowed = false;
// Starts held open: the app opens with the sidebar out and it leaves the first time the pointer
// moves off it, so the gesture is learned by watching it happen once.
let peeking = true;

// The grid panes showing this service, as {paneId, position} — position being the pane's 1-based
// place in the whole grid, which is what the on-screen tiling order is. A service can hold more
// than one, so this returns a list rather than a single index.
function panesFor(serviceId) {
  const panes = state.gridPanes || [];
  return panes
    .map((p, i) => ({ paneId: p.paneId, serviceId: p.serviceId, position: i + 1 }))
    .filter((p) => p.serviceId === serviceId);
}

// Which rows read as "on". In single mode that is the one active service; in grid mode it is
// every service holding at least one pane.
function isSelected(id) {
  return state.gridMode ? panesFor(id).length > 0 : id === state.activeServiceId;
}

// Is the blocker on for this service? Globally on, and not in the excluded list.
function adblockOnFor(id) {
  const ab = state.adblock;
  return Boolean(ab && ab.enabled && !(ab.excluded || []).includes(id));
}

function initial(name) {
  return name.replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase() || '?';
}

// A service's mark: its own logo once one has been learned from its site (icons.js in the main
// process), otherwise its coloured initial. A full-bleed app icon fills the tile; a free-standing
// logo on transparency is set on a dark tile rather than its brand colour, which a red mark on a
// red tile would vanish into.
function paintMark(el, svc) {
  const logo = state.icons && state.icons[svc.id];
  if (logo && logo.data) {
    el.textContent = '';
    el.classList.add('logo');
    el.classList.toggle('logo-full', Boolean(logo.full));
    el.style.background = '';
    el.style.backgroundImage = `url("${logo.data}")`;
    return;
  }
  el.classList.remove('logo', 'logo-full');
  el.style.backgroundImage = '';
  el.style.background = svc.color;
  el.textContent = initial(svc.name);
}

// The service's own colour, handed to the stylesheet as --brand on whatever represents it — a row,
// a tile, a quick-switch entry, the menu opened on it. Anything without one falls back to a neutral
// grey in the stylesheet, and so does a colour that is not a real CSS hex.
function brand(el, svc, prop = '--brand') {
  if (svc && typeof svc.color === 'string' && /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(svc.color)) {
    el.style.setProperty(prop, svc.color);
  } else {
    el.style.removeProperty(prop);
  }
}

// One of the icons drawn in index.html's sprite, as an element. The rows this file builds carry the
// same line icons the static chrome does, so a delete cross here is the same cross as the one on a
// sheet's close button.
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgIcon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

// How many requests the blocker has stopped on THIS service. Only shown once it has actually
// stopped something — a "0" on every row is noise, not information. Painted in place by the stats
// tick too (see refreshShields), so the number keeps up without the row being rebuilt.
function paintShield(shield, svc) {
  const counts = (state.adblock && state.adblock.counts) || {};
  const blocked = counts[svc.id] || 0;
  shield.classList.remove('off');
  shield.textContent = '';
  shield.removeAttribute('title');
  if (adblockOnFor(svc.id) && blocked > 0) {
    shield.textContent = blocked > 999 ? `${Math.floor(blocked / 1000)}k` : String(blocked);
    shield.title = tn('{n} requests blocked on {name}', blocked, { name: svc.name });
  } else if (state.adblock && state.adblock.enabled && !adblockOnFor(svc.id)) {
    // Blocking is on everywhere else but deliberately off here — say so, or the user will
    // wonder why this one service is full of ads.
    shield.textContent = '⊘';
    shield.classList.add('off');
    shield.title = t('Ad blocking is off for {name}', { name: svc.name });
  }
}

// Bring every row's count up to date from the stats tick. In place rather than through
// renderServices: rebuilding the rows every two seconds would restart the playing row's meter.
function refreshShields() {
  for (const li of listEl.children) {
    const svc = state.services.find((s) => s.id === li.dataset.id);
    const shield = li.querySelector('.shield');
    if (svc && shield) paintShield(shield, svc);
  }
}

function makeServiceEl(svc) {
  const li = document.createElement('li');
  li.className = 'service' + (isSelected(svc.id) ? ' active' : '');
  li.dataset.id = svc.id;
  li.draggable = true;
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  // Named outright: in the collapsed rail the label is hidden and the row would read as its initial.
  li.setAttribute('aria-label', svc.name);
  // The keys that do on a focused row what the mouse does with a drag and the cross (see the
  // keydown handler below). Declared rather than put in the tooltip, which is already busy.
  li.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown Delete');
  if (isSelected(svc.id)) li.setAttribute('aria-current', 'true');
  brand(li, svc);
  // The label is dropped in the collapsed rail, which leaves only a coloured initial —
  // and two services can share one (YouTube and YouTube TV both give "Y"). In grid mode,
  // include the occupied pane numbers so tooltips stay informative even in the rail.
  if (state.gridMode) {
    const pos = panesFor(svc.id).map((p) => p.position);
    const params = { name: svc.name, panes: pos.join(', ') };
    if (state.gridFull) {
      li.title = pos.length
        ? t('{name} (pane {panes}) — grid full', params)
        : t('{name} — grid full', params);
    } else {
      li.title = pos.length
        ? t('{name} (pane {panes}) — click to add a pane', params)
        : t('{name} — click to add a pane', params);
    }
  } else {
    li.title = svc.name;
  }

  const icon = document.createElement('span');
  icon.className = 'icon';
  paintMark(icon, svc);

  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = svc.name;

  const shield = document.createElement('span');
  shield.className = 'shield';
  paintShield(shield, svc);

  const del = document.createElement('button');
  del.className = 'del';
  del.title = t('Remove {name}', { name: svc.name });
  del.setAttribute('aria-label', del.title);
  // A mouse affordance only. It sits inside a row that is itself a button, and a control nested in
  // a control is one a screen reader may flatten into the row's name or never reach — so it is not
  // a stop of its own: Delete on the row, or Remove from list in its menu, is the keyboard's way.
  del.tabIndex = -1;
  del.appendChild(svgIcon('close'));
  del.addEventListener('click', (e) => {
    // It only shows itself to a pointer that can hover. A finger landing on it was aiming at the
    // row, so let the row have it; a long press opens the menu, and Remove is in there.
    if (e.pointerType === 'touch') return;
    e.stopPropagation();
    window.shell.removeService(svc.id);
  });

  // Three bars that dance while this row is what is playing, where the blocked count sits. Always
  // built and shown by the stylesheet off body.playing, because playback arrives on its own channel
  // and must not re-render the list (see `playing`, above).
  const eq = document.createElement('span');
  eq.className = 'eq';
  eq.setAttribute('aria-hidden', 'true');
  eq.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));

  li.append(icon, label, eq, shield, del);

  // In grid mode a tiled service shows a numbered badge per pane it occupies, so the sidebar
  // mirrors the on-screen layout even when one service holds several tiles. Clicking a badge
  // closes that one pane; clicking the row itself adds another.
  if (state.gridMode) {
    const panes = panesFor(svc.id);
    const last = panes.length === (state.gridPanes || []).length && panes.length === 1;
    for (const pane of panes) {
      const num = document.createElement('button');
      num.className = 'grid-num';
      num.textContent = String(pane.position);
      // The sole remaining pane cannot be closed — an empty grid would show nothing, and the
      // grid toggle is the way out of the mode. Say so rather than offering a dead button.
      num.disabled = last;
      // Out of the tab order for the same reason as the cross above; the menu's Close its pane is
      // the keyboard's way to it.
      num.tabIndex = -1;
      num.title = last
        ? t('The last pane — turn grid view off to leave it')
        : t('Close pane {n} ({name})', { n: pane.position, name: svc.name });
      num.addEventListener('click', (e) => {
        e.stopPropagation(); // or the row's own handler would add a pane right back
        window.shell.removeGridPane(pane.paneId);
      });
      // Before the delete button, so the badges sit where the shield does rather than past the
      // row's right edge — they are flex items now, not absolutely positioned.
      li.insertBefore(num, del);
    }
  }

  li.addEventListener('click', () => {
    if (state.gridMode) window.shell.addGridPane(svc.id);
    else window.shell.switchService(svc.id);
  });
  li.addEventListener('keydown', (e) => {
    if (e.target !== li) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (state.gridMode) window.shell.addGridPane(svc.id);
      else window.shell.switchService(svc.id);
    } else if (e.key === 'Delete' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      // The cross, from the keyboard. Focus moves to the row that takes this one's place once the
      // list comes back without it (see renderServices).
      e.preventDefault();
      window.shell.removeService(svc.id);
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      // Dragging, for a keyboard: one place up or down. The row keeps the focus through the
      // rebuild, because renderServices puts it back by id rather than by position.
      e.preventDefault();
      const ids = state.services.map((s) => s.id);
      const at = ids.indexOf(svc.id);
      const to = at + (e.key === 'ArrowUp' ? -1 : 1);
      if (at === -1 || to < 0 || to >= ids.length) return;
      [ids[at], ids[to]] = [ids[to], ids[at]];
      window.shell.reorderServices(ids);
    }
  });
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    // The menu key or Shift+F10 on a focused row: put the menu by the row rather than wherever the
    // pointer happens to be resting, and give it the keyboard so the arrows can walk it.
    if (li.matches(':focus-visible')) {
      const box = li.getBoundingClientRect();
      openServiceMenu(svc, box.left + 24, box.bottom, li);
    } else {
      openServiceMenu(svc, e.clientX, e.clientY);
    }
  });
  holdForMenu(li, svc);

  li.addEventListener('dragstart', (e) => {
    // A held finger has already been given the menu.
    if (touched && !menuEl.hidden) {
      e.preventDefault();
      return;
    }
    dragging = true;
    dropped = false;
    holdPeek();
    // Defer so the class lands after the drag image is captured.
    requestAnimationFrame(() => li.classList.add('dragging'));
  });
  li.addEventListener('dragend', () => {
    dragging = false;
    li.classList.remove('dragging');
    // Commit whatever order the DOM ended up in — but only if it was dropped on the list. Esc, or
    // letting go somewhere else, is changing your mind: put the order back as it was.
    if (dropped) {
      const ids = Array.from(listEl.children).map((c) => c.dataset.id);
      window.shell.reorderServices(ids);
    }
    afterDrag();
    releasePeek();
  });

  return li;
}

// During a drag, find the sibling the pointer is currently above.
function afterElement(y) {
  const items = Array.from(listEl.querySelectorAll('.service:not(.dragging)'));
  let closest = { offset: -Infinity, el: null };
  for (const el of items) {
    const box = el.getBoundingClientRect();
    const offset = y - box.top - box.height / 2;
    if (offset < 0 && offset > closest.offset) closest = { offset, el };
  }
  return closest.el;
}

listEl.addEventListener('drop', (e) => {
  e.preventDefault();
  dropped = true;
});

listEl.addEventListener('dragover', (e) => {
  e.preventDefault();
  const dragging = listEl.querySelector('.dragging');
  if (!dragging) return;
  const after = afterElement(e.clientY);
  if (after == null) listEl.appendChild(dragging);
  else listEl.insertBefore(dragging, after);
});

// ---- Grid preview (the panes as they are actually tiled) ----
//
// The panes drawn in the arrangement they really have on screen — the CSS mirrors gridRects() in
// views.js, so what this shows is what the window looks like. A flat strip of chips could say which
// pane came first but never what the screen would look like; this says both.
//
// It is also the only place the tiling order can be edited: the numbered badges on the service rows
// say where a pane is and close it, but a service holding two panes has no way to say "swap those
// two" from its own row. Dragging moves the *pane*, which keeps its own view, so the page a tile is
// showing travels with it — nothing reloads and nothing playing is interrupted.
function renderGridPreview() {
  // Not mid-drag: rebuilding detaches the tile being dragged, and Chromium then never sends its
  // dragend — which would leave `dragging` set and the sidebar unable to stow. Caught up afterwards.
  if (dragging) {
    renderAfterDrag = true;
    return;
  }
  const panes = state.gridPanes || [];
  gridPanelEl.hidden = !state.gridMode;
  if (gridPanelEl.hidden) return;

  // The tiles are rebuilt on every broadcast, and a tile just moved with Alt and an arrow is one
  // of them — note which pane had the keyboard (and where), so it can be handed straight back.
  const had = document.activeElement;
  const focusTile = had && gridPreviewEl.contains(had) ? had.closest('.pane-tile') : null;
  const focusPaneId = focusTile ? focusTile.dataset.paneId : null;
  const focusIndex = focusTile ? Array.from(gridPreviewEl.children).indexOf(focusTile) : -1;

  gridPreviewEl.dataset.layout = state.gridLayout || 'auto';
  gridPreviewEl.replaceChildren();

  panes.forEach((pane, i) => {
    const svc = state.services.find((s) => s.id === pane.serviceId);
    if (!svc) return; // a pane whose service has gone; the main process drops it on next reconcile
    const tile = document.createElement('div');
    tile.className = 'pane-tile';
    tile.dataset.paneId = pane.paneId;
    tile.draggable = true;
    brand(tile, svc);
    tile.title = t('Pane {n}: {name} — drag to move it', { n: i + 1, name: svc.name });
    // Reachable from the keyboard too: Alt and the arrows move it, Delete closes it. Named for a
    // screen reader, which would otherwise hear a number and an initial.
    tile.tabIndex = 0;
    tile.setAttribute('role', 'button');
    tile.setAttribute('aria-label', t('Pane {n}: {name}', { n: i + 1, name: svc.name }));
    tile.setAttribute(
      'aria-keyshortcuts',
      panes.length < 2 ? 'Alt+ArrowLeft Alt+ArrowRight' : 'Alt+ArrowLeft Alt+ArrowRight Delete',
    );

    const num = document.createElement('span');
    num.className = 'pane-tile-num';
    num.textContent = String(i + 1);

    const mark = document.createElement('span');
    mark.className = 'pane-tile-mark';
    paintMark(mark, svc);

    // The last pane cannot be closed — an empty grid would show nothing, and the grid toggle is the
    // way out of the mode. Drop the button rather than offering a dead one.
    const close = document.createElement('button');
    close.className = 'pane-close';
    close.appendChild(svgIcon('close'));
    close.title = t('Close pane {n} ({name})', { n: i + 1, name: svc.name });
    close.setAttribute('aria-label', close.title);
    close.hidden = panes.length < 2;
    close.tabIndex = -1; // inside the tile, which is the stop; Delete on it does the same
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      window.shell.removeGridPane(pane.paneId);
    });

    tile.append(num, mark, close);
    tile.addEventListener('keydown', (e) => {
      if (e.target !== tile || e.ctrlKey || e.metaKey) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && !e.altKey) {
        e.preventDefault();
        if (panes.length >= 2) window.shell.removeGridPane(pane.paneId);
        return;
      }
      if (!e.altKey) return;
      // Earlier or later in the tiling order. Up and Down mean the same as Left and Right: in a
      // stacked layout they are the directions that match the screen, and in the others there is
      // still only one order to move along, so either pair does the obvious thing.
      const back = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
      const fwd = e.key === 'ArrowRight' || e.key === 'ArrowDown';
      if (!back && !fwd) return;
      e.preventDefault();
      const ids = panes.map((p) => p.paneId);
      const to = i + (back ? -1 : 1);
      if (to < 0 || to >= ids.length) return;
      [ids[i], ids[to]] = [ids[to], ids[i]];
      window.shell.reorderGridPanes(ids);
    });
    tile.addEventListener('dragstart', () => {
      dragging = true;
      dropped = false;
      holdPeek();
      // Defer so the class lands after the drag image is captured.
      requestAnimationFrame(() => tile.classList.add('dragging'));
    });
    tile.addEventListener('dragend', () => {
      dragging = false;
      tile.classList.remove('dragging');
      // Commit whatever order the DOM ended up in, if it was dropped on the preview (see the rows).
      if (dropped) {
        const ids = Array.from(gridPreviewEl.children).map((c) => c.dataset.paneId);
        window.shell.reorderGridPanes(ids);
      }
      afterDrag();
      releasePeek();
    });
    gridPreviewEl.appendChild(tile);
  });

  // The arrangement is drawn from this and the layout above, so the preview re-tiles itself the
  // moment either changes. Taken from what actually rendered rather than from the pane count: a
  // pane whose service has gone is skipped, and a template expecting a tile that is not there would
  // lay out around a hole.
  gridPreviewEl.dataset.count = String(gridPreviewEl.children.length);

  // Back to the same pane wherever it has moved to; if it has just been closed, to the one that
  // took its place, so closing several in a row does not mean finding the preview again each time.
  if (focusTile) {
    const tiles = Array.from(gridPreviewEl.children);
    const again =
      tiles.find((t) => t.dataset.paneId === focusPaneId) ||
      tiles[Math.min(focusIndex, tiles.length - 1)];
    if (again) again.focus({ preventScroll: true });
  }
}

// The tiles in reading order, grouped into rows by their top edge. The preview is a real two-
// dimensional arrangement, so finding an insertion point needs both axes — unlike the service list,
// which is a single column and splits on y alone.
function tileRows() {
  const rows = [];
  for (const el of gridPreviewEl.querySelectorAll('.pane-tile:not(.dragging)')) {
    const box = el.getBoundingClientRect();
    const row = rows.find((r) => Math.abs(r.top - box.top) < 4);
    if (row) row.items.push({ el, box });
    else rows.push({ top: box.top, items: [{ el, box }] });
  }
  return rows;
}

// During a drag, the tile the dragged one should be inserted before (null = put it last).
function afterTile(x, y) {
  const rows = tileRows();
  if (!rows.length) return null;
  // Which axis decides "before" has to come from the arrangement, not from the tiles left on
  // screen: dragging one of two side-by-side tiles leaves a single tile behind, which looks exactly
  // like a one-tall stack and would then be split on the wrong axis. Only 'rows' stacks vertically
  // — 'columns' is always a strip, and 'auto' is two columns or a block.
  if ((state.gridLayout || 'auto') === 'rows') {
    for (const { items } of rows) {
      const { el, box } = items[0];
      if (y < box.top + box.height / 2) return el;
    }
    return null;
  }
  for (let i = 0; i < rows.length; i += 1) {
    const { items } = rows[i];
    if (y > items[items.length - 1].box.bottom) continue; // the pointer is below this row entirely
    for (const { el, box } of items) {
      if (x < box.left + box.width / 2) return el;
    }
    // Past the last tile in this row: the next row's first tile is the insertion point.
    const next = rows[i + 1];
    return next ? next.items[0].el : null;
  }
  return null;
}

gridPreviewEl.addEventListener('drop', (e) => {
  e.preventDefault();
  dropped = true;
});

gridPreviewEl.addEventListener('dragover', (e) => {
  e.preventDefault();
  const dragging = gridPreviewEl.querySelector('.dragging');
  if (!dragging) return;
  const after = afterTile(e.clientX, e.clientY);
  if (after == null) gridPreviewEl.appendChild(dragging);
  else gridPreviewEl.insertBefore(dragging, after);
});

// ---- Per-service context menu (right-click a row) ----
// The row a keyboard-opened menu came from, to hand the keyboard back to when it closes. Kept as
// the service's id rather than the element: every state broadcast rebuilds the rows, so the
// element the menu was opened from is usually gone by the time Escape is pressed.
let menuOpenerId = null;

// The row for a service as the list stands now, whichever rebuild drew it.
function rowFor(id) {
  return id ? listEl.querySelector(`.service[data-id="${CSS.escape(id)}"]`) : null;
}

// The menu's items that can be chosen right now, in order.
function menuItems() {
  return Array.from(menuEl.querySelectorAll('.context-item')).filter((b) => !b.hidden && !b.disabled);
}

function closeServiceMenu() {
  // Every click anywhere comes through here (see the window listener below). With no menu up there
  // is nothing to close — and the releasePeek at the end would otherwise stow a sidebar the user
  // has just clicked a button on, 180ms later, with the pointer still sitting on it.
  if (menuEl.hidden) return;
  // Only if the keyboard is still in the menu: a click somewhere else has put focus where it wants.
  const opener = menuEl.contains(document.activeElement) ? rowFor(menuOpenerId) : null;
  menuOpenerId = null;
  menuEl.hidden = true;
  menuServiceId = null;
  menuWanted = null;
  document.body.classList.remove('menu-open');
  syncChromeRegion();
  // The pointer has been off the sidebar the whole time the menu was up; now that it is gone, let
  // the sidebar go the way it would have.
  releasePeek();
  if (opener && opener.isConnected) opener.focus({ preventScroll: true });
}

// A finger held still on a row is the right click it has no button for. Timed here rather than left
// to the contextmenu event, which not every touch setup sends on Linux; where it does arrive as
// well, it only puts the same menu in the same place.
const HOLD_MS = 500;
const HOLD_SLOP = 10;
function holdForMenu(li, svc) {
  let timer = null;
  let from = null;
  let opened = false;
  const cancel = () => clearTimeout(timer);
  li.addEventListener(
    'touchstart',
    (e) => {
      cancel();
      opened = false;
      if (e.touches.length !== 1 || e.target.closest('button')) return;
      from = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      timer = setTimeout(() => {
        opened = true;
        openServiceMenu(svc, from.x, from.y);
      }, HOLD_MS);
    },
    { passive: true },
  );
  li.addEventListener(
    'touchmove',
    (e) => {
      const at = e.touches[0];
      if (from && Math.hypot(at.clientX - from.x, at.clientY - from.y) > HOLD_SLOP) cancel();
    },
    { passive: true },
  );
  li.addEventListener('touchcancel', cancel);
  li.addEventListener('touchend', (e) => {
    cancel();
    // Or the click made of this touch would open the service and close the menu.
    if (opened) e.preventDefault();
  });
}

function openServiceMenu(svc, x, y, opener = null) {
  menuServiceId = svc.id;
  menuTitleEl.textContent = svc.name;
  brand(menuEl, svc);

  const globallyOn = Boolean(state.adblock && state.adblock.enabled);
  const onHere = adblockOnFor(svc.id);
  menuAdblockEl.textContent = onHere ? t('Stop blocking ads here') : t('Block ads here');
  // With the blocker off globally there is nothing to turn on for one service, so say why
  // rather than offer a control that would do nothing.
  menuAdblockEl.disabled = !globallyOn;
  menuAdblockEl.title = globallyOn ? '' : t('Turn the ad blocker on first');

  // Only a self-hosted service has an address the user chose, and so one they can change. Which
  // server it is currently on is worth saying here — it is nowhere else in the UI.
  menuServerEl.hidden = !svc.selfHosted;
  // The setup page shows in the service's own view, so in a full grid a service with no pane has
  // nowhere to show it — and changing the server clears the address first. Say so rather than wipe
  // it for a question that would appear nowhere.
  const noRoom = state.gridMode && state.gridFull && !panesFor(svc.id).length;
  menuServerEl.disabled = noRoom;
  if (noRoom) menuServerEl.title = t('Close a pane first — the grid is full');
  else menuServerEl.title = svc.url ? t('Currently {url}', { url: svc.url }) : '';

  // Grid mode only, on a service that holds a pane. Its last pane is the grid's last pane when
  // nothing else is tiled, and that one stays — the same rule the badges and tiles follow.
  const panes = state.gridMode ? panesFor(svc.id) : [];
  menuClosePaneEl.hidden = !panes.length;
  // Named by number, which is how the badges and the preview tiles name it too.
  menuClosePaneEl.textContent = panes.length
    ? t('Close pane {n}', { n: panes[panes.length - 1].position })
    : t('Close its pane');
  const lastPane = (state.gridPanes || []).length < 2;
  menuClosePaneEl.disabled = lastPane;
  menuClosePaneEl.title = lastPane ? t('The last pane — turn grid view off to leave it') : '';
  menuRemoveEl.textContent = t('Remove {name} from list', { name: svc.name });

  menuEl.hidden = false;
  document.body.classList.add('menu-open');
  menuWanted = { x, y };
  // The menu sits beside the sidebar rather than in it, so moving onto it is leaving the sidebar
  // as far as mouseleave is concerned — and the sidebar used to slide away under a menu that was
  // still open. Hold it until the menu closes; stowSoon also refuses to let go while one is up.
  holdPeek();
  // The chrome is only as wide as the sidebar until it is asked for more, so the menu needs the
  // whole window before it can be placed — a menu wider than the sidebar would otherwise be
  // clamped into it. The request lands a frame or two later, hence the reposition on resize.
  syncChromeRegion();
  positionMenu();
  menuOpenerId = opener ? svc.id : null;
  if (opener) {
    const first = menuItems()[0];
    if (first) first.focus();
  }
}

// Keep the menu on screen when the row is near an edge. Re-run whenever the chrome view's own
// width changes, since that is what `window.innerWidth` is measuring.
function positionMenu() {
  if (!menuWanted) return;
  const { width, height } = menuEl.getBoundingClientRect();
  menuEl.style.left = `${Math.min(menuWanted.x, window.innerWidth - width - 6)}px`;
  menuEl.style.top = `${Math.min(menuWanted.y, window.innerHeight - height - 6)}px`;
}

window.addEventListener('resize', positionMenu);

menuAdblockEl.addEventListener('click', async () => {
  const id = menuServiceId;
  if (!id) return;
  const on = !adblockOnFor(id);
  closeServiceMenu();
  // Nothing to apply from the answer: main broadcasts the new state before it replies, and spreading
  // the reply over the `state` read before the await would put that older state back on screen.
  await window.shell.setServiceAdblock(id, on);
});

menuServerEl.addEventListener('click', () => {
  const id = menuServiceId;
  closeServiceMenu();
  // Switch to it as well as sending it back to its setup page: the page is shown in that
  // service's own view, so asking to change the server from somewhere else would otherwise put
  // the question where it cannot be seen.
  if (!id) return;
  // Disabled in the menu already; checked again here in case the grid filled since it opened.
  if (state.gridMode && state.gridFull && !panesFor(id).length) return;
  window.shell.changeServer(id);
  if (!state.gridMode) window.shell.switchService(id);
  // In a grid the question only shows if the service has a pane to show it in.
  else if (!panesFor(id).length && !state.gridFull) window.shell.addGridPane(id);
});

// The row's cross, for where the cross is not drawn — grid mode and the collapsed rail — and for
// the keyboard everywhere. main.js's remove-service already copes with the service holding panes
// or being the one on screen.
menuRemoveEl.addEventListener('click', () => {
  const id = menuServiceId;
  closeServiceMenu();
  if (id) window.shell.removeService(id);
});

// The numbered badge, likewise: the most recently placed of this service's panes, which is the one
// the badge furthest along the row would have closed.
menuClosePaneEl.addEventListener('click', () => {
  const id = menuServiceId;
  closeServiceMenu();
  const panes = id ? panesFor(id) : [];
  if (panes.length && (state.gridPanes || []).length >= 2) {
    window.shell.removeGridPane(panes[panes.length - 1].paneId);
  }
});

menuSignoutEl.addEventListener('click', () => {
  const id = menuServiceId;
  closeServiceMenu();
  if (id) window.shell.clearServiceData(id); // the main process confirms before wiping
});

// Any click or Escape elsewhere dismisses the menu.
window.addEventListener('click', closeServiceMenu);
window.addEventListener('blur', closeServiceMenu);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    // Innermost first: the menu sits on top of a sheet, and a sheet on top of the sidebar.
    if (!menuEl.hidden) closeServiceMenu();
    else if (paletteOpen) closePalette();
    else if (openSheetName) closeSheet();
    return;
  }

  // Ctrl+K from inside our own chrome. The same chord pressed in a service view belongs to the
  // page, so main.js takes it back there and forwards it — see onOpenPalette in init().
  if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && (e.key || '').toLowerCase() === 'k') {
    e.preventDefault();
    if (paletteOpen) closePalette();
    else openPalette();
    return;
  }

  // The right-click menu walks with the arrows, wrapping at either end; Home and End jump to
  // either end, as a menu's keys do everywhere else.
  if (!menuEl.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) {
    const items = menuItems();
    if (!items.length) return;
    e.preventDefault();
    if (e.key === 'Home') items[0].focus();
    else if (e.key === 'End') items[items.length - 1].focus();
    else {
      const at = items.indexOf(document.activeElement);
      const step = e.key === 'ArrowDown' ? 1 : -1;
      items[(at + step + items.length) % items.length].focus();
    }
    return;
  }
  // Tab out of a menu is leaving it, as it is in any other menu: close it and hand the keyboard
  // back to the row, rather than letting focus wander into the sidebar with the menu still up.
  // A menu opened with the mouse never had the keyboard, so there Tab carries on where it was going.
  if (!menuEl.hidden && e.key === 'Tab') {
    if (menuEl.contains(document.activeElement)) e.preventDefault();
    closeServiceMenu();
    return;
  }

  // A sheet or the quick switch is modal (aria-modal says so to a screen reader), so Tab goes round
  // inside it rather than wandering off into the sidebar hidden behind the scrim.
  if (e.key === 'Tab' && menuEl.hidden && (paletteOpen || openSheetName)) {
    const box = paletteOpen ? paletteEl : sheetEls[openSheetName];
    const focusables = Array.from(
      box.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => !el.disabled && el.getClientRects().length > 0);
    if (focusables.length) {
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const inside = box.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first || document.activeElement === box)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
        e.preventDefault();
        first.focus();
      }
    }
    return;
  }

  if (!paletteOpen) return;
  const matches = paletteMatches();
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    paletteIndex = Math.max(0, Math.min(paletteIndex + 1, matches.length - 1));
    renderPalette();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    paletteIndex = Math.max(paletteIndex - 1, 0);
    renderPalette();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    choosePalette(matches[paletteIndex], e.shiftKey);
  }
});
menuEl.addEventListener('click', (e) => e.stopPropagation());

// The rows are rebuilt from state on every broadcast, which used to throw keyboard focus back to
// the top of the page each time — after every Enter on a row. Note what had focus and put it back.
function renderServices() {
  if (dragging) {
    renderAfterDrag = true; // see renderGridPreview
    return;
  }
  const active = document.activeElement;
  const row = active && listEl.contains(active) ? active.closest('.service') : null;
  const focusId = row ? row.dataset.id : null;
  const focusPart = row && active !== row ? active.className : null;
  const focusIndex = row ? Array.from(listEl.children).indexOf(row) : -1;
  listEl.innerHTML = '';
  for (const svc of state.services) listEl.appendChild(makeServiceEl(svc));
  // Every service removed: an empty sidebar gives no hint that anything can be put back, or added.
  // Says where to go rather than being a control itself — it is not a service, and has no data-id
  // for the drag, focus and shield code that walks these rows to trip over.
  if (!state.services.length) {
    const empty = document.createElement('li');
    empty.className = 'services-empty';
    empty.setAttribute('role', 'note');
    empty.textContent = t(
      'No services. Open Removed below to restore one, or to add a site of your own.',
    );
    listEl.appendChild(empty);
  }
  if (focusId) {
    const rows = Array.from(listEl.children);
    const again = rows.find((c) => c.dataset.id === focusId);
    // The part that had focus may be gone while its row is not — the last badge of a pane just
    // closed — and then the row itself is the place to be, not the top of the list. A row that has
    // gone altogether (removed) hands over to whichever row now stands where it stood.
    const target =
      (again && focusPart && again.querySelector('.' + focusPart.split(' ')[0])) ||
      again ||
      rows[Math.min(focusIndex, rows.length - 1)];
    if (target) target.focus({ preventScroll: true });
  }
}

// A drag has finished, dropped or not: draw what the state now says — the committed order once
// main broadcasts it, or the old order back for a cancelled drag.
function afterDrag() {
  renderAfterDrag = false;
  renderServices();
  renderGridPreview();
}

function setCollapsed(collapsed) {
  document.body.classList.toggle('collapsed', Boolean(collapsed));
  const btn = document.getElementById('btn-collapse');
  const name = collapsed ? t('Show sidebar') : t('Hide sidebar');
  // The key in the tooltip, where a mouse user will find it; the name stays the bare action, and
  // the key is declared to assistive tech by aria-keyshortcuts in index.html.
  btn.title = `${name} (Ctrl+Shift+B)`;
  btn.setAttribute('aria-label', name);
}

// An update is announced here but installed in the settings window, so the sidebar's job is
// only to say that one is waiting: the gear picks up an accent dot and names the version it
// would take you to install.
function renderUpdateBadge() {
  const version = state.updateAvailable;
  settingsBtn.classList.toggle('has-update', Boolean(version));
  settingsBtn.title = version
    ? t('Settings — update to v{version} available', { version })
    : t('Settings');
  // The title above never reaches a screen reader on the expanded sidebar — the visible word
  // "Settings" is the button's name there, and outranks it — so the news rides in the name itself.
  settingsNoteEl.textContent = version
    ? `, ${t('update to v{version} available', { version })}`
    : '';
  // The gear's label is dropped in the collapsed rail, so mark the body too: that lets the
  // rail put the dot on the version instead, rather than leaving the update unmentioned
  // until the sidebar is opened again.
  document.body.classList.toggle('update-available', Boolean(version));
}

// Reflect grid mode on its toolbar button (pressed look) and on the body, which switches the
// sidebar into "pick panes" mode — a hint line, and rows that read as add/remove targets.
function renderGridToggle() {
  const on = Boolean(state.gridMode);
  gridBtn.classList.toggle('active', on);
  gridBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  const gridTitle = on
    ? t('Grid view on — click a service to add a pane, a number to close one')
    : t('Grid view — watch up to 4 at once');
  gridBtn.title = `${gridTitle} (Ctrl+Shift+G)`;
  document.body.classList.toggle('grid-mode', on);
  // With four panes tiled there is nothing more to add, so the rows stop reading as add targets
  // and the hint says why — better than clicks that silently do nothing.
  const full = on && Boolean(state.gridFull);
  document.body.classList.toggle('grid-full', full);
  document.getElementById('grid-hint').textContent = full
    ? t('All four panes are in use. Close one to add another.')
    : t('Click a service to add a pane. Drag a tile, or Alt and the arrows, to move it.');

  // Mark the arrangement in use. With a single pane there is nothing to arrange, so the choice is
  // disabled rather than hidden — it keeps the sidebar from reflowing as panes come and go.
  const only = (state.gridPanes || []).length < 2;
  for (const btn of gridLayoutEl.querySelectorAll('button')) {
    const chosen = btn.dataset.layout === (state.gridLayout || 'auto');
    btn.classList.toggle('active', chosen);
    btn.setAttribute('aria-pressed', chosen ? 'true' : 'false');
    btn.disabled = only;
  }
  gridLayoutEl.title = only ? t('Add a second pane to choose an arrangement') : '';
}

// The chrome sits on the picture now, so its resting state is "away": the sidebar lives off the
// left edge and main.js shrinks the chrome view to the strip, which hands the entire window —
// clicks included — to the page. Reaching for that strip slides it back over the top.
//
// Away all the time rather than only while something is playing. Tying it to playback meant the
// sidebar appeared and disappeared on its own while you were picking something to watch, and it
// still covered the page whenever nothing happened to be playing. One gesture, always the same one,
// is easier to learn than a rule about when the gesture applies.
//
// The on-air signal is separate and stays on the seam — the edge where the chrome stops and the
// picture starts. There is no lamp to show or hide, only a state for styles.css to light that edge
// from, and the strip is that same edge, so it goes on saying "playing" with the sidebar gone.
function renderStow() {
  const away = state.autoHideSidebar !== false;
  if (away !== stowed) {
    stowed = away;
    clearTimeout(peekTimer);
    // Pinned open, nothing is peeking; newly stowed, the sidebar is left out for a few seconds
    // first — long enough to be seen leaving, which is what teaches the gesture without a tooltip
    // explaining it. Reaching for it in the meantime keeps it, as it would at any other time.
    peeking = away;
    document.body.classList.toggle('peeking', peeking);
    if (away) stowSoon(IDLE_STOW_MS);
  }
  document.body.classList.toggle('playing', playing);
  document.body.classList.toggle('stowed', stowed);
  edgeStripEl.hidden = !stowed;
  syncChromeRegion();
}

// How wide each region is, for comparing one against another. The real widths live in main.js;
// these only have to sort. 'full' is whatever the window is, so it beats everything.
const REGION_ORDER = { peek: 0, rail: 1, sidebar: 2, full: 3 };
// Must match the sidebar's transform transition (--ease-move: 260ms) in styles.css, plus a small
// frame margin so the view never shrinks and clips the panel before its slide finishes.
const SLIDE_MS = 270;
// A small overshoot off the sidebar should not slam it shut.
const LEAVE_GRACE_MS = 180;
// How long the sidebar stays out when nobody is holding it there.
//
// Stowing used to depend on the pointer *leaving* the sidebar, which meant it only ever left after
// it had been visited: on launch it slid out and stayed out over the page until you moved onto it
// and off again, which is not a thing anyone thinks to do. Long enough to read the list and pick
// something, short enough that a window you have gone quiet on ends up showing the picture.
const IDLE_STOW_MS = 4000;

// Declared here because chromeRegion() below has to know about them, and it is defined before
// either has anything to say. See the sheet and palette sections further down.
let openSheetName = null;
let paletteOpen = false;
let dragging = false;
let dropped = false; // the drag in progress ended on its own list, rather than being cancelled
let renderAfterDrag = false; // a state broadcast arrived mid-drag and is waiting to be drawn

let region = 'sidebar'; // the chrome-view region main.js was last asked for
let dockInset = 'sidebar'; // …and how much of the window the sidebar itself was holding
let regionTimer = null; // a pending shrink, held until the slide it would clip has finished
// Whether the last thing to touch the chrome was a finger rather than a mouse.
//
// A finger never leaves: after a tap Chromium makes up the mouse events a page might be waiting for,
// so the sidebar sees the pointer arrive, and then nothing — no mouseleave when the next tap lands on
// the page, and :hover stuck on for good. Left to the mouse's rules the sidebar would come out on the
// first tap and never go. So while this is set the sidebar goes by time since the last touch instead.
let touched = false;
let peekTimer = null; // a pending un-peek, cancelled if the pointer comes back

// How much of the window the sidebar itself is occupying — never the whole thing, whatever is
// drawn over the page on top of it. This is what the docked layout insets the page by, so a
// stowed sidebar has to report the strip: reserving its full width for a sidebar that has left is
// what leaves a bare band of window background down the side of the page.
function sidebarRegion() {
  if (stowed && !peeking) return 'peek';
  return state.sidebarCollapsed ? 'rail' : 'sidebar';
}

// Which slice of the window the chrome view needs right now. Anything that has to be drawn over the
// page — a sheet, the palette, a right-click menu — needs the whole window; otherwise the chrome is
// only as wide as the sidebar it is showing. See CHROME_REGIONS in main.js.
function chromeRegion() {
  if (openSheetName || paletteOpen || !menuEl.hidden) return 'full';
  return sidebarRegion();
}

// The chrome view is the room the sidebar is drawn in, so it has to be at least as wide as the
// sidebar for the whole of a slide. Growing can happen at once — the sidebar then slides into the
// room that makes. Shrinking has to wait for the slide to finish, or the view clips the sidebar out
// of existence instead of letting it leave, and the animation is never seen.
function syncChromeRegion() {
  const want = chromeRegion();
  const inset = sidebarRegion();
  clearTimeout(regionTimer);
  if (want === region && inset === dockInset) return;
  const send = () => {
    region = want;
    dockInset = inset;
    // While the chrome covers the whole window, mpv's film is taken off screen so the sheet can be
    // seen (see syncPlayer in main.js); the black behind the sidebar goes with it, so the sheet sits
    // over the page rather than over nothing.
    document.body.classList.toggle('overlay', want === 'full');
    window.shell.setChromeRegion(want, inset);
  };
  if (REGION_ORDER[want] >= REGION_ORDER[region]) {
    send();
    return;
  }
  regionTimer = setTimeout(send, SLIDE_MS);
}

// Reaching for the strip holds the sidebar in; leaving it lets go again, after a moment's grace so
// that clipping the corner on the way past does not slam it shut.
function holdPeek() {
  clearTimeout(peekTimer);
  if (!stowed || peeking) return;
  peeking = true;
  document.body.classList.toggle('peeking', true);
  syncChromeRegion();
}

// The pointer is at the strip or on the sidebar. For a finger that is a moment, not a stay.
function reachPeek() {
  holdPeek();
  if (touched) stowSoon(IDLE_STOW_MS);
}

function setTouched(on) {
  if (touched === on) return;
  touched = on;
  document.body.classList.toggle('touch', on);
}

// Whether something is open over the page that the sidebar belongs with: a sheet, the quick
// switch, a service's menu. While any of them is up the pointer is off the sidebar by design, and
// the sidebar sliding away underneath would leave the panel that came from it hanging in space.
function heldOpen() {
  return Boolean(
    openSheetName || paletteOpen || !menuEl.hidden || dragging || keyboardInSidebar(),
  );
}

// Someone tabbing through the sidebar is using it as surely as a pointer resting on it is. Only
// keyboard focus counts: a mouse click also leaves focus on a row, and that must not pin it out.
function keyboardInSidebar() {
  return Boolean(sidebarEl.querySelector(':focus-visible'));
}

// Let it go, after `delay`. Anything that holds the sidebar in — the pointer arriving, a sheet
// opening — cancels the pending departure by way of holdPeek.
function stowSoon(delay) {
  clearTimeout(peekTimer);
  if (!stowed || !peeking || heldOpen()) return;
  peekTimer = setTimeout(() => {
    // Re-read rather than trusting the moment this was scheduled: a sheet can have opened since.
    if (heldOpen()) return;
    peeking = false;
    document.body.classList.toggle('peeking', false);
    syncChromeRegion();
  }, delay);
}

// Not while the pointer is on the sidebar: a menu or sheet closing there is not the pointer
// leaving, and nothing but a mousemove would cancel a stow the pointer is resting under.
function releasePeek() {
  if (touched) {
    stowSoon(IDLE_STOW_MS);
    return;
  }
  if (sidebarEl.matches(':hover')) return;
  stowSoon(LEAVE_GRACE_MS);
}

// ---- Sheets ----
//
// Settings and the removed list. They were windows of their own until the chrome could cover the
// whole window; the code that renders them is unchanged, it just draws into a panel here and reads
// the state the sidebar already has instead of fetching its own copy.
const scrimEl = document.getElementById('scrim');
const sheetEls = {
  settings: document.getElementById('sheet-settings'),
  removed: document.getElementById('sheet-removed'),
};

let sheetOpener = null; // what had focus when a sheet opened, to hand it back on close
// Whether that focus was the keyboard's. A click focuses the button too, but handing focus back to
// it after a keyed close (Escape, Enter in the add-a-site form) would draw it as :focus-visible —
// the last input was a key — and keyboardInSidebar() would then hold the auto-hide sidebar out
// over the page until the next click. Only someone who reached the button by keyboard wants it back.
let sheetOpenerKeyboard = false;

function openSheet(name) {
  if (!sheetEls[name]) return;
  if (!openSheetName) {
    sheetOpener = document.activeElement;
    sheetOpenerKeyboard = Boolean(
      sheetOpener && sheetOpener.matches && sheetOpener.matches(':focus-visible'),
    );
  }
  // A sheet arriving fresh starts at its top, and with nothing left over from last time: an old
  // "already in the sidebar" under the add-a-site form reads as if the last action had just failed.
  const fresh = openSheetName !== name;
  if (fresh && name === 'removed') setAddSiteStatus('', false);
  if (!menuEl.hidden) closeServiceMenu();
  if (paletteOpen) {
    paletteOpen = false;
    paletteEl.hidden = true;
  }
  openSheetName = name;
  for (const [key, el] of Object.entries(sheetEls)) el.hidden = key !== name;
  scrimEl.hidden = false;
  syncChromeRegion();
  renderSheets();
  // The sheet is over the page, so the pointer is nowhere near the sidebar — without this the
  // sidebar would stow out from under the panel that was opened from it.
  holdPeek();
  // Only once it is displayed — a hidden element has no scroll position to set.
  if (fresh) sheetEls[name].querySelector('.sheet-body')?.scrollTo(0, 0);
  sheetEls[name].focus();
}

function closeSheet() {
  if (!openSheetName) return;
  openSheetName = null;
  for (const el of Object.values(sheetEls)) el.hidden = true;
  if (!paletteOpen) scrimEl.hidden = true;
  syncChromeRegion();
  releasePeek();
  const opener = sheetOpener;
  const openerKeyboard = sheetOpenerKeyboard;
  sheetOpener = null;
  sheetOpenerKeyboard = false;
  // Back to the sidebar control that opened it, if one did. Raised from the app menu or with
  // Ctrl+, from inside a service, nothing here had the keyboard — main.js handed it to the chrome
  // just to open the sheet — and "back" to <body> would leave Space and the arrows going nowhere,
  // in a chrome view that may be down to the edge strip. That keyboard belongs to the page, as it
  // does when the quick switch closes. (An opener that was the quick switch's input is the same
  // case: that input is hidden now.)
  // A mouse-opened sheet gives the keyboard to the page as well (see sheetOpenerKeyboard).
  if (
    openerKeyboard &&
    opener &&
    opener !== document.body &&
    opener.isConnected &&
    sidebarEl.contains(opener)
  ) {
    opener.focus({ preventScroll: true });
  } else if (!paletteOpen && window.shell.focusPage) {
    window.shell.focusPage();
  }
}

// ---- Quick switch ----
//
// Substring match on the service name, in list order. With a dozen services there is nothing for
// fuzzy matching to earn, and "net" landing on Netflix rather than on whatever scores highest is
// what someone typing three letters fast is expecting.
const paletteEl = document.getElementById('palette');
const paletteInputEl = document.getElementById('palette-input');
const paletteListEl = document.getElementById('palette-list');
let paletteIndex = 0;

function paletteMatches() {
  const q = paletteInputEl.value.trim().toLowerCase();
  const all = state.services || [];
  return q ? all.filter((s) => s.name.toLowerCase().includes(q)) : all;
}

// What the quick switch last said aloud, so the same count is not announced again on every
// keystroke that leaves it unchanged — and the timer that waits for typing to settle before it does.
let paletteSaid = '';
let paletteSayTimer = null;

function sayPalette(text) {
  clearTimeout(paletteSayTimer);
  paletteSayTimer = setTimeout(() => {
    if (!paletteOpen || text === paletteSaid) return;
    paletteSaid = text;
    paletteStatusEl.textContent = text;
  }, 350);
}

function renderPalette() {
  const matches = paletteMatches();
  if (paletteIndex >= matches.length) paletteIndex = Math.max(0, matches.length - 1);
  paletteListEl.replaceChildren();
  if (!matches.length) {
    const li = document.createElement('li');
    li.className = 'palette-empty';
    li.setAttribute('role', 'option');
    li.setAttribute('aria-disabled', 'true');
    li.textContent = (state.services || []).length
      ? t('No service by that name.')
      : t('No services in your list — add one back from Removed.');
    paletteListEl.appendChild(li);
    // Nothing for Enter to pick, so nothing for the input to point at.
    paletteInputEl.removeAttribute('aria-activedescendant');
    sayPalette(li.textContent);
    return;
  }
  sayPalette(tn('{n} services', matches.length));
  matches.forEach((svc, i) => {
    const li = document.createElement('li');
    if (i === paletteIndex) li.className = 'on';
    // An option of the listbox the input controls. The keyboard stays in the input the whole time,
    // so the highlighted row is announced through aria-activedescendant rather than by focus.
    li.setAttribute('role', 'option');
    li.id = `palette-opt-${svc.id}`;
    li.setAttribute('aria-selected', i === paletteIndex ? 'true' : 'false');
    if (i === paletteIndex) paletteInputEl.setAttribute('aria-activedescendant', li.id);
    brand(li, svc);

    const icon = document.createElement('span');
    icon.className = 'icon';
    paintMark(icon, svc);

    const label = document.createElement('span');
    label.textContent = svc.name;

    li.append(icon, label);

    // What Enter would do with the highlighted row, said on the row itself as a keycap.
    if (i === paletteIndex) {
      const key = document.createElement('kbd');
      key.setAttribute('aria-hidden', 'true'); // a picture of the key, not part of the name
      key.className = 'go';
      key.textContent = state.gridMode ? (state.gridFull ? t('Full') : `${t('Add')} ↵`) : '↵';
      li.appendChild(key);
    }

    // In grid mode every choice adds a pane rather than switching, so say which panes this service
    // already holds — otherwise a second Enter on the same row looks like it did nothing.
    const panes = state.gridMode ? panesFor(svc.id) : [];
    if (panes.length) {
      const where = document.createElement('span');
      where.className = 'where';
      where.textContent = panes.map((p) => p.position).join(' ');
      where.title = t('Already in pane {panes}', {
        panes: panes.map((p) => p.position).join(', '),
      });
      li.appendChild(where);
    }

    li.addEventListener('click', (e) => choosePalette(svc, e.shiftKey));
    paletteListEl.appendChild(li);
  });
  // The list scrolls past about ten services, and the arrows must not walk the highlight out of
  // sight.
  const on = paletteListEl.querySelector('li.on');
  if (on) on.scrollIntoView({ block: 'nearest' });
}

function openPalette() {
  if (!menuEl.hidden) closeServiceMenu();
  if (openSheetName) {
    openSheetName = null;
    for (const el of Object.values(sheetEls)) el.hidden = true;
  }
  paletteOpen = true;
  paletteIndex = 0;
  paletteInputEl.value = '';
  paletteSaid = '';
  paletteStatusEl.textContent = '';
  paletteEl.hidden = false;
  scrimEl.hidden = false;
  syncChromeRegion();
  renderPalette();
  paletteInputEl.focus();
  // Same reason as a sheet: the pointer is out over the page, and the sidebar must not stow out
  // from under the thing that is using it.
  holdPeek();
}

function closePalette() {
  if (!paletteOpen) return;
  paletteOpen = false;
  paletteEl.hidden = true;
  if (!openSheetName) scrimEl.hidden = true;
  syncChromeRegion();
  releasePeek();
  // The quick switch took the keyboard from the page to open; give it back, to the page that is
  // now showing, so Space and the arrows reach it without a click first.
  if (!openSheetName && window.shell.focusPage) window.shell.focusPage();
}

// Enter switches; Shift+Enter tiles it as another grid pane. In grid mode there is nothing to
// switch to, so every choice adds a pane.
function choosePalette(svc, asPane) {
  if (!svc) return;
  const adding = asPane || state.gridMode;
  if (adding && state.gridFull) return;
  // Switch first, so the page the keyboard is handed back to (in closePalette) is the new one.
  if (adding) window.shell.addGridPane(svc.id);
  else window.shell.switchService(svc.id);
  closePalette();
}

// ---- Settings sheet ----
// Owns no state of its own: it renders what the main process sends and reports changes back over
// the same `shell` bridge, so a change made here shows up in the sidebar at once.
const adblockEl = document.getElementById('chk-adblock');
const adblockSubEl = document.getElementById('adblock-sub');
const adblockExtraEl = document.getElementById('adblock-extra');
const filterAgeEl = document.getElementById('filter-age');
const refreshBtn = document.getElementById('btn-refresh-filters');
const theaterEl = document.getElementById('chk-theater');
const twitchTheaterEl = document.getElementById('chk-twitch-theater');
const crunchyrollTheaterEl = document.getElementById('chk-crunchyroll-theater');
const rumbleTheaterEl = document.getElementById('chk-rumble-theater');
const autoHideEl = document.getElementById('chk-autohide');
const glassEl = document.getElementById('chk-glass');
const mpvEl = document.getElementById('chk-mpv');
const mpvSubEl = document.getElementById('sub-mpv');
const languageEl = document.getElementById('sel-language');
const scaleEl = document.getElementById('sel-scale');
const scaleSubEl = document.getElementById('scale-sub');
const scaleNoteEl = document.getElementById('scale-note');
const hwDecodeEl = document.getElementById('chk-hwdecode');
const hwDecodeSubEl = document.getElementById('sub-hwdecode');
const smoothRowEl = document.getElementById('row-smooth');
const smoothEl = document.getElementById('chk-smooth');
const smoothSubEl = document.getElementById('sub-smooth');
const softwareEl = document.getElementById('chk-software');
const softwareSubEl = document.getElementById('sub-software');
let bootSoftwareRendering = null; // as launched; null until init has asked
let bootHwDecode = null;
let bootSmoothPlayback = null;
const restartExtraEl = document.getElementById('restart-extra');
const restartBtn = document.getElementById('btn-restart');
const trayEl = document.getElementById('chk-tray');
const updateBtn = document.getElementById('btn-update');
const updateTitleEl = document.getElementById('update-title');
const updateSubEl = document.getElementById('update-sub');

// What the engine is built from (adblock.js): the prebuilt EasyList and EasyPrivacy lists, which do
// most of the work, with Brave's experimental list layered on top of them.
//
// With no text, that description, which is what the markup says there.
function setAdblockSub(text, isError) {
  if (text) adblockSubEl.textContent = text;
  else restore(adblockSubEl);
  adblockSubEl.classList.toggle('error', Boolean(isError));
}

function renderAdblockCount(blocked) {
  setAdblockSub(blocked > 0 ? tn('{n} requests blocked', blocked) : '', false);
}

// How stale the rules are, which is the useful question — not the exact timestamp.
function ageText(ms) {
  if (!ms) return t('Age unknown');
  const days = Math.floor((Date.now() - ms) / 86400000);
  if (days <= 0) return t('Updated today');
  return tn('{n} days old', days);
}

// Set while a toggle or refresh is waiting on main. A state broadcast in that wait (a logo learned,
// a reorder) would otherwise render the old state over it — the switch flipping back off under
// "Loading filter lists…" as if it had refused — the same guard updateBusy gives the update button.
let adblockBusy = false;

function renderAdblock(ab) {
  if (!ab || adblockBusy) return;
  adblockEl.checked = ab.enabled;
  if (ab.error) setAdblockSub(t('Filter list unavailable — {error}', { error: ab.error }), true);
  else if (ab.enabled) renderAdblockCount(ab.blocked);
  else setAdblockSub('', false);

  // The filter controls only mean anything once the engine is actually loaded.
  adblockExtraEl.hidden = !ab.enabled || !ab.ready;
  filterAgeEl.textContent = ageText(ab.lastUpdated);
}

// `busy` covers the checking/downloading states, where the button is reporting on itself and must
// not be overwritten by a state broadcast arriving mid-download.
let updateBusy = false;

function renderUpdate() {
  updateTitleEl.textContent = state.version ? `StreamHub v${state.version}` : 'StreamHub';
  if (updateBusy) return;
  const version = state.updateAvailable;
  updateBtn.textContent = version ? t('Update to v{version}', { version }) : t('Check for updates');
  updateBtn.title = version
    ? t('Install StreamHub v{version}', { version })
    : t('Check for updates');
  updateBtn.classList.toggle('has-update', Boolean(version));
  updateSubEl.textContent = version
    ? t('v{version} is available. Installing restarts StreamHub.', { version })
    : t(
        'StreamHub looks for a new version in the background; nothing is downloaded until you say so.',
      );
}

// ---- Removed sheet ----
const sandboxNoteEl = document.getElementById('sandbox-note');
const addSiteFormEl = document.getElementById('add-site');
const addSiteNameEl = document.getElementById('add-site-name');
const addSiteUrlEl = document.getElementById('add-site-url');
const addSiteBtn = document.getElementById('add-site-btn');
const addSiteStatusEl = document.getElementById('add-site-status');

// Adding a site of the user's own. main.js does the reading and the refusing — it is the side that
// knows what is already in the list — so this only hands the two fields over and says what came
// back. On success main has already switched to the new service and broadcast the list with it in;
// all that is left here is to clear the form and get the sheet out of the way of the page.
function setAddSiteStatus(text, isError) {
  addSiteStatusEl.textContent = text;
  addSiteStatusEl.classList.toggle('error', Boolean(isError));
}

// Without the bridge (an older preload) the form would be a button that does nothing, so it is not
// offered at all.
if (typeof window.shell.addService !== 'function') {
  addSiteFormEl.closest('.settings-section').hidden = true;
}

addSiteFormEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (addSiteBtn.disabled || typeof window.shell.addService !== 'function') return;
  const url = addSiteUrlEl.value.trim();
  if (!url) {
    setAddSiteStatus(t('Type the address of the site first.'), true);
    addSiteUrlEl.focus();
    return;
  }
  addSiteBtn.disabled = true;
  setAddSiteStatus(t('Adding…'), false);
  let result = null;
  try {
    result = await window.shell.addService(addSiteNameEl.value.trim(), url);
  } catch {
    result = { ok: false, error: t('The site could not be added.') };
  } finally {
    addSiteBtn.disabled = false;
  }
  if (result && result.ok) {
    addSiteFormEl.reset();
    setAddSiteStatus('', false);
    closeSheet();
    return;
  }
  setAddSiteStatus((result && result.error) || t('The site could not be added.'), true);
  addSiteUrlEl.focus();
});
const removedListEl = document.getElementById('removed-list');
const removedEmptyEl = document.getElementById('removed-empty');

// A site of the user's own can be deleted from here for good, not just left removed: the undo for
// add-a-site, so a mistyped address does not sit in this list for ever, refusing to be added again.
// It takes the site's sign-in with it and cannot be undone, so it is asked twice — the first press
// only arms the button and says what the second will do. Kept out here, by id, because the list is
// rebuilt on every broadcast and an armed button must not quietly disarm under the pointer.
const FORGET_ARM_MS = 4000;
let forgetArmed = null; // { id, until }

function forgetArmedFor(id) {
  return Boolean(forgetArmed && forgetArmed.id === id && Date.now() < forgetArmed.until);
}

function makeForgetBtn(svc) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pill-btn forget-btn';
  const paint = () => {
    const armed = forgetArmedFor(svc.id);
    btn.textContent = armed ? t('Confirm') : t('Delete');
    btn.title = armed
      ? t('Press again to delete {name} and its sign-in for good', { name: svc.name })
      : t('Delete {name} for good. Its sign-in is deleted too.', { name: svc.name });
    btn.setAttribute('aria-label', btn.title);
  };
  paint();
  btn.addEventListener('click', async (e) => {
    // The row behind it is the restore button; this press is not that one.
    e.stopPropagation();
    if (!forgetArmedFor(svc.id)) {
      forgetArmed = { id: svc.id, until: Date.now() + FORGET_ARM_MS };
      paint();
      // Disarms itself if the second press never comes.
      setTimeout(() => {
        if (btn.isConnected) paint();
      }, FORGET_ARM_MS + 50);
      return;
    }
    forgetArmed = null;
    btn.disabled = true;
    let ok = false;
    try {
      ok = await window.shell.forgetService(svc.id);
    } catch {
      ok = false;
    }
    // Gone, the broadcast that follows has already taken the row away. Refused, the row stays.
    if (!ok && btn.isConnected) {
      btn.disabled = false;
      paint();
    }
  });
  return btn;
}

function renderRemoved(removed) {
  // Rebuilt on every broadcast, open or not — so a keyboard on one of these rows would be dropped
  // on <body> by any state change at all, and by every restore. Note where it was to put it back.
  const had = document.activeElement;
  const hadRow = had && removedListEl.contains(had) ? had.closest('.service') : null;
  const hadId = hadRow ? hadRow.dataset.id : null;
  const hadIndex = hadRow ? Array.from(removedListEl.children).indexOf(hadRow) : -1;
  const hadForget = Boolean(hadRow && had.classList.contains('forget-btn'));
  removedListEl.replaceChildren();
  removedEmptyEl.hidden = removed.length > 0;
  // "Click one to add it back" over an empty list is an instruction with nothing to act on.
  document.getElementById('removed-lede').hidden = removed.length === 0;
  for (const svc of removed) {
    const li = document.createElement('li');
    li.className = 'service restorable';
    li.dataset.id = svc.id;
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    brand(li, svc);
    li.title = t('Add {name} back', { name: svc.name });

    const icon = document.createElement('span');
    icon.className = 'icon';
    paintMark(icon, svc);

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = svc.name;

    const plus = document.createElement('span');
    plus.className = 'restore-plus';
    plus.appendChild(svgIcon('plus'));

    // Only a site the user added: the built-in ones are the catalog, removed and restored but never
    // deleted (main refuses anything else as well).
    const custom = typeof svc.id === 'string' && svc.id.startsWith('custom-');
    if (custom) li.append(icon, label, makeForgetBtn(svc), plus);
    else li.append(icon, label, plus);
    li.addEventListener('click', () => window.shell.restoreService(svc.id));
    li.addEventListener('keydown', (e) => {
      // Enter on the Delete button inside the row is that button's, not the row's restore.
      if (e.target !== li) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        window.shell.restoreService(svc.id);
      }
    });
    removedListEl.appendChild(li);
  }

  // The same row if it is still here; the one now standing where it stood if it was just restored,
  // so restoring several in a row is Enter, Enter, Enter; and the sheet's close button once the
  // list has emptied, which is still inside the sheet rather than out behind the scrim.
  if (hadRow) {
    const rows = Array.from(removedListEl.children);
    const same = rows.find((r) => r.dataset.id === hadId);
    const target =
      (same && hadForget && same.querySelector('.forget-btn')) ||
      same ||
      rows[Math.min(hadIndex, rows.length - 1)] ||
      sheetEls.removed.querySelector('.sheet-close') ||
      sheetEls.removed;
    target.focus({ preventScroll: true });
  }
}

// The line under a switch that only counts at the next start: what the switch is for, until it no
// longer matches what is running.
function paintLaunchSub(el, changed) {
  if (changed) el.textContent = t('Restart StreamHub for this to take effect');
  else restore(el);
}

function renderLanguage() {
  const choices = { auto: t('Automatic (system language)'), ...state.languages };
  languageEl.replaceChildren(
    ...Object.entries(choices).map(([value, name]) => new Option(name, value)),
  );
  languageEl.value = state.language || 'auto';
}

// Both sheets, rendered from the state the sidebar already has. Cheap enough to do on every
// broadcast whether they are open or not, which keeps them from having to be woken up.
function renderSheets() {
  renderAdblock(state.adblock);
  theaterEl.checked = Boolean(state.enhance && state.enhance.theater);
  twitchTheaterEl.checked = Boolean(state.enhance && state.enhance.twitchTheater);
  crunchyrollTheaterEl.checked = Boolean(state.enhance && state.enhance.crunchyrollTheater);
  rumbleTheaterEl.checked = Boolean(state.enhance && state.enhance.rumbleTheater);
  autoHideEl.checked = state.autoHideSidebar !== false;
  glassEl.checked = state.glassSidebar !== false;
  // With no mpv on the machine there is nothing to switch on: say so in place of the
  // explanation rather than offering a tick that would quietly do nothing.
  const hasMpv = state.mpvAvailable === true;
  mpvEl.checked = hasMpv && state.mpvPlayback !== false;
  mpvEl.disabled = !hasMpv;
  if (hasMpv) restore(mpvSubEl);
  else {
    mpvSubEl.textContent = t(
      'mpv is not installed — Jellyfin plays in the browser player until it is',
    );
  }
  trayEl.checked = state.minimizeToTray === true;
  renderLanguage();
  renderDisplayScale();
  hwDecodeEl.checked = state.hwDecode !== false;
  if (bootHwDecode !== null) paintLaunchSub(hwDecodeSubEl, hwDecodeEl.checked !== bootHwDecode);
  // Only offered where it does anything: under XWayland. Anywhere else it would be a switch that
  // silently changes nothing.
  smoothRowEl.hidden = state.smoothPlaybackApplies !== true;
  smoothEl.checked = state.smoothPlayback !== false;
  if (bootSmoothPlayback !== null) paintLaunchSub(smoothSubEl, smoothEl.checked !== bootSmoothPlayback);
  softwareEl.checked = state.softwareRendering === true;
  if (bootSoftwareRendering !== null) paintLaunchSub(softwareSubEl, softwareEl.checked !== bootSoftwareRendering);
  // Both tune the graphics card's path, so without it there is nothing for them to do.
  hwDecodeEl.disabled = softwareEl.checked;
  smoothEl.disabled = softwareEl.checked;
  // The way to do what those lines ask, offered only while one of them is asking it — and only if
  // the main process has the means (restartApp in preload.js). The smooth switch only counts where
  // its row is shown at all.
  const pending =
    (bootSoftwareRendering !== null && softwareEl.checked !== bootSoftwareRendering) ||
    (bootHwDecode !== null && hwDecodeEl.checked !== bootHwDecode) ||
    (bootSmoothPlayback !== null && !smoothRowEl.hidden && smoothEl.checked !== bootSmoothPlayback);
  restartExtraEl.hidden = !pending || typeof window.shell.restartApp !== 'function';
  renderUpdate();
  renderRemoved(state.removed || []);
  // Running without the OS sandbox (see sandboxOff in main.js): a standing note, not a dialog.
  sandboxNoteEl.hidden = state.sandboxOff !== true;
}

// The size picker, and a line saying what the app is actually being drawn at. "Auto" on its own
// says nothing; "Auto — 150%, from the monitor" says both that it worked and what it found.
const percent = (scale) => `${Math.round(scale * 100)}%`;

function renderDisplayScale() {
  const choices = state.displayScaleChoices || [1, 1.25, 1.5, 1.75, 2];
  const chosen = state.displayScale === 'auto' || state.displayScale === undefined
    ? 'auto'
    : String(state.displayScale);
  // Rebuilt only when the choices change; the list is the same every time, so in practice once.
  const want = ['auto', ...choices.map(String)];
  const have = Array.from(scaleEl.options).map((o) => o.value);
  if (want.join() !== have.join()) {
    scaleEl.replaceChildren();
    for (const value of want) {
      const opt = document.createElement('option');
      opt.value = value;
      if (value !== 'auto') opt.textContent = percent(Number(value));
      scaleEl.appendChild(opt);
    }
  }
  scaleEl.options[0].textContent = t('Auto');
  scaleEl.value = want.includes(chosen) ? chosen : 'auto';

  const info = state.displayScaleInfo || {};
  const at = Number.isFinite(info.scale) ? percent(info.scale) : null;
  if (chosen === 'auto') {
    if (info.source === 'monitor') {
      scaleSubEl.textContent = info.monitor
        ? t('{scale}, from {monitor}', { scale: at, monitor: info.monitor })
        : t('{scale}, from the monitor', { scale: at });
    } else if (info.detectable) {
      scaleSubEl.textContent = t(
        "{scale} — the monitor's scale could not be read, so this is the system's",
        { scale: at },
      );
    } else {
      scaleSubEl.textContent = t('{scale}, as the system reports it', { scale: at });
    }
  } else {
    scaleSubEl.textContent = t('Fixed at {scale}', { scale: percent(Number(chosen)) });
  }
  // The long explanation is for a desktop where Auto can read the monitor. Anywhere else it
  // would be describing a feature that is not doing anything.
  scaleNoteEl.textContent = info.detectable
    ? t(
        'Auto asks the desktop what scale the monitor is set to and follows the window from one ' +
          'monitor to the next. Pick a fixed size if you would rather have the app larger or ' +
          'smaller than the desktop thinks.',
      )
    : t(
        'Auto uses the scale the system reports. Pick a fixed size if that comes out wrong on ' +
          'this monitor, or if you would rather have the app larger or smaller.',
      );
}

function applyState(next) {
  // The quick switch reads the service list, so a broadcast while it is open changes what is in it.
  // Keep the highlight on the same service rather than the same row number, or Enter would pick
  // whatever moved into that row.
  const aimed = paletteOpen ? paletteMatches()[paletteIndex] : null;
  state = next;
  if (paletteOpen) {
    const at = aimed ? paletteMatches().findIndex((s) => s.id === aimed.id) : -1;
    paletteIndex = Math.max(0, at);
    renderPalette();
  }
  renderServices();
  renderSheets();
  removedCountEl.textContent = String(state.removed.length);
  // Named outright: in the collapsed rail the button is only its icon. The count is in the name
  // too, since the number beside the word is one of the things the rail drops.
  removedBtn.setAttribute(
    'aria-label',
    state.removed.length
      ? t('Removed services ({n})', { n: number(state.removed.length) })
      : t('Removed services'),
  );
  setCollapsed(state.sidebarCollapsed);
  document.body.classList.toggle('docked', state.glassSidebar === false);
  const fs = state.fullscreen === true;
  fullscreenBtn.classList.toggle('active', fs);
  fullscreenBtn.setAttribute('aria-pressed', fs ? 'true' : 'false');
  fullscreenBtn.title = `${fs ? t('Exit fullscreen') : t('Fullscreen')} (F11)`;
  fullscreenBtn.setAttribute('aria-label', fs ? t('Exit fullscreen') : t('Fullscreen'));
  renderUpdateBadge();
  renderGridToggle();
  renderGridPreview();
  if (state.version) document.getElementById('app-version').textContent = `v${state.version}`;
  // The colour of what is on, as --onair on the body. In grid mode there is no one service in
  // front, so it falls back to the stylesheet's neutral.
  brand(
    document.body,
    state.gridMode ? null : (state.services || []).find((s) => s.id === state.activeServiceId),
    '--onair',
  );
  // Last, because it asks for the chrome region that all of the above has just settled.
  renderStow();
}

async function init() {
  // Not `initial` — that name is already the icon-letter helper above.
  const boot = await window.shell.getConfig();
  // What the process was launched with, as main remembers it — not this page's first state, which
  // after the sidebar's renderer is reloaded is the already-changed setting, and the restart prompt
  // would vanish with the change still unapplied. An older main without launchFlags: the old way.
  const launch = boot.launchFlags && typeof boot.launchFlags === 'object' ? boot.launchFlags : boot;
  bootHwDecode = launch.hwDecode !== false;
  bootSmoothPlayback = launch.smoothPlayback !== false;
  bootSoftwareRendering = launch.softwareRendering === true;
  playing = Boolean(boot.playing);
  document.body.classList.toggle('mpv', Boolean(boot.playerActive));
  applyState(boot);

  // Reopen whatever was being watched last, so the app comes back where it was left rather
  // than always on the first service. Falls back to the first if that service is gone. Skipped
  // when a grid was restored — the main process is already showing it.
  if (!state.gridMode && !state.activeServiceId && state.services.length) {
    const last = state.services.find((s) => s.id === state.lastServiceId);
    window.shell.switchService((last || state.services[0]).id);
  }

  removedBtn.addEventListener('click', () => {
    if (openSheetName === 'removed') closeSheet();
    else openSheet('removed');
  });
  settingsBtn.addEventListener('click', () => {
    if (openSheetName === 'settings') closeSheet();
    else openSheet('settings');
  });
  scrimEl.addEventListener('click', () => {
    closePalette();
    closeSheet();
  });
  for (const btn of document.querySelectorAll('[data-close-sheet]')) {
    btn.addEventListener('click', closeSheet);
  }
  // A click inside a sheet is not a click past it. Without this the window-level handler that
  // dismisses the context menu would take the sheet down with it.
  for (const el of Object.values(sheetEls)) el.addEventListener('click', (e) => e.stopPropagation());
  // Ctrl+, and Ctrl+K pressed anywhere but here — the app menu, or inside a service view, where
  // the page owns the keystroke until main.js takes it back.
  window.shell.onOpenSheet((name) => openSheet(name));
  // Ctrl+Shift+B from the app menu with the sidebar stowed: main has handed this view the keyboard
  // and wants the sidebar out. A row with keyboard focus is what keeps it out (keyboardInSidebar),
  // so the active service's row takes it — or the first row, in a grid or with nothing active.
  if (window.shell.onRevealSidebar) {
    window.shell.onRevealSidebar(() => {
      holdPeek();
      const rows = Array.from(listEl.querySelectorAll('.service[tabindex]'));
      const row =
        (!state.gridMode && rows.find((r) => r.dataset.id === state.activeServiceId)) || rows[0];
      // focusVisible, because the last input this page saw may well have been a click on a row,
      // and Chromium then draws a scripted focus as a mouse one — no ring, and keyboardInSidebar()
      // not holding the sidebar out for the keyboard that is about to use it.
      if (row) row.focus({ focusVisible: true });
      // Nothing to focus (every service removed): nothing holds it out, so let it go as usual.
      else releasePeek();
    });
  }
  window.shell.onOpenPalette(() => {
    if (paletteOpen) closePalette();
    else openPalette();
  });
  paletteEl.addEventListener('click', (e) => e.stopPropagation());
  paletteInputEl.addEventListener('input', () => {
    paletteIndex = 0;
    renderPalette();
  });

  // Toggling reloads every open service, and turning it on the first time may have to fetch the
  // filter list — so disable the box until the main process reports back, and render whatever
  // state it actually reached (which is "off" if the fetch failed).
  adblockEl.addEventListener('change', async () => {
    const wanted = adblockEl.checked;
    adblockEl.disabled = true;
    setAdblockSub(wanted ? t('Loading filter lists…') : '', false);
    adblockBusy = true;
    let ab;
    try {
      ab = await window.shell.setAdblock(wanted);
    } catch {
      // The main process could not answer: show what the last state said rather than the tick the
      // user asked for, which may not be true.
      ab = state.adblock;
    } finally {
      adblockBusy = false;
      adblockEl.disabled = false;
    }
    // Outside the try, so the flag is down by the time it renders.
    renderAdblock(ab);
  });

  // Not over an error: "Filter list unavailable" is the thing to read until the state says
  // otherwise, and a tick of the counter would quietly replace it.
  window.shell.onAdblockStats(({ blocked, counts }) => {
    if (state.adblock && counts) {
      state.adblock = { ...state.adblock, blocked, counts };
      refreshShields();
    }
    if (!adblockBusy && adblockEl.checked && !adblockSubEl.classList.contains('error')) {
      renderAdblockCount(blocked);
    }
  });

  // Pull fresh filter lists on demand. Rebuilding the engine reloads every open service, so report
  // progress on the button rather than appearing to do nothing for a few seconds.
  refreshBtn.addEventListener('click', async () => {
    refreshBtn.disabled = true;
    refreshBtn.textContent = t('Updating…');
    adblockBusy = true;
    let ab;
    try {
      ab = await window.shell.refreshFilters();
    } catch {
      ab = state.adblock;
    } finally {
      adblockBusy = false;
      refreshBtn.disabled = false;
      restore(refreshBtn);
    }
    renderAdblock(ab);
  });

  // Applied in place by the injected controller, so there is nothing to wait for and no reload to
  // sit through — unlike the ad blocker above.
  theaterEl.addEventListener('change', () => window.shell.setEnhance('theater', theaterEl.checked));
  twitchTheaterEl.addEventListener('change', () =>
    window.shell.setEnhance('twitchTheater', twitchTheaterEl.checked),
  );
  crunchyrollTheaterEl.addEventListener('change', () =>
    window.shell.setEnhance('crunchyrollTheater', crunchyrollTheaterEl.checked),
  );
  rumbleTheaterEl.addEventListener('change', () =>
    window.shell.setEnhance('rumbleTheater', rumbleTheaterEl.checked),
  );
  autoHideEl.addEventListener('change', () => window.shell.setAutoHideSidebar(autoHideEl.checked));
  glassEl.addEventListener('change', () => window.shell.setGlassSidebar(glassEl.checked));
  mpvEl.addEventListener('change', () => window.shell.setMpvPlayback(mpvEl.checked));
  trayEl.addEventListener('change', () => window.shell.setTray(trayEl.checked));
  languageEl.addEventListener('change', () => window.shell.setLanguage(languageEl.value));
  scaleEl.addEventListener('change', () => {
    const value = scaleEl.value === 'auto' ? 'auto' : Number(scaleEl.value);
    window.shell.setDisplayScale(value);
  });
  // A launch flag, so nothing changes until the next start — say so on the row itself, where the
  // tick was just made, rather than leaving it looking like it did nothing.
  hwDecodeEl.addEventListener('change', () => window.shell.setHwDecode(hwDecodeEl.checked));
  softwareEl.addEventListener('change', () =>
    window.shell.setSoftwareRendering(softwareEl.checked),
  );
  // Quits and starts again on the main process's side, past keep-running-in-tray: the user has
  // asked for a restart, not for the window to go to the tray.
  restartBtn.addEventListener('click', () => {
    if (typeof window.shell.restartApp !== 'function') return;
    restartBtn.disabled = true;
    restartBtn.textContent = t('Restarting…');
    window.shell.restartApp();
  });
  smoothEl.addEventListener('change', () => window.shell.setSmoothPlayback(smoothEl.checked));

  // Downloading the new build takes a while (the AppImage is ~130MB), so report progress on the
  // button rather than leaving it sitting on "Checking…".
  // null is the download ending (done or failed), not a new check starting: the restart prompt or
  // the error is up by then, so the button says the download is over rather than "Checking…".
  // A number while downloading, 'done' once the download is complete, and null when it failed —
  // which leaves the label for renderUpdate to settle, rather than claiming anything.
  window.shell.onUpdateProgress((percent) => {
    if (percent === 'done') updateBtn.textContent = t('Downloaded');
    else if (typeof percent === 'number') updateBtn.textContent = t('Downloading {n}%', { n: percent });
  });

  updateBtn.addEventListener('click', () => {
    updateBtn.disabled = true;
    updateBtn.textContent = t('Checking…');
    updateBtn.classList.remove('has-update'); // stop pulsing the moment it is acted on
    updateBusy = true;
    Promise.resolve(window.shell.checkForUpdates()).finally(() => {
      updateBtn.disabled = false;
      updateBusy = false;
      // The main process has since told us whether an update is really there, so let the button
      // settle back to whatever the truth now is.
      renderUpdate();
    });
  });

  document
    .getElementById('btn-collapse')
    .addEventListener('click', () => window.shell.toggleSidebar());
  document.getElementById('btn-back').addEventListener('click', () => window.shell.back());
  document.getElementById('btn-reload').addEventListener('click', () => window.shell.reload());
  gridBtn.addEventListener('click', () => window.shell.toggleGrid());
  gridLayoutEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-layout]');
    if (btn && !btn.disabled) window.shell.setGridLayout(btn.dataset.layout);
  });
  document
    .getElementById('btn-fullscreen')
    .addEventListener('click', () => window.shell.toggleFullscreen());

  // Playback rides its own channel rather than the state payload, so the sidebar can stow and
  // return without re-rendering the service list under an in-progress drag.
  window.shell.onPlayback((on) => {
    playing = on;
    renderStow();
  });
  window.shell.onPlayerActive((on) => document.body.classList.toggle('mpv', Boolean(on)));

  // Reaching for the strip holds the sidebar in; leaving it lets go. Entering the sidebar itself
  // counts as reaching too — the strip sits underneath it, so a pointer that arrives while the
  // sidebar is already sliding in would otherwise never cross the strip at all.
  edgeStripEl.addEventListener('mouseenter', reachPeek);
  sidebarEl.addEventListener('mouseenter', reachPeek);
  sidebarEl.addEventListener('mouseleave', releasePeek);
  // Movement over the sidebar counts as holding it too, which matters for the timed stow: a
  // pointer already sitting on the sidebar when it appeared never sent an enter event, and it
  // would otherwise slide out from under someone who is reading it.
  sidebarEl.addEventListener('mousemove', reachPeek);
  // Told apart by pointer events, which name the device; the mouse events made up after a tap have
  // no pointer event of their own, so they cannot be mistaken for a mouse coming back.
  for (const type of ['pointerover', 'pointermove', 'pointerdown']) {
    document.addEventListener(type, (e) => setTouched(e.pointerType === 'touch'), true);
  }
  // Each touch starts the wait over, scrolling the list included (which ends in a pointercancel).
  for (const type of ['pointerdown', 'pointerup', 'pointercancel']) {
    sidebarEl.addEventListener(type, (e) => {
      if (e.pointerType === 'touch') reachPeek();
    });
  }
  // The strip answers when the finger lifts, whether it tapped or swiped. Cancelling the touch is
  // the important half: the click Chromium would make of it lands wherever the finger was, and by
  // then that is a row of the sidebar that has just come out — opening it would switch service.
  edgeStripEl.addEventListener(
    'touchend',
    (e) => {
      e.preventDefault();
      reachPeek();
    },
    { passive: false },
  );
  // A tap on the page, or a service picked by touch, takes the keyboard from the chrome: done here.
  // Not in the grid, where one pick is usually followed by another.
  window.addEventListener('blur', () => {
    if (touched && !state.gridMode) stowSoon(LEAVE_GRACE_MS);
  });
  // And the keyboard: Tab into a stowed sidebar brings it out, rather than walking through
  // controls translated off the edge of the window. Leaving it with the keyboard lets it go.
  sidebarEl.addEventListener('focusin', (e) => {
    if (e.target.matches(':focus-visible')) holdPeek();
  });
  sidebarEl.addEventListener('focusout', (e) => {
    if (!sidebarEl.contains(e.relatedTarget)) setTimeout(releasePeek, 0);
  });

  window.shell.onState((next) => applyState(next));
  // Another language, at once: the markup's words first, then everything drawn from the state.
  window.shell.onLanguage((language) => {
    use(language);
    translatePage();
    applyState(state);
  });
}

// Scrollbars sleep until used (see styles.css): whatever is scrolling gets stamped, and the stamp
// is lifted a beat after the motion stops. One capture-phase listener covers every scroller the
// chrome has or grows — scroll events don't bubble, but they do capture. An attribute rather than
// a class, so nothing that rewrites className can knock it off mid-scroll.
const scrollStamps = new WeakMap();
window.addEventListener(
  'scroll',
  (e) => {
    const el = e.target === document ? document.documentElement : e.target;
    if (!el || el.nodeType !== 1) return;
    // Only stamp what is not already stamped: re-writing the attribute on every scroll event
    // invalidates that element's style each time, for an attribute that already says what it is
    // about to say. Restarting the timer is what keeps the thumb awake while the motion lasts.
    if (!el.hasAttribute('data-streamhub-scrolling')) {
      el.setAttribute('data-streamhub-scrolling', '');
    }
    clearTimeout(scrollStamps.get(el));
    scrollStamps.set(el, setTimeout(() => el.removeAttribute('data-streamhub-scrolling'), 1000));
  },
  { capture: true, passive: true },
);

init();
