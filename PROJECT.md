# PROJECT.md — Karaoke Bracket Party Game

Give this entire file to Claude Code at the start of the project. It defines what we're building, how we work together, and what you (the AI) must do before writing any code.

Revised after the architecture review — reflects decisions made in the design conversation (spectators, songs, ghost handling, etc.). ARCHITECTURE.md has the concrete design.

---

## What we're building

A Jackbox-style party game: a **1v1 karaoke tournament bracket**.

- The **host** opens the game on a big screen (web app now, wrapped for Steam later).
- **Players** join on their phones at the website. They enter a 4-letter room code and a nickname — or scan the QR code on the host TV. No accounts, no signup, ever.
- At join time each player picks a role: **Sing 🎤** (competes in the bracket) or **Watch 👀** (spectator, votes only).
- The host picks a genre in the lobby (Pop, Hip Hop, Rock, etc.).
- The game generates a single-elimination bracket from the singers (minimum 3).
- For each matchup, a **wheel spins** to a category (80s, 90s, chill, guilty pleasure…). Both competitors then type a song of their choice in that category and genre.
- Both players sing (music comes from the host's own YouTube / Spotify / whatever — **completely outside this app**).
- The audience (all non-competing players, singers AND spectators) votes on their phones. Vote counts stay hidden until the reveal.
- Winner advances. Ties are resolved by a random coin flip. Losers get to vote in later matchups.
- Bracket plays out to a champion.
- **RECAP scene** at the end shows the full bracket: every matchup, every song, every vote count, every spectator's name. The party memento.

**Think:** Quiplash's structure and energy, but the "content" is live singing in the room instead of typed jokes.

## Hard legal constraints (never violate these)

This app must NEVER touch copyrighted music in any way:

- ❌ No audio playback, streaming, or embedding of any kind
- ❌ No displaying song lyrics
- ❌ No YouTube/Spotify links, embeds, deep links, or search buttons
- ❌ No album art, artist photos, or logos
- ❌ No curated song database from us (players type their own titles freely)
- ✅ Plain-text song titles, artist names, and genre/category names are fine

If a feature idea would require touching music content, flag it and refuse — don't implement it.

## Tech stack

- **Next.js** (App Router) + **TypeScript** + **Tailwind CSS**
- **Framer Motion** for animation (used sparingly in v1; heavier in the juice pass)
- **Supabase Realtime** for WebSocket rooms/presence (chosen over plain WS — see ARCHITECTURE.md §5)
- **canvas-confetti** for the champion moment (juice pass)
- Sound effects via native Audio API or Howler.js (juice pass; remember mobile audio unlock on first tap)
- Deployment target: Vercel

## Architecture principles

- **Server is the source of truth.** All game state (players, roles, bracket, votes, songs, current scene) lives server-side. Clients render state and send intents; they never decide outcomes.
- **Scene-based state machine.** The game is a sequence of full-screen scenes (LOBBY, BRACKET_REVEAL, MATCHUP_INTRO, SONG_PICK, SINGING, VOTING, REVEAL, CHAMPION, RECAP, plus HOST_DISCONNECTED overlay and ENDED terminal). Server broadcasts `{ scene, data }`; host screen and phones each render their own view of the current scene.
- **Deterministic animations.** Outcomes are decided by the server first, then animated as theater on the client (wheel spins TO a predetermined category, coin flip resolves TO a predetermined tie-break, etc. — never derive results from where an animation lands).
- **Reconnection-tolerant.** Phones lock, browsers refresh, the host's tab crashes. Every client resyncs on reconnect via `GET /api/rooms/:code/state`. Host disconnect triggers a 2-minute grace before the room ends.
- **Two clients, one state:** `/host` route = big-screen display, `/room` = phone controller. Phones are controllers, the host screen is the stage. Same human can play both roles (open `/host` on TV + join via `/room` on phone).

## URL structure

- `/` — landing page, points players to `/room` and hosts to `/host`
- `/host` — create a game, get a room code + QR, big-screen lobby
- `/room` — player join page: type the room code + nickname + role, then this same page becomes the phone controller view. Accepts an optional `?code=ABCD` query param (used by the QR scan path) to prefill the code

## Visual direction

**Function first — polish later.** Slices 1–5 focus on making the game work correctly. Fancy animation, confetti, screen shake, spring physics, and sound effects are all scoped to **Slice 6 (juice pass)**. Before then, use minimal transitions — simple fades or instant cuts. Don't spend time on animation until the game plays end-to-end.

**Target vibe (for the juice pass, not now):**

- Party game, not SaaS dashboard
- Chunky display typography, saturated colors, thick borders
- Cards and elements slightly rotated (1–3°), nothing sterile or minimal
- Spring physics on everything that moves (overshoot + settle)
- Big scene transitions: old scene exits, new scene crashes in
- Staggered reveals for drama (competitors appear one by one, votes count up)
- Screen shake on big moments
- Sound stings on: player join, wheel spin, song submitted, voting open, vote reveal, champion
- Confetti on champion; coin-flip animation for tie-breaks; wheel spin polish

Until slice 6, keep it visually competent — legible, obviously a game, not embarrassing — but do not sink hours into polish.

## How we work together (non-negotiable process)

### Step 0 — Architecture before code
DONE. ARCHITECTURE.md exists and has been reviewed. No code has been written yet.

### Step 1+ — Vertical slices, one at a time
Build in these slices. Each slice must work end-to-end before starting the next. **Do not build ahead.**

1. **Slice 1 — Rooms, joining, and role selection.** Host opens `/host`, gets a room code + QR. Players scan/type in on `/room`, enter nickname, pick role (Sing / Watch). Host lobby shows joining players live with their role icons (microphone / eyes). Include the basic reconnect path (`GET /api/rooms/:code/state`) so phones that lock and unlock still show the current lobby. Role can be switched in the lobby up until start. Also: host lobby has a genre picker (dropdown), and a "Start" button disabled until ≥3 singers AND genre chosen.

2. **Slice 2 — Bracket generation and reveal.** Host taps Start → server validates → generates single-elim bracket (byes for non-power-of-2 counts) → BRACKET_REVEAL scene on TV shows the tree → phones show "you're in / you're up in round X" or "you're watching."

3. **Slice 3 — Matchup with song system.** Host advances to MATCHUP_INTRO → wheel spins to a category → optional re-spin → SONG_PICK scene (both competitors get input field, 2-min timer) → SINGING scene (both songs displayed on TV; competitors sing outside the app) → host opens VOTING → non-competitors vote on their phones (no live counts visible) → host closes voting → REVEAL scene with counts + winner (ties → coin flip). Winner advances into the next round's slot in the bracket.

4. **Slice 4 — Full game loop and RECAP.** Rounds progress through the bracket automatically after each REVEAL → CHAMPION scene → host advances to RECAP → RECAP shows the full bracket: every matchup, both players, their songs, final vote counts, winner highlighted, spectator names in a side panel. Host can Play Again (→ LOBBY, keeping players and roles) or End (→ ENDED).

5. **Slice 5 — Resilience and edge cases.** Ghost detection via Realtime Presence. Host-approves-rejoin panel for players who lost their session token (nickname collision → pending rejoin request → host approve). Leave button on phones with sub-choice: Permanent (removed from bracket AND voting) or Switch to Spectator (removed from bracket, keeps voting). Host-confirmed forfeit prompt when a ghost's matchup is next ("Sarah isn't here — Forfeit or Wait?"). Auto-forfeit on SONG_PICK timeout. Host disconnect handling: 2-minute countdown overlay on all clients, host reconnect within timer resumes game, timeout terminates room with clean "Game over" state on all phones.

6. **Slice 6 — Juice pass.** Sound effects, screen shake, spring physics, staggered reveals, big scene transitions, confetti on champion, coin-flip animation on ties, wheel spin polish, QR code styling, RECAP scene as a beautiful shareable moment.

7. **Later, optional.** Configurable wheel categories per room. Configurable genre per round. Multi-round tournaments. Persistent room history. Steam/Electron wrap.

### At the end of every slice
1. Give me a **plain-English walkthrough** of what you built: the flow of one user action through the system.
2. Ask me to **explain it back to you**, and correct my explanation where it's wrong or vague. Don't let me off easy.
3. Suggest **one small modification for me to make by hand** and tell me only which file(s) to look in — not the solution.
4. Suggest **one "break it" question** for me to trace through the code before we test it.

### Ongoing rules
- Explain significant decisions as you make them, briefly (why this pattern, why this file).
- Prefer boring, readable code over clever code. I need to be able to maintain this.
- Small, reviewable changes over giant dumps. If a slice is getting big, pause and walk me through what exists so far.
- If I ask "why did you do it this way?", give a real answer with the tradeoff, not a justification.
- Never mock or fake the multiplayer layer to make a demo look done — working end-to-end means two real browser windows (host + phone) actually syncing.
- **Function first.** Don't sink time into animation, sound, or visual polish until we hit Slice 6.

## Out of scope for v1 (do not build)

- Accounts, auth, profiles, persistence between games
- Pitch detection / microphone scoring
- Any music integration (see legal constraints)
- Curated song database
- Steam/Electron wrapping (later milestone)
- Custom rule packs, tournament history
- Payments

## Definition of done for v1

I can host a real party where:
- I open `/host` on a TV, 6–8 friends scan the QR and join on their phones in under 30 seconds.
- Some pick Sing, some pick Watch. Roles are visible in the lobby.
- I pick a genre, tap start; the bracket appears with byes handled cleanly.
- Each matchup: wheel spins to a category, both singers type a song, sing, everyone votes, winner is revealed. Ties resolve by coin flip on-screen.
- Nothing breaks when someone's phone locks mid-game or their battery dies (they either reconnect and continue, or they can rejoin with host approval).
- Someone can tap "Leave" and choose to leave permanently or become a spectator without breaking the bracket.
- Bracket runs to a champion. RECAP scene shows the full tournament story.
- I can tap Play Again and run another tournament with the same crowd.
