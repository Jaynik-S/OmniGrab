import { safeStorageCode, storageFailureMessage } from './storage.ts';
import type { DownloadFailure, DownloadFailureStage } from './model.ts';

const messages: Record<string,string> = {
 'download-playlist-fetch-failed':'The playlist could not be retrieved. Reload the source page and retry.',
 'download-playlist-body-invalid':'The playlist could not be read as UTF-8 text. Reload the source page or choose another source.',
 'download-playlist-limit':'The playlist exceeds the supported size or reference limit. Choose another source.',
 'download-playlist-redirect':'The playlist redirected to an unsupported address. Choose another source.',
 'download-hls-protected':'This playlist contains protected media. Choose an unprotected source.',
 'download-hls-incomplete':'The playlist is still live or incomplete. Retry when the full recording is available.',
 'download-hls-unsupported':'The playlist uses unsupported HLS features. Choose another quality or source.',
 'download-hls-malformed':'The response is not a valid HLS playlist. Refresh the source page and retry.',
 'download-dash-protected':'This DASH manifest contains protected media. Choose an unprotected source.',
 'download-dash-incomplete':'The DASH manifest is still live or incomplete. Retry when the full recording is available.',
 'download-dash-unsupported':'The DASH manifest uses unsupported DASH features. Choose another quality or source.',
 'download-dash-malformed':'The response is not a valid DASH manifest. Refresh the source page and retry.',
 'download-video-unavailable':'The selected video quality is no longer available. Rescan and select a current quality.',
 'download-audio-unavailable':'The playlist does not identify a usable audio rendition. Choose another quality or source.',
 'download-remux-failed':'The media could not be packaged into MP4. Choose another quality or source.',
 'download-direct-invalid':'The response is not a complete, playable media file. Refresh the source page or choose another source.',
 'download-direct-failed':'The media file could not be copied. Refresh the source page and retry.',
 'download-output-invalid':'The temporary file is missing, empty or incomplete. Check available disk space and retry.',
 'download-attachment-timeout':'The page did not connect in time. Refresh it and retry.',
 'download-processing-failed':'An unexpected download error occurred. Refresh the source page and retry.',
 'download-worker-protocol-invalid':'The processing worker returned an invalid message. Reload the extension and retry.',
 'download-worker-request-limit':'Too many media requests were pending. Retry the download.',
 'download-stale-selection':'The video selection is out of date. Rescan the page and choose the video again.',
 'download-host-start-failed':'The download could not start. Reload the page and retry.',
 'download-host-lost':'The download process stopped. Retry the download.',
 'download-bootstrap-interrupted':'Download startup was interrupted. Retry the download.',
 'download-browser-interrupted':'Chrome interrupted the save. Check the Downloads folder and retry.',
 'download-media-read-failed':'A media segment could not be read after three attempts. Retry the download.',
 'download-media-changed':'The media changed between requests. Refresh the source page and retry.',
 'download-fetch-failed':'The media request failed. Refresh the source page or choose another source.',
 'download-network-error':'A network request was interrupted. Retry when the connection is stable.',
 'download-timeout':'A request timed out. Retry the download.',
 'download-worker-fetch-failed':'A media request could not be completed. Retry the download.',
 'download-worker-lost':'The processing worker stopped responding. Retry the download.',
 'download-worker-stalled':'Media processing stopped making progress. Retry the download.',
 'download-canceled':'Download canceled.',
 'download-track-missing':'The source does not contain both the required video and audio tracks.',
 'download-codec-unsupported':'This source uses an unsupported video or audio codec.',
 'download-dimensions-mismatch':'The video resolution differs from the selected quality. Rescan and choose another quality.',
 'download-configuration-invalid':'The video or audio configuration is invalid. Choose another quality or source.',
 'download-configuration-changed':'The source changes its video or audio configuration between segments.',
 'download-truncated-media':'The source ended before its declared video or audio duration.',
};
const transportFailures = new Set([
 'download-range-mismatch','download-range-invalid','download-body-limit','download-body-truncated','download-encoding',
 'download-request-grant-invalid','download-grants-invalid','download-url-invalid','download-opaque','download-whole-length-required',
 'download-chunk-invalid','download-ack-invalid','download-headers-invalid','download-chunk-order-invalid','download-end-invalid',
 'download-error-invalid','download-message-binding-invalid','download-message-invalid','download-stale-document',
 'download-port-disconnected','download-page-unavailable','download-request-queue-limit','download-queue-limit','download-aborted',
]);
const httpCode = /^download-(playlist|media)-http-([45][0-9]{2})$/;
/** Only fixed public diagnostics cross worker and UI boundaries; raw errors may contain signed URLs. */
export function safeFailureCode(value: unknown): string | undefined {
 if(typeof value!=='string')return;
 return safeStorageCode(value) ?? (Object.hasOwn(messages,value) || transportFailures.has(value) || httpCode.test(value) ? value : undefined);
}
export function failureMessage(code: string): string | undefined {
 if(Object.hasOwn(messages,code))return messages[code];
 if(transportFailures.has(code))return 'The source context or media response failed validation. Refresh the page or choose another source.';
 const http=httpCode.exec(code);
 if(http)return `The ${http[1]} server returned HTTP ${http[2]}. Refresh the source page and retry.`;
 return storageFailureMessage(code);
}
/** Preserve the enclosing operation for shared transport failures such as timeouts. */
export function failureStage(code: string, operation: DownloadFailureStage = 'remux'): DownloadFailureStage {
 if(safeStorageCode(code))return 'storage';
 if(code.startsWith('download-playlist-')||code.startsWith('download-hls-')||code.startsWith('download-dash-'))return 'playlist';
 if(code.startsWith('download-media-')||code.startsWith('download-direct-'))return 'media';
 if(['download-stale-selection','download-video-unavailable','download-audio-unavailable'].includes(code))return 'selection';
 if(['download-host-start-failed','download-bootstrap-interrupted','download-attachment-timeout'].includes(code))return 'startup';
 if(code==='download-browser-interrupted')return 'saving';
 if(code==='download-output-invalid')return 'finalizing';
 if(transportFailures.has(code)||['download-network-error','download-timeout','download-fetch-failed','download-worker-fetch-failed'].includes(code))
  return operation==='playlist'||operation==='startup'?operation:'media';
 return operation;
}

export function downloadFailure(value: unknown, operation?: DownloadFailureStage): DownloadFailure {
 const code=safeFailureCode(value) ?? 'download-processing-failed';
 const detail: DownloadFailure={code,message:failureMessage(code)!,stage:failureStage(code,operation)};
 const http=httpCode.exec(code);
 if(http)detail.httpStatus=Number(http[2]);
 return detail;
}
export function processingFailureCode(error: unknown, fallback='download-processing-failed'): string {
 if(error instanceof Error && error.name==='TimeoutError')return 'download-timeout';
 const message=error instanceof Error?error.message:error;
 const safe=safeFailureCode(message);if(safe)return safe;
 const http=typeof message==='string'&&/^download-http:([45][0-9]{2})$/.exec(message);
 if(http)return `download-media-http-${http[1]}`;
 if(typeof message==='string') {
  if(message==='Invalid download selection')return 'download-stale-selection';
  if(message==='Selected video rendition is unavailable')return 'download-video-unavailable';
  if(message==='Declared audio rendition is missing or ambiguous')return 'download-audio-unavailable';
  if(message==='Protected HLS is unsupported')return 'download-hls-protected';
  if(message==='A complete HLS media playlist is required')return 'download-hls-incomplete';
  if(message==='Unsupported HLS reference limit')return 'download-playlist-limit';
  if(message==='Unsupported or malformed HLS download manifest')return 'download-hls-malformed';
  if(/^Unsupported (?:HLS |nested |media after HLS |duplicate HLS )/.test(message))return 'download-hls-unsupported';
  if(message==='Protected DASH is unsupported')return 'download-dash-protected';
  if(message==='A complete DASH VOD manifest is required')return 'download-dash-incomplete';
  if(message==='Unsupported DASH reference limit')return 'download-playlist-limit';
  if(message==='Unsupported or malformed DASH download manifest'||/^Malformed DASH/.test(message))return 'download-dash-malformed';
  if(/^Unsupported (?:multi-period )?DASH/.test(message))return 'download-dash-unsupported';
  if(message==='Required video or audio track is missing')return 'download-track-missing';
  if(message==='Unsupported video/audio codec or decoder configuration')return 'download-codec-unsupported';
  if(message==='Selected video dimensions do not match the media')return 'download-dimensions-mismatch';
  if(message==='Invalid video/audio configuration')return 'download-configuration-invalid';
  if(message==='Selected playlist is missing'||message==='Selected playlist must contain media')return 'download-hls-malformed';
  if(message==='Media resource is outside the download plan')return 'download-request-grant-invalid';
  if(['Invalid media response range','Media response ignored range','Media response does not cover requested range'].includes(message))return 'download-range-mismatch';
  if(message==='Encoded media range is unsupported')return 'download-encoding';
  if(message==='Invalid media response length'||message==='Truncated media response')return 'download-body-truncated';
  if(message==='Media read limit exceeded')return 'download-body-limit';
  if(/^(?:Video decoder configuration or dimensions|Audio decoder configuration) change/.test(message))return 'download-configuration-changed';
  if(message==='Truncated video or audio track'||message==='Invalid or truncated media packet')return 'download-truncated-media';
 }
 return fallback;
}

/** Transport may reject at headers or while streaming a playlist, before a Response reaches the planner. */
export function playlistReadFailure(error: unknown, fallback: 'download-playlist-fetch-failed' | 'download-playlist-body-invalid'): Error {
 const code=processingFailureCode(error,fallback);
 if(code==='download-body-limit'||error instanceof Error&&error.message==='manifest-size-limit')return Error('download-playlist-limit');
 return Error(code.replace(/^download-media-http-/, 'download-playlist-http-'));
}
