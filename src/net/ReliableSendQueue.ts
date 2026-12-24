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
  /** Size of each part in bytes, as counted by the channel's `bufferedAmount` */
  sizes: number[];
  next: number;
  resolve: () => void;
  reject: (error: Error) => void;
}

/** UTF-8 length of a string, without allocating the encoded copy. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00 && i + 1 < text.length) { bytes += 4; i++; } // surrogate pair
    else bytes += 3;
  }
  return bytes;
}

const sizeOf = (part: string | ArrayBuffer) => (typeof part === "string" ? utf8Length(part) : part.byteLength);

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
      const sizes = parts.map(sizeOf);
      this.lanes[lane].push({ parts, sizes, next: 0, resolve, reject });
      this.queuedBytes += sizes.reduce((total, size) => total + size, 0);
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
        this.queuedBytes -= entry.sizes[entry.next];
        entry.next++;
        if (entry.next === entry.parts.length) {
          entries.shift();
          entry.resolve();
        }
      }
    }
  }

  /**
   * Take out the messages none of whose parts has left yet, in the order they were queued
   * (normal lane first). Their promises are the caller's to settle: used to send them another
   * way when this channel turns out not to be the one that will carry them.
   */
  takeUnsent(): Array<{ parts: Array<string | ArrayBuffer>; lane: SendLane; resolve: () => void; reject: (error: Error) => void }> {
    const taken: Array<{ parts: Array<string | ArrayBuffer>; lane: SendLane; resolve: () => void; reject: (error: Error) => void }> = [];
    for (const lane of ["normal", "bulk"] as const) {
      const kept: Entry[] = [];
      for (const entry of this.lanes[lane]) {
        if (entry.next > 0) { kept.push(entry); continue; }
        this.queuedBytes -= this.remainingBytes(entry);
        taken.push({ parts: entry.parts, lane, resolve: entry.resolve, reject: entry.reject });
      }
      this.lanes[lane] = kept;
    }
    return taken;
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
    for (let i = entry.next; i < entry.sizes.length; i++) bytes += entry.sizes[i];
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
