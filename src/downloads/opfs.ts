import type { SeekableOutput } from './model.ts';
import { storageIoError } from './storage.ts';

/** The native synchronous OPFS handle is available in a dedicated worker. */
export interface OpfsAccessHandle {
  write(data: Uint8Array, options: { at: number }): number;
  flush(): void;
  close(): void;
}

export class OpfsOutput implements SeekableOutput {
  private closed = false;
  private readonly handle: OpfsAccessHandle;
  private readonly limit: number;
  constructor(handle: OpfsAccessHandle, limit = Number.MAX_SAFE_INTEGER) { this.handle = handle; this.limit = limit; }

  async write(data: Uint8Array, position: number): Promise<void> {
    if (this.closed) throw new Error('OPFS output is closed');
    if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(position + data.length))
      throw new Error('Invalid output position');
    if (position + data.length > this.limit) throw new Error('download-storage-insufficient');
    let written = 0;
    while (written < data.length) {
      let count: number;
      try { count = this.handle.write(data.subarray(written), { at: position + written }); }
      catch (error) { throw storageIoError(error); }
      if (!Number.isSafeInteger(count) || count <= 0 || count > data.length - written)
        throw new Error('download-storage-write-failed');
      written += count;
    }
  }

  async flush(): Promise<void> {
    if (this.closed) throw new Error('OPFS output is closed');
    try { this.handle.flush(); } catch (error) { throw storageIoError(error); }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { this.handle.close(); } catch (error) { throw storageIoError(error); }
  }
}

/** Creates a fresh temporary file; callers may getFile only after the engine closes it. */
export async function createOpfsOutput(directory: FileSystemDirectoryHandle, filename: string, limit?: number): Promise<OpfsOutput> {
  if (!filename || filename === '.' || filename === '..' || /[\\/\x00]/.test(filename))
    throw new Error('Invalid OPFS filename');
  try {
    const file = await directory.getFileHandle(filename, { create: true });
    // TS's window DOM declarations omit the worker-only synchronous API.
    const handle = await (file as FileSystemFileHandle & {
      createSyncAccessHandle(): Promise<OpfsAccessHandle & { truncate(size: number): void }>;
    }).createSyncAccessHandle();
    try { handle.truncate(0); return new OpfsOutput(handle, limit); }
    catch (error) { handle.close(); throw error; }
  } catch (error) { throw storageIoError(error); }
}
