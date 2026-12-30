# Nano DAW

A pocket loop sketchpad for the browser. Up to 8 tracks play together in one loop; each track is
either a recorded audio take or an instrument (drums, bass, guitar, keys) with a piano roll and
live pads. No dependencies, no build step: about 150 KB of plain HTML, CSS and JavaScript
(under 50 KB gzipped).

## Run it

Any static file server works. From this folder:

```bash
python3 -m http.server 5173
```

Then open http://localhost:5173.

## Use it on a phone

Live at https://goekhans.github.io/nano-daw/, published by GitHub Pages from the `main` branch.
Every push to `main` republishes within about a minute.

Open the address on the phone and choose *Add to Home Screen*: the app installs, works without
signal, and its saved sessions are protected from the browser's storage clean-up. An installed
copy picks up a new version the second time it is opened after a push.

To host it elsewhere, upload the folder as-is to any static host that serves **HTTPS**, which
microphone recording and offline use both require.

`tools/` and `.claude/` are not needed on the host.

## How it works

- **Loop**: a tempo (40–240 BPM) and a length of 1, 2, 4 or 8 bars of 4/4, on a 16th-note grid.
  Drag up or down on the tempo or the bar count in the header to change it (sideways works
  too, for when there is no room above); tap it for tap tempo and the other settings.
- **Instruments** are synthesized in the browser (`js/synth.js`), so nothing is downloaded.
- **Audio tracks** record one pass of the loop from the microphone after a one-bar count-in.
  Use *Earlier / Later* on a take to correct device latency; the correction is remembered for
  the next take.
- **Piano roll**: tap or click empty space to add a note. Drag a note to move it and drag its
  end to change its length; a touch screen shows one grip on the right end of the selected note.
  With a mouse, drag across empty space to select several notes. The keyboard shortcuts follow
  Ableton Live's note editor (copy, paste, duplicate, split, join, arrow keys and so on); press
  `?` in the piano roll, or the keyboard button in its toolbar, for the full list. Paste and
  split happen at the insert marker, which is set by clicking the bar ruler.
- **Saving** is automatic, into the browser's IndexedDB on the device. *Back up this session*
  writes a single `.nanodaw` file that can be opened again on any device.
- **Export for Ableton** makes a zip with a WAV per audio track, a MIDI file per instrument
  track (drums use the General MIDI map) and a README with the tempo.

## Files

| File | What it does |
| --- | --- |
| `index.html`, `styles.css` | The page and all styling |
| `js/main.js` | App shell: transport, track list, menus |
| `js/editor.js` | Piano roll, pads, keyboard, audio take panel |
| `js/notes.js` | Note edits behind the piano roll: split, chop, join, duplicate, paste |
| `js/engine.js` | Playback clock, mixer, recording |
| `js/synth.js` | Drum, bass, guitar and keys sounds |
| `js/recorder.js`, `js/rec-worklet.js` | Microphone capture |
| `js/store.js`, `js/db.js` | Session model, autosave, undo and redo, IndexedDB |
| `js/exporter.js` | WAV, MIDI, zip and backup files |
| `sw.js`, `manifest.json`, `icons/` | Offline support and home-screen install |

When files are added or removed, update the list in `sw.js` and bump its `VERSION`.
The service worker is skipped on plain `http://` so local edits show up on reload; add `?sw` to
the address to test offline behaviour locally.
