import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers } from "@/lib/broadcast";
import { loadPlayers } from "@/lib/room-state";

// POST /api/rooms/:code/leave
// Header: x-session-token
// Slice 1 minimum: in LOBBY delete the row entirely so the nickname frees up for testing;
// post-LOBBY set left=true to preserve bracket references. Slice 5 replaces this with the
// spectator/permanent split and matchup forfeit logic.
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

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("scene")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });

  const { data: player } = await supabaseAdmin
    .from("players")
    .select("id")
    .eq("room_code", code)
    .eq("session_token", sessionToken)
    .maybeSingle();
  if (!player) {
    return NextResponse.json({ error: "Player not found in this room" }, { status: 404 });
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

  const players = await loadPlayers(code);
  void broadcastPlayers(code, players);
  return NextResponse.json({ ok: true });
}
