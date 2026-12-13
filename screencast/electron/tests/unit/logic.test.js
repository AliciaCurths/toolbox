const test = require('node:test');
const assert = require('node:assert/strict');
const {
  stamp, clampSelection, borderBounds, bubbleBounds, pickSource, withExt, convertArgs, closeQuestion,
} = require('../../src/logic');

const display = { width: 1920, height: 1080 };

test('stamp pads every part to two digits', () => {
  assert.equal(stamp(new Date(2026, 0, 5, 9, 4, 3)), '2026-01-05 09-04-03');
});

test.describe('clampSelection', () => {
  test('keeps a box that is inside the display', () => {
    const r = { x: 100, y: 50, width: 400, height: 300, vw: 1920, vh: 1080 };
    assert.deepEqual(clampSelection(r, display), { x: 100, y: 50, width: 400, height: 300 });
  });

  test('scales from window pixels to display pixels', () => {
    const r = { x: 100, y: 50, width: 400, height: 300, vw: 960, vh: 540 };
    assert.deepEqual(clampSelection(r, display), { x: 200, y: 100, width: 800, height: 600 });
  });

  test('clamps a box past the bottom-right edge', () => {
    const r = { x: 1800, y: 1000, width: 500, height: 500, vw: 1920, vh: 1080 };
    assert.deepEqual(clampSelection(r, display), { x: 1800, y: 1000, width: 120, height: 80 });
  });

  test('clamps a box past the top-left edge', () => {
    const r = { x: -300, y: -200, width: 900, height: 700, vw: 1920, vh: 1080 };
    assert.deepEqual(clampSelection(r, display), { x: 0, y: 0, width: 600, height: 500 });
  });

  test('returns null when the box is fully off the display', () => {
    const r = { x: 2000, y: 100, width: 300, height: 300, vw: 1920, vh: 1080 };
    assert.equal(clampSelection(r, display), null);
  });

  test('rounds to whole pixels', () => {
    const r = { x: 10.4, y: 10.6, width: 100, height: 100, vw: 1920, vh: 1080 };
    assert.deepEqual(clampSelection(r, display), { x: 10, y: 11, width: 100, height: 100 });
  });
});

test.describe('borderBounds and bubbleBounds', () => {
  const box = { x: 100, y: 100, width: 640, height: 400 };
  const inside = (a, b) => a.x >= b.x && a.y >= b.y
    && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

  test('border sits fully outside the box, so it is never recorded', () => {
    const b = borderBounds(box);
    assert.ok(b.x < box.x && b.y < box.y);
    assert.ok(b.x + b.width > box.x + box.width && b.y + b.height > box.y + box.height);
  });

  test('bubble sits fully inside the box, in the bottom-right corner', () => {
    const b = bubbleBounds(box);
    assert.ok(inside(b, box));
    assert.ok(b.x > box.x + box.width / 2 && b.y > box.y + box.height / 2);
  });
});

test.describe('pickSource', () => {
  const a = { id: 'screen:0', display_id: '111' };
  const b = { id: 'screen:1', display_id: '222' };

  test('matches by display id', () => {
    assert.equal(pickSource([a, b], [{ id: 111 }, { id: 222 }], '222'), b);
  });

  test('uses the only screen when its id is blank', () => {
    const blank = { ...a, display_id: '' };
    assert.equal(pickSource([blank], [{ id: 111 }], '111'), blank);
  });

  test('does not guess when several screens have blank ids', () => {
    const blanks = [{ ...a, display_id: '' }, { ...b, display_id: '' }];
    assert.equal(pickSource(blanks, [{ id: 111 }, { id: 222 }], '222'), null);
  });

  test('returns null when the selected monitor is gone', () => {
    assert.equal(pickSource([a], [{ id: 111 }], '999'), null);
  });
});

test.describe('withExt', () => {
  test('keeps a name that already ends in the extension, in any case', () => {
    assert.deepEqual(withExt('C:\\v\\clip.mp4', 'mp4'), { path: 'C:\\v\\clip.mp4', added: false });
    assert.deepEqual(withExt('C:\\v\\clip.MP4', 'mp4'), { path: 'C:\\v\\clip.MP4', added: false });
    assert.deepEqual(withExt('C:\\v\\clip.WebM', 'webm'), { path: 'C:\\v\\clip.WebM', added: false });
  });

  test('adds the extension to other names', () => {
    assert.deepEqual(withExt('C:\\v\\clip', 'mp4'), { path: 'C:\\v\\clip.mp4', added: true });
    assert.deepEqual(withExt('C:\\v\\clip.mov', 'mp4'), { path: 'C:\\v\\clip.mov.mp4', added: true });
    assert.deepEqual(withExt('C:\\v\\clip.mp4', 'webm'), { path: 'C:\\v\\clip.mp4.webm', added: true });
  });

  test('does not treat a name ending in the letters as the extension', () => {
    assert.deepEqual(withExt('C:\\v\\clipmp4', 'mp4'), { path: 'C:\\v\\clipmp4.mp4', added: true });
  });
});

test.describe('convertArgs', () => {
  const args = convertArgs('raw.webm', 'out.mp4');

  test('reads the raw file and writes the MP4 last', () => {
    assert.equal(args[args.indexOf('-i') + 1], 'raw.webm');
    assert.equal(args.at(-1), 'out.mp4');
  });

  test('copies the video and converts the audio to mono AAC', () => {
    assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
    assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
    assert.equal(args[args.indexOf('-ac') + 1], '1');
  });

  test('puts the index at the front for fast seeking', () => {
    assert.equal(args[args.indexOf('-movflags') + 1], '+faststart');
  });
});

test.describe('closeQuestion', () => {
  test('asks while a recording is in progress', () => {
    for (const mode of ['countdown', 'recording', 'paused', 'finishing']) {
      assert.match(closeQuestion(mode, false), /in progress/);
    }
  });

  test('asks when a recording is unsaved', () => {
    assert.match(closeQuestion('selected', true), /unsaved/);
  });

  test('does not ask when there is nothing to lose', () => {
    assert.equal(closeQuestion('idle', false), null);
    assert.equal(closeQuestion('selected', false), null);
  });
});
