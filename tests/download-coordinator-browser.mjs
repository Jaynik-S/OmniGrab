// Production extension, owned media/origins/profile, actual Chrome Downloads and SW lifecycle.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir,mkdtemp,readFile,writeFile,cp } from 'node:fs/promises';
import { existsSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { fixtures,scratch } from './download-fixtures.ts';
import { connectTarget as connectOwnedTarget } from './download-browser-cdp.mjs';
const fixRound1=process.argv.includes('--fix-round1');
const storageAudit=process.argv.includes('--storage-audit');
const mediaFailures=process.argv.includes('--media-failures');
const refreshFailures=process.argv.includes('--refresh-failures');
const reliability=process.argv.includes('--hls-reliability');
const longDirectory=path.resolve(process.env.OMNIGRAB_LONG_HLS_DIR??'.cache/hls-reliability-source');
const missingGeneratedInit=!process.env.OMNIGRAB_LONG_HLS_DIR&&!existsSync(path.join(longDirectory,'init.mp4'));
if(reliability&&(!existsSync(path.join(longDirectory,'list.m3u8'))||missingGeneratedInit)){
 await mkdir(longDirectory,{recursive:true});
 execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','color=c=blue:size=480x270:rate=30:duration=3424','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=3424','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p','-g','120','-c:a','aac','-b:a','32k','-ac','2','-f','hls','-hls_time','4','-hls_playlist_type','vod','-hls_segment_type','fmp4','-hls_segment_filename',path.join(longDirectory,'part%d.m4s'),path.join(longDirectory,'list.m3u8')],{cwd:longDirectory,stdio:'pipe'});
}
const initialRange=`bytes=0-${4*1024*1024-1}`;
const selectedPaths=new Set(['/mux720/init.mp4','/mux720/part0.m4s','/mux720/part1.m4s','/mux720/part2.m4s']);
const output=path.resolve('.cache/download-coordinator',`native-${Date.now()}-${process.pid}`);await mkdir(output,{recursive:true});
if(!existsSync(path.join(scratch,'mux720','list.m3u8')))fixtures();
const extension=path.join(output,'extension');await cp(path.resolve('dist'),extension,{recursive:true});
// Harness-only inspection and fault injection; no production runtime route.
await writeFile(path.join(extension,'offscreen.js'),(await readFile(path.join(extension,'offscreen.js'),'utf8'))+'\nglobalThis.__fixtureStatus=()=>({status:session?.status,metrics:session?.transport.metrics,requests:session?.requests.size});globalThis.__fixtureTerminate=()=>session?.worker?.terminate();\n');
if(reliability)await writeFile(path.join(extension,'download-worker.js'),(await readFile(path.join(extension,'download-worker.js'),'utf8'))+"\nif(new URL(self.location.href).searchParams.has('fixture-ignore-cancel'))scope.onmessage=()=>{};\n");
if(storageAudit) for(const fault of ['quota','write','directory']) {
 const prelude=`const proof=new BroadcastChannel('fixture-storage-proof');let writes=0,closed=0;
 const nativeWrite=FileSystemSyncAccessHandle.prototype.write,nativeClose=FileSystemSyncAccessHandle.prototype.close;
 FileSystemSyncAccessHandle.prototype.write=function(...args){if(++writes===2)throw new DOMException('private injected write details','${fault==='quota'?'QuotaExceededError':'UnknownError'}');return nativeWrite.apply(this,args);};
 FileSystemSyncAccessHandle.prototype.close=function(...args){const result=nativeClose.apply(this,args);closed++;proof.postMessage({fault:'${fault}',writes,closed});return result;};
 ${fault==='directory'?"navigator.storage.getDirectory=async()=>{proof.postMessage({fault:'directory',writes,closed});throw new DOMException('private directory details','UnknownError');};":''}\n`;
 await writeFile(path.join(extension,'fault-'+fault+'.js'),prelude+await readFile(path.join(extension,'download-worker.js'),'utf8'));
}
const report={started:new Date().toISOString(),output,cases:[],requests:[],errors:[]};let context,origin,slow=false,pageOnly=false,broken=false,mediaFailure,longTruncated=false,long503=false;const sockets=new Set(),timers=new Set();
const server=createServer((req,res)=>{
 const url=new URL(req.url,'http://fixture.test');const entry={path:url.pathname,range:req.headers.range,start:Date.now(),bytes:0,page:!!req.headers.referer?.startsWith(origin)};report.requests.push(entry);res.on('close',()=>{entry.closed=Date.now();entry.incomplete=!res.writableFinished;});
 if(url.pathname==='/protected-watch'){res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Owned protected fixture</title><video preload="none" src="/protected.m3u8"></video>');return;}
 if(url.pathname==='/protected.m3u8'){res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'}).end('#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-KEY:METHOD=AES-128,URI="/never-fetch.key"\n#EXTINF:1,\n/never-fetch.ts\n#EXT-X-ENDLIST');return;}
 if(url.pathname==='/unknown-watch'){res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><title>Owned media-only fixture</title><video src="/mux720/list.m3u8"></video>');return;}
 if(url.pathname==='/replacement'){res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><title>Replacement document</title>');return;} if(url.pathname==='/watch'){res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><title>Owned coordinator fixture</title><video src="/master.m3u8"></video>');return;}
 if(url.pathname==='/master.m3u8'&&url.searchParams.has('long')){res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'}).end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=480x270,CODECS="avc1.42c015,mp4a.40.2"\n/long/list.m3u8\n');return;}
 if(url.pathname==='/master.m3u8'){res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'});res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"\n/'+(broken?'silent720':'mux720')+'/list.m3u8\n');return;}
 if(pageOnly&&url.pathname.endsWith('.m4s')&&!entry.page){entry.status=403;res.writeHead(403,{'content-length':0}).end();return;}
 if(mediaFailure==='expired'&&url.pathname.endsWith('.m4s')){entry.status=410;res.writeHead(410,{'content-length':0}).end();return;}
 const root=url.pathname.startsWith('/long/')?longDirectory:url.pathname.startsWith('/saved/')?output:scratch;
 const relative=url.pathname.startsWith('/long/')?url.pathname.slice(5):url.pathname.startsWith('/saved/')?url.pathname.slice(6):url.pathname;
 const filename=path.resolve(root,'.'+relative);if(!filename.startsWith(root+path.sep)||!existsSync(filename)){res.writeHead(404).end();return;}
 if(reliability&&url.pathname==='/long/part200.m4s'&&!long503){long503=true;entry.injected='one HTTP503';entry.status=503;res.writeHead(503,{'content-length':0}).end();return;}
 let bytes=readFileSync(filename);if(url.pathname.endsWith('.m3u8'))bytes=Buffer.from(bytes.toString().replace('#EXT-X-TARGETDURATION:0','#EXT-X-TARGETDURATION:1'));
 const match=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');const start=match?Number(match[1]):0,end=match?.[2]?Math.min(Number(match[2]),bytes.length-1):bytes.length-1;
 entry.status=match?206:200;res.writeHead(match?206:200,{'content-type':url.pathname.endsWith('.m3u8')?'application/vnd.apple.mpegurl':url.pathname.startsWith('/saved/')?'video/mp4':'image/jpeg','content-length':end-start+1,'accept-ranges':'bytes','cache-control':'no-store',...(match?{'content-range':`bytes ${start}-${end}/${bytes.length}`}:{})});
 if(reliability&&url.pathname==='/long/part300.m4s'&&!longTruncated){longTruncated=true;entry.injected='one late truncated body';res.flushHeaders();const partial=bytes.subarray(start,Math.floor((start+end)/2));entry.bytes=partial.length;res.write(partial);setTimeout(()=>res.destroy(),10);return;}
 const send=()=>{const stop=mediaFailure==='truncated'&&url.pathname.endsWith('.m4s')?end-8:end+1;entry.bytes=stop-start;res.end(bytes.subarray(start,stop));};
 if(slow&&url.pathname.endsWith('.m4s')){res.flushHeaders();let cursor=start;const timer=setInterval(()=>{const next=Math.min(cursor+8192,end+1);res.write(bytes.subarray(cursor,next));entry.bytes+=next-cursor;cursor=next;if(cursor>end){clearInterval(timer);timers.delete(timer);res.end();}},200);timers.add(timer);res.once('close',()=>{clearInterval(timer);timers.delete(timer);});}else send();
});server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));});await new Promise(r=>server.listen(0,'127.0.0.1',r));origin=`http://127.0.0.1:${server.address().port}`;
const debugSockets=new Set();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function connectTarget(port,url){const target=await connectOwnedTarget(port,url,debugSockets);await target.send('Runtime.runIfWaitingForDebugger');return target;}
async function until(fn,predicate,label,timeout=30000){const end=Date.now()+timeout;let last;while(Date.now()<end){last=await fn();if(predicate(last))return last;await sleep(50);}throw Error('Timeout '+label+': '+JSON.stringify(last));}
try{
 const profile=await mkdtemp(path.join(tmpdir(),'owned-download-coordinator-'));report.profile=profile;
 await mkdir(path.join(profile,'Default'),{recursive:true});await writeFile(path.join(profile,'Default','Preferences'),JSON.stringify({download:{default_directory:output,prompt_for_download:false,directory_upgrade:true}}));
 context=await chromium.launchPersistentContext(profile,{executablePath:process.env.CHROMIUM_PATH??'C:/Users/jay03/AppData/Local/ms-playwright/chromium-1243/chrome-win64/chrome.exe',acceptDownloads:false,headless:true,args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`,'--remote-debugging-port=0']});
 const worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker');const id=new URL(worker.url()).hostname;report.extensionId=id;report.browser=context.browser()?.version();
 const port=Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);assert.notEqual(port,9222);report.debuggingPort=port;
 report.pid=process.pid;await writeFile(path.join(output,'live.json'),JSON.stringify({pid:process.pid,profile,port,output}));console.log(JSON.stringify({started:true,pid:process.pid,profile,port,output}));
 const monitor=context.pages()[0]; const cdp=await context.newCDPSession(monitor);const browserCdp=await context.browser().newBrowserCDPSession();await browserCdp.send('Browser.setDownloadBehavior',{behavior:'default',eventsEnabled:true});report.downloadPolicy='browser-default; profile directory and Chrome-selected filename';
 const page=await context.newPage();await page.goto(origin+'/watch');
 const bootstrap=await connectTarget(port,worker.url());await bootstrap.evaluate(()=>{void chrome.action.openPopup().catch(error=>{globalThis.__ownedPopupError=String(error);});return true;});bootstrap.close();let popup=await connectTarget(port,`chrome-extension://${id}/popup/index.html`);
 const tabId=await popup.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url).id,page.url());
 const openPopup=async()=>{const wake=await context.newPage();await wake.goto('chrome-extension://'+id+'/popup/index.html');await wake.close();const boot=await connectTarget(port,worker.url());await boot.evaluate(()=>{void chrome.action.openPopup().catch(error=>{globalThis.__ownedPopupError=String(error);});return true;});boot.close();popup=await connectTarget(port,'chrome-extension://'+id+'/popup/index.html');};
 const call=async message=>{for(;;){if(popup.closed)await openPopup();try{return await popup.evaluate(m=>chrome.runtime.sendMessage(m),message);}catch(error){if(!/DevTools command timeout|DevTools target closed|CDP timeout|target closed/.test(String(error)))throw error;(report.observationTimeouts??=[]).push({at:Date.now(),type:message.type,error:String(error)});await writeFile(path.join(output,'evidence.json'),JSON.stringify(report,null,2));popup.close();await openPopup();}}};
 let detected=await until(()=>call({type:'snapshot',tabId}),r=>Object.values(r.tab?.media??{}).some(m=>m.type==='hls'&&m.status==='confirmed'),'actual detector confirmed');
 let media=Object.values(detected.tab.media).find(m=>m.url===origin+'/master.m3u8'&&m.status==='confirmed');assert.ok(media,JSON.stringify(detected));
 const start=async(requestId)=>{const r=await call({type:'download-start',request:{requestId,tabId,epoch:detected.tab.epoch,mediaId:media.id,instance:media.instance??0,filename:requestId+'.mp4'}});assert.equal(r.ok,true,JSON.stringify(r));return r.job;};
 const snapshot=()=>call({type:'download-snapshot'});
 const done=async id=>until(snapshot,r=>r.jobs?.find(j=>j.id===id&&['complete','failed','interrupted','canceled'].includes(j.phase)),'terminal job',reliability?600000:60000);
 const first=await start('native-complete');const complete=await done(first.id);const completed=complete.jobs.find(j=>j.id===first.id);assert.equal(completed.phase,'complete',JSON.stringify(complete));
 const item=await popup.evaluate(async id=>(await chrome.downloads.search({id}))[0],completed.browserDownloadId);assert.equal(item.state,'complete');assert.equal(item.byExtensionId,id);assert.ok(existsSync(item.filename));
 assert.equal(path.basename(item.filename),'native-complete.mp4');
 const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',item.filename],{encoding:'utf8'}));assert.deepEqual(probe.streams.map(t=>t.codec_name),['h264','aac']);assert.equal(probe.streams[0].height,720);assert.ok(Math.abs(Number(probe.format.duration)-1.2)<0.1);execFileSync('ffmpeg',['-v','error','-xerror','-i',item.filename,'-f','null','-'],{stdio:'pipe'});
 report.cases.push({id:'actual-chrome-download-complete',job:completed,browser:item,probe:{duration:probe.format.duration,tracks:probe.streams.map(t=>({codec:t.codec_name,height:t.height,channels:t.channels,frames:t.nb_frames}))},decode:'ffmpeg -xerror exit 0'});
 console.log('Actual Chrome save + ffprobe + decode passed',item.filename);

 let host=await connectTarget(port,'chrome-extension://'+id+'/offscreen.html');
 const hostState=()=>host.evaluate(()=>globalThis.__fixtureStatus());
 const files=()=>host.evaluate(async()=>{const dir=await(await navigator.storage.getDirectory()).getDirectoryHandle('media-downloads-v1');const names=[];for await(const [name]of dir.entries())names.push(name);return names;});
 assert.deepEqual(await files(),[]);
 const versions=new Map(),versionEvents=[];
 cdp.on('ServiceWorker.workerVersionUpdated',e=>{for(const v of e.versions){versions.set(v.versionId,v);versionEvents.push({...v,observedAt:Date.now()});}});await cdp.send('ServiceWorker.enable');
 report.serviceWorkerEvents=versionEvents;
 const stopWorker=async version=>{
  const first=versionEvents.length;await cdp.send('ServiceWorker.stopWorker',{versionId:version.versionId});
  return until(async()=>versionEvents.slice(first).find(v=>v.versionId===version.versionId&&v.runningStatus==='stopped'),Boolean,'recorded worker stop');
 };
 if(reliability) {
  // Raw storage reads deliberately do not call reconciliation: recovery must wake itself.
  const raw=async()=>{const current=context.serviceWorkers().find(w=>w.url()===worker.url())??await context.waitForEvent('serviceworker');return current.evaluate(async()=>((await chrome.storage.local.get('downloadState')).downloadState??{jobs:[]}));};
  const settled=(id,timeout=60000)=>until(raw,r=>{const j=r.jobs.find(j=>j.id===id);return j&&['complete','failed','interrupted','canceled'].includes(j.phase)&&!j.attachment&&!j.tempFile;},'autonomous terminal settlement '+id,timeout);
  const choose=async query=>{
   const url=origin+'/master.m3u8'+query;
   await page.evaluate(url=>{document.querySelector('video').src=url;},url);
   detected=await until(()=>call({type:'snapshot',tabId}),r=>Object.values(r.tab?.media??{}).some(m=>m.url===url&&m.status==='confirmed'),'source '+query);
   media=Object.values(detected.tab.media).find(m=>m.url===url&&m.status==='confirmed');
  };
  const verify=async(job,duration)=>{
   const browser=await popup.evaluate(async id=>(await chrome.downloads.search({id}))[0],job.browserDownloadId);
   assert.equal(browser.state,'complete');assert.equal(path.basename(browser.filename),job.selection.filename);
   const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-count_packets','-show_streams','-show_format','-of','json',browser.filename],{encoding:'utf8'}));
   assert.deepEqual(probe.streams.map(s=>s.codec_name),['h264','aac']);assert.ok(Math.abs(Number(probe.format.duration)-duration)<0.1);
   execFileSync('ffmpeg',['-v','error','-xerror','-i',browser.filename,'-f','null','-'],{stdio:'pipe'});
   return {browser,duration:probe.format.duration,packets:probe.streams.map(s=>s.nb_read_packets),decodeExitCode:0};
  };
  await choose('?long=1');
  await until(()=>popup.evaluate(id=>{const card=[...document.querySelectorAll('.media')].find(a=>a.dataset.sourceKey===id);return card&&!card.querySelector('.download-start')?.disabled;},media.id),Boolean,'real popup Download ready');
  const rect=await popup.evaluate(id=>{const card=[...document.querySelectorAll('.media')].find(a=>a.dataset.sourceKey===id);const input=card.querySelector('input');input.value='native-long-5704.mp4';input.dispatchEvent(new Event('input',{bubbles:true}));const button=card.querySelector('.download-start');button.scrollIntoView({block:'center'});const box=button.getBoundingClientRect();return {x:box.x+box.width/2,y:box.y+box.height/2};},media.id);
  await popup.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...rect});await popup.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...rect});
  const full=(await until(raw,r=>r.jobs.some(j=>j.selection.filename==='native-long-5704.mp4'),'actual popup admitted long job')).jobs.find(j=>j.selection.filename==='native-long-5704.mp4');
  const fullState=await settled(full.id,3600000);const fullJob=fullState.jobs.find(j=>j.id===full.id);
  assert.equal(fullJob.phase,'complete',JSON.stringify(fullJob));const validation=await verify(fullJob,3424);
  assert.ok(longTruncated&&long503);assert.ok(report.requests.filter(r=>r.path==='/long/part300.m4s').length>=2);
  assert.equal(Number(validation.packets[0]),3424*30);assert.equal(fullJob.selection.height,270);
  assert.deepEqual(await files(),[]);
  report.cases.push({id:'full-57m04s-real-chrome-save-with-late-response-recovery',job:fullJob,...validation,faults:report.requests.filter(r=>r.injected),fixtureSource:longDirectory});
  console.log('57:04 HLS saved and independently decoded after HTTP503 and a late truncated response');
  const playback=await context.newPage();await playback.goto(origin+'/replacement');
  report.playback=await playback.evaluate(async url=>{
   const video=document.createElement('video');video.muted=true;document.body.append(video);video.src=url;
   await new Promise((resolve,reject)=>{video.onloadedmetadata=resolve;video.onerror=()=>reject(Error('saved playback metadata failed'));});
   const samples=[];
   for(const time of [1,1712,3422]){video.currentTime=time;await new Promise((resolve,reject)=>{video.onseeked=resolve;video.onerror=()=>reject(Error('saved playback seek failed'));});await video.play();await new Promise(resolve=>setTimeout(resolve,180));samples.push({requested:time,currentTime:video.currentTime,frames:video.getVideoPlaybackQuality().totalVideoFrames,error:video.error?.code});video.pause();}
   return {duration:video.duration,samples};
  },origin+'/saved/'+path.basename(validation.browser.filename));
  assert.ok(report.playback.samples.every(s=>s.currentTime>s.requested&&s.frames>0&&!s.error));await playback.close();
  await choose('?failure-retry=1');mediaFailure='expired';const failed=await start('native-retry-after-failure');
  const failedJob=(await settled(failed.id)).jobs.find(j=>j.id===failed.id);assert.equal(failedJob.phase,'failed');assert.equal(failedJob.failure.code,'download-media-http-410');
  mediaFailure=undefined;const retried=await call({type:'download-retry',jobId:failed.id,requestId:'native-retry-new-attempt'});assert.equal(retried.ok,true);
  const retriedJob=(await settled(retried.job.id)).jobs.find(j=>j.id===retried.job.id);assert.equal(retriedJob.phase,'complete');
  report.cases.push({id:'retry-after-real-processing-failure',failed:failedJob,after:retriedJob,...await verify(retriedJob,1.2)});
  await choose('?cancel-immediate=1');slow=true;pageOnly=true;const canceled=await start('native-midway-cancel');
  await until(hostState,s=>s.status?.jobId===canceled.id&&s.metrics.receivedBytes>0&&s.metrics.active>0,'midway input before cancel');
  const stop=call({type:'download-cancel',jobId:canceled.id});const replacement=start('native-immediately-after-cancel');
  assert.equal((await stop).ok,true);const replacementJob=await replacement;slow=false;pageOnly=false;
  const afterCancel=(await settled(replacementJob.id)).jobs.find(j=>j.id===replacementJob.id);assert.equal(afterCancel.phase,'complete');
  report.cases.push({id:'midway-cancel-immediately-starts-next',canceled:(await raw()).jobs.find(j=>j.id===canceled.id),after:afterCancel,...await verify(afterCancel,1.2)});
  // A live heartbeat cannot hold cancel forever. This fault is confined to the copied test worker.
  await host.evaluate(()=>{const NativeWorker=Worker;let first=true;globalThis.Worker=class extends NativeWorker{constructor(url,options){super(first?(first=false,url+'?fixture-ignore-cancel=1'):url,options);}};});
  await choose('?cancel-ack=1');const stuck=await start('native-cancel-unresponsive-worker');
  await until(hostState,s=>s.status?.jobId===stuck.id&&s.status.phase==='processing','unresponsive worker processing');
  const cancelStarted=Date.now();assert.equal((await call({type:'download-cancel',jobId:stuck.id})).ok,true);const cancelMs=Date.now()-cancelStarted;assert.ok(cancelMs<10000);
  const next=await start('native-after-worker-cancel');const nextJob=(await settled(next.id)).jobs.find(j=>j.id===next.id);assert.equal(nextJob.phase,'complete');
  report.cases.push({id:'cancel-deadline-positive-worker-termination',cancelMs,after:nextJob,...await verify(nextJob,1.2)});
  await choose('?refresh=1');slow=true;pageOnly=true;const refreshing=await start('native-before-refresh');
  await until(hostState,s=>s.status?.jobId===refreshing.id&&s.metrics.active>0,'active source before refresh');
  await page.reload();slow=false;pageOnly=false;
  await choose('?after-refresh=1');const refreshNext=await start('native-after-refresh');
  const refreshJob=(await settled(refreshNext.id)).jobs.find(j=>j.id===refreshNext.id);assert.equal(refreshJob.phase,'complete');
  report.cases.push({id:'refresh-clears-stale-ownership-and-starts-next',before:refreshing,after:refreshJob,...await verify(refreshJob,1.2)});
  // Distinct observed master identities keep the one-active/two-queued controls meaningful.
  const queued=[];slow=true;
  for(let n=0;n<3;n++){await choose('?fifo='+n);queued.push(await start('native-fifo-'+n));}
  const queuedBefore=await raw();assert.equal(queuedBefore.jobs.filter(j=>queued.some(q=>q.id===j.id)&&j.phase==='queued').length,2);
  await host.evaluate(()=>{const remove=FileSystemDirectoryHandle.prototype.removeEntry;let failed=false;FileSystemDirectoryHandle.prototype.removeEntry=async function(...args){if(!failed){failed=true;throw new DOMException('owned one-time cleanup fault','InvalidModificationError');}return remove.apply(this,args);};});
  const queueAfter=await until(raw,r=>queued.every(q=>r.jobs.some(j=>j.id===q.id&&j.phase==='complete'&&!j.attachment&&!j.tempFile)),'FIFO recovery without snapshot reconciliation',120000);slow=false;
  for(const queuedJob of queued){const saved=queueAfter.jobs.find(j=>j.id===queuedJob.id);await verify(saved,1.2);}
  report.cases.push({id:'zero-byte-FIFO-jobs-progress-after-transient-cleanup-failure',before:queuedBefore.jobs.filter(j=>queued.some(q=>q.id===j.id)),after:queueAfter.jobs.filter(j=>queued.some(q=>q.id===j.id))});
  await choose('?closing-source=1');slow=true;pageOnly=true;const closing=await start('native-close-source');
  await until(hostState,s=>s.status?.jobId===closing.id&&s.metrics.active>0,'active source before close');await page.close();
  const closed=await until(raw,r=>{const j=r.jobs.find(j=>j.id===closing.id);return j&&['failed','interrupted'].includes(j.phase)&&!j.attachment&&!j.tempFile;},'source-close autonomous cleanup');
  assert.deepEqual(await files(),[]);assert.equal((await hostState()).status,undefined);
  report.cases.push({id:'closing-source-releases-running-job-without-popup-reconcile',job:closed.jobs.find(j=>j.id===closing.id)});
  report.scope='Owned generated 57:04 AVC/AAC HLS and real Chrome downloads; original X URL was independently HTTP403 and is not verified.';
 } else if(refreshFailures) {
  mediaFailure='expired';const failedIds=[];
  for(let n=1;n<=2;n++) {
   const job=await start('native-refresh-failure-'+n);const state=await done(job.id);
   const failed=state.jobs.find(j=>j.id===job.id);assert.equal(failed.phase,'failed');assert.equal(failed.attachment,undefined);
   failedIds.push(job.id);
  }
  const before=await snapshot();assert.equal(before.jobs.filter(j=>failedIds.includes(j.id)).length,2);
  mediaFailure=undefined;slow=true;pageOnly=true;
  const inFlight=await start('native-refresh-inflight');
  await until(hostState,s=>s.status?.jobId===inFlight.id&&s.status.phase==='processing'&&s.metrics.active>0,'page transport active before reload');
  const oldEpoch=detected.tab.epoch;const oldDocumentId=inFlight.selection.documentId;
  await page.reload();
  detected=await until(()=>call({type:'snapshot',tabId}),r=>r.tab?.epoch!==oldEpoch&&Object.values(r.tab?.media??{}).some(m=>m.url===origin+'/master.m3u8'&&m.status==='confirmed'),'new page generation and source');
  media=Object.values(detected.tab.media).find(m=>m.url===origin+'/master.m3u8'&&m.status==='confirmed');
  const cleared=await until(snapshot,r=>![...failedIds,inFlight.id].some(id=>r.jobs.some(j=>j.id===id)),'reload clears old failures and in-flight teardown');
  assert.ok(cleared.jobs.some(j=>j.id===first.id&&j.phase==='complete'),'completed history survives reload');
  assert.deepEqual(await files(),[]);assert.equal((await hostState()).status,undefined);
  const exactDocument=await popup.evaluate(async documentId=>chrome.webNavigation.getFrame({documentId}),oldDocumentId);
  assert.equal(exactDocument,null,'reloaded original document has been destroyed');
  report.cases.push({id:'actual-reload-clears-failures-and-settles-old-physical-attachment',before:before.jobs,oldEpoch,newEpoch:detected.tab.epoch,inFlight,after:cleared.jobs,exactDocument,files:await files()});
  slow=false;pageOnly=false;
  const version=await until(async()=>[...versions.values()].find(v=>v.scriptURL===worker.url()&&v.runningStatus==='running'),Boolean,'running worker before reset persistence check');
  await stopWorker(version);
  const restored=await snapshot();assert.deepEqual(restored.jobs.map(j=>j.id),[first.id]);
  await until(()=>popup.evaluate(()=>{const button=document.querySelector('.download-start');return button&&!button.disabled;}),Boolean,'enabled fresh Download button');
  const rect=await popup.evaluate(()=>{
   const input=document.querySelector('input[aria-label="MP4 filename"]');input.value='native-after-refresh.mp4';input.dispatchEvent(new Event('input',{bubbles:true}));
   const box=document.querySelector('.download-start').getBoundingClientRect();return {x:box.x+box.width/2,y:box.y+box.height/2};
  });
  await popup.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...rect});
  await popup.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...rect});
  const final=await until(snapshot,r=>r.jobs.some(j=>j.selection.filename==='native-after-refresh.mp4'&&j.phase==='complete'),'successful fresh popup Download after reload',60000);
  const saved=final.jobs.find(j=>j.selection.filename==='native-after-refresh.mp4');
  assert.equal(saved.selection.epoch,detected.tab.epoch);assert.notEqual(saved.selection.documentId,oldDocumentId);
  assert.ok(![...failedIds,inFlight.id].includes(saved.id));
  const browser=await popup.evaluate(async id=>(await chrome.downloads.search({id}))[0],saved.browserDownloadId);
  assert.equal(browser.state,'complete');assert.equal(path.basename(browser.filename),'native-after-refresh.mp4');
  execFileSync('ffmpeg',['-v','error','-xerror','-i',browser.filename,'-f','null','-'],{stdio:'pipe'});
  const all=await popup.evaluate(()=>chrome.downloads.search({}));assert.equal(all.length,2,'one original save and exactly one fresh save');
  assert.deepEqual(await files(),[]);assert.equal((await hostState()).status,undefined);
  report.cases.push({id:'reset-survives-worker-restart-and-fresh-popup-download-saves-once',restored:restored.jobs,job:saved,browser,decode:'ffmpeg -xerror exit 0',totalBrowserDownloads:all.length});
  console.log('Actual reload cleared failures; new popup download saved once and decoded after worker restart');
 } else if(mediaFailures) {
  for(const mode of ['expired','truncated']) {
   mediaFailure=mode;const before=report.requests.length;const job=await start('native-'+mode);const failed=(await done(job.id)).jobs.find(j=>j.id===job.id);
   assert.equal(failed.phase,'failed',JSON.stringify(failed));assert.equal(failed.browserDownloadId,undefined);assert.equal(failed.attachment,undefined);assert.equal(failed.tempFile,undefined);assert.deepEqual(await files(),[]);assert.equal((await hostState()).status,undefined);
   const attempts=report.requests.slice(before).filter(r=>r.path.endsWith('.m4s')&&!!r.range);assert.ok(attempts.length>0);assert.ok(attempts.length<=6,'at most three attempts per ordinary/fallback context');
   report.cases.push({id:'native-media-'+mode,job:failed,attempts,files:await files()});
  }
  mediaFailure=undefined;await page.goto(origin+'/protected-watch');
  const protectedCall=call,control=popup,badTab=tabId;
  const protectedState=await until(()=>protectedCall({type:'snapshot',tabId:badTab}),r=>Object.values(r.tab?.media??{}).some(m=>m.protected===true),'native protected evidence');
  const protectedMedia=Object.values(protectedState.tab.media).find(m=>m.protected===true);const rejected=await protectedCall({type:'download-start',request:{requestId:'native-protected',tabId:badTab,epoch:protectedState.tab.epoch,mediaId:protectedMedia.id,instance:protectedMedia.instance??0,filename:'protected.mp4'}});
  assert.equal(rejected.ok,false);assert.equal(report.requests.some(r=>r.path==='/never-fetch.key'||r.path==='/never-fetch.ts'),false);assert.equal((await control.evaluate(()=>chrome.downloads.search({}))).length,1);
  report.cases.push({id:'native-protected-source-admission-no-key-or-media',rejected,protected:protectedMedia.protected});
 } else if(storageAudit) {
  report.storageEstimate=await host.evaluate(()=>navigator.storage.estimate());
  await host.evaluate(()=>{globalThis.__originalEstimate=navigator.storage.estimate.bind(navigator.storage);globalThis.__nativeWorker=Worker;globalThis.__storageProof=[];globalThis.__proofChannel=new BroadcastChannel('fixture-storage-proof');__proofChannel.onmessage=e=>__storageProof.push(e.data);});
  for(const mode of ['insufficient','unavailable']) {
   await host.evaluate(mode=>{navigator.storage.estimate=async()=>{if(mode==='unavailable')throw Error('private estimate details');return {quota:1,usage:0};};},mode);
   const before=report.requests.length;const job=await start('native-storage-'+mode);const result=await done(job.id);const failed=result.jobs.find(j=>j.id===job.id);
   assert.equal(failed.phase,'failed',JSON.stringify(failed));assert.equal(failed.failure.code,'download-storage-'+(mode==='unavailable'?'estimate-unavailable':'insufficient'));
   assert.equal(failed.attachment,undefined);assert.equal(failed.tempFile,undefined);assert.equal(failed.browserDownloadId,undefined);assert.deepEqual(await files(),[]);assert.equal((await hostState()).status,undefined);
   const mediaRequests=report.requests.slice(before).filter(r=>r.range).length;assert.equal(mediaRequests,0);
   report.cases.push({id:'storage-preflight-'+mode,job:failed,mediaRequests,files:await files()});
  }
  await host.evaluate(()=>{navigator.storage.estimate=__originalEstimate;});
  const unknownPage=await context.newPage();await unknownPage.goto(origin+'/unknown-watch');
  await openPopup();
  const unknownTab=await popup.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url).id,unknownPage.url());
  const unknownSource=await until(()=>call({type:'snapshot',tabId:unknownTab}),r=>Object.values(r.tab?.media??{}).some(m=>m.url===origin+'/mux720/list.m3u8'&&m.status==='confirmed'),'media-only source');
  const unknownMedia=Object.values(unknownSource.tab.media).find(m=>m.url===origin+'/mux720/list.m3u8'&&m.status==='confirmed');
  const beforeUnknown=report.requests.length;const unknown=await call({type:'download-start',request:{requestId:'native-storage-unknown-budget',tabId:unknownTab,epoch:unknownSource.tab.epoch,mediaId:unknownMedia.id,instance:unknownMedia.instance,filename:'unknown-budget.mp4'}});assert.equal(unknown.ok,true,JSON.stringify(unknown));
  const unknownResult=(await done(unknown.job.id)).jobs.find(j=>j.id===unknown.job.id);assert.equal(unknownResult.phase,'complete',JSON.stringify(unknownResult));assert.ok(unknownResult.progress.outputBytes>0);assert.equal(unknownResult.progress.estimatedMediaBytes,undefined);assert.equal(unknownResult.attachment,undefined);assert.equal(unknownResult.tempFile,undefined);assert.deepEqual(await files(),[]);
  const unknownSaved=await popup.evaluate(async id=>(await chrome.downloads.search({id}))[0],unknownResult.browserDownloadId);assert.equal(unknownSaved.state,'complete');execFileSync('ffmpeg',['-v','error','-xerror','-i',unknownSaved.filename,'-f','null','-'],{stdio:'pipe'});
  const unknownRequests=report.requests.slice(beforeUnknown).filter(r=>r.range).length;assert.ok(unknownRequests>0);report.cases.push({id:'media-only-unknown-budget',job:unknownResult,mediaRequests:unknownRequests});await unknownPage.close();
  for(const fault of ['quota','write','directory']) {
   await host.evaluate(fault=>{globalThis.Worker=class extends __nativeWorker{constructor(_url,options){super(chrome.runtime.getURL('fault-'+fault+'.js'),options);}};},fault);
   const job=await start('native-storage-'+fault);const result=await done(job.id);const failed=result.jobs.find(j=>j.id===job.id);
   assert.equal(failed.phase,'failed',JSON.stringify(failed));assert.equal(failed.failure.code,fault==='quota'?'download-storage-quota-exceeded':'download-storage-write-failed');assert.ok(!JSON.stringify(failed.failure).includes('private'));
   assert.equal(failed.attachment,undefined);assert.equal(failed.tempFile,undefined);assert.equal(failed.browserDownloadId,undefined);assert.deepEqual(await files(),[]);assert.equal((await hostState()).status,undefined);
   const proof=await until(()=>host.evaluate(()=>__storageProof),list=>list.some(p=>p.fault===fault),'native writer cleanup proof');const receipt=proof.find(p=>p.fault===fault);
   assert.equal(receipt.closed,fault==='directory'?0:1);assert.equal(receipt.writes,fault==='directory'?0:2);
   report.cases.push({id:'actual-worker-storage-'+fault,job:failed,proof:receipt,files:await files()});
  }
  await host.evaluate(()=>{globalThis.Worker=__nativeWorker;__proofChannel.close();});
  const next=await start('native-after-storage-recovery');const recovered=await done(next.id);const saved=recovered.jobs.find(j=>j.id===next.id);assert.equal(saved.phase,'complete',JSON.stringify(saved));
  const browser=await popup.evaluate(async id=>(await chrome.downloads.search({id}))[0],saved.browserDownloadId);assert.equal(browser.state,'complete');assert.equal(path.basename(browser.filename),'native-after-storage-recovery.mp4');execFileSync('ffmpeg',['-v','error','-xerror','-i',browser.filename,'-f','null','-'],{stdio:'pipe'});
  const all=await popup.evaluate(async()=>chrome.downloads.search({}));assert.equal(all.length,3);assert.deepEqual(await files(),[]);
  report.cases.push({id:'ordinary-save-after-storage-failures',job:saved,browser,decode:'ffmpeg -xerror exit 0',totalBrowserDownloads:all.length});
 } else if(fixRound1) {
  for(const boundary of ['after-attach','before-attach']) {
   const fault=await connectTarget(port,worker.url());
   await fault.evaluate(boundary=>{const send=chrome.runtime.sendMessage.bind(chrome.runtime);globalThis.__fixtureBoundaryReached=false;chrome.runtime.sendMessage=async(...args)=>{const message=args[0];if(message?.target==='download-host'&&message.action===(boundary==='after-attach'?'run':'prepare')){if(boundary==='before-attach')await send(...args);globalThis.__fixtureBoundaryReached=true;return new Promise(()=>{});}return send(...args);};},boundary);
   const before=report.requests.length;const job=await start('native-prepared-'+boundary);
   await until(()=>fault.evaluate(()=>globalThis.__fixtureBoundaryReached),Boolean,'prepared boundary reached');fault.close();
   const prepared=await hostState();assert.equal(prepared.status.jobId,job.id);assert.equal(prepared.status.started,false);assert.equal(prepared.metrics.attempts,0);
   const version=await until(async()=>[...versions.values()].find(v=>v.scriptURL===worker.url()&&v.runningStatus==='running'),Boolean,'prepared running SW');
   const stopped=await stopWorker(version);
   assert.equal((await hostState()).status.started,false);
   const recovered=await done(job.id);const interrupted=recovered.jobs.find(j=>j.id===job.id);assert.equal(interrupted.phase,'interrupted',JSON.stringify(recovered));assert.equal(report.requests.slice(before).filter(r=>r.range).length,0);
   if(boundary==='after-attach') {
    assert.equal(interrupted.failure.code,'download-bootstrap-interrupted');assert.equal(interrupted.attachment,undefined);assert.equal((await hostState()).status,undefined);assert.deepEqual(await files(),[]);
    report.cases.push({id:'actual-sw-stop-after-attach-before-run',prepared,stopped,after:interrupted,mediaRequests:0});
    const next=await start('native-after-bootstrap-recovery');const nextState=await done(next.id);assert.equal(nextState.jobs.find(j=>j.id===next.id).phase,'complete');
    const browser=await popup.evaluate(async id=>(await chrome.downloads.search({id}))[0],nextState.jobs.find(j=>j.id===next.id).browserDownloadId);assert.equal(browser.state,'complete');assert.equal(browser.fileSize,268213);execFileSync('ffmpeg',['-v','error','-xerror','-i',browser.filename,'-f','null','-'],{stdio:'pipe'});
    report.cases.push({id:'settled-bootstrap-permits-one-new-native-save',job:nextState.jobs.find(j=>j.id===next.id),browser,decode:'ffmpeg -xerror exit 0'});
   } else {
    assert.equal(interrupted.failure.code,'download-bootstrap-interrupted');assert.equal(interrupted.attachment,undefined);assert.equal(interrupted.tempFile,undefined);await page.close();
    const closed=await until(snapshot,r=>!r.jobs.find(j=>j.id===job.id)?.attachment,'prepared original tab closed');assert.equal((await hostState()).status,undefined);assert.deepEqual(await files(),[]);
    report.cases.push({id:'actual-sw-stop-after-prepare-before-attach-cleans-without-source-tab',prepared,stopped,blocked:interrupted,after:closed.jobs.find(j=>j.id===job.id),mediaRequests:0});
   }
   console.log('Prepared crash boundary passed',boundary);
  }
 } else {
 slow=true;pageOnly=true;console.log('Starting stop/wake control');const before=report.requests.length;const second=await start('native-stop-wake');
 await until(hostState,s=>s.status?.phase==='processing'&&s.metrics?.receivedBytes>500&&s.metrics.active>0,'worker stream started');
 console.log('Streaming; closing action popup');await popup.evaluate(()=>{setTimeout(()=>window.close(),50);return true;});await sleep(100);popup.close();
 const version=await until(async()=>[...versions.values()].find(v=>v.scriptURL===worker.url()&&v.runningStatus==='running'),Boolean,'running SW');
 console.log('Stopping service worker');const stopped=await stopWorker(version);
 const bytesBefore=(await hostState()).metrics.receivedBytes;
 const during=await until(hostState,s=>s.metrics?.receivedBytes>bytesBefore+8192,'bytes after actual SW stop');const whileStreaming={...versions.get(version.versionId)};
 // Bounded production progress notifications may normally wake the coordinator again.
 // The captured stopped event proves the restart boundary; continued single IO/save proves adoption.
 assert.ok(['stopped','starting','running','stopping'].includes(whileStreaming.runningStatus));
 // A new control message explicitly wakes the coordinator. Existing worker is adopted.
 await openPopup();
 const after=await done(second.id);assert.equal(after.jobs.find(j=>j.id===second.id).phase,'complete',JSON.stringify(after));
 const physical=report.requests.slice(before).filter(r=>r.range&&r.status===206);assert.equal(physical.length,4);assert.deepEqual(new Set(physical.map(r=>r.path)),selectedPaths);
 for(const request of physical){assert.equal(request.range,initialRange);assert.equal(request.bytes,readFileSync(path.join(scratch,request.path)).length);assert.equal(request.incomplete,false);}
 const saves=await popup.evaluate(async()=>chrome.downloads.search({}));assert.equal(saves.filter(s=>s.byExtensionId===id).length,2);
 report.cases.push({id:'popup-closure-real-sw-stop-wake-no-replay',jobId:second.id,stopped,whileStreaming,during,physicalRequests:physical.length,browserSaves:saves.length});console.log('Actual popup closure + SW stop/continued streaming + wake/no duplicate passed');
 const third=await start('native-cancel');await until(hostState,s=>s.status?.jobId===third.id&&s.status.phase==='processing'&&s.metrics.active>0,'cancel active stream');
 const cancelAt=Date.now();const canceled=await call({type:'download-cancel',jobId:third.id});assert.equal(canceled.ok,true,JSON.stringify(canceled));assert.equal(canceled.job.phase,'canceled');assert.equal(canceled.job.attachment,undefined);assert.deepEqual(await files(),[]);assert.equal((await hostState()).status,undefined);
 const interruptedSocket=report.requests.find(r=>r.start<cancelAt&&r.closed>=cancelAt&&r.incomplete&&r.range===initialRange&&selectedPaths.has(r.path));assert.ok(interruptedSocket);report.cases.push({id:'native-cancel-physical-socket-opfs-cleanup',job:canceled.job,cancelAt,interruptedSocket});console.log('Actual worker cancellation + physical socket + OPFS cleanup passed');

 slow=false;pageOnly=false;broken=true;const bad=await start('native-missing-audio');const badState=await done(bad.id);assert.equal(badState.jobs.find(j=>j.id===bad.id).phase,'failed');assert.deepEqual(await files(),[]);broken=false;report.cases.push({id:'missing-audio-real-worker-error-cleanup',job:badState.jobs.find(j=>j.id===bad.id)});
 slow=true;pageOnly=true;const lost=await start('native-worker-lost');await until(hostState,s=>s.status?.jobId===lost.id&&s.status.phase==='processing'&&s.metrics.active>0,'worker before termination');const lostAt=Date.now();await host.evaluate(()=>globalThis.__fixtureTerminate());const lostState=await done(lost.id);const lostJob=lostState.jobs.find(j=>j.id===lost.id);assert.equal(lostJob.phase,'interrupted',JSON.stringify(lostJob));assert.equal(lostJob.failure.code,'download-worker-lost');assert.deepEqual(await files(),[]);report.cases.push({id:'silent-dedicated-worker-termination',lostAt,job:lostJob});console.log('Actual silently terminated worker detected + cleanup passed');
 const hostLost=await start('native-host-lost');await until(hostState,s=>s.status?.jobId===hostLost.id&&s.status.phase==='processing'&&s.metrics.active>0,'host before loss');await popup.evaluate(()=>chrome.offscreen.closeDocument());host.close();const hostLostState=await done(hostLost.id);assert.equal(hostLostState.jobs.find(j=>j.id===hostLost.id).phase,'interrupted');host=await connectTarget(port,'chrome-extension://'+id+'/offscreen.html');assert.deepEqual(await files(),[]);report.cases.push({id:'offscreen-loss-no-restart-cleanup',job:hostLostState.jobs.find(j=>j.id===hostLost.id)});
 slow=false;pageOnly=false;const fault=await connectTarget(port,worker.url());await fault.evaluate(()=>{const original=chrome.storage.local.set.bind(chrome.storage.local);chrome.storage.local.set=items=>items.downloadState?.jobs.some(j=>j.requestId==='native-id-save-crash'&&j.browserDownloadId!==undefined)?Promise.reject(Error('Owned fixture ID-save fault')):original(items);});fault.close();
 const crash=await start('native-id-save-crash');
 const external=await until(async()=>{if(popup.closed)await openPopup();return popup.evaluate(async()=>{const {downloadState}=await chrome.storage.local.get('downloadState');const job=downloadState.jobs.find(j=>j.requestId==='native-id-save-crash');return {job,items:job.saveIntent?await chrome.downloads.search({url:job.saveIntent.objectUrl}):[]};});},r=>r.items.length===1&&r.items[0].state==='complete','Chrome complete while ID persistence fails');assert.equal(external.job.browserDownloadId,undefined);assert.equal(external.job.phase,'ready-to-save');
 await popup.evaluate(()=>chrome.offscreen.closeDocument());host.close();
 const currentVersion=await until(async()=>[...versions.values()].find(v=>v.scriptURL===worker.url()&&v.runningStatus==='running'),Boolean,'precrash SW');await stopWorker(currentVersion);
 const recovered=await done(crash.id);const recoveredJob=recovered.jobs.find(j=>j.id===crash.id);assert.equal(recoveredJob.phase,'complete',JSON.stringify(recovered));assert.equal(recoveredJob.browserDownloadId,external.items[0].id);const matches=await popup.evaluate(async url=>chrome.downloads.search({url}),external.job.saveIntent.objectUrl);assert.equal(matches.length,1);host=await connectTarget(port,'chrome-extension://'+id+'/offscreen.html');assert.deepEqual(await files(),[]);report.cases.push({id:'real-ID-save-failure-plus-host-loss-plus-SW-restart-no-duplicate',before:external,after:recoveredJob,matches:matches.length});console.log('Actual Chrome save before durable ID + host/SW loss reconciled without duplicate');



 const hideSearch=await connectTarget(port,worker.url());await hideSearch.evaluate(()=>{const search=chrome.downloads.search.bind(chrome.downloads);chrome.downloads.search=query=>query.url||query.id!==undefined?Promise.resolve([]):search(query);globalThis.__fixtureRestoreSearch=()=>{chrome.downloads.search=search;};});hideSearch.close();
 const uncertain=await start('native-save-unobserved');const uncertainState=await done(uncertain.id);const uncertainJob=uncertainState.jobs.find(j=>j.id===uncertain.id);assert.equal(uncertainJob.failure.code,'download-save-uncertain');assert.ok(uncertainJob.attachment);assert.ok((await files()).includes(uncertainJob.tempFile));const held=await hostState();assert.equal(held.status.phase,'ready-to-save');assert.equal((await call({type:'download-cancel',jobId:uncertain.id})).ok,false);
 const actualHidden=await until(()=>popup.evaluate(async url=>chrome.downloads.search({url}),uncertainJob.saveIntent.objectUrl),r=>r.length===1&&r[0].state==='complete','actual hidden save complete');const reveal=await connectTarget(port,worker.url());await reveal.evaluate(()=>globalThis.__fixtureRestoreSearch());reveal.close();const revealed=await done(uncertain.id);assert.equal(revealed.jobs.find(j=>j.id===uncertain.id).phase,'complete');assert.deepEqual(await files(),[]);report.cases.push({id:'transient-empty-search-retains-native-blob-until-exact-settlement',uncertain:uncertainJob,held,actual:actualHidden[0],after:revealed.jobs.find(j=>j.id===uncertain.id)});console.log('Actual save with transient empty search retains native file, then reconciles exact settlement');
 const browserCancelHook=await connectTarget(port,worker.url());await browserCancelHook.evaluate(()=>{const listener=item=>{chrome.downloads.onCreated.removeListener(listener);void chrome.downloads.cancel(item.id);};chrome.downloads.onCreated.addListener(listener);});browserCancelHook.close();
 const saveCancel=await start('native-browser-interrupted');const interrupted=await done(saveCancel.id);const interruptedJob=interrupted.jobs.find(j=>j.id===saveCancel.id);const interruptedItem=await popup.evaluate(async id=>(await chrome.downloads.search({id}))[0],interruptedJob.browserDownloadId);report.browserInterruption={job:interruptedJob,item:interruptedItem};assert.equal(interruptedItem.state,'interrupted');assert.equal(interruptedJob.phase,'interrupted');assert.deepEqual(await files(),[]);report.cases.push({id:'actual-browser-interruption-before-ID-persistence',job:interruptedJob,item:interruptedItem});console.log('Actual Chrome onCreated cancellation reconciled as interrupted');
 slow=true;pageOnly=true;const navigation=await start('native-navigation');await until(hostState,s=>s.status?.jobId===navigation.id&&s.status.phase==='processing'&&s.metrics.active>0,'navigation active page IO');await page.goto(origin+'/replacement');const navState=await until(snapshot,r=>{const job=r.jobs.find(j=>j.id===navigation.id);return !job||['failed','interrupted'].includes(job.phase);},'old navigation failure settles or remains quarantined');const navJob=navState.jobs.find(j=>j.id===navigation.id);if(navJob){assert.ok(navJob.attachment);assert.ok(navJob.failure);assert.equal((await call({type:'download-cancel',jobId:navigation.id})).ok,false);}
 await page.close();const cleared=await until(snapshot,r=>!r.jobs.find(j=>j.id===navigation.id)?.attachment,'closed original tab cleanup');assert.deepEqual(await files(),[]);report.cases.push({id:'navigation-retains-live-documents-and-releases-destroyed-ones',blocked:navJob,after:cleared.jobs.find(j=>j.id===navigation.id)});console.log('Navigation cleanup follows exact-document lifetime and closed-tab proof');
 }
 host.close();
 report.ok=true;
}catch(e){report.ok=false;report.errors.push(String(e.stack||e));process.exitCode=1;}
finally{await writeFile(path.join(output,'evidence.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({ok:report.ok,cases:report.cases.map(c=>c.id),errors:report.errors,evidence:path.join(output,'evidence.json')}));for(const socket of debugSockets)socket.close();await context?.close();report.closedOwnedBrowser=true;for(const timer of timers)clearTimeout(timer);for(const socket of sockets)socket.destroy();await new Promise(r=>server.close(r));report.closedOwnedServer=true;await writeFile(path.join(output,'evidence.json'),JSON.stringify(report,null,2));}
