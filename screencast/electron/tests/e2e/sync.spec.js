// Audio/video sync: a window flashes white and the "mic" beeps at the start of every
// wall-clock second. In the saved file, each flash and its beep must line up.
const { spawnSync } = require('child_process');
const path = require('path');
const ffmpeg = require('ffmpeg-static');
const { test, expect } = require('./fixtures');

// Measured 2026-12-12: audio leads video by 0.06-0.13 s (screen capture latency).
const MAX_OFFSET_S = 0.15;
// Long run: SYNC_MINUTES=10 records for 10 minutes to check for clock drift.
const MINUTES = Number(process.env.SYNC_MINUTES) || 0;
// Many pauses: SYNC_PAUSES=20 checks whether each Pause/Resume shifts the offset, and if shifts add up.
const PAUSES = Number(process.env.SYNC_PAUSES) || 0;
const SEGMENT_MS = (Number(process.env.SYNC_SEGMENT_S) || 15) * 1000; // recording time between pauses
const MAX_DRIFT_S = 0.03; // allowed change in offset from the first minute (or segment) to the last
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
  const r = spawnSync(ffmpeg, ['-hide_banner', '-nostats', '-i', file, ...args, '-f', 'null', '-'], {
    encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, // one log line per video frame
  });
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

/** Median of a list of numbers. */
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** Least-squares slope of y over x. */
function slope(xs, ys) {
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  xs.forEach((x, i) => { num += (x - mx) * (ys[i] - my); den += (x - mx) ** 2; });
  return num / den;
}

test('flashes and beeps line up in the saved file', async ({ sc }, testInfo) => {
  // Recording time of each segment; a 2 s pause goes between segments.
  let segments = [3000, 3000];
  if (MINUTES) segments = [MINUTES * 30_000, MINUTES * 30_000];
  if (PAUSES) segments = Array(PAUSES + 1).fill(SEGMENT_MS);
  test.setTimeout(90_000 + segments.reduce((a, b) => a + b + 2500, 0));
  await sc.app.evaluate(({ powerSaveBlocker }) => powerSaveBlocker.start('prevent-display-sleep'));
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
  const recorded = []; // measured length of each segment, to find the pauses in the file
  for (let i = 0; i < segments.length; i++) {
    const t0 = Date.now();
    await sc.toolbar.waitForTimeout(segments[i]);
    if (i === segments.length - 1) break;
    await sc.click('pause');
    recorded.push((Date.now() - t0) / 1000);
    await sc.toolbar.waitForTimeout(2000);
    await sc.click('pause');
  }
  await sc.click('stop');
  await sc.waitMode('selected', 120_000); // converting to MP4 takes longer for long recordings

  const out = testInfo.outputPath('sync.mp4');
  await sc.saveAs(out);
  await sc.click('save');
  await expect(sc.toolbar.locator('#save')).toBeDisabled();

  const flashes = flashTimes(out);
  const beeps = beepTimes(out);
  // Pair each flash with the nearest beep. Ignore flashes cut by Pause (no beep near them).
  const pairs = flashes
    .map((f) => ({ t: f, o: beeps.reduce((best, b) => (Math.abs(b - f) < Math.abs(best) ? b - f : best), Infinity) }))
    .filter((p) => Math.abs(p.o) < 0.5);
  const offsets = pairs.map((p) => p.o);

  // Group the pairs: by segment between pauses, or by minute. Then compare the groups.
  let groups = [];
  if (PAUSES) {
    const cuts = recorded.reduce((acc, len) => [...acc, (acc.at(-1) || 0) + len], []); // pause times in the file
    groups = cuts.concat(Infinity).map((end, i) => ({
      label: `segment ${String(i).padStart(2)}`,
      // Skip pairs near a pause, where the measured cut time is least exact.
      os: pairs.filter((p) => p.t < end - 0.5 && p.t >= (i ? cuts[i - 1] + 0.5 : 0)).map((p) => p.o),
    }));
  } else if (MINUTES) {
    for (const p of pairs) {
      const m = Math.floor(p.t / 60);
      (groups[m] ||= { label: `minute ${m}`, os: [] }).os.push(p.o);
    }
  }
  groups = groups.filter((g) => g && g.os.length);
  const medians = groups.map((g) => median(g.os));

  const lines = [];
  if (groups.length) {
    groups.forEach((g, i) => lines.push(`${g.label}: median offset ${medians[i].toFixed(3)} s (${g.os.length} pairs)`));
    if (PAUSES) {
      const perPause = slope(medians.map((_m, i) => i), medians);
      lines.push(`trend: ${(perPause * 1000).toFixed(2)} ms per pause (straight-line fit of segment medians)`);
      lines.push(`spread: ${((Math.max(...medians) - Math.min(...medians)) * 1000).toFixed(0)} ms (highest - lowest segment)`);
    } else {
      const perMin = slope(pairs.map((p) => p.t), offsets) * 60;
      lines.push(`drift: ${(perMin * 1000).toFixed(2)} ms/min (${(perMin * 60).toFixed(3)} s/hour)`);
    }
    lines.push(`flashes: ${flashes.length}, beeps: ${beeps.length}, pairs: ${pairs.length}`);
  } else {
    lines.push(`flashes: ${flashes.map((t) => t.toFixed(3)).join(' ')}`);
    lines.push(`beeps:   ${beeps.map((t) => t.toFixed(3)).join(' ')}`);
    lines.push(`offsets (beep - flash): ${offsets.map((o) => o.toFixed(3)).join(' ')}`);
  }
  const report = lines.join('\n');
  console.log(report);
  await testInfo.attach('sync report', { body: report, contentType: 'text/plain' });

  const expectedPairs = segments.reduce((a, b) => a + b, 0) / 1000 * 0.8;
  expect(offsets.length, 'matched flash/beep pairs').toBeGreaterThanOrEqual(Math.max(4, expectedPairs));
  if (groups.length >= 2) {
    const change = Math.abs(medians.at(-1) - medians[0]);
    expect(change, `offset change, first to last ${PAUSES ? 'segment' : 'minute'}\n${report}`).toBeLessThanOrEqual(MAX_DRIFT_S);
  }
  for (const o of offsets) expect(Math.abs(o), report).toBeLessThanOrEqual(MAX_OFFSET_S);
});
