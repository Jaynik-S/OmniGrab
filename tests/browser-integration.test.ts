import assert from 'node:assert/strict';
import test from 'node:test';
import type { Snapshot, TabState } from '../src/core/model.ts';
import type { DownloadState } from '../src/downloads/model.ts';

type Listener = (...args: any[]) => unknown;
function event() {
  const listeners: Listener[] = [];
  return { addListener: (listener: Listener) => { listeners.push(listener); }, fire: (...args: any[]) => listeners.map(listener => listener(...args)) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
let instance = 0;

async function background(downloadState?: DownloadState) {
  let saved: Snapshot | undefined;
  const frames = new Map<string, { documentId: string }>();
  let getFrame = async ({ tabId, frameId }: { tabId: number; frameId: number }) => frames.get(`${tabId}:${frameId}`);
  let save = async (snapshot: Snapshot) => { saved = structuredClone(snapshot); };
  const navigation = {
    onBeforeNavigate: event(), onCommitted: event(), onHistoryStateUpdated: event(), onErrorOccurred: event(),
    getFrame: (details: { tabId: number; frameId: number }) => getFrame(details),
  };
  const network = { onBeforeRequest: event(), onBeforeRedirect: event(), onResponseStarted: event(), onErrorOccurred: event(), onCompleted: event() };
  const onMessage = event();
  const onActivated = event();
  const onRemoved = event();
  const action = {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
  };
  const chromeMock = {
    action,
    storage: { session: { get: async () => ({ detectionState: saved }), set: async (value: { detectionState: Snapshot }) => save(value.detectionState) },
      local: { get: async () => ({downloadState}), set: async (value: {downloadState: DownloadState}) => {downloadState=structuredClone(value.downloadState);} } },
    downloads: { onChanged: event() },
    offscreen: { Reason: { WORKERS: 'WORKERS', BLOBS: 'BLOBS' }, createDocument: async () => {} },
    webNavigation: navigation,
    webRequest: network,
    tabs: { onActivated, onRemoved, query: async () => [{ id: 1 }], sendMessage: async () => undefined },
    runtime: { id: 'fixture', onMessage, getURL: (path: string) => `chrome-extension://fixture/${path}`,
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' }, getContexts: async () => [], sendMessage: async () => ({ ok: true }) },
  };
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: chromeMock });
  await import(`../src/background/index.ts?integration=${instance++}`);
  await settle();
  function message(raw: unknown, sender: object) {
    return new Promise<any>(resolve => { onMessage.fire(raw, sender, resolve); });
  }
  async function snapshot(tabId = 1): Promise<TabState | undefined> {
    await settle();
    return (await message({ type: 'snapshot', tabId }, { url: 'chrome-extension://fixture/popup.html' })).tab;
  }
  function commit(documentId = 'top-old', frameId = 0, tabId = 1) {
    frames.set(`${tabId}:${frameId}`, { documentId });
    navigation.onCommitted.fire({ tabId, frameId, documentId, url: 'https://page.test/old/', timeStamp: 1 });
  }
  function observe(url: string, documentId = 'top-old', frameId = 0, tabId = 1) {
    return message({ type: 'observe', observations: [{ url, method: 'dom', title: 'Player title' }] },
      { tab: { id: tabId, url: 'https://page.test/old/' }, frameId, documentId, documentLifecycle: 'active', url: 'https://page.test/old/' });
  }
  function request(requestId: string, documentId = 'top-old', frameId = 0, tabId = 1) {
    network.onBeforeRequest.fire({ requestId, tabId, frameId, documentId, url: 'https://cdn.test/movie.mp4' });
  }
  function respond(requestId: string, documentId = 'top-old', frameId = 0, tabId = 1) {
    network.onResponseStarted.fire({ requestId, tabId, frameId, documentId, url: 'https://cdn.test/movie.mp4', statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] });
  }
  return { navigation, network, frames, onRemoved, commit, observe, request, respond, snapshot, message,
    downloads: () => structuredClone(downloadState),
    setGetFrame: (next: typeof getFrame) => { getFrame = next; },
    setSave: (next: typeof save) => { save = next; } };
}

test('an explicit popup rescan retries failed manifest work instead of repeating only DOM inventory', async t => {
  let available = false;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return available ? new Response('#EXTM3U\n#EXTINF:3189.56,\nvideo.jpg\n#EXT-X-ENDLIST\n') : new Response('', { status: 404 });
  });
  const bg = await background(); bg.commit();
  const url = 'https://cdn.test/retry.m3u8';
  await bg.observe(url);
  for (let i = 0; i < 20 && (await bg.snapshot())?.media[url]?.status !== 'unresolved'; i++) await settle();
  assert.equal((await bg.snapshot())?.media[url]?.status, 'unresolved');
  available = true;
  await bg.message({ type: 'rescan', tabId: 1 }, { url: 'chrome-extension://fixture/popup.html' });
  for (let i = 0; i < 20 && (await bg.snapshot())?.media[url]?.status !== 'confirmed'; i++) await settle();
  assert.equal((await bg.snapshot())?.media[url]?.status, 'confirmed');
  assert.equal((await bg.snapshot())?.media[url]?.duration, 3189.56);
  assert.equal(calls, 2);
});

test('top navigation rejects old descendant requests started before its commit', async () => {
  const bg = await background();
  bg.commit(); bg.commit('child-old', 7);
  await bg.snapshot();
  bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 0, url: 'https://page.test/new/', timeStamp: 2 });
  bg.request('old-child', 'child-old', 7);
  await bg.snapshot();
  bg.commit('top-new');
  bg.respond('old-child', 'child-old', 7);
  const tab = await bg.snapshot();
  assert.deepEqual(Object.keys(tab!.media), []);
  assert.equal(tab!.documents[7], undefined);
});

test('top navigation rejects old descendant content while commit is pending', async () => {
  const bg = await background();
  bg.commit(); bg.commit('child-old', 7);
  await bg.snapshot();
  bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 0, url: 'https://page.test/new/', timeStamp: 2 });
  await bg.observe('https://cdn.test/stale.mp4', 'child-old', 7);
  assert.deepEqual(Object.keys((await bg.snapshot())!.media), []);
});

test('same-document history changes preserve network evidence and generation', async () => {
  const bg = await background();
  bg.commit();
  await bg.observe('https://cdn.test/movie.mp4');
  bg.request('movie'); bg.respond('movie');
  const before = (await bg.snapshot())!;
  assert.equal(before.media['https://cdn.test/movie.mp4'].status, 'confirmed');
  bg.navigation.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, documentId: 'top-old', url: 'https://page.test/next/', timeStamp: 3 });
  const after = (await bg.snapshot())!;
  assert.equal(after.epoch, before.epoch);
  assert.deepEqual(after.media, before.media);
  assert.equal(after.url, 'https://page.test/next/');
  assert.equal(after.title, 'Player title');
});

test('same-document history changes preserve confirmed manifest variants', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\n720.m3u8\n'));
  const bg = await background();
  bg.commit();
  await bg.observe('https://cdn.test/master.m3u8');
  const before = (await bg.snapshot())!;
  assert.equal(before.media['https://cdn.test/master.m3u8'].status, 'confirmed');
  assert.equal(before.media['https://cdn.test/master.m3u8'].variants[0].height, 720);
  bg.navigation.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, documentId: 'top-old', url: 'https://page.test/next/', timeStamp: 3 });
  const after = (await bg.snapshot())!;
  assert.equal(after.epoch, before.epoch);
  assert.deepEqual(after.media, before.media);
});

test('content validation completing after tab removal cannot recreate the closed tab', async () => {
  const bg = await background();
  bg.commit(); await bg.snapshot();
  const frame = deferred<{ documentId: string }>();
  bg.setGetFrame(() => frame.promise);
  const observing = bg.observe('https://cdn.test/stale.mp4');
  bg.onRemoved.fire(1);
  frame.resolve({ documentId: 'top-old' });
  await observing;
  assert.equal(await bg.snapshot(), undefined);
});

for (const frameId of [0, 7]) {
  test(`content awaiting frame validation is rejected when frame ${frameId} starts navigating`, async () => {
    const bg = await background();
    bg.commit();
    if (frameId) bg.commit('child-old', frameId);
    await bg.snapshot();
    const documentId = frameId ? 'child-old' : 'top-old';
    const frame = deferred<{ documentId: string }>();
    bg.setGetFrame(() => frame.promise);
    const observing = bg.observe('https://cdn.test/stale.mp4', documentId, frameId);
    bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId, url: 'https://page.test/new/', timeStamp: 2 });
    frame.resolve({ documentId });
    await observing;
    assert.deepEqual(Object.keys((await bg.snapshot())!.media), []);
  });
}

test('unrelated frame navigation leaves the active top document usable', async () => {
  const bg = await background();
  bg.commit(); bg.commit('child-old', 7);
  await bg.snapshot();
  bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/new/', timeStamp: 2 });
  await bg.observe('https://cdn.test/current.mp4');
  assert.ok((await bg.snapshot())!.media['https://cdn.test/current.mp4']);
});

test('stale history notifications cannot clear a newer committed document', async () => {
  const bg = await background();
  bg.commit('top-new');
  await bg.observe('https://cdn.test/current.mp4', 'top-new');
  const before = await bg.snapshot();
  bg.navigation.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, documentId: 'top-old', url: 'https://page.test/stale/', timeStamp: 2 });
  assert.deepEqual(await bg.snapshot(), before);
});

test('existing tabs without prior navigation events can report validated content', async () => {
  const bg = await background();
  bg.frames.set('1:0', { documentId: 'existing' });
  await bg.observe('https://cdn.test/current.mp4', 'existing');
  assert.ok((await bg.snapshot())!.media['https://cdn.test/current.mp4']);
});

test('a reused tab ID cannot revive old content validation after lifecycle eviction', async () => {
  const bg = await background();
  bg.commit(); await bg.snapshot();
  const frame = deferred<{ documentId: string }>();
  bg.setGetFrame(() => frame.promise);
  const observing = bg.observe('https://cdn.test/stale.mp4');
  bg.onRemoved.fire(1);
  for (let tabId = 2; tabId < 1100; tabId++) bg.onRemoved.fire(tabId);
  bg.commit('top-old');
  frame.resolve({ documentId: 'top-old' });
  await observing;
  assert.deepEqual(Object.keys((await bg.snapshot())!.media), []);
});

test('a late network response cannot acquire a reused tab ID and generation', async () => {
  const bg = await background();
  bg.commit(); await bg.snapshot();
  bg.request('old-response');
  await bg.snapshot();
  bg.onRemoved.fire(1);
  bg.commit('top-old');
  await bg.snapshot();
  bg.respond('old-response');
  assert.deepEqual(Object.keys((await bg.snapshot())!.media), []);
});

test('content validated before navigation cannot write stale evidence from the store queue', async () => {
  const bg = await background();
  bg.commit(); await bg.snapshot();
  const saving = deferred<void>();
  const written: Snapshot[] = [];
  bg.setSave(async snapshot => { written.push(structuredClone(snapshot)); await saving.promise; });
  bg.commit('child-old', 7);
  await settle();
  const observing = bg.observe('https://cdn.test/stale.mp4');
  await settle(); // getFrame completed; the observation is waiting behind the blocked save.
  bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 0, url: 'https://page.test/new/', timeStamp: 2 });
  saving.resolve();
  await observing; await bg.snapshot();
  assert.equal(written.some(snapshot => !!snapshot.tabs[1]?.media['https://cdn.test/stale.mp4']), false);
});

for (const frameId of [0, 7]) {
  test(`an aborted navigation in frame ${frameId} preserves all committed media and rejects in-flight observations`, async () => {
    const bg = await background();
    bg.commit(); bg.commit('child-old', 7);
    await bg.observe('https://cdn.test/top.mp4');
    await bg.observe('https://cdn.test/child.mp4', 'child-old', 7);
    const before = await bg.snapshot();
    const documentId = frameId === 0 ? 'top-old' : 'child-old';
    bg.request('late', documentId, frameId);
    const nav = { tabId: 1, frameId, url: 'https://page.test/go', timeStamp: 2 };
    bg.navigation.onBeforeNavigate.fire(nav);
    bg.network.onBeforeRedirect.fire({ ...nav, redirectUrl: 'https://page.test/redirected' });
    assert.equal((await bg.observe('https://cdn.test/pending.mp4', documentId, frameId)).ignored, 'navigation-pending');
    bg.navigation.onErrorOccurred.fire({ ...nav, url: 'https://page.test/redirected', error: 'net::ERR_ABORTED', timeStamp: 3 });
    bg.respond('late', documentId, frameId);
    assert.deepEqual(await bg.snapshot(), before);
    assert.equal((await bg.observe('https://cdn.test/current.mp4', documentId, frameId)).ok, true);
    assert.ok((await bg.snapshot())!.media['https://cdn.test/current.mp4']);
  });
}

test('a redirected commit replaces the previous document exactly once and fences stale manifest completions', async t => {
  const bg = await background();
  const body = deferred<Response>();
  let started = false;
  t.mock.method(globalThis, 'fetch', async () => { started = true; return body.promise; });
  bg.commit();
  await bg.observe('https://cdn.test/late.m3u8');
  const before = (await bg.snapshot())!;
  assert.equal(started, true);
  const nav = { tabId: 1, frameId: 0, url: 'https://page.test/go', timeStamp: 2 };
  bg.navigation.onBeforeNavigate.fire(nav);
  const url = 'https://page.test/redirected';
  bg.network.onBeforeRedirect.fire({ ...nav, redirectUrl: url });
  bg.navigation.onCommitted.fire({ ...nav, url, documentId: 'top-new', timeStamp: 3 });
  body.resolve(new Response('#EXTM3U\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST\n'));
  const tab = (await bg.snapshot())!;
  assert.equal(tab.epoch, before.epoch + 1);
  assert.equal(tab.documentId, 'top-new');
  assert.equal(tab.url, url);
  assert.deepEqual(tab.media, {});
});

test('aborted iframe navigation restores the surviving document binding', async () => {
  const bg = await background();
  bg.commit(); bg.commit('child-old', 7); await bg.snapshot();
  bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/new/', timeStamp: 2 });
  bg.navigation.onErrorOccurred.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/new/', error: 'net::ERR_ABORTED', timeStamp: 3 });
  await bg.snapshot();
  await bg.observe('https://cdn.test/surviving.mp4', 'child-old', 7);
  assert.equal((await bg.snapshot())!.documents[7], 'child-old');
  assert.ok((await bg.snapshot())!.media['https://cdn.test/surviving.mp4']);
});

test('aborted iframe lookup cannot overwrite newer navigation or reopen a closed tab', async () => {
  for (const close of [false, true]) {
    const bg = await background();
    bg.commit(); bg.commit('child-old', 7); await bg.snapshot();
    const frame = deferred<{ documentId: string }>();
    bg.setGetFrame(() => frame.promise);
    bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/a/', timeStamp: 2 });
    bg.navigation.onErrorOccurred.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/a/', error: 'net::ERR_ABORTED', timeStamp: 3 });
    if (close) bg.onRemoved.fire(1);
    else { bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/b/', timeStamp: 4 }); bg.commit('child-new', 7); }
    frame.resolve({ documentId: 'child-old' });
    const tab = await bg.snapshot();
    if (close) assert.equal(tab, undefined);
    else assert.equal(tab!.documents[7], 'child-new');
  }
});

test('a late error for an older target cannot release a newer iframe navigation fence', async () => {
  const bg = await background();
  bg.commit(); bg.commit('child-old', 7); await bg.snapshot();
  bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/a/', timeStamp: 2 });
  bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/b/', timeStamp: 3 });
  bg.navigation.onErrorOccurred.fire({ tabId: 1, frameId: 7, url: 'https://frame.test/a/', error: 'net::ERR_ABORTED', timeStamp: 4 });
  await bg.snapshot();
  const result = await bg.observe('https://cdn.test/stale.mp4', 'child-old', 7);
  assert.equal(result.ignored, 'navigation-pending');
  assert.deepEqual(Object.keys((await bg.snapshot())!.media), []);
});
test('download validator fences a navigation beginning while the exact frame lookup is pending', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('#EXTM3U\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST\n'));
  const bg = await background(); bg.commit(); const url = 'https://cdn.test/download.m3u8'; await bg.observe(url);
  const tab = (await bg.snapshot())!, item = tab.media[url]; assert.equal(item.status, 'confirmed');
  const pending = deferred<{ documentId: string; documentLifecycle: string }>(); let checking = false;
  bg.setGetFrame(async () => { checking = true; return pending.promise; });
  const result = bg.message({ target: 'download-coordinator', action: 'validate', selection: {
    tabId: 1, epoch: tab.epoch, mediaId: item.id, instance: item.instance ?? 0, pageUrl: tab.url,
    frameId: 0, documentId: 'top-old', sourceUrl: url, videoUrl: url, filename: 'video.mp4', output: 'mp4',
  } }, { id: 'fixture', url: 'chrome-extension://fixture/offscreen.html' });
  await settle(); assert.equal(checking, true);
  bg.navigation.onBeforeNavigate.fire({ tabId: 1, frameId: 0, url: 'https://page.test/new/', timeStamp: 2 });
  pending.resolve({ documentId: 'top-old', documentLifecycle: 'active' });
  assert.deepEqual(await result, { ok: true, valid: false });
});

test('a committed top-level refresh clears persisted old failures without clearing other tabs or same-document history',async()=>{
 const failed={version:1 as const,id:'old-failure',requestId:'old-request',phase:'failed' as const,createdAt:1,updatedAt:1,
  selection:{tabId:1,epoch:1,mediaId:'source',instance:0,pageUrl:'https://page.test/old/',frameId:0,documentId:'top-old',
   sourceUrl:'https://cdn.test/master.m3u8',videoUrl:'https://cdn.test/video.m3u8',filename:'video.mp4',output:'mp4' as const},
  progress:{phase:'processing' as const,inputBytes:0,outputBytes:0}};
 const other={...structuredClone(failed),id:'other-failure',requestId:'other-request',selection:{...failed.selection,tabId:2}};
 const bg=await background({version:1,jobs:[failed,other]});bg.commit();await bg.snapshot();
 bg.commit('child-new',2);await bg.snapshot();
 assert.deepEqual(bg.downloads()!.jobs.map(j=>j.id),['old-failure','other-failure']);
 bg.navigation.onHistoryStateUpdated.fire({tabId:1,frameId:0,documentId:'top-old',url:'https://page.test/old/?part=2'});
 await bg.snapshot();assert.equal(bg.downloads()!.jobs.length,2);
 bg.navigation.onBeforeNavigate.fire({tabId:1,frameId:0,url:'https://page.test/old/?part=2',timeStamp:2});
 await bg.snapshot();assert.equal(bg.downloads()!.jobs.length,2,'an uncommitted navigation alone does not discard failures');
 bg.commit('top-new');
 for(let i=0;i<20&&bg.downloads()!.jobs.length===2;i++)await settle();
 assert.deepEqual(bg.downloads()!.jobs.map(j=>j.id),['other-failure']);
});

test('a network-only player in an existing tab requires verified frame identity', async () => {
  const bg = await background();
  bg.setGetFrame(async () => ({ documentId: 'live', url: 'https://page.test/preexisting' }));
  bg.request('stale', 'gone'); bg.respond('stale', 'gone');
  assert.equal(await bg.snapshot(), undefined);
  bg.request('fresh', 'live'); bg.respond('fresh', 'live');
  const tab = (await bg.snapshot())!;
  assert.equal(tab.documentId, 'live');
  assert.equal(tab.url, 'https://page.test/preexisting');
  assert.equal(tab.media['https://cdn.test/movie.mp4'].status, 'confirmed');
});

test('background handles a large playlist without copying session state per request or saving every part', async t => {
  const bg = await background();
  bg.commit();
  const urls = Array.from({ length: 6000 }, (_, i) => 'https://cdn.test/' + 's'.repeat(120) + i + '.ts');
  t.mock.method(globalThis, 'fetch', async () => new Response('#EXTM3U\n' + urls.map(url => '#EXTINF:4,\n' + url).join('\n') + '\n#EXT-X-ENDLIST'));
  const master = 'https://cdn.test/master.m3u8';
  await bg.observe(master);
  for (let i = 0; i < 20 && (await bg.snapshot())?.media[master]?.status !== 'confirmed'; i++) await settle();
  assert.equal((await bg.snapshot())!.media[master].segmentUrls.length, urls.length);
  let writes = 0, copies = 0;
  bg.setSave(async () => { writes++; });
  const clone = globalThis.structuredClone;
  t.mock.method(globalThis, 'structuredClone', (value: unknown) => { copies++; return clone(value); });
  function request(url: string, mime: string) {
    const details = { url, requestId: url, tabId: 1, frameId: 0, documentId: 'top-old', type: 'xmlhttprequest' };
    bg.network.onBeforeRequest.fire(details);
    bg.network.onResponseStarted.fire({ ...details, statusCode: 200, responseHeaders: [{ name: 'Content-Type', value: mime }] });
  }
  for (let i = 0; i < 200; i++) request('https://cdn.test/' + i + '.jpg', 'image/jpeg');
  await settle();
  assert.equal(writes, 0);
  assert.equal(copies, 0);
  for (const url of urls.slice(0, 100)) request(url, 'video/mp2t');
  await settle();
  assert.equal(writes, 1);
  assert.ok(copies <= 3, 'copies should scale with saves, not requests');
  assert.deepEqual(Object.keys((await bg.snapshot())!.media), [master]);
});
