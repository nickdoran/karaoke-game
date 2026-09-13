import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers } from "@/lib/broadcast";
import { loadPlayerRoster, loadRoomState } from "@/lib/room-state";
import type { PlayerRole } from "@/lib/types";

// POST /api/rooms/:code/role
// Header: x-session-token
// Body: { role: "SINGER" | "SPECTATOR" }
// Only allowed while scene = LOBBY.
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

  let body: { role?: PlayerRole };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (body.role !== "SINGER" && body.role !== "SPECTATOR") {
    return NextResponse.json({ error: "role must be SINGER or SPECTATOR" }, { status: 400 });
  }

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("scene")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.scene !== "LOBBY") {
    return NextResponse.json(
      { error: "Role can only be changed in the lobby" },
      { status: 409 },
    );
  }

  const { data: player } = await supabaseAdmin
    .from("players")
    .select("id")
    .eq("room_code", code)
    .eq("session_token", sessionToken)
    .maybeSingle();
  if (!player) {
    return NextResponse.json({ error: "Player not found in this room" }, { status: 404 });
  }

  const { error: updErr } = await supabaseAdmin
    .from("players")
    .update({ role: body.role })
    .eq("id", player.id);
  if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });

  // Load fresh state and broadcast in parallel — the acting client gets `state` in the
  // response (no need to wait for its own broadcast to loop back), and other clients get
  // the broadcast at roughly the same time.
  const [state, roster] = await Promise.all([
    loadRoomState(code),
    loadPlayerRoster(code),
  ]);
  void broadcastPlayers(code, roster.players, roster.pending_rejoins);
  return NextResponse.json({ ok: true, role: body.role, state });
}
