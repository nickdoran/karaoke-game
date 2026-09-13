import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers, broadcastScene } from "@/lib/broadcast";
import { loadPlayerRoster, loadRoomState } from "@/lib/room-state";
import { forfeitPlayerMatchups } from "@/lib/forfeit";

type LeaveMode = "PERMANENT" | "SPECTATOR";

// POST /api/rooms/:code/leave
// Header: x-session-token
// Body:   { mode: "PERMANENT" | "SPECTATOR" }
//
// PERMANENT: player is fully gone — removed from bracket AND from voting eligibility.
//   In LOBBY the row is deleted so the nickname frees up; post-LOBBY the row is kept
//   for bracket referential integrity and just flagged `left = true, connected = false`.
// SPECTATOR: player stays in the room and keeps voting rights, but is removed from any
//   bracket matchups they were slotted into.
//
// In both post-LOBBY modes any active/upcoming matchup with this player as a competitor
// is auto-forfeited (see lib/forfeit.ts).
export async function POST(
  req: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code: raw } = await params;
  const code = raw.toUpperCase();
  const sessionToken = req.headers.get("x-session-token");
  if (!sessionToken) {
    return NextResponse.json({ error: "Missing session token" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { mode?: LeaveMode };
  const mode: LeaveMode = body.mode === "SPECTATOR" ? "SPECTATOR" : "PERMANENT";

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("scene")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });

  const { data: player } = await supabaseAdmin
    .from("players")
    .select("id, role")
    .eq("room_code", code)
    .eq("session_token", sessionToken)
    .maybeSingle();
  if (!player) {
    return NextResponse.json({ error: "Player not found in this room" }, { status: 404 });
  }

  if (room.scene === "LOBBY") {
    if (mode === "PERMANENT") {
      const { error } = await supabaseAdmin.from("players").delete().eq("id", player.id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    } else {
      const { error } = await supabaseAdmin
        .from("players")
        .update({ role: "SPECTATOR" })
        .eq("id", player.id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    }
    const roster = await loadPlayerRoster(code);
    void broadcastPlayers(code, roster.players, roster.pending_rejoins);
    return NextResponse.json({ ok: true, mode });
  }

  // Post-LOBBY: preserve the row for bracket references, flip the relevant flags,
  // then forfeit any matchups this player is a competitor in.
  const patch: Record<string, unknown> =
    mode === "PERMANENT"
      ? { left: true, connected: false }
      : { role: "SPECTATOR" };
  const { error: uErr } = await supabaseAdmin
    .from("players")
    .update(patch)
    .eq("id", player.id);
  if (uErr) return NextResponse.json({ error: uErr.message }, { status: 500 });

  // Only singers can be in matchups. Skip the forfeit sweep if we know they weren't
  // in the bracket to begin with — cheap short-circuit.
  if (player.role === "SINGER") {
    try {
      await forfeitPlayerMatchups(code, player.id);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Forfeit propagation failed";
      return NextResponse.json({ error: message }, { status: 500 });
    }
  }

  // Broadcast fresh players list AND fresh scene — forfeit may have advanced the
  // room to REVEAL, cascaded winners into later rounds, or stamped the champion.
  const roster = await loadPlayerRoster(code);
  void broadcastPlayers(code, roster.players, roster.pending_rejoins);
  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);

  return NextResponse.json({ ok: true, mode });
}
