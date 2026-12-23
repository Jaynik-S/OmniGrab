const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < KB) return `${Math.round(bytes)} B`;
  if (bytes < MB) return `${(bytes / KB).toFixed(1)} KB`;
  if (bytes < GB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / GB).toFixed(2)} GB`;
}

export function formatBytePair(done: number, total: number): string {
  if (!Number.isFinite(done) || done < 0 || !Number.isFinite(total) || total < 0) {
    return `${formatBytes(done)} / ${formatBytes(total)}`;
  }
  if (done >= GB && total >= GB) return `${(done / GB).toFixed(2)} / ${(total / GB).toFixed(2)} GB`;
  if (done >= MB && done < GB && total >= MB && total < GB) return `${(done / MB).toFixed(1)} / ${(total / MB).toFixed(1)} MB`;
  if (done >= KB && done < MB && total >= KB && total < MB) return `${(done / KB).toFixed(1)} / ${(total / KB).toFixed(1)} KB`;
  return `${formatBytes(done)} / ${formatBytes(total)}`;
}

export function formatBitrate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 bps';
  if (bps < 1_000) return `${Math.round(bps)} bps`;
  if (bps < 1_000_000) return `${Math.round(bps / 1_000)} kbps`;
  if (bps < 1_000_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${(bps / 1_000_000_000).toFixed(2)} Gbps`;
}

export function formatDuration(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remaining = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${remaining}` : `${minutes}:${remaining}`;
}
