import { EventBus } from "../events/EventBus.js";
import { TRANSFER_KEEP_PARTIAL_MS, TRANSFER_MAX_SIZE_BYTES, TRANSFER_OFFER_TIMEOUT_MS } from "../defaults.js";
import { PeerManager } from "../net/PeerManager.js";
import {
  decodeTransferChunk,
  decodeTransferControl,
  encodeTransferChunk,
  encodeTransferControl,
  toBytes,
  transferChunkHeaderBytes,
  FRAME_TRANSFER_CHUNK,
  FRAME_TRANSFER_CONTROL,
} from "../net/frames.js";
import {
  CompletedTransfer,
  FailedTransfer,
  IncomingTransferOffer,
  OutgoingTransfer,
  PlayerId,
  TransferEventHandlerMap,
  TransferEventName,
  TransferInfo,
  TransferOptions,
} from "../types.js";

type Control =
  | { t: "offer"; id: string; size: number; name?: string; type?: string; meta?: unknown }
  | { t: "accept"; id: string; offset: number }
  | { t: "reject"; id: string; reason: string }
  | { t: "done"; id: string }
  | { t: "cancel"; id: string; reason: string };

type Source = Blob | Uint8Array;

interface Outgoing {
  info: TransferInfo;
  source: Source;
  sentBytes: number;
  /** Incremented whenever sending (re)starts or stops, so a superseded send loop exits */
  run: number;
  finished: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Incoming {
  info: TransferInfo;
  buffer: Uint8Array;
  received: number;
  /** "offered": waiting for the app; "receiving": chunks expected; "paused": sender gone, bytes kept for a resume */
  state: "offered" | "receiving" | "paused";
  /** Identifies the offer being answered, so a stale accept()/reject() does nothing */
  offerNumber: number;
  timer?: ReturnType<typeof setTimeout>;
}

const isBlob = (data: unknown): data is Blob => typeof Blob !== "undefined" && data instanceof Blob;
const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && new TextEncoder().encode(id).byteLength <= 255;

/**
 * File / blob transfer to one peer over the reliable channel (`multiplayer.transfers`).
 *
 * The bytes travel as binary chunks in the bulk lane of the flow-controlled queue, so a
 * transfer of any size neither saturates the channel nor delays game messages. The receiver
 * decides where a transfer starts: when it still holds the first bytes of an interrupted
 * transfer with the same id and size (sender left, host changed), the new sender resumes
 * from there instead of starting over.
 */
export class TransferManager {
  private readonly listeners = new Map<TransferEventName, Set<Function>>();
  /** Outgoing transfers by `${peerId}\n${id}` */
  private readonly outgoing = new Map<string, Outgoing>();
  /** Incoming transfers by id (one sender at a time; another sender may resume it) */
  private readonly incoming = new Map<string, Incoming>();
  private readonly options: Required<Omit<TransferOptions, "chunkBytes">> & { chunkBytes?: number };
  private readonly unsubscribe: () => void;
  private counter = 0;
  private disposed = false;

  constructor(private readonly peers: PeerManager, bus: EventBus, options: TransferOptions = {}) {
    this.options = {
      autoAccept: options.autoAccept ?? true,
      maxSizeBytes: options.maxSizeBytes ?? TRANSFER_MAX_SIZE_BYTES,
      maxTotalBytes: 0,
      chunkBytes: options.chunkBytes,
      offerTimeoutMs: options.offerTimeoutMs ?? TRANSFER_OFFER_TIMEOUT_MS,
      keepPartialMs: options.keepPartialMs ?? TRANSFER_KEEP_PARTIAL_MS,
    };
    this.options.maxTotalBytes = Math.max(this.options.maxSizeBytes, options.maxTotalBytes ?? 4 * this.options.maxSizeBytes);
    peers.registerFrameHandler(FRAME_TRANSFER_CONTROL, (from, frame) => this.handleControl(from, decodeTransferControl(frame)));
    peers.registerFrameHandler(FRAME_TRANSFER_CHUNK, (from, frame) => this.handleChunk(from, frame));
    this.unsubscribe = bus.on("peerLeave", (peerId: PlayerId) => this.handlePeerGone(peerId));
  }

  on<N extends TransferEventName>(event: N, fn: TransferEventHandlerMap[N]): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(fn);
    return () => { this.listeners.get(event)?.delete(fn); };
  }

  private emit<N extends TransferEventName>(event: N, ...args: Parameters<TransferEventHandlerMap[N]>): void {
    this.listeners.get(event)?.forEach((fn) => {
      try { (fn as (...a: Parameters<TransferEventHandlerMap[N]>) => void)(...args); } catch {}
    });
  }

  /**
   * Send a file, blob or byte buffer to a connected peer. `id` identifies the content for
   * resuming (use a content hash when the same data may be offered again, possibly by another
   * peer); a unique one is generated otherwise. Follow it with the returned handle
   * (`done`, `sentBytes`, `cancel()`) or the `progress` / `complete` / `error` events.
   */
  send(to: PlayerId, data: Blob | ArrayBuffer | ArrayBufferView, description: { id?: string; name?: string; type?: string; meta?: unknown } = {}): OutgoingTransfer {
    if (this.disposed) throw new Error("TransferManager has been disposed");
    const source: Source = isBlob(data) ? data : toBytes(data as ArrayBuffer | ArrayBufferView);
    const id = description.id ?? `t${Date.now().toString(36)}-${(++this.counter).toString(36)}`;
    if (!validId(id)) throw new Error("Transfer id must be a non-empty string of at most 255 bytes");
    const key = `${to}\n${id}`;
    if (this.outgoing.has(key)) throw new Error(`Transfer "${id}" to "${to}" is already in progress`);
    const size = isBlob(source) ? source.size : source.byteLength;
    const info: TransferInfo = { id, peerId: to, direction: "send", size };
    const type = description.type ?? (isBlob(source) && source.type ? source.type : undefined);
    if (description.name !== undefined) info.name = description.name;
    if (type !== undefined) info.type = type;
    if (description.meta !== undefined) info.meta = description.meta;

    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const done = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    // Failures are also reported through the "error" event: an unobserved `done` must not
    // surface as an unhandled rejection.
    done.catch(() => {});
    const transfer: Outgoing = { info, source, sentBytes: 0, run: 0, finished: false, resolve, reject };
    this.outgoing.set(key, transfer);
    transfer.timer = setTimeout(() => this.failOutgoing(transfer, "timeout", true), this.options.offerTimeoutMs);
    this.control(to, { t: "offer", id, size, name: info.name, type: info.type, meta: info.meta })
      .catch(() => this.failOutgoing(transfer, "peer-left", false));

    return {
      id,
      peerId: to,
      size,
      done,
      get sentBytes() { return transfer.sentBytes; },
      cancel: () => this.failOutgoing(transfer, "cancelled", true),
    };
  }

  /** Bytes currently held for an unfinished incoming transfer (0 when unknown). */
  getReceivedBytes(id: string): number {
    return this.incoming.get(id)?.received ?? 0;
  }

  /** Forget an unfinished incoming transfer and free its bytes; an active one is cancelled. */
  discard(id: string): void {
    const transfer = this.incoming.get(id);
    if (!transfer) return;
    if (transfer.state !== "paused") this.control(transfer.info.peerId, { t: "cancel", id, reason: "cancelled" }).catch(() => {});
    this.dropIncoming(transfer);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    for (const transfer of [...this.outgoing.values()]) this.failOutgoing(transfer, "disposed", false);
    for (const transfer of [...this.incoming.values()]) this.dropIncoming(transfer);
    this.listeners.clear();
  }

  private control(to: PlayerId, message: Control): Promise<void> {
    return this.peers.sendQueued(to, encodeTransferControl(message));
  }

  // ---- sending side ----

  private failOutgoing(transfer: Outgoing, reason: string, notifyPeer: boolean): void {
    if (transfer.finished) return;
    this.finishOutgoing(transfer);
    if (notifyPeer) this.control(transfer.info.peerId, { t: "cancel", id: transfer.info.id, reason }).catch(() => {});
    const failure: FailedTransfer = { ...transfer.info, transferredBytes: transfer.sentBytes, reason };
    transfer.reject(new Error(`Transfer "${transfer.info.id}" to "${transfer.info.peerId}" failed: ${reason}`));
    this.emit("error", failure);
  }

  private finishOutgoing(transfer: Outgoing): void {
    transfer.finished = true;
    transfer.run++;
    clearTimeout(transfer.timer);
    this.outgoing.delete(`${transfer.info.peerId}\n${transfer.info.id}`);
  }

  private async pump(transfer: Outgoing, from: number): Promise<void> {
    const run = ++transfer.run;
    const { id, peerId, size } = transfer.info;
    const room = this.peers.getMaxMessageBytes(peerId) - transferChunkHeaderBytes(id);
    const chunkBytes = Math.max(1, Math.min(room, this.options.chunkBytes ?? room));
    let offset = from;
    transfer.sentBytes = from;
    try {
      while (offset < size) {
        const end = Math.min(size, offset + chunkBytes);
        const bytes = isBlob(transfer.source)
          ? new Uint8Array(await transfer.source.slice(offset, end).arrayBuffer())
          : transfer.source.subarray(offset, end);
        if (transfer.run !== run) return;
        await this.peers.sendQueued(peerId, encodeTransferChunk(id, offset, bytes), "bulk");
        if (transfer.run !== run) return;
        offset = end;
        transfer.sentBytes = offset;
        this.emit("progress", { ...transfer.info, transferredBytes: offset });
      }
    } catch {
      // The channel refused a chunk or the source could not be read (a departing peer is
      // reported as "peer-left" before this point)
      if (transfer.run === run) this.failOutgoing(transfer, "send-failed", true);
    }
  }

  // ---- receiving side ----

  private dropIncoming(transfer: Incoming): void {
    clearTimeout(transfer.timer);
    this.incoming.delete(transfer.info.id);
  }

  private failIncoming(transfer: Incoming, reason: string): void {
    this.dropIncoming(transfer);
    this.emit("error", { ...transfer.info, transferredBytes: transfer.received, reason });
  }

  private handleOffer(from: PlayerId, message: Extract<Control, { t: "offer" }>): void {
    const { id, size } = message;
    if (!validId(id) || !Number.isSafeInteger(size) || size < 0) return;
    const refuse = (reason: string) => { this.control(from, { t: "reject", id, reason }).catch(() => {}); };
    if (size > this.options.maxSizeBytes) return refuse("too-large");
    let transfer = this.incoming.get(id);
    if (transfer && transfer.state !== "paused" && transfer.info.peerId !== from) return refuse("busy");
    // Bytes kept from an interrupted transfer are only reusable for the same content size
    if (transfer && transfer.info.size !== size) {
      this.dropIncoming(transfer);
      transfer = undefined;
    }
    // A transfer already known (re-offered, or resumed) is already counted
    if (!transfer && !this.makeRoom(size)) return refuse("busy");
    const info: TransferInfo = { id, peerId: from, direction: "receive", size };
    if (typeof message.name === "string") info.name = message.name;
    if (typeof message.type === "string") info.type = message.type;
    if (message.meta !== undefined) info.meta = message.meta;
    const current: Incoming = transfer ?? { info, buffer: new Uint8Array(0), received: 0, state: "offered", offerNumber: 0 };
    clearTimeout(current.timer);
    current.info = info;
    current.state = "offered";
    const offerNumber = ++current.offerNumber;
    this.incoming.set(id, current);

    // Only the latest offer of a transfer still waiting for an answer can be answered
    const pending = () => this.incoming.get(id) === current && current.state === "offered" && current.offerNumber === offerNumber;
    const offer: IncomingTransferOffer = {
      ...info,
      receivedBytes: current.received,
      accept: () => {
        if (!pending()) return;
        if (current.buffer.byteLength !== size) current.buffer = new Uint8Array(size);
        current.state = "receiving";
        // Nothing left to receive (empty content, or everything was already here): done at once
        if (current.received >= size) this.completeIfDone(current);
        else this.control(from, { t: "accept", id, offset: current.received }).catch(() => {});
      },
      reject: (reason = "rejected") => {
        if (!pending()) return;
        this.dropIncoming(current);
        refuse(reason);
      },
    };
    if (this.options.autoAccept) offer.accept();
    this.emit("offer", offer);
  }

  /**
   * Keep the memory peers can make us hold bounded: true when `bytes` more fit under
   * `maxTotalBytes`, after forgetting interrupted transfers kept for a resume (oldest first)
   * if that is what it takes.
   */
  private makeRoom(bytes: number): boolean {
    let held = 0;
    for (const transfer of this.incoming.values()) held += transfer.info.size;
    for (const transfer of [...this.incoming.values()]) {
      if (held + bytes <= this.options.maxTotalBytes) break;
      if (transfer.state !== "paused") continue;
      this.dropIncoming(transfer);
      held -= transfer.info.size;
    }
    return held + bytes <= this.options.maxTotalBytes;
  }

  private completeIfDone(transfer: Incoming): void {
    if (transfer.received < transfer.info.size) return;
    this.dropIncoming(transfer);
    this.control(transfer.info.peerId, { t: "done", id: transfer.info.id }).catch(() => {});
    const completed: CompletedTransfer = { ...transfer.info, data: transfer.buffer };
    this.emit("complete", completed);
  }

  private handleChunk(from: PlayerId, frame: Uint8Array): void {
    const chunk = decodeTransferChunk(frame);
    const transfer = chunk ? this.incoming.get(chunk.id) : undefined;
    if (!chunk || !transfer || transfer.state !== "receiving" || transfer.info.peerId !== from) return;
    if (chunk.offset !== transfer.received || chunk.offset + chunk.data.byteLength > transfer.info.size) {
      // Not the next bytes (or beyond the announced size): ask again from where we are
      if (chunk.offset > transfer.received) this.control(from, { t: "accept", id: chunk.id, offset: transfer.received }).catch(() => {});
      return;
    }
    transfer.buffer.set(chunk.data, chunk.offset);
    transfer.received += chunk.data.byteLength;
    this.emit("progress", { ...transfer.info, transferredBytes: transfer.received });
    this.completeIfDone(transfer);
  }

  private handleControl(from: PlayerId, raw: unknown): void {
    if (this.disposed || !raw || typeof raw !== "object") return;
    const message = raw as Control;
    if (message.t === "offer") return this.handleOffer(from, message);
    if (message.t === "cancel") {
      const transfer = this.incoming.get(message.id);
      if (transfer && transfer.info.peerId === from && transfer.state !== "paused") {
        const reason = String(message.reason ?? "cancelled");
        // Cancelled on purpose: forget it. Broken on the way: keep the bytes for a resume.
        if (reason === "cancelled") this.failIncoming(transfer, reason);
        else this.pauseIncoming(transfer, reason);
      }
    }
    const sending = this.outgoing.get(`${from}\n${message.id}`);
    if (!sending) return;
    if (message.t === "accept") {
      if (!Number.isSafeInteger(message.offset) || message.offset < 0 || message.offset > sending.info.size) return;
      clearTimeout(sending.timer);
      void this.pump(sending, message.offset);
    } else if (message.t === "reject" || message.t === "cancel") {
      this.failOutgoing(sending, message.t === "reject" ? `rejected: ${String(message.reason ?? "rejected")}` : String(message.reason ?? "cancelled"), false);
    } else if (message.t === "done") {
      this.finishOutgoing(sending);
      // The receiver may have had (part of) the content already: report the end state once
      if (sending.sentBytes < sending.info.size) {
        sending.sentBytes = sending.info.size;
        this.emit("progress", { ...sending.info, transferredBytes: sending.info.size });
      }
      sending.resolve();
      this.emit("complete", { ...sending.info });
    }
  }

  private handlePeerGone(peerId: PlayerId): void {
    for (const transfer of [...this.outgoing.values()]) {
      if (transfer.info.peerId === peerId) this.failOutgoing(transfer, "peer-left", false);
    }
    for (const transfer of [...this.incoming.values()]) {
      if (transfer.info.peerId !== peerId || transfer.state === "paused") continue;
      // Keep what was received: the same content offered again (by this peer or another) resumes from there
      this.pauseIncoming(transfer, "peer-left");
    }
  }

  private pauseIncoming(transfer: Incoming, reason: string): void {
    const wasReceiving = transfer.state === "receiving";
    transfer.state = "paused";
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => this.dropIncoming(transfer), this.options.keepPartialMs);
    if (wasReceiving) this.emit("error", { ...transfer.info, transferredBytes: transfer.received, reason });
  }
}
