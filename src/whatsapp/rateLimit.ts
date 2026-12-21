// Sliding-window send limiter shared by every outgoing WhatsApp message (owner
// DM replies, timeout notices, briefs). Bursty automated sending is a ban
// signal, so all sends from one process pass through one limiter:
//  - at most `perMinute` sends in any 60s window (DM_RATE_PER_MINUTE), and
//  - at least `minGapMs` between two sends.
// Sends wait (FIFO) for a free slot up to `maxWaitMs`; beyond that the send is
// refused with RateLimitedError instead of piling up.

export class RateLimitedError extends Error {
  readonly kind = 'rate_limited';
  // Refused before sending: nothing reached WhatsApp.
  readonly notSent = true;
  constructor(message: string) { super(message); this.name = 'RateLimitedError'; }
}

export interface RateLimiterOptions {
  perMinute: number;
  minGapMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_MIN_SEND_GAP_MS = 1500;
export const DEFAULT_MAX_SEND_WAIT_MS = 120_000;
const WINDOW_MS = 60_000;

export class SendRateLimiter {
  private readonly perMinute: number;
  private readonly minGapMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sent: number[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(options: RateLimiterOptions) {
    if (!Number.isFinite(options.perMinute) || options.perMinute < 1) throw new Error('send rate must be at least 1 per minute');
    this.perMinute = Math.floor(options.perMinute);
    this.minGapMs = options.minGapMs ?? DEFAULT_MIN_SEND_GAP_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_SEND_WAIT_MS;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // Milliseconds until the next send is allowed (0 = now).
  delayUntilFree(at = this.now()): number {
    while (this.sent.length && at - this.sent[0]! >= WINDOW_MS) this.sent.shift();
    let wait = 0;
    if (this.sent.length >= this.perMinute) wait = this.sent[this.sent.length - this.perMinute]! + WINDOW_MS - at;
    const last = this.sent.at(-1);
    if (last !== undefined) wait = Math.max(wait, last + this.minGapMs - at);
    return Math.max(0, wait);
  }

  // Resolves when the caller may send (and records the send), or rejects with RateLimitedError.
  acquire(): Promise<void> {
    const enqueuedAt = this.now();
    const run = async (): Promise<void> => {
      for (;;) {
        const wait = this.delayUntilFree();
        if (wait === 0) { this.sent.push(this.now()); return; }
        if (this.now() + wait - enqueuedAt > this.maxWaitMs) {
          throw new RateLimitedError(`Outgoing WhatsApp send rate limit reached (${this.perMinute}/min); message not sent`);
        }
        await this.sleep(wait);
      }
    };
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }
}
