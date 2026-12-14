// Probe the response classifier independently of media element metadata and URL suffixes.
// Local HTTP only. The MP4 (MDN CC0) is also the media segment for the playlist controls.
const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1300000,RESOLUTION=960x540\n/discovery/child.m3u8\n';
const child = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:5.055,\n/discovery/movie.mp4\n#EXT-X-ENDLIST\n';
const dash = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT5.055S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="film" bandwidth="1300000" width="960" height="540"><BaseURL>/discovery/movie.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>';
const hls = 'application/vnd.apple.mpegurl';
const binary = 'application/octet-stream';
const fixtures = {
  'format-query': ['stream?format=hls&v=1', 'text/plain', master, 'hls'],
  'encoded-query': ['play?file=clips%2Ffilm.m3u8', binary, master, 'hls'],
  'master-api': ['api/playlist/master/17', binary, master, 'hls'],
  'hls-path': ['hls/17/index', 'text/plain', master, 'hls'],
  'hls-alias': ['opaque', 'application/mpegurl', child, 'hls'],
  'dash-query': ['play?file=film.mpd', 'application/xml', dash, 'dash'],
  'dash-alias': ['index', 'video/vnd.mpeg.dash.mpd', dash, 'dash'],
  'wrong-suffix': ['swap.mpd', 'text/plain', master, 'hls'],
  'attachment': ['download', binary, null, 'direct', "attachment; filename*=UTF-8''Flower%20Movie.mp4"],
  'application-mp4': ['movie', 'application/mp4', null, 'direct'],
  'range': ['range', 'video/mp4', null, 'direct'],
  'empty': ['empty.mp4', 'video/mp4', '', null],
  'manifest-decoy': ['fake.m3u8', 'text/html', '<html>Not media</html>', null],
  'fragment-burst': ['part-0001.mp4', 'video/mp4', null, null],
  'redirect': ['redirect.mp4', 'video/mp4', null, 'direct'],
  'distinct-queries': ['movie.mp4?v=1', 'video/mp4', null, 'direct'],
};
export function discoveryCases(origin) {
  return Object.entries(fixtures).map(([id, [path, , , kind]]) => {
    const paths = id === 'fragment-burst' ? Array.from({ length: 12 }, (_, i) => 'part-' + String(i + 1).padStart(4, '0') + '.mp4')
      : id === 'distinct-queries' ? [path, 'movie.mp4?v=2'] : [path];
    const urls = paths.map(p => origin + '/discovery/' + p);
    return { id, category: 'Controlled HTTP discovery', url: origin + '/no-video', regressionOnly: true,
      expected: id === 'redirect' ? [origin + '/discovery/movie.mp4'] : kind ? urls : [], expectedKind: kind,
      expectedVideoVariants: kind === 'dash' || kind === 'hls' && id !== 'hls-alias' ? 1 : undefined,
      action: async page => page.evaluate(async sources => {
        for (const source of sources) {
          const response = await fetch(source);
          if (!response.ok) throw new Error('Fixture HTTP ' + response.status);
          await response.arrayBuffer();
        }
      }, urls) };
  });
}

export function serveDiscovery(url, res, mp4, assets) {
  const key = url.pathname.slice('/discovery/'.length) + url.search;
  res.setHeader('Cache-Control', 'no-store');
  if (key === 'redirect.mp4') { res.writeHead(302, { Location: '/discovery/movie.mp4' }); res.end(); return; }
  if (key === 'child.m3u8') { res.setHeader('Content-Type', hls); res.end(child); return; }
  if (key.startsWith('movie.mp4')) { res.setHeader('Content-Type', 'video/mp4'); res.end(mp4); return; }
  if (/^part-\d+\.mp4$/.test(key)) {
    if (assets.remuxUnavailable) { res.writeHead(503); res.end(); return; }
    res.setHeader('Content-Type', 'video/mp4'); res.end(assets.files.get('video-001.mp4')); return;
  }
  const control = Object.values(fixtures).find(([path]) => path === key);
  if (!control) { res.writeHead(404); res.end(); return; }
  const [, mime, body, , disposition] = control;
  res.setHeader('Content-Type', mime);
  if (disposition) res.setHeader('Content-Disposition', disposition);
  if (key === 'range') {
    res.statusCode = 206;
    res.setHeader('Content-Range', 'bytes 0-4095/' + mp4.length);
    res.end(mp4.subarray(0, 4096)); return;
  }
  res.end(body ?? mp4);
}
