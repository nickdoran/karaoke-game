# ARCHITECTURE.md — Karaoke Bracket Party Game

Scope: enough architecture to build v1 correctly and no more. Read alongside PROJECT.md.

Revised after the initial architecture review — decisions in this doc reflect what we've agreed on in the design conversation, not just the initial sketch.

---

## 1. Data model

All state lives server-side in Supabase Postgres. Clients only render and send intents.

**`rooms`**
- `code` (text, PK, 4-letter A–Z, uppercase) — human-typed room code
- `host_token` (uuid) — secret; only the creator's browser has it, required to send host intents
- `scene` (enum: `LOBBY | BRACKET_REVEAL | MATCHUP_INTRO | SONG_PICK | SINGING | VOTING | REVEAL | CHAMPION | RECAP | HOST_DISCONNECTED | ENDED`)
- `previous_scene` (enum, nullable) — used to restore the scene after a `HOST_DISCONNECTED` countdown resolves
- `current_matchup_id` (fk → matchups, nullable) — which matchup the scene is centered on
- `champion_player_id` (fk → players, nullable)
- `selected_genre` (text, nullable) — chosen by the host in the lobby before starting (e.g. "Pop")
- `host_disconnected_at` (timestamptz, nullable) — set when the host's presence drops; used to compute countdown expiry
- `status` (enum: `ACTIVE | ENDED`)
- `created_at`, `updated_at`

**`players`**
- `id` (uuid, PK)
- `room_code` (fk → rooms)
- `nickname` (text) — unique per room, case-insensitive
- `session_token` (uuid) — secret; player's browser holds it in localStorage, used for rejoin + vote auth
- `role` (enum: `SINGER | SPECTATOR`) — set at join, mutable up until the host starts the game
- `connected` (bool) — driven by Realtime Presence
- `left` (bool) — set when the player taps "Leave permanently"; treats them as gone for both bracket and voting
- `joined_at`

**`matchups`**
- `id` (uuid, PK)
- `room_code` (fk)
- `round_index` (int, 0 = first round)
- `slot_index` (int, position within round; determines bracket layout)
- `player_a_id` (fk → players, nullable — nullable for byes and for later rounds until winners fill in)
- `player_b_id` (fk → players, nullable)
- `winner_id` (fk → players, nullable)
- `category` (text, nullable) — result of the wheel spin for this matchup (e.g. "80s")
- `player_a_song` (text, nullable) — free-text song title submitted by player A
- `player_b_song` (text, nullable) — free-text song title submitted by player B
- `status` (enum: `PENDING | VOTING | CLOSED`)
- `decided_by` (enum, nullable: `VOTE | COIN_FLIP | FORFEIT | BYE`) — populated when `winner_id` is set; used by the RECAP scene

**`votes`**
- `matchup_id` (fk, PK part)
- `voter_session_token` (uuid, PK part) — one vote per player per matchup; competitors in the matchup can't vote (enforced server-side)
- `choice` (enum: `A | B`)
- `at`

Bracket structure is not a separate entity — it's the set of `matchups` for a room ordered by `(round_index, slot_index)`. Byes are represented as a matchup with one player and a pre-set `winner_id` and `decided_by = BYE`.

---

## 2. Scene state machine

```
LOBBY ── host:start ──▶ BRACKET_REVEAL ── host:next ──▶ MATCHUP_INTRO
                                                              │
                                                     host:spin (server picks category)
                                                              ▼
                                                        MATCHUP_INTRO (category set, wheel animates)
                                                              │
                                                       host:next
                                                              ▼
                                                       SONG_PICK  (2-min timer; both players type)
                                                              │
                                              host:next (both submitted or timeout)
                                                              ▼
                                                        SINGING
                                                              │
                                                    host:openVoting
                                                              ▼
                                                        VOTING  (nobody sees counts yet)
                                                              │
                                                    host:closeVoting
                                                              ▼
                                                        REVEAL  (counts revealed, coin-flip resolves ties)
                                                              │
                                       ┌── more matchups ─────┴───── no more matchups ──┐
                                       ▼                                                 ▼
                                  MATCHUP_INTRO                                       CHAMPION
                                    (loops)                                              │
                                                                                    host:next
                                                                                         ▼
                                                                                       RECAP
                                                                                         │
                                                                             host:playAgain or host:end
                                                                                  ▼                ▼
                                                                                LOBBY           ENDED
```

Every transition is a server-side action triggered by a host intent. Scene changes happen atomically with any related state updates (e.g., closing voting also writes `winner_id` and advances the winner into the next round's matchup slot).

**Auto-triggers (the only ones):**
- `SONG_PICK` has a 2-minute timer. When it expires, any player who hasn't submitted a song is forfeited from that matchup; if both are missing, the matchup is a double-forfeit and the bracket advances a placeholder (edge case, unlikely at a real party).
- Host presence drop starts the `HOST_DISCONNECTED` countdown (see §4).

**Overlay-style scenes:**
- `HOST_DISCONNECTED` overrides whatever scene the room was in. On host reconnect within the timer, the room returns to `previous_scene`. On timeout, the room transitions to `ENDED`.

---

## 3. Realtime / event contract

**Transport: Supabase Realtime (Broadcast + Presence).** Reasoning in §5.

Clients subscribe to a room channel: `room:{CODE}`. The server publishes state changes; clients send intents over HTTPS to Next.js Route Handlers (not over the channel — this preserves server authority and lets us auth every mutation).

### Client → server (HTTP, Route Handlers under `/api/*`)

| Endpoint | Sender | Purpose |
|---|---|---|
| `POST /api/rooms` | host | Create a room, returns `{ code, host_token }` |
| `GET /api/rooms/:code/state` | any client | Returns the full current scene payload — used on reconnect / phone unlock / tab wake |
| `POST /api/rooms/:code/join` | player | `{ nickname, role }` → `{ player_id, session_token }`. Also used for rejoin: passing an existing `session_token` reclaims that seat. |
| `POST /api/rooms/:code/join-request` | player | Same body as join, but for a nickname that already exists without a matching token. Creates a **pending rejoin request** in the ghost panel instead of returning 409. |
| `POST /api/rooms/:code/approve-rejoin` | host | `{ player_id }` — approves a pending rejoin, mints a new `session_token`, returns it to the requesting phone via broadcast. |
| `POST /api/rooms/:code/role` | player | `{ role }` — switch between SINGER/SPECTATOR (only allowed while scene = LOBBY) |
| `POST /api/rooms/:code/genre` | host | `{ genre }` — set the room's genre (only allowed while scene = LOBBY) |
| `POST /api/rooms/:code/start` | host | Validate ≥3 singers and genre set → generate bracket → move to `BRACKET_REVEAL` |
| `POST /api/rooms/:code/next` | host | Advance scenes forward (BRACKET_REVEAL → MATCHUP_INTRO, SONG_PICK → SINGING, REVEAL → next matchup or CHAMPION, CHAMPION → RECAP) |
| `POST /api/rooms/:code/spin` | host | Server picks a category from the configured wheel list, writes to `matchups.category`, broadcasts. Idempotent per matchup unless followed by `respin`. |
| `POST /api/rooms/:code/respin` | host | Discards the current category on the current matchup and re-runs `spin`. |
| `POST /api/rooms/:code/song` | player | `{ matchup_id, song }` — submits the player's song for their matchup. Server rejects if the player is not a competitor in that matchup or scene ≠ SONG_PICK. |
| `POST /api/rooms/:code/voting/open` | host | Move current matchup to `VOTING` |
| `POST /api/rooms/:code/voting/close` | host | Tally votes → set `winner_id` and `decided_by` (VOTE, or COIN_FLIP if tied) → advance winner into next round's slot → move to `REVEAL` |
| `POST /api/rooms/:code/vote` | player | `{ matchup_id, choice }` — server rejects if voter is a competitor, or matchup not in `VOTING`, or player.left = true |
| `POST /api/rooms/:code/forfeit` | host | `{ matchup_id, forfeiting_player_id }` — used when host confirms a ghost-player forfeit at their matchup. Closes matchup with the other player as winner, `decided_by = FORFEIT`. |
| `POST /api/rooms/:code/leave` | player | `{ mode: PERMANENT \| SPECTATOR }`. Server updates the player's `left` or `role` and auto-forfeits any active/upcoming matchups they were scheduled for. |
| `POST /api/rooms/:code/replay` | host | Reset to `LOBBY`, wipe matchups/votes/songs, keep players and their roles |
| `POST /api/rooms/:code/end` | host | Transition room to `ENDED` |

All host endpoints require the `host_token` header. All player endpoints require the `session_token` header.

### Server → clients (Supabase Realtime Broadcast on `room:{CODE}`)

| Event | Payload | Sent when |
|---|---|---|
| `scene` | `{ scene, previous_scene?, current_matchup, bracket_summary, champion, genre, host_disconnected_expires_at? }` | Any scene transition. Full enough for a cold client to render correctly. Also matches the `GET /state` response. |
| `players` | `{ players: [{id, nickname, role, connected, left}], pending_rejoins: [{player_id, nickname}] }` | Player joins, reconnects, presence drops, role changes, leaves, or a new rejoin request appears. |
| `rejoin_approved` | `{ player_id, new_session_token }` | Host approves a rejoin. The requesting phone listens for this and stores the returned token in localStorage. |
| `song_submitted` | `{ matchup_id, player_id }` | A player submits their song. Payload does **not** include the song text — that's revealed at scene transition to `SINGING` to preserve reveal moments. |

**Deliberate omission: no `vote_tick` event.** Vote counts are NOT streamed during `VOTING`. They are revealed all at once when the scene transitions to `REVEAL`. This prevents bandwagon voting.

### Presence

Clients (host and players) track their identity via Realtime Presence on the same channel. Server watches presence sync events:
- **Player drop:** flips `players.connected = false`; re-emits `players` broadcast.
- **Host drop:** stamps `rooms.host_disconnected_at`, transitions scene to `HOST_DISCONNECTED`, broadcasts new scene with countdown expiry.
- **Host reconnect within countdown:** clears `host_disconnected_at`, restores `scene = previous_scene`, broadcasts.
- **Countdown timeout:** transitions to `ENDED`.

---

## 4. Edge cases

### Reconnection and presence

- **Player disconnects mid-vote (before casting):** presence drops → `connected: false` broadcast; voting continues. If they reconnect before `voting/close`, they can still vote.
- **Player disconnects mid-vote (after casting):** vote is durable in DB and counts regardless.
- **Phone locks / browser backgrounds:** on reconnect, client re-subscribes and immediately calls `GET /api/rooms/:code/state` to fetch current scene. This is the fix for Supabase Broadcast being fire-and-forget — clients don't wait passively for the next event.
- **Host refresh:** `host_token` in localStorage keyed by room code. On `/host` mount, re-attach if the room exists; clean "room expired — create a new one" state if not.
- **Player refresh / phone lock:** same pattern with `session_token`.

### Identity and rejoin

- **Duplicate nickname with matching token:** rejoin succeeds — normal case for phone lock.
- **Duplicate nickname without matching token (lost storage, phone swap):** does NOT return 409. Instead, `POST /join-request` creates a pending rejoin, shown in the host's ghost panel. Host taps approve → server binds a fresh `session_token` to the existing player row and returns it via the `rejoin_approved` broadcast.
- **Room code collision:** random 4-letter (excluding O/I). Unique constraint retries up to 10 times. With ~14M possible codes and short-lived rooms, collision is rare.

### Voting

- **Competitor self-vote:** server rejects any `vote` where the voter's `session_token` belongs to `player_a` or `player_b` of that matchup.
- **Tie:** server flips a coin (random A or B), sets `decided_by = COIN_FLIP`. UI renders a coin-flip animation to make it a moment.
- **Very small voter pool:** no minimum. If only one non-competitor is present, their vote decides. If nobody is present to vote, host is prompted to advance manually (rare).

### Bracket integrity

- **Non-power-of-two singer counts:** bracket generator seeds byes into round 0 so round 1 has a clean power of two. Byes are stored as matchups with `winner_id` pre-set, `status = CLOSED`, `decided_by = BYE`.
- **Ghost player at their matchup:** host sees a "Sarah isn't here — Forfeit her, or Wait?" prompt on the big screen. Host-confirmed (not silent auto), because the player may be in the bathroom / grabbing a drink.
- **Player taps "Leave permanently":** server sets `left = true`; any active or upcoming matchup they were scheduled for is auto-forfeited with `decided_by = FORFEIT`. They are removed from voting eligibility (server rejects their votes even if they somehow send them).
- **Player taps "Switch to spectator":** server sets `role = SPECTATOR`; same forfeit behavior for their matchups, BUT they keep voting rights.
- **Player ghosted during SONG_PICK:** the 2-minute timer expires; missing player is forfeited; matchup advances.

### Host disconnect

- Host presence drops → all clients render `HOST_DISCONNECTED` scene with a 2-minute countdown.
- Host reconnects with valid `host_token` within timer → scene reverts to `previous_scene`, game resumes.
- Host reconnects without a valid token (localStorage wiped) → treated as no reconnect. Room proceeds toward ENDED.
- Countdown expires → room transitions to `ENDED`; all phones show "The host left. Game over. 👋" — player tokens are invalidated.

### Song system

- **Both players submit the same song title:** allowed. Displayed as-is on the matchup card.
- **Wheel re-spin:** host can re-spin. Old category is discarded and replaced.
- **No genre set when host taps Start:** rejected with a lobby-side error.

---

## 5. Supabase Realtime vs. plain Node WebSocket — recommendation

**Recommend: Supabase Realtime.** (Unchanged from initial doc.)

Reasoning:
- **Vercel is serverless.** A plain Node WebSocket server can't live on Vercel — long-lived connections aren't supported by the standard runtime. Plain WS would force a second host (Fly.io/Railway) and second deploy pipeline. Not worth it for v1.
- **You already have Supabase.** Postgres is a natural home for authoritative state, and Realtime is bundled with Presence + Broadcast + Postgres Changes.
- **Server authority preserved.** Intents go through Next.js Route Handlers (HTTPS), which write to Postgres with the service role key and emit Broadcast messages. Clients only *listen* on the channel — they can't push scene changes.
- **Presence gives us reconnection tracking for free.** Rolling our own heartbeat pinger over raw WS would be work we don't need.

Tradeoff: locked to Supabase's Realtime service. If it goes down, the game goes down. Acceptable for a party-game v1.

**Implementation note on atomicity:** Route Handlers do "write to Postgres → publish Broadcast" in that order. Broadcast is best-effort. If it fails, the DB is authoritative and clients recover via `GET /api/rooms/:code/state` on their next presence resync. No transactional outbox needed for v1.

---

## 6. Client split

- `/host` — big-screen renderer. Reads `scene` broadcasts and renders the corresponding full-screen scene. Owns `host_token`. Sends host intents. Lobby screen shows a **QR code** that encodes `/room?code=ABCD` for easy joining.
- `/room` — phone controller. Before join: name + code entry + role selection (Sing 🎤 or Watch 👀). After join: renders the phone-side version of the current scene. Owns `session_token`. Accepts `?code=ABCD` query param to prefill the code (used by the QR entry path).
- `/` — landing page with two big buttons: "Host on this screen" → `/host`, "Join with your phone" → `/room`.

**Host and player roles are orthogonal.** The same human can operate the TV via `/host` AND join as a player via `/room` on their phone. Two independent tokens on two devices that happen to share a body. This is how small parties work — the host scans the QR from their own TV to join as a singer, then continues to run scene transitions on the TV between their own turns.

Both clients render off the same `scene` payload; they just have different views per scene.

---

## 7. Song / genre system

**Structure:**
- **Genre** is picked **once by the host in the lobby** before starting the game. Stored in `rooms.selected_genre`. Fixed for the whole tournament.
- **Category** spins on the wheel **per matchup**. Categories are a flat list of tags (eras/moods/vibes: "80s", "90s", "chill", "guilty pleasure"). Server-configured, hardcoded in v1; per-room customization is a later feature.
- Each matchup's song constraint = `Genre + Category` (e.g. "Pop / 80s").
- Both players type their song **freely** — no curated list from us. Duplicate songs allowed.

**Flow within a matchup:**
1. `MATCHUP_INTRO` scene begins; TV shows the two competitors.
2. Host taps **Spin**. Server picks a random category from the wheel list, writes `matchups.category`, broadcasts. Client renders the wheel animation to the predetermined result (per PROJECT.md's "deterministic animations" principle).
3. Host can **Re-spin** if the room groans. Old category discarded, new one picked.
4. Host taps **Next** → scene becomes `SONG_PICK`. Both competitors' phones show an input field: "Pick your Pop 80s song." A 2-minute countdown runs.
5. Each player submits their song via `POST /song`. Server broadcasts `song_submitted` (without the song text — the reveal is at scene change to preserve drama).
6. Host taps **Next** once both are in (or the timer expires). Scene becomes `SINGING`. TV displays both songs on the matchup card. Players sing (outside the app).
7. Host taps **Open voting** → `VOTING`. Host taps **Close voting** → `REVEAL`.

**Forfeit at song pick:** if a player doesn't submit within 2 minutes, they're forfeited for that matchup. Opponent wins by `decided_by = FORFEIT`. If both miss, double-forfeit and bracket advances a placeholder (rare enough that "and then the host explains what happened" is acceptable v1 behavior).

**RECAP data source:** the RECAP scene renders directly from the stored `matchups` (with `player_a_song`, `player_b_song`, `winner_id`, `decided_by`) plus a vote-count query per matchup. No additional storage needed — the tournament history is already in Postgres.

---

**End of ARCHITECTURE.md revision.** Reflects design decisions through the architecture review conversation. Open items deferred to their build slice (see PROJECT.md).
