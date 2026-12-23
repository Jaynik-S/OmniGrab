import type { DownloadPlan, ResourceFetch } from './model.ts';
import { remuxToMp4 } from './remux.ts';
import { copyDirectMp4 } from './direct.ts';
import { createOpfsOutput } from './opfs.ts';
import { OPFS_NAMESPACE } from './host-protocol.ts';
import { storageIoError } from './storage.ts';
import { processingFailureCode, safeFailureCode } from './errors.ts';
import { createWorkerProgress } from './worker-progress.ts';

// A dedicated worker owns the exclusive synchronous OPFS writer; the host owns network IO.
const scope = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

const lifetime = new AbortController();
let counter = 0;

setInterval(() => scope.postMessage({ type: 'heartbeat' }), 1000);

const pending = new Map<
  number,
  {
    resolve: (response: Response) => void;
    reject: (error: unknown) => void;
    signal: AbortSignal;
    abort: () => void;
  }
>();

const fetcher: ResourceFetch = (input, init) =>
  new Promise((resolve, reject) => {
    if (pending.size >= 128) {
      reject(Error('download-worker-request-limit'));
      return;
    }
    const id = ++counter;
    const signal = AbortSignal.any([lifetime.signal, ...(init?.signal ? [init.signal] : [])]);
    const abort = () => {
      scope.postMessage({ type: 'abort-fetch', id });
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      }
    };
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    pending.set(id, { resolve, reject, signal, abort });
    signal.addEventListener('abort', abort, { once: true });
    scope.postMessage({
      type: 'fetch',
      id,
      url: input instanceof Request ? input.url : String(input),
      headers: [...new Headers(init?.headers)],
    });
  });

function receiveResponse(data: {
  id: number;
  error?: string;
  body?: ReadableStream<Uint8Array>;
  status: number;
  headers: [string, string][];
  url: string;
}) {
  const entry = pending.get(data.id);
  if (!entry) {
    void data.body?.cancel();
    return;
  }
  pending.delete(data.id);

  if (data.error) {
    entry.signal.removeEventListener('abort', entry.abort);
    entry.reject(Error(safeFailureCode(data.error) ?? 'download-worker-fetch-failed'));
    return;
  }

  const reader = data.body?.getReader();
  const end = () => entry.signal.removeEventListener('abort', entry.abort);
  const body = reader
    ? new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const part = await reader.read();
              if (part.done) {
                end();
                controller.close();
              } else {
                controller.enqueue(part.value);
              }
            } catch (error) {
              end();
              controller.error(error);
            }
          },
          async cancel(reason) {
            end();
            entry.abort();
            await reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      )
    : null;

  const response = new Response(body, { status: data.status, headers: data.headers });
  Object.defineProperty(response, 'url', { value: data.url });
  entry.resolve(response);
}

scope.onmessage = ({ data }) => {
  if (data.type === 'response') {
    receiveResponse(data);
    return;
  }
  if (data.type === 'cancel') {
    lifetime.abort(Error('download-canceled'));
    return;
  }
  if (data.type !== 'run') return;

  const plan = data.plan as DownloadPlan;
  const progress = createWorkerProgress(update =>
    scope.postMessage({ type: 'progress', progress: update }),
  );

  void (async () => {
    let directory: FileSystemDirectoryHandle;
    try {
      directory = await (await navigator.storage.getDirectory()).getDirectoryHandle(
        OPFS_NAMESPACE,
        { create: true },
      );
    } catch (error) {
      throw storageIoError(error);
    }
    const output = await createOpfsOutput(directory, data.tempFile, data.outputLimit);
    const options = { fetcher, output, signal: lifetime.signal, onProgress: progress.push };
    const result = plan.selection?.direct
      ? await copyDirectMp4(plan, options, async () =>
          (await directory.getFileHandle(data.tempFile)).getFile(),
        )
      : await remuxToMp4(plan, options);
    progress.flush();
    progress.dispose();
    scope.postMessage({ type: 'complete', result });
  })().catch(error => {
    progress.flush();
    progress.dispose();
    scope.postMessage({
      type: 'failed',
      error: processingFailureCode(
        error,
        plan.selection?.direct ? 'download-direct-failed' : 'download-remux-failed',
      ),
    });
  });
};
