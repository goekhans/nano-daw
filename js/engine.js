// Playback: one shared clock steps through the loop in 16th notes and schedules
// every track slightly ahead of time, so timing stays tight even when the UI is busy.
import { Synth } from './synth.js';
import { startMic } from './recorder.js';
import { store, STEPS_PER_BAR } from './store.js';

const LOOKAHEAD = 0.2; // seconds scheduled ahead
const TICK = 25; // ms between scheduler runs
const COUNT_IN = -STEPS_PER_BAR; // one bar

class Engine {
  ctx = null;
  playing = false;
  armed = null; // id of the instrument track that live playing is recorded into
  rec = null; // audio take in progress
  #outs = new Map();
  #buffers = new Map();
  #holds = new Map();
  #subs = new Set();
  #anchor = { abs: 0, time: 0 };
  #abs = 0;
  #next = 0;
  #timer = 0;
  #wake = null;

  onChange(fn) { this.#subs.add(fn); }
  #emit() { this.#subs.forEach(fn => fn()); }

  /** Create or wake the audio context. Must first be called from a tap. */
  wake() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = (this.ctx = new AC({ latencyHint: 'interactive' }));
      this.master = ctx.createGain();
      this.master.gain.value = 0.9;
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -9;
      limiter.knee.value = 6;
      limiter.ratio.value = 14;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.15;
      // The limiter adds make-up gain of its own; the trim after it leaves room for sharp attacks.
      const trim = ctx.createGain();
      trim.gain.value = 0.8;
      this.master.connect(limiter).connect(trim).connect(ctx.destination);
      this.synth = new Synth(ctx);
      this.#session('playback');
    }
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  // iOS: "playback" keeps sound on with the ring switch off.
  #session(type) {
    try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* not supported */ }
  }

  /** Delay between scheduling a sound and hearing it. */
  get outLatency() {
    return (this.ctx?.outputLatency || 0) + (this.ctx?.baseLatency || 0);
  }

  get stepDur() {
    return 60 / store.session.bpm / 4;
  }

  // ---- mixer ----

  out(id) {
    let g = this.#outs.get(id);
    if (!g) {
      g = this.ctx.createGain();
      g.gain.value = this.#level(id);
      g.connect(this.master);
      this.#outs.set(id, g);
    }
    return g;
  }

  #level(id) {
    if (id === 'click') return 0.5;
    const tracks = store.session.tracks;
    const t = tracks.find(x => x.id === id);
    if (!t) return 0;
    const solo = tracks.some(x => x.solo);
    return (solo ? t.solo : !t.mute) ? t.volume * t.volume * 1.25 : 0;
  }

  syncMix() {
    if (!this.ctx) return;
    for (const [id, g] of this.#outs) g.gain.setTargetAtTime(this.#level(id), this.ctx.currentTime, 0.015);
  }

  #silence() {
    const now = this.ctx.currentTime;
    for (const g of this.#outs.values()) {
      g.gain.cancelScheduledValues(now);
      g.gain.setTargetAtTime(0, now, 0.008);
      setTimeout(() => g.disconnect(), 200);
    }
    this.#outs.clear();
  }

  // ---- transport ----

  async play({ countIn = false } = {}) {
    const ctx = this.wake();
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
    if (this.playing) return;
    this.playing = true;
    this.#abs = countIn ? COUNT_IN : 0;
    this.#next = ctx.currentTime + 0.08;
    this.#anchor = { abs: this.#abs, time: this.#next };
    this.#timer = setInterval(() => this.#tick(), TICK);
    this.#tick();
    navigator.wakeLock?.request('screen').then(l => { this.#wake = l; }).catch(() => {});
    this.#emit();
  }

  stop() {
    if (!this.playing) return;
    this.playing = false;
    clearInterval(this.#timer);
    if (this.rec) this.#finishTake();
    this.armed = null;
    this.#holds.clear();
    this.#silence();
    this.#wake?.release().catch(() => {});
    this.#wake = null;
    this.#emit();
  }

  toggle() {
    return this.playing ? this.stop() : this.play();
  }

  /** A different session was opened: stop and forget its audio. */
  reset() {
    this.stop();
    this.#buffers.clear();
  }

  #tick() {
    const ctx = this.ctx;
    const sd = this.stepDur;
    // If the timer was held up (tab in the background), skip ahead instead of playing a burst.
    if (this.#next < ctx.currentTime - 0.1) {
      const missed = Math.ceil((ctx.currentTime - this.#next) / sd);
      this.#abs += missed;
      this.#next += missed * sd;
    }
    while (this.#next < ctx.currentTime + LOOKAHEAD) {
      this.#anchor = { abs: this.#abs, time: this.#next };
      this.#step(this.#abs, this.#next);
      this.#next += this.stepDur;
      this.#abs++;
    }
    const r = this.rec;
    if (r?.state === 'tail' && ctx.currentTime > r.t0 + r.dur + r.latency + 0.07) this.#finishTake();
  }

  #step(abs, t) {
    const s = store.session;
    const total = store.steps;
    const sd = this.stepDur;

    if (abs < 0) {
      if (abs % 4 === 0) this.#click(t, abs === COUNT_IN);
      return;
    }
    const step = abs % total;
    if (step === 0) this.#loopStart(t, total * sd);
    if (s.metronome && step % 4 === 0) this.#click(t, step % STEPS_PER_BAR === 0);

    for (const tr of s.tracks) {
      if (tr.type === 'audio') {
        if (this.rec?.trackId === tr.id || !tr.audio) continue;
        if (step % tr.audio.steps === 0) this.#clip(tr, t, 0, Math.min(tr.audio.steps, total - step));
        continue;
      }
      for (const n of tr.notes) {
        if (n.s !== step || n.m) continue;
        const hold = this.#holds.get(n);
        if (hold) {
          this.#holds.delete(n);
          if (hold > t) continue; // just played live; don't sound it twice
        }
        this.synth.play(tr.type, this.out(tr.id), n.p, t, n.l * sd, n.v);
      }
    }
  }

  #click(t, accent) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = accent ? 1760 : 1175;
    g.gain.setValueAtTime(accent ? 0.9 : 0.55, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
    o.connect(g).connect(this.out('click'));
    o.start(t);
    o.stop(t + 0.05);
  }

  /** Position in 16th steps since the loop first started; negative during the count-in. */
  #posAt(time) {
    return this.#anchor.abs + (time - this.#anchor.time) / this.stepDur;
  }

  /** What the listener hears right now: { step } inside the loop, or { countIn: beats left }. */
  position() {
    if (!this.playing) return null;
    const pos = this.#posAt(this.ctx.currentTime - this.outLatency);
    if (pos < 0) return { countIn: Math.min(4, Math.ceil(-pos / 4)) };
    return { step: pos % store.steps };
  }

  // ---- audio clips ----

  #buffer(id) {
    let buf = this.#buffers.get(id);
    if (!buf) {
      const clip = store.clips.get(id);
      if (!clip) return null;
      buf = this.ctx.createBuffer(1, clip.pcm.length, clip.sampleRate);
      buf.getChannelData(0).set(clip.pcm);
      this.#buffers.set(id, buf);
    }
    return buf;
  }

  /** Play a clip from `fromStep` (within the clip) for `steps` steps, starting at time t. */
  #clip(tr, t, fromStep, steps) {
    const c = tr.audio;
    const buf = this.#buffer(c.id);
    if (!buf) return;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    // Changing the tempo after recording speeds the take up or down with it.
    src.playbackRate.value = store.session.bpm / c.bpm;
    const off = (c.offset || 0) + fromStep * (60 / c.bpm / 4);
    src.connect(this.out(tr.id));
    src.start(t, ((off % buf.duration) + buf.duration) % buf.duration);
    src.stop(t + steps * this.stepDur);
  }

  /** Start a clip mid-loop, right now (used after a take lands or a clip changes). */
  startClipNow(tr) {
    if (!this.playing || !tr.audio) return;
    const t = this.ctx.currentTime + 0.03;
    const pos = this.#posAt(t);
    if (pos < 0) return;
    const step = pos % store.steps;
    const inClip = step % tr.audio.steps;
    const left = Math.min(tr.audio.steps - inClip, store.steps - step);
    if (left > 0.25) this.#clip(tr, t, inClip, left);
  }

  // ---- recording an audio take ----

  /** Latency correction the user has dialled in for this device, in seconds. */
  get micTrim() {
    return (parseFloat(localStorage.getItem('nd.trim')) || 0) / 1000;
  }

  set micTrim(sec) {
    localStorage.setItem('nd.trim', String(Math.round(sec * 1000)));
  }

  async recordAudio(track) {
    if (this.rec) return;
    this.wake();
    this.rec = { trackId: track.id, state: 'opening' };
    this.#emit();
    let mic;
    this.#session('play-and-record');
    try {
      mic = await startMic(this.ctx);
    } catch (err) {
      this.rec = null;
      this.#session('playback');
      this.#emit();
      throw err;
    }
    if (this.rec?.state !== 'opening') { mic.stop(); return; } // cancelled meanwhile
    Object.assign(this.rec, {
      state: 'armed', mic,
      latency: this.outLatency + mic.inputLatency + this.micTrim,
    });
    this.#emit();
    if (!this.playing) await this.play({ countIn: true });
  }

  cancelTake() {
    if (!this.rec) return;
    if (this.rec.state === 'opening') { this.rec = null; this.#emit(); return; }
    this.#finishTake();
  }

  #loopStart(t, dur) {
    const r = this.rec;
    if (r?.state === 'armed') {
      Object.assign(r, { state: 'rec', t0: t, dur, bpm: store.session.bpm, steps: store.steps });
    } else if (r?.state === 'rec') {
      r.state = 'tail'; // one full pass captured; wait for the last samples to arrive
    }
  }

  /** 'opening' | 'ready' (waiting for the loop start) | 'rec' | null, as the listener experiences it. */
  takeState() {
    const r = this.rec;
    if (!r) return null;
    if (r.state === 'opening') return 'opening';
    if (r.t0 == null || this.ctx.currentTime < r.t0 + this.outLatency) return 'ready';
    return 'rec';
  }

  #finishTake() {
    const r = this.rec;
    this.rec = null;
    const chunks = r.mic ? r.mic.stop() : [];
    this.#session('playback');
    this.#emit();
    if (r.t0 == null) return;

    // Cut exactly one loop out of the stream, shifted by the round-trip latency.
    const sr = this.ctx.sampleRate;
    const start = Math.round((r.t0 + r.latency) * sr);
    const len = Math.round(r.dur * sr);
    const pcm = new Float32Array(len);
    let got = 0;
    for (const c of chunks) {
      const a = Math.max(c.f, start);
      const b = Math.min(c.f + c.d.length, start + len);
      if (b <= a) continue;
      pcm.set(c.d.subarray(a - c.f, b - c.f), a - start);
      got = Math.max(got, b - start);
    }
    if (got < sr * 0.3) return; // stopped before anything useful was captured

    // Short fades so the loop point never clicks.
    const fade = Math.min(Math.floor(sr * 0.006), len >> 1);
    for (let i = 0; i < fade; i++) {
      pcm[i] *= i / fade;
      pcm[len - 1 - i] *= i / fade;
    }
    const track = store.track(r.trackId);
    if (!track) return;
    store.setAudio(track, pcm, sr, { bpm: r.bpm, steps: r.steps, src: 'mic' });
    this.startClipNow(track);
  }

  // ---- live playing ----

  /** Toggle recording of live pad/key playing into an instrument track. */
  async arm(track) {
    if (this.armed === track.id) { this.armed = null; this.#emit(); return; }
    this.armed = track.id;
    store.snapshot(track);
    this.#emit();
    if (!this.playing) await this.play({ countIn: true });
  }

  /** A pad or key went down. Returns a function to call when it is released. */
  noteOn(track, pitch, vel = 0.85) {
    const ctx = this.wake();
    const now = ctx.currentTime;
    const voice = this.synth.on(track.type, this.out(track.id), pitch, now, vel);

    let note = null;
    const total = store.steps;
    if (this.playing && this.armed === track.id) {
      // The player is in time with what they hear, which left the scheduler a moment ago.
      const pos = this.#posAt(now - this.outLatency);
      if (pos > -0.5) {
        const step = ((Math.round(pos) % total) + total) % total;
        note = track.notes.find(n => n.s === step && n.p === pitch);
        if (!note) {
          note = { s: step, l: 1, p: pitch, v: vel };
          track.notes.push(note);
        }
        delete note.m; // playing a deactivated note brings it back
        this.#holds.set(note, now + this.stepDur + 0.2);
        store.changed('notes', track);
      }
    }
    return () => {
      const end = ctx.currentTime;
      voice.stop(end);
      if (note && track.type !== 'drums' && track.notes.includes(note)) {
        const len = Math.max(1, Math.round((end - now) / this.stepDur));
        note.l = Math.min(len, total - note.s);
        store.changed('notes', track);
      }
    };
  }

  /** Short audition of one note (tapping in the piano roll). */
  preview(track, pitch, steps = 2, vel = 0.8) {
    const ctx = this.wake();
    const t = ctx.currentTime;
    this.synth.play(track.type, this.out(track.id), pitch, t, Math.min(0.6, steps * this.stepDur), vel);
  }
}

export const engine = new Engine();
