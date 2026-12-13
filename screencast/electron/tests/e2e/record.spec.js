const fs = require('fs');
const { test, expect } = require('./fixtures');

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
  const { size } = sc.unsavedFile();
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
