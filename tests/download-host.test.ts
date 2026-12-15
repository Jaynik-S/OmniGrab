import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserDownloadAdapter, createOffscreenManager } from '../src/downloads/browser-adapter.ts';
test('concurrent host creation shares one Chrome-120 getContexts/createDocument operation',async()=>{
 let creates=0, exists=false;const manager=createOffscreenManager({contexts:async()=>exists,create:async()=>{creates++;await new Promise(r=>setTimeout(r,5));exists=true;}});
 await Promise.all([manager.ensure(),manager.ensure(),manager.ensure()]);assert.equal(creates,1);await manager.ensure();assert.equal(creates,1);
});
test('host creation failure resets gate for a later retry',async()=>{
 let creates=0;const manager=createOffscreenManager({contexts:async()=>false,create:async()=>{if(++creates===1)throw Error('no');}});
 await assert.rejects(manager.ensure());await manager.ensure();assert.equal(creates,2);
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
