import { readManifestBody, MAX_MANIFEST_BYTES } from '../manifests/response.ts';
import { parseDownloadDash } from './dash-plan.ts';
import { parseDownloadHls } from './hls-plan.ts';
import { playlistReadFailure, safeFailureCode } from './errors.ts';
import { httpUrl, validSelection } from './validation.ts';
import type { DownloadPlan, DownloadSelection, ResourceFetch } from './model.ts';

async function fetchManifestText(url: string, fetcher: ResourceFetch, signal: AbortSignal): Promise<{ text: string; finalUrl: string }> {
  signal.throwIfAborted();
  let response: Response;
  try { response = await fetcher(url, { signal, credentials: 'include', redirect: 'follow' }); }
  catch (error) { signal.throwIfAborted(); throw playlistReadFailure(error, 'download-playlist-fetch-failed'); }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw playlistReadFailure(`download-http:${response.status}`, 'download-playlist-fetch-failed');
  }
  const finalUrl = response.url || url;
  if (!httpUrl(finalUrl)) { void response.body?.cancel().catch(() => {}); throw new Error('download-playlist-redirect'); }
  let text: string;
  try { text = await readManifestBody(response, MAX_MANIFEST_BYTES, signal); }
  catch (error) { signal.throwIfAborted(); throw playlistReadFailure(error, 'download-playlist-body-invalid'); }
  return { text, finalUrl };
}

function deduplicateResources(plan: DownloadPlan): void {
  const grants = new Set<string>();
  plan.resources = plan.resources.filter(grant => {
    const key = JSON.stringify([grant.url, grant.range?.start ?? null, grant.range?.end ?? null]);
    if (grants.has(key)) return false;
    grants.add(key); return true;
  });
}

async function resolveDashPlan(selection: DownloadSelection, fetcher: ResourceFetch, signal: AbortSignal): Promise<DownloadPlan> {
  const plan: DownloadPlan = { selection: structuredClone(selection), manifests: [], resources: [] };
  const { text, finalUrl } = await fetchManifestText(selection.sourceUrl, fetcher, signal);
  let dash: ReturnType<typeof parseDownloadDash>;
  try { dash = parseDownloadDash(text, selection.sourceUrl, finalUrl); }
  catch (error) {
    if (error instanceof Error && (safeFailureCode(error.message) || /^(?:Unsupported|Protected|A complete|Malformed)/.test(error.message))) throw error;
    throw new Error('Unsupported or malformed DASH download manifest');
  }
  const explicit = selection.requestedVariantId !== undefined;
  const video = explicit
    ? dash.videos.find(v => v.id === selection.requestedVariantId || v.representationId === selection.requestedVariantId)
    : [...dash.videos].filter(v => v.mp4Supported)
        .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0] ?? dash.videos[0];
  if (!video || explicit && (selection.width !== undefined && video.width !== selection.width || selection.height !== undefined && video.height !== selection.height)) {
    throw new Error('Selected video rendition is unavailable');
  }
  if (!video.mp4Supported) throw new Error('Unsupported DASH container format');
  delete plan.selection.width; delete plan.selection.height;
  if (video.width !== undefined) plan.selection.width = video.width;
  if (video.height !== undefined) plan.selection.height = video.height;
  delete plan.selection.audioUrl;

  const videoTrackUrl = video.format === 'hls' ? 'dash:video' : video.mediaUrl!;
  if (video.format === 'hls') plan.manifests.push({ url: videoTrackUrl, text: video.playlistText! });
  plan.resources.push(...video.resources);

  const mp4Audios = dash.audios.filter(a => a.mp4Supported);
  const chosenAudio = [...mp4Audios].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];
  if (dash.audios.length > 0 && !chosenAudio) {
    throw new Error('Unsupported DASH audio container format');
  }
  let audioTrack: { url: string; format: 'hls' | 'mp4' } | undefined;
  if (chosenAudio) {
    const audioTrackUrl = chosenAudio.format === 'hls' ? 'dash:audio' : chosenAudio.mediaUrl!;
    if (chosenAudio.format === 'hls') plan.manifests.push({ url: audioTrackUrl, text: chosenAudio.playlistText! });
    plan.resources.push(...chosenAudio.resources);
    audioTrack = { url: audioTrackUrl, format: chosenAudio.format };
  }

  plan.tracks = { video: { url: videoTrackUrl, format: video.format }, ...(audioTrack ? { audio: audioTrack } : {}) };
  plan.duration = video.duration ?? dash.duration;
  const budgetDuration = Math.max(plan.duration ?? 0, chosenAudio?.duration ?? 0) || undefined;
  const aggregateBandwidth = (video.bandwidth ?? 0) + (chosenAudio?.bandwidth ?? 0);
  const declared = aggregateBandwidth > 0 && budgetDuration ? Math.ceil(aggregateBandwidth * budgetDuration / 8) : NaN;
  const bytes = plan.resources.length && plan.resources.every(grant => grant.range)
    ? plan.resources.reduce((total, grant) => total + (grant.range!.end - grant.range!.start + 1), 0)
    : declared;
  if (Number.isSafeInteger(bytes) && bytes > 0) plan.estimatedMediaBytes = bytes;
  deduplicateResources(plan);
  signal.throwIfAborted();
  return plan;
}

/** Resolve just the requested video and declared companion audio under explicit grants. */
export async function resolveDownloadPlan(selection: DownloadSelection, fetcher: ResourceFetch, signal: AbortSignal): Promise<DownloadPlan> {
  if (!validSelection(selection)) throw new Error('Invalid download selection');
  signal.throwIfAborted();
  if (selection.protocol === 'dash') return resolveDashPlan(selection, fetcher, signal);
  const plan: DownloadPlan = { selection: structuredClone(selection), manifests: [], resources: [] };
  if (selection.direct) {
    plan.resources.push({ url: selection.sourceUrl });
    plan.estimatedMediaBytes = selection.direct.bytes;
    plan.duration = selection.direct.duration;
    return plan;
  }
  const loaded = new Map<string, { playlist: ReturnType<typeof parseDownloadHls>; finalUrl: string }>();
  const load = async (url: string) => {
    signal.throwIfAborted();
    const cached = loaded.get(url);
    if (cached) return cached;
    const { text, finalUrl } = await fetchManifestText(url, fetcher, signal);
    let playlist: ReturnType<typeof parseDownloadHls>;
    try { playlist = parseDownloadHls(text, url, finalUrl); }
    catch (error) {
      // Parser messages are fixed diagnostics; never surface input or transport URL values.
      if (error instanceof Error && (safeFailureCode(error.message) || /^(?:Unsupported|Protected|A complete)/.test(error.message))) throw error;
      throw new Error('Unsupported or malformed HLS download manifest');
    }
    const result = { playlist, finalUrl };
    loaded.set(url, result); loaded.set(finalUrl, result);
    for (const alias of new Set([url, finalUrl])) plan.manifests.push({ url: alias, text: playlist.text });
    return result;
  };
  const source = await load(selection.sourceUrl);
  let videoUrl = source.finalUrl;
  let audioUrl: string | undefined;
  let bandwidth: number | undefined;
  if (source.playlist.master) {
    const explicit = selection.requestedVariantId !== undefined;
    const video = explicit ? source.playlist.videos.find(v => v.originalUrl === selection.videoUrl || v.url === selection.videoUrl) :
      [...source.playlist.videos].sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || b.bandwidth - a.bandwidth)[0];
    if (!video || explicit && (selection.width !== undefined && video.width !== selection.width || selection.height !== undefined && video.height !== selection.height))
      throw new Error('Selected video rendition is unavailable');
    delete plan.selection.width; delete plan.selection.height;
    if (video.width !== undefined) plan.selection.width = video.width;
    if (video.height !== undefined) plan.selection.height = video.height;
    videoUrl = video.url;
    bandwidth = video.bandwidth;
    if (video.audioGroup) {
      const audio = source.playlist.audio.filter(a => a.group === video.audioGroup);
      const defaults = audio.filter(a => a.default);
      const chosen = defaults.length === 1 ? defaults[0] : audio.length === 1 ? audio[0] : undefined;
      if (!chosen) throw new Error('Declared audio rendition is missing or ambiguous');
      audioUrl = chosen.url;
    }
  } else if (selection.videoUrl !== selection.sourceUrl || selection.audioUrl) throw new Error('Selected video rendition is unavailable');
  const video = source.playlist.master ? await load(videoUrl) : source;
  if (video.playlist.master) throw new Error('Unsupported nested video master');
  plan.selection.videoUrl = video.finalUrl;
  delete plan.selection.audioUrl;
  plan.duration = video.playlist.duration;
  let budgetDuration = plan.duration;
  plan.resources.push(...video.playlist.resources);
  if (audioUrl) {
    const audio = await load(audioUrl);
    if (audio.playlist.master) throw new Error('Unsupported nested audio master');
    plan.selection.audioUrl = audio.finalUrl;
    budgetDuration = Math.max(budgetDuration ?? 0, audio.playlist.duration ?? 0);
    plan.resources.push(...audio.playlist.resources);
  }
  // BANDWIDTH is aggregate for the rendition combination, including companion audio.
  // Never infer media length from manifest text, dimensions, or a subset of range grants.
  const declared = Math.ceil((bandwidth ?? NaN) * (budgetDuration ?? NaN) / 8);
  const bytes = plan.resources.length && plan.resources.every(grant => grant.range) ?
    plan.resources.reduce((total, grant) => total + (grant.range!.end - grant.range!.start + 1), 0) : declared;
  if (Number.isSafeInteger(bytes) && bytes > 0) plan.estimatedMediaBytes = bytes;
  deduplicateResources(plan);
  signal.throwIfAborted();
  return plan;
}
