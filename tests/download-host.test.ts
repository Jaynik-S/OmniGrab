import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserDownloadAdapter, createOffscreenManager } from '../src/downloads/browser-adapter.ts';
import { createDownloadCoordinator } from '../src/downloads/coordinator.ts';
import { DownloadStore } from '../src/downloads/store.ts';
test('concurrent host creation shares one Chrome-120 getContexts/createDocument operation',async()=>{
 let creates=0, exists=false;const manager=createOffscreenManager({contexts:async()=>exists,create:async()=>{creates++;await new Promise(r=>setTimeout(r,5));exists=true;}});
 await Promise.all([manager.ensure(),manager.ensure(),manager.ensure()]);assert.equal(creates,1);await manager.ensure();assert.equal(creates,1);
});
test('host creation failure resets gate for a later retry',async()=>{
 let creates=0;const manager=createOffscreenManager({contexts:async()=>false,create:async()=>{if(++creates===1)throw Error('no');}});
 await assert.rejects(manager.ensure());await manager.ensure();assert.equal(creates,2);
 await manager.close();
});

test('offscreen manager close is a no-op when absent and tolerates already-closed races',async()=>{
 let exists=false, closes=0;
 const manager=createOffscreenManager({
  contexts:async()=>exists,
  create:async()=>{exists=true;},
  close:async()=>{closes++;exists=false;},
 });
 await manager.close();
 assert.equal(closes,0,'close does not call api.close when document is absent');
 await manager.ensure();
 assert.equal(exists,true);
 await manager.close();
 assert.equal(closes,1);
 assert.equal(exists,false);

 let stillOpen=false;
 const raceManager=createOffscreenManager({
  contexts:async()=>stillOpen,
  create:async()=>{stillOpen=true;},
  close:async()=>{stillOpen=false;throw Error('No current offscreen document');},
 });
 await raceManager.ensure();
 await raceManager.close();
 assert.equal(stillOpen,false,'error is ignored once contexts() confirms document is closed');

 let stuckOpen=true;
 const failingClose=createOffscreenManager({
  contexts:async()=>stuckOpen,
  create:async()=>{},
  close:async()=>{throw Error('close failed');},
 });
 await assert.rejects(failingClose.close(),/close failed/);
});

test('offscreen manager serializes concurrent ensure and close calls without racing',async()=>{
 let exists=false;
 const events:string[]=[];
 let releaseCreate!:()=>void, releaseClose!:()=>void;
 const createStarted=new Promise<void>(r=>{releaseCreate=r;});
 let finishCreate!:()=>void;
 const createGate=new Promise<void>(r=>{finishCreate=r;});
 let finishClose!:()=>void;
 const closeGate=new Promise<void>(r=>{finishClose=r;});
 let closeStarted!:()=>void;
 const onCloseStarted=new Promise<void>(r=>{closeStarted=r;});
 let createCount=0;
 const manager=createOffscreenManager({
  contexts:async()=>exists,
  create:async()=>{
   createCount++;
   events.push(`create-start-${createCount}`);
   if(createCount===1){releaseCreate();await createGate;}
   exists=true;
   events.push(`create-end-${createCount}`);
  },
  close:async()=>{
   events.push('close-start');
   closeStarted();
   await closeGate;
   exists=false;
   events.push('close-end');
  },
 });

 const ensure1=manager.ensure();
 await createStarted;
 const close1=manager.close();
 const ensure2=manager.ensure();
 finishCreate();
 await onCloseStarted;
 assert.deepEqual(events,['create-start-1','create-end-1','close-start']);
 finishClose();
 await Promise.all([ensure1,close1,ensure2]);
 assert.deepEqual(events,['create-start-1','create-end-1','close-start','close-end','create-start-2','create-end-2']);
 assert.equal(exists,true,'trailing ensure re-creates document after serialized close');
});

test('browser adapter skips offscreen creation on idle release and closes offscreen when present',async t=>{
 let offscreenOpen=false, createCalls=0, closeCalls=0;
 const sent:any[]=[];
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'chrome');
 t.after(()=>{if(descriptor)Object.defineProperty(globalThis,'chrome',descriptor);else Reflect.deleteProperty(globalThis,'chrome');});
 Object.defineProperty(globalThis,'chrome',{configurable:true,value:{
  runtime:{
   ContextType:{OFFSCREEN_DOCUMENT:'OFFSCREEN_DOCUMENT'},
   getURL:(p:string)=>'chrome-extension://fixture/'+p,
   getContexts:async()=>offscreenOpen?[{documentUrl:'chrome-extension://fixture/offscreen.html'}]:[],
   sendMessage:async(m:any)=>{sent.push(m);return {ok:true,value:[]};},
  },
  offscreen:{
   Reason:{WORKERS:'WORKERS',BLOBS:'BLOBS'},
   createDocument:async()=>{createCalls++;offscreenOpen=true;},
   closeDocument:async()=>{closeCalls++;offscreenOpen=false;},
  },
 }});
 const adapter=createBrowserDownloadAdapter(async()=>({version:1,revision:0,tabs:{}}),()=>()=>true);
 await adapter.host.release({id:'idle-job'} as import('../src/downloads/model.ts').DownloadJob);
 await adapter.host.close?.();
 assert.equal(createCalls,0,'release without tempFile and idle close do not spawn offscreen');
 assert.equal(closeCalls,0,'close does not call closeDocument when absent');
 assert.equal(sent.length,0);

 await adapter.host.release({id:'temp-job',tempFile:'temp-job.mp4'} as import('../src/downloads/model.ts').DownloadJob);
 assert.equal(createCalls,1,'release with tempFile ensures offscreen');
 assert.equal(sent.at(-1)?.action,'release');
 await adapter.host.close?.();
 assert.equal(closeCalls,1,'close calls closeDocument when offscreen exists');
 assert.equal(offscreenOpen,false);
});

test('coordinator with browser adapter never spawns offscreen on idle reconcile or snapshot',async t=>{
 let offscreenOpen=false, createCalls=0, closeCalls=0;
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'chrome');
 t.after(()=>{if(descriptor)Object.defineProperty(globalThis,'chrome',descriptor);else Reflect.deleteProperty(globalThis,'chrome');});
 const extId='a'.repeat(32);
 Object.defineProperty(globalThis,'chrome',{configurable:true,value:{
  runtime:{
   id:extId,
   ContextType:{OFFSCREEN_DOCUMENT:'OFFSCREEN_DOCUMENT'},
   getURL:(p:string)=>`chrome-extension://${extId}/`+p,
   getContexts:async()=>offscreenOpen?[{documentUrl:`chrome-extension://${extId}/offscreen.html`}]:[],
   sendMessage:async()=>{throw Error('offscreen should not be messaged while idle');},
  },
  offscreen:{
   Reason:{WORKERS:'WORKERS',BLOBS:'BLOBS'},
   createDocument:async()=>{createCalls++;offscreenOpen=true;},
   closeDocument:async()=>{closeCalls++;offscreenOpen=false;},
  },
 }});
 const completed: import('../src/downloads/model.ts').DownloadJob={
  version:1,id:'done',requestId:'req1',phase:'complete',createdAt:1,updatedAt:1,
  progress:{phase:'finalizing',inputBytes:10,outputBytes:10},
  saveIntent:{objectUrl:`blob:chrome-extension://${extId}/done`,attemptedAt:1},
  browserDownloadId:7,
  selection:{tabId:1,epoch:1,mediaId:'m1',instance:1,pageUrl:'https://page.test/',frameId:0,documentId:'doc',sourceUrl:'https://media.test/a.m3u8',videoUrl:'https://media.test/v.m3u8',filename:'a.mp4',output:'mp4'},
 };
 const adapter=createBrowserDownloadAdapter(async()=>({version:1,revision:0,tabs:{}}),()=>()=>true);
 const store=new DownloadStore({load:async()=>({version:1,jobs:[completed]}),save:async()=>{}});
 const coordinator=createDownloadCoordinator({store,...adapter});
 assert.equal((await coordinator.reconcile()).ok,true);
 assert.equal((await coordinator.snapshot()).ok,true);
 assert.equal(createCalls,0,'idle reconcile/snapshot never calls chrome.offscreen.createDocument');
 assert.equal(closeCalls,0,'idle reconcile/snapshot does not call closeDocument when absent');
});

test('detach releases a destroyed exact document but retains cached documents and lookup failures',async t=>{
 const job={id:'old-job',attachment:{jobId:'old-job',capability:'a'.repeat(64),tabId:1,frameId:2,
  documentId:'11111111-1111-4111-8111-111111111111'}} as import('../src/downloads/model.ts').DownloadJob;
 let existing: unknown=null, lookupFails=false, open=true;
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'chrome');
 t.after(()=>{if(descriptor)Object.defineProperty(globalThis,'chrome',descriptor);else Reflect.deleteProperty(globalThis,'chrome');});
 Object.defineProperty(globalThis,'chrome', {configurable:true,value:{
  runtime:{getURL:(p:string)=>'chrome-extension://fixture/'+p},
  tabs:{sendMessage:async()=>{throw Error('no receiver');},query:async()=>open?[{id:1}]:[]},
  webNavigation:{getFrame:async(details:{documentId:string})=>{
   assert.deepEqual(details,{documentId:job.attachment!.documentId});
   if(lookupFails)throw Error('lookup failed');return existing;
  }},
 }});
 const adapter=createBrowserDownloadAdapter(async()=>({version:1,revision:0,tabs:{}}),()=>()=>true);
 assert.equal(await adapter.detach(job),true,'exact missing document is destroyed even while its tab stays open');
 existing={documentId:job.attachment!.documentId,documentLifecycle:'cached'};
 assert.equal(await adapter.detach(job),false,'cached old document may still own physical requests');
 lookupFails=true;
 assert.equal(await adapter.detach(job),false,'an API error is not destruction proof');
 open=false;
 assert.equal(await adapter.detach(job),true,'positive closed-tab inventory remains sufficient');
});
