// App shell: top bar, transport, track list, menus, and the glue between store, engine and editor.
import { store, KINDS, MAX_TRACKS, BAR_CHOICES } from './store.js';
import { engine } from './engine.js';
import { editor } from './editor.js';
import * as db from './db.js';
import { $, h, ICON, icon, openSheet, confirmSheet, promptSheet, toast, drawClip, colorOf } from './ui.js';
import { exportForDaw, packBackup, unpackBackup, download } from './exporter.js';

const KIND_ORDER = ['audio', 'drums', 'bass', 'guitar', 'keys'];
let openId = null; // id of the track shown in the editor, or null for the track list
const openTrack = () => (openId ? store.track(openId) : null);

// ------------------------------------------------------------------ chrome

$('#more').innerHTML = ICON.more;
$('#metro').innerHTML = ICON.metro;

function renderChrome() {
  const s = store.session;
  const t = openTrack();
  const nav = $('#nav');
  nav.innerHTML = t ? ICON.back : ICON.menu;
  nav.setAttribute('aria-label', t ? 'Back to tracks' : 'Sessions and export');
  $('#title-text').textContent = t ? t.name : s.name;
  $('#title').setAttribute('aria-label', `Rename ${t ? 'track' : 'session'} ${t ? t.name : s.name}`);
  $('#more').hidden = !t;
  $('#rec').hidden = !t;
  $('#bpm').textContent = s.bpm;
  $('#bars').textContent = s.bars;
  $('#bars-unit').textContent = s.bars === 1 ? 'bar' : 'bars';
  $('#metro').setAttribute('aria-pressed', String(s.metronome));
  renderSave();
  renderTransport();
}

function renderSave() {
  const el = $('#save');
  const state = store.saveState;
  const t = openTrack();
  el.classList.toggle('warn', state === 'error');
  if (state === 'error') el.textContent = 'Could not save. Storage may be full.';
  else if (state !== 'saved') el.textContent = 'Saving…';
  else if (!store.session.tracks.length) el.textContent = 'New session';
  else el.textContent = t ? `${KINDS[t.type].label} · saved` : 'Saved on this device';
}

function renderTransport() {
  const play = $('#play');
  play.innerHTML = engine.playing ? ICON.stop : ICON.play;
  play.classList.toggle('on', engine.playing);
  play.setAttribute('aria-label', engine.playing ? 'Stop' : 'Play');
  kick();
}

// One animation loop drives every moving part; it only runs while something is happening.
let looping = false;
function kick() {
  if (looping) return;
  looping = true;
  requestAnimationFrame(frame);
}

function frame() {
  const pos = engine.position();
  const on = pos && pos.step != null;
  const list = $('#tracklist');
  list.style.setProperty('--ph-on', on ? 1 : 0);
  if (on) {
    list.style.setProperty('--ph', pos.step / store.steps);
    $('#pos').textContent = `${Math.floor(pos.step / 16) + 1}.${Math.floor((pos.step % 16) / 4) + 1}`;
  } else if (!pos) $('#pos').textContent = '1.1';

  const count = $('#countin');
  count.hidden = !pos?.countIn;
  if (pos?.countIn) count.textContent = 5 - pos.countIn;

  const t = openTrack();
  let rec = '';
  if (t?.type === 'audio') {
    const state = engine.rec?.trackId === t.id ? engine.takeState() : null;
    rec = state === 'rec' ? 'on' : state ? 'ready' : '';
  } else if (t && engine.armed === t.id) rec = pos?.countIn ? 'ready' : 'on';
  const recBtn = $('#rec');
  if (recBtn.dataset.state !== rec) {
    recBtn.dataset.state = rec;
    recBtn.className = `tbtn rec ${rec}`;
    recBtn.setAttribute('aria-label', rec ? 'Stop recording' : 'Record');
  }

  editor.frame(pos);
  if (engine.playing || engine.rec) requestAnimationFrame(frame);
  else looping = false;
}

// ------------------------------------------------------------------ views

function show(trackId) {
  const t = trackId ? store.track(trackId) : null;
  if (engine.armed && engine.armed !== t?.id) engine.armed = null;
  openId = t ? t.id : null;
  $('#tracks').hidden = !!t;
  if (t) editor.open(t);
  else editor.close();
  renderChrome();
  if (!t) renderTracks();
}

function kindButtons(onPick) {
  return KIND_ORDER.map(type => h('button', {
    class: 'kind', style: `--c: var(--c-${type})`, onclick: () => onPick(type),
  },
    h('span', { class: 'track-ico', html: ICON[type] }),
    h('span', null, h('b', null, KINDS[type].label), h('small', null, KINDS[type].hint)),
  ));
}

function addTrack(type) {
  const t = store.addTrack(type);
  if (!t) return toast(`All ${MAX_TRACKS} tracks are in use.`);
  engine.wake();
  show(t.id);
}

function renderTracks() {
  const { tracks } = store.session;
  const list = $('#tracklist');
  list.replaceChildren(...tracks.map(trackRow));
  $('#empty').hidden = tracks.length > 0;
  const add = $('#add');
  add.hidden = tracks.length === 0;
  add.disabled = tracks.length >= MAX_TRACKS;
  add.replaceChildren(
    ...(add.disabled ? [] : [icon('plus'), 'Add track']),
    h('small', null, `${tracks.length} of ${MAX_TRACKS}${add.disabled ? ' tracks used' : ''}`),
  );
  requestAnimationFrame(drawPreviews);
}

function trackRow(t) {
  const canvas = h('canvas');
  const empty = t.type === 'audio' ? !t.audio : !t.notes.length;
  const toggle = key => e => {
    t[key] = !t[key];
    e.currentTarget.setAttribute('aria-pressed', String(t[key]));
    engine.syncMix();
    store.changed('mix');
  };
  const row = h('li', { class: 'track', style: `--c: var(--c-${t.type})` },
    h('button', { class: 'track-open', 'aria-label': `Open ${t.name}`, onclick: () => show(t.id) },
      h('span', { class: 'track-ico', html: ICON[t.type] }),
      h('span', { class: 'clip' }, canvas,
        h('span', { class: 'clip-name' }, t.name, empty ? h('em', null, '  ·  empty, tap to open') : null)),
    ),
    h('div', { class: 'ms-group' },
      h('button', { class: 'ms m', 'aria-pressed': String(t.mute), 'aria-label': `Mute ${t.name}`, onclick: toggle('mute') }, 'M'),
      h('button', { class: 'ms s', 'aria-pressed': String(t.solo), 'aria-label': `Solo ${t.name}`, onclick: toggle('solo') }, 'S'),
    ),
    h('input', {
      class: 'vol', type: 'range', min: 0, max: 1, step: 0.01, value: t.volume, 'aria-label': `${t.name} volume`,
      oninput: e => { t.volume = Number(e.target.value); engine.syncMix(); store.changed('mix'); },
    }),
  );
  row._draw = () => drawClip(canvas, t, store.session, store.clips, colorOf(t.type));
  return row;
}

function drawPreviews() {
  for (const row of $('#tracklist').children) row._draw?.();
}

// ------------------------------------------------------------------ actions

async function record() {
  const t = openTrack();
  if (!t) return;
  if (t.type !== 'audio') return engine.arm(t);
  if (engine.rec) return engine.cancelTake();
  try {
    await engine.recordAudio(t);
  } catch (err) {
    console.warn(err);
    toast(err.name === 'NotAllowedError' ? 'Microphone access was blocked. Allow it in the browser settings to record.'
      : err.name === 'NotFoundError' ? 'No microphone was found.'
      : err.message || 'Recording could not start.');
  }
}
editor.onRecord = record;

function saveFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file], title: name }).catch(err => {
      if (err.name !== 'AbortError') download(blob, name);
    });
  } else download(blob, name);
}

async function rename() {
  const t = openTrack();
  const name = await promptSheet(t ? 'Rename track' : 'Rename session', t ? t.name : store.session.name, 'Name');
  if (!name) return;
  if (t) { t.name = name; store.changed('tracks'); renderChrome(); } else store.rename(name);
}

// ------------------------------------------------------------------ sheets

function menuItem(ico, title, sub, onclick, cls = '') {
  return h('button', { class: `menu-item ${cls}`, onclick },
    icon(ico), h('span', null, h('b', null, title), sub ? h('small', null, sub) : null));
}

async function menuSheet() {
  const sessions = await db.listSessions().catch(() => []);
  const s = store.session;
  const date = ms => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const act = fn => () => { sheet.close(); fn(); };

  const saved = sessions.length
    ? sessions.map(x => h('div', { class: 'session-row' },
      h('button', {
        class: 'menu-item' + (x.id === s.id ? ' current' : ''),
        onclick: act(() => x.id !== s.id && store.openSession(x.id)),
      }, h('span', null,
        h('b', null, x.name),
        h('small', null, `${x.bpm} BPM · ${x.bars} bar${x.bars > 1 ? 's' : ''} · ${x.tracks.length} track${x.tracks.length === 1 ? '' : 's'} · ${date(x.updatedAt)}`))),
      h('button', {
        class: 'ibtn', 'aria-label': `Delete ${x.name}`, html: ICON.trash,
        onclick: act(async () => {
          if (await confirmSheet('Delete session?', `"${x.name}" and its recordings will be removed from this device. This cannot be undone.`, 'Delete')) {
            await store.deleteSession(x.id);
            toast('Session deleted.');
          }
        }),
      })))
    : h('p', { class: 'sheet-text' }, 'Nothing saved yet. A session is saved automatically as soon as you add a track.');

  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const sheet = openSheet({
    title: 'Sessions',
    body: [
      h('div', { class: 'menu' },
        menuItem('plus', 'New session', 'The current one stays saved', act(() => store.newSession())),
        menuItem('edit', 'Rename this session', s.name, act(rename)),
        menuItem('out', 'Export for Ableton', 'Zip with a WAV per audio track and a MIDI file per instrument', act(() => {
          const out = exportForDaw(s, store.clips);
          if (!out) return toast('Nothing to export yet: the tracks are empty.');
          saveFile(out.blob, out.name);
        })),
        menuItem('out', 'Back up this session', 'One file with everything, to keep or move to another device', act(() => {
          const out = packBackup(s, store.clips);
          saveFile(out.blob, out.name);
        })),
        menuItem('in', 'Open a backup file', 'Adds it as a new session', act(() => $('#file-backup').click())),
      ),
      h('h3', null, 'Saved on this device'),
      h('div', { class: 'menu' }, saved),
      h('p', { class: 'sheet-note' }, standalone
        ? 'Sessions live in this app on this device. Back up the ones you care about.'
        : 'Sessions live in this browser on this device. Add Nano DAW to your home screen to use it offline and keep them safe from browser clean-ups.'),
    ],
  });
}

function tempoSheet() {
  const out = h('output', null, String(store.session.bpm));
  const range = h('input', {
    class: 'wide-range', type: 'range', min: 40, max: 240, step: 1, value: store.session.bpm,
    'aria-label': 'Tempo', oninput: e => set(Number(e.target.value)),
  });
  const set = v => {
    store.setBpm(v);
    out.textContent = store.session.bpm;
    range.value = store.session.bpm;
  };

  // Hold − or + to run through tempos quickly.
  const stepper = (label, d) => {
    let timer;
    const stop = () => clearTimeout(timer);
    const run = delay => { set(store.session.bpm + d); timer = setTimeout(() => run(55), delay); };
    return h('button', {
      class: 'round', 'aria-label': label,
      onpointerdown: e => { e.preventDefault(); run(420); },
      onpointerup: stop, onpointerleave: stop, onpointercancel: stop,
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); set(store.session.bpm + d); } },
    }, d < 0 ? '−' : '+');
  };

  let taps = [];
  const tap = () => {
    engine.wake();
    const now = performance.now();
    taps = taps.filter(x => now - x < 2500).slice(-5);
    taps.push(now);
    if (taps.length >= 2) set(60000 / ((now - taps[0]) / (taps.length - 1)));
  };

  let resize = null; // trying several lengths in this sheet counts as one change
  const bars = h('div', { class: 'seg full', role: 'group', 'aria-label': 'Loop length in bars' },
    BAR_CHOICES.map(n => h('button', {
      'aria-pressed': String(n === store.session.bars),
      onclick: e => {
        resize = store.setBars(n, resize);
        for (const b of bars.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
      },
    }, String(n))));

  const hasAudio = store.session.tracks.some(t => t.audio);
  openSheet({
    title: 'Tempo and loop',
    body: [
      h('div', { class: 'bpm-row' }, stepper('Slower', -1), out, stepper('Faster', 1)),
      range,
      h('div', { class: 'sheet-actions', style: 'margin-top:6px' },
        h('button', { class: 'btn', onpointerdown: e => { e.preventDefault(); tap(); }, onkeydown: e => { if (e.key === 'Enter') tap(); } }, 'Tap tempo')),
      h('h3', null, 'Loop length in bars'),
      bars,
      h('p', { class: 'sheet-note' }, '4/4 time on a 16th-note grid. Making the loop longer repeats what is already there. '
        + (hasAudio ? 'Changing the tempo speeds recorded audio up or down with it.' : '')),
    ],
  });
}

function addSheet() {
  const sheet = openSheet({
    title: 'Add a track',
    body: h('div', { class: 'kinds' }, kindButtons(type => { sheet.close(); addTrack(type); })),
  });
}

function trackSheet() {
  const t = openTrack();
  if (!t) return;
  const act = fn => () => { sheet.close(); fn(); };
  const items = [menuItem('edit', 'Rename track', t.name, act(rename))];
  if (t.type !== 'audio') {
    items.push(menuItem('trash', 'Clear all notes', 'You can undo this', act(() => {
      if (!t.notes.length) return;
      store.snapshot(t);
      t.notes = [];
      store.changed('notes', t);
    })));
  }
  items.push(menuItem('trash', 'Delete track', null, act(async () => {
    if (!(await confirmSheet('Delete track?', `"${t.name}" will be removed from this session.`, 'Delete'))) return;
    show(null);
    store.removeTrack(t.id);
  }), 'danger'));
  const sheet = openSheet({ title: t.name, body: h('div', { class: 'menu' }, items) });
}

/**
 * The tempo chip in the header. A tap opens the tempo sheet; dragging on the BPM or on the bar
 * count changes it on the spot. Up is more. The chip sits at the top of the screen, where a
 * finger soon runs out of room, so a drag that starts sideways works too: right is more.
 */
function tempoChip() {
  const chip = $('#tempo');
  const hud = $('#hud');
  const BPM_PX = 3; // travel per BPM
  const BAR_PX = 24; // travel per step through 1, 2, 4, 8 bars
  let active = false;
  let dragged = false;

  chip.addEventListener('pointerdown', e => {
    if (active || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    active = true;
    dragged = false;
    const mouse = e.pointerType === 'mouse';
    const slack = mouse ? 4 : 10; // travel that still counts as a tap
    const bars = e.clientX > chip.querySelector('i').getBoundingClientRect().left; // right of the divider
    const from = bars ? BAR_CHOICES.indexOf(store.session.bars) : store.session.bpm;
    const id = e.pointerId;
    let sideways = false;
    let resize = null; // the drag passes through other lengths on its way; only the last one counts
    hud.classList.toggle('left', e.clientX > innerWidth / 2); // the top corner away from the hand
    try { chip.setPointerCapture(id); } catch { /* not a live pointer */ }

    const move = ev => {
      if (ev.pointerId !== id) return;
      const dx = ev.clientX - e.clientX;
      const dy = e.clientY - ev.clientY;
      if (!dragged) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < slack) return;
        dragged = true;
        sideways = Math.abs(dx) > Math.abs(dy);
        chip.classList.add(bars ? 'drag-bars' : 'drag-bpm');
      }
      const d = sideways ? dx : dy;
      const travel = Math.abs(d) <= slack ? 0 : d - Math.sign(d) * slack;
      const s = store.session;
      if (bars) {
        const n = BAR_CHOICES[Math.min(BAR_CHOICES.length - 1, Math.max(0, from + Math.round(travel / BAR_PX)))];
        if (n !== s.bars) resize = store.setBars(n, resize);
      } else {
        const bpm = Math.min(240, Math.max(40, from + Math.round(travel / BPM_PX)));
        if (bpm !== s.bpm) store.setBpm(bpm);
      }
      if (!mouse) { // a finger hides the chip, so repeat the value out in the open
        hud.firstChild.textContent = bars ? s.bars : s.bpm;
        hud.lastChild.textContent = bars ? (s.bars === 1 ? 'bar' : 'bars') : 'BPM';
        hud.hidden = false;
      }
    };
    const end = ev => {
      if (ev.pointerId !== id) return;
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      chip.classList.remove('drag-bpm', 'drag-bars');
      hud.hidden = true;
      active = false;
      if (dragged) setTimeout(() => { dragged = false; }, 100); // outlives the click that ends a drag
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
  });

  chip.addEventListener('click', () => { if (!dragged) tempoSheet(); });
}

// ------------------------------------------------------------------ wiring

$('#nav').onclick = () => (openId ? show(null) : menuSheet());
$('#title').onclick = rename;
$('#more').onclick = trackSheet;
$('#play').onclick = () => engine.toggle();
$('#rec').onclick = record;
tempoChip();
$('#metro').onclick = () => store.setMetronome(!store.session.metronome);
$('#add').onclick = addSheet;
$('#empty-kinds').append(...kindButtons(addTrack));

$('#file-audio').onchange = e => {
  editor.importFile(e.target.files[0]);
  e.target.value = '';
};
$('#file-backup').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const { session, audio } = await unpackBackup(file);
    await store.importSession(session, audio);
    toast(`Opened "${session.name}" from the backup.`);
  } catch (err) {
    console.warn(err);
    toast(err.message || 'That backup file could not be opened.');
  }
};

store.on('session', () => {
  if (engine.ctx) engine.reset();
  show(null);
});
store.on('tracks', () => {
  engine.syncMix();
  if (openId && !openTrack()) show(null);
  else if (!openId) renderTracks();
});
store.on('notes', t => {
  if (t.id === openId) editor.refresh();
  renderSave();
});
store.on('meta', () => {
  renderChrome();
  if (openId) editor.refresh();
  else drawPreviews();
});
store.on('save', renderSave);
engine.onChange(renderTransport);

// Browsers only let sound start from a completed tap or key press. Wake the audio engine on
// the first one anywhere, so it is already running by the time a pad is hit (and again after
// a phone call or a trip to another app has put it to sleep).
for (const type of ['pointerup', 'touchend', 'click', 'keydown']) {
  document.addEventListener(type, () => engine.wake(), { capture: true, passive: true });
}

document.addEventListener('keydown', e => {
  if (e.target.closest('input, textarea') || $('#sheets').childElementCount) return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) engine.toggle();
  } else if (editor.shortcut(e) || editor.key(e, true)) e.preventDefault();
});
document.addEventListener('keyup', e => { editor.key(e, false); });

// Leaving the app: stop sound and make sure the latest changes are on disk.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    engine.stop();
    store.flush();
  }
});
addEventListener('pagehide', () => store.flush());
new ResizeObserver(() => { if (!openId) drawPreviews(); }).observe($('#tracklist'));

await store.init();

// Offline support. Skipped on plain-http development servers unless ?sw is in the address.
if ('serviceWorker' in navigator && (location.protocol === 'https:' || new URLSearchParams(location.search).has('sw'))) {
  navigator.serviceWorker.register('sw.js').catch(err => console.warn('Offline support is unavailable', err));
}
