const fs = require('fs');
const { test, expect, probe } = require('./fixtures');

test('select, record, pause, resume, stop and save', async ({ sc }, testInfo) => {
  await sc.select([100, 100], [741, 501]);
  await sc.waitMode('selected');
  await expect(sc.toolbar.locator('#status')).toHaveText('Ready to record');

  await sc.click('start');
  await sc.waitMode('countdown');
  await sc.waitMode('recording');
  await sc.toolbar.waitForTimeout(2000);
  await sc.click('pause');
  await sc.waitMode('paused');
  await expect(sc.toolbar.locator('#pause')).toHaveText('Resume');
  await sc.toolbar.waitForTimeout(1500);
  await sc.click('pause');
  await sc.waitMode('recording');
  await sc.toolbar.waitForTimeout(2000);
  await sc.click('stop');
  await sc.waitMode('selected');
  await expect(sc.toolbar.locator('#status')).toHaveText('Recording ready to save');

  const out = testInfo.outputPath('clip.mp4');
  const { size, path: unsaved } = sc.unsavedFile();
  // H.264 + mono AAC, and the paused 1.5 s is cut out: about 4 s of the 5.5 s.
  const info = probe(unsaved);
  expect(info.video).toBe('h264');
  expect(info.audio).toBe('aac');
  expect(info.channels).toBe('mono');
  expect(info.duration).toBeGreaterThan(3.5);
  expect(info.duration).toBeLessThan(5);
  await sc.saveAs(out);
  await sc.click('save');
  await expect.poll(() => sc.modes()).toEqual(expect.arrayContaining(['saving']));
  await sc.waitMode('selected');
  expect(fs.statSync(out).size).toBe(size);
  await expect(sc.toolbar.locator('#save')).toBeDisabled();

  await sc.click('cancel');
  await sc.waitMode('idle');
  expect(await sc.messages()).toEqual([]);
});

test('the recording reaches disk while recording', async ({ sc }) => {
  await sc.select([100, 100], [741, 501]);
  await sc.waitMode('selected');
  await sc.click('start');
  await sc.waitMode('recording');
  // Chunks arrive about every second, so the raw file keeps growing before Stop.
  // (Chromium's MP4 writer only flushes now and then, so it fails this.)
  await expect.poll(() => sc.rawSize(), { timeout: 3000 }).toBeGreaterThan(0);
  for (let i = 0; i < 3; i++) {
    const before = sc.rawSize();
    await expect.poll(() => sc.rawSize(), { timeout: 2000, intervals: [100] }).toBeGreaterThan(before);
  }
  await sc.click('stop');
  await sc.waitMode('selected');
});

test('Esc cancels selecting', async ({ sc }) => {
  await sc.click('select');
  await sc.waitMode('selecting');
  const page = await sc.selectorPage();
  await page.keyboard.down('Escape'); // the window closes before key-up
  await sc.waitMode('idle');
});

test('a box that is too small is refused', async ({ sc }) => {
  await sc.select([100, 100], [200, 200]);
  const page = await sc.selectorPage();
  await expect(page.locator('#hint')).toContainText('Too small');
  expect((await sc.modes()).at(-1)).toBe('selecting');
});
