# Screencast

Simple Windows screen recorder (portable .exe, no installer) with a webcam bubble.

## Run

- From source: `npm start`
- Portable app: `dist\Screencast 1.0.0.exe` (build with `npm run dist`)

## Use

1. **Select** -> drag a box. `Esc` cancels.
2. Camera turns on. The bubble shows in the box's bottom-right corner.
3. Drag the toolbar out of the box. (It shows in the video if it's inside.)
4. **Start** -> 3-2-1 countdown -> recording. Mic is on only while recording.
5. **Pause / Resume**, then **Stop**.
6. **Save** -> choose where to put the MP4.
7. **Cancel** removes the box and turns the camera off.

## Tests

| Command | What it runs | Time |
|---|---|---|
| `npm test` | Unit tests (`tests/unit/`) for the pure helpers in `src/logic.js`: box clamping, monitor matching, file names, ffmpeg arguments. Node's built-in runner, no Electron. | < 1 s |
| `npm run test:e2e` | End-to-end tests (`tests/e2e/`) with Playwright. Each test launches the real app and drives it through the toolbar. | ~1.5 min |
| `npm run test:sync` | Audio/video sync check. Records a window that flashes white each second while the "mic" beeps, then measures both with ffmpeg. | ~15 s |

Run one test by name: `npm run test:e2e -- -g "Close during a save"`.
Check for A/V drift over a long recording: `SYNC_MINUTES=10 npm run test:sync` (PowerShell: `$env:SYNC_MINUTES=10; npm run test:sync`). It prints the median offset per minute and fails if it changes by more than 30 ms.
Check whether Pause/Resume shifts the offset: `SYNC_PAUSES=20 npm run test:sync` records 21 segments of 15 s (`SYNC_SEGMENT_S` changes the length). It prints the median offset per segment and the trend per pause.
Watch it run step by step: `npm run test:e2e -- --debug`.

End-to-end tests:
- Use a fake camera and mic, but record the real screen. Don't use the computer while they run.
- Replace the app's dialogs with fakes that answer Yes, or as the test says.
- Need the app to be closed (it allows only one copy at a time).
- Put saved files and logs in `test-results/`. Each failed test attaches the app's log.

Files in `tests/e2e/`:
- `record.spec.js`: select, record, pause, resume, stop, save (checks H.264 + AAC and that paused time is cut); the recording reaches disk while recording; Esc; box too small.
- `faults.spec.js`: recorder crash or hang (the recording so far is kept), screen capture ending, monitor id blank or gone, Stop then quick Start, conversion to MP4 failing (saved as `.webm`).
- `save.spec.js`: buttons blocked while saving, Close during a save, "Replace it?" when Save adds `.mp4`.
- `select.spec.js`: drags past the screen edges stop at the edge.
- `fixtures.js`: launches the app and has the helpers the tests share.

Settings the tests use (environment variables):
- `SCREENCAST_DEBUG=1`: log state changes to the console.
- `SCREENCAST_FINISH_TIMEOUT_MS`: how long to wait for the recorder after Stop (default 10000).
- `SCREENCAST_FFMPEG`: path to ffmpeg. Tests point it at a missing file to make the conversion fail.

## Files

| File | Purpose |
|---|---|
| `src/main.js` | App state, windows, save, convert to MP4 with ffmpeg, offline lock-down |
| `src/logic.js` | Pure helpers (box math, monitor matching, file names, ffmpeg arguments), unit tested |
| `src/recorder.*` | Hidden window: crops the screen, adds mic, records WebM (H.264 + Opus) in 1 s chunks |
| `src/toolbar.*` | Toolbar buttons and timer |
| `src/selector.*` | Drag-a-box screen |
| `src/bubble.*` | Webcam bubble |
| `src/border.*` | Outline around the box (drawn outside it, so not recorded) |
| `src/countdown.*` | 3-2-1 countdown |
