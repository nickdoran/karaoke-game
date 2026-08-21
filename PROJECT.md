# PROJECT.md — Karaoke Bracket Party Game

Give this entire file to Claude Code at the start of the project. It defines what we're building, how we work together, and what you (the AI) must do before writing any code.

---

## What we're building

A Jackbox-style party game: a **1v1 karaoke tournament bracket**.

- The **host** opens the game on a big screen (web app now, wrapped for Steam later).
- **Players** join on their phones at the website by entering a 4-letter room code and a nickname. No accounts, no signup, ever.
- The game generates a single-elimination bracket from the joined players.
- Each round, two players face off. They sing using whatever music source the host has (their own YouTube, Spotify, etc. — **completely outside this app**).
- The audience votes on their phones for the winner of each matchup.
- Winner advances; bracket plays out to a champion; confetti.

**Think:** Quiplash's structure and energy, but the "content" is live singing in the room instead of typed jokes.

## Hard legal constraints (never violate these)

This app must NEVER touch copyrighted music in any way:

- ❌ No audio playback, streaming, or embedding of any kind
- ❌ No displaying song lyrics
- ❌ No YouTube/Spotify links, embeds, deep links, or search buttons
- ❌ No album art, artist photos, or logos
- ✅ Plain-text song titles, artist names, and genre prompts are fine (e.g., a matchup card can display "Nick — 'Mr. Brightside'" or a genre wheel can land on "80s Rock")

If a feature idea would require touching music content, flag it and refuse — don't implement it.

## Tech stack

- **Next.js** (App Router) + **TypeScript** + **Tailwind CSS**
- **Framer Motion** for animation (springs, layout animations, AnimatePresence)
- **Supabase Realtime** for WebSocket rooms/presence (I have a Supabase account) — OR a plain Node WebSocket server if you can justify it's simpler. Propose one in the architecture doc and explain the tradeoff.
- **canvas-confetti** for win moments
- Sound effects via native Audio API or Howler.js (royalty-free SFX; remember mobile audio unlock on first tap)
- Deployment target: Vercel (I have an account)

## Architecture principles

- **Server is the source of truth.** All game state (players, bracket, votes, current scene) lives server-side. Clients render state and send intents; they never decide outcomes.
- **Scene-based state machine.** The game is a sequence of full-screen scenes: `LOBBY → BRACKET_REVEAL → MATCHUP → VOTING → REVEAL → (repeat) → CHAMPION`. Server broadcasts `{ scene, data }`; host screen and phones each render their own version of the current scene.
- **Deterministic animations.** Outcomes are decided by the server first, then animated as theater on the client (e.g., a genre wheel spins TO a predetermined result — never derive results from where an animation lands).
- **Reconnection-tolerant.** Phones lock, browsers refresh. A player rejoining with the same room code + nickname should recover their seat and current scene.
- **Two clients, one state:** `/host` route = big-screen display, `/room` = phone controller (players type the code there). Phones are controllers, the host screen is the stage.

## URL structure

- `/` — landing page, points players to `/room` and hosts to `/host`
- `/host` — create a game, get a room code, big-screen lobby
- `/room` — player join page: type the room code + nickname, then this same page becomes the phone controller view for the rest of the game (no path parameters — people don't understand URLs with codes in them)

## Visual direction

Party game, not SaaS dashboard:

- Chunky display typography, saturated colors, thick borders
- Cards and elements slightly rotated (1–3°), nothing sterile or minimal
- Spring physics on everything that moves (overshoot + settle)
- Big scene transitions: old scene exits, new scene crashes in
- Staggered reveals for drama (competitors appear one by one, votes count up)
- Screen shake on big moments
- Sound stings on: player join, matchup reveal, voting open, vote reveal, champion

## How we work together (non-negotiable process)

### Step 0 — Architecture before code
Before writing ANY application code, write an **ARCHITECTURE.md** (~1 page) covering:

1. Data model: Room, Player, Bracket, Matchup, Vote
2. The scene state machine (states + what triggers each transition)
3. Complete list of WebSocket/Realtime events, with who sends them and who receives them (host / player / server)
4. What happens on: player disconnect mid-vote, host refresh, duplicate nickname, room code collision
5. Your Supabase Realtime vs. plain WebSocket recommendation and why

Then **STOP and wait for my approval.** I will ask questions and may push back. Do not scaffold the project until I approve the doc.

### Step 1+ — Vertical slices, one at a time
Build in these slices. Each slice must work end-to-end before starting the next. **Do not build ahead.**

1. **Slice 1 — Rooms & joining:** Host creates room → gets code → players join on phones with code + nickname → host lobby shows joining players live (with a fun spring pop-in per player).
2. **Slice 2 — Bracket:** Host starts game → server generates single-elim bracket (handle byes for non-power-of-2 counts) → animated bracket reveal on host screen → phones show "you're in / you're up in round X."
3. **Slice 3 — Matchups & voting:** Host advances to a matchup → matchup card on big screen with both names → host opens voting → audience phones show two big vote buttons (competitors can't vote in their own match) → votes tally server-side → animated reveal → winner advances in bracket.
4. **Slice 4 — Full game loop:** Rounds progress automatically through the bracket → champion scene with confetti → play again.
5. **Slice 5 — Juice pass:** Sound effects, screen shake, idle animations, polish transitions, disconnect/rejoin hardening.
6. **Slice 6 (later, optional):** Genre wheel between rounds (text-only genre prompts, server-predetermined result, wheel animation as theater).

### At the end of every slice
1. Give me a **plain-English walkthrough** of what you built: the flow of one user action through the system ("player taps Join → this request → server does this → host screen updates because...").
2. Ask me to **explain it back to you**, and correct my explanation where it's wrong or vague. Don't let me off easy — vague answers get follow-up questions.
3. Suggest **one small modification for me to make by hand** (e.g., change code length, tweak a timer, adjust an animation) and tell me only which file(s) to look in — not the solution.
4. Suggest **one "break it" question** for me to trace through the code before we test it (e.g., "what happens if a player refreshes during voting?").

### Ongoing rules
- Explain significant decisions as you make them, briefly (why this pattern, why this file).
- Prefer boring, readable code over clever code. I need to be able to maintain this.
- Small, reviewable changes over giant dumps. If a slice is getting big, pause and walk me through what exists so far.
- If I ask "why did you do it this way?", give a real answer with the tradeoff, not a justification.
- Never mock or fake the multiplayer layer to make a demo look done — working end-to-end means two real browser windows (host + phone) actually syncing.

## Out of scope for v1 (do not build)

- Accounts, auth, profiles, persistence between games
- Pitch detection / microphone scoring
- Any music integration of any kind (see legal constraints)
- Steam/Electron wrapping (later milestone)
- Spectator mode, tournament history, custom rule packs
- Payments

## Definition of done for v1

I can host a real party where: I open `/host` on a TV, 6–8 friends join on their phones in under 30 seconds, a bracket runs to a champion with voting each round, and nothing breaks when someone's phone locks mid-game.
