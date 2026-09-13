import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers } from "@/lib/broadcast";
import { loadPlayerRoster } from "@/lib/room-state";

// POST /api/rooms/:code/join-request
// Body: { nickname, request_id }
//
// Lost-token rejoin flow (ARCHITECTURE.md §4). A phone tried to /join with a nickname
// that already exists, and their session_token doesn't match (lost storage, phone
// swap). Instead of a hard 409, they submit here: the server stamps a pending marker
// on the matching player row and the host sees them in the rejoin panel. Host taps
// Approve → server flips pending_rejoin_approved → broadcasts rejoin_approved with
// this request_id → phone POSTs /rejoin-claim over HTTPS to get a fresh token.
//
// Note: request_id is phone-generated (UUID). It's the phone's private secret used
// to claim after approval — anyone snooping the broadcast sees only { player_id,
// request_id } and can't act on it without also being able to reach /rejoin-claim
// first, which is a mild race but not a token leak.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code: raw } = await params;
  const code = raw.toUpperCase();

  const body = (await req.json().catch(() => ({}))) as {
    nickname?: string;
    request_id?: string;
  };
  const nickname = (body.nickname ?? "").trim();
  const requestId = body.request_id;
  if (!nickname || !requestId) {
    return NextResponse.json(
      { error: "nickname and request_id required" },
      { status: 400 },
    );
  }

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("code, status")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.status === "ENDED") {
    return NextResponse.json({ error: "Room has ended" }, { status: 410 });
  }

  // Case-insensitive nickname lookup so "alice" and "Alice" resolve to the same seat.
  const { data: player } = await supabaseAdmin
    .from("players")
    .select("id, nickname, left")
    .eq("room_code", code)
    .ilike("nickname", nickname)
    .maybeSingle();
  if (!player) {
    return NextResponse.json(
      { error: "No player with that nickname in this room" },
      { status: 404 },
    );
  }
  if (player.left) {
    return NextResponse.json(
      { error: "That player permanently left the room" },
      { status: 410 },
    );
  }

  const { error: uErr } = await supabaseAdmin
    .from("players")
    .update({
      pending_rejoin_request_id: requestId,
      pending_rejoin_approved: false,
    })
    .eq("id", player.id);
  if (uErr) return NextResponse.json({ error: uErr.message }, { status: 500 });

  const roster = await loadPlayerRoster(code);
  void broadcastPlayers(code, roster.players, roster.pending_rejoins);

  return NextResponse.json({
    ok: true,
    player_id: player.id,
    request_id: requestId,
  });
}
