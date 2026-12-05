import type { NetMessage } from "../types.js";

/**
 * Runtime guard for NetMessage envelopes (anti-spoofing / invalid message rejection).
 * Verifies required base fields (t, from, ts) and per-type structure.
 * Used by StateManager.handleNetMessage to reject malformed or unknown messages
 * before they reach application logic.
 */
export function isValidNetMessage(msg: unknown): msg is NetMessage {
  if (msg === null || typeof msg !== "object") return false;
  const m = msg as Record<string, unknown>;
  if (typeof m.t !== "string" || typeof m.from !== "string" || typeof m.ts !== "number") return false;
  switch (m.t) {
    case "move": {
      const pos = m.position;
      return pos !== null && typeof pos === "object" && typeof (pos as Record<string, unknown>).x === "number" && typeof (pos as Record<string, unknown>).y === "number";
    }
    case "inventory":
      return Array.isArray(m.items);
    case "transfer": {
      if (typeof m.to !== "string" || m.item === null || typeof m.item !== "object") return false;
      const item = m.item as Record<string, unknown>;
      return typeof item.id === "string" && typeof item.quantity === "number" && typeof item.type === "string";
    }
    case "state_full":
      return m.state !== null && typeof m.state === "object";
    case "state_delta":
      return m.delta !== null && typeof m.delta === "object";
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
