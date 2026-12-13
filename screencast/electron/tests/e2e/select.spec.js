// The box must stay on the monitor where the drag started.
const { test, expect } = require('./fixtures');
const { borderBounds } = require('../../src/logic');

for (const { name, from, to, box } of [
  {
    name: 'down-right',
    from: [200, 200],
    to: (W, H) => [W + 400, H + 300],
    box: (W, H) => ({ x: 200, y: 200, width: W - 200, height: H - 200 }),
  },
  {
    name: 'up-left',
    from: [600, 500],
    to: () => [-300, -200],
    box: () => ({ x: 0, y: 0, width: 600, height: 500 }),
  },
]) {
  test(`a drag past the screen edge stops at the edge (${name})`, async ({ sc }) => {
    const d = await sc.primaryBounds();
    await sc.select(from, to(d.width, d.height));
    await sc.waitMode('selected');
    const rel = box(d.width, d.height);
    const rect = { ...rel, x: d.x + rel.x, y: d.y + rel.y };
    await expect.poll(() => sc.windowBounds('border.html')).toEqual(borderBounds(rect));
  });
}
