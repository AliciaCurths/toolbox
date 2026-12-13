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

## Dev self-test

`npm run selftest -- --out=C:\path\test.mp4`

Runs select -> countdown -> record -> pause -> resume -> stop -> save with no dialogs, then quits.
It uses the real camera, mic, and screen.

Add `--sync` to check audio/video sync instead. It uses a fake camera, a beep instead of the mic, and a window that flashes white each second inside the box (`src/flash-test.html`). Compare flash and beep times in the output; they should match within about 0.1 s.

Add `--fault=<case>` to check that the app recovers when the hidden recorder fails. It exits with code 1 if the app does not end up back in "selected".
- `crash-countdown`: the recorder crashes during 3-2-1.
- `crash`: the recorder crashes while recording.
- `hang`: the recorder freezes before Stop. This takes about 10 s, the finish timeout.
- `save-race`: clicks Start, Save, Select and Cancel while a save is copying. Checks the file is saved whole.
- `monitor-id`: pretends Windows left the capture source's monitor id blank. With one monitor, it should still record.
- `monitor-gone`: pretends the selected monitor was unplugged. Recording should not start, and an error is shown.
- `drag-past-edge`: simulates drags past the screen edges. The box should stop at the edge.
- `quick-restart`: Stop right as the countdown ends, then Start again. The new countdown should run its full length.
- `capture-ended-countdown`: the screen capture ends during 3-2-1. Recording should not start.
- `save-overwrite`: saves to a name without `.mp4` where the `.mp4` file exists. Answers "No", then "Yes", to "Replace it?" and checks the file each time.
- `save-close`: clicks Close while a save is copying. The app should wait, then quit. Check the saved file's size against the `expected size` line in the output.

## Files

| File | Purpose |
|---|---|
| `src/main.js` | App state, windows, save, remux with ffmpeg, offline lock-down |
| `src/recorder.*` | Hidden window: crops the screen, adds mic, writes MP4 |
| `src/toolbar.*` | Toolbar buttons and timer |
| `src/selector.*` | Drag-a-box screen |
| `src/bubble.*` | Webcam bubble |
| `src/border.*` | Outline around the box (drawn outside it, so not recorded) |
| `src/countdown.*` | 3-2-1 countdown |
