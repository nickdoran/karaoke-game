import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";
import { closeAsForfeit } from "@/lib/forfeit";
import type { Scene } from "@/lib/types";

// Scenes where forfeiting the current matchup should jump directly to REVEAL so the
// host can see the outcome and advance. VOTING and REVEAL are omitted: at VOTING the
// singing is already done and the natural close-voting flow handles absent players
// fine; REVEAL means the matchup is already closed.
const FORFEITABLE_SCENES: readonly Scene[] = [
  "MATCHUP_INTRO",
  "SONG_PICK",
  "SINGING",
];

// POST /api/rooms/:code/forfeit
// Header: x-host-token
// Body:   { matchup_id, forfeiting_player_id }
//
// Host-confirmed ghost forfeit (see ARCHITECTURE.md §4 "Ghost player at their matchup").
// Closes the specified matchup as FORFEIT with the OTHER competitor as winner and
// propagates. If the forfeited matchup is the currently-active one, the room jumps
// to REVEAL so the host can advance normally.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code: raw } = await params;
  const code = raw.toUpperCase();
  const hostToken = req.headers.get("x-host-token");
  if (!hostToken) {
    return NextResponse.json({ error: "Missing host token" }, { status: 401 });
  }

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("host_token, scene, current_matchup_id")
    .eq("code", code)
    .maybeSingle();
  if (!room || room.host_token !== hostToken) {
    return NextResponse.json(
      { error: "Room not found or wrong host token" },
      { status: 404 },
    );
  }

  const body = (await req.json().catch(() => ({}))) as {
    matchup_id?: string;
    forfeiting_player_id?: string;
  };
  const matchupId = body.matchup_id;
  const forfeitingPlayerId = body.forfeiting_player_id;
  if (!matchupId || !forfeitingPlayerId) {
    return NextResponse.json(
      { error: "matchup_id and forfeiting_player_id required" },
      { status: 400 },
    );
  }

  const { data: matchup } = await supabaseAdmin
    .from("matchups")
    .select(
      "id, room_code, round_index, slot_index, player_a_id, player_b_id, winner_id, status, decided_by",
    )
    .eq("id", matchupId)
    .maybeSingle();
  if (!matchup || matchup.room_code !== code) {
    return NextResponse.json({ error: "Matchup not found" }, { status: 404 });
  }
  if (matchup.status === "CLOSED") {
    return NextResponse.json({ error: "Matchup already closed" }, { status: 409 });
  }
  if (
    matchup.player_a_id !== forfeitingPlayerId &&
    matchup.player_b_id !== forfeitingPlayerId
  ) {
    return NextResponse.json(
      { error: "Player is not a competitor in this matchup" },
      { status: 400 },
    );
  }

  const winnerId =
    matchup.player_a_id === forfeitingPlayerId
      ? matchup.player_b_id
      : matchup.player_a_id;

  try {
    await closeAsForfeit(code, matchup, winnerId);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Forfeit failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }

  // If this was the current matchup and we're mid-scene, jump to REVEAL so the host
  // sees the FORFEIT card and can advance to the next matchup / CHAMPION.
  const scene = room.scene as Scene;
  if (
    room.current_matchup_id === matchupId &&
    FORFEITABLE_SCENES.includes(scene)
  ) {
    await supabaseAdmin
      .from("rooms")
      .update({ scene: "REVEAL", previous_scene: scene })
      .eq("code", code);
  }

  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);
  return NextResponse.json({ ok: true });
}
