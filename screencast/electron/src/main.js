// Main process: windows, app state, and recording files.
const {
  app, BrowserWindow, ipcMain, screen, session, desktopCapturer, dialog, globalShortcut,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const BUBBLE_W = 120;
const BUBBLE_H = 140;
const BUBBLE_PAD = 20;
const MIN_SEL = 200;
const COUNTDOWN_SECS = 3;
const BORDER_GAP = 2; // space between box edge and border, so the border is never recorded
const BORDER_W = 2;

const TEMP_DIR = path.join(os.tmpdir(), 'screencast');
const PRELOAD = path.join(__dirname, 'preload.js');
const SELFTEST = process.argv.includes('--selftest');
const SYNCTEST = SELFTEST && process.argv.includes('--sync'); // A/V sync check with test signals

let toolbar = null;
let recorder = null;
let borderWin = null;
let bubbleWin = null;
let countdownWin = null;
let selectors = [];
let countdownTimers = [];
let quitting = false;

// mode: idle | selecting | selected | countdown | recording | paused | finishing
const st = {
  mode: 'idle',
  selection: null, // { displayId, displayBounds, rel, rect }
  unsaved: null, // { path, startedAt }
  elapsedMs: 0,
  runningSince: null,
};
let modeBeforeSelect = 'idle';
let rec = null; // { ready, resolveReady, began, rawPath, stream, startedAt }

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (SYNCTEST) app.commandLine.appendSwitch('use-fake-device-for-media-stream');

// ---------- helpers ----------

function file(name) {
  return path.join(__dirname, name);
}

function webPrefs(extra = {}) {
  return {
    preload: PRELOAD,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    spellcheck: false,
    ...extra,
  };
}

// Frameless, transparent, click-through window that floats on top.
function overlayWin(bounds) {
  const w = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: webPrefs(),
  });
  w.setIgnoreMouseEvents(true);
  w.setAlwaysOnTop(true, 'screen-saver');
  w.once('ready-to-show', () => w.showInactive());
  return w;
}

function destroy(w) {
  if (w && !w.isDestroyed()) w.destroy();
  return null;
}

function ffmpegPath() {
  return require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function log(...args) {
  if (SELFTEST) console.log('[screencast]', ...args);
}

function pushState() {
  if (!toolbar || toolbar.isDestroyed()) return;
  toolbar.webContents.send('state', {
    mode: st.mode,
    hasUnsaved: !!st.unsaved,
    elapsedMs: st.elapsedMs,
    runningSince: st.runningSince,
  });
  if (borderWin && !borderWin.isDestroyed()) {
    borderWin.webContents.send('recording', st.mode === 'recording' || st.mode === 'paused');
  }
}

function setMode(mode) {
  st.mode = mode;
  log('mode ->', mode);
  pushState();
}

function message(text, type = 'info') {
  log('message:', text);
  if (SELFTEST) return;
  dialog.showMessageBox(toolbar, { type, title: 'Screencast', message: text, buttons: ['OK'] });
}

async function ask(text) {
  if (SELFTEST) return true;
  const { response } = await dialog.showMessageBox(toolbar, {
    type: 'warning', title: 'Screencast', message: text, buttons: ['Yes', 'No'], defaultId: 1, cancelId: 1,
  });
  return response === 0;
}

// ---------- toolbar ----------

function createToolbar() {
  const wa = screen.getPrimaryDisplay().workArea;
  const width = 660;
  const height = 52;
  toolbar = new BrowserWindow({
    width,
    height,
    x: Math.round(wa.x + (wa.width - width) / 2),
    y: wa.y + 16,
    frame: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#1f2328',
    title: 'Screencast',
    webPreferences: webPrefs(),
  });
  toolbar.setAlwaysOnTop(true, 'screen-saver');
  toolbar.loadFile(file('toolbar.html'));
  toolbar.webContents.on('did-finish-load', pushState);
  toolbar.on('close', async (e) => {
    if (quitting) return;
    e.preventDefault();
    if (await confirmClose()) {
      quitting = true;
      app.quit();
    }
  });
}

async function confirmClose() {
  if (['countdown', 'recording', 'paused', 'finishing'].includes(st.mode)) {
    return ask('A recording is in progress. Close and discard it?');
  }
  if (st.unsaved) return ask('You have an unsaved recording. Close anyway?');
  return true;
}

// ---------- selection ----------

function startSelect() {
  if (st.mode !== 'idle' && st.mode !== 'selected') return;
  modeBeforeSelect = st.mode;
  setMode('selecting');
  for (const d of screen.getAllDisplays()) {
    const w = new BrowserWindow({
      ...d.bounds,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      hasShadow: false,
      enableLargerThanScreen: true,
      show: false,
      webPreferences: webPrefs(),
    });
    w.setAlwaysOnTop(true, 'screen-saver', 1);
    w.setBounds(d.bounds);
    w.displayId = d.id;
    w.loadFile(file('selector.html'), { query: { min: String(MIN_SEL) } });
    w.once('ready-to-show', () => {
      w.show();
      w.focus();
    });
    selectors.push(w);
  }
  globalShortcut.register('Escape', cancelSelect);
}

function closeSelectors() {
  globalShortcut.unregister('Escape');
  selectors.forEach(destroy);
  selectors = [];
}

function cancelSelect() {
  if (st.mode !== 'selecting') return;
  closeSelectors();
  setMode(modeBeforeSelect);
}

ipcMain.on('select:done', (e, r) => {
  if (st.mode !== 'selecting') return;
  const w = BrowserWindow.fromWebContents(e.sender);
  const d = w && screen.getAllDisplays().find((x) => x.id === w.displayId);
  closeSelectors();
  if (!d) return setMode(modeBeforeSelect);
  // Scale in case the window size differs from the display size.
  const sx = d.bounds.width / r.vw;
  const sy = d.bounds.height / r.vh;
  const rel = {
    x: Math.round(r.x * sx),
    y: Math.round(r.y * sy),
    width: Math.round(r.width * sx),
    height: Math.round(r.height * sy),
  };
  applySelection(d, rel);
});

ipcMain.on('select:cancel', cancelSelect);

function applySelection(d, rel) {
  const rect = { x: d.bounds.x + rel.x, y: d.bounds.y + rel.y, width: rel.width, height: rel.height };
  st.selection = { displayId: d.id, displayBounds: d.bounds, rel, rect };
  log('selection', JSON.stringify(rect));
  showBorder(rect);
  showBubble(rect);
  if (toolbar && !toolbar.isDestroyed()) toolbar.moveTop();
  setMode('selected');
}

function showBorder(r) {
  const o = BORDER_GAP + BORDER_W;
  const b = { x: r.x - o, y: r.y - o, width: r.width + 2 * o, height: r.height + 2 * o };
  if (!borderWin || borderWin.isDestroyed()) {
    borderWin = overlayWin(b);
    borderWin.loadFile(file('border.html'), { query: { w: String(BORDER_W) } });
  }
  borderWin.setBounds(b);
}

function showBubble(r) {
  const b = {
    x: r.x + r.width - BUBBLE_PAD - BUBBLE_W,
    y: r.y + r.height - BUBBLE_PAD - BUBBLE_H,
    width: BUBBLE_W,
    height: BUBBLE_H,
  };
  if (!bubbleWin || bubbleWin.isDestroyed()) {
    bubbleWin = overlayWin(b);
    bubbleWin.loadFile(file('bubble.html'));
  }
  bubbleWin.setBounds(b);
}

ipcMain.on('camera:error', (_e, text) => {
  bubbleWin = destroy(bubbleWin);
  message(`${text}\nYou can still record without the webcam.`, 'warning');
});

function cancelSelection() {
  if (st.mode !== 'selected') return;
  borderWin = destroy(borderWin);
  bubbleWin = destroy(bubbleWin); // releases the camera
  st.selection = null;
  setMode('idle');
}

// ---------- recording ----------

function createRecorder() {
  let resolveReady;
  const ready = new Promise((res) => { resolveReady = res; });
  rec = { ready, resolveReady, began: false, rawPath: null, stream: null, startedAt: null };
  recorder = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    skipTaskbar: true,
    webPreferences: webPrefs({ backgroundThrottling: false }),
  });
  recorder.loadFile(file('recorder.html'));
}

function closeRecorder() {
  recorder = destroy(recorder);
}

ipcMain.handle('rec:config', () => ({
  rel: st.selection.rel,
  displayBounds: st.selection.displayBounds,
  scaleFactor: screen.getAllDisplays().find((d) => d.id === st.selection.displayId)?.scaleFactor || 1,
  testSignal: SYNCTEST,
}));

ipcMain.on('rec:ready', () => rec && rec.resolveReady(true));

ipcMain.on('rec:error', (_e, text) => {
  log('recorder error:', text);
  if (!rec) return;
  rec.resolveReady(false);
  if (st.mode === 'countdown' && !rec.began) {
    abortCountdown();
    message(`Could not start recording.\n${text}`, 'error');
  } else if (st.mode === 'recording' || st.mode === 'paused') {
    message(`Recording problem: ${text}`, 'error');
    stop();
  }
});

// Recorder is actually capturing now (after the mic opened).
ipcMain.on('rec:live', () => {
  if (st.mode === 'recording' && !st.runningSince) {
    st.runningSince = Date.now();
    pushState();
  }
});

ipcMain.on('rec:warn', (_e, text) => message(text, 'warning'));
ipcMain.on('rec:ended', () => {
  if (st.mode === 'recording' || st.mode === 'paused') {
    message('Screen capture ended. The recording was stopped.', 'warning');
    stop();
  }
});

ipcMain.on('rec:chunk', (_e, bytes) => {
  if (rec && rec.stream && !rec.stream.destroyed) rec.stream.write(Buffer.from(bytes));
});

ipcMain.on('rec:stopped', () => finalize());

async function start() {
  if (st.mode !== 'selected') return;
  if (st.unsaved) {
    if (!(await ask('Discard the last recording?'))) return;
    if (st.mode !== 'selected') return;
    discardUnsaved();
  }
  setMode('countdown');
  createRecorder();
  runCountdown();
}

function runCountdown() {
  const r = st.selection.rect;
  const size = 180;
  countdownWin = overlayWin({
    x: Math.round(r.x + (r.width - size) / 2),
    y: Math.round(r.y + (r.height - size) / 2),
    width: size,
    height: size,
  });
  countdownWin.loadFile(file('countdown.html'), { query: { n: String(COUNTDOWN_SECS) } });
  countdownWin.once('ready-to-show', () => {
    for (let i = 1; i < COUNTDOWN_SECS; i++) {
      countdownTimers.push(setTimeout(() => {
        if (countdownWin && !countdownWin.isDestroyed()) countdownWin.webContents.send('count', COUNTDOWN_SECS - i);
      }, i * 1000));
    }
    countdownTimers.push(setTimeout(finishCountdown, COUNTDOWN_SECS * 1000));
  });
}

function clearCountdown() {
  countdownTimers.forEach(clearTimeout);
  countdownTimers = [];
  countdownWin = destroy(countdownWin);
}

function abortCountdown() {
  clearCountdown();
  closeRecorder();
  rec = null;
  setMode('selected');
}

async function finishCountdown() {
  clearCountdown();
  const ok = await rec.ready;
  if (!ok || st.mode !== 'countdown') return;
  // Short wait so the countdown is fully gone from the screen.
  setTimeout(begin, 250);
}

function begin() {
  if (st.mode !== 'countdown' || !rec) return;
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  rec.rawPath = path.join(TEMP_DIR, `raw-${Date.now()}.mp4`);
  rec.stream = fs.createWriteStream(rec.rawPath);
  rec.stream.on('error', (err) => {
    log('write error', err.message);
    message(`Could not write the recording to disk.\n${err.message}`, 'error');
    stop();
  });
  rec.began = true;
  rec.startedAt = new Date();
  st.elapsedMs = 0;
  st.runningSince = null; // set on 'rec:live'
  recorder.webContents.send('rec:begin');
  setMode('recording');
}

function togglePause() {
  if (st.mode === 'recording') {
    recorder.webContents.send('rec:pause');
    if (st.runningSince) st.elapsedMs += Date.now() - st.runningSince;
    st.runningSince = null;
    setMode('paused');
  } else if (st.mode === 'paused') {
    recorder.webContents.send('rec:resume');
    setMode('recording'); // timer resumes on 'rec:live'
  }
}

function stop() {
  if (st.mode === 'countdown' && !(rec && rec.began)) return abortCountdown();
  if (st.mode !== 'recording' && st.mode !== 'paused' && st.mode !== 'countdown') return;
  if (st.runningSince) st.elapsedMs += Date.now() - st.runningSince;
  st.runningSince = null;
  setMode('finishing');
  if (recorder && !recorder.isDestroyed()) recorder.webContents.send('rec:stop');
  else finalize();
}

async function finalize() {
  if (st.mode !== 'finishing' || !rec) return;
  const { rawPath, stream, startedAt } = rec;
  rec = null;
  closeRecorder();
  if (stream && !stream.destroyed) {
    await new Promise((res) => {
      stream.once('error', res);
      stream.end(res);
    });
  }
  const size = rawPath && fs.existsSync(rawPath) ? fs.statSync(rawPath).size : 0;
  if (!size) {
    if (rawPath) fs.rmSync(rawPath, { force: true });
    message('Nothing was recorded.', 'warning');
  } else {
    const out = path.join(TEMP_DIR, `rec-${Date.now()}.mp4`);
    try {
      await remux(rawPath, out);
      fs.rmSync(rawPath, { force: true });
      st.unsaved = { path: out, startedAt };
    } catch (err) {
      log('remux failed, keeping raw file:', err.message);
      st.unsaved = { path: rawPath, startedAt };
    }
  }
  setMode(st.selection ? 'selected' : 'idle');
}

// Rewrites the file so it has a proper index (correct duration, fast seeking).
function remux(src, dst) {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath(),
      ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-c', 'copy', '-movflags', '+faststart', dst],
      { windowsHide: true },
      (err, _out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()),
    );
  });
}

function discardUnsaved() {
  if (st.unsaved) fs.rmSync(st.unsaved.path, { force: true });
  st.unsaved = null;
  pushState();
}

async function save(targetPath) {
  if (!st.unsaved || (st.mode !== 'idle' && st.mode !== 'selected')) return;
  let filePath = targetPath;
  if (!filePath) {
    const res = await dialog.showSaveDialog(toolbar, {
      title: 'Save recording',
      defaultPath: path.join(app.getPath('videos'), `Screencast ${stamp(st.unsaved.startedAt)}.mp4`),
      filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
    });
    if (res.canceled || !res.filePath) return;
    filePath = res.filePath;
  }
  if (!/\.mp4$/i.test(filePath)) filePath += '.mp4';
  try {
    await fs.promises.copyFile(st.unsaved.path, filePath);
    fs.rmSync(st.unsaved.path, { force: true });
    st.unsaved = null;
    log('saved', filePath);
    pushState();
  } catch (err) {
    message(`Could not save the file.\n${err.message}`, 'error');
  }
}

// ---------- toolbar commands ----------

ipcMain.on('tb:select', startSelect);
ipcMain.on('tb:cancel', cancelSelection);
ipcMain.on('tb:start', start);
ipcMain.on('tb:pause', togglePause);
ipcMain.on('tb:stop', stop);
ipcMain.on('tb:save', () => save());
ipcMain.on('tb:close', () => toolbar && toolbar.close());

// ---------- offline lock-down and permissions ----------

function lockDown() {
  const ses = session.defaultSession;
  // Block every network request. Only local app files and in-memory media are allowed.
  ses.webRequest.onBeforeRequest((details, cb) => {
    const ok = /^(file|data|blob|devtools):/i.test(details.url);
    if (!ok) log('blocked request', details.url);
    cb({ cancel: !ok });
  });
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media' || perm === 'display-capture'));
  ses.setPermissionCheckHandler((_wc, perm) => perm === 'media' || perm === 'display-capture');
  ses.setDisplayMediaRequestHandler(async (_req, cb) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const id = st.selection ? String(st.selection.displayId) : '';
      const src = sources.find((s) => s.display_id === id) || sources[0];
      cb(src ? { video: src } : {});
    } catch {
      cb({});
    }
  });
  app.on('web-contents-created', (_e, wc) => {
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    if (SELFTEST) wc.on('console-message', (ev) => log('page:', ev.message));
  });
}

// ---------- self-test (dev only): scripted run, no dialogs ----------

function selftest() {
  const outArg = process.argv.find((a) => a.startsWith('--out='));
  const out = outArg ? outArg.slice(6) : path.join(os.tmpdir(), 'screencast-selftest.mp4');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn) => { while (!fn()) await wait(100); };
  const shot = async (name) => {
    const img = await toolbar.webContents.capturePage();
    fs.writeFileSync(path.join(path.dirname(out), `${name}.png`), img.toPNG());
  };
  (async () => {
    const d = screen.getPrimaryDisplay();
    applySelection(d, { x: 100, y: 100, width: 641, height: 401 });
    let flash = null;
    if (SYNCTEST) {
      // Window inside the box that flashes white on every wall-clock second.
      flash = new BrowserWindow({
        ...st.selection.rect, frame: false, focusable: false, skipTaskbar: true, show: false,
        backgroundColor: '#000', webPreferences: webPrefs({ backgroundThrottling: false }),
      });
      flash.setIgnoreMouseEvents(true);
      flash.setAlwaysOnTop(true, 'screen-saver');
      flash.loadFile(file('flash-test.html'));
      flash.once('ready-to-show', () => flash.showInactive());
      bubbleWin && bubbleWin.moveTop();
    }
    const [recMs, pauseMs] = SYNCTEST ? [3000, 2000] : [2000, 1500];
    await wait(1500);
    await start();
    await until(() => st.mode === 'recording');
    await wait(recMs);
    if (!SYNCTEST) await shot('toolbar-recording');
    togglePause();
    await wait(pauseMs);
    togglePause();
    await wait(recMs);
    stop();
    destroy(flash);
    await until(() => st.mode === 'selected');
    if (!SYNCTEST) await shot('toolbar-unsaved');
    await save(out);
    cancelSelection();
    log('selftest done', out);
    quitting = true;
    app.quit();
  })().catch((err) => {
    console.error('selftest failed', err);
    app.exit(1);
  });
}

// ---------- app lifecycle ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (toolbar && !toolbar.isDestroyed()) {
      toolbar.show();
      toolbar.focus();
    }
  });

  app.whenReady().then(() => {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEMP_DIR, { recursive: true });
    lockDown();
    createToolbar();
    if (SELFTEST) toolbar.webContents.once('did-finish-load', selftest);
  });

  app.on('window-all-closed', () => app.quit());

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    try {
      if (rec && rec.stream) rec.stream.destroy();
      fs.rmSync(TEMP_DIR, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });
}
