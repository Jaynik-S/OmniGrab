import { BlobSource, EncodedPacketSink, Input, MP4 } from 'mediabunny';
import type { DownloadPlan } from './model.ts';
import type { RemuxOptions } from './remux.ts';

const WINDOW = 8 * 1024 * 1024;
const nonMediaContentType = /^(?:text\/(?:html|css|javascript)|image\/|application\/(?:json|javascript|pdf|xhtml\+xml))/;

/** Validate using the staged file, never a second request to a possibly changing URL. */
async function inspectMp4(file: Blob) {
  const input = new Input({ formats: [MP4], source: new BlobSource(file, { useStreamReader: false }) });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video || !await video.getCodec() || !await video.getCodedWidth() || !await video.getCodedHeight())
      throw Error('Missing video');
    const audio = await input.getPrimaryAudioTrack();
    let frameDuration = 0;
    for (const track of audio ? [video, audio] : [video]) {
      const sink = new EncodedPacketSink(track);
      const last = await sink.getPacket(Infinity);
      if (!(await sink.getFirstPacket())?.data.length || !last?.data.length)
        throw Error('Missing packet');
      if (track === video && Number.isFinite(last.duration)) frameDuration = last.duration;
    }
    const duration = await video.computeDuration();
    if (!Number.isFinite(duration) || duration <= 0) throw Error('Missing video duration');
    return {duration, frameDuration};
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
      const response = await fetcher(url, { signal, headers: ranged ? { Range: `bytes=${outputBytes}-${end}` } : {} });
      const reader = response.body?.getReader();
      if (!reader) throw Error('download-direct-invalid');
      const abort = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
        if (plan.selection.output !== 'mp4' && contentType && nonMediaContentType.test(contentType))
          throw Error('download-direct-invalid');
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
        if (response.status === 200 && expected !== undefined && Number.isSafeInteger(expected) && expected > 0) total ??= expected;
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
  const observed = plan.selection.direct?.duration;
  if (plan.selection.output === 'mp4') {
    const { duration, frameDuration } = await inspectMp4(file);
    // A prefix ending on a fragment boundary can parse as a standalone movie.
    // Allow one video frame, plus a small margin for edit lists and audio priming.
    if (observed !== undefined && duration + Math.max(0.05, frameDuration) + 0.001 < observed)
      throw Error('download-truncated-media');
    signal.throwIfAborted();
    return { bytes: outputBytes, duration };
  }
  const prefix = await file.slice(0, 512).text();
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(prefix)) throw Error('download-direct-invalid');
  signal.throwIfAborted();
  return { bytes: outputBytes, ...(observed !== undefined ? { duration: observed } : {}) };
}

export const copyDirectFile = copyDirectMp4;
