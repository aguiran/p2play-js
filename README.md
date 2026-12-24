## @p2play-js/p2p-game

Modular TypeScript library to build browser-based P2P (WebRTC) multiplayer games, with state synchronization and consistency strategies.

<!-- Badges -->
[![CI](https://github.com/aguiran/p2play-js/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aguiran/p2play-js/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@p2play-js/p2p-game.svg)](https://www.npmjs.com/package/@p2play-js/p2p-game)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![codecov](https://codecov.io/gh/aguiran/p2play-js/graph/badge.svg)](https://codecov.io/gh/aguiran/p2play-js)
[![Bundle size](https://deno.bundlejs.com/badge?q=@p2play-js/p2p-game)](https://bundlejs.com/?q=@p2play-js/p2p-game)

### Visual Example / Demo

[![Demo](https://raw.githubusercontent.com/aguiran/p2play-js/refs/heads/main/examples/demo-p2play-js.gif)](https://github.com/aguiran/p2play-js/tree/main/examples)

**[Basic demo](https://www.getlost.ovh/example/basic.html?utm_source=github)**

**[Complete demo](https://www.getlost.ovh/example/complete.html?utm_source=github)**

**[Voice demo](https://www.getlost.ovh/example/voice.html?utm_source=github)**

### Installation

```bash
npm install @p2play-js/p2p-game
```

This library targets browser runtimes (`RTCPeerConnection`, DOM). Timers use global `setInterval`/`clearInterval` for Node-based testing, but the runtime is not designed for SSR or production Node servers.

### Quick API

```ts
import { P2PGameLibrary, WebSocketSignaling } from "@p2play-js/p2p-game";

const signaling = new WebSocketSignaling("playerA", "room-42", "ws://localhost:8787");
const multiplayer = new P2PGameLibrary({
  maxPlayers: 4,
  conflictResolution: "timestamp",
  pingOverlay: { enabled: true, position: "top-right" },
  signaling,
  // Optional:
  // serialization: 'binary-min',
  // cleanupOnPeerLeave: true,
  // backpressure: { strategy: 'coalesce-moves', thresholdBytes: 262144 },
  // timing: { pendingOfferTimeoutMs: 30000, connectTimeoutMs: 30000, offerRetryDelayMs: 1000, pingIntervalMs: 2000, stateHandoverTimeoutMs: 2000 }, // override P2P timing (use positive values)
  // debug: {
  //   enabled: true,
  //   onSend(info) {
  //     console.log('[send]', info.type, 'to', info.to, 'channel=', info.channel, 'bytes=', info.payloadBytes, 'delivered=', info.delivered, 'queued=', info.queued);
  //   }
  // },
  // movement: {
  //   maxSpeed: 500,
  //   smoothing: 0.25,
  //   extrapolationMs: 140,
  //   worldBounds: { width: 4000, height: 3000, depth: 500 },
  //   playerRadius: 20
  // },
  // iceServers: [
  //   { urls: ['stun:stun.l.google.com:19302'] },
  //   { urls: ['turn:turn.example.com:3478'], username: 'user', credential: 'pass' }
  // ],
  // relay: { enabled: true }, // players who cannot connect directly go through a common peer (since v0.6.0)
});

// One event for the status line of the game (since v0.6.0); subscribe before start()
multiplayer.on("connectionState", ({ status }) => {
  // "connecting" | "alone" | "connected" | "reconnecting" | "disconnected" | "closed"
});

await multiplayer.start();

// Mutation events fire on the sender and on receiving peers (since v0.2.1),
// so the same handler can drive every UI in the room.
multiplayer.on("playerMove", (playerId, pos, rotation) => {}); // rotation: only when the move carried one
multiplayer.on("inventoryUpdate", (playerId, items) => {});
multiplayer.on("objectTransfer", (from, to, item) => {});
multiplayer.on("stateSync", (full) => {});
multiplayer.on("stateDelta", (delta) => {});
multiplayer.on("sharedPayload", (from, payload, channel) => {});

multiplayer.on("hostChange", (hostId) => {
  console.log("New host:", hostId);
});
```

### FULL API

📚 **Full documentation available at**: https://www.getlost.ovh  
*Comprehensive guide covering complete API reference with all methods and types, detailed architecture explanations (WebRTC full-mesh topology, state synchronization strategies), networking specifics (signaling protocols, STUN/TURN configuration, backpressure handling), advanced movement system (interpolation, extrapolation, collision detection), real-world examples and game workflow patterns, plus production deployment best practices and troubleshooting guides*

#### Sending actions

```ts
multiplayer.broadcastMove("playerA", { x: 10, y: 5, z: 0 }, { x: 1, y: 0, z: 0 });
// Optional orientation (Euler angles in radians, since v0.5.0)
multiplayer.broadcastMove("playerA", { x: 10, y: 5, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: Math.PI / 2, z: 0 });

multiplayer.updateInventory("playerA", [{ id: "potion", type: "heal", quantity: 1 }]);

multiplayer.transferItem("playerA", "playerB", { id: "potion", type: "heal", quantity: 1 });

// State sync
multiplayer.broadcastFullState("playerA");

multiplayer.broadcastDelta("playerA", ["players.playerA.position"]);

// Generic payload sharing
multiplayer.broadcastPayload("playerA", { hp: 37, pos: { x: 120, y: 80 }, headYaw: 91 }, "status");
multiplayer.sendPayload("playerA", "playerB", { waypoint: { x: 500, y: 200 } }, "waypoint");

// If you want to persist some payload (e.g., HP) into shared state, mutate and broadcast a delta:
multiplayer.setStateAndBroadcast("playerA", [
  { path: "objects.status_playerA", value: { id: "status_playerA", kind: "playerStatus", data: { hp: 37 } } }
]);
```

### Implemented concepts

- WebRTC DataChannels (P2P) synchronization + WebSocket signaling (rooms)
- **Dual DataChannels per peer**: automatic routing between a fast unreliable channel (move/ping) and a reliable channel (inventory, transfers, state sync, payloads)
- **Binary messages, flow control and file transfers**: raw bytes without base64, a send queue that respects `bufferedAmount` and the maximum message size, and resumable transfers with progress
- **Selective peer voice** (since `v0.3.0`): bidirectional (`talk`) or one-way (`listen`) audio per peer pair, negotiated on the existing peer connections — no extra mesh, no SFU, no signaling protocol change
- Global shared state: players, inventories, objects, tick. `getState()` returns a deep copy so mutations do not affect internal state; use `broadcastMove()`, `setStateAndBroadcast()`, etc. to mutate and sync.
- Sync strategies: the library handles both full snapshots (`state_full`) and delta updates (`state_delta`). Your app decides when to send each via `broadcastFullState()` or `broadcastDelta()`.
- Consistency strategy: `timestamp`
- Event handling: movement, inventories, transfers, shared payloads
- Ping overlay: per-peer latency, simple chart
- **Connection state** (since `v0.6.0`): one `connectionState` event tells where the connection to the room stands, including when the signaling server is lost
- **Relay through a common peer** (since `v0.6.0`, opt-in): two players who cannot connect directly still play together when a third one is connected to both

### Dual DataChannels (reliable / unreliable)

Each peer connection uses **two separate DataChannels** for optimal performance and reliability:

| Channel | Label | Config | Message types |
|---------|-------|--------|---------------|
| Unreliable | `game-unreliable` | `ordered: false, maxRetransmits: 0` | `move`, `ping`, `pong`, and what is sent with `{ unreliable: true }` |
| Reliable | `game-reliable` | `ordered: true` (SCTP default = reliable) | `inventory`, `transfer`, `state_full`, `state_delta`, `payload`, binary messages, file transfers |

Routing is automatic based on message type. You can override it for normally-reliable messages by passing `{ unreliable: true }`:

```ts
// Sent via reliable channel (default for payloads)
multiplayer.broadcastPayload("playerA", { hp: 37 }, "status");

// Force unreliable channel (lower latency, no retransmission)
multiplayer.broadcastPayload("playerA", { cursor: { x: 100, y: 200 } }, "cursor", { unreliable: true });

// Same override available on:
multiplayer.updateInventory("playerA", items, { unreliable: true });
multiplayer.transferItem("playerA", "playerB", item, { unreliable: true });
multiplayer.sendPayload("playerA", "playerB", data, "channel", { unreliable: true });
```

`broadcastMove` and `announcePresence` always use unreliable (by design). `broadcastFullState` and `broadcastDelta` always use reliable (critical data).

### Binary messages

`sendBinary` / `broadcastBinary` send raw bytes (an `ArrayBuffer` or any typed array / `DataView`) without JSON or base64. Receivers get a `binaryPayload` event with an `ArrayBuffer` and the optional channel name. Like the other broadcasts, the local sender receives the event too.

```ts
multiplayer.on("binaryPayload", (from, data, channel) => {
  if (channel === "texture") useBytes(new Uint8Array(data));
});

await multiplayer.sendBinary("playerB", bytes, "texture");        // reliable, any size
await multiplayer.broadcastBinary(positionBytes, "pos", { unreliable: true }); // one message, may be lost
```

Reliable binary messages go through the flow-controlled queue described below; `{ unreliable: true }` sends immediately on the unreliable channel (the message is dropped when that channel is not open or is saturated) and requires the data to fit in a single message. `broadcastBinary` resolves once every peer's copy has been handed over or given up (a peer that left); it only rejects when the data cannot be sent at all. Peers running a version older than this feature (before `v0.4.0`) ignore binary messages.

### Flow control on the reliable channel

`RTCDataChannel.send()` buffers without limit: handing it megabytes at once saturates the channel and delays everything sent afterwards. The library keeps a send queue per peer for the reliable channel:

- data is only handed to the DataChannel while `bufferedAmount` is under a high water mark, and resumes when it drains (`bufferedamountlow`);
- messages larger than the maximum message size are split and reassembled by the receiver;
- game messages always go before bulk data (file transfers), which only uses the channel under a low water mark. Game messages and bulk data still share one ordered channel: a game message waits behind the bulk data already handed to the channel (at most the low water mark), never behind the rest of the transfer.

The queue is used by `sendReliable`, `broadcastReliable`, `sendBinary`, `broadcastBinary` and transfers. `sendReliable` and `sendBinary` return a promise that resolves once the message has been handed to the DataChannel, and rejects if the peer is unknown or leaves first; the promise of the two broadcasts resolves once every copy has been handed over or given up:

```ts
await multiplayer.sendReliable("playerB", bigLevelDescription, "level"); // received as sharedPayload
multiplayer.getSendBacklog("playerB"); // bytes still waiting (queue + DataChannel buffer)
```

Existing methods (`sendPayload`, `broadcastPayload`, state and inventory messages) are unchanged by default: they are handed to the DataChannel immediately, so they can overtake a message still waiting in the queue. To route them through the queue as well (one order for everything reliable), opt in:

```ts
const multiplayer = new P2PGameLibrary({
  signaling,
  flowControl: {
    reliable: true,              // default false
    highWaterMarkBytes: 1048576, // default 1 MiB
    lowWaterMarkBytes: 262144,   // default 256 KiB (bulk data)
    maxMessageBytes: 65536,      // default 64 KiB, capped by what the connection reports
    maxReassembledBytes: 16777216, // default 16 MiB a peer can have in reassembly: beyond it, the message is dropped
  },
});
```

### Backpressure on the unreliable channel

When the unreliable channel holds more than `backpressure.thresholdBytes` (default 262144) of unsent data, `backpressure.strategy` decides what happens to moves:

- `"coalesce-moves"` (default): they wait, and only the latest one is kept;
- `"drop-moves"`: they are dropped until the channel drains;
- `"off"`: they are handed to the channel anyway.

### File and blob transfers

`multiplayer.transfers` sends a `Blob`/`File`, an `ArrayBuffer` or a typed array to one peer, as raw binary chunks in the bulk lane of the queue: a large transfer neither saturates the channel nor blocks game messages.

```ts
// Sender
const transfer = multiplayer.transfers.send("playerB", file, {
  id: contentHash,          // optional; identifies the content for resuming
  name: file.name,
  meta: { level: "castle" },
});
multiplayer.transfers.on("progress", (p) => console.log(p.direction, p.transferredBytes, "/", p.size));
await transfer.done;        // resolves when the receiver has every byte; transfer.cancel() aborts

// Receiver
multiplayer.transfers.on("complete", (t) => {
  if (t.direction === "receive") save(t.name, t.data); // Uint8Array
});
multiplayer.transfers.on("error", (e) => console.warn(e.id, e.reason, e.transferredBytes));
```

By default incoming transfers are accepted automatically. To decide (for example when the content may already be cached), disable it and answer the `offer` event:

```ts
const multiplayer = new P2PGameLibrary({ signaling, transfers: { autoAccept: false } });
multiplayer.transfers.on("offer", (offer) => {
  if (cache.has(offer.id)) offer.reject("already-have");
  else offer.accept();
});
```

**Resume.** When a transfer is interrupted (the sender leaves, the channel fails), the receiver keeps the bytes it has (`keepPartialMs`, 5 minutes by default). When the same `id` with the same size is offered again — by the same peer after it reconnects, or by another peer such as a new host — the receiver asks only for the missing part (`offer.receivedBytes` tells how much it already has). Use a stable `id` (a content hash) to benefit from it. `transfers.discard(id)` frees kept bytes.

Options: `autoAccept` (default `true`), `maxSizeBytes` (default 64 MiB; received data is held in memory), `maxTotalBytes` (default 4 × `maxSizeBytes`: what all unfinished incoming transfers may hold together; an offer that does not fit evicts interrupted transfers kept for a resume, oldest first, then is refused with `"rejected: busy"`), `chunkBytes`, `offerTimeoutMs` (default 30 s), `keepPartialMs`.

### Movement options

`tick()` runs the built-in movement helpers on `state.players`. The defaults are unchanged; the following options are opt-in.

```ts
const multiplayer = new P2PGameLibrary({
  signaling,
  movement: {
    // World bounds that can be centred on 0 or negative; an axis without bounds is free.
    // A function gives a box per player (e.g. the room the player is in).
    worldBox: { minX: -12, maxX: 12, minZ: -8, maxZ: 8 },
    // Players walk on x/z, y is the vertical axis
    groundAxes: "xz",
    // Remote players glide towards the received position instead of jumping to it
    remoteMotion: "smooth",
    smoothingTimeMs: 100,   // time constant of the glide
    extrapolationMs: 250,   // how long a late update is prolonged along the velocity
    snapDistance: 3,        // beyond this, a move is a teleport: no glide, no collision sweep
    maxSpeed: 8,
    playerRadius: 0.3,
    collision: {
      mode: "slide",        // "push" (default) | "slide" | "off"
      // Pairs that must not collide: another room or floor, spectators, team-mates...
      filter: (local, other) => roomOf(local.id) === roomOf(other.id) && Math.abs(local.position.y - other.position.y) < 1,
      // Check the corrected position against your own level (walls, floors)
      validatePosition: (candidate, { previous }) => (level.isWalkable(candidate) ? candidate : false),
    },
  },
});
```

- `worldBox` takes precedence over `worldBounds` (whose box starts at 0) and `ignoreWorldBounds`.
- With `remoteMotion: "smooth"`, `getState().players[id].position` is the displayed (smoothed) position of remote players; the `playerMove` event still carries the position as received. The local player is never moved by the smoothing.
- Collision `mode: "slide"` stops the local player at the edge of another player's disc in the ground plane (`groundAxes`) and lets it slide along it; it does not eject a player that already overlaps another one, and keeps it in place rather than squeezing it between two players. Only the local player is ever moved. A local step longer than `snapDistance` is a teleport and is not swept against the other players.
- `collision.filter` is the hook for everything the library cannot know about your world (rooms, floors, teams, ghosts): return `false` and the pair does not collide, in every mode.
- `validatePosition` is called only when a collision moved the local player. Return another position, `false` to send the player back to where it was before the move, or nothing to accept.
- `slideAgainstCircles(previous, wanted, others, radius)` is exported for applications that run their own movement loop.

### Player orientation (rotation)

Since `v0.5.0`, a move can carry the player's orientation, so that remote peers see the player facing the same way. `broadcastMove` takes it as an optional fourth argument; nothing changes for games that never send one.

```ts
// Euler angles in radians. The library only carries and smooths the three angles:
// the axis order is your choice (e.g. three.js default "XYZ").
multiplayer.broadcastMove(selfId, position, velocity, { x: 0, y: heading, z: 0 });

// A player who stops and turns: same position, new rotation
multiplayer.broadcastMove(selfId, position, { x: 0, y: 0, z: 0 }, { x: 0, y: newHeading, z: 0 });

// On every peer
const { rotation } = multiplayer.getState().players[playerId]; // { x, y, z } | undefined
if (rotation) mesh.rotation.set(rotation.x, rotation.y, rotation.z);
```

- A game that only turns around its vertical axis sends just that angle (`{ x: 0, y: angle, z: 0 }` with `groundAxes: "xz"`).
- `PlayerState.rotation` and `MoveMessage.rotation` are optional `{ x, y, z }`. Once a player has a rotation, every move it sends carries its last one, even when `broadcastMove` is called without it: a move that replaces a queued one (backpressure) or follows a lost one never loses the orientation. `null` or a malformed rotation passed to `broadcastMove` counts as none. The local player's rotation is applied at once when it sends it.
- Moves travel on the unreliable channel and can be lost, like the position always could. If the very last move (a player who stops and turns) is lost, peers keep the previous pose until the next move: resend the last move from time to time while the player stands still if the final pose matters.
- Receivers keep a rotation only when `x`, `y` and `z` are all finite numbers. A malformed one is ignored and the rest of the move (position, velocity) is still applied. As for the position, a peer can only turn its own player.
- Default remote motion: the received rotation is applied at once. With `remoteMotion: "smooth"`, each angle turns towards the received one by the shortest way (from 3 rad to -3 rad it turns 0.28 rad across ±π, not 6 rad back), with the same `smoothingTimeMs` as the position, and `getState()` exposes the displayed angles. A displayed angle is kept within π of the received one, so it can briefly lie outside ±π (an equivalent angle); it equals the received value once settled. A teleport (beyond `snapDistance`) turns the player at once too. There is no angular extrapolation.
- The `playerMove` event receives the rotation as a third argument when the move carried a valid one (as received, not smoothed).
- `shortestAngleDelta(from, to)` is exported for games that smooth angles themselves.
- Peers older than `v0.5.0` ignore the field: they keep moving the player without turning it.

### Selective peer voice (talk / listen)

Since `v0.3.0`, the library supports selective peer-to-peer audio on the **same** `RTCPeerConnection`s used for DataChannels, via standard SDP renegotiation. No second connection per pair, no media server, and **zero signaling changes**: renegotiation reuses the existing `desc`/`ice` envelopes, so custom `SignalingAdapter` implementations and the reference WS server keep working as-is.

| Mode     | Local (caller)  | Remote   | Use case |
|----------|-----------------|----------|----------|
| `talk`   | sendrecv        | sendrecv | Bidirectional call |
| `listen` | recvonly        | sendonly | One-way listening (spectator, referee...) |

```ts
// Bidirectional call with playerB — only the caller invokes start();
// playerB's library auto-answers the renegotiation (no app-side call needed).
await multiplayer.voice.start("playerB", { mode: "talk" });

// One-way: hear playerB without sending audio
await multiplayer.voice.start("playerB", { mode: "listen" });

// Optional custom outgoing stream (talk only); defaults to getUserMedia({ audio: true })
await multiplayer.voice.start("playerB", { mode: "talk", localStream: myStream });

multiplayer.voice.setMuted(true);   // cut all outgoing audio, no renegotiation
multiplayer.voice.stop("playerB");  // tear down one link (remote is notified via SDP)
multiplayer.voice.stopAll();

// Events
multiplayer.voice.on("remoteStream", (peerId, stream) => { audioEl.srcObject = stream; });
multiplayer.voice.on("remoteStreamRemoved", (peerId) => { /* detach audio */ });
multiplayer.voice.on("state", (peerId, state) => { /* "connecting" | "connected" | "disconnected" | "failed" */ });
multiplayer.voice.on("error", (peerId, error) => { /* e.g. mic permission denied */ });
```

Behavior notes:

- **Initiator**: the caller of `voice.start()` initiates the renegotiation (unlike the mesh rule used for the initial connection). Calling `start()` again on an active pair **replaces** the previous mode.
- **Promise resolution**: `start()` resolves once the SDP renegotiation completes (the connection's ICE transport is reused, already established). The `remoteStream` event fires separately when the remote track arrives.
- **Microphone consent**: the library calls `getUserMedia({ audio: true })` on the first `talk` — and on the remote side when an incoming link requests its audio. The browser permission prompt is the consent gate. On denial, the negotiation still completes without audio and an `error` event is emitted; DataChannels are never affected.
- **Mic lifecycle**: a single `MediaStreamTrack` is shared across all peer connections. The library stops the mic track (browser indicator turns off) once no link sends audio anymore. App-provided `localStream`s are never stopped by the library.
- **Stop symmetry**: `voice.stop(peerId)` deactivates the audio transceiver and renegotiates; the remote receives `remoteStreamRemoved` + `state: "disconnected"` automatically.
- **Cleanup**: voice state is torn down when a peer leaves (`peerLeave`) and by `multiplayer.stop()`.
- **Introspection**: `voice.getActiveLinks()` lists the current links (`{ peerId, mode, state }`), `voice.isMuted()` tells whether outgoing audio is cut.
- **No DataChannel regression**: renegotiation never touches the DataChannels; game traffic keeps flowing during and after voice setup.
- **TURN**: voice reuses the `iceServers` from `P2PGameLibrary` options — no separate ICE configuration. For strict networks, a TURN server is recommended (audio bandwidth is higher than game data).
- **Autoplay policy**: browsers require a user gesture before playing audio; attach the remote stream to an `<audio autoplay>` element from a click handler (see `examples/voice/`).

### Network and signaling

- Minimal WS server for signaling (rooms + roster + targeted routing via `to`).
- Process:
  1. `register()` → the server adds the player to the room and broadcasts the `roster` (list of `playerId`).
  2. Deterministic full‑mesh: each client initiates offers to the `playerId`s that come after its own, in the same order as host election (avoids collisions).
  3. SDP/ICE are sent with `to=peerId` for targeted routing.
  4. DataChannels open P2P; application messages never go through the server.

- STUN/TURN: Google public STUN by default. For strict networks, provide a TURN server with the `iceServers` option (see below).

#### STUN vs TURN

- STUN (directory service): helps two browsers discover their public address to attempt a direct connection. Often enough at home/4G.
- TURN (relay): when direct connection fails (enterprise networks, hotels, very strict NAT), data is relayed by a server. More reliable but adds latency and uses server bandwidth.

Configure ICE servers (TURN) via options:

```ts
const multiplayer = new P2PGameLibrary({
  signaling,
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302'] }, // dev: convenient STUN
    {
      urls: ['turn:turn.example.com:3478?transport=udp'], // your TURN
      username: 'user',
      credential: 'pass',
    },
    // Prod (TLS) example:
    // { urls: ['turns:turn.example.com:5349?transport=tcp'], username: 'user', credential: 'pass' },
  ],
  // ... other options ...
});
await multiplayer.start();
```

Dev vs Prod note
- Dev: using a public STUN such as `stun:stun.l.google.com:19302` is convenient to get started locally. STUN only helps peers discover routes; it does not carry your game data.
- Prod: provide your own ICE servers (STUN/TURN), e.g., a managed TURN or a self‑hosted coturn, to ensure reliability on strict networks and to avoid third‑party limits.

Tip: deploy a TURN server (e.g., coturn) if your users are often behind strict networks.

#### Relay through a common peer

Without a TURN server, two players behind strict networks (enterprise, hotel, some mobile carriers) cannot connect to each other: in a full mesh they simply never see each other, while both play with everyone else. Since `v0.6.0` the library can route their messages through a player connected to both:

```ts
const multiplayer = new P2PGameLibrary({
  signaling,
  relay: { enabled: true }, // every player of the room must enable it
  // relay: { enabled: true, delayMs: 3000 }, // default delay shown
});
```

- **When:** a player listed by the roster that has no direct connection after `relay.delayMs` (default 3000 ms) is reached through a relay, as long as a common peer exists. A player that is already talking to us through a relay is accepted after half of that delay; what it sent meanwhile is kept and delivered then. Use the same `delayMs` for every player of the room.
- **Who relays:** the common peer with the smallest id, that is the host whenever the host is connected to both; otherwise another common peer (e.g. when one of the two *is* the host). The relay in use is kept for as long as it works, even when a better one shows up, so that messages stay in order. A message is passed on once, never from relay to relay.
- **For the application nothing changes:** a relayed player is a peer like the others. It gets `peerJoin` / `peerLeave`, appears in `getPeerIds()`, takes part in the host election (everyone elects the same host), receives the host's full state, and moves, inventories, deltas, payloads, binary messages, `sendReliable` and transfers reach it. `getPeerConnectionStatus(id)` returns `"relayed"` and the connection state lists it in `relayed`. Its `ping` is the round trip through the relay.
- **The direct connection keeps being attempted** and takes over silently when it comes up (no `peerLeave` / `peerJoin`). Reliable messages keep their order across the switch: what a player sends directly waits for the end of what it had sent through the relay.
- **Nothing is lost while waiting:** the reliable messages queued for a player whose direct connection was being established go through the relay once it is in place.
- **A relayed player counts in `maxPlayers`.**

Limits to know:

- **It needs a third player.** In a room of two there is nobody to relay: only a TURN server helps. The relay complements TURN, it does not replace it.
- **Voice is not relayed** (media needs a direct connection): `voice.start()` towards a relayed player is rejected.
- **The relaying player carries the traffic** of the pair (its bandwidth, and a bounded amount of its memory: it confirms what it has passed on, and the sender keeps the rest until then) and adds its own latency. Transfers stay behind the game messages on both hops. When it leaves, the two players lose each other (`peerLeave`) until another common peer exists.
- **Trust:** the receiver cannot check who really sent a relayed message; it trusts the relaying player, which is a member of the room. A relayed message is only accepted for a player of the roster we have no direct connection to, from a peer that announced it is connected to that player, and only once the direct connection has had a fair chance to come up (half of `relay.delayMs`). After a direct connection that took that long, what was still on its way is accepted for 5 seconds. A player who connects directly without delay can therefore not be impersonated by a relay.
- **All players must run `v0.6.0`+ with the option on.** A player without it is neither relayed nor used as a relay (older versions ignore the relay frames).

### Movement: interpolation, extrapolation and collisions (2D/3D)

- On each `tick()`, `MovementSystem` prolongs the last position of every player along its `velocity`, for a limited time. With `remoteMotion: "smooth"`, remote players glide towards the received position instead (see "Movement options" above).
- 2D/3D support: positions/velocities accept an optional `z`. Use `worldBounds.depth` to constrain Z.
- Optional orientation: `rotation` (Euler angles in radians), applied at once or smoothed by the shortest way with `remoteMotion: "smooth"`; see "Player orientation (rotation)" above.
- Simplified collision resolution (default `"push"` mode): circles (2D) or spheres (3D). Resolution is local-only: only the local player is nudged away from overlaps, remote positions are not mutated locally.

#### Movement configuration

Configure interpolation/extrapolation and collisions via the `movement` option passed to `P2PGameLibrary`.

- maxSpeed: maximum speed per axis, in units/second, when integrating velocity (default 400).
- smoothing: share of the velocity applied while extrapolating, [0..1] (default 0.2). `1` follows the velocity fully; lower values move the player less between two updates, so a wrong guess shows less but the player lags more. Not used with `remoteMotion: "smooth"`, which has `smoothingTimeMs`.
- extrapolationMs: max extrapolation window (ms, default 120). Limits how long we project a position when updates are late.
- worldBounds: `{ width, height, depth? }` to avoid leaving the map (Z optional).
- ignoreWorldBounds: if `true`, disables all clamping against `worldBounds` (infinite/open world). Collisions remain player-vs-player only; no boundary collisions are applied.
- playerRadius: radius used for circle/sphere collision detection/resolution (default 16).

Integration principle (per axis, default `remoteMotion: "extrapolate"`): `position += clamp(velocity, ±maxSpeed) * dt * smoothing`. A player stops being prolonged `extrapolationMs` after its last `playerMove`.

Defaults and behaviors:

- If you provide `movement.worldBounds`, it will be used for XY clamping and optionally Z if `depth > 0`.
- If you omit `movement.worldBounds`, defaults are applied: `{ width: 2000, height: 2000 }` and Z is unbounded unless `depth` is provided.
- If you set `movement.ignoreWorldBounds: true`, no coordinate clamping is applied on X/Y/Z even if `worldBounds` is present (a `worldBox`, when set, still applies).

Example:

```ts
const multiplayer = new P2PGameLibrary({
  signaling,
  movement: {
    maxSpeed: 500,
    smoothing: 0.25,
    extrapolationMs: 140,
    worldBounds: { width: 4000, height: 3000, depth: 500 },
    // or disable bounds entirely for open worlds:
    // ignoreWorldBounds: true,
    playerRadius: 20,
  },
});
```

### Consistency model

- Sender-owned behavior: each sender owns updates for its own movement and inventory messages.
- State deltas are not restricted that way: any player of the room can change any path with `setStateAndBroadcast()` / `broadcastDelta()`, and receivers apply it. If only the host may change something, have the other players ask it with a payload.
- Transfers are validated against the sender inventory (the item exists, the quantity is positive and available).
- Ordering & deduplication: each application message carries `seq` (per-sender monotonic counter). On the unreliable channel, receivers ignore any `seq` lower or equal to the last applied value for that sender. Messages received on the reliable channel are never filtered: that channel is ordered and exactly-once by itself, and the two channels are not ordered relative to each other (a reliable message that was retransmitted can arrive after a later unreliable one).
- Last-Writer-Wins (LWW): the latest `seq` per sender wins.
- Deleting: a state change whose value is `undefined` removes the key, on the sender and on the peers (`setStateAndBroadcast(id, [{ path: "objects.door", value: undefined }])`).
- No echo: a peer never re-broadcasts the application messages it receives. With the `relay` option, a common peer passes on the messages of two players who cannot connect directly, once and without applying them.

### Serialization / compression

- `serialization: "json" | "binary-min"`. Default: `json`.
- To enable binary:
  ```ts
  const multiplayer = new P2PGameLibrary({
    signaling,
    serialization: 'binary-min'
  });
  ```
  `binary-min` transports JSON payloads as UTF-8 `ArrayBuffer` (binary SCTP path on `RTCDataChannel`). The wire format is stable and future encoders (CBOR, FlatBuffers, MessagePack) may be added behind the same option.

### Rooms, full‑mesh and host migration

- Rooms: group isolation via the WS server.
- Full‑mesh: every peer establishes a direct link to all others (deterministic initiation via roster and IDs).
- Deterministic host election: numeric order for digit-only IDs (e.g. `"2"` before `"10"`), strict binary order otherwise. Automatic migration on host loss via `hostChange`.
- Host sends `state_full` on join/migration to realign everyone (see "State authority and host changes" below).
- Connection establishment is retried: an offer left unanswered for `timing.pendingOfferTimeoutMs` (default 30 s), a negotiated connection that does not reach `connected` within `timing.connectTimeoutMs` (default 30 s) or a connection that fails is dropped, then offered again after `timing.offerRetryDelayMs` (default 1 s) for as long as the signaling roster still lists the peer.
- The roster sent by the signaling server is authoritative: it must list every player currently in the room. Peers missing from it are disconnected, and offers are only made to the peers it lists.

- A player that starts over under the same id (page reload) while its previous connection still looks alive is recognized by its offer (new SDP session): the old connection is replaced at once (`peerLeave`, then `peerJoin` when the new one is up) instead of waiting for it to time out.

#### State authority and host changes

The shared state belongs to the room, not to the host. The host's job is to pass it on: it sends a full state to players who join and realigns everyone when it takes over. That only makes sense if the host actually holds the room's state, and election by smallest id does not guarantee it: a newcomer, or the previous host after a page reload, can be elected with an empty state. Since `v0.4.0` the library tracks this:

- A player **holds the room's state** when it was alone in the room when it entered (first roster listing nobody else), or once it has applied the full state of a player that holds it.
- A host that does not hold it yet still sends its full states as before, but marks them `unsynced: true`. Players that hold the state **do not apply them**; each answers once with its own state (`handover: true`). The host applies the first answer, then broadcasts a regular full state: everyone ends up on the room's state, with the new host.
- Players that do not hold the state either (everybody just arrived) apply an unsynced state as before, unless their own state is more advanced (higher `tick`, i.e. it has seen changes the host's has not): then they keep it and hand it over too.
- If nobody answers within `timing.stateHandoverTimeoutMs` (default 2000 ms; e.g. the other players run an older version), the host's own state becomes the room's state, which is what always happened before.
- After a signaling reconnection (`reconnect: true`), a player must be confirmed again the same way: it does not impose what it kept while it was away.

Nothing changes for the application: `hostChange`, `stateSync` and `getState()` behave as before, and a full state you broadcast yourself with `broadcastFullState()` is always applied. Every player must run `v0.4.0` or later for the protection to hold: an older host does not mark its states, and older players apply marked ones.

With `cleanupOnPeerLeave: true`, the host removes the entries of players who leave. When the player who leaves *is* the host, the newly elected host does it.

### WebSocket signaling

Use `WebSocketSignaling(localId, roomId, serverUrl)` to relay offers/answers/ICE via a minimal WS server.

**Automatic reconnection (opt-in):** Pass `{ reconnect: true }` as a fourth argument to enable reconnection after a network drop:

```ts
const signaling = new WebSocketSignaling("playerA", "room-42", "ws://localhost:8787", { reconnect: true });
```

When enabled, the client will reconnect with exponential backoff (base 1s, max 30s, 0–25% jitter), re-join the room and receive a fresh roster; the library clears peers on disconnect and resyncs state from the host when reconnected. Calling `signaling.close()` (e.g. when the user stops the game) disables any further reconnection. The default is `reconnect: false` so existing apps are unchanged. You can override backoff with **`reconnectOptions`**: `{ baseMs: 1000, maxMs: 30000 }` (defaults; use positive values).

**Unreachable server:** if the WebSocket never opens (wrong URL, server down), `onError` is called once with `"signaling_unreachable"`. Without `reconnect`, `register()` — and therefore `multiplayer.start()` — rejects with an `Error` instead of waiting forever; with `reconnect: true` the attempts go on and `start()` resolves once the server is reached.

```ts
const signaling = new WebSocketSignaling("playerA", "room-42", "ws://localhost:8787", {
  onError: (code) => { if (code === "signaling_unreachable") showOfflineScreen(); },
});
try {
  await multiplayer.start();
} catch (e) {
  // signaling server unreachable
}
```

**Player id already in use:** two connections under the same player id in the same room (the same player in two tabs or on two devices) cannot work: signaling messages addressed to that id reach both. The reference server detects it (see below) and tells the newcomer, whose `onError` receives `"duplicate_id"` (exported as `SIGNALING_DUPLICATE_ID`). That instance then stops signaling for good, without reconnecting: it stays alone, and the connection that was there first is not disturbed. Show the player a message and, if you want to try again later, create a new `WebSocketSignaling` and `P2PGameLibrary`.

```ts
import { SIGNALING_DUPLICATE_ID, SIGNALING_UNREACHABLE } from "@p2play-js/p2p-game";

const signaling = new WebSocketSignaling(playerId, roomId, url, {
  onError: (code) => {
    if (code === SIGNALING_DUPLICATE_ID) showMessage("This player is already connected from another tab or device.");
    if (code === SIGNALING_UNREACHABLE) showOfflineScreen();
  },
});
```

A reconnection is not a duplicate: when the previous connection of that player is dying (page reload, network change), the server lets the new one take over. With a signaling server that does not make the check (including the reference server before `v0.4.0`), nothing is reported and the behaviour is the same as before.

**Room token (optional):** When your signaling server requires a room token (`REQUIRE_ROOM_TOKEN=1`), pass it in options so the client sends it on register:

```ts
const signaling = new WebSocketSignaling("playerA", "room-42", "ws://localhost:8787", {
  reconnect: true,
  reconnectOptions: { baseMs: 1000, maxMs: 30000 }, // optional; defaults shown
  roomToken: "eyJhbGc...", // JWT from your auth backend
});
```

#### Signaling security (dev vs prod)

The reference WS server (`examples/server/ws-server.mjs`) supports optional security features via environment variables. **By default, the `=1` options are off** so dev/demo behavior is unchanged.

| Option | Default | Effect when enabled |
|--------|--------|----------------------|
| `ENFORCE_SESSION_IDENTITY=1` | off | Server overwrites `from` with the session identity when relaying; clients cannot spoof another peer’s id, and nothing is relayed for a connection that never announced one. With token auth, identity can be taken from the JWT `sub` claim at register. |
| `REQUIRE_ROOM_TOKEN=1` | off | Register requires a valid JWT; missing or invalid token is rejected. Requires `ROOM_TOKEN_SECRET` to be set (server exits otherwise). |
| `STRICT_ENVELOPES=1` | off | Server validates message shape (required fields, allowed `kind`); invalid messages are rejected and the connection is closed. |
| `REJECT_DUPLICATE_IDS=1` | off | A second live connection under a player id already in the room is closed after being told `duplicate_id`. Off: it is told, then still admitted as older servers did (clients from `v0.4.0` stand down by themselves; older clients behave as before). |
| `DUPLICATE_PROBE_MS` | `2000` | How long the previous connection of a player id has to answer a ping before the new one takes over. |
| `MAX_PAYLOAD_BYTES` | `262144` | Largest message accepted from a client; a larger one closes its connection. |

**Always on:** `sys` (rosters, errors) and `roomToken` are removed from the messages passed on between clients, so that no client can speak in the name of the server; a connection has one identity per room, given when it enters that room. A custom signaling server should do the same.

**Duplicate player ids.** When a register arrives under a player id that another socket of the room already carries, the server puts it on hold and pings that socket. If it answers, the id is in use: the newcomer gets `{ sys: 'error', roomId, code: 'duplicate_id' }`. If it does not answer within `DUPLICATE_PROBE_MS`, or closes meanwhile, it was a dying connection (page reload, lost network): it is dropped and the newcomer takes its place; the other players see that id leave the roster and come back, so they reconnect cleanly. A custom signaling server can implement the same rule and send the same error message.

**Default (dev):** No token, no strict validation, server trusts client `from` for roster/relay. Suitable for local development and demos.

**Token format (when `REQUIRE_ROOM_TOKEN=1`):** JWT signed with HS256. Expected claims: `sub` (string, player id), optionally `roomId` (string), `exp` (numeric timestamp). Secret is read from `ROOM_TOKEN_SECRET`. Generate the JWT with your auth backend (e.g. `jsonwebtoken` or Node `crypto.createHmac('sha256', secret)`); the server verifies signature and uses `sub` as session identity when `ENFORCE_SESSION_IDENTITY=1`. If the JWT contains a `roomId` claim, it must match the register message’s `roomId` or the server rejects the register with `auth_required`.

**Rejection behavior:** On register or envelope failure the server sends a single message `{ sys: 'error', roomId, code: 'auth_required' }` or `{ sys: 'error', roomId, code: 'invalid_envelope' }` (`roomId` is present when the server knows it) then closes the connection. The client receives the code through `onError`.

**Envelope schema (when `STRICT_ENVELOPES=1`):** Every message must have `roomId` (string) and `kind` in `['register', 'desc', 'ice']`. Register messages must also have `announce` and `from`. Processing order: 1) validate envelope, 2) resolve identity / register, 3) validate token if required.

**Example prod-like config:**

```bash
ENFORCE_SESSION_IDENTITY=1 REQUIRE_ROOM_TOKEN=1 ROOM_TOKEN_SECRET=your-secret STRICT_ENVELOPES=1 PORT=8787 node examples/server/ws-server.mjs
```

Client must then pass a valid `roomToken` in `WebSocketSignaling(..., { roomToken })`.

### Examples

#### Basic WebSocket Test: `examples/basic/index.html`

A standalone WebSocket testing tool to verify connectivity with your signaling server before implementing full P2P logic.

**Purpose**:
- **Connectivity testing**: Validates that your WebSocket signaling server is accessible and working correctly
- **Network debugging**: Diagnoses connection issues (firewall, proxy, TLS certificates)
- **Protocol understanding**: Visualizes signaling message exchanges (roster, routing)

**Features**:
- WebSocket connection with detailed error handling and timeout
- Automatic support for ws:// and wss:// schemes
- Interface to join rooms and announce presence
- Send arbitrary JSON messages or simple text
- WebSocket error code display with explanations
- Detailed exchange logging (timestamp, direction, content)

**Usage**:
1. Open `examples/basic/index.html` in your browser
2. Configure your server URL (default: `wss://wss.getlost.ovh`)
3. Click "Connect" to establish the WebSocket connection
4. Enter a Room ID and Player ID, then click "Join Room"
5. Send messages to test communication

**Public test server**:
- URL: `wss://wss.getlost.ovh`
- Status: Free signaling server for testing purposes only
- **Identity**: the sender id of relayed messages is set by the server to the one announced when joining (`ENFORCE_SESSION_IDENTITY=1`), and a second live connection under an id already in the room is refused (`REJECT_DUPLICATE_IDS=1`)
- **Limitations**: No authentication (anyone can join a room whose name they know, under any free id), no persistence, best-effort service
- **Security**: Do not send sensitive data, TLS transport encryption only

#### Complete Demo: `examples/complete/index.html`

Comprehensive P2P multiplayer game demonstrating the library's core capabilities:

**Architecture showcase:**
- **State management**: Full state on demand ("Sync full state" button), deltas received from the host shown in the log
- **Consistency model**: Timestamp ordering with per-sender sequence deduplication
- **Network topology**: Full-mesh P2P with deterministic host election
- **Movement system**: Extrapolation and collisions between players in action

**Advanced features:**
- **Resilience**: Automatic host migration when players disconnect
- **Performance**: Basic backpressure handling (`drop-moves`)
- **Debugging**: Real-time event logging and network diagnostics
- **Capacity**: Up to 8 players (`maxPlayers`), with a message when the room is full

See the "Local dev servers" section below for setup and usage instructions. In the demo UI, configure your room/player/signaling and click Start.

#### Voice Demo: `examples/voice/index.html`

Interactive demo for the selective peer voice API (`talk` / `listen`):

- Per-peer **Talk** / **Listen** / **Stop** buttons with live voice state
- Global **Mute** toggle and **Stop all** button
- Remote audio playback via auto-attached `<audio>` elements
- Event log (`remoteStream`, `state`, `error`, ...)

**Try the "listen" scenario** with 3 tabs (P1, P2, P3): P1 clicks *Talk* towards P2 (P2 auto-answers, bidirectional). P3 clicks *Listen* towards P1 and P2: P3 hears both without being heard — P1 and P2 never click anything.

Serve it like the complete demo (see "Local dev servers"), then open `http://localhost:8080/examples/voice/`. A hosted version is also available: **[Voice demo](https://www.getlost.ovh/example/voice.html?utm_source=github)**.

### Events

Since `v0.2.1`, mutation events fire on the sender and on receiving peers (the same listener handles both).

| Event            | Signature                                          | Description              |
|------------------|----------------------------------------------------|--------------------------|
| playerMove       | (playerId, position, rotation?)                    | Movement applied (sender + receivers); `rotation` only when the move carried a valid one |
| inventoryUpdate  | (playerId, items)                                  | Inventory updated with `updateInventory` (sender + receivers); a transfer only fires `objectTransfer` |
| objectTransfer   | (from, to, item)                                   | Object transferred (sender + receivers) |
| sharedPayload    | (from, payload, channel?)                          | Generic payload: receivers, plus the sender for `broadcastPayload` / `broadcastReliable`. `sendPayload` / `sendReliable` only fire on the target (locally when it is yourself) |
| binaryPayload    | (from, data, channel?)                             | Raw bytes (`ArrayBuffer`) sent with `sendBinary` / `broadcastBinary` |
| stateSync        | (state)                                            | Full snapshot applied (sender + receivers) |
| stateDelta       | (delta)                                            | State delta applied (sender + receivers) |
| peerJoin         | (playerId)                                         | Peer connected           |
| peerLeave        | (playerId)                                         | Peer disconnected        |
| hostChange       | (hostId)                                           | New host                 |
| ping             | (playerId, ms)                                     | RTT to peer              |
| maxCapacityReached | (maxPlayers)                                     | Capacity reached; new connections refused |
| roster           | (playerIds)                                        | List of players in the room, as sent by the signaling server |
| connectionState  | (state)                                            | The connection to the room changed: `{ status, signaling, peers, relayed, pending, reason? }` (see "Connection state") |

Voice events live on a dedicated emitter (`multiplayer.voice.on(...)`): `remoteStream`, `remoteStreamRemoved`, `state`, `error` — see "Selective peer voice" above. Transfer events live on `multiplayer.transfers.on(...)`: `offer`, `progress`, `complete`, `error`.

### Connection state

Since `v0.6.0`, one event tells where the connection to the room stands, so that a game can show "connecting…", "waiting for players", "reconnecting…" without polling several methods:

```ts
multiplayer.on("connectionState", (state) => {
  switch (state.status) {
    case "connecting":   showStatus("Connecting…"); break;            // reaching the server, or the other players
    case "alone":        showStatus("Waiting for players"); break;
    case "connected":    showStatus(`${state.peers.length + 1} players`); break;
    case "reconnecting": showStatus("Connection lost, reconnecting…"); break;
    case "disconnected": showStatus("Disconnected"); break;           // see state.reason
  }
  if (state.signaling === "closed" && state.status === "connected") showHint("Nobody else can join this game any more");
});
await multiplayer.start(); // subscribe before, to get every step
```

The same object is returned by `getConnectionState()` at any time (also before `start()` and after `stop()`). The event is only emitted when something in it changed.

| Field | Meaning |
|-------|---------|
| `status` | `"idle"` (before `start()`), `"connecting"` (signaling server not reached yet, roster not received yet, or other players are in the room and none is reachable yet), `"alone"` (in the room, nobody else), `"connected"` (at least one other player reachable), `"reconnecting"` (signaling lost, being reached again), `"disconnected"` (signaling lost for good and nobody reachable), `"closed"` (after `stop()`) |
| `signaling` | Link to the signaling server: `"idle"`, `"connecting"`, `"open"`, `"reconnecting"`, `"closed"` |
| `peers` | Players reachable right now (same as `getPeerIds()`) |
| `relayed` | Those of `peers` reached through a common peer (`relay` option) |
| `pending` | Players the roster lists who are not reachable yet |
| `reason` | Last error code of the signaling layer, until the link is established again: `"signaling_unreachable"`, `"duplicate_id"`, or a code sent by the server (e.g. `"auth_required"`) |

**When the signaling server is lost.** The players already connected do not need it: their links are peer-to-peer.

- Without `reconnect` (the default): the connected players **stay connected** and the game goes on, but nobody can join any more and nothing brings the link back. Before `v0.6.0` the application was told nothing; it now gets `signaling: "closed"`, with `status` still `"connected"` while a player is reachable, then `"disconnected"`.
- With `reconnect: true`: `status` is `"reconnecting"` while the attempts go on (the peers are dropped and joined again once back in the room, as before), then `"connecting"` and `"connected"` again.

A custom signaling adapter can feed the `signaling` field by implementing the optional `onStateChange(cb)` method of `SignalingAdapter` (`WebSocketSignaling` does). Without it, the link is taken as open once `register()` has resolved, and `setReconnectCallbacks`, when the adapter has it, gives `"reconnecting"` / `"open"`.

### Room and connection introspection

- `getConnectionState()`: the whole picture in one object (see above).
- `getRoster()`: players in the room according to the signaling server (last roster received).
- `getPeerIds()`: players reachable right now (connected directly or, with the `relay` option, through a common peer).
- `getPeerConnectionStatus(peerId)`: `"connected"`, `"relayed"`, `"connecting"` or `"none"`.
- `getHostId()`: current host.

Comparing the two lists tells "alone in the room" from "others are here but not connected yet". A newcomer refused by a full room gets no `maxCapacityReached` when nobody offers to it; it can detect the situation itself:

```ts
multiplayer.on("roster", (roster) => {
  if (roster.length > maxPlayers && multiplayer.getPeerIds().length === 0) showRoomFull();
});
```

### Lifecycle & presence

- Presence: `announcePresence(playerId, position?)` (default position `{x:0,y:0}`) broadcasts the joiner's initial position to other peers so they render the player immediately. Since `v0.2.1`, the host also registers every new peer in its own `state.players` (with position `{x:0,y:0}`) and emits a local `stateDelta` as soon as the `peerJoin` fires, so the host's UI is never stuck waiting for the joiner's first move. The host does not re-broadcast this entry: each peer remains the sender‑owned authority for its own `players.<id>` path, and the joiner's `announcePresence` (or any subsequent move) updates other peers directly.
- `peerJoin`/`peerLeave`: the UI can show/hide entities. Host‑side cleanup can be automated by enabling `cleanupOnPeerLeave: true` in `P2PGameLibrary` options: the host removes the leaving player's entries and broadcasts a delta accordingly (when the host itself leaves, the newly elected host does it).
- Headless use (Node, workers): `P2PGameLibrary` can be built without a DOM. The ping overlay needs a canvas (`pingOverlay.canvas`, or one it creates in the page); without either it is simply not created and `setPingOverlayEnabled()` does nothing. You still have to provide the WebRTC and WebSocket globals your runtime lacks.
- Capacity limit: set `maxPlayers` to cap the room size. When capacity is reached, the library will not initiate new connections and will ignore incoming offers; it emits `maxCapacityReached(maxPlayers)` so you can inform the user/UI.

### Performance & best practices

- Prefer deltas, use occasional full snapshots (join/migration, catch‑up): practically “hybrid”.
- Limit update frequency (tick) and consider batching deltas.
- Large or bursty reliable traffic: use `sendReliable` / transfers, or enable `flowControl.reliable`, so the library watches `bufferedAmount` for you (see "Flow control on the reliable channel").

### Shared payloads

- `broadcastPayload(playerId, payload, channel?, options?)` sends an arbitrary object to all peers. The sender also receives a local `sharedPayload` event.
- `sendPayload(playerId, to, payload, channel?, options?)` sends an arbitrary object to a single peer. Self-targeted (`to === playerId`) short-circuits to a local `sharedPayload` emit (no DataChannel to self).
- `options`: `{ unreliable: true }` to use the unreliable channel.
- `sharedPayload` signature: `(from, payload, channel?)`.
- No schema constraints; your app should type/validate the payload.
- Do not send secrets; payload is visible to the recipients.

#### Making a payload persistent (e.g., HP)

- Payloads are ephemeral by default (not included in `state_full`/`state_delta`).
- If you want persistence (e.g., hit points), store it in your own state schema (e.g., `objects`) and broadcast a delta. Every player receives the payload: let only one of them, the host, write it into the state:

```ts
multiplayer.on("sharedPayload", (from, payload, channel) => {
  if (channel !== "status" || multiplayer.getHostId() !== selfId) return;
  const hp = (payload as { hp?: unknown } | null)?.hp;
  if (typeof hp !== "number") return;
  // Write into global state
  const id = `status_${from}`;
  multiplayer.setStateAndBroadcast(selfId, [
    { path: `objects.${id}`, value: { id, kind: "playerStatus", data: { hp } } }
  ]);
});
```

Notes:
- The content of `data` is application-defined; each entry of `objects` is `{ id, kind, data }`.
- Paths are split on dots: do not use a key (or a player id) that contains one.

### Useful scripts

**Node.js:** use **24** (LTS, pinned in `.nvmrc`), **22** (LTS), or **20**. Node 23 is not supported by Vitest. From the repo root:

```bash
nvm install 24 && nvm use    # reads .nvmrc (fallback: nvm install 22 && nvm use)
# or: fnm install 24 && fnm use   # reads .node-version
npm install
```

- `npm run serve:ws` starts the signaling WS server (port 8787).
- `npm run serve:http` serves `/examples` and `/dist` (port 8080).
- `npm run build` compiles the library into `dist/`; `npm test` runs the tests.
- `npm run prepublishOnly` cleans, rebuilds and runs the tests; npm runs it by itself on `npm publish`.


### Local dev servers: http-server and ws-server

This repo ships two tiny servers to run the demo locally:

- `examples/server/ws-server.mjs` (WebSocket signaling)
  - Purpose: WebRTC peers need an out-of-band channel to exchange SDP offers/answers and ICE candidates before the P2P DataChannel can open.
  - What it does: room join/leave, roster broadcast, and targeted relay of signaling messages using a `to` field.
  - Port: `8787` by default. You can override with `PORT=9000 node examples/server/ws-server.mjs`.
  - Dev-only: in production, deploy your own HTTPS/WSS signaling (e.g., behind a reverse proxy) and configure TURN.

- `examples/server/http-server.cjs` (static HTTP)
  - Purpose: serve the demo UI (`/examples`) and the built library (`/dist`) locally.
  - Port: `8080` by default (`PORT=...` to change it). Only reachable from this computer; `HOST=0.0.0.0` opens it to the network, e.g. to try the demo from a phone. Hidden files (`.git`, `.env`...) are never served.
  - Dev-only: your real app will be served by your own web server or bundler.

How to run the demo locally
1. Build the library once: `npm run build`
2. Start signaling: `npm run serve:ws` (listens on ws://localhost:8787)
3. In another terminal, start HTTP: `npm run serve:http` (serves http://localhost:8080)
4. Open `http://localhost:8080/examples/complete/index.html`
5. In two browser tabs:
   - Choose the same room, different Player IDs
   - Click Start in both tabs
   - Move with arrows/WASD; transfer a potion; observe host and ping overlay

Notes
- The demo uses a public STUN (Google) by default for convenience in dev. For production, provide your own ICE (STUN/TURN) and secure signaling over WSS.
- If you change signaling port/host, update the `WebSocketSignaling(..., serverUrl)` in the demo accordingly.


Notes
- Signaling: targeted (field `to`) via WS; `roster` is broadcast on each join/leave.
- Full‑mesh: each peer connects to all others (initiation: smaller id → larger id).
- Host: deterministically elected; sends `state_full` on join and on migration, once it holds the room's state.
- Consistency: LWW by `seq` (per sender) on the unreliable channel; the reliable channel is ordered by itself.
- Sync: frequent deltas, occasional full (hybrid = combined usage).

### License

MIT

---
