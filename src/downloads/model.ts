/** Browser download contracts. Direct media preserves its native container; HLS and clear-DASH produce an MP4. */
export const downloadOutputs = ['mp4', 'webm', 'mp3', 'm4a', 'aac', 'wav', 'flac', 'opus', 'ogg', 'weba'] as const;
export type DownloadOutput = typeof downloadOutputs[number];
export type DownloadProtocol = 'hls' | 'dash';
export interface DownloadStartRequest {
  requestId: string; tabId: number; epoch: number; mediaId: string;
  instance: number; variantId?: string; filename?: string;
}
export interface DownloadSelection {
  tabId: number; epoch: number; mediaId: string; instance: number;
  pageUrl: string; frameId: number; documentId: string;
  sourceUrl: string; videoUrl: string; audioUrl?: string;
  /** Omitted for HLS/direct to preserve serialized job compatibility; 'dash' for clear-DASH VOD. */
  protocol?: DownloadProtocol;
  /** Present for a single direct media file. Its observed content length may be unknown. */
  direct?: { bytes?: number; duration?: number };
  /** Undefined means the fresh master chooses its highest normal video. */
  requestedVariantId?: string;
  width?: number; height?: number; filename: string; output: DownloadOutput;
}
export interface ByteRange { start: number; end: number; }
export interface ResourceGrant { url: string; range?: ByteRange; }
export interface DownloadTrack { url: string; format: 'hls' | 'mp4'; }
export interface DownloadPlan {
  selection: DownloadSelection;
  /** Requested and final URL aliases share text whose resource URIs are absolute. */
  manifests: Array<{ url: string; text: string }>;
  resources: ResourceGrant[]; duration?: number;
  /** Approximate source size from bandwidth and duration or declared byte lengths. */
  estimatedMediaBytes?: number;
  /** In-memory track descriptors for remuxing (never persisted to DownloadStore). */
  tracks?: { video: DownloadTrack; audio?: DownloadTrack };
}
export type ResourceFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export interface SeekableOutput {
  write(data: Uint8Array, position: number): Promise<void>;
  flush(): Promise<void>; close(): Promise<void>;
}
export interface RemuxProgress {
  phase: 'processing' | 'finalizing'; inputBytes: number;
  outputBytes: number; seconds?: number; duration?: number;
  /** Estimate of input data only. It does not predict MP4 size or cap transfer counts. */
  estimatedMediaBytes?: number;
}
export interface RemuxResult {
  bytes: number; duration: number;
  video: { codec: string; width: number; height: number };
  audio?: { codec: string; channels: number; sampleRate: number };
}
export type DownloadPhase = 'queued' | 'resolving' | 'processing' | 'ready-to-save' | 'saving' |
  'complete' | 'failed' | 'canceled' | 'interrupted';
export interface DownloadAttachmentIdentity {
  jobId: string; capability: string; tabId: number; frameId: number; documentId: string;
}
export const failureStages = [
  'selection', 'startup', 'playlist', 'storage', 'media', 'remux', 'finalizing', 'saving', 'cleanup',
] as const;
export type DownloadFailureStage = typeof failureStages[number];
export interface DownloadFailure {
  code: string; message: string;
  /** Optional for jobs saved by previous builds. */
  stage?: DownloadFailureStage; httpStatus?: number;
}
export interface DownloadJob {
  version: 1; id: string; requestId: string; selection: DownloadSelection;
  phase: DownloadPhase; createdAt: number; updatedAt: number;
  progress: RemuxProgress;
  tempFile?: string; browserDownloadId?: number;
  attachment?: DownloadAttachmentIdentity;
  saveIntent?: { objectUrl: string; attemptedAt: number };
  failure?: DownloadFailure;
}
export interface DownloadState { version: 1; jobs: DownloadJob[]; }
