// Small DOM helpers, icons, bottom sheets and toasts.

export const $ = (sel, root = document) => root.querySelector(sel);

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' || k.includes('-') || !(k in el)) el.setAttribute(k, v === true ? '' : v);
    else el[k] = v;
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(kid));
  }
  return el;
}

const stroke = d => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const solid = d => `<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">${d}</svg>`;

export const ICON = {
  menu: stroke('<path d="M4 7h16M4 12h16M4 17h16"/>'),
  back: stroke('<path d="M15 5l-7 7 7 7"/>'),
  more: solid('<circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>'),
  close: stroke('<path d="M6 6l12 12M18 6L6 18"/>'),
  play: solid('<path d="M8 5.2v13.6a1 1 0 0 0 1.5.9l11-6.8a1 1 0 0 0 0-1.8l-11-6.8a1 1 0 0 0-1.5.9z"/>'),
  stop: solid('<rect x="6" y="6" width="12" height="12" rx="2"/>'),
  metro: stroke('<path d="M9.2 3h5.6L19 21H5L9.2 3z"/><path d="M12 16l5.5-9"/>'),
  plus: stroke('<path d="M12 5v14M5 12h14"/>'),
  trash: stroke('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>'),
  undo: stroke('<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'),
  redo: stroke('<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>'),
  kbd: stroke('<rect x="2.5" y="6" width="19" height="12" rx="2.5"/><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17.5 10h.01M8 14h8"/>'),
  edit: stroke('<path d="M4 20h4L19 9l-4-4L4 16v4z"/>'),
  out: stroke('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>'),
  in: stroke('<path d="M12 15V4M7 9l5-5 5 5M5 20h14"/>'),
  audio: stroke('<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
  drums: stroke('<ellipse cx="12" cy="8" rx="8" ry="3.5"/><path d="M4 8v8c0 2 3.6 3.5 8 3.5s8-1.5 8-3.5V8"/>'),
  bass: stroke('<path d="M5.5 8a4.5 4.5 0 1 1 8.6 1.9C13 14 10 17.5 5 19.5"/><path d="M18.5 7v.01M18.5 12v.01" stroke-width="2.8"/>'),
  guitar: stroke('<circle cx="8.5" cy="15.5" r="5.5"/><circle cx="8.5" cy="15.5" r="1.2"/><path d="M12.5 11.5L20 4M18 3l3 3"/>'),
  keys: stroke('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 13v6M15 13v6"/><path d="M8 5v8h2V5M14 5v8h2V5" fill="currentColor"/>'),
};

/** An icon as an element, for use as a child in h(). */
export function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = ICON[name];
  return t.content.firstChild;
}

// ---- bottom sheets ----

const root = () => $('#sheets');

export function openSheet({ title, body, wide = false }) {
  let closed = false;
  let onClose;
  const close = result => {
    if (closed) return;
    closed = true;
    wrap.classList.remove('open');
    document.removeEventListener('keydown', onKey);
    setTimeout(() => wrap.remove(), 220);
    onClose?.(result);
  };
  const onKey = e => { if (e.key === 'Escape') close(); };
  const sheet = h('div', { class: 'sheet' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('header', { class: 'sheet-head' },
      h('h2', null, title),
      h('button', { class: 'ibtn', 'aria-label': 'Close', html: ICON.close, onclick: () => close() }),
    ),
    h('div', { class: 'sheet-body' }, body),
  );
  const wrap = h('div', { class: 'sheet-wrap', onclick: e => { if (e.target === wrap) close(); } }, sheet);
  root().append(wrap);
  document.addEventListener('keydown', onKey);
  requestAnimationFrame(() => wrap.classList.add('open'));
  return { close, el: sheet, closed: new Promise(res => { onClose = res; }) };
}

export function confirmSheet(title, message, okLabel, danger = true) {
  const s = openSheet({
    title,
    body: [
      h('p', { class: 'sheet-text' }, message),
      h('div', { class: 'sheet-actions' },
        h('button', { class: 'btn', onclick: () => s.close(false) }, 'Cancel'),
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => s.close(true) }, okLabel),
      ),
    ],
  });
  return s.closed.then(v => !!v);
}

export function promptSheet(title, value, label) {
  const input = h('input', { class: 'field', type: 'text', value, maxLength: 40, 'aria-label': label, enterKeyHint: 'done' });
  const form = h('form', { onsubmit: e => { e.preventDefault(); s.close(input.value); } },
    input,
    h('div', { class: 'sheet-actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => s.close(null) }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'submit' }, 'Save'),
    ),
  );
  const s = openSheet({ title, body: form });
  setTimeout(() => { input.focus(); input.select(); }, 60);
  return s.closed.then(v => (typeof v === 'string' && v.trim() ? v.trim() : null));
}

let toastTimer;
export function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

const colors = {};
/** The track colour for a track type, read once from the stylesheet. */
export function colorOf(type) {
  return (colors[type] ??= getComputedStyle(document.documentElement).getPropertyValue(`--c-${type}`).trim());
}

/** Size a canvas for the screen's pixel density and return a context scaled to CSS pixels. */
export function fitCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const w = canvas.clientWidth;
  const ht = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(ht * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(ht * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, ht);
  return { g, w, h: ht };
}

/** Draw a clip (notes or waveform) into a canvas. Shared by the track list and the audio editor. */
export function drawClip(canvas, track, session, clips, color) {
  const { g, w, h: ht } = fitCanvas(canvas);
  if (!w) return;
  const total = session.bars * 16;

  g.fillStyle = 'rgba(255,255,255,0.06)';
  for (let b = 1; b < session.bars; b++) g.fillRect(Math.round((b / session.bars) * w), 0, 1, ht);

  g.fillStyle = color;
  if (track.type === 'audio') {
    const a = track.audio;
    const clip = a && clips.get(a.id);
    if (!clip) return;
    const { pcm, sampleRate } = clip;
    const n = pcm.length;
    const shift = Math.round((a.offset || 0) * sampleRate);
    const mid = ht / 2;
    for (let x = 0; x < w; x++) {
      // Position in the loop -> position in the take (which repeats if it is shorter).
      const step = (x / w) * total;
      const f0 = Math.floor(((step % a.steps) / a.steps) * n);
      const f1 = Math.floor((((step + total / w) % a.steps) / a.steps) * n);
      let lo = 0;
      let hi = 0;
      const stride = Math.max(1, Math.floor((f1 - f0) / 48));
      for (let i = f0; i < Math.max(f1, f0 + 1); i += stride) {
        const v = pcm[(((i + shift) % n) + n) % n];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      const top = mid - hi * mid * 0.95;
      g.fillRect(x, top, 1, Math.max(1, mid - lo * mid * 0.95 - top));
    }
    return;
  }

  const notes = track.notes.filter(n => n.s < total);
  if (!notes.length) return;
  let lo = Infinity;
  let hi = -Infinity;
  for (const n of notes) { lo = Math.min(lo, n.p); hi = Math.max(hi, n.p); }
  if (track.type === 'drums') { lo = 36; hi = 50; }
  const span = Math.max(hi - lo, 7);
  const rowH = Math.max(2, Math.min(5, (ht - 6) / (span + 1)));
  const room = ht - 6 - rowH;
  const pad = (room * (1 - (hi - lo) / span)) / 2; // centre a narrow melody vertically
  for (const n of notes) {
    const x = (n.s / total) * w;
    const y = ht - 3 - rowH - pad - ((n.p - lo) / span) * room;
    g.globalAlpha = n.m ? 0.3 : 1;
    g.fillRect(x + 0.5, y, Math.max(2, (n.l / total) * w - 1), rowH);
  }
  g.globalAlpha = 1;
}
