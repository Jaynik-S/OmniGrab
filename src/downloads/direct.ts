import { BlobSource, EncodedPacketSink, Input, MP4 } from 'mediabunny';
import type { DownloadPlan } from './model.ts';
import type { RemuxOptions } from './remux.ts';

const WINDOW = 8 * 1024 * 1024;

/** Validate using the staged file, never a second request to a possibly changing URL. */
async function inspectMp4(file: Blob): Promise<number> {
  const input = new Input({ formats: [MP4], source: new BlobSource(file, { useStreamReader: false }) });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video || !await video.getCodec() || !await video.getCodedWidth() || !await video.getCodedHeight())
      throw Error('Missing video');
    const audio = await input.getPrimaryAudioTrack();
    for (const track of audio ? [video, audio] : [video]) {
      const sink = new EncodedPacketSink(track);
      if (!(await sink.getFirstPacket())?.data.length || !(await sink.getPacket(Infinity))?.data.length)
        throw Error('Missing packet');
    }
    const duration = await video.computeDuration();
    if (!Number.isFinite(duration) || duration <= 0) throw Error('Missing video duration');
    return duration;
  } catch {
    throw Error('download-direct-invalid');
  } finally { input.dispose(); }
}

/** Stream the original bytes into the same staged file and save lifecycle used by HLS. */
export async function copyDirectMp4(plan: DownloadPlan, options: RemuxOptions, getFile: () => Promise<Blob>) {
  const { signal, output, fetcher, onProgress } = options;
  const url = plan.selection.sourceUrl;
  let total = plan.selection.direct?.bytes, inputBytes = 0, outputBytes = 0;
  let validator: string | null | undefined;
  const progress = (phase: 'processing' | 'finalizing') => onProgress?.({ phase, inputBytes, outputBytes,
    ...(total ? { estimatedMediaBytes: total } : {}) });
  try {
    do {
      signal.throwIfAborted();
      const end = Math.min(outputBytes + WINDOW, total ?? Infinity) - 1;
      const ranged = !total || total > WINDOW;
      let response: Response;
      try {
        response = await fetcher(url, { signal, headers: ranged ? { Range: `bytes=${outputBytes}-${end}` } : {} });
      } catch (error) {
        // A chunked server can ignore Range without declaring a length. The ordinary
        // GET remains subject to the transport's complete-response limit.
        if (outputBytes || !ranged || !(error instanceof Error && error.message === 'download-whole-length-required')) throw error;
        response = await fetcher(url, { signal });
      }
      const reader = response.body?.getReader();
      if (!reader) throw Error('download-direct-invalid');
      const abort = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        const length = response.headers.get('Content-Length');
        let expected: number | undefined;
        if (response.status === 206) {
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
          const size = Number(range?.[3]);
          const tag = response.headers.get('etag') ?? response.headers.get('last-modified');
          if (!ranged || !range || !Number.isSafeInteger(size) || size <= outputBytes ||
              total !== undefined && total !== size || validator !== undefined && validator !== tag ||
              Number(range[1]) !== outputBytes || Number(range[2]) !== Math.min(end, size - 1)) throw Error('download-range-mismatch');
          total = size; validator = tag; expected = Number(range[2]) + 1;
        } else if (response.status === 200 && !outputBytes) {
          expected = total ?? (length === null ? undefined : Number(length));
        } else throw Error('download-range-mismatch');
        if (length !== null && Number(length) + outputBytes !== expected) throw Error('download-body-truncated');
        while (true) {
          const part = await reader.read();
          signal.throwIfAborted();
          if (part.done) break;
          inputBytes += part.value.byteLength;
          if (expected !== undefined && inputBytes > expected) throw Error('download-body-limit');
          await output.write(part.value, outputBytes);
          outputBytes = inputBytes; progress('processing');
        }
        if (expected !== undefined && outputBytes !== expected) throw Error('download-body-truncated');
        total ??= outputBytes;
      } finally {
        signal.removeEventListener('abort', abort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } while (outputBytes < total);
    if (!outputBytes) throw Error('download-direct-invalid');
    await output.flush();
  } finally {
    progress('processing');
    await output.close();
  }
  signal.throwIfAborted(); progress('finalizing');
  const file = await getFile();
  if (file.size !== outputBytes) throw Error('download-body-truncated');
  const duration = await inspectMp4(file);
  signal.throwIfAborted();
  return { bytes: outputBytes, duration };
}
