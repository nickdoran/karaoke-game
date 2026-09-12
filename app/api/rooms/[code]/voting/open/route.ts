import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";

// POST /api/rooms/:code/voting/open
// Host-only. Transitions SINGING → VOTING and flips the current matchup status to VOTING.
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
    .select("scene, host_token, current_matchup_id")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.host_token !== hostToken) {
    return NextResponse.json({ error: "Bad host token" }, { status: 403 });
  }
  if (room.scene !== "SINGING") {
    return NextResponse.json({ error: "Not in SINGING" }, { status: 409 });
  }
  if (!room.current_matchup_id) {
    return NextResponse.json({ error: "No current matchup" }, { status: 409 });
  }

  const { error: mErr } = await supabaseAdmin
    .from("matchups")
    .update({ status: "VOTING" })
    .eq("id", room.current_matchup_id);
  if (mErr) return NextResponse.json({ error: mErr.message }, { status: 500 });

  const { error: rErr } = await supabaseAdmin
    .from("rooms")
    .update({
      scene: "VOTING",
      previous_scene: room.scene,
      singing_active_side: null,
    })
    .eq("code", code);
  if (rErr) return NextResponse.json({ error: rErr.message }, { status: 500 });

  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);
  return NextResponse.json({ ok: true, state });
}
