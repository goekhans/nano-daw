// The session model, every change to it, autosave and undo.
import * as db from './db.js';

export const MAX_TRACKS = 8;
export const BAR_CHOICES = [1, 2, 4, 8];
export const STEPS_PER_BAR = 16;

// lo/hi: piano-roll range (MIDI note numbers). base: lowest key of the on-screen keyboard.
export const KINDS = {
  audio: { label: 'Audio', hint: 'Record with the mic' },
  drums: { label: 'Drums', hint: 'Pads and grid' },
  bass: { label: 'Bass', hint: 'Plucked bass', lo: 24, hi: 60, base: 36 },
  guitar: { label: 'Guitar', hint: 'Plucked strings', lo: 36, hi: 84, base: 48 },
  keys: { label: 'Keys', hint: 'Piano', lo: 24, hi: 96, base: 60 },
};

// Top row first. Pitches follow General MIDI so exported drum clips map correctly.
export const DRUMS = [
  { p: 49, name: 'Crash' },
  { p: 50, name: 'Hi tom' },
  { p: 45, name: 'Lo tom' },
  { p: 46, name: 'Open hat' },
  { p: 42, name: 'Hat' },
  { p: 39, name: 'Clap' },
  { p: 38, name: 'Snare' },
  { p: 36, name: 'Kick' },
];

export const uid = () =>
  crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function blank() {
  const d = new Date();
  const day = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return {
    id: uid(), name: `Idea ${day} ${time}`, bpm: 100, bars: 2, metronome: true,
    tracks: [], createdAt: Date.now(), updatedAt: Date.now(),
  };
}

class Store {
  session = null;
  saveState = 'saved'; // saved | dirty | saving | error
  clips = new Map(); // audio take id -> { pcm: Float32Array, sampleRate }
  #subs = new Map();
  #undo = new Map();
  #timer = 0;

  on(type, fn) {
    if (!this.#subs.has(type)) this.#subs.set(type, new Set());
    this.#subs.get(type).add(fn);
  }

  emit(type, detail) {
    this.#subs.get(type)?.forEach(fn => fn(detail));
  }

  get steps() {
    return this.session.bars * STEPS_PER_BAR;
  }

  track(id) {
    return this.session.tracks.find(t => t.id === id);
  }

  // ---- sessions ----

  async init() {
    const last = localStorage.getItem('nd.last');
    const s = last ? await db.getSession(last).catch(() => null) : null;
    await this.#use(s || blank());
    navigator.storage?.persist?.().catch(() => {});
  }

  async #use(session) {
    this.session = session;
    this.#undo.clear();
    this.clips.clear();
    this.saveState = 'saved';
    localStorage.setItem('nd.last', session.id);

    // Load this session's takes and drop any that no track points to any more.
    const used = new Set(session.tracks.map(t => t.audio?.id).filter(Boolean));
    try {
      for (const id of await db.audioIds(session.id)) {
        if (!used.has(id)) { db.deleteAudio(id); continue; }
        const rec = await db.getAudio(id);
        if (rec) this.clips.set(id, { pcm: new Float32Array(rec.pcm), sampleRate: rec.sampleRate });
      }
    } catch (err) {
      console.warn('Could not load audio takes', err);
    }
    this.emit('session');
    this.emit('save');
  }

  async newSession() {
    await this.flush();
    await this.#use(blank());
  }

  async openSession(id) {
    await this.flush();
    const s = await db.getSession(id);
    if (s) await this.#use(s);
    return !!s;
  }

  async deleteSession(id) {
    await db.deleteSession(id);
    if (id === this.session.id) await this.#use(blank());
  }

  /** Bring in a session from a backup file as a new copy. */
  async importSession(session, audio) {
    await this.flush();
    session.id = uid();
    session.updatedAt = Date.now();
    for (const t of session.tracks) {
      t.id = uid();
      if (!t.audio) continue;
      const take = audio.get(t.audio.id);
      if (!take) { t.audio = null; continue; }
      t.audio.id = uid();
      await db.putAudio({ id: t.audio.id, sessionId: session.id, sampleRate: take.sampleRate, pcm: take.pcm.buffer });
    }
    await db.putSession(session);
    await this.#use(session);
  }

  changed(what = 'tracks', detail) {
    this.session.updatedAt = Date.now();
    this.saveState = 'dirty';
    this.emit(what, detail);
    this.emit('save');
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.flush(), 600);
  }

  async flush() {
    clearTimeout(this.#timer);
    if (this.saveState !== 'dirty') return;
    this.saveState = 'saving';
    try {
      await db.putSession(JSON.parse(JSON.stringify(this.session)));
      if (this.saveState === 'saving') this.saveState = 'saved';
    } catch (err) {
      console.error('Save failed', err);
      this.saveState = 'error';
    }
    this.emit('save');
  }

  rename(name) {
    this.session.name = name.trim() || this.session.name;
    this.changed('meta');
  }

  setBpm(bpm) {
    this.session.bpm = Math.min(240, Math.max(40, Math.round(bpm)));
    this.changed('meta');
  }

  /**
   * Sets the loop length. Growing the loop repeats what is already there into the new bars,
   * unless they hold notes. Pass what an earlier call returned to replace that change instead
   * of adding to it: trying several lengths in a row then leaves what one jump would have.
   */
  setBars(bars, replacing = null) {
    const s = this.session;
    if (replacing) {
      for (const t of s.tracks) {
        if (t.notes.some(n => replacing.added.has(n))) t.notes = t.notes.filter(n => !replacing.added.has(n));
      }
      s.bars = replacing.from;
    }
    const change = { from: s.bars, added: new Set() };
    const from = s.bars * STEPS_PER_BAR;
    const to = bars * STEPS_PER_BAR;
    if (to > from) {
      for (const t of s.tracks) {
        if (t.type === 'audio' || t.notes.some(n => n.s >= from && n.s < to)) continue;
        const base = t.notes.filter(n => n.s < from);
        for (let off = from; off < to; off += from) {
          for (const n of base) {
            const copy = { ...n, s: n.s + off };
            t.notes.push(copy);
            change.added.add(copy);
          }
        }
      }
    }
    s.bars = bars;
    this.changed('meta');
    this.changed('tracks');
    return change;
  }

  setMetronome(on) {
    this.session.metronome = on;
    this.changed('meta');
  }

  // ---- tracks ----

  addTrack(type) {
    const s = this.session;
    if (s.tracks.length >= MAX_TRACKS) return null;
    const same = s.tracks.filter(t => t.type === type).length;
    const track = {
      id: uid(), type, name: KINDS[type].label + (same ? ` ${same + 1}` : ''),
      volume: 0.8, mute: false, solo: false, notes: [], audio: null,
    };
    s.tracks.push(track);
    this.changed('tracks');
    return track;
  }

  removeTrack(id) {
    const s = this.session;
    s.tracks = s.tracks.filter(t => t.id !== id);
    this.#undo.delete(id);
    this.changed('tracks');
  }

  // ---- undo and redo (per track, kept for this visit only) ----

  #history(track) {
    if (!this.#undo.has(track.id)) this.#undo.set(track.id, { undo: [], redo: [], tag: null, at: 0 });
    return this.#undo.get(track.id);
  }

  /** The part of a track that undo restores, as a string. */
  state(track) {
    return JSON.stringify({ notes: track.notes, audio: track.audio });
  }

  /**
   * Remember the track as it is now, before changing it. Changes with the same `tag` made in
   * quick succession (holding an arrow key) share one step. `state` is for a change that has
   * already happened: pass what state() returned before it.
   */
  snapshot(track, { tag = null, state } = {}) {
    const hist = this.#history(track);
    const now = performance.now();
    const repeat = tag && hist.tag === tag && now - hist.at < 800;
    hist.tag = tag;
    hist.at = now;
    if (repeat) return;
    hist.undo.push(state ?? this.state(track));
    if (hist.undo.length > 60) hist.undo.shift();
    hist.redo.length = 0;
  }

  canUndo(track) {
    return !!this.#undo.get(track.id)?.undo.length;
  }

  canRedo(track) {
    return !!this.#undo.get(track.id)?.redo.length;
  }

  undo(track) {
    return this.#step(track, 'undo', 'redo');
  }

  redo(track) {
    return this.#step(track, 'redo', 'undo');
  }

  #step(track, from, to) {
    const hist = this.#history(track);
    const snap = hist[from].pop();
    if (!snap) return false;
    hist[to].push(this.state(track));
    hist.tag = null;
    Object.assign(track, JSON.parse(snap));
    this.changed('tracks');
    this.changed('notes', track);
    return true;
  }

  // ---- audio takes ----

  async setAudio(track, pcm, sampleRate, meta) {
    this.snapshot(track);
    const id = uid();
    this.clips.set(id, { pcm, sampleRate });
    track.audio = { id, offset: 0, ...meta };
    this.changed('tracks');
    this.changed('notes', track);
    try {
      await db.putAudio({ id, sessionId: this.session.id, sampleRate, pcm: pcm.buffer });
      await this.flush();
    } catch (err) {
      console.error('Could not store the take', err);
      this.saveState = 'error';
      this.emit('save');
    }
    return id;
  }
}

export const store = new Store();
