import { createRequire } from 'node:module';
// Run from the repository root: node docs/coursework/report/figures/render.mjs docs/coursework/report/figures
const require = createRequire(
  new URL('../../../../apps/web/package.json', import.meta.url),
);
const { chromium } = require('@playwright/test');
const dir = process.argv[2];
const b = await chromium.launch();
const p = await b.newPage({
  deviceScaleFactor: 2,
  viewport: { width: 1140, height: 800 },
});
for (const n of ['arch', 'dfd', 'heat']) {
  await p.goto(`file://${dir}/${n}.html`);
  const el = await p.$('body > div');
  const box = await p.evaluate(() => {
    const r = document.body.getBoundingClientRect();
    return {
      w: Math.ceil(document.body.scrollWidth),
      h: Math.ceil(document.body.scrollHeight),
    };
  });
  await p.screenshot({
    path: `${dir}/${n}.png`,
    clip: { x: 0, y: 0, width: Math.min(box.w, 1140), height: box.h },
  });
}
await b.close();
