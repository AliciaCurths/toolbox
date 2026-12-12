const MIN = Number(new URLSearchParams(location.search).get('min')) || 200;
const box = document.getElementById('box');
const size = document.getElementById('size');
const hint = document.getElementById('hint');
let start = null;
let rect = null;

function update(e) {
  const x = Math.min(start.x, e.clientX);
  const y = Math.min(start.y, e.clientY);
  const width = Math.abs(e.clientX - start.x);
  const height = Math.abs(e.clientY - start.y);
  rect = { x, y, width, height };
  Object.assign(box.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, display: 'block' });
  size.textContent = `${width} × ${height}`;
  size.style.top = y < 30 ? '4px' : '-26px';
}

window.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  start = { x: e.clientX, y: e.clientY };
  document.body.classList.add('dragging');
  update(e);
});

window.addEventListener('mousemove', (e) => {
  if (start) update(e);
});

window.addEventListener('mouseup', (e) => {
  if (!start || e.button !== 0) return;
  update(e);
  start = null;
  document.body.classList.remove('dragging');
  if (rect.width < MIN || rect.height < MIN) {
    box.style.display = 'none';
    hint.textContent = `Too small. Drag a box at least ${MIN} × ${MIN}. Press Esc to cancel.`;
    hint.classList.add('warn');
    return;
  }
  window.api.send('select:done', { ...rect, vw: window.innerWidth, vh: window.innerHeight });
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.api.send('select:cancel');
});
