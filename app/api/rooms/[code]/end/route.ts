import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";

// POST /api/rooms/:code/end
// Header: x-host-token
// Transitions the room to scene=ENDED, status=ENDED. Phones detect this and clear their
// session so the host can spin up a fresh room without stale clients hanging around.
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
    return NextResponse.json({ ok: true, already: true });
  }

  const { error } = await supabaseAdmin
    .from("rooms")
    .update({
      scene: "ENDED",
      status: "ENDED",
      previous_scene: room.scene,
    })
    .eq("code", code);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);
  return NextResponse.json({ ok: true, state });
}
