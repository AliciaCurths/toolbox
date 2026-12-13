// The app must recover, and never record the wrong thing, when parts of it fail.
const fs = require('fs');
const path = require('path');
const { test, expect, probe } = require('./fixtures');

async function selectBox(sc) {
  await sc.select([100, 100], [741, 501]);
  await sc.waitMode('selected');
}

test('recorder crashes during the countdown', async ({ sc }) => {
  await selectBox(sc);
  await sc.click('start');
  await sc.waitMode('countdown');
  await sc.waitRecorderReady();
  await sc.crashRecorder();
  await sc.waitMode('selected');
  expect(await sc.modes()).not.toContain('recording');
  await expect(sc.toolbar.locator('#save')).toBeDisabled();
  expect(await sc.messages()).toEqual(['Could not start recording. The recorder stopped unexpectedly.']);
});

test('recorder crashes while recording', async ({ sc }) => {
  await selectBox(sc);
  await sc.click('start');
  await sc.waitMode('recording');
  await sc.toolbar.waitForTimeout(3000);
  await sc.crashRecorder();
  await sc.waitMode('selected');
  // Chunks reach disk every second, so what was recorded before the crash is kept.
  await expect(sc.toolbar.locator('#save')).toBeEnabled();
  expect(await sc.messages()).toEqual([expect.stringMatching(/stopped unexpectedly.*kept up to that point/)]);
  const info = probe(sc.unsavedFile().path);
  expect(info.video).toBe('h264');
  expect(info.duration).toBeGreaterThan(1.5);
});

test.describe('recorder hangs before Stop', () => {
  test.use({ env: { SCREENCAST_FINISH_TIMEOUT_MS: '2000' } });

  test('the app gives up after the finish timeout', async ({ sc }) => {
    await selectBox(sc);
    await sc.click('start');
    await sc.waitMode('recording');
    await sc.toolbar.waitForTimeout(3000);
    await sc.inRecorder('for (;;) {}');
    await sc.toolbar.waitForTimeout(300);
    await sc.click('stop');
    await sc.waitMode('finishing');
    await sc.waitMode('selected', 5000);
    expect(await sc.messages()).toEqual([expect.stringMatching(/did not finish in time.*kept up to that point/)]);
    await expect(sc.toolbar.locator('#save')).toBeEnabled();
    expect(probe(sc.unsavedFile().path).duration).toBeGreaterThan(1.5);
  });
});

test('screen capture ends during the countdown', async ({ sc }) => {
  await selectBox(sc);
  await sc.click('start');
  await sc.waitMode('countdown');
  await sc.waitRecorderReady();
  // Same event Windows sends when the captured monitor goes away.
  await sc.inRecorder("screenStream.getVideoTracks()[0].dispatchEvent(new Event('ended'))");
  await sc.waitMode('selected');
  await sc.toolbar.waitForTimeout(3500); // past the countdown: nothing may start later
  expect(await sc.modes()).not.toContain('recording');
  expect(await sc.messages()).toEqual(['Screen capture ended before recording started.']);
});

test('blank monitor id with one monitor still records', async ({ sc }) => {
  const displays = await sc.app.evaluate(({ screen }) => screen.getAllDisplays().length);
  test.skip(displays > 1, 'the fallback only applies with one monitor');
  // Windows sometimes leaves the capture source's monitor id blank.
  await sc.app.evaluate(({ desktopCapturer }) => {
    const real = desktopCapturer.getSources.bind(desktopCapturer);
    desktopCapturer.getSources = async (opts) => (await real(opts)).map((s) => ({ ...s, display_id: '' }));
  });
  await sc.record(2000);
  await expect(sc.toolbar.locator('#save')).toBeEnabled();
  expect(await sc.messages()).toEqual([]);
});

test('selected monitor is unplugged before Start', async ({ sc }) => {
  await selectBox(sc);
  await sc.app.evaluate(({ desktopCapturer }) => {
    desktopCapturer.getSources = async () => []; // no screen to capture
  });
  await sc.click('start');
  await sc.waitMode('countdown');
  await sc.waitMode('selected');
  expect(await sc.modes()).not.toContain('recording');
  expect(await sc.messages()).toEqual([expect.stringMatching(/Could not find the selected monitor/)]);
});

test('Stop as the countdown ends, then Start, runs the full new countdown', async ({ sc }) => {
  await selectBox(sc);
  // When the countdown window closes, recording begins 250 ms later. Stop and Start inside that gap.
  await sc.app.evaluate(({ app, ipcMain }) => {
    globalThis.__restartedAt = new Promise((resolve) => {
      app.on('browser-window-created', function onWin(_e, w) {
        w.webContents.once('did-finish-load', () => {
          if (!w.webContents.getURL().includes('/countdown.html')) return;
          app.off('browser-window-created', onWin);
          w.once('closed', () => setTimeout(() => {
            ipcMain.emit('tb:stop', {});
            ipcMain.emit('tb:start', {});
            resolve(Date.now());
          }, 50));
        });
      });
    });
  });
  await sc.click('start');
  const restartedAt = await sc.app.evaluate(() => globalThis.__restartedAt);
  await sc.waitMode('recording');
  const took = Date.now() - restartedAt;
  expect(took, 'second countdown length in ms').toBeGreaterThanOrEqual(3000);
  expect(await sc.modes()).toEqual(['idle', 'selecting', 'selected', 'countdown', 'selected', 'countdown', 'recording']);
});

test.describe('conversion to MP4 fails', () => {
  test.use({ env: { SCREENCAST_FFMPEG: path.join(__dirname, 'no-such-ffmpeg.exe') } });

  test('the raw recording can be saved as WebM', async ({ sc }, testInfo) => {
    await sc.record(2000);
    expect(await sc.messages()).toEqual([expect.stringMatching(/Could not convert the recording to MP4/)]);
    await expect(sc.toolbar.locator('#save')).toBeEnabled();
    const { size } = sc.unsavedFile(/^raw-.*\.webm$/);
    const base = path.join(testInfo.outputDir, 'clip'); // no extension: the app adds .webm
    fs.mkdirSync(testInfo.outputDir, { recursive: true });
    await sc.saveAs(base);
    await sc.click('save');
    await sc.waitMode('selected');
    expect(fs.statSync(`${base}.webm`).size).toBe(size);
    expect(fs.existsSync(`${base}.mp4`)).toBe(false);
  });
});
