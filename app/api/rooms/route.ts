import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { generateRoomCode } from "@/lib/room-code";

// POST /api/rooms
// Creates a room, returns { code, host_token }. Host stores host_token in localStorage.
export async function POST() {
  const MAX_ATTEMPTS = 10;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const code = generateRoomCode();
    const { data, error } = await supabaseAdmin
      .from("rooms")
      .insert({ code })
      .select("code, host_token")
      .single();

    if (!error && data) {
      return NextResponse.json({ code: data.code, host_token: data.host_token });
    }
    // 23505 = unique_violation. Retry on code collision; bail on anything else.
    if (error && error.code !== "23505") {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
  }

  return NextResponse.json(
    { error: "Could not allocate a room code, please try again" },
    { status: 503 },
  );
}
