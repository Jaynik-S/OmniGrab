// Exercise actual page canvas restrictions and the packaged action popup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { connectTarget, targets, until } from './browser/popup-cdp.mjs';

const profile = await mkdtemp(path.join(tmpdir(), 'omnigrab-preview-'));
const video = execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=c=blue:size=320x240:duration=2',
  '-c:v','libx264','-f','mp4','-movflags','frag_keyframe+empty_moov','pipe:1']);
const poster = execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=c=red:size=320x240',
  '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']);
const media = (_, res) => res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length }).end(video);
const other = createServer(media);
const server = createServer((req, res) => {
  if (req.url === '/cover.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(poster);
  if (req.url.endsWith('.mp4')) return media(req, res);
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>Morning in the Cascades</title>
    <video preload="auto" src="/poster.mp4" poster="/cover.png"></video>
    <video preload="auto" src="/frame.mp4"></video>
    <video preload="auto" src="http://127.0.0.1:${other.address().port}/blocked.mp4"></video>`);
});
let context;
try {
  for (const s of [other, server]) await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
  const extension = path.resolve('dist');
  context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROMIUM_PATH ?? chromium.executablePath(), headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--remote-debugging-port=0'],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
  const page = context.pages()[0];
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => [...document.querySelectorAll('video')].every(v => v.readyState >= 2), null, {timeout:5000});
  const playerState = () => page.evaluate(() => [...document.querySelectorAll('video')].map(v => [v.paused, v.currentTime]));
  const before = await playerState();
  const boot = await connectTarget(port, worker.url());
  await boot.evaluate(() => chrome.action.openPopup());
  const popup = await connectTarget(port, new URL('/popup/index.html', worker.url()).href);
  const rows = await until(() => popup.evaluate(async () => {
    const results = {};
    for (const tile of document.querySelectorAll('.preview')) {
      const name = new URL(tile.closest('.media').dataset.sourceKey).pathname;
      tile.scrollIntoView({block:'nearest'});
      const url = tile.style.backgroundImage;
      if (!url) { results[name] = 'mascot'; continue; }
      const img = new Image();
      img.src = url.slice(5,-2);
      await img.decode();
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(img, 0, 0);
      results[name] = Array.from(ctx.getImageData(50, 50, 1, 1).data);
    }
    return results;
  }), state => state['/blocked.mp4'] && Array.isArray(state['/poster.mp4']) && Array.isArray(state['/frame.mp4']), 'poster and frame', 8000);
  const [r,g,b] = rows['/poster.mp4'];
  assert.ok(r > g && r > b && g > 15, 'poster wins over blue video, with lifted shadows');
  assert.ok(rows['/frame.mp4'][2] > rows['/frame.mp4'][0], 'decoded blue frame');
  assert.equal(rows['/blocked.mp4'], 'mascot');
  assert.deepEqual(await playerState(), before);
  await popup.evaluate(() => window.scrollTo(0,0));
  const shot = await popup.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(profile, 'preview.png'), Buffer.from(shot.data, 'base64'));
  console.log({ rows, profile });
} finally {
  for (const target of targets) target.close();
  await context?.close();
  for (const s of [server, other]) { s.closeAllConnections(); s.close(); }
}
