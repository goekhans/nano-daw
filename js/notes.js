// Edits on a track's note list that need no screen. The piano roll calls these.
// A note is { s: start step, l: length in steps, p: pitch, v: velocity 0..1, m: true when deactivated }.

/** Where a group of notes starts (s) and ends (e), and how long that is (l). */
export function span(group) {
  let s = Infinity;
  let e = -Infinity;
  for (const n of group) {
    s = Math.min(s, n.s);
    e = Math.max(e, n.s + n.l);
  }
  return { s, e, l: e - s };
}

/**
 * Notes that were just moved, pasted or duplicated win over what they landed on, as in Live:
 * a note whose start they cover goes, a note they cut into is shortened. They are also trimmed
 * to the loop. `edited` is a Set of notes that are in `notes`.
 */
export function settle(notes, edited, total) {
  const drop = new Set();
  for (const e of edited) {
    if (e.s >= total) drop.add(e);
    else e.l = Math.max(1, Math.min(e.l, total - e.s));
  }

  // Among themselves: one note per start, and none running into the next.
  const live = [...edited].filter(e => !drop.has(e)).sort((a, b) => a.p - b.p || a.s - b.s);
  let prev = null;
  for (const e of live) {
    if (prev && prev.p === e.p) {
      if (e.s === prev.s) {
        prev.l = Math.max(prev.l, e.l);
        drop.add(e);
        continue;
      }
      if (prev.s + prev.l > e.s) prev.l = e.s - prev.s;
    }
    prev = e;
  }

  for (const o of notes) {
    if (edited.has(o)) continue;
    for (const e of live) {
      if (e.p !== o.p || drop.has(e)) continue;
      if (o.s >= e.s && o.s < e.s + e.l) { drop.add(o); break; }
      if (o.s < e.s && o.s + o.l > e.s) o.l = e.s - o.s;
    }
  }
  remove(notes, drop);
}

function remove(notes, gone) {
  if (!gone.size) return;
  for (let i = notes.length - 1; i >= 0; i--) if (gone.has(notes[i])) notes.splice(i, 1);
}

/** Cut each note in two at step `at`. Returns the new right-hand pieces. */
export function split(notes, group, at) {
  const made = [];
  for (const n of group) {
    if (at <= n.s || at >= n.s + n.l) continue;
    const right = { ...n, s: at, l: n.s + n.l - at };
    n.l = at - n.s;
    notes.push(right);
    made.push(right);
  }
  return made;
}

/** Cut each note into pieces one grid step long. Returns the new pieces. */
export function chop(notes, group, size = 1) {
  const made = [];
  for (const n of group) {
    const end = n.s + n.l;
    if (n.l <= size) continue;
    n.l = size;
    for (let s = n.s + size; s < end; s += size) {
      const piece = { ...n, s, l: Math.min(size, end - s) };
      notes.push(piece);
      made.push(piece);
    }
  }
  return made;
}

/** Merge the notes of each pitch into one, from the first start to the last end. Returns the survivors. */
export function join(notes, group) {
  const byPitch = new Map();
  for (const n of group) byPitch.set(n.p, [...(byPitch.get(n.p) || []), n]);
  const kept = [];
  const gone = new Set();
  for (const list of byPitch.values()) {
    list.sort((a, b) => a.s - b.s);
    const first = list[0];
    first.l = span(list).e - first.s;
    kept.push(first);
    for (const n of list.slice(1)) gone.add(n);
  }
  remove(notes, gone);
  return kept;
}

/**
 * How far after a group its duplicate should start. One note, or a chord, repeats straight
 * after itself as in Live. A rhythm is rounded up to the beat or bar it fills, so that
 * duplicating a bar of kicks lands the copy on the next bar and not a 16th early.
 */
export function stride(group) {
  const { l } = span(group);
  const starts = new Set();
  for (const n of group) starts.add(n.s);
  if (starts.size === 1) return l;
  if (l <= 4) return l <= 2 ? 2 : 4;
  return l <= 16 ? Math.ceil(l / 4) * 4 : Math.ceil(l / 16) * 16;
}

/** A group of notes as the clipboard keeps them: starts counted from the group's start. */
export function lift(group) {
  const { s, l } = span(group);
  return { len: l, notes: [...group].map(n => ({ ...n, s: n.s - s })) };
}

/**
 * New notes from a clipboard, starting at step `at`. `fits(pitch)` says whether the track has
 * that pitch; with a `range` the group first moves by whole octaves to sit inside it.
 */
export function drop(clip, at, total, fits, range) {
  let shift = 0;
  if (range) {
    const ps = clip.notes.map(n => n.p);
    while (Math.max(...ps) + shift > range.hi) shift -= 12;
    while (Math.min(...ps) + shift < range.lo) shift += 12;
  }
  return clip.notes
    .map(n => ({ ...n, s: n.s + at, p: n.p + shift }))
    .filter(n => n.s < total && fits(n.p));
}
