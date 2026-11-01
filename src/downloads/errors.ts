import { safeStorageCode, storageFailureMessage } from './storage.ts';

const messages: Record<string,string> = {
 'download-media-read-failed':'A media segment could not be read after three attempts. Retry the download.',
 'download-fetch-failed':'The media request failed. Refresh the source page or choose another source.',
 'download-network-error':'A network request was interrupted. Retry when the connection is stable.',
 'download-timeout':'A media request timed out. Retry the download.',
 'download-worker-fetch-failed':'A media request could not be completed. Retry the download.',
 'download-worker-lost':'The processing worker stopped responding. Retry the download.',
 'download-worker-stalled':'Media processing stopped making progress. Retry the download.',
 'download-canceled':'Download canceled.',
 'download-track-missing':'The source does not contain both the required video and audio tracks.',
 'download-codec-unsupported':'This source uses an unsupported video or audio codec.',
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
/** Only fixed public diagnostics cross worker and UI boundaries; raw errors may contain signed URLs. */
export function safeFailureCode(value: unknown): string | undefined {
 if(typeof value!=='string')return;
 return safeStorageCode(value) ?? (Object.hasOwn(messages,value) || transportFailures.has(value) || /^download-media-http-[45][0-9]{2}$/.test(value) ? value : undefined);
}
export function failureMessage(code: string): string | undefined {
 return storageFailureMessage(code) ?? messages[code] ?? (transportFailures.has(code) ? 'The source context or media response failed validation. Refresh the page or choose another source.' : undefined) ?? (/^download-media-http-[45][0-9]{2}$/.test(code) ?
  `The media server returned HTTP ${code.slice(-3)}. Refresh the source page and retry.` : undefined);
}
export function processingFailureCode(error: unknown, fallback='download-processing-failed'): string {
 const message=error instanceof Error?error.message:error;
 const safe=safeFailureCode(message);if(safe)return safe;
 const http=typeof message==='string'&&/^download-http:([45][0-9]{2})$/.exec(message);
 if(http)return `download-media-http-${http[1]}`;
 if(typeof message==='string') {
  if(message==='Required video or audio track is missing')return 'download-track-missing';
  if(message==='Unsupported video/audio codec or decoder configuration')return 'download-codec-unsupported';
  if(/^(?:Video decoder configuration or dimensions|Audio decoder configuration) change/.test(message))return 'download-configuration-changed';
  if(message==='Truncated video or audio track'||message==='Invalid or truncated media packet')return 'download-truncated-media';
 }
 return fallback;
}
