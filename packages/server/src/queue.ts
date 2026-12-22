import {
  BridgeError,
  DEFAULT_MAX_QUEUE_LENGTH,
  DEFAULT_QUEUE_TIMEOUT_MS,
} from "@gemini-web-bridge/shared";

interface QueueEntry {
  requestId: string;
  enqueuedAt: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  queueTimer?: ReturnType<typeof setTimeout>;
  start: (queueWaitMs: number) => Promise<void>;
  reject: (err: unknown) => void;
}

export interface QueueTaskContext {
  queueWaitMs: number;
  signal?: AbortSignal;
}

export interface SerialQueueOptions {
  maxQueueLength?: number;
  queueTimeoutMs?: number;
}

export class SerialQueue {
  private readonly pending: QueueEntry[] = [];
  private readonly maxQueueLength: number;
  private readonly queueTimeoutMs: number;
  private activeId: string | null = null;
  private processing = false;

  constructor(options: SerialQueueOptions = {}) {
    this.maxQueueLength = options.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH;
    this.queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
  }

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
    options?: { queueTimeoutMs?: number },
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(
        new BridgeError("GENERATION_ABORTED", "Request was cancelled before entering the queue.", {
          requestId,
        }),
      );
    }

    if (this.processing && this.maxQueueLength >= 0 && this.pending.length >= this.maxQueueLength) {
      return Promise.reject(
        new BridgeError(
          "RATE_LIMITED",
          `Bridge queue is full (${this.maxQueueLength} pending requests). Retry after current requests complete.`,
          {
            requestId,
            details: {
              queueLength: this.pending.length,
              maxQueueLength: this.maxQueueLength,
            },
          },
        ),
      );
    }

    const effectiveTimeoutMs = options?.queueTimeoutMs ?? this.queueTimeoutMs;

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

      const clearEntryWaiters = () => {
        if (entry.queueTimer !== undefined) {
          clearTimeout(entry.queueTimer);
          entry.queueTimer = undefined;
        }
        if (signal && entry.onAbort) {
          signal.removeEventListener("abort", entry.onAbort);
          entry.onAbort = undefined;
        }
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.pending.indexOf(entry);
          if (idx !== -1) {
            this.pending.splice(idx, 1);
            clearEntryWaiters();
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

      if (this.processing && effectiveTimeoutMs > 0) {
        entry.queueTimer = setTimeout(() => {
          const idx = this.pending.indexOf(entry);
          if (idx !== -1) {
            this.pending.splice(idx, 1);
            clearEntryWaiters();
            entry.reject(
              new BridgeError(
                "FIRST_TOKEN_TIMEOUT",
                `Request waited in bridge queue for ${effectiveTimeoutMs}ms without starting.`,
                {
                  requestId,
                  details: { queueTimeoutMs: effectiveTimeoutMs },
                },
              ),
            );
          }
        }, effectiveTimeoutMs);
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

    if (next.queueTimer !== undefined) {
      clearTimeout(next.queueTimer);
      next.queueTimer = undefined;
    }
    if (next.signal && next.onAbort) {
      next.signal.removeEventListener("abort", next.onAbort);
      next.onAbort = undefined;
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
