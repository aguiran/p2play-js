import type { GlobalGameState } from "../types.js";

/**
 * Internal path utilities for dot-separated paths (e.g. "a.b.c").
 * Used by StateManager and ConflictResolver. Not exported from the public API.
 */

// Keys that would let a remote-controlled path escape the target object and
// walk into the prototype chain (prototype pollution). Paths containing any of
// these segments are rejected since state deltas can originate from untrusted peers.
const FORBIDDEN_KEYS = new Set<string>(["__proto__", "prototype", "constructor"]);

function isUnsafeSegment(seg: string): boolean {
  return FORBIDDEN_KEYS.has(seg);
}

export function getAtPath(obj: Record<string, unknown>, path: string): unknown {
  const segments = path.split(".");
  let cursor: unknown = obj;
  for (const seg of segments) {
    if (cursor === null || typeof cursor !== "object") return undefined;
    if (isUnsafeSegment(seg)) return undefined;
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

export function setAtPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  if (segments.length === 0) return;
  // Reject the whole path if any segment could pollute the prototype chain.
  if (segments.some(isUnsafeSegment)) return;
  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    cursor = (cursor[seg] ?? (cursor[seg] = {})) as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
}

/** Remove the key at `path`, if it exists. Missing intermediate objects are left alone (nothing is created). */
export function deleteAtPath(obj: Record<string, unknown>, path: string): void {
  const segments = path.split(".");
  if (segments.some(isUnsafeSegment)) return;
  let cursor: unknown = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    if (cursor === null || typeof cursor !== "object") return;
    cursor = (cursor as Record<string, unknown>)[segments[i]];
  }
  if (cursor === null || typeof cursor !== "object") return;
  delete (cursor as Record<string, unknown>)[segments[segments.length - 1]];
}

/**
 * Apply one change of a delta: a change without a value removes the key. That is what a
 * deleted path looks like once it went over the wire (JSON drops `undefined`), and leaving
 * the key behind with an `undefined` value would break every loop over the collection.
 */
export function applyAtPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  if (value === undefined) deleteAtPath(obj, path);
  else setAtPath(obj, path, value);
}

const isCollection = (value: unknown): boolean => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Paths are free-form: a change (local or received) may replace or remove one of the root
 * collections. Everything else relies on them being there, so a broken one is reset instead
 * of making every later message and every `tick()` throw.
 */
export function repairStateShape(state: GlobalGameState): void {
  if (!isCollection(state.players)) state.players = {};
  if (!isCollection(state.inventories)) state.inventories = {};
  if (!isCollection(state.objects)) state.objects = {};
  if (!Number.isFinite(state.tick)) state.tick = 0;
}
