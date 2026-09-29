import { supabaseAdmin } from "./supabase-server";
import type { Scene } from "./types";

// Matchup row shape used inside the forfeit / cascade logic. Kept local to this file
// because the public BracketMatchup type intentionally omits the raw *_id columns.
type MatchupRow = {
  id: string;
  round_index: number;
  slot_index: number;
  player_a_id: string | null;
  player_b_id: string | null;
  winner_id: string | null;
  status: "PENDING" | "VOTING" | "CLOSED";
  decided_by: "VOTE" | "COIN_FLIP" | "FORFEIT" | "BYE" | null;
};

// The scenes where the current matchup is on-stage. If a forfeit lands on the current
// matchup during one of these, we jump the room to REVEAL so the host can process the
// forfeit and advance to the next matchup / CHAMPION.
const MATCHUP_SCENES: readonly Scene[] = [
  "MATCHUP_INTRO",
  "SONG_PICK",
  "SINGING",
  "VOTING",
  "REVEAL",
];

// Closes a non-CLOSED matchup as FORFEIT with the given winner (may be null for a
// double-forfeit) and propagates the winner into the next round. The `.neq('status',
// 'CLOSED')` guard makes this idempotent when two callers race.
export async function closeAsForfeit(
  code: string,
  matchup: MatchupRow,
  winnerId: string | null,
): Promise<void> {
  if (matchup.status === "CLOSED") return;
  const { error } = await supabaseAdmin
    .from("matchups")
    .update({ winner_id: winnerId, decided_by: "FORFEIT", status: "CLOSED" })
    .eq("id", matchup.id)
    .neq("status", "CLOSED");
  if (error) throw new Error(error.message);
  if (winnerId) {
    await propagateWinner(code, matchup, winnerId);
  } else {
    // Double-forfeit: no winner to propagate, but the downstream matchup may still
    // have a solo seeded competitor (e.g. Alice sitting on a bye in round 1 waiting
    // on the Bob vs Charlie winner that will now never arrive). Poke it so cascade
    // logic can walk Alice through as a walkover. Without this the bracket stalls.
    const nextRound = matchup.round_index + 1;
    const nextSlot = Math.floor(matchup.slot_index / 2);
    const { data: next } = await supabaseAdmin
      .from("matchups")
      .select("id")
      .eq("room_code", code)
      .eq("round_index", nextRound)
      .eq("slot_index", nextSlot)
      .maybeSingle();
    if (next) await cascadeIfResolved(code, next.id);
  }
}

async function propagateWinner(
  code: string,
  matchup: MatchupRow,
  winnerId: string,
): Promise<void> {
  const nextRound = matchup.round_index + 1;
  const nextSlot = Math.floor(matchup.slot_index / 2);
  const nextSide: "player_a_id" | "player_b_id" =
    matchup.slot_index % 2 === 0 ? "player_a_id" : "player_b_id";

  const { data: next } = await supabaseAdmin
    .from("matchups")
    .select("id")
    .eq("room_code", code)
    .eq("round_index", nextRound)
    .eq("slot_index", nextSlot)
    .maybeSingle();

  if (!next) {
    // Final matchup — winner is the tournament champion.
    await supabaseAdmin
      .from("rooms")
      .update({ champion_player_id: winnerId })
      .eq("code", code);
    return;
  }

  await supabaseAdmin
    .from("matchups")
    .update({ [nextSide]: winnerId })
    .eq("id", next.id);

  await cascadeIfResolved(code, next.id);
}

// Called after a winner has been placed into a matchup's slot (either by voting close
// or by an upstream forfeit). If the OTHER slot is null and no upstream matchup can
// still populate it, the matchup is effectively decided — close it as FORFEIT for the
// sole competitor and cascade further.
export async function cascadeIfResolved(
  code: string,
  matchupId: string,
): Promise<void> {
  const { data } = await supabaseAdmin
    .from("matchups")
    .select(
      "id, round_index, slot_index, player_a_id, player_b_id, winner_id, status, decided_by",
    )
    .eq("id", matchupId)
    .maybeSingle();
  if (!data) return;
  const m = data as MatchupRow;
  if (m.status === "CLOSED") return;

  const hasA = !!m.player_a_id;
  const hasB = !!m.player_b_id;
  // Both filled → real matchup, gameplay decides. Neither filled → nothing to do yet.
  if (hasA === hasB) return;

  const emptySide: "A" | "B" = hasA ? "B" : "A";
  if (await emptySideHasPendingSource(code, m.round_index, m.slot_index, emptySide)) {
    return;
  }

  await closeAsForfeit(code, m, m.player_a_id ?? m.player_b_id);
}

async function emptySideHasPendingSource(
  code: string,
  roundIndex: number,
  slotIndex: number,
  emptySide: "A" | "B",
): Promise<boolean> {
  if (roundIndex === 0) return false;
  const priorSlot = slotIndex * 2 + (emptySide === "A" ? 0 : 1);
  const { data: prior } = await supabaseAdmin
    .from("matchups")
    .select("status")
    .eq("room_code", code)
    .eq("round_index", roundIndex - 1)
    .eq("slot_index", priorSlot)
    .maybeSingle();
  if (!prior) return false;
  return prior.status !== "CLOSED";
}

// Called on leave / role-change-to-spectator. Walks every non-CLOSED matchup with this
// player as a competitor:
//   - opponent set → close as FORFEIT with opponent as winner, propagate
//   - opponent not set → null out the leaver's slot and cascade (which may forfeit-
//     forward if no upstream source can still fill the vacated slot)
// If the leaver was in the currently-active matchup, jumps the room scene to REVEAL
// so the host sees the FORFEIT and can advance.
export async function forfeitPlayerMatchups(
  code: string,
  playerId: string,
): Promise<void> {
  const { data: mineRaw } = await supabaseAdmin
    .from("matchups")
    .select(
      "id, round_index, slot_index, player_a_id, player_b_id, winner_id, status, decided_by",
    )
    .eq("room_code", code)
    .or(`player_a_id.eq.${playerId},player_b_id.eq.${playerId}`)
    .neq("status", "CLOSED");
  const mine = (mineRaw ?? []) as MatchupRow[];
  if (mine.length === 0) return;

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("scene, current_matchup_id")
    .eq("code", code)
    .maybeSingle();
  const currentId = room?.current_matchup_id ?? null;
  const currentScene = (room?.scene ?? null) as Scene | null;

  let hitCurrent = false;

  for (const row of mine) {
    const isA = row.player_a_id === playerId;
    const opponentId = isA ? row.player_b_id : row.player_a_id;

    if (opponentId) {
      await closeAsForfeit(code, row, opponentId);
    } else {
      await supabaseAdmin
        .from("matchups")
        .update({ [isA ? "player_a_id" : "player_b_id"]: null })
        .eq("id", row.id);
      await cascadeIfResolved(code, row.id);
    }

    if (currentId === row.id) hitCurrent = true;
  }

  if (
    hitCurrent &&
    currentScene &&
    MATCHUP_SCENES.includes(currentScene) &&
    currentScene !== "REVEAL"
  ) {
    await supabaseAdmin
      .from("rooms")
      .update({ scene: "REVEAL", previous_scene: currentScene })
      .eq("code", code);
  }
}
