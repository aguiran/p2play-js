import { PlayerId } from "../types.js";
import { RECONNECT_BASE_MS, RECONNECT_MAX_MS } from "../defaults.js";
import { SignalingAdapter } from "./PeerManager.js";

type SignalEnvelope = {
  kind: "desc" | "ice";
  roomId: string;
  from: PlayerId;
  to?: PlayerId;
  payload: any;
  announce?: boolean;
};

const RECONNECT_JITTER = 0.25;

/** Code passed to `onError` when the signaling server could not be reached at all. */
export const SIGNALING_UNREACHABLE = "signaling_unreachable";

export class WebSocketSignaling implements SignalingAdapter {
  public ws: WebSocket;
  private _wired = false;
  private descHandlers: Array<(desc: RTCSessionDescriptionInit, from: PlayerId) => void> = [];
  private iceHandlers: Array<(candidate: RTCIceCandidateInit, from: PlayerId) => void> = [];
  private rosterHandlers: Array<(roster: PlayerId[]) => void> = [];
  private isOpen!: Promise<void>;
  private resolveOpen!: () => void;
  private rejectOpen!: (error: Error) => void;
  /** The current `isOpen` promise is settled (a socket opened, or the connection was given up). */
  private openSettled = false;
  /** A socket has been open at least once since construction. */
  private everOpened = false;
  private unreachableNotified = false;
  private readonly serverUrl: string;
  private readonly reconnect: boolean;
  private closedIntentionally = false;
  private disconnectNotified = false;
  private reconnectTimeoutId: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private onDisconnectCb: (() => void) | undefined;
  private onReconnectCb: (() => void) | undefined;
  private readonly roomToken: string | undefined;
  private readonly onError: ((code: string) => void) | undefined;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  constructor(
    public localId: PlayerId,
    public roomId: string,
    serverUrl: string,
    options?: {
      reconnect?: boolean;
      roomToken?: string;
      /**
       * Called with the server's error code (e.g. "auth_required"), or with "signaling_unreachable"
       * when the server could not be reached at all (once; with `reconnect` the attempts go on).
       */
      onError?: (code: string) => void;
      /** Backoff for reconnection: baseMs (default 1000), maxMs (default 30000). Use positive values. */
      reconnectOptions?: { baseMs?: number; maxMs?: number };
    }
  ) {
    this.serverUrl = serverUrl;
    this.reconnect = options?.reconnect ?? false;
    this.roomToken = options?.roomToken;
    this.onError = options?.onError;
    this.reconnectBaseMs = options?.reconnectOptions?.baseMs ?? RECONNECT_BASE_MS;
    this.reconnectMaxMs = options?.reconnectOptions?.maxMs ?? RECONNECT_MAX_MS;
    this.resetOpenPromise();
    this.ws = new WebSocket(serverUrl);
    this.ws.addEventListener("open", () => {
      this.everOpened = true;
      this.resolveOpen();
    });
    this.ensureWired();
    this.ws.addEventListener("close", () => this.handleClose());
    this.ws.addEventListener("error", () => this.handleClose());
  }

  setReconnectCallbacks(onDisconnect?: () => void, onReconnect?: () => void): void {
    this.onDisconnectCb = onDisconnect;
    this.onReconnectCb = onReconnect;
  }

  get isReconnecting(): boolean {
    return this.reconnectTimeoutId !== undefined;
  }

  private resetOpenPromise(): void {
    this.openSettled = false;
    this.isOpen = new Promise<void>((resolve, reject) => {
      this.resolveOpen = () => { this.openSettled = true; resolve(); };
      this.rejectOpen = (error) => { this.openSettled = true; reject(error); };
    });
    // The rejection is delivered to whoever awaits register()/announce()/sendIceCandidate();
    // on its own it must not surface as an unhandled rejection.
    this.isOpen.catch(() => {});
  }

  private handleClose(): void {
    if (this.closedIntentionally) return;
    if (!this.everOpened && !this.unreachableNotified) {
      // The server was never reached (refused, DNS failure, wrong URL...): say so instead of
      // leaving register() pending forever. A failure fires both "error" and "close": notify once.
      this.unreachableNotified = true;
      this.onError?.(SIGNALING_UNREACHABLE);
      // With reconnection enabled the attempts go on and register() resolves once one succeeds.
      if (!this.reconnect) this.rejectOpen(new Error(`Signaling server unreachable: ${this.serverUrl}`));
    }
    if (!this.reconnect) return;
    // A socket failure typically fires both "error" and "close"; only notify the
    // consumer once per disconnect. The flag is cleared on a successful reconnect.
    if (!this.disconnectNotified) {
      this.disconnectNotified = true;
      this.onDisconnectCb?.();
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closedIntentionally || this.reconnectTimeoutId !== undefined) return;
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * Math.pow(2, this.reconnectAttempt)
    );
    const jitter = 1 + Math.random() * RECONNECT_JITTER;
    const ms = Math.round(delay * jitter);
    this.reconnectAttempt++;
    this.reconnectTimeoutId = setTimeout(() => {
      this.reconnectTimeoutId = undefined;
      this.doReconnect();
    }, ms);
  }

  private doReconnect(): void {
    if (this.closedIntentionally) return;
    // Keep the pending promise when no socket ever opened: callers already waiting on
    // register() (initial connection failed) proceed as soon as an attempt succeeds.
    if (this.openSettled) this.resetOpenPromise();
    this.ws = new WebSocket(this.serverUrl);
    this.ws.addEventListener("open", () => {
      if (this.closedIntentionally) {
        this.resolveOpen();
        return;
      }
      const firstOpen = !this.everOpened;
      this.everOpened = true;
      this.reconnectAttempt = 0;
      this.disconnectNotified = false;
      this._wired = false;
      this.ensureWired();
      if (firstOpen) {
        // First successful connection: nothing to re-register, pending calls send for themselves
        this.resolveOpen();
        this.onReconnectCb?.();
        return;
      }
      this.register().then(() => {
        if (!this.closedIntentionally) this.onReconnectCb?.();
      });
      this.resolveOpen();
    });
    this.ws.addEventListener("close", () => this.handleClose());
    this.ws.addEventListener("error", () => this.handleClose());
  }

  private ensureWired() {
    if (this._wired) return;
    this._wired = true;
    this.ws.addEventListener("message", (ev) => {
      try {
        const raw = typeof ev.data === "string" ? ev.data : "{}";
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (!msg || msg.roomId !== this.roomId) return;
        if (msg.sys === "error" && typeof msg.code === "string") {
          this.onError?.(msg.code);
          return;
        }
        if (msg.sys === "roster") {
          const roster = Array.isArray(msg.roster) ? (msg.roster as PlayerId[]) : [];
          this.rosterHandlers.forEach((h) => h(roster));
          return;
        }
        if (typeof msg.from !== "string") return;
        if (msg.from === this.localId) return;
        const from = msg.from as PlayerId;
        if (msg.kind === "desc" && msg.payload != null) this.descHandlers.forEach((h) => h(msg.payload as RTCSessionDescriptionInit, from));
        if (msg.kind === "ice" && msg.payload != null) this.iceHandlers.forEach((h) => h(msg.payload as RTCIceCandidateInit, from));
      } catch {
        // ignore
      }
    });
  }

  async register(): Promise<void> {
    await this.isOpen;
    const payload: Record<string, unknown> = {
      roomId: this.roomId,
      from: this.localId,
      announce: true,
      kind: 'register',
    };
    if (this.roomToken !== undefined) payload.roomToken = this.roomToken;
    this.ws.send(JSON.stringify(payload));
  }

  async announce(localDescription: RTCSessionDescriptionInit, to?: PlayerId): Promise<void> {
    await this.isOpen;
    this.ensureWired();
    const env: SignalEnvelope = {
      kind: "desc",
      roomId: this.roomId,
      from: this.localId,
      to,
      payload: localDescription,
      announce: true,
    };
    this.ws.send(JSON.stringify(env));
  }

  onRemoteDescription(cb: (desc: RTCSessionDescriptionInit, from: PlayerId) => void): void {
    this.ensureWired();
    this.descHandlers.push(cb);
  }

  onIceCandidate(cb: (candidate: RTCIceCandidateInit, from: PlayerId) => void): void {
    this.ensureWired();
    this.iceHandlers.push(cb);
  }

  onRoster(cb: (roster: PlayerId[]) => void): void {
    this.ensureWired();
    this.rosterHandlers.push(cb);
  }

  async sendIceCandidate(candidate: RTCIceCandidateInit, to?: PlayerId): Promise<void> {
    await this.isOpen;
    this.ensureWired();
    const env: SignalEnvelope = {
      kind: "ice",
      roomId: this.roomId,
      from: this.localId,
      to,
      payload: candidate,
    };
    this.ws.send(JSON.stringify(env));
  }

  close(): void {
    this.closedIntentionally = true;
    if (this.reconnectTimeoutId !== undefined) {
      clearTimeout(this.reconnectTimeoutId);
      this.reconnectTimeoutId = undefined;
    }
    this.descHandlers.length = 0;
    this.iceHandlers.length = 0;
    this.rosterHandlers.length = 0;
    this.ws.close();
  }
}