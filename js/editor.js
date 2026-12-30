// The editor for one track: piano roll plus live pads/keys for instruments,
// or the take panel for audio tracks.
import { store, KINDS, DRUMS } from './store.js';
import { engine } from './engine.js';
import { $, h, ICON, toast, drawClip, colorOf } from './ui.js';
import { decodeToLoop } from './exporter.js';

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const isBlack = p => [1, 3, 6, 8, 10].includes(p % 12);
const noteName = p => NAMES[p % 12] + (Math.floor(p / 12) - 1);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const LENGTHS = [[1, '1/16'], [2, '1/8'], [4, '1/4'], [8, '1/2'], [16, '1 bar']];
const PAD_ORDER = [45, 50, 46, 49, 36, 38, 42, 39]; // toms and cymbals on top, kick/snare/hat/clap under the thumbs
const WHITE = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16];
const BLACKS = [[1, 1], [3, 2], [6, 4], [8, 5], [10, 6], [13, 8], [15, 9]]; // [semitone, boundary after white key n]
const KEYMAP = { melodic: 'awsedftgyhujkol;', drumsTop: 'qwer', drumsBottom: 'asdf' };

const el = () => $('#editor');

export const editor = {
  track: null,
  sel: null,
  len: 2,
  bases: new Map(),
  onRecord: () => {},
  _skipTap: false,
  _held: new Map(),
  _state: '',

  open(track) {
    this.close();
    this.track = track;
    this.sel = null;
    const root = el();
    root.hidden = false;
    root.style.setProperty('--c', `var(--c-${track.type})`);
    root.replaceChildren();
    if (track.type === 'audio') this._buildAudio(root);
    else {
      this._buildRoll(root);
      this._buildPads(root);
      this._centre();
    }
  },

  close() {
    this._releaseAll();
    this.track = null;
    this.sel = null;
    this.roll = this.grid = this.wave = this.lengths = this.padsEl = this.undoBtn = null;
    this._ro?.disconnect();
    this._ro = null;
    const root = el();
    root.hidden = true;
    root.replaceChildren();
  },

  /** Something about this track changed: redraw notes or the take. */
  refresh() {
    const t = this.track;
    if (!t) return;
    if (this.undoBtn) this.undoBtn.disabled = !store.canUndo(t);
    if (t.type === 'audio') return this._renderTake();
    if (this.sel && !t.notes.includes(this.sel)) this.sel = null;
    this._layout();
    this._renderNotes();
    this._syncLengths();
  },

  /** Called every animation frame with the playback position. */
  frame(pos) {
    const root = el();
    const on = pos && pos.step != null;
    root.style.setProperty('--ph-on', on ? 1 : 0);
    if (this.grid && on) {
      const x = pos.step * this.sw;
      this.ph.style.transform = `translateX(${x}px)`;
      // While recording live playing, turn the page with the playhead so new notes are in view.
      if (engine.armed === this.track.id) {
        const view = this.roll.clientWidth - this.lw;
        const left = this.roll.scrollLeft;
        if (x < left || x > left + view - this.sw) this.roll.scrollLeft = Math.floor(x / view) * view;
      }
    }
    if (this.wave) {
      if (on) this.wave.style.setProperty('--ph', pos.step / store.steps);
      const state = (engine.rec?.trackId === this.track.id && engine.takeState()) || '';
      if (state !== this._state) {
        this._state = state;
        this._renderTake();
      }
      const level = state === 'rec' || state === 'ready' ? engine.rec?.mic?.level || 0 : 0;
      this.meter.style.width = `${Math.min(1, level * 1.5) * 100}%`;
    }
  },

  // ---------------------------------------------------------------- piano roll

  _buildRoll(root) {
    const t = this.track;
    const drum = t.type === 'drums';
    const kind = KINDS[t.type];
    this.rows = drum ? DRUMS.map(d => d.p) : Array.from({ length: kind.hi - kind.lo + 1 }, (_, i) => kind.hi - i);
    this.sw = drum ? 34 : 30;
    this.rh = drum ? 40 : 26;
    this.lw = drum ? 72 : 40;
    const { sw, rh, rows } = this;

    this.undoBtn = h('button', { class: 'ibtn', 'aria-label': 'Undo', html: ICON.undo, onclick: () => store.undo(t) });
    this.lengths = drum ? null : h('div', { class: 'seg', role: 'group', 'aria-label': 'Note length' },
      LENGTHS.map(([v, label]) => h('button', { 'data-v': v, onclick: () => this._setLength(v) }, label)));
    root.append(h('div', { class: 'tools' },
      this.lengths || h('span', { class: 'hint' }, 'Tap the grid, or record the pads'),
      h('span', { class: 'grow' }),
      this.undoBtn,
    ));

    const labels = h('div', { class: 'labels' }, rows.map((p, i) => h('button', {
      class: drum ? '' : isBlack(p) ? 'blk' : p % 12 === 0 ? 'c' : '',
      tabIndex: -1,
      onpointerdown: () => engine.preview(t, p, 2),
    }, drum ? DRUMS[i].name : noteName(p))));

    this.ph = h('div', { class: 'ph' });
    this.grid = h('div', { class: 'grid' }, this.ph);
    this.ruler = h('div', { class: 'ruler' });
    this.roll = h('div', { class: 'roll' + (drum ? ' drum' : '') },
      h('div', { class: 'roll-inner' }, h('div', { class: 'corner' }), this.ruler, labels, this.grid));
    this.roll.style.cssText = `--sw:${sw}px;--rh:${rh}px;--lw:${this.lw}px;--rows:${rows.length}`;

    // Grid lines and key shading are painted as backgrounds: no element per cell.
    const v = (c, size) => `linear-gradient(to right, ${c} 1px, transparent 1px) 0 0 / ${size}px 100%`;
    const layers = [
      v('var(--line-strong)', sw * 16),
      v('rgba(255,255,255,0.11)', sw * 4),
      v('rgba(255,255,255,0.04)', sw),
      `linear-gradient(to bottom, transparent ${rh - 1}px, rgba(0,0,0,0.4) ${rh - 1}px) 0 0 / 100% ${rh}px`,
    ];
    if (drum) layers.push('#16181e');
    else {
      const stops = [];
      for (let i = 0; i < 12; i++) {
        const c = isBlack(rows[0] - i) ? '#111318' : '#191c23';
        stops.push(`${c} ${i * rh}px ${(i + 1) * rh}px`);
      }
      const cRow = ((rows[0] % 12) + 1) * rh; // bottom edge of each C row: marks the octave
      layers.splice(3, 0, `linear-gradient(to bottom, transparent ${cRow - 1}px, rgba(255,255,255,0.16) ${cRow - 1}px ${cRow}px, transparent ${cRow}px) 0 0 / 100% ${12 * rh}px`);
      layers.push(`linear-gradient(to bottom, ${stops.join(', ')}) 0 0 / 100% ${12 * rh}px`);
    }
    this.grid.style.background = layers.join(', ');

    this.grid.addEventListener('click', e => this._onTap(e));
    this.grid.addEventListener('pointerdown', e => this._onDragStart(e));
    root.append(this.roll);
    this.refresh();
  },

  _layout() {
    this.roll.style.setProperty('--steps', store.steps);
    if (this.ruler.childElementCount !== store.session.bars) {
      this.ruler.replaceChildren(...Array.from({ length: store.session.bars }, (_, i) => h('span', null, String(i + 1))));
    }
  },

  _place(node, n) {
    const row = this.rows.indexOf(n.p);
    node.style.left = `${n.s * this.sw + 1}px`;
    node.style.top = `${row * this.rh}px`;
    node.style.width = `${Math.min(n.l, store.steps - n.s) * this.sw - 2}px`;
  },

  _renderNotes() {
    const total = store.steps;
    this.grid.querySelectorAll('.note').forEach(n => n.remove());
    const frag = document.createDocumentFragment();
    for (const n of this.track.notes) {
      if (n.s >= total || !this.rows.includes(n.p)) continue;
      const node = h('div', { class: 'note' + (n === this.sel ? ' sel' : '') });
      node._n = n;
      this._place(node, n);
      frag.append(node);
    }
    this.grid.append(frag);
  },

  /** Longest a note at (step, pitch) may be without running into the next one or the loop end. */
  _room(step, pitch, ignore) {
    let room = store.steps - step;
    for (const n of this.track.notes) {
      if (n !== ignore && n.p === pitch && n.s > step) room = Math.min(room, n.s - step);
    }
    return room;
  },

  _onTap(e) {
    if (this._skipTap) { this._skipTap = false; return; } // the tap that ends a drag
    const t = this.track;
    const drum = t.type === 'drums';
    const hit = e.target.closest('.note');

    if (hit) {
      const n = hit._n;
      if (drum || n === this.sel) {
        store.snapshot(t);
        t.notes.splice(t.notes.indexOf(n), 1);
        this.sel = null;
        store.changed('notes', t);
      } else {
        this.sel = n;
        engine.preview(t, n.p, n.l);
        this.refresh();
      }
      return;
    }

    const r = this.grid.getBoundingClientRect();
    const step = Math.floor((e.clientX - r.left) / this.sw);
    const row = Math.floor((e.clientY - r.top) / this.rh);
    if (step < 0 || step >= store.steps || row < 0 || row >= this.rows.length) return;
    const p = this.rows[row];
    const note = { s: step, l: drum ? 1 : Math.min(this.len, this._room(step, p)), p, v: 0.85 };
    store.snapshot(t);
    t.notes.push(note);
    this.sel = drum ? null : note;
    engine.preview(t, p, note.l);
    store.changed('notes', t);
  },

  // Drag the selected note to move it. Only the selected note captures touches,
  // so swiping anywhere else still scrolls the grid.
  _onDragStart(e) {
    this._skipTap = false;
    const node = e.target.closest('.note.sel');
    if (!node) return;
    const t = this.track;
    const n = node._n;
    const from = { x: e.clientX, y: e.clientY, s: n.s, row: this.rows.indexOf(n.p) };
    let moved = false;
    node.setPointerCapture(e.pointerId);

    const move = ev => {
      const s = clamp(from.s + Math.round((ev.clientX - from.x) / this.sw), 0, Math.max(0, store.steps - n.l));
      const p = this.rows[clamp(from.row + Math.round((ev.clientY - from.y) / this.rh), 0, this.rows.length - 1)];
      if (s === n.s && p === n.p) return;
      if (!moved) { store.snapshot(t); moved = true; }
      if (p !== n.p) engine.preview(t, p, 1);
      n.s = s;
      n.p = p;
      this._place(node, n);
    };
    const end = () => {
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', end);
      node.removeEventListener('pointercancel', end);
      if (!moved) return;
      this._skipTap = true;
      store.changed('notes', t);
    };
    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', end);
    node.addEventListener('pointercancel', end);
  },

  _setLength(v) {
    this.len = v;
    const n = this.sel;
    if (n && n.l !== v) {
      store.snapshot(this.track);
      n.l = Math.min(v, this._room(n.s, n.p, n));
      engine.preview(this.track, n.p, n.l);
      store.changed('notes', this.track);
    }
    this._syncLengths();
  },

  _syncLengths() {
    if (!this.lengths) return;
    const v = this.sel ? this.sel.l : this.len;
    for (const b of this.lengths.children) b.setAttribute('aria-pressed', String(Number(b.dataset.v) === v));
  },

  /** Scroll the roll so the notes (or the keyboard's octave) are in view. */
  _centre(pitch) {
    const t = this.track;
    if (t.type === 'drums') return;
    if (pitch == null) {
      const ps = t.notes.map(n => n.p).sort((a, b) => a - b);
      pitch = ps.length ? ps[ps.length >> 1] : this._base() + 8;
    }
    const y = this.rows.indexOf(clamp(pitch, this.rows[this.rows.length - 1], this.rows[0])) * this.rh;
    this.roll.scrollTop = y - this.roll.clientHeight / 2 + 22;
  },

  // ---------------------------------------------------------------- pads and keys

  _base() {
    return this.bases.get(this.track.id) ?? KINDS[this.track.type].base;
  },

  _buildPads(root) {
    const t = this.track;
    const pads = h('div', { class: 'pads' });
    root.append(pads);

    if (t.type === 'drums') {
      const name = p => DRUMS.find(d => d.p === p).name;
      pads.append(h('div', { class: 'drumpads' }, PAD_ORDER.map(p => {
        const b = h('button', { class: 'pad', 'data-p': p }, name(p));
        b.addEventListener('pointerdown', e => {
          e.preventDefault();
          b.setPointerCapture?.(e.pointerId);
          this._press('ptr' + e.pointerId, p);
        });
        const up = e => this._release('ptr' + e.pointerId);
        b.addEventListener('pointerup', up);
        b.addEventListener('pointercancel', up);
        return b;
      })));
      this.padsEl = pads;
      return;
    }

    const kind = KINDS[t.type];
    const label = h('output');
    const shift = d => {
      const base = clamp(this._base() + d, kind.lo, kind.hi - 12);
      if (base === this._base()) return;
      this._releaseAll();
      this.bases.set(t.id, base);
      draw();
      this._centre(base + 8);
    };
    const kb = h('div', { class: 'kb' });
    const draw = () => {
      const base = this._base();
      label.textContent = `${noteName(base)} – ${noteName(Math.min(base + 16, kind.hi))}`;
      const cls = p => (p > kind.hi ? ' off' : '');
      kb.replaceChildren(
        ...WHITE.map(o => h('div', { class: 'wk' + cls(base + o), 'data-p': base + o }, o % 12 === 0 ? noteName(base + o) : '')),
        ...BLACKS.map(([o, at]) => h('div', { class: 'bk' + cls(base + o), 'data-p': base + o, style: `left:${at * 10}%` })),
      );
    };
    const keyAt = e => {
      const r = kb.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width;
      const y = (e.clientY - r.top) / r.height;
      if (x < 0 || x >= 1) return null;
      const base = this._base();
      let p = base + WHITE[Math.floor(x * 10)];
      if (y < 0.58) for (const [o, at] of BLACKS) if (Math.abs(x - at / 10) < 0.036) p = base + o;
      return p > kind.hi ? null : p;
    };
    kb.addEventListener('pointerdown', e => {
      e.preventDefault();
      kb.setPointerCapture(e.pointerId);
      this._press('ptr' + e.pointerId, keyAt(e));
    });
    kb.addEventListener('pointermove', e => {
      const id = 'ptr' + e.pointerId;
      const held = this._held.get(id);
      if (!held) return;
      const p = keyAt(e);
      if (p !== held.p) { this._release(id); this._press(id, p); } // slide between keys
    });
    const up = e => this._release('ptr' + e.pointerId);
    kb.addEventListener('pointerup', up);
    kb.addEventListener('pointercancel', up);

    pads.append(
      h('div', { class: 'kb-bar' },
        h('button', { 'aria-label': 'Octave down', onclick: () => shift(-12) }, '− Oct'),
        label,
        h('button', { 'aria-label': 'Octave up', onclick: () => shift(12) }, 'Oct +'),
      ),
      kb,
    );
    this.padsEl = pads;
    draw();
  },

  _press(id, pitch) {
    if (pitch == null) { this._held.set(id, { p: null, off() {} }); return; }
    const node = this.padsEl?.querySelector(`[data-p="${pitch}"]`);
    node?.classList.add('on');
    const off = engine.noteOn(this.track, pitch);
    this._held.set(id, { p: pitch, off: () => { off(); node?.classList.remove('on'); } });
  },

  _release(id) {
    const held = this._held.get(id);
    if (!held) return;
    this._held.delete(id);
    held.off();
  },

  _releaseAll() {
    for (const id of [...this._held.keys()]) this._release(id);
  },

  /** Computer keyboard: A-row plays notes or pads. */
  key(e, down) {
    const t = this.track;
    if (!t || t.type === 'audio' || e.metaKey || e.ctrlKey || e.altKey) return false;
    const k = e.key.toLowerCase();
    let pitch = null;
    if (t.type === 'drums') {
      const top = KEYMAP.drumsTop.indexOf(k);
      const bottom = KEYMAP.drumsBottom.indexOf(k);
      if (top >= 0) pitch = PAD_ORDER[top];
      else if (bottom >= 0) pitch = PAD_ORDER[4 + bottom];
    } else {
      const i = KEYMAP.melodic.indexOf(k);
      if (i >= 0 && this._base() + i <= KINDS[t.type].hi) pitch = this._base() + i;
    }
    if (pitch == null) return false;
    const id = 'key' + k;
    if (down) { if (!e.repeat && !this._held.has(id)) this._press(id, pitch); } else this._release(id);
    return true;
  },

  // ---------------------------------------------------------------- audio take

  _buildAudio(root) {
    const t = this.track;
    this.canvas = h('canvas');
    this.wave = h('div', { class: 'wave' }, this.canvas);
    this.status = h('p', { class: 'take-status' });
    this.meter = h('i');
    this.bigrec = h('button', { class: 'bigrec', 'aria-label': 'Record', onclick: () => this.onRecord() }, h('i'));
    this.undoBtn = h('button', { class: 'btn small', html: ICON.undo + 'Undo', onclick: () => store.undo(t) });
    this.delBtn = h('button', { class: 'btn small', html: ICON.trash + 'Delete take', onclick: () => {
      store.snapshot(t);
      t.audio = null;
      store.changed('tracks');
      store.changed('notes', t);
    } });
    this.nudgeOut = h('output');
    this.nudge = h('div', { class: 'nudge' },
      h('button', { class: 'btn small', onclick: () => this._nudge(0.01) }, '◀ Earlier'),
      this.nudgeOut,
      h('button', { class: 'btn small', onclick: () => this._nudge(-0.01) }, 'Later ▶'),
    );
    root.append(h('div', { class: 'audio-panel' },
      this.wave,
      h('div', { class: 'meter' }, this.meter),
      this.status,
      this.bigrec,
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn small', html: ICON.in + 'Import file', onclick: () => $('#file-audio').click() }),
        this.delBtn,
        this.undoBtn,
      ),
      this.nudge,
      h('p', { class: 'tip' }, 'Wear headphones while recording, or the loop is recorded along with you.'),
    ));
    this._state = '';
    this.refresh();
    this._ro = new ResizeObserver(() => this.track === t && this._renderTake());
    this._ro.observe(this.wave);
  },

  _renderTake() {
    const t = this.track;
    const s = store.session;
    const a = t.audio;
    const state = this._state;
    drawClip(this.canvas, t, s, store.clips, colorOf('audio'));

    this.bigrec.className = 'bigrec' + (state === 'rec' ? ' on' : state ? ' ready' : '');
    this.bigrec.setAttribute('aria-label', state ? 'Stop recording' : 'Record');
    this.delBtn.hidden = !a;
    this.nudge.hidden = !a || !!state;
    this.undoBtn.disabled = !store.canUndo(t);

    const secs = (store.steps * engine.stepDur).toFixed(1);
    const loop = `${s.bars} bar${s.bars > 1 ? 's' : ''}, ${secs} s`;
    let msg;
    if (state === 'opening') msg = 'Waiting for the microphone…';
    else if (state === 'ready') msg = '<b>Get ready.</b> Recording starts when the loop comes round.';
    else if (state === 'rec') msg = `<b>Recording</b> one pass of the loop (${loop}).`;
    else if (a) {
      const speed = a.bpm === s.bpm ? '' : ` Playing at ${Math.round((s.bpm / a.bpm) * 100)}% speed to match ${s.bpm} BPM.`;
      msg = `<b>Take ${a.src === 'file' ? 'imported' : 'recorded'} at ${a.bpm} BPM.</b>${speed} Record again to replace it.`;
    } else msg = `<b>Nothing recorded yet.</b> Record captures one pass of the loop (${loop}) after a one-bar count-in.`;
    this.status.innerHTML = msg;

    if (a) {
      const ms = Math.round((a.offset || 0) * 1000);
      this.nudgeOut.textContent = ms === 0 ? 'Timing' : `${Math.abs(ms)} ms ${ms > 0 ? 'earlier' : 'later'}`;
    }
  },

  _nudge(d) {
    const t = this.track;
    const a = t.audio;
    a.offset = Math.round(((a.offset || 0) + d) * 1000) / 1000;
    // The same lag applies to the next take from this mic, so remember the correction.
    if (a.src === 'mic') engine.micTrim += d;
    store.changed('tracks');
    store.changed('notes', t);
  },

  async importFile(file) {
    const t = this.track;
    if (!t || t.type !== 'audio' || !file) return;
    try {
      const ctx = engine.wake();
      const { pcm, sampleRate, cut } = await decodeToLoop(ctx, file, store.steps * engine.stepDur);
      await store.setAudio(t, pcm, sampleRate, { bpm: store.session.bpm, steps: store.steps, src: 'file' });
      engine.startClipNow(t);
      if (cut) toast('The file was longer than the loop, so the end was cut off.');
    } catch (err) {
      console.error(err);
      toast('That file could not be read as audio.');
    }
  },
};
