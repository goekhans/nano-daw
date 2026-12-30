// File output: WAV and MIDI for other DAWs, a zip to hold them, and the session backup format.
import { STEPS_PER_BAR } from './store.js';

const enc = new TextEncoder();
const safe = s => s.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'untitled';

// ---- WAV (16-bit mono) ----

export function wav(pcm, sampleRate) {
  const n = pcm.length;
  const v = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(v.buffer);
}

/** A take as it plays in the loop: the timing nudge is baked in. */
function alignedTake(clip, audio) {
  const { pcm, sampleRate } = clip;
  const shift = Math.round((audio.offset || 0) * sampleRate);
  if (!shift) return pcm;
  const n = pcm.length;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = pcm[(((i + shift) % n) + n) % n];
  return out;
}

// ---- MIDI (one clip per file) ----

const PROGRAM = { bass: 33, guitar: 25, keys: 0 }; // General MIDI: fingered bass, steel guitar, piano

export function midi(track, session) {
  const PPQ = 480;
  const tick = PPQ / 4;
  const total = session.bars * STEPS_PER_BAR;
  const ch = track.type === 'drums' ? 9 : 0;

  const events = [];
  for (const n of track.notes) {
    if (n.s >= total || n.m) continue; // deactivated notes stay out of the file
    const vel = Math.max(1, Math.min(127, Math.round((n.v ?? 0.85) * 127)));
    events.push({ t: n.s * tick, on: 1, b: [0x90 | ch, n.p, vel] });
    events.push({ t: Math.min(n.s + n.l, total) * tick, on: 0, b: [0x80 | ch, n.p, 0] });
  }
  events.sort((a, b) => a.t - b.t || a.on - b.on);

  const vlq = n => {
    const out = [n & 0x7f];
    while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
    return out;
  };
  const meta = (type, data) => [0xff, type, ...vlq(data.length), ...data];
  const us = Math.round(60e6 / session.bpm);

  const body = [
    0, ...meta(0x03, [...enc.encode(track.name)]),
    0, ...meta(0x51, [(us >> 16) & 255, (us >> 8) & 255, us & 255]),
    0, ...meta(0x58, [4, 2, 24, 8]),
  ];
  if (ch === 0) body.push(0, 0xc0, PROGRAM[track.type] ?? 0);
  let last = 0;
  for (const e of events) {
    body.push(...vlq(e.t - last), ...e.b);
    last = e.t;
  }
  // End the track exactly at the loop end so the clip imports at the right length.
  body.push(...vlq(total * tick - last), ...meta(0x2f, []));

  const u32 = n => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  return Uint8Array.from([
    ...enc.encode('MThd'), ...u32(6), 0, 0, 0, 1, PPQ >> 8, PPQ & 255,
    ...enc.encode('MTrk'), ...u32(body.length), ...body,
  ]);
}

// ---- ZIP (stored, no compression: WAV and MIDI barely shrink anyway) ----

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(u8) {
  let c = ~0;
  for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

export function zip(files) {
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const parts = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;

    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(10, time, true); lh.setUint16(12, date, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
    lh.setUint16(26, name.length, true);
    parts.push(new Uint8Array(lh.buffer), name, f.data);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true); ch.setUint16(12, time, true); ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);

    offset += 30 + name.length + size;
  }

  const centralSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}

/** Everything another DAW needs: a WAV per audio track, a MIDI file per instrument track. */
export function exportForDaw(session, clips) {
  const files = [];
  const lines = [
    session.name, '',
    `Tempo: ${session.bpm} BPM`, `Length: ${session.bars} bar${session.bars > 1 ? 's' : ''} of 4/4`, '',
    'Set your project to this tempo, then drag the files onto tracks.', '',
  ];
  session.tracks.forEach((t, i) => {
    const num = String(i + 1).padStart(2, '0');
    if (t.type === 'audio') {
      const clip = t.audio && clips.get(t.audio.id);
      if (!clip) return;
      const name = `${num} ${safe(t.name)} ${t.audio.bpm}bpm.wav`;
      files.push({ name, data: wav(alignedTake(clip, t.audio), clip.sampleRate) });
      lines.push(`${name}  (audio, recorded at ${t.audio.bpm} BPM)`);
    } else if (t.notes.length) {
      const name = `${num} ${safe(t.name)}.mid`;
      files.push({ name, data: midi(t, session) });
      lines.push(`${name}  (${t.type}${t.type === 'drums' ? ', General MIDI drum map' : ''})`);
    }
  });
  if (!files.length) return null;
  files.push({ name: 'README.txt', data: enc.encode(lines.join('\n') + '\n') });
  return { blob: zip(files), name: `${safe(session.name)} ${session.bpm}bpm.zip`, count: files.length - 1 };
}

// ---- session backup: "NDAW1\n", header length, JSON header, then raw float samples ----

const MAGIC = 'NDAW1\n';

export function packBackup(session, clips) {
  const takes = [];
  const chunks = [];
  for (const t of session.tracks) {
    const clip = t.audio && clips.get(t.audio.id);
    if (!clip) continue;
    takes.push({ id: t.audio.id, sampleRate: clip.sampleRate, frames: clip.pcm.length });
    chunks.push(clip.pcm);
  }
  const header = enc.encode(JSON.stringify({ app: 'nano-daw', version: 1, session, takes }));
  const len = new DataView(new ArrayBuffer(4));
  len.setUint32(0, header.length, true);
  return {
    blob: new Blob([MAGIC, len.buffer, header, ...chunks], { type: 'application/octet-stream' }),
    name: `${safe(session.name)}.nanodaw`,
  };
}

export async function unpackBackup(file) {
  const buf = await file.arrayBuffer();
  const magic = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(MAGIC.length, buf.byteLength)));
  if (magic !== MAGIC) throw new Error('That is not a Nano DAW backup file.');
  const headerLen = new DataView(buf).getUint32(MAGIC.length, true);
  let pos = MAGIC.length + 4;
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, pos, headerLen)));
  pos += headerLen;
  if (header.app !== 'nano-daw' || !header.session?.tracks) throw new Error('That backup file is damaged.');
  const audio = new Map();
  for (const t of header.takes || []) {
    const bytes = t.frames * 4;
    if (pos + bytes > buf.byteLength) throw new Error('That backup file is cut short.');
    audio.set(t.id, { sampleRate: t.sampleRate, pcm: new Float32Array(buf.slice(pos, pos + bytes)) });
    pos += bytes;
  }
  return { session: header.session, audio };
}

// ---- importing an audio file into a track ----

/** Decode a file and fit it to exactly `seconds`: longer files are cut, shorter ones padded. */
export async function decodeToLoop(ctx, file, seconds) {
  const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
  const sr = decoded.sampleRate;
  const len = Math.round(seconds * sr);
  const pcm = new Float32Array(len);
  const n = Math.min(len, decoded.length);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const d = decoded.getChannelData(c);
    for (let i = 0; i < n; i++) pcm[i] += d[i] / decoded.numberOfChannels;
  }
  const fade = Math.min(Math.floor(sr * 0.006), len >> 1);
  for (let i = 0; i < fade; i++) {
    pcm[i] *= i / fade;
    pcm[len - 1 - i] *= i / fade;
  }
  return { pcm, sampleRate: sr, cut: decoded.length > len };
}

export function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
