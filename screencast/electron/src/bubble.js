(async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    document.getElementById('cam').srcObject = stream;
  } catch (err) {
    const text = err && err.name === 'NotFoundError'
      ? 'No camera found.'
      : 'The camera is not available. It may be in use by another app, or blocked in Windows Settings > Privacy & security > Camera.';
    window.api.send('camera:error', text);
  }
})();
