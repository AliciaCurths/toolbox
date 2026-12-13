// Pure helpers with no Electron calls, so they can be unit tested.

/** @typedef {{ x: number, y: number, width: number, height: number }} Rect */

const BUBBLE_W = 120;
const BUBBLE_H = 140;
const BUBBLE_PAD = 20;
const BORDER_GAP = 2; // space between box edge and border, so the border is never recorded
const BORDER_W = 2;

/**
 * Formats a date for file names, like "2026-12-12 09-05-03".
 * @param {Date} d
 * @returns {string}
 */
function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/**
 * Scales the selector's box to display pixels and clamps each edge to the display.
 * @param {Rect & { vw: number, vh: number }} r Box in selector-window pixels, plus the window size.
 * @param {{ width: number, height: number }} display Display size.
 * @returns {Rect | null} Box relative to the display, or null if less than 2 px is left.
 */
function clampSelection(r, display) {
  const sx = display.width / r.vw;
  const sy = display.height / r.vh;
  const clamp = (v, max) => Math.max(0, Math.min(max, Math.round(v)));
  const left = clamp(r.x * sx, display.width);
  const top = clamp(r.y * sy, display.height);
  const right = clamp((r.x + r.width) * sx, display.width);
  const bottom = clamp((r.y + r.height) * sy, display.height);
  if (right - left < 2 || bottom - top < 2) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Border window bounds: just outside the box, so the border is never recorded.
 * @param {Rect} r The recorded box.
 * @returns {Rect}
 */
function borderBounds(r) {
  const o = BORDER_GAP + BORDER_W;
  return { x: r.x - o, y: r.y - o, width: r.width + 2 * o, height: r.height + 2 * o };
}

/**
 * Webcam bubble bounds: bottom-right corner, inside the box.
 * @param {Rect} r The recorded box.
 * @returns {Rect}
 */
function bubbleBounds(r) {
  return {
    x: r.x + r.width - BUBBLE_PAD - BUBBLE_W,
    y: r.y + r.height - BUBBLE_PAD - BUBBLE_H,
    width: BUBBLE_W,
    height: BUBBLE_H,
  };
}

/**
 * Finds the capture source for the selected monitor. Returns null rather than guess,
 * so the wrong screen is never recorded.
 * @param {{ id: string, display_id: string }[]} sources From desktopCapturer.getSources().
 * @param {{ id: number }[]} displays From screen.getAllDisplays().
 * @param {string} displayId The selected display's id.
 * @returns {{ id: string, display_id: string } | null}
 */
function pickSource(sources, displays, displayId) {
  const match = sources.find((s) => s.display_id === displayId);
  if (match) return match;
  // No id match. Only safe if there is one monitor and it is the selected one.
  if (sources.length === 1 && displays.length === 1 && String(displays[0].id) === displayId) {
    return sources[0];
  }
  return null;
}

/**
 * Adds ".mp4" unless the path already ends with it (any case).
 * @param {string} filePath
 * @returns {{ path: string, added: boolean }} `added` is true if the name changed, so
 *   the save dialog never checked it for an existing file.
 */
function withMp4(filePath) {
  if (/\.mp4$/i.test(filePath)) return { path: filePath, added: false };
  return { path: `${filePath}.mp4`, added: true };
}

/**
 * The question to ask before closing, or null if it is safe to close.
 * @param {string} mode Current app mode.
 * @param {boolean} hasUnsaved Whether a recording is waiting to be saved.
 * @returns {string | null}
 */
function closeQuestion(mode, hasUnsaved) {
  if (['countdown', 'recording', 'paused', 'finishing'].includes(mode)) {
    return 'A recording is in progress. Close and discard it?';
  }
  if (hasUnsaved) return 'You have an unsaved recording. Close anyway?';
  return null;
}

module.exports = {
  BORDER_W, stamp, clampSelection, borderBounds, bubbleBounds, pickSource, withMp4, closeQuestion,
};
