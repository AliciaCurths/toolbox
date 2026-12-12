const b = document.getElementById('b');
const w = Number(new URLSearchParams(location.search).get('w')) || 2;
b.style.borderWidth = `${w}px`;
window.api.on('recording', (on) => b.classList.toggle('rec', on));
