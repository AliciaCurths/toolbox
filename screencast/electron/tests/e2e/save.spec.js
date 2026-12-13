// Saving: the file must arrive whole, whatever else is clicked meanwhile.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('./fixtures');

test('buttons are blocked while a save runs', async ({ sc }, testInfo) => {
  await sc.record(2000);
  const { size } = sc.unsavedFile();
  const out = testInfo.outputPath('race.mp4');
  await sc.saveAs(out, 1000); // the save dialog stays open for 1 s
  await sc.click('save');
  await sc.waitMode('saving');
  for (const id of ['select', 'cancel', 'start', 'save']) await expect(sc.toolbar.locator(`#${id}`)).toBeDisabled();
  // The main process must ignore these too, not just the buttons.
  await sc.send('tb:start', 'tb:save', 'tb:select', 'tb:cancel');
  await sc.waitMode('selected');
  expect(fs.statSync(out).size).toBe(size);
  await expect(sc.toolbar.locator('#save')).toBeDisabled(); // nothing left to save
  const modes = await sc.modes();
  expect(modes.slice(modes.indexOf('saving'))).toEqual(['saving', 'selected']);
  expect(await sc.messages()).toEqual([]);
});

test('Close during a save waits for it, then quits', async ({ sc }, testInfo) => {
  await sc.record(2000);
  const { size } = sc.unsavedFile();
  const out = testInfo.outputPath('close.mp4');
  await sc.saveAs(out, 1000);
  await sc.click('save');
  await sc.waitMode('saving');
  const closed = sc.app.waitForEvent('close');
  await sc.click('close');
  await closed;
  expect(fs.statSync(out).size).toBe(size);
});

test('Save asks before replacing a file when it adds .mp4', async ({ sc }, testInfo) => {
  await sc.record(2000);
  const { size } = sc.unsavedFile();
  const base = path.join(testInfo.outputDir, 'existing'); // no extension: the app adds .mp4
  fs.mkdirSync(testInfo.outputDir, { recursive: true });
  fs.writeFileSync(`${base}.mp4`, 'keep me');
  const question = 'existing.mp4 already exists. Replace it?';

  // "No" reopens the dialog; cancelling it keeps both files as they were.
  await sc.saveAs(base);
  await sc.answer(false);
  await sc.click('save');
  await expect.poll(() => sc.messages()).toEqual([question]);
  await sc.waitMode('selected');
  expect(fs.readFileSync(`${base}.mp4`, 'utf8')).toBe('keep me');
  await expect(sc.toolbar.locator('#save')).toBeEnabled();

  // "Yes" replaces the file.
  await sc.saveAs(base);
  await sc.answer(true);
  await sc.click('save');
  await expect.poll(() => sc.messages()).toEqual([question, question]);
  await sc.waitMode('selected');
  expect(fs.statSync(`${base}.mp4`).size).toBe(size);
  await expect(sc.toolbar.locator('#save')).toBeDisabled();
});
