import {
  EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource, Mp4OutputFormat, Output, StreamTarget,
} from 'mediabunny';
import { RemuxSourceAdapter } from './remux-source.ts';
import { prepareSegmentValidation } from './remux-validation.ts';
import { normalizeMovieTiming } from './mp4-timing.ts';
import type { DownloadPlan, RemuxProgress, RemuxResult, ResourceFetch, SeekableOutput } from './model.ts';

export interface RemuxOptions {
  fetcher: ResourceFetch;
  output: SeekableOutput;
  signal: AbortSignal;
  onProgress?: (progress: RemuxProgress) => void;
}

/** Copies the selected clear HLS packets; never invokes a decoder, encoder, or conversion fallback. */
export async function remuxToMp4(plan: DownloadPlan, options: RemuxOptions): Promise<RemuxResult> {
  const { output: disk, signal, onProgress, fetcher } = options;
  let muxer: Output | undefined;
  let completed = false;
  let inputBytes = 0;
  let outputBytes = 0;
  let seconds = 0;
  const sources = new RemuxSourceAdapter(plan, fetcher, signal, bytes => { inputBytes += bytes; progress('processing'); });
  const progress = (phase: RemuxProgress['phase']) => onProgress?.({ phase, inputBytes, outputBytes, seconds, duration: plan.duration });
  const check = () => sources.check();
  try {
    check();
    const requireAudio = Boolean(plan.selection.audioUrl);
    const videoInput = sources.open(plan.selection.videoUrl);
    const audioInput = plan.selection.audioUrl && plan.selection.audioUrl !== plan.selection.videoUrl ? sources.open(plan.selection.audioUrl) : videoInput;
    const video = await videoInput.getPrimaryVideoTrack();
    const audio = await audioInput.getPrimaryAudioTrack();
    check();
    if (!video || (requireAudio && !audio)) throw new Error('Required video or audio track is missing');
    const [videoCodec, videoConfig] = await Promise.all([video.getCodec(), video.getDecoderConfig()]);
    // MPEG-TS uses Annex B AVC and ADTS AAC (no description). The MP4 muxer validates
    // their priming packets and derives AVCC/AudioSpecificConfig without re-encoding.
    if (videoCodec !== 'avc' || !videoConfig || !/^avc[13]\./.test(videoConfig.codec))
      throw new Error('Unsupported video/audio codec or decoder configuration');
    const width = await video.getCodedWidth(); const height = await video.getCodedHeight();
    if (plan.selection.width !== undefined && width !== plan.selection.width || plan.selection.height !== undefined && height !== plan.selection.height)
      throw new Error('Selected video dimensions do not match the media');
    if (!width || !height) throw new Error('Invalid video/audio configuration');
    let audioMeta: { codec: 'aac'; config: NonNullable<Awaited<ReturnType<NonNullable<typeof audio>['getDecoderConfig']>>> } | undefined;
    if (audio) {
      const [audioCodec, audioConfig] = await Promise.all([audio.getCodec(), audio.getDecoderConfig()]);
      if (audioCodec !== 'aac' || !audioConfig || !/^mp4a\.40\./.test(audioConfig.codec))
        throw new Error('Unsupported video/audio codec or decoder configuration');
      if (!audioConfig.numberOfChannels || !audioConfig.sampleRate) throw new Error('Invalid video/audio configuration');
      audioMeta = { codec: audioCodec, config: audioConfig };
    }
    const videoLead = await prepareSegmentValidation(plan, sources, video, audio ?? undefined);
    const videoSource = new EncodedVideoPacketSource(videoCodec);
    const audioSource = audioMeta ? new EncodedAudioPacketSource(audioMeta.codec) : undefined;
    let moviePatch: { data: Uint8Array; position: number } | undefined;
    muxer = new Output({ format: new Mp4OutputFormat({ fastStart: false, onMoov(data, position) {
      if (normalizeMovieTiming(data)) moviePatch = { data, position };
    } }), target: new StreamTarget(new WritableStream({
      async write(chunk) {
        check(); await disk.write(chunk.data, chunk.position); check();
        outputBytes = Math.max(outputBytes, chunk.position + chunk.data.byteLength);
      },
    })) });
    muxer.addVideoTrack(videoSource);
    if (audioSource) muxer.addAudioTrack(audioSource);
    await muxer.start();
    const videoSink = new EncodedPacketSink(video);
    const audioSink = audio ? new EncodedPacketSink(audio) : undefined;
    let v = await videoSink.getFirstPacket();
    let a = audioSink ? await audioSink.getFirstPacket() : null;
    let firstVideo = true; let firstAudio = true;
    let videoDuration = 0; let audioDuration = 0; let start = Infinity; let finish = -Infinity;
    let videoPacketDuration = 0; let audioPacketDuration = 0;
    while (v || a) {
      check();
      // Keep only one packet from each track. Each sink advances in decode order, even for B frames.
      const takeVideo = v && (!a || v.timestamp + videoLead <= a.timestamp);
      const packet = takeVideo ? v! : a!;
      if (!Number.isFinite(packet.timestamp) || !Number.isFinite(packet.duration) || packet.duration <= 0 || !packet.data.length)
        throw new Error('Invalid or truncated media packet');
      const timestamp = packet.timestamp + (takeVideo ? videoLead : 0);
      start = Math.min(start, timestamp); finish = Math.max(finish, timestamp + packet.duration);
      if (takeVideo) {
        // Advance the sink with the original packet. Only the muxer sees the
        // adjusted presentation time. clone shares the encoded payload.
        await videoSource.add(videoLead ? packet.clone({ timestamp }) : packet, firstVideo ? { decoderConfig: videoConfig } : undefined);
        videoPacketDuration = Math.max(videoPacketDuration, packet.duration);
        firstVideo = false; videoDuration += packet.duration; v = await videoSink.getNextPacket(packet);
      } else {
        await audioSource!.add(packet, firstAudio ? { decoderConfig: audioMeta!.config } : undefined);
        audioPacketDuration = Math.max(audioPacketDuration, packet.duration);
        firstAudio = false; audioDuration += packet.duration; a = await audioSink!.getNextPacket(packet);
      }
      seconds = finish - start; progress('processing');
    }
    check();
    // EXTINF may include the final partial frame/audio packet. Permit one packet's
    // quantization plus 1 ms rounding, rather than hiding a fixed 250 ms deficit.
    if (firstVideo || (audio && firstAudio) || plan.duration !== undefined &&
      (videoDuration + videoPacketDuration + 0.001 < plan.duration ||
        (audio && audioDuration + audioPacketDuration + 0.001 < plan.duration)))
      throw new Error('Truncated video or audio track');
    videoSource.close(); audioSource?.close(); progress('finalizing');
    await muxer.finalize(); check();
    // The muxer has drained its last write. Replace only the same-sized
    // movie metadata, leaving media bytes and all chunk locations intact.
    if (moviePatch) await disk.write(moviePatch.data, moviePatch.position);
    check(); await disk.flush();
    completed = true; progress('finalizing');
    return {
      bytes: outputBytes, duration: finish - start, video: { codec: videoCodec, width, height },
      ...(audioMeta ? { audio: { codec: audioMeta.codec, channels: audioMeta.config.numberOfChannels, sampleRate: audioMeta.config.sampleRate } } : {}),
    };
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    throw error;
  } finally {
    sources.dispose();
    await sources.settled();
    if (!completed && muxer && muxer.state !== 'finalized' && muxer.state !== 'canceled') await muxer.cancel().catch(() => {});
    await disk.close();
  }
}
