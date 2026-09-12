import { NextResponse } from "next/server";
import { loadRoomState } from "@/lib/room-state";

// GET /api/rooms/:code/state
// Used on cold load / reconnect / phone unlock to catch up to the current scene.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code: raw } = await params;
  const code = raw.toUpperCase();
  const state = await loadRoomState(code);
  if (!state) {
    return NextResponse.json({ error: "Room not found" }, { status: 404 });
  }
  return NextResponse.json(state);
}
