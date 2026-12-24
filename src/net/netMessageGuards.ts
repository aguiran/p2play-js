import type { NetMessage } from "../types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Player ids are used as keys of plain objects (`state.players`, `state.inventories`). An id
 * that names an inherited property ("__proto__", "constructor", "toString"...) would read or
 * overwrite `Object.prototype` instead of an entry: such ids are never accepted.
 */
export function isSafePlayerId(id: unknown): id is string {
  return typeof id === "string" && !(id in Object.prototype);
}

/**
 * Runtime guard for NetMessage envelopes (anti-spoofing / invalid message rejection).
 * Verifies required base fields (t, from, ts) and per-type structure.
 * Used by StateManager.handleNetMessage to reject malformed or unknown messages
 * before they reach application logic.
 */
export function isValidNetMessage(msg: unknown): msg is NetMessage {
  if (msg === null || typeof msg !== "object") return false;
  const m = msg as Record<string, unknown>;
  if (typeof m.t !== "string" || !isSafePlayerId(m.from) || typeof m.ts !== "number") return false;
  switch (m.t) {
    case "move": {
      const pos = m.position;
      return pos !== null && typeof pos === "object" && typeof (pos as Record<string, unknown>).x === "number" && typeof (pos as Record<string, unknown>).y === "number";
    }
    case "inventory":
      return Array.isArray(m.items);
    case "transfer": {
      if (!isSafePlayerId(m.to) || m.item === null || typeof m.item !== "object") return false;
      const item = m.item as Record<string, unknown>;
      return typeof item.id === "string" && typeof item.quantity === "number" && typeof item.type === "string";
    }
    case "state_full":
      // The three collections are replaced or merged as a whole: a state without them is not one
      return isRecord(m.state) && isRecord(m.state.players) && isRecord(m.state.inventories) && isRecord(m.state.objects);
    case "state_delta":
      return isRecord(m.delta) && Array.isArray(m.delta.changes)
        && m.delta.changes.every((change) => isRecord(change) && typeof change.path === "string");
    case "payload":
      return true;
    default:
      return false;
  }
}

/**
 * The rotation carried by a move, if it is usable: an object whose x, y and z are all finite
 * numbers (Euler angles in radians). Anything else gives `undefined`, so that a malformed
 * rotation is ignored without dropping the rest of the move. Returns a fresh copy.
 */
export function readRotation(value: unknown): { x: number; y: number; z: number } | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { x, y, z } = value as Record<string, unknown>;
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") return undefined;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  return { x, y, z };
}
