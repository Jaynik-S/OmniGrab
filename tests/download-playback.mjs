// Play local MP4s in an isolated, muted Chromium instance. No network player.
import { chromium } from 'playwright-core';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const paths = process.argv.slice(2);
assert.ok(paths.length, 'Pass one or more saved MP4 paths');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath() });
try {
  for (const path of paths) {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path).href);
    const video = page.locator('video');
    await video.evaluate(v => { v.muted = true; v.pause(); });
    await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2);
    const duration = await video.evaluate(v => v.duration);
    const samples = [];
    for (const start of [0, duration / 2, Math.max(0, duration - 2)]) {
      const result = await video.evaluate(async (v, start) => {
        v.currentTime = start;
        if (v.seeking) await new Promise(resolve => v.addEventListener('seeked', resolve, {once:true}));
        const before = v.getVideoPlaybackQuality();
        const timestamps = [];
        const frame = (_, meta) => {
          timestamps.push(meta.mediaTime);
          callback = v.requestVideoFrameCallback(frame);
        };
        let callback = v.requestVideoFrameCallback(frame);
        await v.play();
        await new Promise(resolve => setTimeout(resolve, 1400));
        v.pause();
        v.cancelVideoFrameCallback(callback);
        const after = v.getVideoPlaybackQuality();
        return {start, time:v.currentTime, frames:after.totalVideoFrames-before.totalVideoFrames,
          dropped:after.droppedVideoFrames-before.droppedVideoFrames, error:v.error?.code,
          presented:timestamps.length, reversed:timestamps.filter((t,i)=>i && t<=timestamps[i-1]).length};
      }, start, {timeout:15000});
      samples.push(result);
      assert.ok(!result.error && result.time > start+0.7 && result.presented > 3 && !result.reversed, JSON.stringify(result));
    }
    console.log(JSON.stringify({duration,samples}));
    await page.close();
  }
} finally { await browser.close(); }
