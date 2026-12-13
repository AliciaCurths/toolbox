// Shared setup for the end-to-end tests: launches the app and gives helpers to drive it.
const { test: base, expect, _electron: electron } = require('@playwright/test');
const { spawnSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_DIR = path.join(__dirname, '..', '..');
const TEMP_DIR = path.join(os.tmpdir(), 'screencast'); // where the app keeps unsaved recordings

/**
 * Replaces the app's dialogs with fakes. Messages are logged to `__t.messages`.
 * Yes/No questions take answers from `__t.answers` (Yes when empty).
 * Save dialogs take `{ path, delayMs }` from `__t.saves` (cancel when empty).
 */
function stubDialogs({ dialog }) {
  const t = { messages: [], answers: [], saves: [] };
  globalThis.__t = t;
  dialog.showMessageBox = async (a, b) => {
    const opts = b || a;
    t.messages.push(opts.message);
    if (opts.buttons && opts.buttons.length > 1) return { response: (t.answers.length ? t.answers.shift() : true) ? 0 : 1 };
    return { response: 0 };
  };
  dialog.showSaveDialog = async () => {
    const next = t.saves.shift();
    if (!next) return { canceled: true, filePath: '' };
    if (next.delayMs) await new Promise((r) => setTimeout(r, next.delayMs));
    return { canceled: false, filePath: next.path };
  };
}

/** Helpers to drive one running app. */
class Screencast {
  /**
   * @param {import('@playwright/test').ElectronApplication} app
   * @param {import('@playwright/test').Page} toolbar
   */
  constructor(app, toolbar) {
    this.app = app;
    this.toolbar = toolbar;
  }

  /** Clicks a toolbar button: select, cancel, start, pause, stop, save or close. */
  click(id) {
    return this.toolbar.click(`#${id}`);
  }

  /** Waits for the app's mode, as shown by the toolbar. */
  waitMode(mode, timeout = 15_000) {
    return expect(this.toolbar.locator('body')).toHaveAttribute('data-mode', mode, { timeout });
  }

  /** Every mode the toolbar has shown since launch, in order. */
  modes() {
    return this.toolbar.evaluate(() => window.__modes);
  }

  /** Messages and questions the app has shown. */
  messages() {
    return this.app.evaluate(() => globalThis.__t.messages);
  }

  /** Answers for the next Yes/No questions (true = Yes). */
  answer(...answers) {
    return this.app.evaluate((_e, a) => globalThis.__t.answers.push(...a), answers);
  }

  /** What the next Save dialog returns. */
  saveAs(filePath, delayMs = 0) {
    return this.app.evaluate((_e, s) => globalThis.__t.saves.push(s), { path: filePath, delayMs });
  }

  /**
   * Sends toolbar commands straight to the main process, in the same tick.
   * Unlike clicks, this skips the buttons' disabled state, to test the main process's own guards.
   */
  send(...channels) {
    return this.app.evaluate(({ ipcMain }, chs) => chs.forEach((ch) => ipcMain.emit(ch, {})), channels);
  }

  /** Runs code in the hidden recorder window. Does not wait for it to finish. */
  inRecorder(code) {
    return this.app.evaluate(({ BrowserWindow }, js) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().split('?')[0].endsWith('recorder.html'));
      if (!w) throw new Error('no recorder window');
      w.webContents.executeJavaScript(js).catch(() => {});
    }, code);
  }

  /** Waits until the recorder has its screen capture. */
  async waitRecorderReady() {
    await expect.poll(() => this.app.evaluate(async ({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().split('?')[0].endsWith('recorder.html'));
      return !!w && w.webContents.executeJavaScript('!!(screenStream && recorder)').catch(() => false);
    })).toBe(true);
  }

  /** Crashes the hidden recorder window. */
  crashRecorder() {
    return this.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().split('?')[0].endsWith('recorder.html'));
      w.webContents.forcefullyCrashRenderer();
    });
  }

  /** The primary display's bounds. */
  primaryBounds() {
    return this.app.evaluate(({ screen }) => screen.getPrimaryDisplay().bounds);
  }

  /** Bounds of the window showing `page` (e.g. 'border.html'), or null. */
  windowBounds(page) {
    return this.app.evaluate(({ BrowserWindow }, p) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().split('?')[0].endsWith(p));
      return w ? w.getBounds() : null;
    }, page);
  }

  /** Waits for the selector window on the primary display to load, and returns it. */
  async selectorPage() {
    const b = await this.primaryBounds();
    let page = null;
    await expect.poll(async () => {
      for (const p of this.app.windows()) {
        if (!p.url().split('?')[0].endsWith('selector.html') || p.isClosed()) continue;
        const xy = await p.evaluate(() => [window.screenX, window.screenY, document.readyState]).catch(() => null);
        if (xy && xy[0] === b.x && xy[1] === b.y && xy[2] === 'complete') page = p;
      }
      return !!page;
    }).toBe(true);
    return page;
  }

  /**
   * Clicks Select and drags on the primary display, in display pixels.
   * Points may be past the screen edges.
   */
  async select(from, to) {
    await this.click('select');
    await this.waitMode('selecting');
    const page = await this.selectorPage();
    await page.mouse.move(from[0], from[1]);
    await page.mouse.down();
    await page.mouse.move(to[0], to[1]);
    await page.mouse.up();
  }

  /** Selects a box, starts, records for `ms`, stops, and waits for the recording to be ready. */
  async record(ms = 2000) {
    if ((await this.toolbar.locator('body').getAttribute('data-mode')) !== 'selected') {
      await this.select([100, 100], [741, 501]);
      await this.waitMode('selected');
    }
    await this.click('start');
    await this.waitMode('recording');
    await this.toolbar.waitForTimeout(ms);
    await this.click('stop');
    await this.waitMode('selected');
  }

  /**
   * Path and size of the unsaved recording in the app's temp folder.
   * @param {RegExp} pattern File name to look for: the converted MP4 by default.
   */
  unsavedFile(pattern = /^rec-.*\.mp4$/) {
    const files = fs.readdirSync(TEMP_DIR).filter((f) => pattern.test(f));
    expect(files, 'one unsaved recording in the temp folder').toHaveLength(1);
    const file = path.join(TEMP_DIR, files[0]);
    return { path: file, size: fs.statSync(file).size };
  }

  /** Size of the raw file being recorded right now, or 0 if there is none yet. */
  rawSize() {
    const files = fs.existsSync(TEMP_DIR) ? fs.readdirSync(TEMP_DIR).filter((f) => f.startsWith('raw-')) : [];
    return files.length ? fs.statSync(path.join(TEMP_DIR, files[0])).size : 0;
  }
}

/**
 * Reads a video file's codecs and duration with ffmpeg.
 * @param {string} file
 * @returns {{ video: string | null, audio: string | null, channels: string | null, duration: number }}
 */
function probe(file) {
  const out = spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr;
  const d = out.match(/Duration: (\d+):(\d+):([\d.]+)/);
  return {
    video: (out.match(/Video: (\w+)/) || [])[1] || null,
    audio: (out.match(/Audio: (\w+)/) || [])[1] || null,
    channels: (out.match(/Audio: .*?\d+ Hz, (\w+)/) || [])[1] || null,
    duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
  };
}

/**
 * @type {import('@playwright/test').TestType<{ env: Record<string, string>, sc: Screencast }, {}>}
 */
const test = base.extend({
  env: [{}, { option: true }], // extra environment variables for the app

  sc: async ({ env }, use, testInfo) => {
    const app = await electron.launch({
      args: [APP_DIR, '--use-fake-device-for-media-stream'], // fake camera and mic
      env: { ...process.env, SCREENCAST_DEBUG: '1', ...env },
    });
    const log = [];
    let closed = false;
    app.on('close', () => { closed = true; });
    app.process().stdout.on('data', (d) => log.push(String(d)));
    app.process().stderr.on('data', (d) => log.push(String(d)));
    try {
      const toolbar = await app.firstWindow();
      await toolbar.waitForLoadState();
      await app.evaluate(stubDialogs);
      await toolbar.evaluate(() => {
        window.__modes = [document.body.dataset.mode];
        new MutationObserver(() => {
          const m = document.body.dataset.mode;
          if (window.__modes.at(-1) !== m) window.__modes.push(m);
        })
          .observe(document.body, { attributes: true, attributeFilter: ['data-mode'] });
      });
      await use(new Screencast(app, toolbar));
    } finally {
      if (!closed) {
        // Close like a user would; the fake dialogs answer Yes to "discard?".
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.close()))
          .catch(() => {});
        await app.close().catch(() => {});
      }
      await testInfo.attach('app log', { body: log.join(''), contentType: 'text/plain' });
      fs.mkdirSync(testInfo.outputDir, { recursive: true });
      fs.writeFileSync(testInfo.outputPath('app.log'), log.join('')); // the console copy gets cut short
    }
  },
});

module.exports = { test, expect, probe };
