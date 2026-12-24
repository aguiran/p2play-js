import { PlayerId, SignalingStatus } from "../types.js";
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

/**
 * Code passed to `onError` when the signaling server reports that another live connection is
 * already registered under the same player id in the room (same player in two tabs or on two
 * devices). This instance then stops signaling for good: it stays alone and never reconnects,
 * so the connection that was there first keeps working. Requires a server that checks it
 * (the reference server does); with a server that does not, nothing is reported.
 */
export const SIGNALING_DUPLICATE_ID = "duplicate_id";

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
  private stateHandlers: Array<(state: SignalingStatus, reason?: string) => void> = [];
  private linkState: SignalingStatus = "connecting";
  private linkReason: string | undefined;

  constructor(
    public localId: PlayerId,
    public roomId: string,
    serverUrl: string,
    options?: {
      reconnect?: boolean;
      roomToken?: string;
      /**
       * Called with the server's error code (e.g. "auth_required", or "duplicate_id" when the
       * player id is already in use in the room: see `SIGNALING_DUPLICATE_ID`), or with
       * "signaling_unreachable" when the server could not be reached at all (once; with
       * `reconnect` the attempts go on).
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
    const socket = (this.ws = new WebSocket(serverUrl));
    socket.addEventListener("open", () => {
      this.everOpened = true;
      this.setLinkState("open");
      this.resolveOpen();
    });
    this.ensureWired();
    socket.addEventListener("close", () => this.handleClose(socket));
    socket.addEventListener("error", () => this.handleClose(socket));
  }

  setReconnectCallbacks(onDisconnect?: () => void, onReconnect?: () => void): void {
    this.onDisconnectCb = onDisconnect;
    this.onReconnectCb = onReconnect;
  }

  get isReconnecting(): boolean {
    return this.reconnectTimeoutId !== undefined;
  }

  /**
   * Follow the link to the signaling server: "connecting" (not reached yet), "open",
   * "reconnecting" (lost, attempts under way) or "closed" (lost for good, or `close()` called).
   * `reason` is the error code that explains the state, if any. The callback is called at once
   * with the current state, then on every change.
   */
  onStateChange(cb: (state: SignalingStatus, reason?: string) => void): void {
    this.stateHandlers.push(cb);
    cb(this.linkState, this.linkReason);
  }

  private setLinkState(state: SignalingStatus, reason?: string): void {
    if (state === this.linkState && reason === this.linkReason) return;
    this.linkState = state;
    this.linkReason = reason;
    for (const handler of [...this.stateHandlers]) {
      try { handler(state, reason); } catch {}
    }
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

  private handleClose(socket: WebSocket): void {
    if (this.closedIntentionally) return;
    // Late event of a socket that has been replaced: the current one is not concerned
    if (socket !== this.ws) return;
    if (!this.everOpened && !this.unreachableNotified) {
      // The server was never reached (refused, DNS failure, wrong URL...): say so instead of
      // leaving register() pending forever. A failure fires both "error" and "close": notify once.
      this.unreachableNotified = true;
      this.setLinkState(this.reconnect ? "connecting" : "closed", SIGNALING_UNREACHABLE);
      this.onError?.(SIGNALING_UNREACHABLE);
      // With reconnection enabled the attempts go on and register() resolves once one succeeds.
      if (!this.reconnect) this.rejectOpen(new Error(`Signaling server unreachable: ${this.serverUrl}`));
    }
    if (!this.reconnect) {
      // Nothing will bring the link back: say so, the peers already connected stay connected.
      // What the server refused just before closing (e.g. "auth_required") stays the reason.
      if (this.linkState !== "closed") this.setLinkState("closed", this.linkReason);
      return;
    }
    if (this.everOpened) this.setLinkState("reconnecting", this.linkReason);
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
    const previous = this.ws;
    const socket = (this.ws = new WebSocket(this.serverUrl));
    // An "error" without "close" can leave the previous socket open: two live sockets under
    // the same player id is exactly what the server reports as a duplicate.
    try { previous.close(); } catch {}
    socket.addEventListener("open", () => {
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
      this.setLinkState("open");
      if (firstOpen) {
        // First successful connection: nothing to re-register, pending calls send for themselves
        this.resolveOpen();
        this.onReconnectCb?.();
        return;
      }
      this.register().then(() => {
        if (!this.closedIntentionally) this.onReconnectCb?.();
      }).catch(() => {
        // The socket closed again before the registration left: its "close" schedules the next attempt
      });
      this.resolveOpen();
    });
    socket.addEventListener("close", () => this.handleClose(socket));
    socket.addEventListener("error", () => this.handleClose(socket));
  }

  private ensureWired() {
    if (this._wired) return;
    this._wired = true;
    this.ws.addEventListener("message", (ev) => {
      try {
        const raw = typeof ev.data === "string" ? ev.data : "{}";
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (!msg) return;
        // Errors concern this connection: servers do not always say which room they are about
        if (msg.sys === "error" && typeof msg.code === "string" && (msg.roomId === undefined || msg.roomId === this.roomId)) {
          this.handleServerError(msg.code);
          return;
        }
        if (msg.roomId !== this.roomId) return;
        if (msg.sys === "roster") {
          const roster = Array.isArray(msg.roster) ? (msg.roster as unknown[]).filter((id): id is PlayerId => typeof id === "string") : [];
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

  private handleServerError(code: string): void {
    if (code === SIGNALING_DUPLICATE_ID) {
      // Another live connection holds this player id: taking part anyway would make the other
      // peers flip between the two. Tell the application, then stand down for good.
      const onError = this.onError;
      this.setLinkState("closed", code);
      this.close();
      onError?.(code);
      return;
    }
    // The socket stays open, but the server refused something (e.g. the registration)
    this.setLinkState(this.linkState, code);
    this.onError?.(code);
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
    if (this.linkState !== "closed") this.setLinkState("closed");
    this.stateHandlers.length = 0;
    this.ws.close();
  }
}