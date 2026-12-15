import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve, extname } from 'node:path';
import { scratch, fixtures } from '../download-fixtures.ts';

// Generated media only. The long case has the observed segment count, cadence,
// map, playlist type, legacy metadata and lack of a master/bitrate estimate.
export function generateVod(long, signed = false) {
  if (!existsSync(resolve(scratch, 'mux720/list.m3u8'))) fixtures();
  for (const mode of ['short', 'range', ...(long ? ['long'] : []), ...(signed ? ['signed'] : [])]) {
    const dir = resolve(scratch, mode==='long' ? 'long434' : mode);
    mkdirSync(dir, { recursive: true });
    if (existsSync(resolve(dir, 'list.m3u8'))) continue;
    const duration = mode === 'long' ? '2600.22' : '13.64';
    const size = mode === 'long' ? '320x180' : '1920x1080';
    execFileSync('ffmpeg', ['-v','error','-y','-f','lavfi','-i',`testsrc2=size=${size}:rate=24000/1001:duration=${duration}`,
      '-f','lavfi','-i',`sine=frequency=500:sample_rate=48000:duration=${duration}`, '-c:v','libx264','-threads','4',
      '-pix_fmt','yuv420p','-preset','veryfast','-crf','32','-g','144','-keyint_min','1','-sc_threshold','0','-force_key_frames','expr:gte(t,n_forced*6)',
      '-c:a','aac','-ac','2','-b:a','80k','-f','hls','-hls_segment_type','fmp4','-hls_time','6',
      '-hls_playlist_type','vod', ...(mode === 'range' ? ['-hls_flags','single_file'] : []),
      ...(mode === 'signed' ? ['-start_number','1','-hls_segment_options','movflags=+negative_cts_offsets:use_editlist=0'] : []),
      'list.m3u8'], {cwd:dir});
  }
  if (!existsSync(resolve(scratch, 'clip.mp4')))
    execFileSync('ffmpeg', ['-v','error','-y','-i','short/list.m3u8','-c','copy','-movflags','faststart','clip.mp4'],{cwd:scratch});
}

export async function serveVod() {
  const requests = [];
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const [, scenario, ...rest] = pathname.split('/');
    const file = rest.join('/');
    const event = { path: pathname, range: req.headers.range };
    requests.push(event);
    res.on('finish', () => { event.status = res.statusCode; });
    if (!/^[a-z0-9]+$/.test(scenario) || !/^(?:nested\/)?[a-zA-Z0-9_.-]+$/.test(file) || file.includes('..')) return res.writeHead(404).end();
    if (file === 'watch') {
      res.writeHead(200, {'Content-Type':'text/html'});
      if (scenario==='mixedhls' || scenario==='mixeddirect') {
        // Competing videos with one page title, plus an initialization object
        // and a fragment that must not become independent download choices.
        return res.end(`<!doctype html><title>Generated mixed sources</title>
          <video controls src="/direct/clip.mp4"></video>
          <script>for (const file of ['list.m3u8','init.mp4','list0.m4s'])
            fetch('/long/'+file).then(r=>r.arrayBuffer())</script>`);
      }
      const src = scenario === 'direct' ? 'clip.mp4' : scenario === 'redirect' ? 'redirect.m3u8' : 'list.m3u8';
      return res.end(`<!doctype html><title>Generated ${scenario}</title><video controls src="${src}"></video><script>fetch("${src}").then(r=>r.arrayBuffer())</script>`);
    }
    if (file === 'redirect.m3u8') return res.writeHead(302,{location:'nested/list.m3u8'}).end();
    if (scenario === 'denied' && file.endsWith('.m4s')) return res.writeHead(403).end();
    if (scenario === 'unavailable' && file.endsWith('.m4s')) return res.writeHead(503).end();
    if (scenario === 'retry' && file.endsWith('.m4s') && requests.filter(e=>e.path===pathname).length === 1)
      return res.writeHead(503).end();
    const root = scenario === 'long' ? 'long434' : ['signed','range','ts720','video1080','audio'].includes(scenario) ? scenario : 'short';
    const path = resolve(scratch, file === 'clip.mp4' ? file : root + '/' + file.replace(/^nested\//,''));
    const type = {'.m3u8':'application/vnd.apple.mpegurl','.ts':'video/mp2t','.mp4':'video/mp4','.m4s':'video/iso.segment'}[extname(file)];
    if (!type || !existsSync(path)) return res.writeHead(404).end();
    let bytes = readFileSync(path);
    if (file.endsWith('.m3u8')) {
      let text = bytes.toString().replace('TARGETDURATION:0','TARGETDURATION:1');
      if (scenario === 'short' || scenario === 'long' || scenario === 'signed')
        text = text.replace(/#EXT-X-VERSION:\d+/,'#EXT-X-VERSION:6\n#EXT-X-ALLOW-CACHE:YES');
      if (scenario === 'separate') text = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,NAME="Tone",URI="/audio/list.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="a"\n/video1080/list.m3u8\n';
      bytes = Buffer.from(text);
    }
    if (scenario === 'chunked' && !file.endsWith('.m3u8')) {
      res.writeHead(200, {'Content-Type': type, 'Cache-Control':'no-store'});
      res.write(bytes.subarray(0,64));
      return res.end(bytes.subarray(64));
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = range ? +range[1] : 0;
    const end = range?.[2] ? Math.min(+range[2], bytes.length-1) : bytes.length-1;
    if (start > end) return res.writeHead(416,{'Content-Range':'bytes */'+bytes.length}).end();
    res.writeHead(range ? 206 : 200, {'Content-Type':type,'Cache-Control':'no-store','Accept-Ranges':'bytes',
      'Content-Length': end-start+1,...(range?{'Content-Range':`bytes ${start}-${end}/${bytes.length}`}:{})});
    res.end(bytes.subarray(start,end+1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {server,requests,origin:'http://127.0.0.1:'+server.address().port};
}
