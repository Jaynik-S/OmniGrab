import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

let instance=0;
async function hostFixture(t: TestContext, fetchFailure?: Error, opfsEntries: string[] = []) {
 const key=Symbol.for('offscreen-lifecycle-test');
 const saved=['chrome','Worker','navigator'].map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)] as const);
 let listener: any, connected: any, releaseAbort: (()=>void)|undefined;
 const messages: any[]=[],workers: any[]=[],removed: string[]=[];
 let blockAbort=false;
 const globals=globalThis as any;
 globals[key]={transport:()=>({expectAttachment:()=>({}),acceptPort:async()=>true,grantManifests(){},grantResources(){},fetch:async()=>{throw fetchFailure??Error('unused fetch');},
  abort:async()=>{if(blockAbort)await new Promise<void>(r=>{releaseAbort=r;});},dispose:async()=>{},confirmAttachmentStopped(){}}),
  plan:async()=>({estimatedMediaBytes:1024,resources:[]})};
 const hooks=registerHooks({load(url,context,next){
  if(url.endsWith('/src/downloads/transport.ts'))return {format:'module',shortCircuit:true,source:"export const createDownloadTransport=()=>globalThis[Symbol.for('offscreen-lifecycle-test')].transport();"};
  if(url.endsWith('/src/downloads/plan.ts'))return {format:'module',shortCircuit:true,source:"export const resolveDownloadPlan=()=>globalThis[Symbol.for('offscreen-lifecycle-test')].plan();"};
  return next(url,context);
 }});
 Object.defineProperty(globalThis,'chrome',{configurable:true,value:{runtime:{id:'test',getURL:(p:string)=>'chrome-extension://test/'+p,
  onMessage:{addListener:(f:any)=>{listener=f;}},onConnect:{addListener:(f:any)=>{connected=f;}},
  sendMessage:async(m:any)=>{messages.push(m);return {ok:true};}}}});
 Object.defineProperty(globalThis,'Worker',{configurable:true,value:class {
  onmessage:any;onerror:any;terminated=false;sent:any[]=[];
  constructor(){workers.push(this);}postMessage(m:any){this.sent.push(m);}terminate(){this.terminated=true;}
 }});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{storage:{estimate:async()=>({quota:1e9,usage:0}),
  getDirectory:async()=>({getDirectoryHandle:async()=>({
   removeEntry:async(name:string)=>{removed.push(name);},
   entries:async function*(){for(const name of opfsEntries)yield [name,{}];},
  })})}}});
 t.after(()=>{hooks.deregister();delete globals[key];for(const [name,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);}});
 await import(`../src/downloads/offscreen.ts?lifecycle=${instance++}`);
 const flush=async()=>{for(let n=0;n<40;n++)await Promise.resolve();};
 const call=(m:any)=>new Promise<any>(resolve=>listener({target:'download-host',...m},{id:'test',url:'chrome-extension://test/background.js'},resolve));
 const job={id:'job',tempFile:'job.mp4',selection:{},attachment:{jobId:'job',capability:'a'.repeat(48)}};
 async function start(){assert.equal((await call({action:'prepare',job})).ok,true);connected({disconnect(){}});await flush();await call({action:'run',jobId:'job'});await flush();assert.equal(workers.length,1);return workers[0];}
 return {start,call,flush,messages,removed,job,holdTransport:()=>{blockAbort=true;},settleTransport:()=>{releaseAbort?.();}};
}

test('a cancel deadline terminates a still-heartbeating worker while waiting for physical transport settlement',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
 const f=await hostFixture(t),worker=await f.start();f.holdTransport();
 let replied=false;const canceled=f.call({action:'cancel',jobId:'job'}).then(r=>{replied=true;return r;});await f.flush();
 for(let n=0;n<4;n++){t.mock.timers.tick(1000);worker.onmessage({data:{type:'heartbeat'}});await f.flush();}
 assert.equal(worker.terminated,false);assert.equal(replied,false);
 t.mock.timers.tick(1001);await f.flush();
 assert.equal(worker.terminated,true,'cancel ACK deadline is independent of heartbeat liveness');
 assert.equal(replied,false,'termination cannot waive physical transport settlement');
 f.settleTransport();await f.flush();assert.equal((await canceled).ok,true);
 assert.equal(worker.sent.filter((m:any)=>m.type==='cancel').length,1);
 assert.equal((await f.call({action:'release',job:f.job})).ok,true);
 assert.deepEqual((await f.call({action:'status'})).value,[]);
});

test('offscreen recovery keeps the earliest wakeup and cancels idle timers without a source tab',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});const f=await hostFixture(t);
 assert.equal((await f.call({action:'schedule-recovery',delayMs:1000})).ok,true);
 t.mock.timers.tick(500);await f.call({action:'schedule-recovery',delayMs:2000});
 t.mock.timers.tick(500);await f.flush();assert.equal(f.messages.length,1);
 assert.deepEqual(f.messages[0],{target:'download-coordinator',action:'changed'});
 await f.call({action:'schedule-recovery',delayMs:1000});await f.call({action:'schedule-recovery',delayMs:0});
 t.mock.timers.tick(5000);await f.flush();assert.equal(f.messages.length,1);
});

test('offscreen preserves a safe media failure code instead of replacing its cause with a generic processing failure',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});const f=await hostFixture(t),worker=await f.start();
 worker.onmessage({data:{type:'failed',error:'download-media-read-failed'}});await f.flush();
 const status=(await f.call({action:'status'})).value[0];assert.equal(status.phase,'failed');assert.equal(status.error,'download-media-read-failed');
 assert.equal(status.stage,'media');
 assert.equal(status.progress.estimatedMediaBytes,1024);
 await f.call({action:'release',job:f.job});
});

test('offscreen keeps the estimate across late progress and preserves the finalization failure boundary',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});const f=await hostFixture(t),worker=await f.start();
 const progress={phase:'finalizing',inputBytes:1600,outputBytes:1440,seconds:6,duration:6};
 worker.onmessage({data:{type:'progress',progress}});
 worker.onmessage({data:{type:'failed',error:'download-remux-failed'}});await f.flush();
 const status=(await f.call({action:'status'})).value[0];
 assert.equal(status.error,'download-remux-failed');
 assert.equal(status.stage,'finalizing');
 assert.deepEqual(status.progress,{...progress,estimatedMediaBytes:1024});
 await f.call({action:'release',job:f.job});
});

test('offscreen retains a more precise byte total learned during a direct transfer',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});const f=await hostFixture(t),worker=await f.start();
 const progress={phase:'processing',inputBytes:1300,outputBytes:1300,estimatedMediaBytes:1723};
 worker.onmessage({data:{type:'progress',progress}});
 worker.onmessage({data:{type:'failed',error:'download-direct-invalid'}});await f.flush();
 const status=(await f.call({action:'status'})).value[0];
 assert.deepEqual(status.progress,progress);
 await f.call({action:'release',job:f.job});
});

test('heartbeat-only zero-progress processing cannot retain the queue indefinitely',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});const f=await hostFixture(t),worker=await f.start();
 const unchanged={phase:'processing',inputBytes:0,outputBytes:0};worker.onmessage({data:{type:'progress',progress:unchanged}});
 for(let n=0;n<11;n++){t.mock.timers.tick(10_000);worker.onmessage({data:{type:'heartbeat'}});worker.onmessage({data:{type:'progress',progress:unchanged}});await f.flush();}
 assert.equal(worker.terminated,false);
 t.mock.timers.tick(10_001);await f.flush();assert.equal(worker.terminated,true);
 assert.equal((await f.call({action:'status'})).value[0].error,'download-worker-stalled');
 await f.call({action:'release',job:f.job});
});

test('offscreen retains fatal transport validation instead of relabeling it as a retryable network failure',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});const f=await hostFixture(t,Error('download-range-mismatch')),worker=await f.start();
 worker.onmessage({data:{type:'fetch',id:1,url:'https://media.test/segment',headers:[]}});await f.flush();
 assert.equal(worker.sent.find((m:any)=>m.type==='response').error,'download-range-mismatch');
 worker.onmessage({data:{type:'failed',error:'download-range-mismatch'}});await f.flush();
 assert.equal((await f.call({action:'status'})).value[0].error,'download-range-mismatch');
 await f.call({action:'release',job:f.job});
});

test('offscreen sweep removes orphaned non-MP4 temp files while preserving retained and unrelated entries',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
 const f=await hostFixture(t,undefined,['orphan-1.mp4','orphan-2.webm','orphan-3.mp3','orphan-4.m4a','keep-me.webm','notes.txt']);
 assert.equal((await f.call({action:'sweep',retained:['keep-me.webm']})).ok,true);
 assert.deepEqual(f.removed,['orphan-1.mp4','orphan-2.webm','orphan-3.mp3','orphan-4.m4a']);
});
