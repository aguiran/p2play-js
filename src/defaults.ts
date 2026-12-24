/**
 * Default configuration constants. Not exported from the public API.
 */

export const PENDING_OFFER_TIMEOUT_MS = 30_000;
export const CONNECT_TIMEOUT_MS = 30_000;
export const OFFER_RETRY_DELAY_MS = 1000;
export const PING_INTERVAL_MS = 2000;
export const BACKPRESSURE_THRESHOLD_BYTES = 262144;
export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 30_000;
export const RELIABLE_HIGH_WATER_MARK_BYTES = 1_048_576;
export const RELIABLE_LOW_WATER_MARK_BYTES = 262_144;
export const MAX_MESSAGE_BYTES = 65_536;
export const MAX_REASSEMBLED_BYTES = 16_777_216;
export const QUEUE_POLL_INTERVAL_MS = 50;
export const TRANSFER_MAX_SIZE_BYTES = 67_108_864;
export const TRANSFER_OFFER_TIMEOUT_MS = 30_000;
export const TRANSFER_KEEP_PARTIAL_MS = 300_000;
export const STATE_HANDOVER_TIMEOUT_MS = 2000;
export const RELAY_DELAY_MS = 3000;
/** How long messages still arriving through a relay are accepted once the direct connection is up. */
export const RELAY_HANDOVER_GRACE_MS = 5000;
/** Upper bound for the number of players a peer may announce it relays for. */
export const RELAY_MAX_LINKS = 256;
/** Reliable bytes a relayed player may have on their way to it, per lane: the rest waits at the sender. */
export const RELAY_WINDOW_BYTES = 1_048_576;
/** Counted on top of each relayed message, so that many tiny ones are bounded too. */
export const RELAY_MESSAGE_COST_BYTES = 256;
/** ICE candidates kept for a player until its description arrives. */
export const ICE_BUFFER_PER_PLAYER = 64;
/** Players the roster does not list (yet) whose ICE candidates are kept. */
export const ICE_BUFFER_UNKNOWN_PLAYERS = 32;
/** Longest ICE candidate field accepted. Real candidate lines take a few hundred characters. */
export const ICE_CANDIDATE_MAX_CHARS = 2048;
