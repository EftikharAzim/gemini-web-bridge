import { BridgeError } from "@gemini-web-bridge/shared";

interface QueueEntry {
  requestId: string;
  enqueuedAt: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  start: (queueWaitMs: number) => Promise<void>;
  reject: (err: unknown) => void;
}

export interface QueueTaskContext {
  queueWaitMs: number;
  signal?: AbortSignal;
}

export class SerialQueue {
  private readonly pending: QueueEntry[] = [];
  private activeId: string | null = null;
  private processing = false;

  get queueLength(): number {
    return this.pending.length;
  }

  get activeRequestId(): string | null {
    return this.activeId;
  }

  enqueue<T>(
    requestId: string,
    task: (ctx: QueueTaskContext) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(
        new BridgeError("GENERATION_ABORTED", "Request was cancelled before entering the queue.", {
          requestId,
        }),
      );
    }

    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        requestId,
        enqueuedAt: Date.now(),
        signal,
        reject,
        start: async (queueWaitMs: number) => {
          try {
            const value = await task({ queueWaitMs, signal });
            resolve(value);
          } catch (err) {
            reject(err);
          }
        },
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.pending.indexOf(entry);
          if (idx !== -1) {
            this.pending.splice(idx, 1);
            entry.reject(
              new BridgeError("GENERATION_ABORTED", "Request was cancelled while queued.", {
                requestId,
              }),
            );
          }
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.push(entry);
      this.drain();
    });
  }

  private drain(): void {
    if (this.processing) {
      return;
    }
    const next = this.pending.shift();
    if (!next) {
      return;
    }

    if (next.signal && next.onAbort) {
      next.signal.removeEventListener("abort", next.onAbort);
    }

    if (next.signal?.aborted) {
      next.reject(
        new BridgeError("GENERATION_ABORTED", "Request was cancelled before execution.", {
          requestId: next.requestId,
        }),
      );
      this.drain();
      return;
    }

    this.processing = true;
    this.activeId = next.requestId;
    const queueWaitMs = Math.max(0, Date.now() - next.enqueuedAt);

    void next.start(queueWaitMs).finally(() => {
      this.activeId = null;
      this.processing = false;
      this.drain();
    });
  }
}
