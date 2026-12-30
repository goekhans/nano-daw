// Microphone capture. Returns raw sample blocks with their start frame.

const ready = new WeakSet();

export async function startMic(ctx) {
  if (!navigator.mediaDevices?.getUserMedia || !ctx.audioWorklet) {
    throw new Error('This browser cannot record audio here. Recording needs HTTPS.');
  }
  // Voice-call processing ruins music, so switch it all off.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  });
  try {
    if (!ready.has(ctx)) {
      await ctx.audioWorklet.addModule(new URL('./rec-worklet.js', import.meta.url));
      ready.add(ctx);
    }
  } catch (err) {
    stream.getTracks().forEach(t => t.stop());
    throw err;
  }

  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'rec', {
    numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit',
  });
  // The worklet only runs while it leads to the output, so route it there silently.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(node).connect(sink).connect(ctx.destination);

  const chunks = [];
  let level = 0;
  node.port.onmessage = e => {
    chunks.push(e.data);
    const d = e.data.d;
    let m = 0;
    for (let i = 0; i < d.length; i += 4) {
      const a = Math.abs(d[i]);
      if (a > m) m = a;
    }
    level = m;
  };

  const settings = stream.getAudioTracks()[0]?.getSettings?.() || {};
  return {
    inputLatency: settings.latency || 0,
    get level() { return level; },
    stop() {
      node.port.postMessage('stop');
      src.disconnect();
      node.disconnect();
      sink.disconnect();
      stream.getTracks().forEach(t => t.stop());
      return chunks;
    },
  };
}
