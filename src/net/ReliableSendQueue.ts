/**
 * Flow-controlled send queue for the reliable DataChannel of one peer.
 *
 * RTCDataChannel.send() buffers without limit: pushing megabytes at once grows
 * `bufferedAmount` until the channel is closed by the browser, and everything
 * sent afterwards waits behind it. The queue only hands data to the channel
 * while `bufferedAmount` is under a water mark, and resumes when it drains.
 *
 * Two lanes share the channel: "normal" (game messages) always goes first and
 * may fill the buffer up to the high water mark; "bulk" (file transfers) only
 * sends while the buffer is under the low water mark, so bulk data in flight
 * never delays game messages by more than that amount.
 */

export type SendLane = "normal" | "bulk";

export interface ReliableQueueSettings {
  highWaterMarkBytes: number;
  lowWaterMarkBytes: number;
  /** Polling interval used as a fallback when `bufferedamountlow` is not delivered. */
  pollIntervalMs: number;
}

/** The subset of RTCDataChannel the queue relies on. */
export interface QueueChannel {
  readyState: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold?: number;
  onbufferedamountlow?: ((ev: Event) => void) | null;
  send(data: string | ArrayBuffer): void;
}

interface Entry {
  parts: Array<string | ArrayBuffer>;
  next: number;
  bytes: number;
  resolve: () => void;
  reject: (error: Error) => void;
}

const sizeOf = (part: string | ArrayBuffer) => (typeof part === "string" ? part.length : part.byteLength);

export class ReliableSendQueue {
  private lanes: Record<SendLane, Entry[]> = { normal: [], bulk: [] };
  private queuedBytes = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wired: QueueChannel | undefined;
  private pumping = false;
  private pumpAgain = false;

  constructor(private readonly channel: () => QueueChannel | undefined, private readonly settings: ReliableQueueSettings) {}

  /** Bytes accepted by the queue that have not been handed to the channel yet. */
  get pendingBytes(): number {
    return this.queuedBytes;
  }

  /**
   * Queue the parts of one message (sent in order, never interleaved with another
   * message of the same lane). Resolves once every part has been handed to the channel.
   */
  enqueue(parts: Array<string | ArrayBuffer>, lane: SendLane = "normal"): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const bytes = parts.reduce((total, part) => total + sizeOf(part), 0);
      this.lanes[lane].push({ parts, next: 0, bytes, resolve, reject });
      this.queuedBytes += bytes;
      this.pump();
    });
  }

  /** Send as much as the channel accepts right now. Call when the channel opens or drains. */
  pump(): void {
    // A send may synchronously lead to another enqueue (loopback transports, tests):
    // never re-enter, let the running pass pick the new entries up.
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        this.drain();
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  private drain(): void {
    this.clearTimer();
    const dc = this.channel();
    if (!dc || dc.readyState !== "open") return; // resumed by the channel's "open"
    this.wire(dc);
    for (const lane of ["normal", "bulk"] as const) {
      const limit = lane === "normal" ? this.settings.highWaterMarkBytes : this.settings.lowWaterMarkBytes;
      const entries = this.lanes[lane];
      while (entries.length) {
        const entry = entries[0];
        if (dc.bufferedAmount >= limit) return this.waitForDrain();
        const part = entry.parts[entry.next];
        try {
          dc.send(part);
        } catch (error) {
          entries.shift();
          this.queuedBytes -= this.remainingBytes(entry);
          entry.reject(error instanceof Error ? error : new Error(String(error)));
          continue;
        }
        entry.next++;
        this.queuedBytes -= sizeOf(part);
        if (entry.next === entry.parts.length) {
          entries.shift();
          entry.resolve();
        }
      }
    }
  }

  /** Reject everything still queued (the peer is gone). */
  fail(error: Error): void {
    this.clearTimer();
    const entries = [...this.lanes.normal, ...this.lanes.bulk];
    this.lanes = { normal: [], bulk: [] };
    this.queuedBytes = 0;
    for (const entry of entries) entry.reject(error);
  }

  private remainingBytes(entry: Entry): number {
    let bytes = 0;
    for (let i = entry.next; i < entry.parts.length; i++) bytes += sizeOf(entry.parts[i]);
    return bytes;
  }

  private wire(dc: QueueChannel): void {
    if (this.wired === dc) return;
    this.wired = dc;
    dc.bufferedAmountLowThreshold = Math.floor(this.settings.lowWaterMarkBytes / 2);
    dc.onbufferedamountlow = () => this.pump();
  }

  private waitForDrain(): void {
    // "bufferedamountlow" normally wakes the queue up; the timer covers channels
    // (or stacks) that never deliver it.
    this.timer = setTimeout(() => this.pump(), this.settings.pollIntervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
