import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers } from "@/lib/broadcast";
import { loadPlayerRoster, loadRoomState } from "@/lib/room-state";

// POST /api/rooms/:code/rejoin-claim
// Body: { request_id }
//
// Requesting phone claims an approved pending rejoin. Server finds the player row
// whose pending_rejoin_request_id matches AND pending_rejoin_approved = true,
// rotates the session_token (invalidating anyone still holding the old one),
// clears the pending fields, marks them connected, and returns the fresh session
// so the phone can boot into the room. Response mirrors /join for client parity.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code: raw } = await params;
  const code = raw.toUpperCase();

  const body = (await req.json().catch(() => ({}))) as { request_id?: string };
  const requestId = body.request_id;
  if (!requestId) {
    return NextResponse.json({ error: "request_id required" }, { status: 400 });
  }

  const { data: player } = await supabaseAdmin
    .from("players")
    .select("id, nickname, role, pending_rejoin_approved")
    .eq("room_code", code)
    .eq("pending_rejoin_request_id", requestId)
    .maybeSingle();
  if (!player) {
    return NextResponse.json(
      { error: "Rejoin request not found or already claimed" },
      { status: 404 },
    );
  }
  if (!player.pending_rejoin_approved) {
    return NextResponse.json(
      { error: "Rejoin request still pending", status: "pending" },
      { status: 409 },
    );
  }

  const newSessionToken = randomUUID();
  const { error: uErr } = await supabaseAdmin
    .from("players")
    .update({
      session_token: newSessionToken,
      pending_rejoin_request_id: null,
      pending_rejoin_approved: false,
      connected: true,
      left: false,
    })
    .eq("id", player.id);
  if (uErr) return NextResponse.json({ error: uErr.message }, { status: 500 });

  const roster = await loadPlayerRoster(code);
  void broadcastPlayers(code, roster.players, roster.pending_rejoins);
  const state = await loadRoomState(code);

  return NextResponse.json({
    player_id: player.id,
    session_token: newSessionToken,
    nickname: player.nickname,
    role: player.role,
    state,
  });
}
