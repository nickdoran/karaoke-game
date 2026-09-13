"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { getBrowserSupabase } from "@/lib/supabase-browser";
import type {
  BracketMatchup,
  BracketSummary,
  CurrentMatchupDetail,
  PlayerPublic,
  PlayerRole,
  RecapPayload,
  RoomStatePayload,
} from "@/lib/types";

// One player-session per room, keyed in localStorage. Different rooms don't collide.
type PlayerSession = {
  code: string;
  player_id: string;
  session_token: string;
  nickname: string;
  role: PlayerRole;
};

function sessionKey(code: string) {
  return `karaoke:player:${code}`;
}

function loadSession(code: string): PlayerSession | null {
  if (typeof window === "undefined") return null;
  const raw = window.localStorage.getItem(sessionKey(code));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PlayerSession;
  } catch {
    return null;
  }
}

function saveSession(s: PlayerSession) {
  window.localStorage.setItem(sessionKey(s.code), JSON.stringify(s));
}

function clearSession(code: string) {
  window.localStorage.removeItem(sessionKey(code));
}

function normalizeCode(v: string) {
  return v.replace(/[^A-Za-z]/g, "").slice(0, 4).toUpperCase();
}

export default function RoomClient() {
  const search = useSearchParams();
  const prefilledCode = normalizeCode(search.get("code") ?? "");

  const [code, setCode] = useState<string>(prefilledCode);
  const [nickname, setNickname] = useState("");
  const [role, setRole] = useState<PlayerRole>("SINGER");
  const [session, setSession] = useState<PlayerSession | null>(null);
  const [state, setState] = useState<RoomStatePayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [leaveOpen, setLeaveOpen] = useState(false);
  // Set when the join form got a "nickname taken" / "game already started" response
  // and the user hit "Ask host to let me back in". While set, we're subscribed to the
  // room channel waiting for a rejoin_approved broadcast matching this request_id.
  const [rejoinRequest, setRejoinRequest] = useState<{
    code: string;
    nickname: string;
    request_id: string;
  } | null>(null);
  // True while the user just tapped "Ask to rejoin" and the /join-request POST is
  // still in flight, so the button shows a "Sending…" label.
  const [rejoinSubmitting, setRejoinSubmitting] = useState(false);
  // Suppresses the join-form flash while we check localStorage + finish a silent rejoin.
  // Only true when a room code was in the URL — fresh visitors go straight to the join form.
  const [booting, setBooting] = useState(!!prefilledCode);
  const bootRef = useRef(false);

  // On mount: if there's a code in the URL AND a saved session for it, silently rejoin.
  useEffect(() => {
    if (bootRef.current) return;
    bootRef.current = true;
    if (!prefilledCode) {
      setBooting(false);
      return;
    }
    const existing = loadSession(prefilledCode);
    if (!existing) {
      setBooting(false);
      return;
    }
    (async () => {
      try {
        const res = await fetch(`/api/rooms/${prefilledCode}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            nickname: existing.nickname,
            role: existing.role,
            session_token: existing.session_token,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            player_id: string;
            session_token: string;
            nickname: string;
            role: PlayerRole;
            state?: RoomStatePayload;
          };
          const next = {
            code: existing.code,
            player_id: data.player_id,
            session_token: data.session_token,
            nickname: data.nickname,
            role: data.role,
          };
          saveSession(next);
          setSession(next);
          if (data.state) setState(data.state);
        } else {
          clearSession(prefilledCode);
        }
      } finally {
        setBooting(false);
      }
    })();
  }, [prefilledCode]);

  // Once joined: pull state and subscribe.
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    (async () => {
      const res = await fetch(`/api/rooms/${session.code}/state`);
      if (!res.ok || cancelled) return;
      setState((await res.json()) as RoomStatePayload);
    })();

    const supabase = getBrowserSupabase();
    const refetchState = async () => {
      const res = await fetch(`/api/rooms/${session.code}/state`);
      if (res.ok) setState((await res.json()) as RoomStatePayload);
    };
    // Presence key is player-scoped so the host can extract the player_id from either
    // the key or the metadata. Two tabs of the same player would collide on this key
    // and Realtime would merge them into one entry — fine, we still show connected.
    const channel = supabase
      .channel(`room:${session.code}`, {
        config: { presence: { key: `player-${session.player_id}` } },
      })
      .on("broadcast", { event: "players" }, ({ payload }) => {
        const p = payload as {
          players: PlayerPublic[];
          pending_rejoins?: import("@/lib/types").PendingRejoin[];
        };
        setState((prev) =>
          prev
            ? {
                ...prev,
                players: p.players,
                pending_rejoins: p.pending_rejoins ?? prev.pending_rejoins,
              }
            : prev,
        );
      })
      .on("broadcast", { event: "scene" }, ({ payload }) => {
        setState(payload as RoomStatePayload);
      })
      // song_submitted carries no text (by design); refetch state so the
      // "waiting for opponent" indicator flips to submitted.
      .on("broadcast", { event: "song_submitted" }, () => {
        void refetchState();
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          void channel.track({ role: "player", player_id: session.player_id });
        }
      });

    // If the tab wakes up, resync manually — Broadcast is fire-and-forget.
    const onVisible = async () => {
      if (document.visibilityState !== "visible") return;
      const res = await fetch(`/api/rooms/${session.code}/state`);
      if (res.ok) setState((await res.json()) as RoomStatePayload);
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      supabase.removeChannel(channel);
    };
  }, [session]);

  const doJoin = useCallback(async () => {
    setError(null);
    const cleanCode = normalizeCode(code);
    const cleanNick = nickname.trim();
    if (cleanCode.length !== 4) {
      setError("Room code must be 4 letters");
      return;
    }
    if (!cleanNick) {
      setError("Nickname required");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/rooms/${cleanCode}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nickname: cleanNick, role }),
      });
      if (!res.ok) {
        const msg = (await res.json().catch(() => ({}))).error ?? (await res.text());
        setError(msg);
        return;
      }
      const data = (await res.json()) as {
        player_id: string;
        session_token: string;
        nickname: string;
        role: PlayerRole;
        state?: RoomStatePayload;
      };
      const next: PlayerSession = {
        code: cleanCode,
        player_id: data.player_id,
        session_token: data.session_token,
        nickname: data.nickname,
        role: data.role,
      };
      saveSession(next);
      setSession(next);
      if (data.state) setState(data.state);
    } finally {
      setBusy(false);
    }
  }, [code, nickname, role]);

  const submitRejoinRequest = useCallback(async () => {
    setError(null);
    const cleanCode = normalizeCode(code);
    const cleanNick = nickname.trim();
    if (cleanCode.length !== 4 || !cleanNick) return;
    const requestId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setRejoinSubmitting(true);
    try {
      const res = await fetch(`/api/rooms/${cleanCode}/join-request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nickname: cleanNick, request_id: requestId }),
      });
      if (!res.ok) {
        setError(
          (await res.json().catch(() => ({}))).error ?? "Rejoin request failed",
        );
        return;
      }
      setRejoinRequest({ code: cleanCode, nickname: cleanNick, request_id: requestId });
    } finally {
      setRejoinSubmitting(false);
    }
  }, [code, nickname]);

  const cancelRejoinRequest = useCallback(() => {
    setRejoinRequest(null);
  }, []);

  // Waiting on host approval: subscribe to the room channel and listen for the
  // matching rejoin_approved event. On match, claim the session token over HTTPS
  // (private) and boot into the room.
  useEffect(() => {
    if (!rejoinRequest) return;
    const supabase = getBrowserSupabase();
    let cancelled = false;

    const claim = async () => {
      const res = await fetch(`/api/rooms/${rejoinRequest.code}/rejoin-claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ request_id: rejoinRequest.request_id }),
      });
      if (cancelled) return;
      if (!res.ok) {
        setError(
          (await res.json().catch(() => ({}))).error ?? "Rejoin claim failed",
        );
        return;
      }
      const data = (await res.json()) as {
        player_id: string;
        session_token: string;
        nickname: string;
        role: PlayerRole;
        state?: RoomStatePayload;
      };
      const next: PlayerSession = {
        code: rejoinRequest.code,
        player_id: data.player_id,
        session_token: data.session_token,
        nickname: data.nickname,
        role: data.role,
      };
      saveSession(next);
      setSession(next);
      if (data.state) setState(data.state);
      setRejoinRequest(null);
    };

    const channel = supabase
      .channel(`room:${rejoinRequest.code}`)
      .on("broadcast", { event: "rejoin_approved" }, ({ payload }) => {
        const p = payload as { player_id: string; request_id: string };
        if (p.request_id === rejoinRequest.request_id) void claim();
      })
      .subscribe();

    return () => {
      cancelled = true;
      supabase.removeChannel(channel);
    };
  }, [rejoinRequest]);

  const setMyRole = useCallback(
    async (nextRole: PlayerRole) => {
      if (!session) return;
      if (session.role === nextRole) return;
      // Optimistic: flip the button before the server responds so it feels instant.
      const prev = session;
      const optimistic = { ...session, role: nextRole };
      saveSession(optimistic);
      setSession(optimistic);

      const res = await fetch(`/api/rooms/${session.code}/role`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-session-token": session.session_token,
        },
        body: JSON.stringify({ role: nextRole }),
      });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { state?: RoomStatePayload };
        if (data.state) setState(data.state);
      } else {
        // Rollback and surface the error.
        saveSession(prev);
        setSession(prev);
        setError(
          (await res.json().catch(() => ({}))).error ?? "Could not change role",
        );
      }
    },
    [session],
  );

  // PERMANENT wipes the session and returns to the join form. SPECTATOR keeps the
  // session (the player stays in the room to keep voting) and updates local role so
  // the UI reflects the switch without waiting for the players broadcast.
  const leaveRoom = useCallback(
    async (mode: "PERMANENT" | "SPECTATOR") => {
      if (!session) return;
      await fetch(`/api/rooms/${session.code}/leave`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-session-token": session.session_token,
        },
        body: JSON.stringify({ mode }),
      }).catch(() => {});

      if (mode === "PERMANENT") {
        clearSession(session.code);
        setSession(null);
        setState(null);
        setCode("");
      } else {
        const next = { ...session, role: "SPECTATOR" as PlayerRole };
        saveSession(next);
        setSession(next);
      }
    },
    [session],
  );

  const returnToJoinForm = useCallback(() => {
    if (session) clearSession(session.code);
    setSession(null);
    setState(null);
    setCode("");
  }, [session]);

  // Host kicked us OR /leave deleted us server-side: our player_id is gone from the list.
  const wasKicked = !!(
    session &&
    state &&
    !state.players.some((p) => p.id === session.player_id && !p.left)
  );
  const roomEnded = !!(session && (state?.scene === "ENDED" || state?.status === "ENDED"));

  const others = useMemo(
    () =>
      (state?.players ?? []).filter((p) => !p.left && p.id !== session?.player_id),
    [state, session],
  );

  // Splash while we check localStorage + finish an auto-rejoin. Prevents the join-form flash
  // when reopening a tab that already has a session for this room.
  if (booting && !session) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-3 p-6 text-center text-white/60">
        <div className="text-sm uppercase tracking-widest">Reconnecting…</div>
      </main>
    );
  }

  // Submitted a /join-request and waiting for the host to tap Approve. The channel
  // subscription in the effect above will boot us into the room when approval fires.
  if (rejoinRequest && !session) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="text-5xl">🙋</div>
        <h1 className="text-2xl font-black">Waiting for the host…</h1>
        <p className="text-white/70">
          Asked to rejoin as{" "}
          <span className="font-bold text-white">{rejoinRequest.nickname}</span>.
          Watch the TV — the host needs to approve.
        </p>
        <button
          onClick={cancelRejoinRequest}
          className="mt-4 rounded-xl border border-white/20 px-5 py-2 text-sm text-white/70 hover:bg-white/5"
        >
          Cancel
        </button>
        {error && <p className="text-sm text-red-400">{error}</p>}
      </main>
    );
  }

  // Pre-join screen.
  if (!session) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col gap-6 p-6">
        <h1 className="mt-4 text-3xl font-black">Join the game</h1>

        <label className="flex flex-col gap-2">
          <span className="text-sm uppercase tracking-widest text-white/60">Room code</span>
          <input
            value={code}
            onChange={(e) => setCode(normalizeCode(e.target.value))}
            placeholder="ABCD"
            inputMode="text"
            autoCapitalize="characters"
            maxLength={4}
            className="rounded-xl border-2 border-white/20 bg-black/40 px-4 py-4 text-center font-mono text-4xl tracking-[0.4em] uppercase focus:border-white/60 focus:outline-none"
          />
        </label>

        <label className="flex flex-col gap-2">
          <span className="text-sm uppercase tracking-widest text-white/60">Nickname</span>
          <input
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            placeholder="You"
            maxLength={24}
            className="rounded-xl border-2 border-white/20 bg-black/40 px-4 py-3 text-xl focus:border-white/60 focus:outline-none"
          />
        </label>

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm uppercase tracking-widest text-white/60">
            I want to
          </legend>
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setRole("SINGER")}
              className={`rounded-xl border-2 px-4 py-6 text-lg font-bold ${
                role === "SINGER"
                  ? "border-white bg-white text-black"
                  : "border-white/20 bg-black/30"
              }`}
            >
              🎤 Sing
            </button>
            <button
              type="button"
              onClick={() => setRole("SPECTATOR")}
              className={`rounded-xl border-2 px-4 py-6 text-lg font-bold ${
                role === "SPECTATOR"
                  ? "border-white bg-white text-black"
                  : "border-white/20 bg-black/30"
              }`}
            >
              👀 Watch
            </button>
          </div>
        </fieldset>

        <button
          type="button"
          disabled={busy}
          onClick={doJoin}
          className="rounded-2xl bg-emerald-400 px-6 py-5 text-xl font-black text-black hover:bg-emerald-300 disabled:opacity-50"
        >
          {busy ? "Joining…" : "Join"}
        </button>

        {error && (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-red-400">{error}</p>
            {/* Nickname-taken / game-already-started errors both point at the same
                fix: ask the host to approve you back into an existing seat. */}
            {(error.toLowerCase().includes("nickname") ||
              error.toLowerCase().includes("already started")) && (
              <button
                type="button"
                disabled={rejoinSubmitting}
                onClick={submitRejoinRequest}
                className="rounded-xl border-2 border-yellow-400/60 bg-yellow-400/10 px-4 py-3 text-left font-bold text-yellow-100 hover:bg-yellow-400/20 disabled:opacity-50"
              >
                {rejoinSubmitting ? "Sending request…" : `Ask host to let me back in as ${nickname.trim() || "…"}`}
                <div className="text-xs font-normal text-yellow-100/70">
                  Use this if you were already in the room and lost your phone or cleared your browser.
                </div>
              </button>
            )}
          </div>
        )}
      </main>
    );
  }

  if (roomEnded) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-6 p-6 text-center">
        <div className="text-5xl">👋</div>
        <h1 className="text-3xl font-black">The host ended the game</h1>
        <p className="text-white/60">Thanks for playing.</p>
        <button
          onClick={returnToJoinForm}
          className="rounded-xl bg-white px-6 py-3 font-bold text-black"
        >
          Join another room
        </button>
      </main>
    );
  }

  if (wasKicked) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-6 p-6 text-center">
        <div className="text-5xl">🚪</div>
        <h1 className="text-3xl font-black">You were removed from the room</h1>
        <p className="text-white/60">
          Either you left or the host kicked you. Join back if that was a mistake.
        </p>
        <button
          onClick={returnToJoinForm}
          className="rounded-xl bg-white px-6 py-3 font-bold text-black"
        >
          Back to join
        </button>
      </main>
    );
  }

  // Post-join lobby view (Slice 1 only handles the LOBBY scene; other scenes ship later).
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col gap-6 p-6">
      <header className="flex items-center justify-between">
        <div>
          <div className="text-xs uppercase tracking-widest text-white/50">Room</div>
          <div className="font-mono text-2xl font-black tracking-[0.3em]">{session.code}</div>
        </div>
        <div className="text-right">
          <div className="text-xs uppercase tracking-widest text-white/50">You</div>
          <div className="text-lg font-bold">{session.nickname}</div>
        </div>
      </header>
      <button
        onClick={() => setLeaveOpen(true)}
        className="self-start rounded-lg border border-red-400/40 px-3 py-1.5 text-xs text-red-300 hover:bg-red-400/10"
      >
        Leave room
      </button>

      {leaveOpen && (
        <LeaveConfirm
          isSpectator={session.role === "SPECTATOR"}
          onCancel={() => setLeaveOpen(false)}
          onChoose={(mode) => {
            setLeaveOpen(false);
            void leaveRoom(mode);
          }}
        />
      )}

      {state?.scene === "LOBBY" ? (
        <>
          <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-5">
            <h2 className="mb-3 text-sm uppercase tracking-widest text-white/60">Your role</h2>
            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => setMyRole("SINGER")}
                className={`rounded-xl border-2 px-3 py-4 font-bold ${
                  session.role === "SINGER"
                    ? "border-white bg-white text-black"
                    : "border-white/20 bg-black/30"
                }`}
              >
                🎤 Sing
              </button>
              <button
                onClick={() => setMyRole("SPECTATOR")}
                className={`rounded-xl border-2 px-3 py-4 font-bold ${
                  session.role === "SPECTATOR"
                    ? "border-white bg-white text-black"
                    : "border-white/20 bg-black/30"
                }`}
              >
                👀 Watch
              </button>
            </div>
          </section>

          <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-5">
            <h2 className="mb-2 text-sm uppercase tracking-widest text-white/60">Genre</h2>
            <p className="text-lg font-bold">
              {state.selected_genre ?? "Host hasn't picked yet"}
            </p>
          </section>

          <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-5">
            <h2 className="mb-3 text-sm uppercase tracking-widest text-white/60">
              Others in the room
            </h2>
            {others.length === 0 ? (
              <p className="text-white/50">Nobody else yet.</p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {others.map((p) => (
                  <li
                    key={p.id}
                    className={`flex items-center gap-2 rounded-lg border border-white/15 bg-black/30 px-2 py-1 ${
                      p.connected ? "" : "opacity-50"
                    }`}
                  >
                    <span>{p.role === "SINGER" ? "🎤" : "👀"}</span>
                    <span className="font-semibold">{p.nickname}</span>
                    {!p.connected && <span className="text-xs text-white/40">(away)</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <p className="text-center text-sm text-white/50">
            Waiting for the host to start the game…
          </p>
        </>
      ) : state?.scene === "BRACKET_REVEAL" && state.bracket ? (
        <BracketRevealPhone
          bracket={state.bracket}
          selfId={session.player_id}
          selfRole={session.role}
        />
      ) : state &&
        (state.scene === "MATCHUP_INTRO" ||
          state.scene === "SONG_PICK" ||
          state.scene === "SINGING" ||
          state.scene === "VOTING" ||
          state.scene === "REVEAL") ? (
        <MatchupScenePhone
          state={state}
          session={session}
          onError={setError}
        />
      ) : state?.scene === "CHAMPION" ? (
        <ChampionPhone state={state} selfId={session.player_id} />
      ) : state?.scene === "RECAP" ? (
        <RecapPhone state={state} selfId={session.player_id} />
      ) : (
        <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center text-white/70">
          Scene: <span className="font-mono">{state?.scene ?? "…"}</span>
          <p className="mt-2 text-sm text-white/50">
            Phone views for later scenes ship in the next slice.
          </p>
        </div>
      )}

      {error && <p className="text-center text-sm text-red-400">{error}</p>}
    </main>
  );
}

function findMyFirstMatchup(
  bracket: BracketSummary,
  selfId: string,
): { round: number; matchup: BracketMatchup; opponent: BracketMatchup["player_a"] } | null {
  for (const round of bracket.rounds) {
    for (const m of round.matchups) {
      const isA = m.player_a?.id === selfId;
      const isB = m.player_b?.id === selfId;
      if (!isA && !isB) continue;
      const opponent = isA ? m.player_b : m.player_a;
      return { round: round.round_index, matchup: m, opponent };
    }
  }
  return null;
}

function ordinal(n: number) {
  if (n === 1) return "1st";
  if (n === 2) return "2nd";
  if (n === 3) return "3rd";
  return `${n}th`;
}

function BracketRevealPhone({
  bracket,
  selfId,
  selfRole,
}: {
  bracket: BracketSummary;
  selfId: string;
  selfRole: PlayerRole;
}) {
  if (selfRole === "SPECTATOR") {
    return (
      <div className="flex flex-col gap-4">
        <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center">
          <div className="text-4xl">👀</div>
          <div className="mt-2 text-xl font-black">You're watching</div>
          <p className="mt-2 text-sm text-white/60">
            You'll get to vote on every matchup. Loud reactions encouraged.
          </p>
        </section>
        <MiniBracket bracket={bracket} selfId={selfId} />
      </div>
    );
  }

  const mine = findMyFirstMatchup(bracket, selfId);

  if (!mine) {
    return (
      <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center text-white/70">
        You're not in this bracket.
      </div>
    );
  }

  const isBye = mine.round === 0 && mine.matchup.decided_by === "BYE";
  const roundLabel = isBye
    ? `You get a bye in round 1 — first sing in the ${ordinal(2)} round.`
    : `You're up in round ${mine.round + 1}${
        mine.opponent ? ` vs ${mine.opponent.nickname}` : ""
      }.`;

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-2xl border-2 border-emerald-400/40 bg-emerald-400/10 p-6 text-center">
        <div className="text-4xl">🎤</div>
        <div className="mt-2 text-xl font-black">You're in!</div>
        <p className="mt-2 text-white/80">{roundLabel}</p>
      </section>
      <MiniBracket bracket={bracket} selfId={selfId} />
    </div>
  );
}

function MiniBracket({ bracket, selfId }: { bracket: BracketSummary; selfId: string }) {
  return (
    <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-4">
      <h2 className="mb-3 text-xs uppercase tracking-widest text-white/60">The bracket</h2>
      <div className="flex flex-col gap-3">
        {bracket.rounds.map((round) => (
          <div key={round.round_index}>
            <div className="mb-1 text-[10px] uppercase tracking-widest text-white/40">
              Round {round.round_index + 1}
            </div>
            <div className="flex flex-col gap-1.5">
              {round.matchups.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center gap-2 rounded-md border border-white/10 bg-black/30 px-2 py-1 text-sm"
                >
                  <span className={m.player_a?.id === selfId ? "font-bold text-emerald-300" : ""}>
                    {m.player_a?.nickname ?? "—"}
                  </span>
                  <span className="text-white/40">vs</span>
                  <span className={m.player_b?.id === selfId ? "font-bold text-emerald-300" : ""}>
                    {m.player_b?.nickname ?? (m.decided_by === "BYE" ? "bye" : "—")}
                  </span>
                  {m.decided_by === "BYE" && (
                    <span className="ml-auto text-[10px] uppercase text-white/40">bye</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function MatchupScenePhone({
  state,
  session,
  onError,
}: {
  state: RoomStatePayload;
  session: PlayerSession;
  onError: (msg: string | null) => void;
}) {
  const m = state.current_matchup;
  if (!m) {
    return (
      <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center text-white/70">
        Waiting for matchup data…
      </div>
    );
  }

  const isA = m.player_a?.id === session.player_id;
  const isB = m.player_b?.id === session.player_id;
  const isCompetitor = isA || isB;
  const opponent = isA ? m.player_b : isB ? m.player_a : null;
  const mySide: "A" | "B" | null = isA ? "A" : isB ? "B" : null;

  return (
    <div className="flex flex-col gap-4">
      <MatchupBadge state={state} matchup={m} />
      {state.scene === "MATCHUP_INTRO" && (
        <MatchupIntroPhone matchup={m} isCompetitor={isCompetitor} opponent={opponent} />
      )}
      {state.scene === "SONG_PICK" && (
        <SongPickPhone
          matchup={m}
          session={session}
          onError={onError}
          mySide={mySide}
          genre={state.selected_genre}
        />
      )}
      {state.scene === "SINGING" && (
        <SingingPhone
          matchup={m}
          isCompetitor={isCompetitor}
          mySide={mySide}
          activeSide={state.singing_active_side ?? "A"}
        />
      )}
      {state.scene === "VOTING" && (
        <VotingPhone
          matchup={m}
          session={session}
          onError={onError}
          isCompetitor={isCompetitor}
        />
      )}
      {state.scene === "REVEAL" && (
        <RevealPhone matchup={m} selfId={session.player_id} />
      )}
    </div>
  );
}

function MatchupBadge({
  state,
  matchup,
}: {
  state: RoomStatePayload;
  matchup: CurrentMatchupDetail;
}) {
  const totalRounds = state.bracket?.rounds.length ?? 0;
  const fromEnd = totalRounds - 1 - matchup.round_index;
  const roundLabel =
    fromEnd === 0
      ? "Final"
      : fromEnd === 1
        ? "Semifinal"
        : `Round ${matchup.round_index + 1}`;
  return (
    <div className="flex items-center justify-between text-xs uppercase tracking-widest text-white/60">
      <span>{roundLabel}</span>
      <span>
        {state.selected_genre ?? "—"}
        {matchup.category ? ` · ${matchup.category}` : ""}
      </span>
    </div>
  );
}

function MatchupIntroPhone({
  matchup,
  isCompetitor,
  opponent,
}: {
  matchup: CurrentMatchupDetail;
  isCompetitor: boolean;
  opponent: { id: string; nickname: string } | null;
}) {
  if (isCompetitor) {
    return (
      <section className="rounded-2xl border-2 border-emerald-400/40 bg-emerald-400/10 p-6 text-center">
        <div className="text-4xl">🎤</div>
        <div className="mt-2 text-xl font-black">You're up!</div>
        {opponent && (
          <p className="mt-1 text-white/80">
            vs <span className="font-bold">{opponent.nickname}</span>
          </p>
        )}
        <div className="mt-4 text-sm uppercase tracking-widest text-white/50">Category</div>
        <div className="mt-1 text-3xl font-black">
          {matchup.category ?? "spinning…"}
        </div>
      </section>
    );
  }
  return (
    <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center">
      <div className="text-4xl">👀</div>
      <div className="mt-2 text-xl font-black">
        {matchup.player_a?.nickname ?? "—"} vs {matchup.player_b?.nickname ?? "—"}
      </div>
      <div className="mt-4 text-sm uppercase tracking-widest text-white/50">Category</div>
      <div className="mt-1 text-3xl font-black">
        {matchup.category ?? "spinning…"}
      </div>
    </section>
  );
}

function SongPickPhone({
  matchup,
  session,
  onError,
  mySide,
  genre,
}: {
  matchup: CurrentMatchupDetail;
  session: PlayerSession;
  onError: (msg: string | null) => void;
  mySide: "A" | "B" | null;
  genre: string | null;
}) {
  const remaining = useDeadlinePhone(matchup.song_pick_deadline);
  const [song, setSong] = useState("");
  const [busy, setBusy] = useState(false);
  const alreadySubmitted =
    mySide === "A" ? matchup.player_a_submitted : mySide === "B" ? matchup.player_b_submitted : false;
  const opponentSubmitted =
    mySide === "A" ? matchup.player_b_submitted : mySide === "B" ? matchup.player_a_submitted : false;

  const submit = useCallback(async () => {
    const trimmed = song.trim();
    if (!trimmed) return;
    setBusy(true);
    onError(null);
    try {
      const res = await fetch(`/api/rooms/${session.code}/song`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-session-token": session.session_token,
        },
        body: JSON.stringify({ song: trimmed }),
      });
      if (!res.ok) {
        onError((await res.json().catch(() => ({}))).error ?? "Could not submit");
      }
    } finally {
      setBusy(false);
    }
  }, [song, session, onError]);

  if (!mySide) {
    return (
      <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center">
        <div className="text-4xl">⏳</div>
        <div className="mt-2 text-xl font-black">Song pick</div>
        <p className="mt-2 text-white/70">
          {matchup.player_a?.nickname ?? "—"} and {matchup.player_b?.nickname ?? "—"} are picking
          their songs.
        </p>
        {remaining !== null && (
          <div className="mt-3 font-mono text-2xl">{formatSecondsPhone(remaining)}</div>
        )}
      </section>
    );
  }

  if (alreadySubmitted) {
    return (
      <section className="rounded-2xl border-2 border-emerald-400/40 bg-emerald-400/10 p-6 text-center">
        <div className="text-4xl">✅</div>
        <div className="mt-2 text-xl font-black">Song locked in</div>
        <p className="mt-2 text-white/80">
          {opponentSubmitted ? "Both in — waiting for the host." : "Waiting for opponent…"}
        </p>
        {remaining !== null && (
          <div className="mt-3 font-mono text-2xl">{formatSecondsPhone(remaining)}</div>
        )}
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-4">
      <div className="rounded-2xl border-2 border-emerald-400/40 bg-emerald-400/10 p-5 text-center">
        <div className="text-sm uppercase tracking-widest text-white/70">Pick your song</div>
        <div className="mt-1 text-xl font-black">
          {genre ?? "—"} · {matchup.category ?? "—"}
        </div>
        {remaining !== null && (
          <div
            className={`mt-2 font-mono text-3xl font-black ${
              remaining < 15_000 ? "text-red-300" : "text-white/90"
            }`}
          >
            {formatSecondsPhone(remaining)}
          </div>
        )}
      </div>
      <input
        value={song}
        onChange={(e) => setSong(e.target.value)}
        placeholder="Song title (and artist optional)"
        maxLength={120}
        className="rounded-xl border-2 border-white/20 bg-black/40 px-4 py-4 text-lg focus:border-white/60 focus:outline-none"
      />
      <button
        onClick={submit}
        disabled={busy || !song.trim()}
        className="rounded-2xl bg-emerald-400 px-6 py-5 text-xl font-black text-black hover:bg-emerald-300 disabled:opacity-50"
      >
        {busy ? "Submitting…" : "Submit song"}
      </button>
    </section>
  );
}

function SingingPhone({
  matchup,
  isCompetitor,
  mySide,
  activeSide,
}: {
  matchup: CurrentMatchupDetail;
  isCompetitor: boolean;
  mySide: "A" | "B" | null;
  activeSide: "A" | "B";
}) {
  if (isCompetitor) {
    const mySong = mySide === "A" ? matchup.player_a_song : matchup.player_b_song;
    const activeName =
      activeSide === "A"
        ? matchup.player_a?.nickname ?? null
        : matchup.player_b?.nickname ?? null;
    const iAmUp = mySide === activeSide;

    if (iAmUp) {
      return (
        <section className="rounded-2xl border-2 border-emerald-400/40 bg-emerald-400/10 p-6 text-center">
          <div className="text-4xl">🎤</div>
          <div className="mt-2 text-xl font-black">You're up — sing!</div>
          <p className="mt-2 text-white/80">Your song:</p>
          <div className="mt-1 text-lg font-bold">{mySong ?? "(no song submitted)"}</div>
        </section>
      );
    }

    return (
      <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center">
        <div className="text-4xl">⏳</div>
        <div className="mt-2 text-xl font-black">Wait your turn</div>
        <p className="mt-2 text-white/70">
          <span className="font-bold">{activeName ?? "The other singer"}</span> is up right now.
        </p>
        <p className="mt-3 text-sm text-white/60">Your song:</p>
        <div className="text-base font-bold">{mySong ?? "(no song submitted)"}</div>
      </section>
    );
  }

  const activeName =
    activeSide === "A"
      ? matchup.player_a?.nickname ?? null
      : matchup.player_b?.nickname ?? null;
  const activeSong =
    activeSide === "A" ? matchup.player_a_song : matchup.player_b_song;
  return (
    <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center">
      <div className="text-4xl">🔊</div>
      <div className="mt-2 text-xl font-black">Now singing</div>
      <div className="mt-2 text-2xl font-black">{activeName ?? "—"}</div>
      <div className="mt-1 text-white/70">🎵 {activeSong ?? "—"}</div>
    </section>
  );
}

function VotingPhone({
  matchup,
  session,
  onError,
  isCompetitor,
}: {
  matchup: CurrentMatchupDetail;
  session: PlayerSession;
  onError: (msg: string | null) => void;
  isCompetitor: boolean;
}) {
  // Two-step vote: pick a side (pending), then submit to lock it in. Once locked (or if
  // the server tells us we already voted on refresh), we surface the locked choice and
  // hide the buttons. Reset when the matchup id changes so the next round starts fresh.
  const [pending, setPending] = useState<"A" | "B" | null>(null);
  const [locked, setLocked] = useState<"A" | "B" | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPending(null);
    setLocked(null);
  }, [matchup.id]);

  const submit = useCallback(async () => {
    if (!pending || locked) return;
    setBusy(true);
    onError(null);
    const res = await fetch(`/api/rooms/${session.code}/vote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-token": session.session_token,
      },
      body: JSON.stringify({ choice: pending }),
    });
    setBusy(false);
    const data = (await res.json().catch(() => ({}))) as {
      choice?: "A" | "B";
      error?: string;
    };
    if (res.ok) {
      setLocked(data.choice ?? pending);
    } else if (res.status === 409 && data.choice) {
      // Already voted on a prior tab/refresh — server tells us which side.
      setLocked(data.choice);
    } else {
      onError(data.error ?? "Vote failed");
    }
  }, [pending, locked, session, onError]);

  if (isCompetitor) {
    return (
      <section className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center">
        <div className="text-4xl">🗳️</div>
        <div className="mt-2 text-xl font-black">Voting is happening</div>
        <p className="mt-2 text-white/70">
          The audience is picking a winner. Competitors don't vote in their own matchup.
        </p>
      </section>
    );
  }

  if (locked) {
    const name =
      locked === "A"
        ? matchup.player_a?.nickname ?? "Side A"
        : matchup.player_b?.nickname ?? "Side B";
    return (
      <section className="rounded-2xl border-2 border-emerald-400/60 bg-emerald-400/10 p-6 text-center">
        <div className="text-4xl">🔒</div>
        <div className="mt-2 text-xl font-black">Vote locked in</div>
        <p className="mt-2 text-white/80">
          You voted for <span className="font-bold">{name}</span>.
        </p>
        <p className="mt-3 text-xs text-white/50">
          Waiting for the rest of the audience…
        </p>
      </section>
    );
  }

  const optionButton = (
    side: "A" | "B",
    nickname: string | null,
    song: string | null,
  ) => {
    const selected = pending === side;
    return (
      <button
        key={side}
        type="button"
        onClick={() => setPending(side)}
        disabled={busy}
        className={`flex flex-col gap-1 rounded-2xl border-2 p-5 text-left transition ${
          selected
            ? "border-emerald-400 bg-emerald-400/20"
            : "border-white/20 bg-white/5 hover:border-white/40"
        }`}
      >
        <div className="text-2xl font-black">{nickname ?? "—"}</div>
        <div className="text-sm text-white/70">{song ?? "—"}</div>
      </button>
    );
  };

  return (
    <section className="flex flex-col gap-3">
      <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-4 text-center">
        <div className="text-sm uppercase tracking-widest text-white/60">Pick your winner</div>
        <div className="mt-1 text-xs text-white/50">
          Tap a side, then hit Submit. Locks in — no take-backs.
        </div>
      </div>
      {optionButton("A", matchup.player_a?.nickname ?? null, matchup.player_a_song)}
      {optionButton("B", matchup.player_b?.nickname ?? null, matchup.player_b_song)}
      <button
        type="button"
        onClick={submit}
        disabled={!pending || busy}
        className="rounded-2xl bg-emerald-400 px-6 py-5 text-xl font-black text-black hover:bg-emerald-300 disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-white/40"
      >
        {busy ? "Submitting…" : pending ? "Submit vote" : "Pick a side first"}
      </button>
    </section>
  );
}

function RevealPhone({
  matchup,
  selfId,
}: {
  matchup: CurrentMatchupDetail;
  selfId: string;
}) {
  const counts = matchup.vote_counts ?? { a: 0, b: 0 };
  const winnerIsA = matchup.winner_id && matchup.winner_id === matchup.player_a?.id;
  const winnerIsB = matchup.winner_id && matchup.winner_id === matchup.player_b?.id;
  const iWon = matchup.winner_id === selfId;
  const iLost =
    (matchup.player_a?.id === selfId || matchup.player_b?.id === selfId) && !iWon;
  const badge =
    matchup.decided_by === "COIN_FLIP"
      ? "🪙 Coin flip"
      : matchup.decided_by === "VOTE"
        ? "🗳 By vote"
        : matchup.decided_by ?? "";

  return (
    <section className="flex flex-col gap-3">
      <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-4 text-center">
        <div className="text-sm uppercase tracking-widest text-white/60">Reveal</div>
        <div className="mt-1 text-white/70">{badge}</div>
      </div>
      {iWon && (
        <div className="rounded-2xl border-2 border-emerald-400/60 bg-emerald-400/10 p-4 text-center">
          <div className="text-3xl">🏆</div>
          <div className="text-lg font-black">You won that one</div>
        </div>
      )}
      {iLost && (
        <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-4 text-center text-white/70">
          Nice run — you can vote in the rest.
        </div>
      )}
      <RevealSide
        side="A"
        nickname={matchup.player_a?.nickname ?? null}
        song={matchup.player_a_song}
        votes={counts.a}
        isWinner={!!winnerIsA}
      />
      <RevealSide
        side="B"
        nickname={matchup.player_b?.nickname ?? null}
        song={matchup.player_b_song}
        votes={counts.b}
        isWinner={!!winnerIsB}
      />
    </section>
  );
}

function RevealSide({
  side,
  nickname,
  song,
  votes,
  isWinner,
}: {
  side: "A" | "B";
  nickname: string | null;
  song: string | null;
  votes: number;
  isWinner: boolean;
}) {
  const border = isWinner
    ? "border-emerald-400/70 bg-emerald-400/10"
    : "border-white/15 bg-black/30 opacity-70";
  return (
    <div className={`rounded-2xl border-2 p-4 ${border}`}>
      <div className="flex items-baseline justify-between">
        <div className="text-xs uppercase tracking-widest text-white/50">Side {side}</div>
        {isWinner && <div className="text-xs font-black text-emerald-300">WINNER</div>}
      </div>
      <div className="mt-1 text-2xl font-black">{nickname ?? "—"}</div>
      <div className="text-sm text-white/70">{song ?? "—"}</div>
      <div className="mt-2 text-xl font-black">
        {votes} <span className="text-xs font-normal text-white/50">votes</span>
      </div>
    </div>
  );
}

function useDeadlinePhone(deadline: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [deadline]);
  if (!deadline) return null;
  return Math.max(0, new Date(deadline).getTime() - now);
}

function formatSecondsPhone(ms: number) {
  const s = Math.ceil(ms / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

function ChampionPhone({ state, selfId }: { state: RoomStatePayload; selfId: string }) {
  const champion = state.players.find((p) => p.id === state.champion_player_id);
  const iAmChampion = state.champion_player_id === selfId;
  return (
    <section className="flex flex-col items-center gap-4 rounded-2xl border-2 border-emerald-400/50 bg-emerald-400/10 p-8 text-center">
      <div className="text-6xl">🏆</div>
      {iAmChampion ? (
        <>
          <div className="text-3xl font-black">You won it all!</div>
          <p className="text-white/80">Take a bow — the recap's about to run on the big screen.</p>
        </>
      ) : (
        <>
          <div className="text-sm uppercase tracking-widest text-white/60">Champion</div>
          <div className="text-4xl font-black">{champion?.nickname ?? "—"}</div>
          <p className="text-white/70">Watch the recap on the big screen.</p>
        </>
      )}
    </section>
  );
}

function RecapPhone({ state, selfId }: { state: RoomStatePayload; selfId: string }) {
  const recap = state.recap;
  const champion = state.players.find((p) => p.id === state.champion_player_id);

  const rounds = useMemo(() => {
    if (!recap) return [];
    const map = new Map<number, RecapPayload["matchups"]>();
    for (const m of recap.matchups) {
      const arr = map.get(m.round_index) ?? [];
      arr.push(m);
      map.set(m.round_index, arr);
    }
    return [...map.entries()]
      .sort(([a], [b]) => a - b)
      .map(([round_index, matchups]) => ({
        round_index,
        matchups: matchups.sort((a, b) => a.slot_index - b.slot_index),
      }));
  }, [recap]);

  if (!recap) {
    return (
      <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-6 text-center text-white/70">
        Recap loading…
      </div>
    );
  }

  return (
    <section className="flex flex-col gap-3">
      <div className="rounded-2xl border-2 border-emerald-400/50 bg-emerald-400/10 p-4 text-center">
        <div className="text-3xl">🏆</div>
        <div className="text-xs uppercase tracking-widest text-white/60">Champion</div>
        <div className="text-2xl font-black">{champion?.nickname ?? "—"}</div>
      </div>

      <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-3">
        <div className="mb-2 text-xs uppercase tracking-widest text-white/60">Recap</div>
        <div className="flex flex-col gap-3">
          {rounds.map(({ round_index, matchups }) => (
            <div key={round_index}>
              <div className="mb-1 text-[10px] uppercase tracking-widest text-white/40">
                Round {round_index + 1}
              </div>
              <div className="flex flex-col gap-1.5">
                {matchups.map((m) => (
                  <RecapPhoneMatchup key={m.id} matchup={m} selfId={selfId} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {recap.spectators.length > 0 && (
        <div className="rounded-2xl border-2 border-white/15 bg-white/5 p-3">
          <div className="text-xs uppercase tracking-widest text-white/60">Watching</div>
          <ul className="mt-2 flex flex-wrap gap-1.5 text-sm">
            {recap.spectators.map((s) => (
              <li
                key={s.id}
                className="rounded-lg border border-white/15 bg-black/30 px-2 py-1"
              >
                👀 {s.nickname}
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-center text-xs text-white/50">
        Host will Play Again or End from the big screen.
      </p>
    </section>
  );
}

function RecapPhoneMatchup({
  matchup,
  selfId,
}: {
  matchup: RecapPayload["matchups"][number];
  selfId: string;
}) {
  const isBye = matchup.decided_by === "BYE";
  const decidedBadge =
    matchup.decided_by === "COIN_FLIP"
      ? "🪙"
      : matchup.decided_by === "FORFEIT"
        ? "⚠️"
        : null;

  const side = (
    label: "A" | "B",
    ref: { id: string; nickname: string } | null,
    song: string | null,
    votes: number,
  ) => {
    const isWinner = !!(matchup.winner_id && ref && matchup.winner_id === ref.id);
    const isSelf = !!(ref && ref.id === selfId);
    return (
      <div
        className={`flex items-baseline justify-between gap-2 rounded-md border px-2 py-1 text-sm ${
          isWinner
            ? "border-emerald-400/50 bg-emerald-400/10"
            : ref
              ? "border-white/10 bg-black/30 opacity-70"
              : "border-dashed border-white/10 text-white/40"
        }`}
      >
        <span className="min-w-0 truncate">
          <span className={`font-bold ${isSelf ? "text-emerald-300" : ""}`}>
            {ref ? ref.nickname : isBye && label === "B" ? "bye" : "—"}
          </span>
          {song && <span className="ml-1 text-white/60">· {song}</span>}
        </span>
        {ref && !isBye && (
          <span className="whitespace-nowrap text-xs text-white/60">
            <span className="font-mono">{votes}</span> {votes === 1 ? "vote" : "votes"}
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-1 rounded-lg border border-white/10 bg-white/5 p-1.5">
      {matchup.category && (
        <div className="flex items-baseline justify-between px-1 text-[10px] uppercase tracking-widest text-white/40">
          <span>{matchup.category}</span>
          {decidedBadge && <span>{decidedBadge}</span>}
        </div>
      )}
      {side("A", matchup.player_a, matchup.player_a_song, matchup.vote_counts.a)}
      {side("B", matchup.player_b, matchup.player_b_song, matchup.vote_counts.b)}
    </div>
  );
}

function LeaveConfirm({
  isSpectator,
  onCancel,
  onChoose,
}: {
  isSpectator: boolean;
  onCancel: () => void;
  onChoose: (mode: "PERMANENT" | "SPECTATOR") => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-md rounded-2xl border-2 border-white/15 bg-neutral-950 p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-xl font-black">Leave the room?</h2>
        <p className="mt-1 text-sm text-white/60">
          {isSpectator
            ? "You're watching. Leaving will remove you from the room."
            : "You can leave for good, or just switch to watching so you still get to vote."}
        </p>

        <div className="mt-5 flex flex-col gap-2">
          {!isSpectator && (
            <button
              onClick={() => onChoose("SPECTATOR")}
              className="rounded-xl border-2 border-yellow-400/60 bg-yellow-400/10 px-4 py-3 text-left font-bold text-yellow-200 hover:bg-yellow-400/20"
            >
              👀 Switch to watching
              <div className="text-xs font-normal text-yellow-200/70">
                Stay in the room, keep voting, drop out of the bracket.
              </div>
            </button>
          )}
          <button
            onClick={() => onChoose("PERMANENT")}
            className="rounded-xl border-2 border-red-400/60 bg-red-400/10 px-4 py-3 text-left font-bold text-red-200 hover:bg-red-400/20"
          >
            🚪 Leave permanently
            <div className="text-xs font-normal text-red-200/70">
              Fully out — no more voting, no more bracket.
            </div>
          </button>
          <button
            onClick={onCancel}
            className="mt-1 rounded-xl border border-white/20 px-4 py-2 text-sm text-white/70 hover:bg-white/5"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
