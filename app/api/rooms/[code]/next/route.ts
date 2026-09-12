import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";

// SONG_PICK gets a 2-minute timer. Server stamps the deadline; auto-forfeit on expiry ships in Slice 5.
const SONG_PICK_MS = 1.5 * 60 * 1000;

// POST /api/rooms/:code/next
// Host-only. Context-aware scene advance:
// - BRACKET_REVEAL   → MATCHUP_INTRO  (uses room.current_matchup_id from /start)
// - MATCHUP_INTRO    → SONG_PICK      (requires category set; stamps song_pick_deadline)
// - SONG_PICK        → SINGING        (host force-advance; songs revealed in scene payload)
// - REVEAL           → next PENDING matchup's MATCHUP_INTRO (or CHAMPION in Slice 4)
export async function POST(
    req: Request,
    { params }: { params: Promise<{ code: string }> },
) {
    const { code: raw } = await params;
    const code = raw.toUpperCase();
    const hostToken = req.headers.get("x-host-token");
    if (!hostToken) {
        return NextResponse.json(
            { error: "Missing host token" },
            { status: 401 },
        );
    }

    const { data: room, error: roomErr } = await supabaseAdmin
        .from("rooms")
        .select("code, scene, host_token, current_matchup_id, champion_player_id")
        .eq("code", code)
        .maybeSingle();
    if (roomErr)
        return NextResponse.json({ error: roomErr.message }, { status: 500 });
    if (!room)
        return NextResponse.json({ error: "Room not found" }, { status: 404 });
    if (room.host_token !== hostToken) {
        return NextResponse.json({ error: "Bad host token" }, { status: 403 });
    }

    if (room.scene === "BRACKET_REVEAL") {
        if (!room.current_matchup_id) {
            return NextResponse.json(
                { error: "No current matchup set" },
                { status: 409 },
            );
        }
        const { error } = await supabaseAdmin
            .from("rooms")
            .update({ scene: "MATCHUP_INTRO", previous_scene: room.scene })
            .eq("code", code);
        if (error)
            return NextResponse.json({ error: error.message }, { status: 500 });
    } else if (room.scene === "MATCHUP_INTRO") {
        if (!room.current_matchup_id) {
            return NextResponse.json(
                { error: "No current matchup" },
                { status: 409 },
            );
        }
        const { data: matchup, error: mErr } = await supabaseAdmin
            .from("matchups")
            .select("id, category")
            .eq("id", room.current_matchup_id)
            .maybeSingle();
        if (mErr)
            return NextResponse.json({ error: mErr.message }, { status: 500 });
        if (!matchup)
            return NextResponse.json(
                { error: "Matchup not found" },
                { status: 404 },
            );
        if (!matchup.category) {
            return NextResponse.json(
                { error: "Spin the wheel first" },
                { status: 409 },
            );
        }
        const deadline = new Date(Date.now() + SONG_PICK_MS).toISOString();
        const { error: uErr } = await supabaseAdmin
            .from("matchups")
            .update({ song_pick_deadline: deadline })
            .eq("id", matchup.id);
        if (uErr)
            return NextResponse.json({ error: uErr.message }, { status: 500 });
        const { error: rErr } = await supabaseAdmin
            .from("rooms")
            .update({ scene: "SONG_PICK", previous_scene: room.scene })
            .eq("code", code);
        if (rErr)
            return NextResponse.json({ error: rErr.message }, { status: 500 });
    } else if (room.scene === "SONG_PICK") {
        // Host force-advance. Missing songs are left null; Slice 5 auto-forfeits on timer expiry.
        const { error } = await supabaseAdmin
            .from("rooms")
            .update({
                scene: "SINGING",
                previous_scene: room.scene,
                singing_active_side: "A",
            })
            .eq("code", code);
        if (error)
            return NextResponse.json({ error: error.message }, { status: 500 });
    } else if (room.scene === "REVEAL") {
        // If /voting/close stamped a champion, this was the final — go to CHAMPION.
        // Otherwise pull the next PENDING matchup (byes are already CLOSED so they skip naturally).
        if (room.champion_player_id) {
            const { error } = await supabaseAdmin
                .from("rooms")
                .update({
                    scene: "CHAMPION",
                    previous_scene: room.scene,
                    current_matchup_id: null,
                })
                .eq("code", code);
            if (error)
                return NextResponse.json({ error: error.message }, { status: 500 });
        } else {
            const { data: nextMatchup, error: nErr } = await supabaseAdmin
                .from("matchups")
                .select("id")
                .eq("room_code", code)
                .eq("status", "PENDING")
                .order("round_index", { ascending: true })
                .order("slot_index", { ascending: true })
                .limit(1)
                .maybeSingle();
            if (nErr)
                return NextResponse.json({ error: nErr.message }, { status: 500 });
            if (!nextMatchup) {
                return NextResponse.json(
                    { error: "No next matchup and no champion set" },
                    { status: 409 },
                );
            }
            const { error } = await supabaseAdmin
                .from("rooms")
                .update({
                    scene: "MATCHUP_INTRO",
                    previous_scene: room.scene,
                    current_matchup_id: nextMatchup.id,
                })
                .eq("code", code);
            if (error)
                return NextResponse.json({ error: error.message }, { status: 500 });
        }
    } else if (room.scene === "CHAMPION") {
        const { error } = await supabaseAdmin
            .from("rooms")
            .update({ scene: "RECAP", previous_scene: room.scene })
            .eq("code", code);
        if (error)
            return NextResponse.json({ error: error.message }, { status: 500 });
    } else {
        return NextResponse.json(
            { error: `Cannot advance from ${room.scene}` },
            { status: 409 },
        );
    }

    const state = await loadRoomState(code);
    if (state) void broadcastScene(code, state);
    return NextResponse.json({ ok: true, state });
}
