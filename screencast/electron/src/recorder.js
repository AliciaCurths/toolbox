// Hidden recorder: crops the screen to the selected box, adds the mic, writes MP4 chunks.
const bridge = window.api;
const FPS = 30;
const MIME_TYPES = [
  'video/mp4;codecs=avc1.640033,mp4a.40.2', // High profile
  'video/mp4;codecs=avc1.4d0033,mp4a.40.2', // Main profile
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2', // Baseline
  'video/mp4',
];

let screenStream = null;
let micStream = null;
let micNode = null;
let micWarned = false;
let audioCtx = null;
let audioDest = null;
let recorder = null;
let canvas = null;
let ctx = null;
let crop = null; // source rect in captured-frame pixels
let drawing = false;
let lastFrame = null;
let video = null; // fallback path
let chunkQueue = Promise.resolve();
let cmdQueue = Promise.resolve();
let testSignal = false; // self-test only: beeps instead of the mic
let testBeep = null;

function fail(err) {
  bridge.send('rec:error', String((err && err.message) || err));
}

// Run commands one at a time, in order.
function run(fn) {
  cmdQueue = cmdQueue.then(fn).catch(fail);
}

function even(n) {
  return Math.max(2, Math.floor(n / 2) * 2);
}

function setupCrop(frameW, frameH, cfg) {
  const { rel, displayBounds } = cfg;
  const sx = frameW / displayBounds.width;
  const sy = frameH / displayBounds.height;
  const x = Math.round(rel.x * sx);
  const y = Math.round(rel.y * sy);
  const w = even(Math.min(rel.width * sx, frameW - x));
  const h = even(Math.min(rel.height * sy, frameH - y));
  crop = { x, y, w, h };
  canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  ctx = canvas.getContext('2d', { alpha: false });
}

function draw(source) {
  ctx.drawImage(source, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
}

async function prepare() {
  const cfg = await bridge.invoke('rec:config');
  testSignal = !!cfg.testSignal;
  const sf = cfg.scaleFactor || 1;
  screenStream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      cursor: 'always',
      frameRate: { ideal: FPS, max: FPS },
      width: { ideal: Math.round(cfg.displayBounds.width * sf) },
      height: { ideal: Math.round(cfg.displayBounds.height * sf) },
    },
    audio: false,
  });
  const track = screenStream.getVideoTracks()[0];
  track.addEventListener('ended', () => bridge.send('rec:ended'));

  if (typeof MediaStreamTrackProcessor === 'function') {
    // Frame-driven path: draw each new screen frame as it arrives.
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    const first = await reader.read();
    if (first.done) throw new Error('Screen capture gave no frames.');
    setupCrop(first.value.displayWidth, first.value.displayHeight, cfg);
    lastFrame = first.value;
    (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (drawing) {
          draw(value);
          value.close();
        } else {
          if (lastFrame) lastFrame.close();
          lastFrame = value;
        }
      }
    })().catch(fail);
  } else {
    // Fallback: play into a <video> and copy frames on a timer.
    video = document.createElement('video');
    video.muted = true;
    video.srcObject = screenStream;
    await video.play();
    setupCrop(video.videoWidth, video.videoHeight, cfg);
    setInterval(() => { if (drawing) draw(video); }, 1000 / FPS);
  }

  audioCtx = new AudioContext({ sampleRate: 48000 });
  await audioCtx.resume();
  audioDest = audioCtx.createMediaStreamDestination();
  // Keep a silent input always connected. If the destination has no input while
  // paused, Chromium's MP4 writer gives all audio after resume the same timestamp.
  const silence = audioCtx.createConstantSource();
  silence.offset.value = 0;
  silence.connect(audioDest);
  silence.start();

  const mimeType = MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m));
  if (!mimeType) throw new Error('This system cannot record MP4.');
  const out = new MediaStream([
    ...canvas.captureStream(FPS).getVideoTracks(),
    ...audioDest.stream.getAudioTracks(),
  ]);
  // About 0.1 bits per pixel per frame, kept within sane limits.
  const bitrate = Math.min(20e6, Math.max(2e6, crop.w * crop.h * FPS * 0.1));
  recorder = new MediaRecorder(out, { mimeType, videoBitsPerSecond: bitrate, audioBitsPerSecond: 128000 });
  recorder.ondataavailable = (e) => {
    if (!e.data.size) return;
    chunkQueue = chunkQueue
      .then(() => e.data.arrayBuffer())
      .then((buf) => bridge.send('rec:chunk', new Uint8Array(buf)))
      .catch(fail);
  };
  recorder.onstop = () => {
    chunkQueue = chunkQueue.then(() => bridge.send('rec:stopped'));
  };
  bridge.send('rec:ready');
}

// Self-test only: 1 kHz beep for the first 100 ms of every wall-clock second.
function makeTestBeep() {
  const osc = audioCtx.createOscillator();
  osc.frequency.value = 1000;
  const gain = audioCtx.createGain();
  gain.gain.value = 0;
  osc.connect(gain);
  osc.start();
  setInterval(() => { gain.gain.value = Date.now() % 1000 < 100 ? 0.5 : 0; }, 2);
  return gain;
}

async function micOn() {
  if (testSignal) {
    testBeep = testBeep || makeTestBeep();
    micNode = testBeep;
    micNode.connect(audioDest);
    return;
  }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    micNode = audioCtx.createMediaStreamSource(micStream);
    micNode.connect(audioDest);
  } catch {
    if (!micWarned) {
      micWarned = true;
      bridge.send('rec:warn', 'The microphone is not available. Recording continues without audio.');
    }
  }
}

function micOff() {
  if (micNode) micNode.disconnect();
  micNode = null;
  if (testSignal) return;
  if (micStream) micStream.getTracks().forEach((t) => t.stop());
  micStream = null;
}

function releaseAll() {
  drawing = false;
  micOff();
  if (lastFrame) {
    lastFrame.close();
    lastFrame = null;
  }
  if (screenStream) screenStream.getTracks().forEach((t) => t.stop());
  screenStream = null;
}

const ready = prepare();
ready.catch(fail);

bridge.on('rec:begin', () => run(async () => {
  await ready;
  await micOn();
  drawing = true;
  // Draw the latest frame now, in case the screen is still and no new frame comes soon.
  if (lastFrame) {
    draw(lastFrame);
    lastFrame.close();
    lastFrame = null;
  } else if (video) {
    draw(video);
  }
  recorder.start(1000);
  bridge.send('rec:live');
}));

bridge.on('rec:pause', () => run(async () => {
  if (recorder && recorder.state === 'recording') recorder.pause();
  micOff();
}));

bridge.on('rec:resume', () => run(async () => {
  await micOn();
  if (recorder && recorder.state === 'paused') recorder.resume();
  bridge.send('rec:live');
}));

bridge.on('rec:stop', () => run(async () => {
  if (recorder && recorder.state !== 'inactive') {
    recorder.stop(); // onstop sends 'rec:stopped' after the last chunk
  } else {
    bridge.send('rec:stopped');
  }
  releaseAll();
}));
