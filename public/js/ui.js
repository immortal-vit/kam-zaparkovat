// Vykreslování panelu, stavové karty, seznamu, bannerů, oznámení a vysouvacího panelu.
// Žádná logika protokolu – jen DOM.
import { config } from './config.js';
import {
  escapeHtml, formatAge, formatDistance, formatMinutes, formatPercent, probabilityClass,
} from './format.js';

const $ = (sel) => document.querySelector(sel);
const icon = (name) => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;

const els = {
  conn: $('#conn-status'),
  connText: $('#conn-status .conn-text'),
  banners: $('#banners'),
  toasts: $('#toasts'),
  status: $('#status-card'),
  listSection: $('#list-section'),
  listTitle: $('#list-title'),
  list: $('#lot-list'),
  sortButtons: document.querySelectorAll('[data-sort]'),
  pickHint: $('#pick-hint'),
  pickHintText: $('#pick-hint-text'),
  sheet: $('#sheet'),
  sheetHandle: $('#sheet-handle'),
  sheetBody: $('#sheet-body'),
  layout: document.querySelector('.layout'),
  rows: {
    position: document.querySelector('.trip-row[data-field="position"]'),
    destination: document.querySelector('.trip-row[data-field="destination"]'),
  },
};

export const isMobile = () => window.matchMedia(`(max-width: ${config.mobileBreakpointPx - 1}px)`).matches;

// ================================================================== spojení

const CONN_TEXT = {
  connecting: () => 'Připojuji…',
  open: () => 'Online',
  reconnecting: (d) => (d.delaySec ? `Znovu za ${d.delaySec} s` : 'Připojuji znovu…'),
  closed: () => 'Odpojeno',
  unauthorized: () => 'Přístup odepřen',
};

export function setConnection(detail) {
  els.conn.dataset.status = detail.status;
  els.connText.textContent = (CONN_TEXT[detail.status] ?? (() => detail.status))(detail);
  els.conn.title = detail.status === 'reconnecting' ? `Pokus č. ${detail.attempt}` : '';

  if (detail.status === 'reconnecting' && detail.delaySec) {
    setBanner('conn', 'error', 'Ztratil jsem spojení se serverem. Zkouším to znovu – doporučení se zatím neaktualizují.');
  } else if (detail.status === 'unauthorized') {
    setBanner('conn', 'error', 'Server odmítl přístup. Zkontroluj parametr ?token= v adrese stránky.');
  } else if (detail.status === 'open') {
    clearBanner('conn');
  }
}

// ================================================================== bannery

export function setBanner(key, kind, text) {
  let el = els.banners.querySelector(`[data-key="${key}"]`);
  if (!el) {
    el = document.createElement('div');
    el.dataset.key = key;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    els.banners.append(el);
  }
  el.className = `banner ${kind}`;
  if (el.textContent !== text) el.textContent = text;
}

export function clearBanner(key) {
  els.banners.querySelector(`[data-key="${key}"]`)?.remove();
}

export function staleText(dataAgeSec) {
  const age = Number.isFinite(dataAgeSec)
    ? (dataAgeSec < 60 ? 'méně než 1 min' : `${Math.round(dataAgeSec / 60)} min`)
    : formatAge(dataAgeSec);
  return `ParkData nedostupné. Data jsou stará ${age} – bez předpovědi, řadím jen podle vzdálenosti od cíle.`;
}

// ================================================================== toasty

/**
 * @param {'info'|'warn'|'error'|'success'} kind
 * @param {{action?:{label:string, onClick:Function}, timeoutMs?:number}} [opts]
 */
export function toast(kind, title, text = '', { action, timeoutMs = 5000 } = {}) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'error' || kind === 'warn' ? 'alert' : 'status');
  el.innerHTML = `
    <span class="toast-title">${escapeHtml(title)}</span>
    <button type="button" class="toast-close" aria-label="Zavřít oznámení">${icon('x')}</button>
    ${text ? `<span class="toast-text">${escapeHtml(text)}</span>` : ''}`;
  el.querySelector('.toast-close').addEventListener('click', () => el.remove());
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn primary';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      action.onClick();
      el.remove();
    });
    el.append(btn);
  }
  // Na mobilu max. 2 oznámení naráz, ať nezakryjí mapu.
  const max = isMobile() ? 2 : 4;
  while (els.toasts.children.length >= max) els.toasts.firstElementChild.remove();
  els.toasts.append(el);
  setTimeout(() => el.remove(), action ? timeoutMs * 2.5 : timeoutMs);
}

// ================================================================== výběr v mapě

/** Zvýrazní pole, které se vyplní klikem do mapy, a ukáže nápovědu nad mapou. */
export function setPicking(field) {
  for (const [name, row] of Object.entries(els.rows)) row.classList.toggle('picking', name === field);
  document.querySelectorAll('[data-pick]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pick === field)));
  if (!field) {
    els.pickHint.hidden = true;
    return;
  }
  const verb = isMobile() ? 'Klepni' : 'Klikni';
  els.pickHintText.textContent = field === 'position' ? `${verb} do mapy, kde jsi` : `${verb} do mapy na cíl`;
  els.pickHint.hidden = false;
}

// ================================================================== stavová karta

/**
 * Hlavní karta „co teď“: průvodce, doporučení, navigace nebo výsledek.
 * @param {object} v – model z app.js
 * @param {object} h – handlery tlačítek
 */
export function renderStatus(v, h) {
  const off = v.ready ? '' : 'disabled title="Čekám na spojení se serverem"';
  let html = '';
  let cls = '';

  if (!v.hasPosition || !v.hasDestination) {
    const step = !v.hasPosition ? 1 : 2;
    const s = (n, title, text) => {
      const state = n < step ? 'done' : n === step ? 'active' : '';
      return `<li class="step ${state}"><span class="step-num">${n < step ? icon('check') : n}</span>
        <span><b>${title}</b>${n === step ? `<span class="sc-text">${text}</span>` : ''}</span></li>`;
    };
    html = `
      <ol class="steps">
        ${s(1, 'Kde jsi?', 'Napiš adresu do pole „Odkud jedeš?“, klepni na ikonu GPS, nebo klikni do mapy.')}
        ${s(2, 'Kam jedeš?', 'Napiš adresu cíle, nebo ho vyber v mapě.')}
        ${s(3, 'Vyber parkoviště', 'Seřadím je podle šance na volné místo a vzdálenosti od cíle.')}
      </ol>
      ${v.ready ? '' : `<p class="sc-loading"><span class="spinner"></span>${v.connStatus === 'unauthorized' ? 'Server odmítl přístup.' : 'Připojuji se k serveru…'}</p>`}`;
  } else if (v.session === 'NAVIGATING' && v.chosen) {
    const lot = v.chosen;
    const freeCls = lot.freeNow <= 0 ? 'bad' : lot.freeNow < lot.capacity * 0.1 ? 'mid' : 'good';
    cls = 'accent';
    html = `
      <p class="sc-eyebrow">Jedeš na</p>
      <h2 class="sc-title">${escapeHtml(lot.name)}</h2>
      <div class="sc-metrics">
        ${metric('p', 'Volno teď', `${lot.freeNow} / ${lot.capacity}`, freeCls)}
        ${metric('car', 'Příjezd', formatMinutes(lot.driveEtaMin))}
        ${metric('walk', 'Pak pěšky', formatMinutes(lot.walkMin))}
      </div>
      <p class="sc-text">Hlídám obsazenost. Kdyby se parkoviště zaplnilo, hned ti nabídnu jiné.</p>
      <div class="sc-actions">
        <button type="button" class="btn success lg" data-act="parked" ${off}>${icon('check')}Zaparkoval jsem</button>
        <a class="btn" href="https://www.google.com/maps/dir/?api=1&destination=${lot.lat},${lot.lon}&travelmode=driving" target="_blank" rel="noopener">${icon('nav')}Navigovat</a>
        <button type="button" class="btn ghost" data-act="sim" ${off}>${icon(v.simRunning ? 'pause' : 'play')}${v.simRunning ? 'Zastavit jízdu' : 'Simulovat jízdu'}</button>
        <button type="button" class="btn danger" data-act="cancel" ${off}>Zrušit</button>
      </div>`;
  } else if (v.session === 'PARKED') {
    cls = 'success';
    html = `
      <p class="sc-eyebrow">Hotovo</p>
      <h2 class="sc-title">Zaparkováno${v.parkedName ? ` – ${escapeHtml(v.parkedName)}` : ''}</h2>
      <p class="sc-text">Parkoviště o tobě ví. Pro další cestu zadej nový cíl, nebo hledej znovu.</p>
      <div class="sc-actions"><button type="button" class="btn primary lg" data-act="new" ${off}>${icon('refresh')}Hledat znovu</button></div>`;
  } else if (v.session === 'CANCELLED') {
    html = `
      <h2 class="sc-title">Hledání zrušeno</h2>
      <p class="sc-text">Můžeš změnit odkud nebo kam jedeš, nebo hledat znovu.</p>
      <div class="sc-actions"><button type="button" class="btn primary lg" data-act="new" ${off}>${icon('refresh')}Hledat znovu</button></div>`;
  } else if (v.session === 'SEARCHING' && v.recommended) {
    const lot = v.recommended;
    const pCls = probabilityClass(lot);
    cls = 'accent';
    html = `
      <p class="sc-eyebrow">Doporučuji</p>
      <h2 class="sc-title">${escapeHtml(lot.name)}</h2>
      <div class="sc-metrics">
        ${metric('p', 'Šance na místo', lot.freeProbability == null ? '?' : formatPercent(lot.freeProbability), pCls === 'unknown' ? '' : pCls)}
        ${metric('car', 'Jízda', formatMinutes(lot.driveEtaMin))}
        ${metric('walk', 'Pěšky do cíle', formatMinutes(lot.walkMin))}
      </div>
      <p class="sc-text">Teď volno ${lot.freeNow} z ${lot.capacity}${lot.predictedFree != null ? `, při příjezdu asi ${lot.predictedFree}` : ''}.${v.stale ? ' Bez předpovědi – ParkData je nedostupné.' : ''}</p>
      <div class="sc-actions">
        <button type="button" class="btn primary lg" data-act="choose" data-lot="${escapeHtml(lot.lotId)}" ${off}>${icon('car')}Jedu sem</button>
        <button type="button" class="btn ghost" data-act="cancel" ${off}>Zrušit hledání</button>
      </div>`;
  } else if (v.session === 'SEARCHING' && v.itemsCount === 0 && v.hasRecommendations) {
    html = `
      <h2 class="sc-title">V okolí cíle nic není</h2>
      <p class="sc-text">Do 1,5 km od cíle teď není žádné parkoviště s volným místem. Zkus cíl posunout.</p>`;
  } else {
    html = `<p class="sc-loading"><span class="spinner"></span>${v.ready ? 'Hledám parkoviště v okolí cíle…' : 'Čekám na spojení se serverem…'}</p>`;
  }

  // Nepřekreslovat, když se nic nezměnilo – jinak by se ztrácely kliky a fokus.
  const key = `${cls}|${html}`;
  if (els.status.dataset.key === key) return;
  els.status.dataset.key = key;
  els.status.className = `status-card ${cls}`;
  els.status.innerHTML = html;
  els.status.querySelectorAll('[data-act]').forEach((b) => {
    b.addEventListener('click', () => {
      const act = b.dataset.act;
      if (act === 'choose') h.onChoose(b.dataset.lot);
      else if (act === 'parked') h.onParked();
      else if (act === 'cancel') h.onCancel();
      else if (act === 'new') h.onNewSearch();
      else if (act === 'sim') h.onDriveSim();
    });
  });
}

function metric(iconName, label, value, cls = '') {
  return `<div class="metric"><span class="metric-label">${icon(iconName)}${label}</span>
    <span class="metric-value ${cls}">${escapeHtml(value)}</span></div>`;
}

// ================================================================== seznam parkovišť

let listHandlers = { onChoose() {}, onFocus() {} };
const lotEls = new Map(); // lotId → <li>, aby se při aktualizaci tlačítka nepřekreslovala

els.list.addEventListener('click', (e) => {
  const li = e.target.closest('.lot');
  if (!li) return;
  const choose = e.target.closest('[data-choose]');
  if (choose) listHandlers.onChoose(li.dataset.lotId);
  else listHandlers.onFocus(li.dataset.lotId);
});
els.list.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('lot')) {
    e.preventDefault();
    listHandlers.onFocus(e.target.dataset.lotId);
  }
});

/**
 * @param {Array} items – už seřazené
 * @param {{recommendedId, chosenId, session, ready, show, onChoose, onFocus}} o
 */
export function renderLots(items, o) {
  listHandlers = o;
  els.listSection.hidden = !o.show;
  els.listTitle.textContent = o.session === 'NAVIGATING' ? 'Další parkoviště v okolí' : 'Parkoviště v okolí cíle';
  if (!o.show) return;

  if (!items.length) {
    lotEls.clear();
    els.list.innerHTML = '<li class="empty">Zatím žádná parkoviště.</li>';
    return;
  }
  els.list.querySelector('.empty')?.remove();

  const canChoose = o.ready && (o.session === 'SEARCHING' || o.session === 'NAVIGATING');
  const seen = new Set();

  items.forEach((item, i) => {
    seen.add(item.lotId);
    let li = lotEls.get(item.lotId);
    if (!li) {
      li = document.createElement('li');
      li.className = 'lot';
      li.tabIndex = 0;
      li.dataset.lotId = item.lotId;
      li.innerHTML = '<div class="lot-actions"></div>';
      lotEls.set(item.lotId, li);
    }
    const isRec = item.lotId === o.recommendedId;
    const isChosen = item.lotId === o.chosenId;
    li.classList.toggle('recommended', isRec);
    li.classList.toggle('chosen', isChosen);

    // Obsah – překreslit jen když se změnil.
    const info = lotInfoHtml(item, i, isRec, isChosen);
    if (li.dataset.info !== info) {
      li.dataset.info = info;
      [...li.children].forEach((c) => { if (!c.classList.contains('lot-actions')) c.remove(); });
      li.insertAdjacentHTML('afterbegin', info);
      li.setAttribute('aria-label', `${i + 1}. ${item.name}, volno ${item.freeNow} z ${item.capacity}`);
    }

    // Tlačítka – jen když se změnilo, co mají dělat (jinak by „ujel“ klik).
    const actionKey = canChoose && !isChosen ? (o.session === 'NAVIGATING' ? 'switch' : isRec ? 'rec' : 'go') : '';
    const actions = li.querySelector('.lot-actions');
    if (actions.dataset.key !== actionKey) {
      actions.dataset.key = actionKey;
      actions.innerHTML = actionKey
        ? `<button type="button" class="btn ${actionKey === 'rec' ? 'primary' : ''}" data-choose>${icon('car')}${actionKey === 'switch' ? 'Jet sem místo toho' : 'Jedu sem'}</button>`
        : '';
    }

    // Pořadí v seznamu (appendChild přesune existující prvek).
    if (els.list.children[i] !== li) els.list.insertBefore(li, els.list.children[i] ?? null);
  });

  for (const [id, li] of lotEls) {
    if (!seen.has(id)) {
      li.remove();
      lotEls.delete(id);
    }
  }
}

function lotInfoHtml(item, i, isRec, isChosen) {
  const prob = item.freeProbability == null ? 'bez předpovědi' : `šance ${formatPercent(item.freeProbability)}`;
  const occupancy = item.capacity > 0 ? Math.round(((item.capacity - item.freeNow) / item.capacity) * 100) : 0;
  const tag = isChosen ? 'jedeš sem' : isRec ? 'doporučeno' : '';
  return `<span class="lot-rank ${probabilityClass(item)}" aria-hidden="true">${i + 1}</span>
    <p class="lot-name">${escapeHtml(item.name)}${tag ? `<span class="lot-tag">${tag}</span>` : ''}</p>
    <span class="lot-free">${item.freeNow}<small>volných</small></span>
    <div class="lot-meta">
      <span>${prob}${item.lowConfidence ? ' (hrubý odhad)' : ''}</span>
      <span>${icon('car')}<b>${formatMinutes(item.driveEtaMin)}</b></span>
      <span>${icon('walk')}<b>${formatMinutes(item.walkMin)}</b> · ${formatDistance(item.walkDistanceM)}</span>
    </div>
    <div class="lot-bar" title="Obsazeno ${occupancy} %"><span style="width:${occupancy}%"></span></div>`;
}

/** Krátce zvýrazní parkoviště v seznamu a posune ho do zorného pole. */
export function flashLot(lotId) {
  const li = lotEls.get(lotId);
  if (!li) return;
  li.classList.remove('flash');
  void li.offsetWidth; // restart animace
  li.classList.add('flash');
  li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

export function setSort(sort) {
  els.sortButtons.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.sort === sort)));
}

// ================================================================== vysouvací panel (mobil)

/**
 * Tři polohy: mini (jen stavová karta), peek (výchozí), full (celý seznam).
 * Ovládání: klepnutí na úchyt, nebo tažení úchytu.
 */
export function initSheet() {
  const sheet = els.sheet;
  const handle = els.sheetHandle;
  let drag = null;

  handle.addEventListener('click', () => {
    if (drag?.moved) return;
    setSheet(sheet.dataset.snap === 'full' ? 'peek' : 'full');
  });

  handle.addEventListener('pointerdown', (e) => {
    if (!isMobile()) return;
    drag = { y: e.clientY, h: sheet.getBoundingClientRect().height, moved: false };
    handle.setPointerCapture(e.pointerId);
    sheet.classList.add('dragging');
  });
  handle.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dy = e.clientY - drag.y;
    if (Math.abs(dy) > 4) drag.moved = true;
    const max = els.layout.clientHeight - 8;
    sheet.style.maxHeight = `${Math.max(90, Math.min(max, drag.h - dy))}px`;
  });
  const end = () => {
    if (!drag) return;
    sheet.classList.remove('dragging');
    const ratio = sheet.getBoundingClientRect().height / els.layout.clientHeight;
    sheet.style.maxHeight = '';
    if (drag.moved) setSheet(ratio > 0.62 ? 'full' : ratio < 0.3 ? 'mini' : 'peek');
    setTimeout(() => { drag = null; }, 0); // klik po tažení ignorovat
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}

export function setSheet(snap) {
  els.sheet.dataset.snap = snap;
  els.sheetHandle.setAttribute('aria-expanded', String(snap === 'full'));
  els.sheetHandle.setAttribute('aria-label', snap === 'full' ? 'Sbalit panel' : 'Rozbalit seznam parkovišť');
  if (snap !== 'full') els.sheetBody.scrollTop = 0;
}

export function getSheet() {
  return els.sheet.dataset.snap;
}

/** Kolik pixelů mapy zespodu zakrývá panel (na desktopu 0). */
export function sheetCoverPx() {
  return isMobile() ? els.sheet.getBoundingClientRect().height : 0;
}
