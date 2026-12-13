// Main process: windows, app state, and recording files.
const {
  app, BrowserWindow, ipcMain, screen, session, desktopCapturer, dialog, globalShortcut,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const {
  BORDER_W, stamp, clampSelection, borderBounds, bubbleBounds, pickSource, withExt, convertArgs, closeQuestion,
} = require('./logic');

const MIN_SEL = 200;
const COUNTDOWN_SECS = 3;
// Max wait for the recorder's last chunk after Stop. Tests shorten it.
const FINISH_TIMEOUT_MS = Number(process.env.SCREENCAST_FINISH_TIMEOUT_MS) || 10000;

const TEMP_DIR = path.join(os.tmpdir(), 'screencast');
const PRELOAD = path.join(__dirname, 'preload.js');

let toolbar = null;
let recorder = null;
let borderWin = null;
let bubbleWin = null;
let countdownWin = null;
let selectors = [];
let countdownTimers = [];
let quitting = false;
let closePending = false;
let savePromise = null; // set while a save runs

// mode: idle | selecting | selected | countdown | recording | paused | finishing | saving
const st = {
  mode: 'idle',
  selection: null, // { displayId, displayBounds, rel, rect }
  unsaved: null, // { path, startedAt, ext: 'mp4' | 'webm' }
  elapsedMs: 0,
  runningSince: null,
};
let modeBeforeSelect = 'idle';
let rec = null; // { ready, resolveReady, ext, began, rawPath, stream, startedAt, stopAt, stopTimer, failReason, captureError }

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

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
  // Tests set SCREENCAST_FFMPEG to a missing file to make the conversion fail.
  return process.env.SCREENCAST_FFMPEG || require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
}

const DEBUG = process.env.SCREENCAST_DEBUG === '1';

function log(...args) {
  if (DEBUG) console.log('[screencast]', ...args);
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
  dialog.showMessageBox(toolbar, { type, title: 'Screencast', message: text, buttons: ['OK'] });
}

async function ask(text) {
  log('ask:', text);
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
    if (closePending) return; // a close is already waiting or asking
    closePending = true;
    try {
      if (savePromise) {
        log('close: waiting for save to finish');
        await savePromise;
      }
      if (await confirmClose()) {
        quitting = true;
        app.quit();
      }
    } finally {
      closePending = false;
    }
  });
}

async function confirmClose() {
  const question = closeQuestion(st.mode, !!st.unsaved);
  return question ? ask(question) : true;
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
  // Backup to the selector's own clamp.
  const rel = clampSelection(r, d.bounds);
  if (!rel) return setMode(modeBeforeSelect); // nothing left on this monitor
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
  const b = borderBounds(r);
  if (!borderWin || borderWin.isDestroyed()) {
    borderWin = overlayWin(b);
    borderWin.loadFile(file('border.html'), { query: { w: String(BORDER_W) } });
  }
  borderWin.setBounds(b);
}

function showBubble(r) {
  const b = bubbleBounds(r);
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
  rec = {
    ready, resolveReady, began: false, rawPath: null, stream: null, startedAt: null, stopTimer: null, failReason: null,
  };
  const w = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    skipTaskbar: true,
    webPreferences: webPrefs({ backgroundThrottling: false }),
  });
  recorder = w;
  w.webContents.on('render-process-gone', (_e, details) => {
    if (w !== recorder) return; // already closed or replaced
    onRecorderGone(details.reason);
  });
  w.loadFile(file('recorder.html'));
}

function onRecorderGone(reason) {
  log('recorder gone:', reason);
  closeRecorder();
  if (!rec) return;
  rec.resolveReady(false);
  if (st.mode === 'countdown' && !rec.began) {
    abortCountdown();
    message('Could not start recording. The recorder stopped unexpectedly.', 'error');
  } else if (['recording', 'paused', 'finishing'].includes(st.mode)) {
    rec.failReason = 'The recorder stopped unexpectedly.';
    if (st.mode === 'finishing') finalize();
    else stop(); // no recorder, so this goes straight to finalize()
  }
}

function closeRecorder() {
  const w = recorder;
  recorder = null; // clear first, so our own destroy is not treated as a crash
  destroy(w);
}

ipcMain.handle('rec:config', () => ({
  rel: st.selection.rel,
  displayBounds: st.selection.displayBounds,
  scaleFactor: screen.getAllDisplays().find((d) => d.id === st.selection.displayId)?.scaleFactor || 1,
}));

/** Picks the selected monitor's capture source, or null. Logs why when there is no exact match. */
function findSource(sources, displays, displayId) {
  const src = pickSource(sources, displays, displayId);
  if (src && src.display_id !== displayId) log('capture source: no id match, using the only screen');
  if (!src) {
    log('capture source: no match for display', displayId,
      'sources:', JSON.stringify(sources.map((s) => ({ id: s.id, display_id: s.display_id }))),
      'displays:', JSON.stringify(displays.map((d) => d.id)));
  }
  return src;
}

ipcMain.on('rec:ready', (_e, mimeType) => {
  if (!rec) return;
  rec.ext = String(mimeType).startsWith('video/webm') ? 'webm' : 'mp4';
  log('recording as', mimeType);
  rec.resolveReady(true);
});

ipcMain.on('rec:error', (_e, text) => {
  log('recorder error:', text);
  if (!rec) return;
  rec.resolveReady(false);
  if (st.mode === 'countdown' && !rec.began) {
    const reason = rec.captureError || text;
    abortCountdown();
    message(`Could not start recording.\n${reason}`, 'error');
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
  if (st.mode === 'countdown' && rec && !rec.began) {
    abortCountdown();
    message('Screen capture ended before recording started.', 'warning');
  } else if (st.mode === 'recording' || st.mode === 'paused') {
    message('Screen capture ended. The recording was stopped.', 'warning');
    stop();
  }
});

ipcMain.on('rec:chunk', (_e, bytes) => {
  if (rec && rec.stream && !rec.stream.destroyed) rec.stream.write(Buffer.from(bytes));
});

ipcMain.on('rec:stopped', () => {
  if (rec && rec.stopAt) log('recorder stopped after', Date.now() - rec.stopAt, 'ms');
  finalize();
});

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
  const r = rec;
  if (!r) return;
  const ok = await r.ready;
  if (!ok || st.mode !== 'countdown' || rec !== r) return; // stopped, or a new countdown started
  // Short wait so the countdown is fully gone from the screen.
  setTimeout(() => begin(r), 250);
}

/** Starts recording, but only if `r` is still the current countdown. */
function begin(r) {
  if (st.mode !== 'countdown' || !rec || rec !== r) return;
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  rec.rawPath = path.join(TEMP_DIR, `raw-${Date.now()}.${rec.ext || 'mp4'}`);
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
  if (recorder && !recorder.isDestroyed()) {
    recorder.webContents.send('rec:stop');
    if (rec) rec.stopAt = Date.now();
    if (rec) rec.stopTimer = setTimeout(onStopTimeout, FINISH_TIMEOUT_MS);
  } else {
    finalize();
  }
}

function onStopTimeout() {
  if (st.mode !== 'finishing') return;
  log('recorder did not stop in time');
  if (rec) rec.failReason = 'The recorder did not finish in time.';
  finalize();
}

async function finalize() {
  if (st.mode !== 'finishing' || !rec) return;
  clearTimeout(rec.stopTimer);
  const { rawPath, stream, startedAt, failReason } = rec;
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
    if (failReason) message(`${failReason} The recording could not be kept.`, 'error');
    else message('Nothing was recorded.', 'warning');
  } else {
    if (failReason) message(`${failReason} The recording was kept up to that point.`, 'warning');
    const out = path.join(TEMP_DIR, `rec-${Date.now()}.mp4`);
    try {
      const t0 = Date.now();
      await convert(rawPath, out);
      log('converted', fs.statSync(rawPath).size, 'bytes in', Date.now() - t0, 'ms');
      fs.rmSync(rawPath, { force: true });
      st.unsaved = { path: out, startedAt, ext: 'mp4' };
    } catch (err) {
      log('convert failed, keeping raw file:', err.message);
      fs.rmSync(out, { force: true });
      const ext = path.extname(rawPath).slice(1);
      st.unsaved = { path: rawPath, startedAt, ext };
      if (ext === 'webm') {
        message('Could not convert the recording to MP4. You can save it as WebM. It plays in VLC.', 'warning');
      }
    }
  }
  setMode(st.selection ? 'selected' : 'idle');
}

// Turns the raw recording into the final MP4 (see convertArgs). Also gives it a proper
// index, so duration and seeking work. A cut-off raw file still converts.
function convert(src, dst) {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath(),
      convertArgs(src, dst),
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

/**
 * Returns the path to save to (.mp4, or .webm if conversion failed), or null if cancelled.
 * If the app has to add the extension, Windows never checked that name, so ask before
 * replacing a file.
 */
async function chooseSavePath(item, targetPath) {
  const ext = item.ext || 'mp4';
  let defaultPath = path.join(app.getPath('videos'), `Screencast ${stamp(item.startedAt)}.${ext}`);
  for (;;) {
    let filePath = targetPath;
    if (!filePath) {
      const res = await dialog.showSaveDialog(toolbar, {
        title: 'Save recording',
        defaultPath,
        filters: [{ name: ext === 'webm' ? 'WebM video' : 'MP4 video', extensions: [ext] }],
      });
      if (res.canceled || !res.filePath) return null;
      filePath = res.filePath;
    }
    const { path: fullPath, added } = withExt(filePath, ext);
    if (!added) return fullPath; // the dialog checked this exact name
    if (!fs.existsSync(fullPath)) return fullPath;
    if (await ask(`${path.basename(fullPath)} already exists. Replace it?`)) return fullPath;
    if (targetPath) return null; // no dialog to reopen
    defaultPath = filePath; // reopen the dialog with the typed name
  }
}

/** Saves the unsaved recording. Returns a promise that settles when the save is over. */
function save(targetPath) {
  if (!st.unsaved || (st.mode !== 'idle' && st.mode !== 'selected')) return Promise.resolve();
  savePromise = saveUnsaved(st.unsaved, st.mode, targetPath).finally(() => { savePromise = null; });
  return savePromise;
}

async function saveUnsaved(item, prevMode, targetPath) {
  setMode('saving'); // blocks Start, Save, Select and Cancel until done
  try {
    const filePath = await chooseSavePath(item, targetPath);
    if (!filePath) return;
    try {
      await fs.promises.copyFile(item.path, filePath);
    } catch (err) {
      message(`Could not save the file.\n${err.message}`, 'error');
      return;
    }
    log('saved', filePath);
    if (st.unsaved === item) st.unsaved = null;
    try {
      fs.rmSync(item.path, { force: true });
    } catch (err) {
      log('could not remove temp file:', err.message); // the save itself worked
    }
  } finally {
    setMode(prevMode);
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
    let src = null;
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      src = st.selection && findSource(sources, screen.getAllDisplays(), String(st.selection.displayId));
      if (!src && rec) rec.captureError = 'Could not find the selected monitor. Select the box again and retry.';
    } catch (err) {
      log('capture source error:', err.message);
    }
    try {
      cb(src ? { video: src } : {});
    } catch (err) {
      // Refusing with {} rejects the request but also throws here. Expected.
      log('capture refused:', err.message);
    }
  });
  app.on('web-contents-created', (_e, wc) => {
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    if (DEBUG) wc.on('console-message', (ev) => log('page:', ev.message));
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
