import { BufferSource, CustomPathedSource, CustomSource, HLS_FORMATS, Input, MP4 } from 'mediabunny';
import type { SourceRef } from 'mediabunny';
import type { DownloadPlan, ResourceFetch, ResourceGrant } from './model.ts';
import { parseDownloadHls } from './hls-plan.ts';
import { RemuxReadCache } from './remux-read-cache.ts';
import type { ReadMetrics, ReadOptions } from './remux-read-cache.ts';
import { httpUrl } from './validation.ts';

/** Mediabunny source ownership; child-source caches and retries stay disabled. */
export class RemuxSourceAdapter {
  private readonly plan: DownloadPlan;
  private readonly signal: AbortSignal;
  private readonly inputs = new Set<Input>();
  private readonly sources = new Map<string, CustomSource>();
  private readonly refs: SourceRef[] = [];
  private readonly reads: RemuxReadCache;
  readonly metrics: Readonly<ReadMetrics>;
  private backgroundError: unknown;
  private disposed = false;
  private segmentGate?: (url: string) => Promise<void>;
  private readonly segmentUrls = new Set<string>();
  constructor(plan: DownloadPlan, fetcher: ResourceFetch,
    signal: AbortSignal, onBytes: (bytes: number) => void, options: ReadOptions = {}) {
    this.plan = plan; this.signal = signal;
    this.reads = new RemuxReadCache(plan, fetcher, signal, onBytes, options);
    this.metrics = this.reads.metrics;
    signal.addEventListener('abort', this.dispose, { once: true });
    if (signal.aborted) this.dispose();
  }

  check(): void {
    this.reads.check();
    if (this.backgroundError) throw this.backgroundError;
  }

  readonly fetch: ResourceFetch = async (input, init) => { this.check(); return this.reads.fetch(input, init); };
  settled(): Promise<void> { return this.reads.settled(); }

  /** Inspect the selected initialization and first fragment through the
   * same validated cache and exact range grants used by packet reads. */
  async metadataPrefix(grant: ResourceGrant) {
    const reader = this.reads.reader(grant.url);
    const start = grant.range?.start ?? 0;
    const end = grant.range ? grant.range.end + 1 : await reader.getSize();
    return reader.read(start, Math.min(end, start + 256 * 1024));
  }

  setSegmentGate(gate: (url: string) => Promise<void>): void {
    this.check();
    const hlsUrls = this.plan.tracks
      ? new Set([this.plan.tracks.video, this.plan.tracks.audio].filter(t => t?.format === 'hls').map(t => t!.url))
      : new Set([this.plan.selection.videoUrl, this.plan.selection.audioUrl]);
    for (const url of hlsUrls) {
      const manifest = this.plan.manifests.find(entry => entry.url === url);
      if (!manifest) continue;
      const baseUrl = httpUrl(manifest.url) ? manifest.url : this.plan.selection.sourceUrl;
      const parsed = parseDownloadHls(manifest.text, baseUrl, baseUrl);
      for (const line of parsed.text.split('\n')) if (line && !line.startsWith('#')) this.segmentUrls.add(line);
    }
    this.segmentGate = gate;
  }

  private resourceSource(url: string): CustomSource {
    let child = this.sources.get(url);
    if (!child) {
      child = new CustomSource({ ...this.reads.reader(url), maxCacheSize: 0,
        handleUnhandledError: error => { this.backgroundError ??= error; } });
      this.refs.push(child.ref()); this.sources.set(url, child);
    }
    return child;
  }

  open(url: string, probeText?: string, format: 'hls' | 'mp4' = 'hls'): Input {
    this.check();
    if (format === 'mp4') {
      if (!this.plan.resources.some(resource => resource.url === url)) throw new Error('Media resource is outside the download plan');
      const input = new Input({ source: this.resourceSource(url), formats: [MP4] });
      this.inputs.add(input);
      return input;
    }
    if (!this.plan.manifests.some(manifest => manifest.url === url)) throw new Error('Selected playlist is missing');
    const source = new CustomPathedSource(url, async request => {
      if (request.isRoot && probeText !== undefined) return new BufferSource(new TextEncoder().encode(probeText));
      const manifest = this.plan.manifests.find(entry => entry.url === request.path);
      if (manifest) return new BufferSource(new TextEncoder().encode(manifest.text));
      if (!this.plan.resources.some(resource => resource.url === request.path)) throw new Error('Media resource is outside the download plan');
      // Probe Inputs bypass only their own gate, including while another Input awaits validation.
      if (probeText === undefined && this.segmentUrls.has(request.path)) await this.segmentGate?.(request.path);
      this.check();
      return this.resourceSource(request.path);
    });
    const input = new Input({ source, formats: HLS_FORMATS }); this.inputs.add(input); return input;
  }

  release(input: Input): void { input.dispose(); this.inputs.delete(input); }

  readonly dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    this.reads.dispose();
    this.signal.removeEventListener('abort', this.dispose);
    for (const input of this.inputs) input.dispose();
    for (const ref of this.refs) ref.free();
    this.inputs.clear(); this.refs.length = 0; this.sources.clear();
    this.segmentUrls.clear(); this.segmentGate = undefined;
  };
}
