// The editor for one track: piano roll plus live pads/keys for instruments,
// or the take panel for audio tracks.
import { store, KINDS, DRUMS } from './store.js';
import { engine } from './engine.js';
import { $, h, ICON, toast, drawClip, colorOf, openSheet } from './ui.js';
import { decodeToLoop } from './exporter.js';
import { span, settle, split, chop, join, stride, lift, drop } from './notes.js';

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const isBlack = p => [1, 3, 6, 8, 10].includes(p % 12);
const noteName = p => NAMES[p % 12] + (Math.floor(p / 12) - 1);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const LENGTHS = [[1, '1/16'], [2, '1/8'], [4, '1/4'], [8, '1/2'], [16, '1 bar']];
const PAD_ORDER = [45, 50, 46, 49, 36, 38, 42, 39]; // toms and cymbals on top, kick/snare/hat/clap under the thumbs
const WHITE = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16];
const BLACKS = [[1, 1], [3, 2], [6, 4], [8, 5], [10, 6], [13, 8], [15, 9]]; // [semitone, boundary after white key n]
const KEYMAP = { melodic: 'awsedftgyhujkol;', drumsTop: 'qwer', drumsBottom: 'asdf' };

const MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const modKey = e => (MAC ? e.metaKey : e.ctrlKey); // Cmd on a Mac, Ctrl elsewhere
const copyKey = e => (MAC ? e.altKey : e.ctrlKey); // held while dragging notes: leave a copy behind
const VEL = 0.85; // velocity of a note added in the grid
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

// Louder notes are lighter, quieter ones darker; the usual velocity keeps the track colour.
const shade = v => (Math.abs(v - VEL) < 0.01 ? ''
  : v > VEL ? `color-mix(in srgb, var(--c), #fff ${Math.round((v - VEL) * 220)}%)`
    : `color-mix(in srgb, var(--c) ${Math.round(28 + (72 * v) / VEL)}%, #262a33)`);

let clipboard = null; // copied notes; kept while the app is open, so they can go to another track

const el = () => $('#editor');

export const editor = {
  track: null,
  sel: new Set(), // selected notes
  mark: 0, // insert marker, in steps: where paste goes and where notes are split
  len: 2,
  bases: new Map(),
  nodes: new Map(), // note -> its element in the grid
  onRecord: () => {},
  _held: new Map(),
  _state: '',
  _gesture: null,

  open(track) {
    this.close();
    this.track = track;
    this.mark = 0;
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
    this._gesture?.cancel();
    this._releaseAll();
    this.track = null;
    this.sel = new Set();
    this.nodes = new Map();
    this.roll = this.grid = this.wave = this.lengths = this.padsEl = this.undoBtn = this.redoBtn = null;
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
    if (this.redoBtn) this.redoBtn.disabled = !store.canRedo(t);
    if (t.type === 'audio') return this._renderTake();
    const still = new Set(t.notes);
    for (const n of this.sel) if (!still.has(n) || !this._shown(n)) this.sel.delete(n);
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
    this.rowOf = new Map(this.rows.map((p, i) => [p, i]));
    this.sw = drum ? 34 : 30;
    this.rh = drum ? 40 : 26;
    this.lw = drum ? 72 : 40;
    const { sw, rh, rows } = this;

    this.undoBtn = h('button', { class: 'ibtn', 'aria-label': 'Undo', html: ICON.undo, onclick: () => store.undo(t) });
    this.redoBtn = h('button', { class: 'ibtn', 'aria-label': 'Redo', html: ICON.redo, onclick: () => store.redo(t) });
    this.lengths = drum ? null : h('div', { class: 'seg', role: 'group', 'aria-label': 'Note length' },
      LENGTHS.map(([v, label]) => h('button', { 'data-v': v, onclick: () => this._setLength(v) }, label)));
    root.append(h('div', { class: 'tools' },
      this.lengths || h('span', { class: 'hint' }, 'Tap the grid, or record the pads'),
      h('span', { class: 'grow' }),
      h('button', { class: 'ibtn desk', 'aria-label': 'Keyboard shortcuts', title: 'Keyboard shortcuts (?)', html: ICON.kbd, onclick: () => this.help() }),
      this.undoBtn,
      this.redoBtn,
    ));

    const labels = h('div', { class: 'labels' }, rows.map((p, i) => h('button', {
      class: drum ? '' : isBlack(p) ? 'blk' : p % 12 === 0 ? 'c' : '',
      tabIndex: -1,
      onpointerdown: () => engine.preview(t, p, 2),
    }, drum ? DRUMS[i].name : noteName(p))));

    this.ph = h('div', { class: 'ph' });
    this.grid = h('div', { class: 'grid' }, h('div', { class: 'mk' }), this.ph);
    this.ruler = h('div', { class: 'ruler' });
    this.flag = h('i', { class: 'mk-flag' });
    this.roll = h('div', { class: 'roll' + (drum ? ' drum' : '') },
      h('div', { class: 'roll-inner' }, h('div', { class: 'corner' }), this.ruler, labels, this.grid));
    this.roll.style.cssText = `--sw:${sw}px;--rh:${rh}px;--lw:${this.lw}px;--rows:${rows.length};--mk:${this.mark}`;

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

    this.grid.addEventListener('pointerdown', e => this._down(e));
    this.ruler.addEventListener('pointerdown', e => this._setMark(Math.min(Math.round(this._pt(e).x / sw), store.steps - 1)));
    root.append(this.roll);
    this.refresh();
  },

  _layout() {
    this.roll.style.setProperty('--steps', store.steps);
    this._setMark(this.mark);
    if (this.ruler.childElementCount !== store.session.bars + 1) {
      this.ruler.replaceChildren(...Array.from({ length: store.session.bars }, (_, i) => h('span', null, String(i + 1))), this.flag);
    }
  },

  _shown(n) {
    return n.s < store.steps && this.rowOf.has(n.p);
  },

  _place(node, n) {
    if (!node) return;
    node.style.left = `${n.s * this.sw + 1}px`;
    node.style.top = `${this.rowOf.get(n.p) * this.rh}px`;
    node.style.width = `${Math.min(n.l, store.steps - n.s) * this.sw - 2}px`;
  },

  _renderNotes() {
    const melodic = this.track.type !== 'drums';
    for (const node of this.nodes.values()) node.remove();
    this.nodes.clear();
    const frag = document.createDocumentFragment();
    for (const n of this.track.notes) {
      if (!this._shown(n)) continue;
      // Melodic notes carry an edge at each end to drag their length by.
      const node = h('div', { class: 'note' }, melodic && [h('i', { class: 'rz l' }), h('i', { class: 'rz r' })]);
      node._n = n;
      this._place(node, n);
      this.nodes.set(n, node);
      frag.append(node);
    }
    this.grid.append(frag);
    this._paint();
  },

  /** Selection, velocity and deactivated notes are shown without rebuilding the grid. */
  _paint() {
    for (const [n, node] of this.nodes) {
      node.classList.toggle('sel', this.sel.has(n));
      node.classList.toggle('off', !!n.m);
      node.style.background = n.m ? '' : shade(n.v ?? VEL);
    }
  },

  _select(notes, { mark = true } = {}) {
    this.sel = new Set(notes);
    if (mark && this.sel.size) this._setMark(span(this.sel).s);
    this._paint();
    this._syncLengths();
  },

  _setMark(step) {
    this.mark = clamp(step, 0, store.steps);
    this.roll.style.setProperty('--mk', this.mark);
  },

  /** Scroll just far enough that the selection can be seen. */
  _reveal() {
    if (!this.sel.size) return;
    const { roll, sw, rh } = this;
    const { s, e } = span(this.sel);
    const view = roll.clientWidth - this.lw;
    const x0 = s * sw;
    const x1 = Math.min(e, store.steps) * sw;
    if (x0 < roll.scrollLeft) roll.scrollLeft = x0 - sw;
    else if (x1 > roll.scrollLeft + view) roll.scrollLeft = Math.min(x0 - sw, x1 - view + sw);
    const rows = [...this.sel].map(n => this.rowOf.get(n.p));
    const y0 = Math.min(...rows) * rh;
    const y1 = (Math.max(...rows) + 1) * rh;
    const tall = roll.clientHeight - 22;
    if (y0 < roll.scrollTop) roll.scrollTop = y0 - rh;
    else if (y1 > roll.scrollTop + tall) roll.scrollTop = Math.min(y0 - rh, y1 - tall + rh);
  },

  /** Longest a note at (step, pitch) may be without running into the next one or the loop end. */
  _room(step, pitch, ignore) {
    let room = store.steps - step;
    for (const n of this.track.notes) {
      if (n !== ignore && n.p === pitch && n.s > step) room = Math.min(room, n.s - step);
    }
    return room;
  },

  /** Earliest a note may start without running into the one before it. */
  _wall(note) {
    let wall = 0;
    for (const n of this.track.notes) {
      if (n !== note && n.p === note.p && n.s < note.s) wall = Math.max(wall, Math.min(n.s + n.l, note.s));
    }
    return wall;
  },

  // ---- pointer: tap, drag notes, drag an edge, drag a selection box ----

  _pt(e) {
    const r = this.grid.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  },

  _down(e) {
    if (e.pointerType === 'mouse' && (e.button !== 0 || (MAC && e.ctrlKey))) return; // not a secondary click
    if (this._gesture) {
      if (!e.isPrimary) return; // a second finger
      this._gesture.cancel();
    }
    const node = e.target.closest('.note');
    const edge = e.target.closest('.rz');
    if (edge) this._dragEdge(e, node._n, edge.classList.contains('l'));
    else if (node) this._dragNotes(e, node._n);
    else this._dragEmpty(e);
  },

  /**
   * Follow one pointer until it lifts. `move(point)` gets grid coordinates and returns true once
   * the drag is under way, which lets the roll scroll when the pointer nears an edge.
   * `end(lifted)` runs once; lifted is false when the browser took the touch for scrolling.
   */
  _follow(e, { move, end, scroll = 'xy', capture = true }) {
    const id = e.pointerId;
    let last = e;
    let raf = 0;
    if (capture) try { this.grid.setPointerCapture(id); } catch { /* not a live pointer */ }

    const creep = () => {
      raf = 0;
      if (!this.roll) return;
      const r = this.roll.getBoundingClientRect();
      const pull = (v, lo, hi, from) => (v < lo && v < from - 8 ? -1 : v > hi && v > from + 8 ? 1 : 0);
      const dx = scroll.includes('x') ? pull(last.clientX, r.left + this.lw + 26, r.right - 26, e.clientX) : 0;
      const dy = scroll.includes('y') ? pull(last.clientY, r.top + 48, r.bottom - 26, e.clientY) : 0;
      if (!dx && !dy) return;
      const { scrollLeft, scrollTop } = this.roll;
      this.roll.scrollBy(dx * 10, dy * 10);
      if (this.roll.scrollLeft === scrollLeft && this.roll.scrollTop === scrollTop) return;
      move(this._pt(last));
      raf = requestAnimationFrame(creep);
    };
    const onMove = ev => {
      if (ev.pointerId !== id || !this.roll) return;
      last = ev;
      if (move(this._pt(ev)) && !raf) raf = requestAnimationFrame(creep);
    };
    const finish = lifted => {
      cancelAnimationFrame(raf);
      removeEventListener('pointermove', onMove);
      removeEventListener('pointerup', onEnd);
      removeEventListener('pointercancel', onEnd);
      this._gesture = null;
      if (this.roll) end(lifted);
    };
    const onEnd = ev => { if (ev.pointerId === id) finish(ev.type === 'pointerup'); };
    addEventListener('pointermove', onMove);
    addEventListener('pointerup', onEnd);
    addEventListener('pointercancel', onEnd);
    this._gesture = { cancel: () => finish(false) };
  },

  /** Press on a note: a drag moves it, with the rest of the selection if it is part of one. */
  _dragNotes(e, hit) {
    const t = this.track;
    const from = this._pt(e);
    const t0 = performance.now();
    let g = null; // set once the pointer has travelled a grid cell

    const begin = () => {
      if (!this.sel.has(hit)) this._select(e.shiftKey || (MAC && e.metaKey) ? [...this.sel, hit] : [hit]);
      const group = [...this.sel];
      const before = store.state(t);
      if (copyKey(e)) {
        t.notes.push(...group.map(n => ({ ...n }))); // the copies stay behind; the originals travel
        this._renderNotes();
      }
      const at = group.map(n => ({ s: n.s, row: this.rowOf.get(n.p) }));
      const rows = at.map(a => a.row);
      g = {
        group, at, before, ds: 0, dr: 0, hitRow: this.rowOf.get(hit.p),
        minS: -Math.min(...at.map(a => a.s)),
        maxS: Math.max(0, Math.min(...group.map(n => store.steps - n.s - n.l))),
        minR: -Math.min(...rows),
        maxR: this.rows.length - 1 - Math.max(...rows),
      };
    };

    this._follow(e, {
      move: pt => {
        let ds = Math.round((pt.x - from.x) / this.sw);
        let dr = Math.round((pt.y - from.y) / this.rh);
        if (!g) {
          if (!ds && !dr) return false;
          begin();
        }
        ds = clamp(ds, g.minS, g.maxS);
        dr = clamp(dr, g.minR, g.maxR);
        if (ds === g.ds && dr === g.dr) return true;
        if (dr !== g.dr) engine.preview(t, this.rows[g.hitRow + dr], 1);
        g.ds = ds;
        g.dr = dr;
        g.group.forEach((n, i) => {
          n.s = g.at[i].s + ds;
          n.p = this.rows[g.at[i].row + dr];
          this._place(this.nodes.get(n), n);
        });
        return true;
      },
      end: lifted => {
        if (!g) {
          if (lifted) this._tapNote(hit, e, performance.now() - t0);
          return;
        }
        settle(t.notes, new Set(g.group), store.steps);
        if (store.state(t) === g.before) return this.refresh(); // back where it started
        store.snapshot(t, { state: g.before });
        this._setMark(span(g.group).s);
        store.changed('notes', t);
      },
    });
  },

  /** Press on the end of a note: a drag changes the length of every selected note. */
  _dragEdge(e, hit, left) {
    const t = this.track;
    const from = this._pt(e);
    const t0 = performance.now();
    let g = null;

    const begin = () => {
      if (!this.sel.has(hit)) this._select([hit]);
      const group = [...this.sel];
      g = {
        group, d: 0, before: store.state(t),
        at: group.map(n => ({ s: n.s, e: n.s + n.l, wall: this._wall(n), max: n.s + this._room(n.s, n.p, n) })),
      };
    };

    this._follow(e, {
      scroll: 'x',
      move: pt => {
        const d = Math.round((pt.x - from.x) / this.sw);
        if (!g) {
          if (!d) return false;
          begin();
        }
        if (d === g.d) return true;
        g.d = d;
        g.group.forEach((n, i) => {
          const a = g.at[i];
          if (left) {
            n.s = clamp(a.s + d, a.wall, a.e - 1);
            n.l = a.e - n.s;
          } else n.l = clamp(a.e + d, a.s + 1, Math.max(a.max, a.s + 1)) - a.s;
          this._place(this.nodes.get(n), n);
        });
        return true;
      },
      end: lifted => {
        if (!g) {
          // A tap on the grip of a selected note does nothing; a mouse click counts as one on the note.
          if (lifted && e.pointerType === 'mouse') this._tapNote(hit, e, performance.now() - t0);
          return;
        }
        if (store.state(t) === g.before) return;
        this.len = hit.l; // the next notes tapped in get this length too
        store.snapshot(t, { state: g.before });
        this._setMark(span(g.group).s);
        engine.preview(t, hit.p, hit.l, hit.v);
        store.changed('notes', t);
      },
    });
  },

  /** Press on empty grid: a tap adds a note; dragging the mouse draws a selection box. */
  _dragEmpty(e) {
    const from = this._pt(e);
    const mouse = e.pointerType === 'mouse';
    const keep = e.shiftKey || modKey(e) ? [...this.sel] : [];
    let box = null;
    let strayed = false;

    this._follow(e, {
      capture: mouse,
      move: pt => {
        if (!box) {
          if (Math.hypot(pt.x - from.x, pt.y - from.y) < 6) return false;
          strayed = true;
          if (!mouse) return false; // a finger that moves is scrolling
          box = h('div', { class: 'marquee' });
          this.grid.append(box);
        }
        const x0 = Math.min(from.x, pt.x);
        const x1 = Math.max(from.x, pt.x);
        const y0 = Math.min(from.y, pt.y);
        const y1 = Math.max(from.y, pt.y);
        box.style.cssText = `left:${x0}px;top:${y0}px;width:${x1 - x0}px;height:${y1 - y0}px`;
        const r0 = Math.floor(y0 / this.rh);
        const r1 = Math.floor(y1 / this.rh);
        const inside = this.track.notes.filter(n => {
          if (!this._shown(n)) return false;
          const row = this.rowOf.get(n.p);
          return row >= r0 && row <= r1 && n.s * this.sw < x1 && (n.s + n.l) * this.sw > x0;
        });
        this._select([...keep, ...inside], { mark: false });
        return true;
      },
      end: lifted => {
        if (box) {
          box.remove();
          if (this.sel.size) this._setMark(span(this.sel).s);
        } else if (lifted && !strayed) this._tapEmpty(from, e);
      },
    });
  },

  _tapEmpty(pt, e) {
    const t = this.track;
    const drum = t.type === 'drums';
    const step = Math.floor(pt.x / this.sw);
    const row = Math.floor(pt.y / this.rh);
    if (step < 0 || step >= store.steps || row < 0 || row >= this.rows.length) return;
    const p = this.rows[row];
    if (this._twice(e, step, p, true)) return; // second half of a double-click
    if (this.sel.size > 1) { // with several notes selected, a click on nothing only lets go of them
      this._select([]);
      this._setMark(step);
      return;
    }
    const note = { s: step, l: drum ? 1 : Math.min(this.len, this._room(step, p)), p, v: VEL };
    store.snapshot(t);
    t.notes.push(note);
    this.sel = new Set(drum ? [] : [note]);
    this._setMark(step);
    engine.preview(t, p, note.l);
    store.changed('notes', t);
  },

  _tapNote(n, e, held) {
    const t = this.track;
    if (e.shiftKey || modKey(e)) {
      const next = new Set(this.sel);
      if (!next.delete(n)) next.add(n);
      return this._select(next);
    }
    const twice = this._twice(e, n.s, n.p);
    if (t.type === 'drums') {
      if (!twice) this._remove([n]); // a hit is added and removed by a single tap
      return;
    }
    // Melodic notes: a double-click deletes, as in Live. Without a mouse, tap the selected note again.
    const again = e.pointerType === 'mouse' ? twice && !twice.added : this.sel.size === 1 && this.sel.has(n) && held < 350;
    if (again) return this._remove([n]);
    this._select([n]);
    engine.preview(t, n.p, n.l, n.v);
  },

  /** For the second mouse click of a double-click on one cell: the first click. Otherwise null. */
  _twice(e, step, pitch, added = false) {
    if (e.pointerType !== 'mouse') return null;
    const now = performance.now();
    const last = this._click;
    const first = last && last.step === step && last.pitch === pitch && now - last.at <= 400 ? last : null;
    this._click = first ? null : { step, pitch, at: now, added };
    return first;
  },

  _remove(notes) {
    const t = this.track;
    const gone = new Set(notes);
    if (!gone.size) return;
    store.snapshot(t);
    t.notes = t.notes.filter(n => !gone.has(n));
    store.changed('notes', t);
  },

  // ---- commands: the toolbar and the keyboard shortcuts ----

  _setLength(v) {
    this.len = v;
    const t = this.track;
    const next = [...this.sel].map(n => [n, Math.min(v, this._room(n.s, n.p, n))]).filter(([n, l]) => l !== n.l);
    if (next.length) {
      store.snapshot(t);
      for (const [n, l] of next) n.l = l;
      engine.preview(t, next[0][0].p, next[0][1]);
      store.changed('notes', t);
    }
    this._syncLengths();
  },

  _syncLengths() {
    if (!this.lengths) return;
    const ls = new Set([...this.sel].map(n => n.l));
    const v = !this.sel.size ? this.len : ls.size === 1 ? [...ls][0] : 0;
    for (const b of this.lengths.children) b.setAttribute('aria-pressed', String(Number(b.dataset.v) === v));
  },

  /** Move the selection by steps and rows, or not at all if it would leave the grid. */
  _shift(ds, dr) {
    const t = this.track;
    const group = [...this.sel];
    if (!group.length) return;
    const rows = group.map(n => this.rowOf.get(n.p));
    const fits = Math.min(...group.map(n => n.s)) + ds >= 0
      && Math.max(...group.map(n => n.s + Math.min(n.l, store.steps - n.s))) + ds <= store.steps
      && Math.min(...rows) + dr >= 0 && Math.max(...rows) + dr < this.rows.length;
    if (!fits) return;
    store.snapshot(t, { tag: 'nudge' });
    group.forEach((n, i) => {
      n.s += ds;
      n.p = this.rows[rows[i] + dr];
    });
    settle(t.notes, this.sel, store.steps);
    if (dr) engine.preview(t, group[0].p, 1, group[0].v);
    this._setMark(span(group).s);
    store.changed('notes', t);
    this._reveal();
  },

  /** Make the selected notes a step longer or shorter. */
  _stretch(d) {
    const t = this.track;
    const group = [...this.sel];
    if (t.type === 'drums' || !group.length) return;
    const next = group.map(n => clamp(n.l + d, 1, Math.max(1, this._room(n.s, n.p, n))));
    if (next.every((l, i) => l === group[i].l)) return;
    store.snapshot(t, { tag: 'stretch' });
    group.forEach((n, i) => { n.l = next[i]; });
    this.len = group[0].l;
    store.changed('notes', t);
  },

  _velocity(d) {
    const t = this.track;
    const group = [...this.sel];
    if (!group.length) return;
    const next = group.map(n => clamp(Math.round(((n.v ?? VEL) + d) * 20) / 20, 0.1, 1));
    if (next.every((v, i) => v === (group[i].v ?? VEL))) return;
    store.snapshot(t, { tag: 'velocity' });
    group.forEach((n, i) => { n.v = next[i]; });
    engine.preview(t, group[0].p, group[0].l, group[0].v);
    toast(`Velocity ${Math.round(group[0].v * 127)}`);
    store.changed('notes', t);
  },

  /** Deactivated notes stay in the grid but make no sound. */
  _toggleActive() {
    const t = this.track;
    const group = [...this.sel];
    if (!group.length) return;
    const off = group.some(n => !n.m);
    store.snapshot(t);
    for (const n of group) {
      if (off) n.m = true;
      else delete n.m;
    }
    store.changed('notes', t);
  },

  _copy() {
    if (!this.sel.size) return false;
    clipboard = { ...lift(this.sel), drums: this.track.type === 'drums' };
    return true;
  },

  /** Paste at the insert marker, which then moves to the end of what was pasted. */
  _paste() {
    const t = this.track;
    if (!clipboard) return;
    const drum = t.type === 'drums';
    if (clipboard.drums !== drum) {
      return toast(drum ? 'Those notes were copied from an instrument and do not fit a drum track.' : 'Those hits were copied from a drum track and do not fit an instrument.');
    }
    const fresh = drop(clipboard, this.mark, store.steps, p => this.rowOf.has(p), drum ? null : KINDS[t.type]);
    if (!fresh.length) return toast('The insert marker is at the end of the loop. Click the ruler to move it.');
    store.snapshot(t);
    t.notes.push(...fresh);
    settle(t.notes, new Set(fresh), store.steps);
    this.sel = new Set(fresh);
    this._setMark(this.mark + clipboard.len);
    store.changed('notes', t);
    this._reveal();
  },

  /** Put a copy of the selection straight after it and select the copy, so it can be repeated. */
  _duplicate() {
    const t = this.track;
    const group = [...this.sel];
    if (!group.length) return;
    const by = stride(group);
    const fresh = group.map(n => ({ ...n, s: n.s + by })).filter(n => n.s < store.steps);
    if (!fresh.length) return toast('There is no room left in the loop for a copy.');
    store.snapshot(t);
    t.notes.push(...fresh);
    settle(t.notes, new Set(fresh), store.steps);
    this._select(fresh);
    store.changed('notes', t);
    this._reveal();
  },

  /** Split at the insert marker where it crosses a note; otherwise chop the selection into 16ths. */
  _split() {
    const t = this.track;
    if (t.type === 'drums') return toast('Drum hits are one step long and cannot be split.');
    const reach = this.sel.size ? [...this.sel] : t.notes.filter(n => this._shown(n));
    const cut = reach.filter(n => n.s < this.mark && this.mark < n.s + n.l);
    const long = [...this.sel].filter(n => n.l > 1);
    if (!cut.length && !long.length) {
      return toast(this.sel.size ? 'Those notes are already a 16th long.' : 'Select notes to chop them, or click the ruler where a note should be split.');
    }
    store.snapshot(t);
    const made = cut.length ? split(t.notes, cut, this.mark) : chop(t.notes, long);
    this._select([...this.sel, ...made], { mark: false });
    store.changed('notes', t);
  },

  /** Merge selected notes of the same pitch into one. */
  _join() {
    const t = this.track;
    const group = [...this.sel];
    if (t.type === 'drums') return;
    if (group.length === new Set(group.map(n => n.p)).size) return toast('Select two or more notes of the same pitch to join them.');
    store.snapshot(t);
    const kept = join(t.notes, group);
    settle(t.notes, new Set(kept), store.steps);
    this._select(kept);
    store.changed('notes', t);
  },

  /** Step the selection to a neighbouring note: along its row first, else the nearest in time. */
  _hop(dx, dy) {
    const t = this.track;
    const all = t.notes.filter(n => this._shown(n)).sort((a, b) => a.s - b.s || b.p - a.p);
    if (!all.length) return;
    const cur = [...this.sel].sort((a, b) => a.s - b.s)[0];
    let next;
    if (!cur) next = dx + dy > 0 ? all[0] : all[all.length - 1];
    else if (dx) {
      const ahead = n => (dx > 0 ? n.s > cur.s : n.s < cur.s);
      const pick = list => (dx > 0 ? list[0] : list[list.length - 1]);
      next = pick(all.filter(n => n.p === cur.p && ahead(n))) || pick(all.filter(ahead));
    } else {
      for (let r = this.rowOf.get(cur.p) + dy; r >= 0 && r < this.rows.length && !next; r += dy) {
        next = all.filter(n => n.p === this.rows[r]).sort((a, b) => Math.abs(a.s - cur.s) - Math.abs(b.s - cur.s))[0];
      }
    }
    if (!next) return;
    this._select([next]);
    engine.preview(t, next.p, next.l, next.v);
    this._reveal();
  },

  /** Editing shortcuts, after the note editor in Ableton Live. Returns true when the key was used. */
  shortcut(e) {
    const t = this.track;
    if (!t || this._gesture) return false;
    const mod = modKey(e);
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;

    if (mod && (key === 'z' || key === 'y')) {
      if (key === 'y' || e.shiftKey) store.redo(t);
      else store.undo(t);
      return true;
    }
    if (t.type === 'audio') return false;
    if (key === '?') {
      this.help();
      return true;
    }

    const arrow = ARROWS[e.key];
    if (arrow) {
      const [dx, dy] = arrow;
      if (mod) { if (dy) this._velocity(-dy * 0.05); } // Cmd+Left/Right would otherwise leave the page
      else if (e.altKey) this._hop(dx, dy);
      else if (!this.sel.size) { if (dx) this._setMark(Math.min(this.mark + dx, store.steps - 1)); }
      else if (dy) this._shift(0, dy * (e.shiftKey && t.type !== 'drums' ? 12 : 1));
      else if (e.shiftKey) this._stretch(dx);
      else this._shift(dx, 0);
      return true;
    }

    const shown = () => t.notes.filter(n => this._shown(n));
    const commands = mod ? {
      a: () => this._select(e.shiftKey ? shown().filter(n => !this.sel.has(n)) : shown()),
      c: () => this._copy(),
      x: () => this._copy() && this._remove(this.sel),
      v: () => this._paste(),
      d: () => this._duplicate(),
      e: () => this._split(),
      j: () => this._join(),
    } : {
      Delete: () => this._remove(this.sel),
      Backspace: () => this._remove(this.sel),
      Escape: () => this._select([]),
      Home: () => this._setMark(0),
      End: () => {
        const all = shown();
        this._setMark(all.length ? Math.min(span(all).e, store.steps) : 0);
      },
      0: () => this._toggleActive(),
    };
    const run = !e.altKey && Object.hasOwn(commands, key) && commands[key];
    if (!run) return false;
    if (!e.repeat) run();
    return true;
  },

  /** The list of mouse and keyboard controls, shown from the toolbar or with the ? key. */
  help() {
    if ($('#sheets').childElementCount) return;
    const drum = this.track?.type === 'drums';
    const names = MAC
      ? { mod: '⌘', shift: '⇧', alt: '⌥', del: '⌫' }
      : { mod: 'Ctrl', shift: 'Shift', alt: 'Alt', del: 'Del' };
    const k = (...parts) => parts.map(p => names[p] ?? p).join(MAC ? '' : '+');
    const held = (key, action) => names[key] + (MAC ? '-' : '+') + action;
    const section = (title, rows) => [
      h('h3', null, title),
      h('dl', { class: 'keys' }, rows.filter(Boolean).map(([keys, text]) => [
        h('dt', null, [].concat(keys).map(x => h('kbd', null, x))),
        h('dd', null, text),
      ])),
    ];
    openSheet({
      title: 'Piano roll controls',
      wide: true,
      body: [
        section('Mouse', [
          ['Click', drum ? 'Add a hit in an empty cell, or remove the hit under the pointer' : 'Add a note in empty space, or select the note under the pointer'],
          !drum && ['Double-click', 'Delete a note'],
          [[held('shift', 'click'), held('mod', 'click')], 'Add a note to the selection, or take it out'],
          ['Drag empty space', 'Select every note the box touches'],
          ['Drag a note', 'Move it, together with the rest of the selection'],
          !drum && ['Drag a note end', 'Make the selected notes longer or shorter'],
          [held(MAC ? 'alt' : 'mod', 'drag'), 'Leave a copy behind while moving'],
          ['Click the ruler', 'Place the insert marker'],
        ]),
        section('Edit', [
          [[k('mod', 'Z'), MAC ? k('shift', 'mod', 'Z') : k('mod', 'Y')], 'Undo, redo'],
          [[k('mod', 'C'), k('mod', 'X'), k('mod', 'V')], 'Copy, cut, paste at the insert marker'],
          [k('mod', 'D'), 'Duplicate the selection after itself'],
          [k('del'), 'Delete the selection'],
          !drum && [k('mod', 'E'), 'Split at the insert marker, or chop the selection into 16ths'],
          !drum && [k('mod', 'J'), 'Join selected notes of the same pitch'],
          ['0', 'Deactivate the selection, or bring it back'],
        ]),
        section('Move and resize', [
          [['←', '→'], 'Move by a 16th. With nothing selected, move the insert marker'],
          [['↑', '↓'], drum ? 'Move to the next drum' : 'Move by a semitone'],
          !drum && [[k('shift', '↑'), k('shift', '↓')], 'Move by an octave'],
          !drum && [[k('shift', '←'), k('shift', '→')], 'Shorter, longer'],
          [[k('mod', '↑'), k('mod', '↓')], 'Louder, quieter'],
        ]),
        section('Select', [
          [k('mod', 'A'), 'Select all'],
          [k('shift', 'mod', 'A'), 'Invert the selection'],
          [[k('alt', '←'), k('alt', '→')], 'Previous or next note'],
          [[k('alt', '↑'), k('alt', '↓')], 'Nearest note above or below'],
          ['Esc', 'Deselect'],
          [['Home', 'End'], 'Insert marker to the start, or to the end of the notes'],
        ]),
        section('Play', [
          ['Space', 'Play or stop'],
          [drum ? 'Q W E R  A S D F' : 'A W S E D F …', drum ? 'Play the pads' : 'Play the keyboard'],
        ]),
      ],
    });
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
