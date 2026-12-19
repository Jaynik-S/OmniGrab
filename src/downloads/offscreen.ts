import { createDownloadTransport } from './transport.ts';
import { resolveDownloadPlan } from './plan.ts';
import { OPFS_NAMESPACE } from './host-protocol.ts';
import type { HostStatus } from './host-protocol.ts';
import type { DownloadFailureStage, DownloadJob } from './model.ts';
import { watchWorker } from './worker-watchdog.ts';
import { checkStorageBudget } from './storage.ts';
import { failureStage, processingFailureCode, safeFailureCode } from './errors.ts';
import { createChangeNotifier } from './change-notifier.ts';

interface Session {
  job: DownloadJob;
  status: HostStatus;
  transport: ReturnType<typeof createDownloadTransport>;
  controller: AbortController;
  ready: Promise<void>;
  accept: () => void;
  worker?: Worker;
  work?: Promise<void>;
  stopped?: Promise<void>;
  requests: Map<number, AbortController>;
  changed: ReturnType<typeof createChangeNotifier>;
}

let session: Session | undefined;

const directory = async () =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(OPFS_NAMESPACE, { create: true });

const notify = () =>
  chrome.runtime.sendMessage({ target: 'download-coordinator', action: 'changed' });

let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let recoveryAt = 0;

function scheduleRecovery(delayMs: number) {
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 30_000) {
    throw Error('download-recovery-delay-invalid');
  }
  if (!delayMs) {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    recoveryAt = 0;
    return;
  }
  const due = Date.now() + delayMs;
  if (recoveryTimer !== undefined && recoveryAt <= due) return;
  clearTimeout(recoveryTimer);
  recoveryAt = due;
  recoveryTimer = setTimeout(() => {
    recoveryTimer = undefined;
    recoveryAt = 0;
    void notify().catch(() => scheduleRecovery(1000));
  }, delayMs);
}

chrome.runtime.onConnect.addListener(port => {
  const current = session;
  if (!current) {
    port.disconnect();
    return;
  }
  void current.transport.acceptPort(port).then(
    accepted => {
      if (accepted) current.accept();
      else port.disconnect();
    },
    () => {
      port.disconnect();
      current.controller.abort();
    },
  );
});

async function workerRun(
  current: Session,
  plan: Awaited<ReturnType<typeof resolveDownloadPlan>>,
  outputLimit: number,
) {
  const worker = new Worker(chrome.runtime.getURL('download-worker.js'), { type: 'module' });
  current.worker = worker;

  await new Promise<void>((resolve, reject) => {
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;

    const abort = () => {
      if (cancelTimer !== undefined || finished) return;
      worker.postMessage({ type: 'cancel' });
      for (const controller of current.requests.values()) controller.abort();
      // A live heartbeat is not a cancellation acknowledgment. Termination releases the exclusive writer.
      cancelTimer = setTimeout(() => finish(Error('download-canceled')), 5000);
    };

    current.controller.signal.addEventListener('abort', abort, { once: true });

    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(cancelTimer);
      monitor.dispose();
      progressMonitor.dispose();
      current.controller.signal.removeEventListener('abort', abort);
      worker.terminate();
      current.worker = undefined;
      if (error) reject(error);
      else resolve();
    };

    const monitor = watchWorker(() => finish(Error('download-worker-lost')));
    const progressMonitor = watchWorker(() => finish(Error('download-worker-stalled')), 120_000);

    worker.onerror = () => finish(Error('download-worker-lost'));
    worker.onmessage = ({ data }) => {
      monitor.beat();
      if (data.type === 'heartbeat') return;

      if (data.type === 'progress') {
        const previous = current.status.progress;
        const phaseChanged = previous?.phase !== data.progress.phase;
        if (
          !previous ||
          phaseChanged ||
          data.progress.inputBytes > previous.inputBytes ||
          data.progress.outputBytes > previous.outputBytes ||
          (data.progress.seconds ?? 0) > (previous.seconds ?? 0)
        ) {
          progressMonitor.beat();
        }
        current.status.progress = {
          ...data.progress,
          estimatedMediaBytes: data.progress.estimatedMediaBytes ?? previous?.estimatedMediaBytes,
        };
        current.changed.notify(phaseChanged);
        return;
      }

      if (data.type === 'complete') {
        if (!Number.isSafeInteger(data.result?.bytes) || data.result.bytes <= 0) {
          finish(Error('download-output-invalid'));
          return;
        }
        current.status.progress = {
          ...current.status.progress,
          phase: 'finalizing',
          inputBytes: current.status.progress?.inputBytes ?? 0,
          outputBytes: data.result.bytes,
          duration: data.result.duration,
        };
        finish();
        return;
      }

      if (data.type === 'failed') {
        finish(
          Error(
            safeFailureCode(data.error) ??
              (current.job.selection.direct ? 'download-direct-failed' : 'download-remux-failed'),
          ),
        );
        return;
      }

      if (data.type === 'abort-fetch') {
        current.requests.get(data.id)?.abort();
        return;
      }

      if (
        data.type !== 'fetch' ||
        !Number.isSafeInteger(data.id) ||
        current.requests.has(data.id) ||
        current.requests.size >= 128
      ) {
        finish(Error('download-worker-protocol-invalid'));
        return;
      }

      const controller = new AbortController();
      current.requests.set(data.id, controller);
      void (async () => {
        try {
          const response = await current.transport.fetch(data.url, {
            headers: data.headers,
            signal: AbortSignal.any([controller.signal, current.controller.signal]),
          });
          const reader = response.body?.getReader();
          const body = reader
            ? new ReadableStream<Uint8Array>(
                {
                  async pull(streamController) {
                    try {
                      const part = await reader.read();
                      if (part.done) {
                        current.requests.delete(data.id);
                        streamController.close();
                      } else {
                        streamController.enqueue(part.value);
                      }
                    } catch (error) {
                      current.requests.delete(data.id);
                      streamController.error(error);
                    }
                  },
                  async cancel(reason) {
                    controller.abort();
                    try {
                      await reader.cancel(reason);
                    } finally {
                      current.requests.delete(data.id);
                    }
                  },
                },
                { highWaterMark: 0 },
              )
            : null;
          worker.postMessage(
            {
              type: 'response',
              id: data.id,
              status: response.status,
              headers: [...response.headers],
              url: response.url,
              body,
            },
            body ? [body] : [],
          );
          if (!body) current.requests.delete(data.id);
        } catch (error) {
          current.requests.delete(data.id);
          if (current.worker) {
            worker.postMessage({
              type: 'response',
              id: data.id,
              error: processingFailureCode(error, 'download-fetch-failed'),
            });
          }
        }
      })();
    };

    worker.postMessage({ type: 'run', plan, outputLimit, tempFile: current.job.tempFile });
    if (current.controller.signal.aborted) abort();
  });
}

async function run(current: Session) {
  let operation: DownloadFailureStage = 'startup';
  try {
    await Promise.race([
      current.ready,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(Error('download-attachment-timeout')), 5000);
        void current.ready.then(() => clearTimeout(timer));
      }),
    ]);
    current.controller.signal.throwIfAborted();

    operation = current.job.selection.direct ? 'selection' : 'playlist';
    const plan = await resolveDownloadPlan(
      current.job.selection,
      (input, init) => {
        current.transport.grantManifests([input instanceof Request ? input.url : String(input)]);
        return current.transport.fetch(input, init);
      },
      current.controller.signal,
    );

    current.status.progress = {
      phase: 'processing',
      inputBytes: 0,
      outputBytes: 0,
      duration: plan.duration,
      estimatedMediaBytes: plan.estimatedMediaBytes,
    };

    operation = 'storage';
    const outputLimit = await checkStorageBudget(plan.estimatedMediaBytes, () =>
      navigator.storage.estimate(),
    );
    current.controller.signal.throwIfAborted();

    operation = current.job.selection.direct ? 'media' : 'remux';
    current.transport.grantResources(plan.resources);
    current.status.phase = 'processing';
    current.changed.notify(true);

    await workerRun(current, plan, outputLimit);
    current.controller.signal.throwIfAborted();

    operation = 'finalizing';
    // Engine fulfillment guarantees flush + exclusive handle close before getFile().
    const file = await (await (await directory()).getFileHandle(current.job.tempFile!)).getFile();
    if (file.size !== current.status.progress?.outputBytes || file.size === 0) {
      throw Error('download-output-invalid');
    }
    current.status.objectUrl = URL.createObjectURL(file);
    current.status.tempFile = current.job.tempFile;
    current.status.phase = 'ready-to-save';
  } catch (error) {
    current.status.phase = 'failed';
    current.status.error = processingFailureCode(error);
    current.status.stage = failureStage(
      current.status.error,
      current.status.progress?.phase === 'finalizing' ? 'finalizing' : operation,
    );
  } finally {
    current.changed.notify(true);
  }
}

async function stop(current: Session) {
  if (current.stopped) return current.stopped;
  current.stopped = (async () => {
    current.controller.abort();
    for (const controller of current.requests.values()) controller.abort();
    await Promise.all([current.transport.abort(), current.work]);
  })();
  return current.stopped;
}

async function command(message: Record<string, unknown>) {
  if (message.action === 'schedule-recovery') {
    scheduleRecovery(Number(message.delayMs));
    return;
  }

  if (message.action === 'status') {
    return session ? [structuredClone(session.status)] : [];
  }

  if (message.action === 'prepare') {
    const job = message.job as DownloadJob;
    if (session) throw Error('download-host-busy');
    if (!job.attachment || job.attachment.jobId !== job.id || !job.tempFile) {
      throw Error('download-host-job-invalid');
    }
    const transport = createDownloadTransport({
      jobId: job.id,
      selection: job.selection,
      validateDocument: async () => {
        try {
          const result = await Promise.race([
            chrome.runtime.sendMessage({
              target: 'download-coordinator',
              action: 'validate',
              selection: job.selection,
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(Error('validation timeout')), 5000),
            ),
          ]);
          return result?.ok === true && result.valid === true;
        } catch {
          return false;
        }
      },
    });
    let accept!: () => void;
    const ready = new Promise<void>(resolve => {
      accept = resolve;
    });
    session = {
      job,
      status: { jobId: job.id, phase: 'resolving', started: false },
      transport,
      controller: new AbortController(),
      ready,
      accept,
      requests: new Map(),
      changed: createChangeNotifier(notify),
    };
    return transport.expectAttachment(job.attachment.capability);
  }

  if (message.action === 'sweep') {
    const retain = new Set(message.retained as string[]);
    if (session?.job.tempFile) retain.add(session.job.tempFile);
    const dir = await directory();
    for await (const [name] of (
      dir as unknown as { entries(): AsyncIterableIterator<[string, FileSystemHandle]> }
    ).entries()) {
      if (/^[a-zA-Z0-9_-]+\.mp4$/.test(name) && !retain.has(name)) {
        await dir.removeEntry(name);
      }
    }
    return;
  }

  if (message.action === 'release') {
    const job = message.job as DownloadJob;
    if (session?.job.id === job.id) {
      await stop(session);
      session.changed.dispose();
      await session.transport.dispose();
      if (session.status.objectUrl) URL.revokeObjectURL(session.status.objectUrl);
      session = undefined;
    }
    if (job.tempFile) {
      try {
        await (await directory()).removeEntry(job.tempFile);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
      }
    }
    return;
  }

  const current = session;
  if (!current || current.job.id !== message.jobId) return;

  if (message.action === 'run') {
    if (!current.work) {
      current.status.started = true;
      current.work = run(current);
    }
    return;
  }

  if (message.action === 'cancel') {
    await stop(current);
    return;
  }

  if (message.action === 'confirm') {
    current.transport.confirmAttachmentStopped(String(message.capability));
    return;
  }

  throw Error('download-host-command-invalid');
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target !== 'download-host') return;
  if (
    sender.id !== chrome.runtime.id ||
    sender.tab ||
    sender.url !== chrome.runtime.getURL('background.js')
  ) {
    reply({ ok: false, error: 'download-host-sender-invalid' });
    return;
  }
  void command(message).then(
    value => reply({ ok: true, value }),
    () => reply({ ok: false, error: 'download-host-command-failed' }),
  );
  return true;
});
