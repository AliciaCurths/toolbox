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
const FINISH_TIMEOUT_MS = 10000; // max wait for the recorder's last chunk after Stop

const TEMP_DIR = path.join(os.tmpdir(), 'screencast');
const PRELOAD = path.join(__dirname, 'preload.js');
const SELFTEST = process.argv.includes('--selftest');
const SYNCTEST = SELFTEST && process.argv.includes('--sync'); // A/V sync check with test signals
// Self-test only: simulate a recorder failure (crash | hang | crash-countdown).
const FAULT = SELFTEST ? (process.argv.find((a) => a.startsWith('--fault=')) || '').slice(8) : '';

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
  unsaved: null, // { path, startedAt }
  elapsedMs: 0,
  runningSince: null,
};
let modeBeforeSelect = 'idle';
let rec = null; // { ready, resolveReady, began, rawPath, stream, startedAt, stopTimer, failReason, captureError }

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

let selftestAnswer = true; // self-test only: answer to every ask()
let selftestAsks = 0; // self-test only: questions asked so far

async function ask(text) {
  if (SELFTEST) {
    selftestAsks++;
    log('ask:', text, '->', selftestAnswer ? 'Yes' : 'No');
    return selftestAnswer;
  }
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
  // Clamp each edge to the monitor, as a backup to the selector's own clamp.
  const clamp = (v, max) => Math.max(0, Math.min(max, Math.round(v)));
  const left = clamp(r.x * sx, d.bounds.width);
  const top = clamp(r.y * sy, d.bounds.height);
  const right = clamp((r.x + r.width) * sx, d.bounds.width);
  const bottom = clamp((r.y + r.height) * sy, d.bounds.height);
  const rel = { x: left, y: top, width: right - left, height: bottom - top };
  if (rel.width < 2 || rel.height < 2) return setMode(modeBeforeSelect); // nothing left on this monitor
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
  testSignal: SYNCTEST,
}));

/**
 * Finds the capture source for the selected monitor. Returns null rather than guess,
 * so the wrong screen is never recorded.
 */
function pickSource(sources, displays, displayId) {
  const idOf = (s) => (FAULT === 'monitor-id' ? '' : s.display_id); // self-test: Windows left ids blank
  const wanted = FAULT === 'monitor-gone' ? 'gone' : displayId; // self-test: monitor was unplugged
  const match = sources.find((s) => idOf(s) === wanted);
  if (match) return match;
  // No id match. Only safe if there is one monitor and it is the selected one.
  if (sources.length === 1 && displays.length === 1 && String(displays[0].id) === wanted) {
    log('capture source: no id match, using the only screen');
    return sources[0];
  }
  log('capture source: no match for display', wanted,
    'sources:', JSON.stringify(sources.map((s) => ({ id: s.id, display_id: idOf(s) }))),
    'displays:', JSON.stringify(displays.map((d) => d.id)));
  return null;
}

ipcMain.on('rec:ready', () => rec && rec.resolveReady(true));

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
  if (recorder && !recorder.isDestroyed()) {
    recorder.webContents.send('rec:stop');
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

/**
 * Returns the .mp4 path to save to, or null if cancelled. If the app has to add
 * ".mp4", Windows never checked that name, so ask before replacing a file.
 */
async function chooseSavePath(item, targetPath) {
  let defaultPath = path.join(app.getPath('videos'), `Screencast ${stamp(item.startedAt)}.mp4`);
  for (;;) {
    let filePath = targetPath;
    if (!filePath) {
      const res = await dialog.showSaveDialog(toolbar, {
        title: 'Save recording',
        defaultPath,
        filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
      });
      if (res.canceled || !res.filePath) return null;
      filePath = res.filePath;
    }
    if (/\.mp4$/i.test(filePath)) return filePath; // the dialog checked this exact name
    const mp4Path = `${filePath}.mp4`;
    if (!fs.existsSync(mp4Path)) return mp4Path;
    if (await ask(`${path.basename(mp4Path)} already exists. Replace it?`)) return mp4Path;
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
      src = st.selection && pickSource(sources, screen.getAllDisplays(), String(st.selection.displayId));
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
    if (FAULT) {
      await faultTest(out, recMs, wait, until);
      quitting = true;
      app.quit();
      return;
    }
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

// Self-test only: break the recorder on purpose and check the app recovers.
async function faultTest(out, recMs, wait, until) {
  const check = (ok, what) => {
    if (!ok) throw new Error(`fault=${FAULT}: ${what}`);
  };
  const t0 = Date.now();
  if (FAULT !== 'drag-past-edge') await start();
  if (FAULT === 'crash-countdown') {
    await until(() => recorder && st.mode === 'countdown');
    await wait(1000);
    recorder.webContents.forcefullyCrashRenderer();
    await until(() => st.mode === 'selected');
    check(!st.unsaved, 'expected no recording');
  } else if (FAULT === 'crash' || FAULT === 'hang') {
    await until(() => st.mode === 'recording');
    await wait(recMs);
    if (FAULT === 'crash') {
      recorder.webContents.forcefullyCrashRenderer();
    } else {
      recorder.webContents.executeJavaScript('for (;;) {}').catch(() => {});
      await wait(300);
      stop();
    }
    await until(() => st.mode === 'selected');
    // MP4 MediaRecorder holds all data until stop, so nothing can be kept (see REVIEW-ITEMS #8).
    check(!st.unsaved, 'expected no recording');
  } else if (FAULT === 'save-race' || FAULT === 'save-close') {
    await until(() => st.mode === 'recording');
    await wait(recMs);
    stop();
    await until(() => st.mode === 'selected');
    check(st.unsaved, 'expected a recording to save');
    const size = fs.statSync(st.unsaved.path).size;
    log('expected size', size);
    const saving = save(out); // no dialog, so the copy is already running
    check(st.mode === 'saving', `expected mode saving, got ${st.mode}`);
    if (FAULT === 'save-close') {
      toolbar.close(); // should wait for the save, then quit
      await new Promise(() => {}); // the app quits; the caller checks the file
    }
    await start(); // would ask "Discard?" (auto-yes in self-test)
    save(out);
    startSelect();
    cancelSelection();
    await saving;
    check(st.mode === 'selected', `expected mode selected, got ${st.mode}`);
    check(!st.unsaved, 'expected the recording to be saved');
    check(fs.statSync(out).size === size, 'saved file has the wrong size');
  } else if (FAULT === 'monitor-id') {
    // Ids blank, one monitor: the safe fallback should record normally.
    await until(() => st.mode === 'recording');
    await wait(recMs);
    stop();
    await until(() => st.mode === 'selected');
    check(st.unsaved, 'expected a recording');
    await save(out);
  } else if (FAULT === 'monitor-gone') {
    let recorded = false;
    await until(() => {
      recorded = recorded || st.mode === 'recording';
      return st.mode === 'selected';
    });
    check(!recorded && !st.unsaved, 'expected no recording');
  } else if (FAULT === 'quick-restart') {
    await until(() => st.mode === 'countdown' && rec);
    check(await rec.ready, 'recorder not ready');
    finishCountdown(); // end the countdown now, so the 250 ms begin timer is pending
    await wait(50);
    stop(); // aborts the countdown
    await start(); // new countdown: must run its full length
    const t1 = Date.now();
    await until(() => st.mode === 'recording' || st.mode === 'selected');
    const took = Date.now() - t1;
    log('second countdown took', took, 'ms');
    check(st.mode === 'recording' && took >= COUNTDOWN_SECS * 1000,
      `recording started after ${took} ms, expected at least ${COUNTDOWN_SECS * 1000}`);
    stop();
    await until(() => st.mode === 'selected');
  } else if (FAULT === 'capture-ended-countdown') {
    await until(() => st.mode === 'countdown' && rec);
    check(await rec.ready, 'recorder not ready');
    // Same event Windows sends when the captured monitor goes away.
    recorder.webContents.executeJavaScript("screenStream.getVideoTracks()[0].dispatchEvent(new Event('ended'))");
    await until(() => st.mode !== 'countdown');
    check(st.mode === 'selected', `expected the countdown to stop, got mode ${st.mode}`);
    await wait(COUNTDOWN_SECS * 1000); // make sure nothing starts later
    check(st.mode === 'selected' && !st.unsaved, 'expected no recording');
  } else if (FAULT === 'save-overwrite') {
    await until(() => st.mode === 'recording');
    await wait(recMs);
    stop();
    await until(() => st.mode === 'selected');
    check(st.unsaved, 'expected a recording to save');
    const size = fs.statSync(st.unsaved.path).size;
    const base = path.join(path.dirname(out), 'existing'); // no extension: the app adds .mp4
    const keep = 'keep me';
    fs.writeFileSync(`${base}.mp4`, keep);
    // "No": the existing file must not change.
    selftestAnswer = false;
    let asks = selftestAsks;
    await save(base);
    check(selftestAsks === asks + 1, 'expected one "Replace?" question');
    check(fs.readFileSync(`${base}.mp4`, 'utf8') === keep, 'existing file was replaced after "No"');
    check(st.unsaved && st.mode === 'selected', 'expected the recording to stay unsaved');
    // "Yes": the file is replaced.
    selftestAnswer = true;
    asks = selftestAsks;
    await save(base);
    check(selftestAsks === asks + 1, 'expected one "Replace?" question');
    check(fs.statSync(`${base}.mp4`).size === size, 'existing file was not replaced after "Yes"');
    check(!st.unsaved, 'expected the recording to be saved');
  } else if (FAULT === 'drag-past-edge') {
    const d = screen.getDisplayNearestPoint(st.selection.rect);
    const { width: W, height: H } = d.bounds;
    const drag = async (from, to) => {
      startSelect();
      await until(() => selectors.length && selectors.every((w) => w.isVisible() && !w.webContents.isLoading()));
      await wait(300);
      const wc = selectors.find((w) => w.displayId === d.id).webContents;
      wc.sendInputEvent({ type: 'mouseDown', x: from[0], y: from[1], button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseMove', x: to[0], y: to[1], modifiers: ['leftButtonDown'] });
      wc.sendInputEvent({ type: 'mouseUp', x: to[0], y: to[1], button: 'left', clickCount: 1 });
      await until(() => st.mode === 'selected');
      return st.selection.rel;
    };
    let r = await drag([200, 200], [W + 400, H + 300]);
    log('drag down-right:', JSON.stringify(r));
    check(r.x === 200 && r.y === 200 && r.x + r.width === W && r.y + r.height === H, 'box not clamped at bottom-right');
    r = await drag([600, 500], [-300, -200]);
    log('drag up-left:', JSON.stringify(r));
    check(r.x === 0 && r.y === 0 && r.width === 600 && r.height === 500, 'box not clamped at top-left');
  } else {
    throw new Error(`unknown fault: ${FAULT}`);
  }
  cancelSelection();
  log(`fault test passed: ${FAULT} (${Date.now() - t0} ms)`);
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
