import { supabaseAdmin } from "./supabase-server";
import { broadcastScene } from "./broadcast";
import { loadRoomState } from "./room-state";
import { cascadeIfResolved } from "./forfeit";
import type { RoomStatePayload } from "./types";

export type CloseVotingResult =
  | { ok: true; state: RoomStatePayload | null }
  | { ok: false; status: number; error: string };

// Tallies votes → picks winner (coin flip on tie) → propagates winner into the next
// round's slot → stamps champion if this was the final → transitions to REVEAL →
// broadcasts. Callable from the host-triggered /voting/close route and from /vote
// when the last eligible vote comes in (quorum auto-close).
//
// Idempotency: guards the room update with `.eq("scene", "VOTING")` so two concurrent
// callers (host click + quorum vote arriving in the same instant) can't both run the
// tally. The loser of the race no-ops harmlessly.
export async function closeVotingAndDecide(code: string): Promise<CloseVotingResult> {
  const { data: room, error: roomErr } = await supabaseAdmin
    .from("rooms")
    .select("scene, current_matchup_id")
    .eq("code", code)
    .maybeSingle();
  if (roomErr) return { ok: false, status: 500, error: roomErr.message };
  if (!room) return { ok: false, status: 404, error: "Room not found" };
  if (room.scene !== "VOTING") {
    return { ok: false, status: 409, error: "Not in VOTING" };
  }
  if (!room.current_matchup_id) {
    return { ok: false, status: 409, error: "No current matchup" };
  }

  const { data: matchup } = await supabaseAdmin
    .from("matchups")
    .select("id, round_index, slot_index, player_a_id, player_b_id")
    .eq("id", room.current_matchup_id)
    .maybeSingle();
  if (!matchup) return { ok: false, status: 404, error: "Matchup not found" };
  if (!matchup.player_a_id || !matchup.player_b_id) {
    return { ok: false, status: 409, error: "Matchup missing a competitor" };
  }

  const { data: votes, error: vErr } = await supabaseAdmin
    .from("votes")
    .select("choice")
    .eq("matchup_id", matchup.id);
  if (vErr) return { ok: false, status: 500, error: vErr.message };

  let a = 0;
  let b = 0;
  for (const v of votes ?? []) {
    if ((v as { choice: string }).choice === "A") a += 1;
    else b += 1;
  }

  let winner: "A" | "B";
  let decidedBy: "VOTE" | "COIN_FLIP";
  if (a === b) {
    winner = Math.random() < 0.5 ? "A" : "B";
    decidedBy = "COIN_FLIP";
  } else {
    winner = a > b ? "A" : "B";
    decidedBy = "VOTE";
  }
  const winnerId = winner === "A" ? matchup.player_a_id : matchup.player_b_id;

  const { error: uErr } = await supabaseAdmin
    .from("matchups")
    .update({ winner_id: winnerId, decided_by: decidedBy, status: "CLOSED" })
    .eq("id", matchup.id);
  if (uErr) return { ok: false, status: 500, error: uErr.message };

  const nextRound = matchup.round_index + 1;
  const nextSlot = Math.floor(matchup.slot_index / 2);
  const nextSide: "player_a_id" | "player_b_id" =
    matchup.slot_index % 2 === 0 ? "player_a_id" : "player_b_id";

  const { data: nextMatchup } = await supabaseAdmin
    .from("matchups")
    .select("id")
    .eq("room_code", code)
    .eq("round_index", nextRound)
    .eq("slot_index", nextSlot)
    .maybeSingle();

  if (nextMatchup) {
    const { error: pErr } = await supabaseAdmin
      .from("matchups")
      .update({ [nextSide]: winnerId })
      .eq("id", nextMatchup.id);
    if (pErr) return { ok: false, status: 500, error: pErr.message };
    // If the opposite slot was vacated earlier (leaver mid-tournament) with no upstream
    // source left to fill it, the arriving winner should walk straight through as a
    // FORFEIT rather than sit waiting for an opponent who will never come.
    await cascadeIfResolved(code, nextMatchup.id);
  } else {
    const { error: cErr } = await supabaseAdmin
      .from("rooms")
      .update({ champion_player_id: winnerId })
      .eq("code", code);
    if (cErr) return { ok: false, status: 500, error: cErr.message };
  }

  const { error: rErr } = await supabaseAdmin
    .from("rooms")
    .update({ scene: "REVEAL", previous_scene: "VOTING" })
    .eq("code", code)
    .eq("scene", "VOTING");
  if (rErr) return { ok: false, status: 500, error: rErr.message };

  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);
  return { ok: true, state };
}
