// Explicitly opt in with ORIGINAL_EXTENSION_PATH. New browser profiles and generated media only.
import { chromium } from 'playwright-core';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { generateVod, serveVod } from './browser/vod-fixtures.mjs';
import { connectTarget, sleep, until, targets } from './browser/popup-cdp.mjs';

const scenarios = process.argv.slice(2);
const cases = ['short','signed','plain','redirect','range','separate','direct','retry','denied','ts720','unavailable','chunked'];
if (!scenarios.length) scenarios.push(...cases);
const mixed = {mixedhls:'long',mixeddirect:'direct'};
assert.ok(scenarios.every(name=>cases.includes(name) || name==='long' || Object.hasOwn(mixed,name)) && new Set(scenarios).size===scenarios.length);
generateVod(scenarios.some(name=>name==='long' || mixed[name]),scenarios.includes('signed'));
const base = await mkdtemp(resolve('.cache/parity-'));
const executablePath = process.env.CHROMIUM_PATH || chromium.executablePath();
const results = [];
console.log(base);
const paths = {omni:resolve(process.env.OMNI_PATH || 'dist'),reference:process.env.ORIGINAL_EXTENSION_PATH};
for (const [engine, extension] of Object.entries(paths)) {
  if (!extension) continue;
  const profile = await mkdtemp(join(tmpdir(),'parity-'));
  const output = join(base,engine);
  await mkdir(output);
  await mkdir(join(profile,'Default'));
  await writeFile(join(profile,'Default','Preferences'),JSON.stringify({download:{default_directory:output,prompt_for_download:false,directory_upgrade:true}}));
  const context = await chromium.launchPersistentContext(profile,{executablePath,headless:true,acceptDownloads:false,
    args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`,'--remote-debugging-port=0']});
  const {origin,server,requests}=await serveVod();
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const version = await worker.evaluate(()=>chrome.runtime.getManifest().version);
    if (engine === 'reference') assert.equal(new URL(worker.url()).hostname, 'lmjnegcaeklhafolokijcfjliaokphfk');
    const port = parseInt(await readFile(join(profile,'DevToolsActivePort'),'utf8'));
    const cdp = await context.browser().newBrowserCDPSession();
    await cdp.send('Browser.setDownloadBehavior',{behavior:'default',eventsEnabled:true});
    await sleep(1700);
    for (const scenario of scenarios) {
      // Only OmniGrab exposes these failure diagnostics and source selectors.
      if (engine==='reference' && (mixed[scenario] || ['denied','unavailable'].includes(scenario))) continue;
      const row = {engine,version,browser:context.browser().version(),scenario};
      results.push(row);
      const page = await context.newPage();
      let popup;
      try {
        requests.length = 0;
        await page.goto(origin+'/'+scenario+'/watch');
        await page.bringToFront();
        await sleep(1600);
        const active = context.serviceWorkers().find(w=>w.url()===worker.url()) || await context.waitForEvent('serviceworker');
        const url = await active.evaluate(async()=>chrome.action.getPopup({}));
        await active.evaluate(async()=>chrome.action.openPopup());
        popup=await connectTarget(port,url);
        await sleep(850);
        const controls = action => popup.evaluate(({action,selection}) => {
          function* buttons(root) {
            yield* root.querySelectorAll('button');
            for(const node of root.querySelectorAll('*')) if(node.shadowRoot) yield* buttons(node.shadowRoot);
          }
          let scope = document;
          if (selection) {
            const cards = [...document.querySelectorAll('.primary-media article')];
            const hls = cards.find(card=>card.querySelector('.status')?.textContent==='HLS · confirmed');
            const direct = cards.find(card=>card.querySelector('.status')?.textContent==='direct · confirmed');
            if (cards.length!==2 || !hls?.textContent.includes('43:20') || !direct ||
                !cards.every(card=>card.querySelector('.download-start:enabled'))) return false;
            scope = selection==='long' ? hls : direct;
          }
          const active = [...buttons(scope)].filter(b=>b.getBoundingClientRect().width && !b.disabled);
          const button = active.find(b=> action==='accept' ? b.innerText.trim()==='Accept' :
            /^(Download|Download MP4)$/.test(b.innerText.trim()));
          if(action!=='detect')button?.click();
          return Boolean(button);
        },{action,selection:mixed[scenario]});
        if(engine==='reference' && version==='10.7.9.2' && process.env.VDH_ACCEPT_TERMS==='yes' && await controls('accept')) await sleep(350);
        row.detected = await until(()=>controls('detect'), Boolean, 'download control', 5000);
        await writeFile(join(base,engine+'-'+scenario+'-before.png'),Buffer.from((await popup.send('Page.captureScreenshot')).data,'base64'));
        const before=await popup.evaluate(async()=> (await chrome.downloads.search({})).map(d=>d.id));
        const offset=requests.length;
        const start=performance.now();
        assert.ok(await controls('download'));
        const inspect=()=>popup.evaluate(async ({before,omni,scenario})=>{
          const item=(await chrome.downloads.search({})).find(d=>!before.includes(d.id) &&
            (d.byExtensionId===chrome.runtime.id || (!omni && !d.byExtensionId)));
          const jobs=omni?(await chrome.storage.local.get('downloadState')).downloadState?.jobs:[];
          const job=jobs?.find(j=>j.selection.pageUrl.endsWith('/'+scenario+'/watch'));
          return {state:item?.state, file:item?.filename, phase:job?.phase, failure:job?.failure, progress:job?.progress};
        },{before,omni:engine==='omni',scenario});
        try {
          const result=await until(inspect, v=>v.state==='complete'||v.phase==='failed'||v.state==='interrupted',
            'browser save', (mixed[scenario] || scenario)==='long'?240000:18000);
          row.elapsedMs=Math.round(performance.now()-start);
          row.state=result.state; row.failure=result.failure; row.progress=result.progress;
          if (engine==='omni' && scenario==='retry') assert.ok(requests.slice(offset).some(r=>r.status===503));
          if (scenario==='denied' || scenario==='unavailable') {
            assert.equal(result.state,undefined,'failed responses cannot trigger a save');
            assert.equal(result.failure?.stage,'media');
            assert.equal(result.failure?.httpStatus,scenario==='denied'?403:503);
            await until(()=>popup.evaluate(()=>document.querySelector('.download-controls .error')?.textContent),
              message=>message?.includes('HTTP '+result.failure.httpStatus),'visible failure on source');
          } else {
            assert.equal(result.state,'complete',JSON.stringify(result.failure));
            row.validation=validate(result.file,mixed[scenario] || scenario);
            if(engine==='omni') {
              const saved = await until(inspect, value=>value.phase==='complete','durable completion');
              assert.equal(saved.progress.outputBytes,row.validation.bytes);
              assert.ok(saved.progress.inputBytes>0);
              row.progress=saved.progress;
            }
          }
          row.passed=true;
        } finally {
          row.requests=requests.slice(offset);
          await writeFile(join(base,engine+'-'+scenario+'.png'),Buffer.from((await popup.send('Page.captureScreenshot')).data,'base64'));
          console.log(engine,scenario,row.state,row.failure,row.elapsedMs,row.validation?.duration,row.requests.length);
        }
      } catch(e) {row.error=String(e).slice(0,300); console.log(row.error); process.exitCode=1;}
      finally {
        if (popup) {
          await popup.evaluate(()=>{setTimeout(()=>window.close(),20)}).catch(()=>{});
          popup.close();
        }
        await page.close();
        await writeFile(join(base,'report.json'),JSON.stringify(results,null,2));
      }
    }
  } finally {
    for (const socket of targets) socket.close();
    await context.close();
    server.close();
  }
}
assert.ok(results.length,'no extension was selected');
for(const reference of results.filter(row=>row.engine==='reference' && row.validation)) {
  const ours=results.find(row=>row.engine==='omni' && row.scenario===reference.scenario);
  if (!ours) continue;
  assert.deepEqual(ours.validation?.frames,reference.validation.frames,reference.scenario);
  assert.deepEqual(ours.validation?.channels,reference.validation.channels,reference.scenario);
  assert.deepEqual(ours.validation?.hashes,reference.validation.hashes,reference.scenario);
  if (reference.scenario==='signed') assert.ok(Math.abs(ours.validation.offset-reference.validation.offset)<0.001);
  assert.ok(Math.abs(ours.validation.duration-reference.validation.duration)<0.1,reference.scenario);
}

function validate(file,scenario) {
  const data=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',file]));
  const video=data.streams.find(s=>s.codec_type==='video');
  const audio=data.streams.find(s=>s.codec_type==='audio');
  const duration=Number(data.format.duration);
  assert.ok(video && audio && video.codec_name==='h264' && audio.codec_name==='aac','missing or incorrect tracks');
  const expected = scenario==='long' ? 2600.223 : ['separate','ts720'].includes(scenario) ? 1.2 : 13.68;
  assert.ok(Math.abs(duration-expected)<0.26, 'unexpected duration '+duration);
  assert.equal(video.height,scenario==='long'?180:scenario==='ts720'?720:1080);
  if(scenario==='long') assert.equal(+video.nb_frames,62343);
  const offset = Number(video.start_time)-Number(audio.start_time);
  if (scenario==='signed') {
    // This generated H.264 stream has two frames of decode lead and no source edit list.
    assert.ok(Math.abs(Number(audio.start_time))<0.001 && Math.abs(offset-2*1001/24000)<0.001,
      'wrong playlist origin or lost B-frame lead');
  }
  const drift = Number(video.duration)-Number(audio.duration);
  assert.ok(Math.abs(offset)<0.2 && Math.abs(offset+drift)<0.2,'track timing mismatch');
  execFileSync('ffmpeg',['-v','error','-xerror','-i',file,'-map','0:v:0','-map','0:a:0','-f','null','-']);
  const hashes=execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:v:0','-map','0:a:0','-c','copy',
    '-f','streamhash','-hash','SHA256','-'],{encoding:'utf8'}).trim().split(/\r?\n/);
  assert.equal(hashes.length,2);
  return {duration,offset,drift,width:video.width,height:video.height,frames:+video.nb_frames,channels:audio.channels,bytes:+data.format.size,hashes};
}
