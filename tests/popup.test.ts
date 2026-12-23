import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import type { MediaItem, TabState } from '../src/core/model.ts';
import type { DownloadJob, DownloadStartRequest } from '../src/downloads/model.ts';
import { renderDownloads, renderSnapshot } from '../src/popup/view.ts';
import { formatBitrate, formatBytePair, formatBytes, formatDuration } from '../src/popup/format.ts';

function item(url: string, more: Partial<MediaItem> = {}): MediaItem {
  return { id: url, url, type: 'hls', status: 'confirmed', methods: ['resource', 'manifest'],
    frameIds: [0], documentIds: ['doc-a'], elementIds: [], firstSeen: 1_000, lastSeen: 2_000,
    variants: [], childUrls: [], segmentUrls: [], ...more };
}

// Linkedom exposes select.value as a getter only; emulate the native setter in this test DOM.
function nativeSelect(select: HTMLSelectElement) {
  const get = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), 'value')!.get!;
  Object.defineProperty(select, 'value', { get() { return get.call(this); }, set(value: string) {
    for (const option of [...this.options] as HTMLOptionElement[]) option.selected = option.value === value;
  } });
  return select;
}

function render(items: MediaItem[], title = "Marvel's The Punisher S2:E1 - Cinejoy") {
  const document = parseHTML('<html><body><main></main></body></html>').document as unknown as Document;
  const target = document.querySelector<HTMLElement>('main')!;
  const tab: TabState = { id: 7, url: 'https://page.test/watch', title, epoch: 1,
    documents: { 0: 'doc-a' }, media: Object.fromEntries(items.map(source => [source.id, source])),
    updatedAt: 2_000, dropped: 0, errors: [] };
  let copied: string | undefined;
  renderSnapshot(target, { tab, revision: 3 }, url => { copied = url; });
  return { document, target, copied: () => copied };
}

test('presents a confirmed HLS source with the screenshot duration and readable quality choices', () => {
  const { target } = render([
    item('https://cdn.test/master.m3u8', { duration: 3189.56, variants: [
      { id: '720', kind: 'video', height: 720, url: 'https://cdn.test/720.jpg' },
      { id: '1080', kind: 'video', height: 1080, url: 'https://cdn.test/1080.jpg' },
    ] }),
    item('blob:https://page.test/player', { type: 'blob', status: 'unresolved', title: 'Local player', duration: 3189.56 }),
  ]);
  const primary = target.querySelector<HTMLElement>('.primary-media')!;
  assert.ok(primary, 'confirmed remote media needs a primary section');
  assert.equal(primary.querySelector('h3')?.textContent, "Marvel's The Punisher S2:E1 - Cinejoy");
  assert.match(primary.textContent!, /53:10/);
  assert.match(primary.textContent!, /Source protocol: HLS/);
  assert.match(primary.textContent!, /Qualities: 1080p · 720p/);
  assert.doesNotMatch(primary.textContent!, /blob:|Local player/);
  assert.ok(target.querySelector('.secondary-evidence')?.textContent?.includes('blob:https://page.test/player'));
  assert.equal(target.querySelector('.secondary-evidence')?.hasAttribute('open'), false);
  assert.ok(![...target.querySelectorAll('button')].some(button => /download/i.test(button.textContent!)));
});

test('keeps a disguised manifest response MIME and manifest byte size in source details', () => {
  const {target}=render([item('https://cdn.test/master.m3u8',{duration:3189.56,mime:'image/jpeg',bytes:216})]);
  const article=target.querySelector<HTMLElement>('.primary-media article')!;
  const visibleMetadata=[...article.children].filter(node=>node.tagName!=='DETAILS').map(node=>node.textContent).join(' ');
  assert.doesNotMatch(visibleMetadata,/image\/jpeg|216 bytes/);
  assert.match(article.querySelector('.source-details')!.textContent!,/Response MIME: image\/jpeg/);
  assert.match(article.querySelector('.source-details')!.textContent!,/Observed response bytes: 216/);
});

test('keeps confirmed direct, HLS and DASH sources primary without admitting local or unconfirmed rows', () => {
  const { target } = render([
    item('https://cdn.test/one.mp4', { type: 'direct' }),
    item('https://cdn.test/two.m3u8'),
    item('https://cdn.test/three.mpd', { type: 'dash' }),
    item('https://cdn.test/unverified.mp4', { type: 'direct', status: 'observed' }),
    item('blob:https://page.test/local', { type: 'blob', status: 'unresolved' }),
  ]);
  assert.equal(target.querySelectorAll('.primary-media article').length, 3);
  assert.equal(target.querySelectorAll('.secondary-evidence article').length, 2);
  assert.ok(!target.querySelector('.primary-media')!.textContent!.includes('unverified.mp4'));
});

test('does not borrow duration, dimensions or quality from another source or a local player', () => {
  const { target } = render([
    item('https://cdn.test/master.m3u8', { title: 'First remote source' }),
    item('https://cdn.test/other.mp4', { type: 'direct', title: 'Second remote source', duration: 13, width: 640, height: 360 }),
    item('blob:https://page.test/local', { type: 'blob', status: 'unresolved', duration: 3189.56, width: 1920, height: 1080 }),
  ]);
  const [first, second] = target.querySelectorAll('.primary-media article');
  assert.ok(first?.textContent?.includes('First remote source'));
  assert.doesNotMatch(first!.textContent!, /53:10|0:13|1920|1080|640|360/);
  assert.match(second!.textContent!, /0:13/);
  assert.doesNotMatch(second!.textContent!, /53:10|1080/);
});

test('explains blob-only evidence without claiming a confirmed remote file', () => {
  const { target } = render([item('blob:https://page.test/local', { type: 'blob', status: 'unresolved', duration: 3189.56 })]);
  assert.equal(target.querySelector('.primary-media'), null);
  const empty = target.querySelector('.empty');
  assert.ok(empty, 'local evidence needs an explanation of missing remote media');
  assert.match(empty.textContent!, /No confirmed remote source/);
  const secondary = target.querySelector('.secondary-evidence')!;
  assert.ok(secondary, 'local evidence needs a separate expandable section');
  assert.match(secondary.querySelector('summary')!.textContent!, /Local and unconfirmed evidence/);
  assert.match(secondary.textContent!, /blob:https:\/\/page.test\/local/);
  assert.ok(![...target.querySelectorAll('button')].some(button => /download/i.test(button.textContent!)));
});

test('opens failed manifest evidence prominently when no confirmed source is available', () => {
  const { target } = render([
    item('https://cdn.test/master.m3u8', { status: 'unresolved', reason: 'manifest-http:404' }),
    item('blob:https://page.test/local', { type: 'blob', status: 'unresolved', duration: 3189.56 }),
  ]);
  assert.equal(target.querySelector('.primary-media'), null);
  const empty = target.querySelector('.empty');
  assert.ok(empty, 'manifest failure must not present a confirmed source');
  assert.match(empty.textContent!, /No confirmed remote source/);
  const secondary = target.querySelector('.secondary-evidence')!;
  assert.ok(secondary, 'failed manifest evidence must remain inspectable');
  assert.ok(secondary.hasAttribute('open'), 'failed manifest must be visible without expanding evidence');
  assert.match(secondary.textContent!, /manifest-http:404/);
  assert.doesNotMatch(target.textContent!, /Cinejoy\.mp4|downloadable|Source protocol: MP4/i);
});

test('keeps signed source URLs and provenance inspectable while rendering page claims safely', () => {
  const url = 'https://cdn.test/master.m3u8?sig=%2B&sig=two';
  const { document, target, copied } = render([item(url, {
    title: '<img src=x onerror=alert(1)>', frameIds: [0, 7], documentIds: ['doc-a', 'doc-b'], elementIds: ['0:player'],
    reason: '<script>bad()</script>',
  })]);
  assert.equal(document.querySelector('img'), null);
  assert.equal(document.querySelector('script'), null);
  assert.equal(target.querySelector('h3')!.textContent, '<img src=x onerror=alert(1)>');
  const details = target.querySelector('.source-details')!;
  assert.ok(details, 'source URL and provenance must remain inspectable');
  assert.match(details.textContent!, /resource, manifest/);
  assert.match(details.textContent!, /Frames: 0, 7/);
  assert.match(details.textContent!, /Documents: doc-a, doc-b/);
  assert.match(details.textContent!, /Elements: 0:player/);
  assert.ok(details.textContent!.includes(url));
  details.querySelector<HTMLButtonElement>('button')!.click();
  assert.equal(copied(), url);
});

test('formats long durations and excludes audio rendition heights from video qualities', () => {
  const { target } = render([item('https://cdn.test/master.m3u8', { duration: 3600.2, variants: [
    { id: 'video', kind: 'video', height: 720 }, { id: 'duplicate', kind: 'video', height: 720 },
    { id: 'audio', kind: 'audio', height: 1080 },
  ] })]);
  const primary = target.querySelector('.primary-media')!;
  assert.ok(primary, 'confirmed remote media needs a primary section');
  assert.match(primary.textContent!, /1:00:00/);
  assert.equal(primary.querySelector('.qualities')!.textContent, 'Qualities: 720p');
});

// Download controls must bind user edits to the exact detector source, never to a blob.
test('offers real quality/filename controls and sends the selected source identity', async () => {
  const source = item('https://cdn.test/master.m3u8', { protected: false, instance: 4, variants: [
    { id: 'v720', kind: 'video', height: 720, url: 'https://cdn.test/720.m3u8' },
    { id: 'v1080', kind: 'video', height: 1080, url: 'https://cdn.test/1080.m3u8' },
  ] });
  const { document, target } = render([source]);
  let started: any;
  const tab: TabState = { id: 7, epoch: 2, url: 'https://page.test/watch', title: 'A: safe/title',
    documents: { 0: 'doc-a' }, media: { [source.id]: source }, updatedAt: 2, dropped: 0, errors: [] };
  renderSnapshot(target, { tab, revision: 4 }, () => {}, { jobs: [], start: async request => { started = request; return { ok: false, error: { code: 'fixture', message: 'Fixture rejected' } }; } });
  const quality = target.querySelector<HTMLSelectElement>('select')!;
  assert.ok(quality, 'a real quality selector is required');
  assert.deepEqual([...quality.options].map(o => o.textContent), ['1080p', '720p']);
  assert.equal(target.querySelector<HTMLInputElement>('input')!.value, 'A_ safe_title.mp4');
  nativeSelect(quality).value = 'v720';
  quality.dispatchEvent(new document.defaultView!.Event('change'));
  const filename = target.querySelector<HTMLInputElement>('input')!;
  filename.value = 'My episode.mp4';
  filename.dispatchEvent(new document.defaultView!.Event('input'));
  target.querySelector<HTMLButtonElement>('.download-start')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(started.variantId, quality.value);
  assert.equal(started.mediaId, source.id);
  assert.equal(started.tabId, 7);
  assert.equal(started.epoch, 2);
  assert.equal(started.instance, 4);
  assert.equal(started.filename, 'My episode.mp4');
  assert.match(target.textContent!, /Output: MP4/);
  assert.match(target.textContent!, /Fixture rejected/);
});

test('disables protected, unknown-clearance, live and unsupported downloads with an explanation', () => {
  for (const more of [{ protected: true }, {}, { protected: false, live: true }, { protected: false, type: 'dash' as const }, { protected: false, status: 'unresolved' as const }, { protected: false, type: 'blob' as const, url: 'blob:https://page.test/id' }]) {
    const source = item('https://cdn.test/master.m3u8', more);
    const { target } = render([source]);
    const tab: TabState = { id: 7, epoch: 1, url: 'https://page.test/', documents: { 0: 'doc-a' }, media: { [source.id]: source }, updatedAt: 1, dropped: 0, errors: [] };
    renderSnapshot(target, { tab, revision: 1 }, () => {}, { jobs: [], start: async () => { throw Error('must not start'); } });
    assert.ok(target.querySelector('.download-unavailable')?.textContent, JSON.stringify(more));
    assert.equal(target.querySelector('.output'), null, 'unavailable media should not advertise an output');
    assert.equal(target.querySelector('.download-start'), null);
  }
});

test('preserves edits across refresh and reuses a request ID after a lost response', async () => {
  const source = item('https://cdn.test/master.m3u8', { protected: false, variants: [
    { id: 'v720', kind: 'video', height: 720, url: 'https://cdn.test/720.m3u8' },
    { id: 'v1080', kind: 'video', height: 1080, url: 'https://cdn.test/1080.m3u8' },
  ] });
  const { document, target } = render([source]);
  const tab: TabState = { id: 7, epoch: 1, url: 'https://page.test/', documents: { 0: 'doc-a' }, media: { [source.id]: source }, updatedAt: 1, dropped: 0, errors: [] };
  const requests: any[] = [];
  let release!: () => void;
  const options = { jobs: [], start: async (request: any) => { requests.push(request); await new Promise<void>(resolve => { release = resolve; }); throw Error('Response lost'); } };
  const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
  refresh();
  let filename = target.querySelector<HTMLInputElement>('input')!;
  assert.ok(filename, 'editable filename is required');
  filename.value = 'Keep this edit.mp4'; filename.dispatchEvent(new document.defaultView!.Event('input'));
  const quality = target.querySelector<HTMLSelectElement>('select')!;
  nativeSelect(quality).value = 'v720'; quality.dispatchEvent(new document.defaultView!.Event('change'));
  refresh();
  assert.equal(target.querySelector<HTMLInputElement>('input')!.value, 'Keep this edit.mp4');
  assert.equal(target.querySelector<HTMLSelectElement>('select')!.value, 'v720');
  const click = () => target.querySelector<HTMLButtonElement>('.download-start')!.click();
  click(); click(); refresh(); click(); assert.equal(requests.length, 1);
  release(); await new Promise(resolve => setTimeout(resolve, 0));
  click(); assert.equal(requests.length, 2); assert.equal(requests[0].requestId, requests[1].requestId);
  release(); await new Promise(resolve => setTimeout(resolve, 0));
  filename = target.querySelector<HTMLInputElement>('input')!;
  filename.value = 'A new intent.mp4'; filename.dispatchEvent(new document.defaultView!.Event('input'));
  click(); assert.notEqual(requests[2].requestId, requests[0].requestId);
  release(); await new Promise(resolve => setTimeout(resolve, 0));
});


function job(phase: DownloadJob['phase'] = 'processing'): DownloadJob {
  return { version: 1, id: 'job-a', requestId: 'request-a', phase, createdAt: 1, updatedAt: 2,
    selection: { tabId: 7, epoch: 1, mediaId: 'old-source', instance: 0, pageUrl: 'https://page.test/previous',
      frameId: 0, documentId: 'old-doc', sourceUrl: 'https://cdn.test/old.m3u8', videoUrl: 'https://cdn.test/720.m3u8',
      filename: '<script>episode</script>.mp4', output: 'mp4', height: 720 },
    progress: { phase: 'processing', inputBytes: 512, outputBytes: 768, seconds: 1, duration: 12 } };
}

test('keeps raw job telemetry in collapsed details while preserving visible source, quality and actions', () => {
  const { target } = render([]);
  const record = job();
  renderSnapshot(target, { revision: 1 }, () => {}, { jobs: [record], start: async () => { throw Error('unused'); }, cancel: async () => ({ ok: true, job: record }) });
  const article = target.querySelector('.download-job')!;
  const visible = [...article.children].filter(child => child.tagName !== 'DETAILS').map(child => child.textContent).join(' ');
  assert.doesNotMatch(visible, /Tab 7|Media read:|MP4 written:|Total size unknown/);
  assert.match(visible, /Earlier \/ other source.*720p/);
  assert.match(visible, /Processing media/);
  assert.ok(article.querySelector('.download-cancel'));
  assert.ok(article.querySelector('progress'));
  const details = article.querySelector<HTMLDetailsElement>('.job-details')!;
  assert.ok(details);
  assert.equal(!!details.open, false);
  assert.match(details.textContent!, /Tab 7/);
  assert.match(details.textContent!, /512 B.*768 B.*Total size unknown/);
});

test('keeps technical failure details open only for their own download after a refresh', () => {
  const { target } = render([]);
  const first = job('failed'); first.failure = { code: 'download-storage-quota', message: 'Free some storage, then retry.' };
  const second = { ...first, id: 'job-b', requestId: 'request-b' };
  const options = { jobs: [first, second], start: async () => { throw Error('unused'); } };
  const refresh = () => renderSnapshot(target, { revision: 1 }, () => {}, options);
  refresh();
  const history = target.querySelector('details.download-jobs')!;
  assert.equal(history.hasAttribute('open'), false);
  assert.match(history.querySelector('summary')!.textContent!, /2 failed/);
  history.setAttribute('open', '');
  target.querySelector('[data-job-id="job-a"] .job-details')!.setAttribute('open', '');
  refresh();
  assert.equal(target.querySelector<HTMLDetailsElement>('.download-jobs')!.open, true);
  assert.equal(!!target.querySelector<HTMLDetailsElement>('[data-job-id="job-a"] .job-details')!.open, true);
  assert.equal(!!target.querySelector<HTMLDetailsElement>('[data-job-id="job-b"] .job-details')!.open, false);
  assert.equal(target.querySelector('.download-job .error')?.textContent, 'Free some storage, then retry.');
  assert.match(target.querySelector('.job-details')!.textContent!, /download-storage-quota/);
});

test('keeps all jobs separate from a navigated source and renders honest phases and media bytes', () => {
  const source = item('https://cdn.test/new.m3u8', { protected: false, bytes: 216 });
  const { document, target } = render([source]);
  const tab: TabState = { id: 7, epoch: 2, url: 'https://page.test/new', documents: { 0: 'new-doc' }, media: { [source.id]: source }, updatedAt: 1, dropped: 0, errors: [] };
  for (const [phase, label] of Object.entries({ queued: 'Queued', resolving: 'Resolving HLS', processing: 'Processing media', 'ready-to-save': 'Preparing browser save', saving: 'Saving in Chrome', complete: 'Saved by Chrome', failed: 'Failed', canceled: 'Canceled', interrupted: 'Interrupted' })) {
    const record = job(phase as DownloadJob['phase']);
    renderSnapshot(target, { tab, revision: 1 }, () => {}, { jobs: [record], start: async () => { throw Error('unused'); } });
    const history = target.querySelector('.download-jobs'); assert.ok(history);
    assert.match(history.textContent!, /Earlier \/ other source/);
    assert.match(history.textContent!, phase === 'complete' ? /512 B.*768 B.*Saved size: 768 B/ : /512 B.*768 B.*Total size unknown/);
    assert.doesNotMatch(history.textContent!, /216 B/);
    assert.equal(history.querySelector('.job-phase')?.textContent, label);
    assert.equal(document.querySelector('script'), null);
    assert.equal(target.querySelector('.media .download-job'), null);
  }
  const finalizing = job(); finalizing.progress.phase = 'finalizing';
  renderSnapshot(target, { tab, revision: 2 }, () => {}, { jobs: [finalizing], start: async () => { throw Error('unused'); } });
  assert.equal(target.querySelector('.job-phase')?.textContent, 'Finalizing MP4');
});

test('wires cancel/retry and keeps structured recovery errors visible without unsafe retry', async () => {
  const { target } = render([]);
  let canceled: string | undefined; let retried: any;
  const options = { jobs: [job()], start: async () => { throw Error('unused'); },
    cancel: async (id: string) => { canceled = id; return { ok: false as const, error: { code: 'download-cleanup-pending', message: 'Close the original source tab to finish download cleanup.' } }; },
    retry: async (id: string, requestId: string) => { retried = { id, requestId }; throw Error('lost'); } };
  const refresh = () => renderSnapshot(target, { revision: 2 }, () => {}, options);
  refresh(); target.querySelector<HTMLButtonElement>('.download-cancel')!.click();
  await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(canceled, 'job-a');
  assert.match(target.textContent!, /download-cleanup-pending: Close the original source tab/);
  options.jobs = [job('failed')]; refresh(); target.querySelector<HTMLButtonElement>('.download-retry')!.click();
  await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(retried.id, 'job-a');
  const requestId = retried.requestId;
  target.querySelector<HTMLButtonElement>('.download-retry')!.click();
  await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(retried.requestId, requestId);
  const uncertain = job('interrupted'); uncertain.failure = { code: 'download-save-uncertain', message: 'The browser save cannot yet be confirmed.' };
  options.jobs = [uncertain]; refresh(); assert.equal(target.querySelector<HTMLButtonElement>('.download-retry')?.disabled, true);
  assert.match(target.textContent!, /The browser save cannot yet be confirmed/);
});

test('retains the same intent ID when the popup is recreated after a lost response', async () => {
  const memory = new Map<string, string>();
  const intentStorage = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => { memory.set(key, value); } };
  const requests: any[] = [];
  const source = item('https://cdn.test/master.m3u8', { protected: false });
  const tab: TabState = { id: 7, epoch: 1, url: 'https://page.test/', title: 'Episode', documents: { 0: 'doc-a' }, media: { [source.id]: source }, updatedAt: 1, dropped: 0, errors: [] };
  for (let reopening = 0; reopening < 2; reopening++) {
    const { target } = render([source]);
    renderSnapshot(target, { tab, revision: 1 }, () => {}, { jobs: [], intentStorage, start: async request => { requests.push(request); throw Error('response lost'); } });
    target.querySelector<HTMLButtonElement>('.download-start')!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, requests[1].requestId);
});

test('keeps an explicitly selected quality unavailable instead of silently switching on a detection update', () => {
  const source = item('https://cdn.test/master.m3u8', { protected: false, variants: [
    { id: 'v1080', kind: 'video', height: 1080, url: 'https://cdn.test/1080.m3u8' },
    { id: 'v720', kind: 'video', height: 720, url: 'https://cdn.test/720.m3u8' },
  ] });
  const { document, target } = render([source]);
  const tab: TabState = { id: 7, epoch: 1, url: 'https://page.test/', documents: { 0: 'doc-a' }, media: { [source.id]: source }, updatedAt: 1, dropped: 0, errors: [] };
  const options = { jobs: [], start: async () => { throw Error('unused'); } };
  renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
  const quality = nativeSelect(target.querySelector<HTMLSelectElement>('select')!);
  quality.value = 'v720'; quality.dispatchEvent(new document.defaultView!.Event('change'));
  source.variants = source.variants.filter(variant => variant.height !== 720);
  renderSnapshot(target, { tab, revision: 2 }, () => {}, options);
  assert.equal(target.querySelector<HTMLSelectElement>('select')!.value, 'v720');
  assert.equal(target.querySelector<HTMLButtonElement>('.download-start')!.disabled, true);
  assert.match(target.textContent!, /Selected quality is no longer confirmed/);
});

function repeatSource() {
  const source = item('https://cdn.test/master.m3u8', { protected: false, variants: [
    { id: 'v720', kind: 'video', height: 720, url: 'https://cdn.test/720.m3u8' },
  ] });
  const tab: TabState = { id: 7, epoch: 1, url: 'https://page.test/', title: 'Episode', documents: { 0: 'doc-a' },
    media: { [source.id]: source }, updatedAt: 1, dropped: 0, errors: [] };
  const memory = new Map<string, string>();
  const intentStorage = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => { memory.set(key, value); } };
  const record = (requestId: string, phase: DownloadJob['phase']): DownloadJob => ({ ...job(phase), id: 'job-' + requestId, requestId,
    selection: { ...job().selection, tabId: 7, epoch: 1, mediaId: source.id, instance: 0,
      pageUrl: tab.url, documentId: 'doc-a', sourceUrl: source.url, videoUrl: 'https://cdn.test/720.m3u8', requestedVariantId: 'v720', filename: 'Episode.mp4' } });
  return { source, tab, intentStorage, record };
}

test('safe terminal settlement enables explicit same-selection Download again with a fresh ID, including popup reopen', async () => {
  for (const phase of ['complete', 'canceled', 'failed', 'interrupted'] as const) {
    const { source, tab, intentStorage, record } = repeatSource();
    let { target } = render([source]);
    const requests: any[] = [];
    const options = { jobs: [] as DownloadJob[], intentStorage, start: async (request: any) => {
      requests.push(request); const queued = record(request.requestId, 'queued');
      options.jobs.push(queued); return { ok: true as const, job: queued };
    } };
    const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
    const button = () => target.querySelector<HTMLButtonElement>('.download-start')!;
    refresh(); button().click(); await new Promise(resolve => setTimeout(resolve, 0));
    const originalId = requests[0].requestId;
    options.jobs[0].phase = phase; refresh();
    assert.equal(requests.length, 1, 'settlement must never initiate a download');
    assert.equal(button().disabled, false, phase);
    assert.equal(button().textContent, 'Download again');
    if (phase === 'complete') { target = render([source]).target; refresh(); assert.equal(button().disabled, false, 'reopen retains safe renewal'); }
    button().click(); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(requests.length, 2);
    assert.notEqual(requests[1].requestId, originalId);
    assert.equal(requests[1].filename, 'Episode.mp4'); assert.equal(requests[1].variantId, 'v720');
    refresh(); assert.equal(requests.length, 2); assert.equal(button().disabled, true, 'new queued work stays protected');
  }
});

test('renewed intent keeps its ID through double clicks and a lost response while older settled history remains', async () => {
  const { source, tab, intentStorage, record } = repeatSource();
  let { target } = render([source]);
  const requests: any[] = [];
  let reject!: (error: Error) => void;
  const options = { jobs: [] as DownloadJob[], intentStorage, start: async (request: any) => {
    requests.push(request);
    if (requests.length === 1) { const queued = record(request.requestId, 'queued'); options.jobs.push(queued); return { ok: true as const, job: queued }; }
    await new Promise<void>((_, fail) => { reject = fail; }); throw Error('lost');
  } };
  const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
  const button = () => target.querySelector<HTMLButtonElement>('.download-start')!;
  refresh(); button().click(); await new Promise(resolve => setTimeout(resolve, 0));
  options.jobs[0].phase = 'complete'; refresh();
  assert.equal(button().disabled, false, 'safe settlement must allow renewal');
  const oldButton = button(); oldButton.click(); oldButton.click(); refresh(); button().click();
  assert.equal(requests.length, 2); assert.equal(button().disabled, true);
  const renewedId = requests[1].requestId;
  assert.notEqual(renewedId, requests[0].requestId);
  reject(Error('Response lost')); await new Promise(resolve => setTimeout(resolve, 0));
  target = render([source]).target; refresh(); button().click();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].requestId, renewedId, 'the older complete record cannot authorize another new ID');
  reject(Error('Response lost')); await new Promise(resolve => setTimeout(resolve, 0));
});

test('Download again stays blocked for active, uncertain-save and unresolved cleanup records', async () => {
  const { source, tab, intentStorage, record } = repeatSource();
  const { target } = render([source]);
  let initialRequest: any;
  const options = { jobs: [] as DownloadJob[], intentStorage, start: async (request: any) => {
    initialRequest = request; const queued = record(request.requestId, 'queued'); options.jobs = [queued]; return { ok: true as const, job: queued };
  } };
  const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
  refresh(); target.querySelector<HTMLButtonElement>('.download-start')!.click(); await new Promise(resolve => setTimeout(resolve, 0));
  const base = record(initialRequest.requestId, 'complete');
  const protectedRecords: DownloadJob[] = [
    ...(['queued', 'resolving', 'processing', 'ready-to-save', 'saving'] as const).map(phase => ({ ...base, phase })),
    { ...base, phase: 'interrupted', failure: { code: 'download-save-uncertain', message: 'Save outcome unknown.' } },
    { ...base, tempFile: 'owned.mp4', failure: { code: 'download-cleanup-pending', message: 'Close the original source tab.' } },
    { ...base, saveIntent: { objectUrl: 'blob:chrome-extension://' + 'a'.repeat(32) + '/owned', attemptedAt: 1 } },
    { ...base, tempFile: 'owned.mp4' },
    { ...base, attachment: { jobId: base.id, capability: 'a'.repeat(32), tabId: 7, frameId: 0, documentId: 'doc-a' } },
  ];
  for (const protectedRecord of protectedRecords) {
    options.jobs = [protectedRecord]; refresh();
    assert.equal(target.querySelector<HTMLButtonElement>('.download-start')!.disabled, true, JSON.stringify(protectedRecord));
  }
  options.jobs = [base, { ...record('different-running-request', 'processing'), id: 'running-job' }]; refresh();
  assert.equal(target.querySelector<HTMLButtonElement>('.download-start')!.disabled, true, 'safe older history cannot supersede another active same-selection job');
  // The coordinator retains the earlier diagnostic after positively acknowledged cleanup clears ownership.
  options.jobs = [{ ...base, failure: { code: 'download-cleanup-pending', message: 'Close the original source tab.' } }]; refresh();
  assert.equal(target.querySelector<HTMLButtonElement>('.download-start')!.disabled, false, 'cleared terminal ownership is authoritative settlement despite an old diagnostic');
});

test('acknowledged deduplicated job identity enables safe renewal with a fresh request, including reopen', async () => {
  const { source, tab, intentStorage, record } = repeatSource();
  let { target } = render([source]);
  const requests: any[] = [];
  const acknowledged = record('other-request', 'processing');
  const options = { jobs: [] as DownloadJob[], intentStorage, start: async (request: any) => {
    requests.push(request);
    if (requests.length === 1) return { ok: true as const, job: acknowledged };
    const queued = record(request.requestId, 'queued'); options.jobs.push(queued); return { ok: true as const, job: queued };
  } };
  const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
  const button = () => target.querySelector<HTMLButtonElement>('.download-start')!;
  refresh(); button().click(); await new Promise(resolve => setTimeout(resolve, 0));
  const submittedId = requests[0].requestId; assert.notEqual(submittedId, acknowledged.requestId);
  assert.equal(button().disabled, true, 'acknowledged work without its metadata stays protected');
  acknowledged.phase = 'complete'; options.jobs = [acknowledged]; refresh();
  assert.equal(button().disabled, false, 'settlement follows the exact returned job, not its differing request ID');
  assert.equal(button().textContent, 'Download again'); assert.equal(requests.length, 1);
  target = render([source]).target; refresh();
  assert.equal(button().disabled, false, 'the returned identity survives popup recreation');
  button().click(); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.length, 2);
  assert.notEqual(requests[1].requestId, submittedId); assert.notEqual(requests[1].requestId, acknowledged.requestId);
  assert.equal(button().disabled, true, 'the new queued intent remains protected');
});

test('persisted acknowledgement cannot infer settlement from missing job metadata or unrelated older history', async () => {
  const { source, tab, intentStorage, record } = repeatSource();
  let { target } = render([source]);
  const acknowledged = record('deduplicated-request', 'processing');
  const older = record('older-request', 'complete');
  const requests: any[] = [];
  const options = { jobs: [] as DownloadJob[], intentStorage, start: async (request: any) => {
    requests.push(request); return { ok: true as const, job: acknowledged };
  } };
  const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
  const button = () => target.querySelector<HTMLButtonElement>('.download-start')!;
  refresh(); button().click(); await new Promise(resolve => setTimeout(resolve, 0));
  target = render([source]).target; options.jobs = [older]; refresh();
  assert.equal(button().disabled, true, 'older completed history is not proof about the acknowledged job');
  assert.equal(requests.length, 1, 'no automatic replay on recreation');
  for (const protectedJob of [
    acknowledged,
    { ...acknowledged, phase: 'interrupted' as const, failure: { code: 'download-save-uncertain', message: 'Save outcome unknown.' } },
    { ...acknowledged, phase: 'complete' as const, tempFile: 'owned.mp4' },
    { ...acknowledged, phase: 'complete' as const, attachment: { jobId: acknowledged.id, capability: 'a'.repeat(32), tabId: 7, frameId: 0, documentId: 'doc-a' } },
  ]) {
    options.jobs = [older, protectedJob]; refresh(); assert.equal(button().disabled, true);
  }
  options.jobs = [older, { ...acknowledged, phase: 'complete' }]; refresh();
  assert.equal(button().disabled, false, 'only the acknowledged safe job releases this intent');
});

test('a refreshed page starts with no failed rows and a fresh intent after previous failures are cleared',async()=>{
 const {source,tab,intentStorage,record}=repeatSource();const {target}=render([source]);
 const requests: DownloadStartRequest[]=[];
 const options={jobs:[] as DownloadJob[],intentStorage,start:async(request:DownloadStartRequest)=>{
  requests.push(request);const accepted=record(request.requestId,'queued');options.jobs=[accepted];return {ok:true as const,job:accepted};
 }};
 const refresh=()=>renderSnapshot(target,{tab,revision:tab.epoch},()=>{},options);
 refresh();target.querySelector<HTMLButtonElement>('.download-start')!.click();await new Promise(r=>setImmediate(r));
 const oldId=requests[0]!.requestId;options.jobs[0]!.phase='failed';refresh();
 assert.equal(target.querySelectorAll('.download-job').length,1);
 tab.epoch=2;tab.documents={0:'doc-b'};source.documentIds=['doc-b'];options.jobs=[];refresh();
 assert.equal(target.querySelectorAll('.download-job').length,0);
 const button=target.querySelector<HTMLButtonElement>('.download-start')!;assert.equal(button.disabled,false);
 button.click();await new Promise(r=>setImmediate(r));
 assert.equal(requests.length,2);assert.notEqual(requests[1]!.requestId,oldId);assert.equal(requests[1]!.epoch,2);
});

test('Retry follows actual cleanup ownership, preserving the processing cause and recovering a settled legacy diagnostic',()=>{
 const {source,tab,record}=repeatSource();const {target}=render([source]);
 const failed=record('failed-request','failed');failed.failure={code:'download-media-read-failed',message:'A media segment could not be read after three attempts.'};
 failed.tempFile='failed.mp4';
 const options={jobs:[failed],start:async()=>{throw Error('unused');},retry:async()=>{throw Error('unused');}};
 const refresh=()=>renderSnapshot(target,{tab,revision:1},()=>{},options);
 refresh();assert.equal(target.querySelector<HTMLButtonElement>('.download-retry')!.disabled,true);
 assert.match(target.textContent!,/A media segment could not be read/);
 delete failed.tempFile;failed.failure={code:'download-cleanup-pending',message:'Old cleanup diagnostic.'};refresh();
 assert.equal(target.querySelector<HTMLButtonElement>('.download-retry')!.disabled,false,'released resources cannot leave Retry permanently disabled');
});

test('audio files and audio-only playlists are available without inflating the video count', () => {
  const { target } = render([
    item('https://cdn.test/music', { type: 'direct', mime: 'audio/mp4' }),
    item('https://cdn.test/album.m3u8', { variants: [{ id: 'audio', kind: 'audio' }] }),
    item('https://cdn.test/film.m3u8', { mime: 'audio/mpegurl', variants: [{ id: '720', kind: 'video' }] }),
    item('https://cdn.test/download', { type: 'direct', filename: 'Flower Movie.mp4' }),
  ]);
  assert.equal(target.querySelectorAll('.audio-media article').length, 2);
  assert.equal(target.querySelector('.primary-media .source-count')?.textContent, '2');
  assert.match(target.querySelector('.primary-media')!.textContent!, /Flower Movie.mp4/);
});

test('download details correlate the stage, HTTP response, estimate and job without masking failures', () => {
  const { target } = render([]);
  const record = job('failed');
  record.failure = {stage:'media',httpStatus:403,code:'download-media-http-403',message:'Refresh the page and retry.'};
  record.progress.estimatedMediaBytes = 999;
  renderSnapshot(target,{revision:2},()=>{},{jobs:[record],start:async()=>{throw Error('unused');}});
  const details = target.querySelector('.job-details')!.textContent!;
  assert.match(details,/Job job-a/);
  assert.match(details,/Media retrieval · HTTP 403/);
  assert.match(details,/Estimated media size: 999 B/);
  assert.doesNotMatch(details,/Total size unknown/);
  assert.doesNotMatch(target.querySelector('.diagnostics')!.textContent!,/No recorded errors/);
  assert.match(target.querySelector('.diagnostics')!.textContent!,/1 failed download/);
});

test('the selected source shows the last failure beside Download until a new attempt supersedes it', () => {
  const {source,tab,record} = repeatSource();
  const {target} = render([source]);
  const failed = record('old','failed');
  failed.failure={code:'download-media-http-403',stage:'media',httpStatus:403,message:'The media server returned HTTP 403. Refresh the source page and retry.'};
  const jobs=[failed];
  const refresh=()=>renderSnapshot(target,{tab,revision:1},()=>{},{jobs,start:async()=>{throw Error('unused');}});
  const message=()=>target.querySelector('.download-controls .download-unavailable')!.textContent;
  refresh();
  assert.match(message()!,/HTTP 403/);
  const other = record('other','complete');
  other.selection.tabId++;
  other.createdAt=failed.createdAt+1;
  jobs.push(other);
  refresh();
  assert.match(message()!,/HTTP 403/);
  const retry = record('new','processing');
  retry.createdAt=failed.createdAt+2;
  jobs.push(retry);
  refresh();
  assert.equal(message(),'');
});

test('Clear button in downloads dropdown clears finished history and resets cleared start intents', async () => {
  const { source, tab, record } = repeatSource();
  const { target } = render([source]);
  const memory = new Map<string, string>();
  const intentStorage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v); } };
  let jobs: DownloadJob[] = [];
  let clearedCalls = 0;
  const options = {
    get jobs() { return jobs; },
    intentStorage,
    start: async (req: DownloadStartRequest) => {
      const done = record('done-1', 'complete');
      done.requestId = req.requestId;
      jobs = [done];
      return { ok: true as const, job: done };
    },
    clearHistory: async () => {
      clearedCalls++;
      const settled = jobs.filter(j => j.phase === 'complete' || j.phase === 'failed');
      const remaining = jobs.filter(j => j.phase !== 'complete' && j.phase !== 'failed');
      jobs = remaining;
      return {
        ok: true as const,
        jobs: remaining,
        clearedIds: settled.map(j => j.id),
        clearedRequestIds: settled.map(j => j.requestId),
      };
    },
  };
  const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
  refresh();
  target.querySelector<HTMLButtonElement>('.download-start')!.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  refresh();
  assert.equal(target.querySelector<HTMLButtonElement>('.download-start')!.textContent, 'Download again');
  const active = record('active-1', 'processing');
  jobs = [...jobs, active];
  refresh();
  const clearBtn = target.querySelector<HTMLButtonElement>('.download-clear')!;
  assert.ok(clearBtn, 'Clear button renders when settled downloads exist');
  clearBtn.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  refresh();
  assert.equal(clearedCalls, 1);
  assert.deepEqual(jobs.map(j => j.id), ['job-active-1']);
  assert.equal(target.querySelector('.download-clear'), null, 'Clear button hides when only active downloads remain');
  // Once the active job finishes/is gone, the previously cleared source can be downloaded fresh.
  jobs = [];
  refresh();
  const startBtn = target.querySelector<HTMLButtonElement>('.download-start')!;
  assert.equal(startBtn.disabled, false);
  assert.equal(startBtn.textContent, 'Download');
});

test('renderDownloads updates jobs, card controls, inline failures, and diagnostics in place without tearing down media nodes', async () => {
  const { source, tab, intentStorage, record } = repeatSource();
  const { document, target } = render([source]);
  const requests: DownloadStartRequest[] = [];
  let currentJobs: DownloadJob[] = [];
  const makeOptions = (jobs: DownloadJob[]) => ({
    jobs,
    intentStorage,
    start: async (req: DownloadStartRequest) => {
      requests.push(req);
      const queued = record(req.requestId, 'queued');
      queued.selection.filename = req.filename ?? queued.selection.filename;
      currentJobs = [queued];
      return { ok: true as const, job: queued };
    },
    cancel: async (jobId: string) => ({ ok: true as const, job: currentJobs.find(j => j.id === jobId)! }),
    retry: async (jobId: string) => ({ ok: true as const, job: currentJobs.find(j => j.id === jobId)! }),
    clearHistory: async () => {
      const settled = currentJobs.filter(j => j.phase === 'complete' || j.phase === 'failed');
      currentJobs = currentJobs.filter(j => j.phase !== 'complete' && j.phase !== 'failed');
      return { ok: true as const, jobs: currentJobs, clearedIds: settled.map(j => j.id), clearedRequestIds: settled.map(j => j.requestId) };
    },
  });

  renderSnapshot(target, { tab, revision: 1 }, () => {}, makeOptions([]));

  const article = target.querySelector<HTMLElement>('.primary-media article')!;
  const preview = article.querySelector<HTMLElement>('.preview')!;
  preview.style.background = 'center / cover url("data:image/jpeg;base64,abc")';
  const filename = article.querySelector<HTMLInputElement>('input')!;
  const quality = article.querySelector<HTMLSelectElement>('select')!;
  const sourceDetails = article.querySelector<HTMLDetailsElement>('.source-details')!;
  const renameDetails = article.querySelector<HTMLDetailsElement>('.rename')!;
  const diagnostics = target.querySelector<HTMLDetailsElement>('.diagnostics')!;
  const startButton = article.querySelector<HTMLButtonElement>('.download-start')!;

  sourceDetails.open = true;
  renameDetails.open = true;
  diagnostics.open = true;
  filename.value = 'Edited episode.mp4';
  filename.dispatchEvent(new document.defaultView!.Event('input'));
  filename.focus();
  if (typeof filename.setSelectionRange === 'function') filename.setSelectionRange(2, 6);

  const assertPreserved = () => {
    assert.equal(target.querySelector('.primary-media article'), article);
    assert.equal(target.querySelector('.primary-media .preview'), preview);
    assert.equal(preview.style.background, 'center / cover url("data:image/jpeg;base64,abc")');
    assert.equal(target.querySelector('.primary-media input'), filename);
    assert.equal(filename.value, 'Edited episode.mp4');
    assert.equal(target.querySelector('.primary-media select'), quality);
    assert.equal(target.querySelector('.primary-media .source-details'), sourceDetails);
    assert.equal(sourceDetails.open, true);
    assert.equal(target.querySelector('.primary-media .rename'), renameDetails);
    assert.equal(renameDetails.open, true);
    assert.equal(target.querySelector('.diagnostics'), diagnostics);
    assert.equal(diagnostics.open, true);
    assert.equal(target.querySelector('.download-start'), startButton);
  };

  // Start a download via the mounted button.
  startButton.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.length, 1);
  const firstRequestId = requests[0]!.requestId;

  // Progress update via renderDownloads with a brand-new options object.
  const processing: DownloadJob = {
    ...currentJobs[0]!,
    phase: 'processing',
    progress: { phase: 'processing', inputBytes: 1024, outputBytes: 2048, seconds: 6, duration: 12 },
  };
  currentJobs = [processing];
  renderDownloads(target, tab, makeOptions(currentJobs));
  assertPreserved();
  assert.equal(startButton.disabled, true);
  assert.equal(startButton.textContent, 'Download started');
  assert.equal(target.querySelector('.job-phase')?.textContent, 'Processing media');
  assert.equal(target.querySelector<HTMLProgressElement>('.download-job progress')?.value, 6);
  assert.ok(target.querySelector('.download-cancel'));
  assert.equal(target.querySelector('.download-clear'), null);
  assert.equal(target.querySelector('.download-jobs')!.nextElementSibling, diagnostics);

  // Open .download-jobs and its child .job-details, then transition to failed.
  target.querySelector<HTMLDetailsElement>('.download-jobs')!.open = true;
  target.querySelector<HTMLDetailsElement>(`[data-job-id="${processing.id}"] .job-details`)!.open = true;

  const failed: DownloadJob = {
    ...processing,
    phase: 'failed',
    failure: { code: 'download-media-http-403', stage: 'media', httpStatus: 403, message: 'Server returned HTTP 403.' },
  };
  currentJobs = [failed];
  renderDownloads(target, tab, makeOptions(currentJobs));
  assertPreserved();
  assert.equal(target.querySelector<HTMLDetailsElement>('.download-jobs')!.open, true);
  assert.equal(target.querySelector<HTMLDetailsElement>(`[data-job-id="${failed.id}"] .job-details`)!.open, true);
  assert.equal(target.querySelector('.job-phase')?.textContent, 'Failed');
  assert.ok(target.querySelector('.download-retry'));
  assert.ok(target.querySelector('.download-clear'));
  assert.equal(startButton.disabled, false);
  assert.equal(startButton.textContent, 'Download again');
  assert.match(article.querySelector('.download-unavailable')!.textContent!, /Server returned HTTP 403/);
  assert.match(diagnostics.querySelector('.diagnostics-failed-downloads')!.textContent!, /1 failed download/);

  // Transition to complete: diagnostics failed summary disappears, inline failure clears, Download again stays enabled.
  const complete: DownloadJob = { ...processing, phase: 'complete', failure: undefined };
  currentJobs = [complete];
  renderDownloads(target, tab, makeOptions(currentJobs));
  assertPreserved();
  assert.equal(target.querySelector('.job-phase')?.textContent, 'Saved by Chrome');
  assert.equal(diagnostics.querySelector('.diagnostics-failed-downloads'), null);
  assert.equal(article.querySelector('.download-unavailable')!.textContent, '');
  assert.equal(startButton.disabled, false);
  assert.equal(startButton.textContent, 'Download again');

  // Clicking the original mounted Download button after incremental updates uses the latest options.jobs and renews the intent.
  startButton.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assertPreserved();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[1]!.requestId, firstRequestId);
  assert.equal(requests[1]!.filename, 'Edited episode.mp4');

  // Clearing jobs removes .download-jobs while keeping media cards intact.
  currentJobs = [];
  renderDownloads(target, tab, makeOptions([]));
  assertPreserved();
  assert.equal(target.querySelector('.download-jobs'), null);
});

test('renders download controls for direct WebM video and direct audio with native labels and incremental updates', async () => {
  const webm = item('https://cdn.test/clip.webm', { type: 'direct', mime: 'video/webm', title: 'Clip Demo', duration: 65 });
  const mp3 = item('https://cdn.test/song.mp3', { type: 'direct', mime: 'audio/mpeg', title: 'Podcast Episode', duration: 125 });
  const opus = item('https://cdn.test/voice.opus', { type: 'direct', mime: 'audio/opus' });
  const audioHls = item('https://cdn.test/audio.m3u8', { protected: false, variants: [{ id: 'a1', kind: 'audio', url: 'https://cdn.test/a1.m3u8' }] });
  const { target } = render([webm, mp3, opus, audioHls], 'Media Page');
  const tab: TabState = {
    id: 7, epoch: 1, url: 'https://page.test/media', title: 'Media Page',
    documents: { 0: 'doc-a' },
    media: Object.fromEntries([webm, mp3, opus, audioHls].map(m => [m.id, m])),
    updatedAt: 2_000, dropped: 0, errors: [],
  };
  const requests: DownloadStartRequest[] = [];
  let jobs: DownloadJob[] = [];
  const makeOptions = (list: DownloadJob[]) => ({
    jobs: list,
    start: async (req: DownloadStartRequest) => {
      requests.push(req);
      const output = req.mediaId === webm.id ? 'webm' as const : req.mediaId === mp3.id ? 'mp3' as const : 'opus' as const;
      const created: DownloadJob = {
        version: 1, id: `job-${requests.length}`, requestId: req.requestId, phase: 'processing',
        createdAt: requests.length, updatedAt: requests.length,
        selection: {
          tabId: 7, epoch: 1, mediaId: req.mediaId, instance: 0, pageUrl: tab.url, frameId: 0, documentId: 'doc-a',
          sourceUrl: req.mediaId, videoUrl: req.mediaId, direct: { bytes: 5000 },
          filename: req.filename ?? `file.${output}`, output,
        },
        progress: { phase: 'finalizing', inputBytes: 5000, outputBytes: 5000 },
      };
      jobs = [...jobs, created];
      return { ok: true as const, job: created };
    },
  });

  renderSnapshot(target, { tab, revision: 1 }, () => {}, makeOptions([]));

  const videoCard = target.querySelector<HTMLElement>(`.primary-media article[data-source-key="${webm.id}"]`)!;
  assert.ok(videoCard.querySelector('.preview'), 'video card keeps preview tile');
  assert.match(videoCard.querySelector('.media-metadata')!.textContent!, /WEBM/);
  assert.equal(videoCard.querySelector('.output')?.textContent, 'Output: WEBM · Original file');
  assert.equal(videoCard.querySelector<HTMLInputElement>('input')?.value, 'Clip Demo.webm');

  const mp3Card = target.querySelector<HTMLElement>(`.audio-media article[data-source-key="${mp3.id}"]`)!;
  assert.equal(mp3Card.querySelector('.preview'), null, 'audio card must not render a video preview tile');
  assert.match(mp3Card.querySelector('.media-metadata')!.textContent!, /2:05 · MP3/);
  assert.equal(mp3Card.querySelector('.output')?.textContent, 'Output: MP3 · Original file');
  assert.equal(mp3Card.querySelector<HTMLInputElement>('input')?.value, 'Podcast Episode.mp3');
  assert.equal(mp3Card.querySelector<HTMLInputElement>('input')?.getAttribute('aria-label'), 'MP3 filename');

  const opusCard = target.querySelector<HTMLElement>(`.audio-media article[data-source-key="${opus.id}"]`)!;
  assert.equal(opusCard.querySelector<HTMLInputElement>('input')?.value, 'Media Page.opus');
  assert.equal(opusCard.querySelector('.output')?.textContent, 'Output: OPUS · Original file');

  const audioHlsCard = target.querySelector<HTMLElement>(`.audio-media article[data-source-key="${audioHls.id}"]`)!;
  assert.equal(audioHlsCard.querySelector('.download-start'), null);
  assert.match(audioHlsCard.querySelector('.download-unavailable')!.textContent!, /Audio-only HLS/);

  mp3Card.querySelector<HTMLButtonElement>('.download-start')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.mediaId, mp3.id);
  assert.equal(requests[0]!.filename, 'Podcast Episode.mp3');

  renderDownloads(target, tab, makeOptions(jobs));
  assert.equal(target.querySelector(`.audio-media article[data-source-key="${mp3.id}"]`), mp3Card, 'incremental renderDownloads preserves audio card DOM');
  assert.equal(mp3Card.querySelector<HTMLButtonElement>('.download-start')!.disabled, true);
  assert.equal(target.querySelector('.job-phase')?.textContent, 'Finalizing MP3');
  assert.match(target.querySelector('.job-details')!.textContent!, /Direct MP3/);
  assert.match(target.querySelector('.job-details')!.textContent!, /MP3 written: 4.9 KB/);
});

test('offers clear VOD DASH quality/download controls without per-variant URLs while disabling live and protected DASH', async () => {
  const clearDash = item('https://cdn.test/vod.mpd', {
    type: 'dash', protected: false, live: false, instance: 3, duration: 90,
    variants: [
      { id: 'dash:0', representationId: 'v720', kind: 'video', width: 1280, height: 720, bandwidth: 1_500_000 },
      { id: 'dash:1', representationId: 'v1080', kind: 'video', width: 1920, height: 1080, bandwidth: 3_000_000 },
      { id: 'dash:2', representationId: 'a0', kind: 'audio', bandwidth: 128_000 },
    ],
  });
  const liveDash = item('https://cdn.test/live.mpd', {
    type: 'dash', protected: false, live: true,
    variants: [{ id: 'dash:0', kind: 'video', height: 720 }],
  });
  const drmDash = item('https://cdn.test/drm.mpd', {
    type: 'dash', protected: true, live: false,
    variants: [{ id: 'dash:0', kind: 'video', height: 720 }],
  });
  const { document, target } = render([clearDash, liveDash, drmDash]);
  const tab: TabState = {
    id: 7, epoch: 2, url: 'https://page.test/watch', title: 'Dash Film',
    documents: { 0: 'doc-a' },
    media: { [clearDash.id]: clearDash, [liveDash.id]: liveDash, [drmDash.id]: drmDash },
    updatedAt: 2, dropped: 0, errors: [],
  };
  const requests: DownloadStartRequest[] = [];
  let jobs: DownloadJob[] = [];
  const makeOptions = (current: DownloadJob[]) => ({
    jobs: current,
    start: async (req: DownloadStartRequest) => {
      requests.push(req);
      const created: DownloadJob = {
        version: 1, id: 'job-dash-1', requestId: req.requestId, phase: 'resolving', createdAt: 10, updatedAt: 10,
        selection: {
          tabId: 7, epoch: 2, mediaId: req.mediaId, instance: 3, pageUrl: tab.url, frameId: 0, documentId: 'doc-a',
          sourceUrl: clearDash.url, videoUrl: clearDash.url, protocol: 'dash',
          requestedVariantId: req.variantId, height: 720, filename: req.filename ?? 'Dash Film.mp4', output: 'mp4',
        },
        progress: { phase: 'processing', inputBytes: 0, outputBytes: 0 },
      };
      jobs = [created];
      return { ok: true as const, job: created };
    },
  });

  renderSnapshot(target, { tab, revision: 1 }, () => {}, makeOptions([]));

  const clearCard = target.querySelector<HTMLElement>(`.primary-media article[data-source-key="${clearDash.id}"]`)!;
  const quality = clearCard.querySelector<HTMLSelectElement>('select')!;
  assert.ok(quality, 'clear VOD DASH needs a quality selector');
  assert.deepEqual([...quality.options].map(o => o.textContent), ['1080p', '720p']);
  assert.equal(clearCard.querySelector('.output')?.textContent, 'Output: MP4 · Original video and audio');
  nativeSelect(quality).value = 'dash:0';
  quality.dispatchEvent(new document.defaultView!.Event('change'));
  clearCard.querySelector<HTMLButtonElement>('.download-start')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.variantId, 'dash:0');
  assert.equal(requests[0]!.mediaId, clearDash.id);

  const liveCard = target.querySelector<HTMLElement>(`.primary-media article[data-source-key="${liveDash.id}"]`)!;
  assert.equal(liveCard.querySelector('.download-start'), null);
  assert.match(liveCard.querySelector('.download-unavailable')!.textContent!, /Live DASH/);

  const drmCard = target.querySelector<HTMLElement>(`.primary-media article[data-source-key="${drmDash.id}"]`)!;
  assert.equal(drmCard.querySelector('.download-start'), null);
  assert.match(drmCard.querySelector('.download-unavailable')!.textContent!, /Protected media/);

  renderDownloads(target, tab, makeOptions(jobs));
  assert.equal(target.querySelector('.job-phase')?.textContent, 'Resolving DASH');
  assert.match(target.querySelector('.job-details')!.textContent!, /DASH to MP4/);
});

test('formats bytes, byte pairs, bitrates and durations into compact human-readable units', () => {
  assert.equal(formatBytes(-5), '0 B');
  assert.equal(formatBytes(Number.NaN), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1_536), '1.5 KB');
  assert.equal(formatBytes(52_428_800), '50.0 MB');
  assert.equal(formatBytes(2 * 1024 ** 3), '2.00 GB');

  assert.equal(formatBytePair(18.4 * 1024 ** 2, 44 * 1024 ** 2), '18.4 / 44.0 MB');
  assert.equal(formatBytePair(2048, 4096), '2.0 / 4.0 KB');
  assert.equal(formatBytePair(1.5 * 1024 ** 3, 2 * 1024 ** 3), '1.50 / 2.00 GB');
  assert.equal(formatBytePair(512 * 1024, 2 * 1024 ** 2), '512.0 KB / 2.0 MB');
  assert.equal(formatBytePair(512, 999), '512 B / 999 B');

  assert.equal(formatBitrate(0), '0 bps');
  assert.equal(formatBitrate(800), '800 bps');
  assert.equal(formatBitrate(128_000), '128 kbps');
  assert.equal(formatBitrate(2_500_000), '2.5 Mbps');
  assert.equal(formatBitrate(1_250_000_000), '1.25 Gbps');

  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.equal(formatDuration(-1), undefined);
});

test('renders determinate byte progress for direct MP4 downloads outside job details', () => {
  const { target } = render([]);
  const total = 44 * 1024 ** 2;
  const done = Math.round(total * 0.42);
  const directJob: DownloadJob = {
    ...job('processing'),
    selection: { ...job().selection, sourceUrl: 'https://cdn.test/movie.mp4', videoUrl: 'https://cdn.test/movie.mp4', direct: { bytes: total } },
    progress: { phase: 'processing', inputBytes: done, outputBytes: done, estimatedMediaBytes: total },
  };
  renderSnapshot(target, { revision: 1 }, () => {}, { jobs: [directJob], start: async () => { throw Error('unused'); } });
  const article = target.querySelector('.download-job')!;
  const progress = article.querySelector<HTMLProgressElement>('progress')!;
  assert.ok(progress, 'direct MP4 with known size needs a progress bar');
  assert.equal(progress.max, total);
  assert.equal(progress.value, done);
  assert.equal(progress.getAttribute('aria-label'), 'Media bytes copied');
  const label = article.querySelector('.job-progress')!;
  assert.ok(label && !label.closest('.job-details'), 'compact progress label must be visible outside job details');
  assert.match(label.textContent!, /^42% · 18\.5 \/ 44\.0 MB$/);
});

test('renders indeterminate progress for active downloads with unknown total size and time', () => {
  const { target } = render([]);
  const unknownJob: DownloadJob = {
    ...job('processing'),
    selection: { ...job().selection, sourceUrl: 'https://cdn.test/stream.mp4', videoUrl: 'https://cdn.test/stream.mp4', direct: {} },
    progress: { phase: 'processing', inputBytes: 5 * 1024 ** 2, outputBytes: 5 * 1024 ** 2 },
  };
  renderSnapshot(target, { revision: 1 }, () => {}, { jobs: [unknownJob], start: async () => { throw Error('unused'); } });
  const article = target.querySelector('.download-job')!;
  const progress = article.querySelector<HTMLProgressElement>('progress')!;
  assert.ok(progress, 'active download without total size needs an indeterminate progress bar');
  assert.equal(progress.hasAttribute('value'), false);
  assert.equal(progress.getAttribute('aria-label'), 'Download progress');
  const label = article.querySelector('.job-progress')!;
  assert.ok(label && !label.closest('.job-details'));
  assert.equal(label.textContent, '5.0 MB downloaded');
});

test('renders compact duration progress label for HLS downloads outside job details', () => {
  const { target } = render([]);
  const hlsJob = job('processing');
  hlsJob.progress = { phase: 'processing', inputBytes: 1024, outputBytes: 1024, seconds: 30, duration: 120 };
  renderSnapshot(target, { revision: 1 }, () => {}, { jobs: [hlsJob], start: async () => { throw Error('unused'); } });
  const article = target.querySelector('.download-job')!;
  const progress = article.querySelector<HTMLProgressElement>('progress')!;
  assert.equal(progress.max, 120);
  assert.equal(progress.value, 30);
  const label = article.querySelector('.job-progress')!;
  assert.ok(label && !label.closest('.job-details'));
  assert.equal(label.textContent, '25% · 0:30 / 2:00');
});

test('displays readable MB and Mbps units in source details and quality selector', () => {
  const direct = item('https://cdn.test/clip.mp4', { type: 'direct', bytes: 52_428_800, mime: 'video/mp4' });
  const hls = item('https://cdn.test/master.m3u8', {
    protected: false,
    variants: [
      { id: 'v1', kind: 'video', bandwidth: 2_500_000, url: 'https://cdn.test/high.m3u8' },
      { id: 'v2', kind: 'video', bandwidth: 850_000, url: 'https://cdn.test/low.m3u8' },
    ],
  });
  const { target } = render([direct, hls]);
  const tab: TabState = {
    id: 7, epoch: 1, url: 'https://page.test/', title: 'Demo', documents: { 0: 'doc-a' },
    media: { [direct.id]: direct, [hls.id]: hls }, updatedAt: 2, dropped: 0, errors: [],
  };
  renderSnapshot(target, { tab, revision: 2 }, () => {}, { jobs: [], start: async () => { throw Error('unused'); } });
  const directDetails = target.querySelector(`[data-source-key="${direct.id}"] .source-details`)!.textContent!;
  assert.match(directDetails, /50\.0 MB/);
  assert.match(directDetails, /Observed response bytes: 50\.0 MB/);
  const hlsCard = target.querySelector(`[data-source-key="${hls.id}"]`)!;
  const options = [...hlsCard.querySelectorAll('select option')].map(o => o.textContent);
  assert.deepEqual(options, ['2.5 Mbps', '850 kbps']);
  assert.match(hlsCard.querySelector('.source-details')!.textContent!, /2\.5 Mbps/);
});

test('Show in folder button renders only on completed downloads with a browserDownloadId, stays reusable, and shows inline errors', async () => {
  const { target } = render([]);
  const completed: DownloadJob = { ...job('complete'), id: 'job-done', browserDownloadId: 99 };
  const withoutId: DownloadJob = { ...job('complete'), id: 'job-no-id' };
  const activeJob: DownloadJob = { ...job('processing'), id: 'job-active', browserDownloadId: 100 };
  const shown: string[] = [];
  let mode: 'ok' | 'error' | 'reject' = 'ok';
  const options = {
    jobs: [completed, withoutId, activeJob],
    start: async () => { throw Error('unused'); },
    show: async (jobId: string) => {
      shown.push(jobId);
      if (mode === 'reject') throw Error('IPC failed');
      if (mode === 'error') return { ok: false as const, error: { code: 'download-file-unavailable', message: 'The saved file is no longer available in Chrome downloads.' } };
      return { ok: true as const };
    },
  };
  renderSnapshot(target, { revision: 1 }, () => {}, options);

  assert.equal(target.querySelector('[data-job-id="job-no-id"] .download-show'), null);
  assert.equal(target.querySelector('[data-job-id="job-active"] .download-show'), null);

  const button = () => target.querySelector<HTMLButtonElement>('[data-job-id="job-done"] .download-show')!;
  assert.ok(button());
  assert.equal(button().textContent, 'Show in folder');
  assert.equal(button().disabled, false);

  button().click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(shown, ['job-done']);
  assert.equal(button().disabled, false, 'Show in folder remains clickable after succeeding');
  assert.equal(button().textContent, 'Show in folder');

  button().click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(shown, ['job-done', 'job-done']);

  mode = 'error';
  button().click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(target.querySelector('[data-job-id="job-done"] .error')!.textContent!, /download-file-unavailable: The saved file is no longer available/);
  assert.equal(button().disabled, false);

  mode = 'reject';
  button().click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(target.querySelector('[data-job-id="job-done"] .error')!.textContent!, /Could not open the downloaded file in its folder\./);
  assert.equal(button().disabled, false);
});

test('starting a download auto-expands Downloads for both first and subsequent jobs without overriding manual collapse', async () => {
  const { source, tab, record } = repeatSource();
  // Case 1: 0 -> 1 job
  {
    const { target } = render([source]);
    const options = {
      jobs: [] as DownloadJob[],
      start: async (req: DownloadStartRequest) => {
        const queued = record(req.requestId, 'queued');
        options.jobs = [queued];
        return { ok: true as const, job: queued };
      },
    };
    const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
    refresh();
    assert.equal(target.querySelector('.download-jobs'), null);
    target.querySelector<HTMLButtonElement>('.download-start')!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    const drawer = target.querySelector<HTMLDetailsElement>('.download-jobs')!;
    assert.ok(drawer);
    assert.equal(drawer.hasAttribute('open'), true);
    assert.equal(drawer.open, true);
    // User manually collapses Downloads; subsequent refreshes must keep it closed.
    drawer.open = false;
    drawer.removeAttribute('open');
    refresh();
    const afterCollapse = target.querySelector<HTMLDetailsElement>('.download-jobs')!;
    assert.equal(afterCollapse.hasAttribute('open'), false);
    assert.equal(!!afterCollapse.open, false);
  }

  // Case 2: jobs already exist and drawer is collapsed
  {
    const { target } = render([source]);
    const earlier = job('complete');
    const options = {
      jobs: [earlier] as DownloadJob[],
      start: async (req: DownloadStartRequest) => {
        const queued = record(req.requestId, 'queued');
        options.jobs = [earlier, queued];
        return { ok: true as const, job: queued };
      },
    };
    const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
    refresh();
    assert.equal(target.querySelector('.download-jobs')!.hasAttribute('open'), false);
    target.querySelector<HTMLButtonElement>('.download-start')!.click();
    // Expanded immediately on the click redraw while pending.
    assert.equal(target.querySelector<HTMLDetailsElement>('.download-jobs')!.open, true);
    assert.equal(target.querySelector('.download-jobs')!.hasAttribute('open'), true);
    await new Promise(resolve => setTimeout(resolve, 0));
    const drawer = target.querySelector<HTMLDetailsElement>('.download-jobs')!;
    assert.equal(drawer.open, true);
    drawer.open = false;
    drawer.removeAttribute('open');
    refresh();
    assert.equal(!!target.querySelector<HTMLDetailsElement>('.download-jobs')!.open, false);
  }

  // Case 3: failed start when jobs was empty does not leave a stale pending expand flag
  {
    const { target } = render([source]);
    const options = {
      jobs: [] as DownloadJob[],
      start: async () => ({ ok: false as const, error: { code: 'rejected', message: 'Failed to start' } }),
    };
    const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
    refresh();
    target.querySelector<HTMLButtonElement>('.download-start')!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    options.jobs = [job('complete')];
    refresh();
    assert.equal(target.querySelector('.download-jobs')!.hasAttribute('open'), false);
  }
});

test('pressing Enter in the Rename input closes Rename and starts download only when enabled', async () => {
  const { source, tab, record } = repeatSource();
  const { document, target } = render([source]);
  const requests: DownloadStartRequest[] = [];
  const options = {
    jobs: [] as DownloadJob[],
    start: async (req: DownloadStartRequest) => {
      requests.push(req);
      const queued = record(req.requestId, 'queued');
      options.jobs = [queued];
      return { ok: true as const, job: queued };
    },
  };
  const refresh = () => renderSnapshot(target, { tab, revision: 1 }, () => {}, options);
  refresh();

  // Disabled button (whitespace-only filename): Enter closes Rename without starting.
  const renameBefore = target.querySelector<HTMLDetailsElement>('.rename')!;
  renameBefore.open = true;
  renameBefore.setAttribute('open', '');
  const inputBefore = target.querySelector<HTMLInputElement>('.rename input')!;
  inputBefore.value = '   ';
  inputBefore.dispatchEvent(new document.defaultView!.Event('input'));
  assert.equal(target.querySelector<HTMLButtonElement>('.download-start')!.disabled, true);
  const disabledEnter = Object.assign(new document.defaultView!.Event('keydown', { cancelable: true }), { key: 'Enter' });
  inputBefore.dispatchEvent(disabledEnter);
  assert.equal(disabledEnter.defaultPrevented, true);
  assert.equal(target.querySelector('.rename')!.hasAttribute('open'), false);
  assert.equal(requests.length, 0);

  // Enabled button: Enter closes Rename and starts the download with the edited filename.
  const renameEnabled = target.querySelector<HTMLDetailsElement>('.rename')!;
  renameEnabled.open = true;
  renameEnabled.setAttribute('open', '');
  const inputEnabled = target.querySelector<HTMLInputElement>('.rename input')!;
  inputEnabled.value = 'Custom Name.mp4';
  inputEnabled.dispatchEvent(new document.defaultView!.Event('input'));
  assert.equal(target.querySelector<HTMLButtonElement>('.download-start')!.disabled, false);
  const enabledEnter = Object.assign(new document.defaultView!.Event('keydown', { cancelable: true }), { key: 'Enter' });
  inputEnabled.dispatchEvent(enabledEnter);
  assert.equal(enabledEnter.defaultPrevented, true);
  assert.equal(target.querySelector('.rename')!.hasAttribute('open'), false);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.filename, 'Custom Name.mp4');
  assert.equal(target.querySelector('.rename')!.hasAttribute('open'), false);
});
