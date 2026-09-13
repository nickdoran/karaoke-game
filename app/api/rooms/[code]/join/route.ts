import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers } from "@/lib/broadcast";
import { loadPlayerRoster, loadRoomState } from "@/lib/room-state";
import type { PlayerRole } from "@/lib/types";

// POST /api/rooms/:code/join
// Body: { nickname, role, session_token? }
// - If session_token is present and matches a player in the room, rejoin that seat.
// - If nickname is free, create a new player and return a fresh session_token.
// - If nickname taken by a different token, 409 (rejoin request flow ships in Slice 5).
export async function POST(
  req: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code: raw } = await params;
  const code = raw.toUpperCase();

  let body: { nickname?: string; role?: PlayerRole; session_token?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const nickname = (body.nickname ?? "").trim();
  const role: PlayerRole = body.role === "SPECTATOR" ? "SPECTATOR" : "SINGER";
  const sessionToken = body.session_token;

  if (!nickname) {
    return NextResponse.json({ error: "Nickname required" }, { status: 400 });
  }
  if (nickname.length > 24) {
    return NextResponse.json({ error: "Nickname too long (max 24)" }, { status: 400 });
  }

  const { data: room, error: roomErr } = await supabaseAdmin
    .from("rooms")
    .select("code, scene, status")
    .eq("code", code)
    .maybeSingle();
  if (roomErr) return NextResponse.json({ error: roomErr.message }, { status: 500 });
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.status === "ENDED") {
    return NextResponse.json({ error: "Room has ended" }, { status: 410 });
  }

  // Rejoin path: existing session_token wins even if scene has moved past lobby.
  if (sessionToken) {
    const { data: existing } = await supabaseAdmin
      .from("players")
      .select("id, nickname, role, session_token, room_code")
      .eq("room_code", code)
      .eq("session_token", sessionToken)
      .maybeSingle();
    if (existing) {
      await supabaseAdmin
        .from("players")
        .update({ connected: true, left: false })
        .eq("id", existing.id);
      const roster = await loadPlayerRoster(code);
      await broadcastPlayers(code, roster.players, roster.pending_rejoins);
      const state = await loadRoomState(code);
      return NextResponse.json({
        player_id: existing.id,
        session_token: existing.session_token,
        nickname: existing.nickname,
        role: existing.role,
        state,
      });
    }
  }

  // Fresh join only allowed in the LOBBY. After start, players can only rejoin.
  if (room.scene !== "LOBBY") {
    return NextResponse.json(
      { error: "Game already started — you can only rejoin an existing seat" },
      { status: 409 },
    );
  }

  const { data: created, error: insertErr } = await supabaseAdmin
    .from("players")
    .insert({ room_code: code, nickname, role, connected: true })
    .select("id, session_token, nickname, role")
    .single();

  if (insertErr) {
    if (insertErr.code === "23505") {
      return NextResponse.json({ error: "Nickname taken in this room" }, { status: 409 });
    }
    return NextResponse.json({ error: insertErr.message }, { status: 500 });
  }

  const roster = await loadPlayerRoster(code);
  await broadcastPlayers(code, roster.players, roster.pending_rejoins);
  const state = await loadRoomState(code);

  return NextResponse.json({
    player_id: created.id,
    session_token: created.session_token,
    nickname: created.nickname,
    role: created.role,
    state,
  });
}
