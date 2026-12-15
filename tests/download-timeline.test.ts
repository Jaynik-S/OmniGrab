import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fixtureFetch, fixturePlan, MemoryOutput, scratch } from './download-fixtures.ts';
import { remuxToMp4 } from '../src/downloads/remux.ts';
import { parseDownloadHls } from '../src/downloads/hls-plan.ts';
import { fragmentVideoLead } from '../src/downloads/mp4-timing.ts';

test('a 90 kHz fragment uses the lowest signed offset across video runs only', () => {
  const words = (...values:number[]) => {
    const bytes = Buffer.alloc(4*values.length);
    values.forEach((value,index)=>bytes.writeInt32BE(value,index*4));
    return bytes;
  };
  const box = (type:string,...parts:Buffer[]) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([words(8+body.length),Buffer.from(type),body]);
  };
  const init = box('moov',box('trak',box('tkhd',words(0,0,0,1)),
    box('mdia',box('hdlr',words(0,0),Buffer.from('vide')),box('mdhd',words(0,0,0,90000)))));
  const run = (offset:number) => box('trun',words(0x01000f01,1,4000,3754,100,0,offset));
  const header = box('tfhd',words(0x20000,1));
  const segment = box('moof',box('traf',box('tfhd',words(0x20000,2)),run(-90000)),
    box('traf',header,run(0),run(-3753),run(-7507),run(11261)));
  assert.equal(fragmentVideoLead(init,segment),7507/90000);
  assert.equal(fragmentVideoLead(init,segment.subarray(0,segment.length-1)),0);
  const truncated = box('trun',words(0x01000800,2,-3753));
  assert.throws(()=>fragmentVideoLead(init,box('moof',box('traf',header,truncated))),/truncated/);
});

function timeline(path: string) {
  const { packets } = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_entries',
    'packet=stream_index,pts_time,dts_time,flags,size','-of','json',path], {encoding:'utf8',maxBuffer:4*1024*1024}));
  return [0,1].map(index => (packets as {stream_index:number;pts_time:string;dts_time:string;flags:string;size:string}[])
    .filter(packet => packet.stream_index === index)
    .map(p => ({pts:+p.pts_time, dts:+p.dts_time, key:p.flags.includes('K'), size:+p.size})));
}

for (const mode of ['signed','standard','variable'] as const) {
  test(`nonzero sequence VOD preserves packet timing and decoder cadence (${mode})`, async () => {
    const name = 'timeline-' + mode;
    const cwd = resolve(scratch, name);
    mkdirSync(cwd, {recursive:true});
    const run = (...args:string[]) => execFileSync('ffmpeg',['-v','error','-y',...args],{cwd,stdio:'pipe'});
    run('-f','lavfi','-i','testsrc2=size=320x180:rate=24000/1001:duration=8',
      '-f','lavfi','-i','sine=sample_rate=48000:duration=8','-c:v','libx264','-threads','1',
      '-preset','veryfast','-g','48','-bf','3','-sc_threshold','0','-c:a','aac',
      ...(mode==='variable' ? ['-vf',"select='not(eq(mod(n,11),5))'",'-fps_mode','vfr'] : []),
      '-f','hls','-hls_time','2','-start_number',mode==='variable'?'731':'1',
      '-hls_playlist_type','vod','-hls_segment_type','fmp4',
      ...(mode==='signed' ? ['-hls_segment_options','movflags=+negative_cts_offsets:use_editlist=0'] : []),'list.m3u8');
    run('-f','hls','-i','list.m3u8','-map','0:v:0','-map','0:a:0','-c','copy','-avoid_negative_ts','make_zero','reference.mp4');
    const plan = fixturePlan(name);
    plan.selection.width=320; plan.selection.height=180;
    const manifest=plan.manifests[0];
    const parsed=parseDownloadHls(manifest.text,manifest.url,manifest.url);
    manifest.text=parsed.text; plan.duration=parsed.duration;
    const output=new MemoryOutput();
    await remuxToMp4(plan,{fetcher:fixtureFetch,output,signal:new AbortController().signal});
    writeFileSync(resolve(cwd,'result.mp4'),output.bytes);
    const ref=timeline(resolve(cwd,'reference.mp4')), actual=timeline(resolve(cwd,'result.mp4'));
    const start=(tracks:ReturnType<typeof timeline>)=>Math.min(tracks[0][0].pts,tracks[1][0].pts);
    assert.ok(Math.abs(start(actual)) < 0.001, 'media sequence created a leading gap of '+start(actual));
    const origin=start(ref);
    for(const [index, packets] of actual.entries()) {
      assert.equal(packets.length,ref[index].length);
      for(const [i,packet] of packets.entries()) {
        const expected=ref[index][i];
        assert.equal(packet.key,expected.key);
        assert.equal(packet.size,expected.size);
        assert.ok(Math.abs(packet.pts-(expected.pts-origin)) < 0.0011,
          `track ${index}, packet ${i}: expected ${expected.pts-origin}, got ${packet.pts}`);
        if(i) assert.ok(packet.dts>packets[i-1].dts);
      }
    }
    // The Windows MP4 reader misapplies a nonempty leading edit to signed B-frame offsets.
    const ctts=Buffer.from(output.bytes).lastIndexOf('ctts');
    assert.ok(ctts>=0 && output.bytes[ctts+4]===0, 'expected unsigned composition offsets');
    run('-xerror','-i','result.mp4','-map','0:v','-map','0:a','-f','null','-');
  });
}
