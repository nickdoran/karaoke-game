import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers } from "@/lib/broadcast";
import { loadPlayerRoster } from "@/lib/room-state";

// POST /api/rooms/:code/presence-report
// Header: x-host-token
// Body:   { present_player_ids: string[] }
//
// Vercel is serverless so the server can't observe Realtime presence directly. The host
// client is subscribed to the room channel anyway (it's the TV — always online during
// play), so we make it the authoritative reporter for player connectivity: on every
// presence sync it posts the full set of currently-tracked player IDs and the server
// reconciles `players.connected` for the room. Host presence itself is out of scope
// here — that's Slice 5f (players report host absence, countdown starts, etc).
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
    .select("host_token")
    .eq("code", code)
    .maybeSingle();
  if (!room || room.host_token !== hostToken) {
    return NextResponse.json(
      { error: "Room not found or wrong host token" },
      { status: 404 },
    );
  }

  const body = (await req.json().catch(() => ({}))) as {
    present_player_ids?: unknown;
  };
  const rawIds = Array.isArray(body.present_player_ids) ? body.present_player_ids : [];
  const present = new Set(rawIds.filter((v): v is string => typeof v === "string"));

  // Compare against current DB values so we only write/broadcast on actual changes.
  const { data: current, error: cErr } = await supabaseAdmin
    .from("players")
    .select("id, connected, left")
    .eq("room_code", code);
  if (cErr) return NextResponse.json({ error: cErr.message }, { status: 500 });

  const toConnect: string[] = [];
  const toDisconnect: string[] = [];
  for (const p of current ?? []) {
    // Left players stay disconnected regardless of presence — they've explicitly
    // walked away. Presence can't un-leave them.
    if (p.left) continue;
    const desired = present.has(p.id);
    if (desired && !p.connected) toConnect.push(p.id);
    else if (!desired && p.connected) toDisconnect.push(p.id);
  }

  if (toConnect.length === 0 && toDisconnect.length === 0) {
    return NextResponse.json({ ok: true, changed: 0 });
  }

  if (toConnect.length > 0) {
    const { error } = await supabaseAdmin
      .from("players")
      .update({ connected: true })
      .in("id", toConnect);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  }
  if (toDisconnect.length > 0) {
    const { error } = await supabaseAdmin
      .from("players")
      .update({ connected: false })
      .in("id", toDisconnect);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const roster = await loadPlayerRoster(code);
  void broadcastPlayers(code, roster.players, roster.pending_rejoins);
  return NextResponse.json({
    ok: true,
    changed: toConnect.length + toDisconnect.length,
  });
}
