import test from 'node:test';
import assert from 'node:assert/strict';
import { processingFailureCode, failureMessage, safeFailureCode } from '../src/downloads/errors.ts';
import { resolveDownloadPlan } from '../src/downloads/plan.ts';
import type { DownloadSelection, ResourceFetch } from '../src/downloads/model.ts';
test('HTTP refusal survives the worker boundary without leaking a source URL',()=>{
 assert.equal(processingFailureCode(new Error('download-http:410')),'download-media-http-410');
 assert.match(failureMessage('download-media-http-410')!,/HTTP 410/);
 assert.equal(processingFailureCode(new Error('https://private.test/source?token=secret')),'download-processing-failed');
});

const url = 'https://example.test/media.m3u8?token=secret';
const selected: DownloadSelection = {
 tabId: 1, epoch: 1, mediaId: 'entry', instance: 1, pageUrl: 'https://example.test/',
 frameId: 0, documentId: 'doc', sourceUrl: url, videoUrl: url, filename: 'video.mp4', output: 'mp4',
};
const vod = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nfirst.ts\n#EXT-X-ENDLIST';
const cases: [string,ResourceFetch,string][] = [
 ['HTTP response', async () => new Response('private', {status:403}), 'download-playlist-http-403'],
 ['transport HTTP exception', async () => {throw Error('download-http:410');}, 'download-playlist-http-410'],
 ['expired document', async () => {throw Error('download-stale-document');}, 'download-stale-document'],
 ['timeout', async () => {throw new DOMException('timeout','TimeoutError');}, 'download-timeout'],
 ['underlying library failure', async () => {throw Error('Failed to fetch '+url);}, 'download-playlist-fetch-failed'],
 ['excessive body length', async () => new Response('x',{headers:{'Content-Length':'5000000'}}), 'download-playlist-limit'],
 ['invalid encoding', async () => new Response(Uint8Array.of(255)), 'download-playlist-body-invalid'],
 ['malformed playlist', async () => new Response('<html>'+url+'</html>'), 'download-hls-malformed'],
 ['protected playlist', async () => new Response(vod.replace('#EXTINF','#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF')), 'download-hls-protected'],
 ['incomplete playlist', async () => new Response(vod.replace('#EXT-X-ENDLIST','')), 'download-hls-incomplete'],
];
for (const [name, fetcher, expected] of cases) {
 test('playlist diagnosis survives host normalization for '+name, async () => {
  await assert.rejects(resolveDownloadPlan(selected, fetcher, new AbortController().signal), error => {
   assert.ok(error instanceof Error);
   assert.doesNotMatch(error.message, /secret|private|https:/);
   const code = processingFailureCode(error);
   assert.equal(code, expected);
   assert.equal(safeFailureCode(code), code);
   assert.ok(failureMessage(code));
   if(code.includes('-http-'))assert.match(failureMessage(code)!,new RegExp('HTTP '+code.slice(-3)));
   return true;
  });
 });
}

test('worker fallback codes survive normalization, arbitrary exception text never does',()=>{
 for(const code of ['download-direct-failed','download-direct-invalid','download-output-invalid','download-remux-failed','download-hls-unsupported']) {
  assert.equal(processingFailureCode(new Error(code)),code);
  assert.ok(failureMessage(code));
 }
 for(const value of ['download-http:401?secret', 'download-playlist-http-410-private', 'constructor', '__proto__', url]){
  assert.equal(safeFailureCode(value),undefined);
  assert.equal(failureMessage(value),undefined);
 }
});
