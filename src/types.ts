export type ConflictResolution = "timestamp";
export type SerializationStrategy = "json" | "binary-min";

export interface GameLibOptions {
  maxPlayers?: number;
  conflictResolution?: ConflictResolution;
  serialization?: SerializationStrategy;
  iceServers?: RTCIceServer[]; // STUN/TURN configuration
  cleanupOnPeerLeave?: boolean; // if true and we are host: remove leaving player and broadcast state
  debug?: DebugOptions;
  backpressure?: BackpressureOptions; // send-rate control strategy
  pingOverlay?: {
    enabled?: boolean;
    position?: "top-left" | "top-right" | "bottom-left" | "bottom-right";
    canvas?: HTMLCanvasElement | null;
  };
  /** Movement system configuration (interpolation/extrapolation) */
  movement?: MovementOptions;
  /** Override P2P timing (offer timeout, ping interval). Defaults from internal constants if omitted. Use positive values. */
  timing?: PeerTimingOptions;
}

export interface SendDebugInfo {
  type: "broadcast" | "send";
  to: PlayerId | "all";
  payloadBytes: number;
  delivered: number;
  queued: number;
  channel: "reliable" | "unreliable";
  serialization: SerializationStrategy;
  timestamp: number;
}

export interface DebugOptions {
  enabled?: boolean;
  onSend?: (info: SendDebugInfo) => void;
}

export interface SendOptions {
  /** Force sending via the unreliable DataChannel (no retransmission). By default, only move/ping use unreliable. */
  unreliable?: boolean;
}

export type BackpressureStrategy = "off" | "drop-moves" | "coalesce-moves";
export interface BackpressureOptions {
  strategy?: BackpressureStrategy;
  thresholdBytes?: number; // bufferedAmount threshold triggering the strategy (default: 262144 = 256KB)
}

/**
 * P2P timing overrides. Use positive values.
 */
export interface PeerTimingOptions {
  /** Timeout for pending WebRTC offer (ms). Past it the offer is dropped, then sent again while the roster still lists the peer. Default: 30000. */
  pendingOfferTimeoutMs?: number;
  /** Interval between P2P ping messages (ms). Default: 2000. */
  pingIntervalMs?: number;
  /**
   * Deadline (ms) for a connection whose offer has been answered to actually reach "connected".
   * Past it the attempt is dropped (and offered again by the initiating side). Default: 30000.
   */
  connectTimeoutMs?: number;
  /**
   * Delay (ms) before offering again to a roster peer whose attempt was dropped
   * (unanswered offer, connection timeout or failure). Default: 1000.
   */
  offerRetryDelayMs?: number;
}

export type PlayerId = string;

export interface PlayerState {
  id: PlayerId;
  position: { x: number; y: number; z?: number };
  velocity?: { x: number; y: number; z?: number };
}

export interface InventoryItem {
  id: string;
  type: string;
  quantity: number;
}

export interface InventoryState {
  [playerId: PlayerId]: InventoryItem[];
}

export interface GameObjectState {
  id: string;
  kind: string;
  data: Record<string, unknown>;
}

export interface GlobalGameState {
  players: Record<PlayerId, PlayerState>;
  inventories: InventoryState;
  objects: Record<string, GameObjectState>;
  tick: number;
}

export interface StateDelta {
  tick: number;
  changes: Array<{
    path: string; // e.g. players.<id>.position
    value: unknown;
  }>;
}

export interface NetMessageBase {
  t: string; // message type
  ts: number; // sender timestamp
  from: PlayerId;
  seq?: number; // per-sender monotonic sequence for dedup/ordering
  ttl?: number; // optional relay budget (host fallback)
}

export interface MoveMessage extends NetMessageBase {
  t: "move";
  position: { x: number; y: number; z?: number };
  velocity?: { x: number; y: number; z?: number };
}

export interface InventoryUpdateMessage extends NetMessageBase {
  t: "inventory";
  items: InventoryItem[];
}

export interface ObjectTransferMessage extends NetMessageBase {
  t: "transfer";
  to: PlayerId;
  item: InventoryItem;
}

export interface FullStateMessage extends NetMessageBase {
  t: "state_full";
  state: GlobalGameState;
}

export interface DeltaStateMessage extends NetMessageBase {
  t: "state_delta";
  delta: StateDelta;
}

// Generic payload sharing (application-defined content)
export interface SharedPayloadMessage extends NetMessageBase {
  t: "payload";
  payload: unknown;
  channel?: string; // optional routing hint for applications
}

// Consensus-related messages intentionally omitted

export type NetMessage =
  | MoveMessage
  | InventoryUpdateMessage
  | ObjectTransferMessage
  | FullStateMessage
  | DeltaStateMessage
  | SharedPayloadMessage;

/** How a network message reached us. */
export interface NetMessageMeta {
  /** True when the message arrived on the reliable (ordered, exactly-once) DataChannel. */
  reliable?: boolean;
}

export type EventHandlerMap = {
  playerMove: (playerId: PlayerId, position: { x: number; y: number; z?: number }) => void;
  inventoryUpdate: (playerId: PlayerId, inventory: InventoryItem[]) => void;
  objectTransfer: (fromPlayer: PlayerId, toPlayer: PlayerId, item: InventoryItem) => void;
  stateSync: (state: GlobalGameState) => void;
  stateDelta: (delta: StateDelta) => void;
  peerJoin: (playerId: PlayerId) => void;
  peerLeave: (playerId: PlayerId) => void;
  ping: (playerId: PlayerId, ms: number) => void;
  sharedPayload: (from: PlayerId, payload: unknown, channel?: string) => void;
  netMessage: (msg: NetMessage, meta?: NetMessageMeta) => void;
  hostChange: (hostId: PlayerId) => void;
  maxCapacityReached: (maxPlayers: number) => void;
};

export type EventName = keyof EventHandlerMap;

// Voice: selective peer audio over existing RTCPeerConnections
export type VoiceMode = "talk" | "listen";

export type VoiceState = "connecting" | "connected" | "disconnected" | "failed";

export interface VoiceOptions {
  /** "talk" = bidirectional (sendrecv), "listen" = receive-only (local recvonly, remote sendonly) */
  mode: VoiceMode;
  /** talk only — custom outgoing stream; ignored for listen. Defaults to getUserMedia({ audio: true }). */
  localStream?: MediaStream;
}

export type VoiceEventHandlerMap = {
  remoteStream: (peerId: PlayerId, stream: MediaStream) => void;
  remoteStreamRemoved: (peerId: PlayerId) => void;
  state: (peerId: PlayerId, state: VoiceState) => void;
  error: (peerId: PlayerId, error: Error) => void;
};

export type VoiceEventName = keyof VoiceEventHandlerMap;

// Movement: configuration options for smoothing and extrapolation
export interface MovementOptions {
  /** Maximum speed bound in units per second */
  maxSpeed?: number;
  /** Smoothing factor [0..1] applied each tick during interpolation */
  smoothing?: number;
  /** Max extrapolation window (ms) when an update is late */
  extrapolationMs?: number;
  /** World bounds to constrain positions (3D). depth is optional for back-compat */
  worldBounds?: { width: number; height: number; depth?: number };
  /** If true, disables all clamping against world bounds (infinite/open world) */
  ignoreWorldBounds?: boolean;
  /** Sphere radius for player-player collisions */
  playerRadius?: number;
}

