import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloadCoordinator, trustedPopup } from '../src/downloads/coordinator.ts';
import { DownloadStore } from '../src/downloads/store.ts';
import type { DownloadJob, DownloadSelection, DownloadState } from '../src/downloads/model.ts';
import type { DownloadHost, HostStatus } from '../src/downloads/host-protocol.ts';
const selection: DownloadSelection = { tabId: 1, epoch: 1, mediaId: 'media', instance: 1, pageUrl: 'https://page.test/', frameId: 2, documentId: 'doc', sourceUrl: 'https://media.test/master.m3u8', videoUrl: 'https://media.test/video.m3u8', filename: 'file.mp4', output: 'mp4' };
const request = (n = 1) => ({ requestId: 'request' + n, tabId: 1, epoch: 1, mediaId: 'media' + n, instance: 1 });
function fixture(initial?: DownloadState, restoreDelay = 0, scheduleRecovery?: (delayMs: number) => void | Promise<void>) {
 let durable = initial, fail = false, savingFailure = false, id = 0, valid = true, settled = true, holdCancel = false, failSearch = false;
 let notify: (() => void) | undefined;
 const saves: string[] = [], starts: string[] = [], downloads: Array<{ id: number; url: string; state: 'in_progress' | 'complete' | 'interrupted' }> = [];
 const hosts = new Map<string, HostStatus>();
 const epochs = new Map<number, number>();
 const store = new DownloadStore({ load: async () => {if(restoreDelay)await new Promise(r=>setTimeout(r,restoreDelay));return durable;}, save: async s => { if(fail || savingFailure && s.jobs.some(j=>j.phase==='saving')) throw Error('disk'); durable = structuredClone(s); saves.push(s.jobs.map(j => j.phase).join(','));notify?.(); } });
 const host: DownloadHost = { status: async () => [...hosts.values()], prepare: async (j: DownloadJob) => { assert.ok(durable?.jobs.find(x => x.id === j.id)?.attachment); starts.push(j.id); hosts.set(j.id,{jobId:j.id,phase:'resolving',started:true}); return {type:'download-attach' as const,jobId:j.id,capability:j.attachment!.capability,selection:j.selection,expiresAt:Date.now()+10000}; }, run: async () => {}, cancel: async () => {}, release: async (j: DownloadJob) => {hosts.delete(j.id);}, confirm: async () => {}, sweep: async () => {} };
 const deps = { store, scheduleRecovery, select: async (r: ReturnType<typeof request>) => ({ ...selection, epoch: r.epoch, mediaId: r.mediaId, sourceUrl: selection.sourceUrl + '?id=' + r.mediaId }), validate: async () => valid, currentEpoch: async (tabId: number) => epochs.get(tabId),
 host,
 attach: async () => {}, detach: async () => settled,
 browser: { save: async (j: DownloadJob) => { assert.ok(durable?.jobs.find(x=>x.id===j.id)?.saveIntent); const item={id:++id,url:j.saveIntent!.objectUrl,state:'in_progress' as const};downloads.push(item);return item.id; }, search: async (j: DownloadJob) => {if(failSearch)throw Error('search failed');return downloads.filter(d=> j.browserDownloadId !== undefined ? d.id===j.browserDownloadId : d.url===j.saveIntent?.objectUrl);}, cancel: async (n:number) => { const d=downloads.find(d=>d.id===n);if(d&&!holdCancel)d.state='interrupted'; } }, uuid: () => 'job'+(++id), capability: () => 'a'.repeat(64), now: Date.now };
 const create = () => createDownloadCoordinator(deps); const coordinator = create();
 return { coordinator, create, store, hosts, downloads, starts, saves, deps, onSave:(callback:()=>void)=>{notify=callback;}, fail: () => {fail=true;}, failSaving:()=>{savingFailure=true;}, recover: () => {fail=false;savingFailure=false;}, stale:()=>{valid=false;}, unsettled:()=>{settled=false;}, settled:()=>{settled=true;}, refreshed:(tabId=1, epoch=2)=>{epochs.set(tabId,epoch);},holdCancel:()=>{holdCancel=true;},failSearch:()=>{failSearch=true;}, ready(id:string) { hosts.set(id,{jobId:id,phase:'ready-to-save',started:true,tempFile:id+'.mp4',objectUrl:'blob:chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/'+id}); } };
}
test('durable start is idempotent and admits one active plus two queued', async()=>{
 const f=fixture(); const a=await f.coordinator.start(request()); assert.equal(a.ok,true); await f.coordinator.reconcile();
 const duplicate=await f.coordinator.start(request());assert.equal(duplicate.ok,true);if(duplicate.ok&&a.ok)assert.equal(duplicate.job.id,a.job.id);
 await f.coordinator.start(request(2));await f.coordinator.start(request(3));const full=await f.coordinator.start(request(4));assert.equal(full.ok,false);
 assert.equal(f.starts.length,1);assert.deepEqual((await f.store.read()).jobs.map(j=>j.phase),['resolving','queued','queued']);
});
test('failed durable start has no host side effect and stale validation rejects',async()=>{
 const f=fixture();f.fail();assert.equal((await f.coordinator.start(request())).ok,false);assert.equal(f.starts.length,0);
 const g=fixture();g.stale();assert.equal((await g.coordinator.start(request())).ok,false);assert.equal((await g.store.read()).jobs.length,0);
});
test('mux readiness is not completion; only actual browser completion finishes and releases',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;f.ready(j.id);await f.coordinator.reconcile();
 assert.equal((await f.store.read()).jobs[0]!.phase,'saving');assert.equal(f.downloads.length,1);assert.equal(f.hosts.size,1);
 f.downloads[0]!.state='complete';await f.coordinator.reconcile();assert.equal((await f.store.read()).jobs[0]!.phase,'complete');assert.equal(f.hosts.size,0);
});
test('restart adopts live host without restarting and missing host interrupts',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();await f.create().reconcile();assert.equal(f.starts.length,1);
 f.hosts.clear();await f.create().reconcile();assert.equal((await f.store.read()).jobs[0]!.phase,'interrupted');assert.equal(f.starts.length,1);
});
test('persisted intent recovers pre-ID completion even when host is lost, without another save',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;f.ready(j.id);await f.coordinator.reconcile();
 await f.store.dispatch(s=>{delete s.jobs[0]!.browserDownloadId;s.jobs[0]!.phase='ready-to-save';return s;});f.hosts.clear();f.downloads[0]!.state='complete';
 await f.create().reconcile();assert.equal((await f.store.read()).jobs[0]!.phase,'complete');assert.equal(f.downloads.length,1);
});
test('uncertain save intent without matching transfer never replays',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;f.ready(j.id);await f.coordinator.reconcile();f.downloads.length=0;
 await f.store.dispatch(s=>{delete s.jobs[0]!.browserDownloadId;s.jobs[0]!.phase='ready-to-save';return s;});await f.create().reconcile();assert.equal((await f.store.read()).jobs[0]!.phase,'interrupted');assert.equal(f.downloads.length,0);
});
test('cancel and retry cannot bypass unknown physical attachment settlement',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();await f.coordinator.start(request(2));const j=(await f.store.read()).jobs[0]!;f.unsettled();
 assert.equal((await f.coordinator.cancel(j.id)).ok,false);await f.coordinator.reconcile();assert.equal(f.starts.length,1);assert.ok((await f.store.read()).jobs[0]!.attachment);
});
test('browser interruption is terminal and cleanup follows cancellation',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;f.ready(j.id);await f.coordinator.reconcile();
 f.downloads[0]!.state='interrupted';await f.coordinator.reconcile();assert.equal((await f.store.read()).jobs[0]!.phase,'interrupted');assert.equal(f.hosts.size,0);
});
test('popup authority rejects content, foreign extension and other extension pages',()=>{
 const id='a'.repeat(32),url=`chrome-extension://${id}/popup/index.html`;
 assert.equal(trustedPopup({id,url},id,url),true);for(const sender of [{id,url,tab:{id:1}},{id:'b',url},{id,url:url+'?x'},{id,url:url.replace('popup/index','offscreen')}])assert.equal(trustedPopup(sender as chrome.runtime.MessageSender,id,url),false);
});
test('ID persistence failure leaves exact durable intent and restart recovers browser completion',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;f.ready(j.id);f.failSaving();
 const failed=await f.coordinator.reconcile();assert.equal(failed.ok,false);assert.equal(f.downloads.length,1);assert.equal((await f.store.read()).jobs[0]!.browserDownloadId,undefined);assert.ok((await f.store.read()).jobs[0]!.saveIntent);
 f.downloads[0]!.state='complete';f.recover();await f.coordinator.reconcile();assert.equal((await f.store.read()).jobs[0]!.phase,'complete');assert.equal(f.downloads.length,1);
});
test('retry refuses an uncertain prior external save while resources remain retained',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;f.ready(j.id);await f.coordinator.reconcile();f.downloads.length=0;await f.coordinator.reconcile();
 const retry=await f.coordinator.retry(j.id,'fresh-request');assert.equal(retry.ok,false);assert.equal(f.downloads.length,0);assert.equal((await f.store.read()).jobs.length,1);
});
test('snapshot reports reconciliation failure and cancellation waits for browser settlement',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;f.ready(j.id);await f.coordinator.reconcile();f.holdCancel();
 const canceled=await f.coordinator.cancel(j.id);assert.equal(canceled.ok,false);assert.equal((await f.store.read()).jobs[0]!.phase,'saving');assert.equal(f.hosts.size,1);
 f.failSearch();const snapshot=await f.coordinator.snapshot();assert.equal(snapshot.ok,false);assert.ok(snapshot.error);
});
test('corrupt asynchronous restore blocks writes and host cleanup before any new start',async()=>{
 const f=fixture({version:2,jobs:[]} as unknown as DownloadState, 20);const start=await f.coordinator.start(request());assert.equal(start.ok,false);assert.equal(f.starts.length,0);assert.equal(f.saves.length,0);const snapshot=await f.coordinator.snapshot();assert.equal(snapshot.ok,false);
});
test('an unobserved save side effect retains its blob until exact browser settlement',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;f.ready(j.id);await f.coordinator.reconcile();const browser=f.downloads.pop()!;
 await f.coordinator.reconcile();const uncertain=(await f.store.read()).jobs[0]!;assert.equal(uncertain.phase,'interrupted');assert.ok(uncertain.attachment);assert.ok(uncertain.tempFile);assert.equal(f.hosts.size,1);
 assert.equal((await f.coordinator.cancel(j.id)).ok,false);await f.coordinator.start(request(2));await f.coordinator.reconcile();assert.equal(f.starts.length,1);
 browser.state='complete';f.downloads.push(browser);await f.coordinator.reconcile();assert.equal((await f.store.read()).jobs[0]!.phase,'complete');assert.equal((await f.store.read()).jobs[0]!.attachment,undefined);
});
test('identical processing snapshots do not write or trigger storage-notification refresh loops',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;
 f.hosts.set(j.id,{jobId:j.id,phase:'processing',started:true,progress:{phase:'processing',inputBytes:123,outputBytes:0}});
 let notifications=0;f.onSave(()=>{if(++notifications<5)void f.coordinator.snapshot();});const writes=f.saves.length;
 await f.coordinator.snapshot();for(let i=0;i<6;i++)await new Promise(r=>setImmediate(r));
 assert.equal(notifications,1);assert.equal(f.saves.length,writes+1);
 const updatedAt=(await f.store.read()).jobs[0]!.updatedAt;await f.coordinator.snapshot();await f.coordinator.snapshot();assert.equal(f.saves.length,writes+1);assert.equal((await f.store.read()).jobs[0]!.updatedAt,updatedAt);
});
test('restart interrupts a prepared but unstarted host and settles before any replacement',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;
 f.hosts.set(j.id,{jobId:j.id,phase:'resolving',started:false} as HostStatus);
 await f.create().reconcile();const recovered=(await f.store.read()).jobs[0]!;assert.equal(recovered.phase,'interrupted');assert.equal(recovered.failure?.code,'download-bootstrap-interrupted');assert.equal(recovered.attachment,undefined);assert.equal(f.hosts.size,0);assert.equal(f.starts.length,1);
});
test('restart retains a started failed hosts unknown physical authority until the old document is settled',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;
 f.hosts.set(j.id,{jobId:j.id,phase:'failed',started:true,error:'download-worker-lost'});f.unsettled();await f.create().reconcile();const recovered=(await f.store.read()).jobs[0]!;
 assert.equal(recovered.phase,'interrupted');assert.ok(recovered.attachment);assert.equal(recovered.failure?.code,'download-worker-lost');await f.coordinator.start(request(2));await f.coordinator.reconcile();assert.equal(f.starts.length,1);
});

test('quota failure is durable and actionable after physical cleanup, with no browser save', async () => {
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const j=(await f.store.read()).jobs[0]!;
 f.hosts.set(j.id,{jobId:j.id,phase:'failed',started:true,error:'download-storage-quota-exceeded'});
 await f.coordinator.reconcile();const failed=(await f.store.read()).jobs[0]!;
 assert.equal(failed.phase,'failed');assert.equal(failed.failure?.code,'download-storage-quota-exceeded');assert.match(failed.failure!.message,/Free space and retry/);
 assert.equal(failed.failure?.stage,'storage');
 assert.equal(failed.attachment,undefined);assert.equal(failed.tempFile,undefined);assert.equal(f.downloads.length,0);
});

test('failure and final progress commit together even if the last processing update was never polled',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();
 const id=f.starts[0];
 const progress={phase:'processing' as const,inputBytes:12345,outputBytes:9876,seconds:6,duration:10,estimatedMediaBytes:21000};
 f.hosts.set(id,{jobId:id,phase:'failed',started:true,error:'download-media-http-410',stage:'media',progress});
 const result=await f.create().reconcile();
 assert.equal(result.ok,true);
 const failed=result.jobs[0];
 assert.equal(failed.id,id);
 assert.equal(failed.phase,'failed');
 assert.deepEqual(failed.progress,progress);
 assert.equal(failed.failure?.stage,'media');
 assert.equal(failed.failure?.httpStatus,410);
 assert.match(failed.failure!.message,/HTTP 410/);
 assert.equal(failed.tempFile,undefined);
 const restored=fixture(await f.store.read());assert.deepEqual((await restored.store.read()).jobs[0],failed);
});

test('playlist transport failures retain their stage and arbitrary host errors are redacted before persistence',async()=>{
 for (const error of ['download-timeout','request failed: https://media.test/master.m3u8?private']) {
  const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();
  const id=f.starts[0];
  f.hosts.set(id,{jobId:id,phase:'failed',started:true,error,stage:'playlist'});
  const result=await f.coordinator.reconcile();assert.equal(result.ok,true);
  const failure=result.jobs[0].failure!;
  assert.equal(failure.stage,'playlist');
  assert.equal(failure.code,error==='download-timeout'?error:'download-processing-failed');
  assert.doesNotMatch(JSON.stringify(failure),/private|https:/);
 }
});

function historyJob(id: string, phase: DownloadJob['phase'], overrides: Partial<DownloadSelection> = {}): DownloadJob {
 return {version:1,id,requestId:id,selection:{...selection,...overrides},phase,createdAt:1,updatedAt:1,
  progress:{phase:'processing',inputBytes:0,outputBytes:0}};
}

test('page refresh removes only that pages old failures, preserving current failures, other tabs, saved files and active jobs',async()=>{
 const oldFailed=historyJob('old-failed','failed');
 const oldInterrupted=historyJob('old-interrupted','interrupted');
 const currentFailed=historyJob('current-failed','failed',{epoch:2});
 const otherFailed=historyJob('other-failed','failed',{tabId:2});
 const saved=historyJob('saved','complete');
 const canceled=historyJob('canceled','canceled');
 const running=historyJob('running','processing');
 const f=fixture({version:1,jobs:[oldFailed,oldInterrupted,currentFailed,otherFailed,saved,canceled,running]});
 f.hosts.set('running',{jobId:'running',phase:'processing',started:true});
 f.refreshed();
 const result=await f.coordinator.snapshot();
 assert.equal(result.ok,true);
 assert.deepEqual(result.jobs.map(j=>j.id),['current-failed','other-failed','saved','canceled','running']);
 assert.equal(result.jobs.at(-1)!.phase,'processing');
 assert.deepEqual((await f.store.read()).jobs,result.jobs,'reset is persisted, not merely hidden in the popup');
});

test('refresh settles an old failed attachment before removing it and allows a fresh download attempt',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();
 const old=(await f.store.read()).jobs[0]!;
 f.unsettled();f.refreshed();
 f.hosts.set(old.id,{jobId:old.id,phase:'failed',started:true,error:'download-processing-failed'});
 await f.coordinator.reconcile();
 const held=(await f.store.read()).jobs[0]!;
 assert.equal(held.phase,'failed');assert.ok(held.attachment);assert.ok(held.tempFile);
 assert.equal(f.hosts.size,1,'an unacknowledged attachment still owns its resources');
 f.settled();
 await f.coordinator.reconcile();
 assert.deepEqual((await f.store.read()).jobs,[]);
 assert.equal(f.hosts.size,0);
 const fresh=await f.coordinator.start({...request(2),epoch:2});
 assert.equal(fresh.ok,true);if(!fresh.ok)throw Error('fresh start rejected');
 await f.coordinator.reconcile();
 assert.notEqual(fresh.job.id,old.id);
 assert.equal((await f.store.read()).jobs[0]!.phase,'resolving');
 assert.equal(f.starts.length,2);
});

test('an old attempt failing after refresh is removed after cleanup, including after coordinator recreation',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();
 const old=(await f.store.read()).jobs[0]!;f.refreshed();
 await f.coordinator.reconcile();assert.equal((await f.store.read()).jobs[0]!.phase,'resolving');
 f.hosts.set(old.id,{jobId:old.id,phase:'failed',started:true,error:'download-processing-failed'});
 await f.create().reconcile();
 assert.deepEqual((await f.store.read()).jobs,[]);assert.equal(f.hosts.size,0);
 assert.equal(f.downloads.length,0);
});

test('refresh retains uncertain browser saves while removing unrelated settled failures',async()=>{
 const uncertain=historyJob('uncertain','interrupted');
 uncertain.saveIntent={objectUrl:'blob:chrome-extension://'+'a'.repeat(32)+'/uncertain',attemptedAt:1};
 uncertain.failure={code:'download-save-uncertain',message:'Chrome save outcome is unknown.'};
 const f=fixture({version:1,jobs:[uncertain,historyJob('settled','failed')]});f.refreshed();
 const result=await f.coordinator.snapshot();
 assert.equal(result.ok,true);assert.deepEqual(result.jobs.map(j=>j.id),['uncertain']);
 assert.ok(result.jobs[0]!.saveIntent);assert.equal(f.downloads.length,0);
});


test('a settled bootstrap failure immediately advances the next queued job without a snapshot',async()=>{
 const f=fixture({version:1,jobs:[historyJob('first','queued',{sourceUrl:'https://media.test/first.m3u8'}),historyJob('second','queued')]});
 const prepare=f.deps.host.prepare;let fail=true;
 f.deps.host.prepare=async job=>{if(fail){fail=false;throw Error('one-off host prepare failure');}return prepare(job);};
 const result=await f.coordinator.reconcile();
 assert.equal(result.ok,true);
 assert.deepEqual(result.jobs.map(job=>job.phase),['failed','resolving']);
 assert.equal(result.jobs[0]!.attachment,undefined);assert.equal(result.jobs[0]!.tempFile,undefined);
 assert.deepEqual(f.starts,['second']);assert.equal(f.downloads.length,0);
});

for(const boundary of ['cancel','release'] as const)test(`a scheduled recovery advances the queue after a one-off ${boundary} failure`,async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
 const first=historyJob('first','processing',{sourceUrl:'https://media.test/first.m3u8'});
 first.tempFile='first.mp4';first.attachment={jobId:'first',capability:'a'.repeat(64),tabId:1,frameId:2,documentId:'doc'};
 let timer:ReturnType<typeof setTimeout>|undefined,wake:Promise<unknown>|undefined;const delays:number[]=[];
 const f=fixture({version:1,jobs:[first,historyJob('second','queued')]},0,delay=>{
  delays.push(delay);clearTimeout(timer);timer=delay?setTimeout(()=>{wake=f.coordinator.reconcile();},delay):undefined;
 });
 t.after(()=>clearTimeout(timer));
 f.hosts.set('first',{jobId:'first',phase:'failed',started:true,error:'download-processing-failed'});
 let fail=true;
 if(boundary==='cancel') {
  f.deps.host.cancel=async()=>{if(fail){fail=false;throw Error('one-off host cancel failure');}};
 }else {
  const release=f.deps.host.release;
  f.deps.host.release=async job=>{if(fail){fail=false;f.hosts.delete('first');throw Error('one-off OPFS removal failure');}await release(job);};
 }
 const failed=await f.coordinator.reconcile();assert.equal(failed.ok,false);
 assert.deepEqual((await f.store.read()).jobs.map(job=>job.phase),['failed','queued']);
 assert.equal(delays.length,1,'a recovery wake is armed without another popup RPC');
 assert.ok(delays[0]!>0&&delays[0]!<=5000);
 t.mock.timers.tick(delays[0]!);await wake;
 const jobs=(await f.store.read()).jobs;
 assert.deepEqual(jobs.map(job=>job.phase),['failed','resolving']);
 assert.equal(jobs[0]!.attachment,undefined);assert.equal(jobs[0]!.tempFile,undefined);
 assert.deepEqual(f.starts,['second']);assert.equal(f.downloads.length,0);
});

test('recovery wakes remain bounded, do not write unchanged progress, and stop when jobs settle',async()=>{
 const delays:number[]=[];const f=fixture(undefined,0,delay=>{delays.push(delay);});
 await f.coordinator.reconcile();assert.equal(delays.at(-1),0);
 await f.coordinator.start(request());await f.coordinator.reconcile();const active=(await f.store.read()).jobs[0]!;
 const writes=f.saves.length;
 for(let n=0;n<8;n++)await f.coordinator.reconcile();
 assert.equal(f.saves.length,writes);assert.ok(delays.filter(delay=>delay>0).length>=8);
 assert.ok(delays.every(delay=>delay>=0&&delay<=5000));assert.equal(delays.at(-1),5000);
 await f.coordinator.cancel(active.id);await f.coordinator.reconcile();
 assert.equal(delays.at(-1),0);assert.equal((await f.store.read()).jobs[0]!.phase,'canceled');
});

test('a recovery scheduling failure reports the error without dropping uncertain save authority',async()=>{
 const uncertain=historyJob('uncertain','interrupted');
 uncertain.saveIntent={objectUrl:'blob:chrome-extension://'+'a'.repeat(32)+'/uncertain',attemptedAt:1};
 uncertain.failure={code:'download-save-uncertain',message:'Chrome save outcome is unknown.'};
 const f=fixture({version:1,jobs:[uncertain,historyJob('second','queued')]},0,async()=>{throw Error('offscreen unavailable');});
 const result=await f.coordinator.reconcile();assert.equal(result.ok,false);
 if(result.ok)throw Error('scheduling failure was hidden');assert.equal(result.error.code,'download-recovery-schedule-failed');
 assert.deepEqual((await f.store.read()).jobs,[uncertain,historyJob('second','queued')]);
 assert.equal(f.starts.length,0);assert.equal(f.downloads.length,0);
});

test('failed metadata reconciliation still schedules a recovery wake',async()=>{
 const delays:number[]=[];const f=fixture({version:2,jobs:[]} as unknown as DownloadState,0,delay=>{delays.push(delay);});
 const result=await f.coordinator.reconcile();assert.equal(result.ok,false);
 assert.equal(delays.length,1);assert.ok(delays[0]!>0);assert.equal(f.saves.length,0);assert.equal(f.starts.length,0);
});

test('pending cleanup preserves the original failure and later settlement permits an idempotent retry',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();
 const old=(await f.store.read()).jobs[0]!;f.unsettled();
 f.hosts.set(old.id,{jobId:old.id,phase:'failed',started:true,error:'download-storage-quota-exceeded'});
 await f.coordinator.reconcile();let failed=(await f.store.read()).jobs[0]!;
 assert.equal(failed.failure?.code,'download-storage-quota-exceeded');assert.ok(failed.attachment);assert.ok(failed.tempFile);
 assert.equal((await f.coordinator.retry(old.id,'retry-same')).ok,false);
 f.settled();await f.coordinator.reconcile();failed=(await f.store.read()).jobs[0]!;
 assert.equal(failed.failure?.code,'download-storage-quota-exceeded');assert.equal(failed.attachment,undefined);assert.equal(failed.tempFile,undefined);
 const first=await f.coordinator.retry(old.id,'retry-same');const duplicate=await f.coordinator.retry(old.id,'retry-same');
 assert.equal(first.ok,true);assert.equal(duplicate.ok,true);
 if(first.ok&&duplicate.ok)assert.equal(first.job.id,duplicate.job.id);
 await f.coordinator.reconcile();assert.equal((await f.store.read()).jobs.length,2);assert.equal(f.starts.length,2);
});

for(const retained of [false,true])test(`settlement clears a legacy cleanup-pending diagnostic (resources=${retained})`,async()=>{
 const old=historyJob('legacy','canceled');old.failure={code:'download-cleanup-pending',message:'Close the original source tab to finish download cleanup.'};
 if(retained){old.tempFile='legacy.mp4';old.attachment={jobId:'legacy',capability:'a'.repeat(64),tabId:1,frameId:2,documentId:'doc'};}
 const f=fixture({version:1,jobs:[old]});await f.coordinator.reconcile();
 const recovered=(await f.store.read()).jobs[0]!;
 assert.equal(recovered.failure,undefined);assert.equal(recovered.attachment,undefined);assert.equal(recovered.tempFile,undefined);
 const first=await f.coordinator.cancel(old.id),again=await f.coordinator.cancel(old.id);
 assert.equal(first.ok,true);assert.equal(again.ok,true);assert.equal((await f.store.read()).jobs.length,1);
});

test('retry waits for a retained temporary file after attachment settlement',async()=>{
 const old=historyJob('retained','failed');old.tempFile='retained.mp4';
 const f=fixture({version:1,jobs:[old]});
 const result=await f.coordinator.retry(old.id,'retry-retained');assert.equal(result.ok,false);
 if(result.ok)throw Error('retry bypassed cleanup');assert.equal(result.error.code,'download-cleanup-pending');
 assert.equal((await f.store.read()).jobs.length,1);assert.equal(f.starts.length,0);
});

test('a prepare failure before any attach does not quarantine an untouched source document',async()=>{
 const f=fixture({version:1,jobs:[historyJob('prepare-fails','queued'),historyJob('next','queued',{sourceUrl:'https://media.test/other.m3u8'})]});
 f.unsettled();const prepare=f.deps.host.prepare;
 f.deps.host.prepare=async job=>{if(job.id==='prepare-fails')throw Error('prepare failed before attach');return prepare(job);};
 const result=await f.coordinator.reconcile();assert.equal(result.ok,true);
 assert.equal(result.jobs[0]!.phase,'failed');assert.equal(result.jobs[0]!.attachment,undefined);assert.equal(result.jobs[0]!.tempFile,undefined);
 assert.equal(result.jobs[1]!.phase,'resolving');
});

test('a positively unstarted host recovers before attach without requiring the original tab to close',async()=>{
 const f=fixture();await f.coordinator.start(request());await f.coordinator.reconcile();const old=(await f.store.read()).jobs[0]!;
 f.hosts.set(old.id,{jobId:old.id,phase:'resolving',started:false});f.unsettled();
 const result=await f.create().reconcile();assert.equal(result.ok,true);
 assert.equal(result.jobs[0]!.phase,'interrupted');assert.equal(result.jobs[0]!.attachment,undefined);assert.equal(result.jobs[0]!.tempFile,undefined);
 assert.equal(f.hosts.size,0);
});

test('clearHistory removes settled terminal downloads while preserving active and unsettled jobs',async()=>{
 const active=historyJob('active','processing');
 active.tempFile='active.mp4';active.attachment={jobId:'active',capability:'a'.repeat(64),tabId:1,frameId:2,documentId:'doc'};
 const queued=historyJob('queued','queued',{sourceUrl:'https://media.test/queued.m3u8'});
 const done=historyJob('done','complete');
 const failed=historyJob('failed','failed');
 failed.failure={code:'download-stale-selection',stage:'selection',message:'Stale source.'};
 const canceled=historyJob('canceled','canceled');
 const interrupted=historyJob('interrupted','interrupted');
 const unsettledTemp=historyJob('cleanup','failed');
 unsettledTemp.tempFile='cleanup.mp4';
 const uncertain=historyJob('uncertain','interrupted');
 uncertain.saveIntent={objectUrl:'blob:chrome-extension://'+'a'.repeat(32)+'/uncertain',attemptedAt:1};
 uncertain.failure={code:'download-save-uncertain',stage:'saving',message:'Unknown outcome.'};
 const f=fixture({version:1,jobs:[active,queued,done,failed,canceled,interrupted,unsettledTemp,uncertain]});
 const result=await f.coordinator.clearHistory();
 assert.equal(result.ok,true);
 if(!result.ok)throw Error('clearHistory failed');
 assert.deepEqual(result.clearedIds,['done','failed','canceled','interrupted']);
 assert.deepEqual(result.jobs.map(j=>j.id),['active','queued','cleanup','uncertain']);
 assert.deepEqual((await f.store.read()).jobs.map(j=>j.id),['active','queued','cleanup','uncertain']);
});

test('idle reconcile with no jobs or settled completed jobs does not sweep or spawn offscreen',async()=>{
 let sweeps=0, closes=0, offscreenExists=false;
 const completed=historyJob('done','complete');
 completed.saveIntent={objectUrl:'blob:chrome-extension://'+'a'.repeat(32)+'/done',attemptedAt:1};
 completed.browserDownloadId=42;
 const events:string[]=[];
 const f=fixture({version:1,jobs:[completed]},0,delay=>{events.push(`recovery:${delay}`);});
 f.deps.host.exists=async()=>offscreenExists;
 f.deps.host.sweep=async()=>{sweeps++;events.push('sweep');};
 f.deps.host.close=async()=>{closes++;events.push('close');};

 await f.coordinator.reconcile();
 await f.coordinator.snapshot();
 assert.equal(sweeps,0,'idle reconcile does not trigger sweep');
 assert.equal(closes,2,'settled completed job with saveIntent + browserDownloadId does not block close');
 assert.deepEqual(events,['recovery:0','close','recovery:0','close']);

 const empty=fixture(undefined,0,delay=>{events.push(`empty-recovery:${delay}`);});
 let emptySweeps=0;
 empty.deps.host.exists=async()=>false;
 empty.deps.host.sweep=async()=>{emptySweeps++;};
 await empty.coordinator.reconcile();
 await empty.coordinator.snapshot();
 assert.equal(emptySweeps,0,'empty idle reconcile does not trigger sweep');
});

test('completed, canceled, and failed downloads sweep once and close offscreen after canceling recovery',async()=>{
 for (const mode of ['complete','cancel','fail'] as const) {
  const events:string[]=[];
  let offscreenOpen=false, sweeps=0, closes=0;
  const f=fixture(undefined,0,delay=>{events.push(`recovery:${delay}`);});
  const prepare=f.deps.host.prepare;
  f.deps.host.exists=async()=>offscreenOpen;
  f.deps.host.prepare=async job=>{offscreenOpen=true;events.push('prepare');return prepare(job);};
  f.deps.host.sweep=async()=>{sweeps++;events.push('sweep');};
  f.deps.host.close=async()=>{if(offscreenOpen){closes++;offscreenOpen=false;events.push('close');}};

  await f.coordinator.start(request());
  await f.coordinator.reconcile();
  const job=(await f.store.read()).jobs[0]!;
  assert.equal(closes,0,`active job does not close offscreen (${mode})`);

  if(mode==='complete') {
   f.ready(job.id);
   await f.coordinator.reconcile();
   assert.equal(closes,0,'saving job does not close offscreen');
   f.downloads[0]!.state='complete';
   await f.coordinator.reconcile();
  } else if(mode==='cancel') {
   await f.coordinator.cancel(job.id);
   await f.coordinator.reconcile();
  } else {
   f.hosts.set(job.id,{jobId:job.id,phase:'failed',started:true,error:'download-processing-failed'});
   await f.coordinator.reconcile();
  }

  assert.equal(sweeps,1,`settled ${mode} job sweeps once`);
  assert.equal(closes,1,`settled ${mode} job closes offscreen`);
  const sweepIdx=events.indexOf('sweep');
  const cancelRecoveryIdx=events.indexOf('recovery:0',sweepIdx);
  const closeIdx=events.indexOf('close');
  assert.ok(sweepIdx>=0 && sweepIdx<cancelRecoveryIdx && cancelRecoveryIdx<closeIdx,`order is sweep -> recovery:0 -> close (${mode}): ${events.join(',')}`);

  // Subsequent idle reconciles do not sweep again.
  await f.coordinator.reconcile();
  await f.coordinator.snapshot();
  assert.equal(sweeps,1,`idle reconcile after ${mode} does not re-sweep`);
 }
});

test('pending attachment, tempFile, unsettled saveIntent, or failed recovery scheduling prevent host.close',async()=>{
 const cases: Array<{ name: string; job: DownloadJob; failRecovery?: boolean }> = [
  {
   name: 'pending attachment',
   job: Object.assign(historyJob('a','failed'), { attachment: { jobId:'a', capability:'a'.repeat(64), tabId:1, frameId:2, documentId:'doc' } }),
  },
  {
   name: 'unsettled saveIntent without browserDownloadId',
   job: Object.assign(historyJob('s','interrupted'), { saveIntent: { objectUrl:'blob:chrome-extension://'+'a'.repeat(32)+'/s', attemptedAt:1 } }),
  },
  {
   name: 'download-save-uncertain',
   job: Object.assign(historyJob('u','interrupted'), {
    saveIntent: { objectUrl:'blob:chrome-extension://'+'a'.repeat(32)+'/u', attemptedAt:1 },
    failure: { code:'download-save-uncertain', message:'Unknown outcome.' },
   }),
  },
  {
   name: 'recovery schedule failure',
   job: historyJob('r','complete'),
   failRecovery: true,
  },
 ];

 for (const c of cases) {
  let closes=0;
  const f=fixture({version:1,jobs:[c.job]},0,async()=>{if(c.failRecovery)throw Error('schedule failed');});
  if(c.name==='pending attachment')f.unsettled();
  f.deps.host.close=async()=>{closes++;};
  await f.coordinator.reconcile();
  assert.equal(closes,0,`${c.name} must not close offscreen`);
 }

 // Retained tempFile after failed release prevents host.close
 let tempCloses=0;
 const tempJob=Object.assign(historyJob('t','failed'),{tempFile:'t.mp4'});
 const tf=fixture({version:1,jobs:[tempJob]},0,()=>{});
 tf.deps.host.release=async()=>{throw Error('opfs busy');};
 tf.deps.host.close=async()=>{tempCloses++;};
 await tf.coordinator.reconcile();
 assert.equal(tempCloses,0,'retained tempFile prevents host.close');
});

test('show opens a completed download in its folder and reports missing, unavailable or failed cases', async () => {
 const shown: number[] = [];
 let behavior: 'ok' | 'missing' | 'throw' = 'ok';
 const completed = historyJob('done', 'complete');
 completed.browserDownloadId = 42;
 const noBrowserId = historyJob('done-no-id', 'complete');
 const running = historyJob('running', 'processing');
 running.browserDownloadId = 7;
 const f = fixture({ version: 1, jobs: [completed, noBrowserId, running] });
 (f.deps.browser as { show?: (id: number) => Promise<boolean> }).show = async id => {
  shown.push(id);
  if (behavior === 'throw') throw Error('chrome show failed');
  return behavior === 'ok';
 };

 const ok = await f.coordinator.show('done');
 assert.deepEqual(ok, { ok: true });
 assert.deepEqual(shown, [42]);

 behavior = 'missing';
 const unavailable = await f.coordinator.show('done');
 assert.equal(unavailable.ok, false);
 if (unavailable.ok) throw Error('expected unavailable');
 assert.equal(unavailable.error.code, 'download-file-unavailable');

 behavior = 'throw';
 const failed = await f.coordinator.show('done');
 assert.equal(failed.ok, false);
 if (failed.ok) throw Error('expected failed');
 assert.equal(failed.error.code, 'download-show-failed');

 const noId = await f.coordinator.show('done-no-id');
 assert.equal(noId.ok, false);
 if (noId.ok) throw Error('expected unavailable for missing browserDownloadId');
 assert.equal(noId.error.code, 'download-show-unavailable');

 const notComplete = await f.coordinator.show('running');
 assert.equal(notComplete.ok, false);
 if (notComplete.ok) throw Error('expected unavailable for non-complete job');
 assert.equal(notComplete.error.code, 'download-show-unavailable');

 const unknown = await f.coordinator.show('does-not-exist');
 assert.equal(unknown.ok, false);
 if (unknown.ok) throw Error('expected missing job');
 assert.equal(unknown.error.code, 'download-job-missing');
});
