import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers } from "@/lib/broadcast";
import { loadPlayerRoster } from "@/lib/room-state";

// POST /api/rooms/:code/kick
// Header: x-host-token
// Body: { player_id }
// Testing-oriented for now. Same delete-vs-flag rule as /leave.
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

  let body: { player_id?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const playerId = body.player_id;
  if (!playerId) {
    return NextResponse.json({ error: "player_id required" }, { status: 400 });
  }

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("scene, host_token")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.host_token !== hostToken) {
    return NextResponse.json({ error: "Bad host token" }, { status: 403 });
  }

  const { data: player } = await supabaseAdmin
    .from("players")
    .select("id")
    .eq("room_code", code)
    .eq("id", playerId)
    .maybeSingle();
  if (!player) {
    return NextResponse.json({ error: "Player not in room" }, { status: 404 });
  }

  if (room.scene === "LOBBY") {
    const { error } = await supabaseAdmin.from("players").delete().eq("id", player.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  } else {
    const { error } = await supabaseAdmin
      .from("players")
      .update({ left: true, connected: false })
      .eq("id", player.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const roster = await loadPlayerRoster(code);
  void broadcastPlayers(code, roster.players, roster.pending_rejoins);
  return NextResponse.json({ ok: true });
}
