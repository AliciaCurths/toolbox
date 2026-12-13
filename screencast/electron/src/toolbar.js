const $ = (id) => document.getElementById(id);
let state = { mode: 'idle', hasUnsaved: false, elapsedMs: 0, runningSince: null };
let ticker = null;

for (const id of ['select', 'cancel', 'start', 'pause', 'stop', 'save', 'close']) {
  $(id).addEventListener('click', () => window.api.send(`tb:${id}`));
}

window.api.on('state', (s) => {
  state = s;
  render();
});

function fmt(ms) {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function elapsed() {
  return state.elapsedMs + (state.runningSince ? Date.now() - state.runningSince : 0);
}

function renderStatus() {
  const el = $('status');
  const m = state.mode;
  el.classList.toggle('live', m === 'recording');
  const text = {
    idle: state.hasUnsaved ? 'Recording ready to save' : 'Ready',
    selecting: 'Drag a box · Esc to cancel',
    selected: state.hasUnsaved ? 'Recording ready to save' : 'Ready to record',
    countdown: 'Starting…',
    recording: `● ${fmt(elapsed())}`,
    paused: `❚❚ ${fmt(elapsed())}`,
    finishing: 'Finishing…',
    saving: 'Saving…',
  }[m];
  el.textContent = text || '';
}

function render() {
  const m = state.mode;
  document.body.dataset.mode = m; // lets tests wait for a mode
  $('select').disabled = !(m === 'idle' || m === 'selected');
  $('cancel').disabled = m !== 'selected';
  $('start').disabled = m !== 'selected';
  $('pause').disabled = !(m === 'recording' || m === 'paused');
  $('pause').textContent = m === 'paused' ? 'Resume' : 'Pause';
  $('stop').disabled = !(m === 'countdown' || m === 'recording' || m === 'paused');
  $('save').disabled = !(state.hasUnsaved && (m === 'idle' || m === 'selected'));
  renderStatus();
  if (m === 'recording' && !ticker) ticker = setInterval(renderStatus, 250);
  if (m !== 'recording' && ticker) {
    clearInterval(ticker);
    ticker = null;
  }
}

render();
