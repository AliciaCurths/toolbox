const n = document.getElementById('n');
n.textContent = new URLSearchParams(location.search).get('n') || '3';
window.api.on('count', (value) => { n.textContent = value; });
