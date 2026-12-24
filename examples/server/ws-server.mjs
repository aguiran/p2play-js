import { WebSocketServer } from 'ws';
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Reference WebSocket signaling server (rooms, roster, targeted relay).
 *
 * Optional security (env, all off by default):
 * - ENFORCE_SESSION_IDENTITY=1: overwrite msg.from with session identity when relaying. Messages of
 *   a socket that has none in that room (it never announced itself) are not relayed.
 * - REQUIRE_ROOM_TOKEN=1: require valid JWT at register (ROOM_TOKEN_SECRET must be set).
 *   If the JWT contains a roomId claim, it must match the message's roomId or the register is rejected.
 * - STRICT_ENVELOPES=1: reject invalid message shape.
 *
 * Always on:
 * - A message larger than MAX_PAYLOAD_BYTES (default 262144) closes the connection that sent it.
 * - `sys` (roster, errors) is what the server says: it is removed from what clients send, as is
 *   `roomToken`.
 * - A socket has one identity per room, given when it enters that room.
 *
 * Duplicate player ids (always checked):
 * - A register under a player id that another socket of the room already carries is put on hold
 *   while that socket is pinged (DUPLICATE_PROBE_MS, default 2000).
 * - It answers: the id is in use (same player in two tabs or on two devices). The newcomer gets
 *   { sys: 'error', roomId, code: 'duplicate_id' }; clients from v0.4.0 then stand down.
 *   With REJECT_DUPLICATE_IDS=1 the server also closes the newcomer; by default it is still
 *   admitted afterwards, as older servers did, so that older clients behave as before.
 * - It does not answer, or closes meanwhile: it was a dying connection (page reload, network
 *   change). It is dropped and the newcomer takes over; peers see the player leave and come back.
 *
 * Envelope schema (when STRICT_ENVELOPES=1):
 * - Required: roomId (string), kind in ['register', 'desc', 'ice'].
 * - Register: also require announce, from.
 * - Processing order: 1) validate envelope, 2) identity/register, 3) token if REQUIRE_ROOM_TOKEN.
 */

const port = process.env.PORT || 8787;
const debugLogs = process.env.DEBUG_LOGS === '1';
const enforceSessionIdentity = process.env.ENFORCE_SESSION_IDENTITY === '1';
const strictEnvelopes = process.env.STRICT_ENVELOPES === '1';
const requireRoomToken = process.env.REQUIRE_ROOM_TOKEN === '1';
const roomTokenSecret = process.env.ROOM_TOKEN_SECRET || '';
const rejectDuplicateIds = process.env.REJECT_DUPLICATE_IDS === '1';
const duplicateProbeMs = Number(process.env.DUPLICATE_PROBE_MS) > 0 ? Number(process.env.DUPLICATE_PROBE_MS) : 2000;
// Session descriptions take a few kilobytes: the 100 MiB that `ws` allows by default would only serve abuse
const maxPayload = Number(process.env.MAX_PAYLOAD_BYTES) > 0 ? Number(process.env.MAX_PAYLOAD_BYTES) : 262144;
const ALLOWED_KINDS = ['register', 'desc', 'ice'];
const wss = new WebSocketServer({ port, maxPayload });

if (requireRoomToken && !roomTokenSecret) {
  console.error('REQUIRE_ROOM_TOKEN=1 requires ROOM_TOKEN_SECRET to be set. Exiting.');
  process.exit(1);
}

// Map roomId -> { id: roomId, sockets: Set(ws), roster: Set<string> }
const rooms = new Map();
// Track per-connection metadata
const wsInfo = new WeakMap(); // ws -> { id: number, rooms: Map<roomId, playerId | undefined>, pending: Set<string> }
let clientCounter = 0;

/** The room is named when it is known, so that clients can tell which of their rooms the error is about. */
function sendError(ws, code, roomId) {
  try {
    ws.send(JSON.stringify(typeof roomId === 'string' && roomId ? { sys: 'error', roomId, code } : { sys: 'error', code }));
  } catch (_) {}
}

function sendErrorAndClose(ws, code, roomId) {
  sendError(ws, code, roomId);
  ws.close();
}

function validateEnvelope(msg, isRegister) {
  if (!msg || typeof msg !== 'object') return false;
  if (typeof msg.roomId !== 'string' || !msg.roomId) return false;
  if (typeof msg.kind !== 'string' || !ALLOWED_KINDS.includes(msg.kind)) return false;
  if (isRegister && msg.kind === 'register') {
    if (msg.announce === undefined || msg.announce === null) return false;
    if (typeof msg.from !== 'string') return false;
  }
  return true;
}

function getRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) rooms.set(roomId, (room = { id: roomId, sockets: new Set(), roster: new Set() }));
  return room;
}

/**
 * True when another socket of the room is still registered under this player id
 * (same player in two tabs, or a reconnection that registered before the old socket closed).
 */
function isPlayerStillConnected(room, playerId) {
  return socketsOfPlayer(room, playerId).length > 0;
}

function broadcastRoster(roomId, room) {
  const rosterMsg = JSON.stringify({ sys: 'roster', roomId, roster: [...room.roster] });
  for (const peer of room.sockets) if (peer.readyState === peer.OPEN) peer.send(rosterMsg);
}

/** Put a socket in a room; when it announces a player id, list it and send everyone the roster. */
function admit(ws, roomId, playerId, listed) {
  const room = getRoom(roomId);
  const info = wsInfo.get(ws);
  room.sockets.add(ws);
  // One identity per room: entering another room under another id changes nothing here
  info.rooms.set(roomId, playerId);
  if (listed && playerId) {
    room.roster.add(playerId);
    broadcastRoster(roomId, room);
  }
  console.log(`[conn#${info.id}] joined room '${roomId}'`);
  logRoomsSummary();
  return room;
}

/** Take a socket out of every room it is in and tell the remaining sockets. Safe to call twice. */
function detach(ws) {
  const info = wsInfo.get(ws);
  if (!info) return;
  const joined = [...info.rooms];
  info.rooms.clear();
  for (const [rid, playerId] of joined) {
    const room = rooms.get(rid);
    if (!room) continue;
    room.sockets.delete(ws);
    // The roster lists player ids, not sockets: keep the id while another socket still carries it,
    // otherwise that player would be missing from every later roster although still connected.
    if (playerId && !isPlayerStillConnected(room, playerId)) room.roster.delete(playerId);
    if (room.sockets.size === 0) {
      rooms.delete(rid);
      console.log(`[rooms] '${rid}' is now empty and removed`);
    } else {
      broadcastRoster(rid, room);
    }
  }
}

/** Player id a socket carries in a room, if any. */
function identityIn(room, ws) {
  return wsInfo.get(ws)?.rooms.get(room.id);
}

/** Sockets of the room registered under this player id, other than `except`. */
function socketsOfPlayer(room, playerId, except) {
  return [...room.sockets].filter((peer) => peer !== except && identityIn(room, peer) === playerId);
}

/**
 * Ping sockets and tell whether one of them is alive: resolves true at the first pong, false
 * when they have all closed or none answered in time. Browsers answer pings by themselves,
 * even in a background tab; a page being reloaded or a connection lost on the way does not.
 */
function probeAlive(sockets, timeoutMs) {
  return new Promise((resolve) => {
    let open = 0;
    let done = false;
    const watched = [];
    const finish = (alive) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const [socket, onPong, onClose] of watched) {
        socket.off('pong', onPong);
        socket.off('close', onClose);
      }
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    for (const socket of sockets) {
      if (socket.readyState !== socket.OPEN) continue;
      open++;
      const onPong = () => finish(true);
      const onClose = () => { if (--open === 0) finish(false); };
      watched.push([socket, onPong, onClose]);
      socket.on('pong', onPong);
      socket.on('close', onClose);
      try { socket.ping(); } catch (_) {}
    }
    if (open === 0) finish(false);
  });
}

function logRoomsSummary() {
  const summary = [...rooms.entries()].map(([rid, room]) => `${rid}(${room.sockets.size})`).join(', ') || 'none';
  console.log(`[rooms] ${summary}`);
}

/** Verify HS256 JWT; returns payload (with sub, roomId, exp) or null. */
function verifyRoomToken(token, secret) {
  if (!token || typeof token !== 'string' || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const [headerB64, payloadB64, sigB64] = parts;
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());
    const toSign = `${headerB64}.${payloadB64}`;
    const expectedSig = Buffer.from(createHmac('sha256', secret).update(toSign).digest('base64url'));
    const givenSig = Buffer.from(sigB64);
    // Constant-time comparison: how long a wrong signature takes to be refused must say nothing about it
    if (givenSig.length !== expectedSig.length || !timingSafeEqual(givenSig, expectedSig)) return null;
    if (payload.exp != null && Date.now() >= payload.exp * 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

wss.on('connection', (ws, req) => {
  const id = ++clientCounter;
  wsInfo.set(ws, { id, rooms: new Map(), pending: new Set() });
  // Too large or malformed frames: `ws` closes that connection. Without a listener, the error
  // would stop the whole server.
  ws.on('error', (error) => console.warn(`[conn#${id}] ${error.message}`));
  console.log(`[conn#${id}] open from ${req?.socket?.remoteAddress || 'unknown'}`);

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      console.warn(`[conn#${id}] invalid JSON, message ignored (${data.toString().slice(0, 120)}...)`);
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const { roomId, kind, from, to, announce } = msg;
    if (strictEnvelopes) {
      const room = roomId ? (rooms.get(roomId) ?? null) : null;
      const isRegister = room ? !room.sockets.has(ws) : true;
      if (!validateEnvelope(msg, isRegister)) {
        sendErrorAndClose(ws, 'invalid_envelope', roomId);
        return;
      }
    } else if (!roomId) {
      console.warn(`[conn#${id}] message ignored: missing roomId`);
      return;
    }
    // An object would make a room nobody else can enter, and may not even be printable
    if (typeof roomId !== 'string' && typeof roomId !== 'number') return;
    const info = wsInfo.get(ws);
    // Registration on hold (duplicate id check in progress): nothing to relay yet
    if (info.pending.has(roomId)) return;
    // The room is only created once the socket is admitted: a refused register leaves nothing behind
    let room = rooms.get(roomId);
    if (!room || !room.sockets.has(ws)) {
      const claimedId = typeof from === 'string' && from ? from : undefined;
      let playerId = announce ? claimedId : undefined;
      let listed = !!playerId;
      if (requireRoomToken) {
        const token = msg.roomToken;
        if (!token || typeof token !== 'string') {
          sendErrorAndClose(ws, 'auth_required', roomId);
          return;
        }
        const payload = verifyRoomToken(token, roomTokenSecret);
        if (!payload) {
          sendErrorAndClose(ws, 'auth_required', roomId);
          return;
        }
        if (payload.roomId != null && payload.roomId !== '' && String(payload.roomId) !== String(roomId)) {
          sendErrorAndClose(ws, 'auth_required', roomId);
          return;
        }
        playerId = (enforceSessionIdentity && typeof payload.sub === 'string' && payload.sub) ? payload.sub : playerId;
        listed = !!(announce && playerId);
      }
      const holders = listed && room ? socketsOfPlayer(room, playerId, ws) : [];
      if (holders.length > 0) {
        // The id is already carried by another socket: find out whether that one is alive
        // before letting this one in (see "Duplicate player ids" at the top of this file).
        info.pending.add(roomId);
        probeAlive(holders, duplicateProbeMs).then((alive) => {
          info.pending.delete(roomId);
          if (ws.readyState !== ws.OPEN) return;
          if (alive) {
            console.log(`[conn#${id}] player id '${playerId}' is already in use in room '${roomId}'`);
            sendError(ws, 'duplicate_id', roomId);
            if (rejectDuplicateIds) {
              ws.close();
              return;
            }
          } else {
            // Dying connections of the same player: the newcomer replaces them
            for (const old of holders) {
              detach(old);
              try { old.terminate(); } catch (_) {}
            }
          }
          relay(ws, admit(ws, roomId, playerId, listed), msg);
        });
        return;
      }
      room = admit(ws, roomId, playerId, listed);
    }
    relay(ws, room, msg);
  });

  ws.on('close', () => {
    detach(ws);
    console.log(`[conn#${id}] close`);
    logRoomsSummary();
  });
});

/** Targeted delivery if 'to' is provided, else broadcast to the room (excluding the sender). */
function relay(ws, room, msg) {
  const { roomId, kind, from, to } = msg;
  const payloadSize = Buffer.byteLength(JSON.stringify(msg));
  let delivered = 0;
  const senderPlayerId = enforceSessionIdentity ? identityIn(room, ws) : undefined;
  // Nobody vouches for the `from` of a socket that never announced itself: not relayed
  if (enforceSessionIdentity && senderPlayerId == null) return;
  const relayMsg = (targetMsg) => {
    // The room token is the sender's credential, meant for this server only: never pass it on.
    // `sys` marks what this server itself says (roster, errors): no client may say it in its name.
    const { roomToken: _roomToken, sys: _sys, ...out } = targetMsg;
    if (senderPlayerId != null) out.from = senderPlayerId;
    return JSON.stringify(out);
  };
  if (to) {
    for (const peer of room.sockets) {
      if (peer !== ws && identityIn(room, peer) === to && peer.readyState === ws.OPEN) {
        peer.send(relayMsg(msg));
        delivered++;
      }
    }
  } else {
    for (const peer of room.sockets) {
      if (peer !== ws && peer.readyState === ws.OPEN) {
        peer.send(relayMsg(msg));
        delivered++;
      }
    }
  }
  if (debugLogs) {
    console.log(`[room:${roomId}] kind=${JSON.stringify(kind)} from=${JSON.stringify(from)} to=${JSON.stringify(to || 'all')} delivered=${delivered} size=${payloadSize}B`);
  }
}

console.log(`WS signaling server listening on ws://localhost:${port}`);

