import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";

// POST /api/rooms/:code/replay
// Host-only. RECAP → LOBBY. Wipes matchups + votes, clears champion/current pointers,
// keeps players (and their roles) and the previously selected genre so the host can
// re-tap Start with minimal fuss.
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
    .select("scene, host_token, status")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.host_token !== hostToken) {
    return NextResponse.json({ error: "Bad host token" }, { status: 403 });
  }
  if (room.status === "ENDED") {
    return NextResponse.json({ error: "Room already ended" }, { status: 409 });
  }
  if (room.scene !== "RECAP") {
    return NextResponse.json({ error: "Play Again is only available at RECAP" }, { status: 409 });
  }

  // Collect matchup IDs so we can wipe their votes explicitly — don't rely on FK cascade.
  const { data: matchupRows, error: mErr } = await supabaseAdmin
    .from("matchups")
    .select("id")
    .eq("room_code", code);
  if (mErr) return NextResponse.json({ error: mErr.message }, { status: 500 });
  const matchupIds = (matchupRows ?? []).map((m) => m.id);

  if (matchupIds.length > 0) {
    const { error: vErr } = await supabaseAdmin
      .from("votes")
      .delete()
      .in("matchup_id", matchupIds);
    if (vErr) return NextResponse.json({ error: vErr.message }, { status: 500 });
  }

  const { error: delErr } = await supabaseAdmin
    .from("matchups")
    .delete()
    .eq("room_code", code);
  if (delErr) return NextResponse.json({ error: delErr.message }, { status: 500 });

  const { error: rErr } = await supabaseAdmin
    .from("rooms")
    .update({
      scene: "LOBBY",
      previous_scene: room.scene,
      current_matchup_id: null,
      champion_player_id: null,
    })
    .eq("code", code);
  if (rErr) return NextResponse.json({ error: rErr.message }, { status: 500 });

  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);
  return NextResponse.json({ ok: true, state });
}
