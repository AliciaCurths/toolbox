// Audio/video sync: a window flashes white and the "mic" beeps at the start of every
// wall-clock second. In the saved file, each flash and its beep must line up.
const { spawnSync } = require('child_process');
const path = require('path');
const ffmpeg = require('ffmpeg-static');
const { test, expect } = require('./fixtures');

// Measured 2026-12-12: audio leads video by 0.06-0.13 s (screen capture latency).
const MAX_OFFSET_S = 0.15;
const BOX = { x: 100, y: 100, width: 641, height: 401 };

/** Replaces the mic with a 1 kHz beep for the first 100 ms of every wall-clock second. */
const BEEP_MIC = `(() => {
  const dest = audioCtx.createMediaStreamDestination();
  const osc = audioCtx.createOscillator();
  osc.frequency.value = 1000;
  const gain = audioCtx.createGain();
  gain.gain.value = 0;
  osc.connect(gain).connect(dest);
  osc.start();
  setInterval(() => { gain.gain.value = Date.now() % 1000 < 100 ? 0.5 : 0; }, 2);
  navigator.mediaDevices.getUserMedia = async () => new MediaStream([dest.stream.getAudioTracks()[0].clone()]);
})()`;

/** Runs ffmpeg filters over a file and returns its log (ffmpeg writes filter output to stderr). */
function ffmpegLog(file, args) {
  const r = spawnSync(ffmpeg, ['-hide_banner', '-nostats', '-i', file, ...args, '-f', 'null', '-'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
  return r.stderr;
}

/** Times (s) when the picture turns from dark to bright. */
function flashTimes(file) {
  const log = ffmpegLog(file, ['-an', '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG']);
  const times = [];
  let t = null;
  let bright = false;
  for (const line of log.split('\n')) {
    const pts = line.match(/pts_time:([\d.]+)/);
    if (pts) t = Number(pts[1]);
    const y = line.match(/signalstats\.YAVG=([\d.]+)/);
    if (y && t !== null) {
      const now = Number(y[1]) > 128;
      if (now && !bright) times.push(t);
      bright = now;
    }
  }
  return times;
}

/** Times (s) when the audio turns from silent to loud. */
function beepTimes(file) {
  const log = ffmpegLog(file, ['-vn', '-af', 'silencedetect=noise=-30dB:d=0.05']);
  return [...log.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
}

test('flashes and beeps line up in the saved file', async ({ sc }, testInfo) => {
  test.setTimeout(90_000);
  const d = await sc.primaryBounds();
  await sc.select([BOX.x, BOX.y], [BOX.x + BOX.width, BOX.y + BOX.height]);
  await sc.waitMode('selected');

  // Flashing window over the box (the webcam bubble stays on top in its corner).
  await sc.app.evaluate(({ BrowserWindow }, { rect, page }) => {
    const w = new BrowserWindow({
      ...rect, frame: false, focusable: false, skipTaskbar: true, show: false, backgroundColor: '#000',
      webPreferences: { backgroundThrottling: false },
    });
    w.setIgnoreMouseEvents(true);
    w.setAlwaysOnTop(true, 'screen-saver');
    w.loadFile(page);
    w.once('ready-to-show', () => {
      w.showInactive();
      BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('/bubble.html'))?.moveTop();
    });
  }, { rect: { ...BOX, x: d.x + BOX.x, y: d.y + BOX.y }, page: path.join(__dirname, 'flash.html') });

  await sc.click('start');
  await sc.waitMode('countdown');
  await sc.waitRecorderReady();
  await sc.inRecorder(BEEP_MIC); // before the countdown ends, when the mic opens
  await sc.waitMode('recording');
  await sc.toolbar.waitForTimeout(3000);
  await sc.click('pause');
  await sc.toolbar.waitForTimeout(2000);
  await sc.click('pause');
  await sc.toolbar.waitForTimeout(3000);
  await sc.click('stop');
  await sc.waitMode('selected');

  const out = testInfo.outputPath('sync.mp4');
  await sc.saveAs(out);
  await sc.click('save');
  await expect(sc.toolbar.locator('#save')).toBeDisabled();

  const flashes = flashTimes(out);
  const beeps = beepTimes(out);
  // Pair each flash with the nearest beep. Ignore flashes cut by Pause (no beep near them).
  const offsets = flashes
    .map((f) => beeps.reduce((best, b) => (Math.abs(b - f) < Math.abs(best) ? b - f : best), Infinity))
    .filter((o) => Math.abs(o) < 0.5);
  const report = [
    `flashes: ${flashes.map((t) => t.toFixed(3)).join(' ')}`,
    `beeps:   ${beeps.map((t) => t.toFixed(3)).join(' ')}`,
    `offsets (beep - flash): ${offsets.map((o) => o.toFixed(3)).join(' ')}`,
  ].join('\n');
  console.log(report);
  await testInfo.attach('sync report', { body: report, contentType: 'text/plain' });

  expect(offsets.length, 'matched flash/beep pairs').toBeGreaterThanOrEqual(4);
  for (const o of offsets) expect(Math.abs(o), report).toBeLessThanOrEqual(MAX_OFFSET_S);
});
