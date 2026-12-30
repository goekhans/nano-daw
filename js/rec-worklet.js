// Runs on the audio thread. Hands raw microphone samples to the page in blocks,
// each tagged with the exact frame it started on, so takes can be lined up with the loop.
class Rec extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 2048;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.f0 = 0;
    this.on = true;
    this.port.onmessage = () => { this.on = false; };
  }

  process(inputs) {
    if (!this.on) return false;
    const ch = inputs[0] && inputs[0][0];
    const len = ch ? ch.length : 128;
    if (this.n + len > this.size) this.flush();
    if (this.n === 0) this.f0 = currentFrame;
    if (ch) this.buf.set(ch, this.n);
    this.n += len;
    if (this.n >= this.size) this.flush();
    return true;
  }

  flush() {
    this.port.postMessage({ f: this.f0, d: this.buf.subarray(0, this.n).slice() });
    this.buf.fill(0);
    this.n = 0;
  }
}

registerProcessor('rec', Rec);
