// All instrument sounds are generated here. Nothing is downloaded.
// Every voice returns { stop(time) } so the same code serves scheduled notes and live pads.

const mtof = m => 440 * 2 ** ((m - 69) / 12);
const NOOP = { stop() {} };

// Plucked-string settings (Karplus-Strong): a = loop damping, tone = pick brightness,
// t60 = seconds until the note has died away, lp = output filter, rel = damping on release.
const PLUCK = {
  guitar: { a: 0.2, tone: 0.55, t60: 4, dur: 3, lp: 5200, level: 0.75, rel: 0.07 },
  bass: { a: 0.6, tone: 0.3, t60: 3.2, dur: 3, lp: 1300, level: 1.2, rel: 0.035 },
};

export class Synth {
  constructor(ctx) {
    this.ctx = ctx;
    this.plucks = new Map();
    this.openHat = null;

    const n = ctx.createBuffer(1, ctx.sampleRate * 1.5, ctx.sampleRate);
    const d = n.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    this.noise = n;

    this.wave = ctx.createPeriodicWave(
      new Float32Array(12),
      Float32Array.from([0, 1, 0.55, 0.28, 0.16, 0.1, 0.06, 0.04, 0.03, 0.02, 0.012, 0.008]),
    );
  }

  /** Scheduled note with a known length. */
  play(type, out, pitch, t, dur, vel = 0.85) {
    this.on(type, out, pitch, t, vel).stop(t + dur);
  }

  /** Start a note; call stop(time) on the result to release it. */
  on(type, out, pitch, t, vel = 0.85) {
    if (type === 'drums') return this.drum(out, pitch, t, vel);
    if (type === 'keys') return this.keys(out, pitch, t, vel);
    return this.pluck(type, out, pitch, t, vel);
  }

  // ---- drums ----

  _noise(out, t, dur, filterType, freq, q = 0.7) {
    const { ctx } = this;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = filterType;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    src.connect(f).connect(g).connect(out);
    src.start(t, Math.random());
    src.stop(t + dur + 0.05);
    return g;
  }

  _tone(out, t, type, f0, f1, sweep, peak, decay) {
    const { ctx } = this;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + sweep);
    const g = ctx.createGain();
    g.gain.setValueAtTime(peak, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + decay);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + decay + 0.03);
  }

  drum(out, pitch, t, vel) {
    const decay = (g, peak, d) => {
      g.gain.setValueAtTime(peak, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + d);
    };
    switch (pitch) {
      case 36: // kick: low thump plus a higher knock that small speakers can reproduce
        this._tone(out, t, 'sine', 165, 46, 0.12, vel * 0.85, 0.42);
        this._tone(out, t, 'triangle', 340, 90, 0.05, vel * 0.32, 0.08);
        break;
      case 38: // snare
        decay(this._noise(out, t, 0.2, 'highpass', 1400), vel * 0.5, 0.19);
        this._tone(out, t, 'triangle', 215, 130, 0.07, vel * 0.45, 0.11);
        break;
      case 39: { // clap: three quick bursts and a tail
        const g = this._noise(out, t, 0.3, 'bandpass', 1500, 0.9).gain;
        for (let i = 0; i < 3; i++) {
          g.setValueAtTime(vel * 0.9, t + i * 0.011);
          g.exponentialRampToValueAtTime(vel * 0.12, t + i * 0.011 + 0.009);
        }
        g.setValueAtTime(vel * 0.9, t + 0.034);
        g.exponentialRampToValueAtTime(0.001, t + 0.24);
        break;
      }
      case 42: // closed hat, chokes a ringing open hat
        if (this.openHat && this.openHat.t < t) {
          const g = this.openHat.gain;
          if (g.cancelAndHoldAtTime) g.cancelAndHoldAtTime(t);
          else g.cancelScheduledValues(t);
          g.setTargetAtTime(0, t, 0.008);
          this.openHat = null;
        }
        decay(this._noise(out, t, 0.06, 'highpass', 7800), vel * 0.33, 0.05);
        break;
      case 46: { // open hat
        const g = this._noise(out, t, 0.4, 'highpass', 7200);
        decay(g, vel * 0.3, 0.36);
        this.openHat = { gain: g.gain, t };
        break;
      }
      case 45: // low tom
        this._tone(out, t, 'sine', 135, 78, 0.22, vel * 0.85, 0.34);
        break;
      case 50: // high tom
        this._tone(out, t, 'sine', 215, 130, 0.18, vel * 0.8, 0.28);
        break;
      case 49: // crash
        decay(this._noise(out, t, 1.3, 'highpass', 5200), vel * 0.32, 1.25);
        decay(this._noise(out, t, 0.5, 'bandpass', 3400, 1.2), vel * 0.2, 0.45);
        break;
    }
    return NOOP;
  }

  // ---- guitar and bass: plucked string, rendered once per pitch and cached ----

  _pluckBuffer(type, pitch) {
    const key = type + pitch;
    let hit = this.plucks.get(key);
    if (hit) return hit;

    const p = PLUCK[type];
    const sr = this.ctx.sampleRate;
    const freq = mtof(pitch);
    const lag = p.a / (1 - p.a); // delay added by the damping filter, in samples
    const N = Math.max(2, Math.round(sr / freq - lag));
    const len = Math.floor(sr * p.dur);
    const buf = this.ctx.createBuffer(1, len, sr);
    const y = buf.getChannelData(0);

    // Pick noise from a fixed seed, so each pitch sounds the same every time.
    let seed = 22222;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 1073741823.5) - 1;
    let lp = 0;
    let mean = 0;
    for (let i = 0; i < N; i++) {
      lp += p.tone * (rnd() - lp);
      y[i] = lp;
      mean += lp;
    }
    mean /= N;
    let peak = 1e-6;
    for (let i = 0; i < N; i++) {
      y[i] -= mean;
      peak = Math.max(peak, Math.abs(y[i]));
    }
    for (let i = 0; i < N; i++) y[i] *= 0.9 / peak;

    const rho = 10 ** (-3 / (p.t60 * freq));
    let z = 0;
    for (let i = N; i < len; i++) {
      z = (1 - p.a) * y[i - N] + p.a * z;
      y[i] = rho * z;
    }
    const fade = Math.floor(sr * 0.05);
    for (let i = 0; i < fade; i++) y[len - 1 - i] *= i / fade;

    // The string length is a whole number of samples; the playback rate corrects the tuning.
    hit = { buf, rate: freq / (sr / (N + lag)) };
    this.plucks.set(key, hit);
    return hit;
  }

  pluck(type, out, pitch, t, vel) {
    const { ctx } = this;
    const p = PLUCK[type];
    const { buf, rate } = this._pluckBuffer(type, pitch);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = p.lp;
    f.Q.value = 0.4;
    const g = ctx.createGain();
    g.gain.setValueAtTime(vel * p.level, t);
    src.connect(f).connect(g).connect(out);
    src.start(t);
    return {
      stop: tt => {
        g.gain.setTargetAtTime(0, tt, p.rel);
        src.stop(tt + p.rel * 8);
      },
    };
  }

  // ---- keys: piano-like tone, bright attack that mellows as it decays ----

  keys(out, pitch, t, vel) {
    const { ctx } = this;
    const f = mtof(pitch);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.5;
    lp.frequency.setValueAtTime(Math.min(f * (4 + 9 * vel), 14000), t);
    lp.frequency.setTargetAtTime(Math.max(f * 2, 500), t, 0.3);

    const peak = vel * 0.27;
    const tau = Math.min(2.2, Math.max(0.45, 2.2 - (pitch - 36) * 0.03));
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + 0.004);
    g.gain.setTargetAtTime(0, t + 0.004, tau);

    const oscs = [-4, 4].map(cents => {
      const o = ctx.createOscillator();
      o.setPeriodicWave(this.wave);
      o.frequency.value = f;
      o.detune.value = cents;
      o.connect(lp);
      o.start(t);
      o.stop(t + 12);
      return o;
    });
    lp.connect(g).connect(out);

    return {
      stop: tt => {
        g.gain.setTargetAtTime(0, tt, 0.07);
        for (const o of oscs) o.stop(tt + 0.6);
      },
    };
  }
}
