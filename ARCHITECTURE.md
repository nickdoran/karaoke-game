# ARCHITECTURE.md — Karaoke Bracket Party Game

Scope: enough architecture to build v1 correctly and no more. Read alongside PROJECT.md.

---

## 1. Data model

All state lives server-side in Supabase Postgres. Clients only render and send intents.

**`rooms`**
- `code` (text, PK, 4-letter A–Z, uppercase) — human-typed room code
- `host_token` (uuid) — secret; only the creator's browser has it, required to send host intents
- `scene` (enum: `LOBBY | BRACKET_REVEAL | MATCHUP | VOTING | REVEAL | CHAMPION`)
- `current_matchup_id` (fk → matchups, nullable) — which matchup the scene is centered on
- `champion_player_id` (fk → players, nullable)
- `created_at`, `updated_at`

**`players`**
- `id` (uuid, PK)
- `room_code` (fk → rooms)
- `nickname` (text) — unique per room, case-insensitive
- `session_token` (uuid) — secret; player's browser holds it in localStorage, used for rejoin + vote auth
- `connected` (bool) — driven by Realtime Presence
- `joined_at`

**`matchups`**
- `id` (uuid, PK)
- `room_code` (fk)
- `round_index` (int, 0 = first round)
- `slot_index` (int, position within round; determines bracket layout)
- `player_a_id` (fk → players, nullable — nullable for byes and for later rounds until winners fill in)
- `player_b_id` (fk → players, nullable)
- `winner_id` (fk → players, nullable)
- `status` (enum: `PENDING | VOTING | CLOSED`)

**`votes`**
- `matchup_id` (fk, PK part)
- `voter_session_token` (uuid, PK part) — one vote per player per matchup; competitors in the matchup can't vote (enforced server-side)
- `choice` (enum: `A | B`)
- `at`

Bracket structure is not a separate entity — it's the set of `matchups` for a room ordered by `(round_index, slot_index)`. Byes are represented as a matchup with one player and a pre-set `winner_id`.

---

## 2. Scene state machine

```
LOBBY ──host:start──▶ BRACKET_REVEAL ──host:next──▶ MATCHUP
                                                     │
                                        host:openVoting
                                                     ▼
CHAMPION ◀──(no more matchups)── REVEAL ◀──host:closeVoting── VOTING
    │                              │
    │              host:next (more matchups exist)
    │                              ▼
    │                           MATCHUP  (loops)
    │
 host:playAgain
    ▼
 LOBBY
```

Every transition is a server-side action triggered by a host intent. Scene changes happen atomically with any related state updates (e.g., closing voting also writes `winner_id` and advances winner into the next round's matchup slot).

Only `VOTING → REVEAL` has an optional auto-trigger (voting timer). Everything else is host-driven — the host is the MC and controls pacing.

---

## 3. Realtime / event contract

**Transport recommendation: Supabase Realtime (Broadcast + Presence), not a self-hosted WebSocket server.** Reasoning below in §5.

Clients subscribe to a room channel: `room:{CODE}`. The server publishes state changes; clients send intents over HTTPS to Next.js Route Handlers (not over the channel — this preserves server authority and lets us auth every mutation).

### Client → server (HTTP, Route Handlers under `/api/*`)

| Endpoint | Sender | Purpose |
|---|---|---|
| `POST /api/rooms` | host | Create a room, returns `{ code, host_token }` |
| `POST /api/rooms/:code/join` | player | `{ nickname }` → `{ player_id, session_token }` (also used for rejoin: pass existing `session_token` to reclaim seat) |
| `POST /api/rooms/:code/start` | host | Generate bracket, move to `BRACKET_REVEAL` |
| `POST /api/rooms/:code/next` | host | Advance from reveal/matchup/champion to the next scene |
| `POST /api/rooms/:code/voting/open` | host | Move current matchup to `VOTING` |
| `POST /api/rooms/:code/voting/close` | host | Tally votes, set winner, advance winner into next round slot, move to `REVEAL` |
| `POST /api/rooms/:code/vote` | player | `{ matchup_id, choice, session_token }` — server rejects if voter is a competitor or matchup not in `VOTING` |
| `POST /api/rooms/:code/replay` | host | Reset to `LOBBY`, wipe matchups/votes, keep players |

All host endpoints require the `host_token` header. All player endpoints require the `session_token`.

### Server → clients (Supabase Realtime Broadcast on `room:{CODE}`)

| Event | Payload | Sent when |
|---|---|---|
| `scene` | `{ scene, current_matchup, bracket_summary, champion }` | Any scene transition. Full enough for a cold client to render correctly. |
| `players` | `{ players: [{id, nickname, connected}] }` | Player joins, reconnects, or presence drops. |
| `vote_tick` | `{ matchup_id, a_count, b_count }` | Each vote during `VOTING`. Used for live count animation on host screen. |

### Presence

Clients (host and players) track their identity via Realtime Presence on the same channel. Server watches presence sync events and flips `players.connected`; the `players` broadcast is re-sent so both host and phones update.

---

## 4. Edge cases

- **Player disconnects mid-vote (before casting):** presence drops → `connected: false` broadcast; their absence is visually noted but voting continues. If they reconnect before `voting/close`, they can still vote.
- **Player disconnects mid-vote (after casting):** vote is durable in DB and counts regardless.
- **Host refresh:** `host_token` is stored in localStorage keyed by room code. On `/host` mount, if a token is present and the room still exists, the host re-attaches to the room in whatever scene it's in. If the room is gone (server restart / row deleted), we surface a clean "room expired — create a new one" state.
- **Player refresh / phone lock:** same pattern with `session_token` keyed by room code. Rejoining with the same token returns the existing player row and current scene payload; the client renders the correct phone view for that scene.
- **Duplicate nickname:** `join` is case-insensitive unique per room. If a nickname is taken AND the request has no `session_token` (or a token that doesn't match), reject with 409. If the token matches an existing player row, it's a rejoin — succeed.
- **Room code collision:** codes are randomly generated 4-letter strings (excluding confusable letters like O/I). Unique constraint on `rooms.code`. On collision the server retries up to 10 times, then errors. With ~14M possible codes and short-lived rooms, collision is rare.
- **Competitor self-vote:** server rejects any `vote` where the voter's `session_token` belongs to `player_a` or `player_b` of that matchup.
- **Non-power-of-two player counts:** bracket generator seeds byes into round 0 so round 1 has a clean power of two. Byes are stored as matchups with `winner_id` pre-set and `status: CLOSED`.

---

## 5. Supabase Realtime vs. plain Node WebSocket — recommendation

**Recommend: Supabase Realtime.**

Reasoning:
- **Vercel is serverless.** A plain Node WebSocket server can't live on Vercel — long-lived connections aren't supported by the standard runtime. Choosing plain WS forces a second host (Fly.io/Railway) and a second deploy pipeline. Not worth it for v1.
- **You already have Supabase.** Postgres is a natural home for the authoritative state, and Realtime is bundled in with Presence + Broadcast + Postgres Changes. One vendor, one dashboard.
- **We keep server authority.** Intents go through Next.js Route Handlers (HTTPS), which write to Postgres with the service role key and emit Broadcast messages. Clients only *listen* on the channel — they can't push scene changes. This is exactly the "server is source of truth" model PROJECT.md demands.
- **Presence solves reconnection tracking for free.** Rolling our own heartbeat pinger over raw WS would be work we don't need to do.

Tradeoff to acknowledge: we're locked to Supabase's Realtime service. If it goes down, the game goes down. Acceptable for a party-game v1; if we ever ship on Steam we'd revisit with a self-hosted transport.

---

## 6. Client split

- `/host` — big-screen renderer. Reads `scene` broadcasts and renders the corresponding full-screen scene. Owns `host_token`. Sends host intents.
- `/room` — phone controller. Before join: name + code entry. After join: renders the phone-side version of the current scene (lobby avatar, "you're up next," vote buttons, cheering screen, etc.). Owns `session_token`.
- `/` — landing page with two big buttons: "Host on this screen" → `/host`, "Join with your phone" → `/room`.

Both clients render off the same `scene` payload; they just have different views per scene.

---

**End of ARCHITECTURE.md.** Stopping here per PROJECT.md Step 0. Ready for your questions and pushback before any code is written.
