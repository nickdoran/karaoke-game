"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { getBrowserSupabase } from "@/lib/supabase-browser";
import type {
  BracketSummary,
  CurrentMatchupDetail,
  PendingRejoin,
  PlayerPublic,
  RecapPayload,
  RoomStatePayload,
} from "@/lib/types";

const GENRES = ["Pop", "Hip Hop", "Rock", "Country", "R&B", "Musicals", "Anything"];

type HostSession = { code: string; host_token: string };

function loadSession(): HostSession | null {
  if (typeof window === "undefined") return null;
  const raw = window.localStorage.getItem("karaoke:host");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as HostSession;
  } catch {
    return null;
  }
}

function saveSession(s: HostSession) {
  window.localStorage.setItem("karaoke:host", JSON.stringify(s));
}

function clearSession() {
  window.localStorage.removeItem("karaoke:host");
}

export default function HostPage() {
  const [session, setSession] = useState<HostSession | null>(null);
  const [state, setState] = useState<RoomStatePayload | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bootRef = useRef(false);

  // Tracks the last genre the user locally clicked but the server hasn't confirmed yet.
  // Any incoming state (broadcast or POST response) whose selected_genre doesn't match
  // this is stale — we keep the local value instead of letting it flip back.
  const pendingGenreRef = useRef<string | null | undefined>(undefined);

  const applyServerState = useCallback((incoming: RoomStatePayload) => {
    setState((prev) => {
      if (!prev) return incoming;
      const pending = pendingGenreRef.current;
      if (pending !== undefined) {
        if (incoming.selected_genre !== pending) {
          return { ...incoming, selected_genre: prev.selected_genre };
        }
        pendingGenreRef.current = undefined;
      }
      return incoming;
    });
  }, []);

  const ensureRoom = useCallback(async () => {
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/rooms", { method: "POST" });
      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as HostSession;
      saveSession(data);
      setSession(data);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCreating(false);
    }
  }, []);

  useEffect(() => {
    if (bootRef.current) return;
    bootRef.current = true;
    (async () => {
      const existing = loadSession();
      if (existing) {
        const res = await fetch(`/api/rooms/${existing.code}/state`);
        if (res.ok) {
          setSession(existing);
          setState((await res.json()) as RoomStatePayload);
          return;
        }
        clearSession();
      }
      await ensureRoom();
    })();
  }, [ensureRoom]);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/rooms/${session.code}/state`);
        if (cancelled) return;
        if (!res.ok) {
          setError(`Couldn't load room state (HTTP ${res.status}). Try refresh.`);
          return;
        }
        setState((await res.json()) as RoomStatePayload);
      } catch (e) {
        if (!cancelled) setError(`Network error: ${(e as Error).message}`);
      }
    })();

    const supabase = getBrowserSupabase();
    const refetchState = async () => {
      try {
        const res = await fetch(`/api/rooms/${session.code}/state`);
        if (!res.ok || cancelled) return;
        applyServerState((await res.json()) as RoomStatePayload);
      } catch {
        // Best-effort refresh on broadcast; the next scene event will retry.
      }
    };
    // Presence-report debounce: presence sync fires on every join/leave; batching a
    // short window collapses bursts (e.g. two players joining at once) into one POST.
    let presenceTimer: ReturnType<typeof setTimeout> | null = null;
    const reportPresence = () => {
      if (cancelled) return;
      const state = channel.presenceState() as Record<
        string,
        Array<{ role?: string; player_id?: string }>
      >;
      const presentPlayerIds: string[] = [];
      for (const key of Object.keys(state)) {
        const entries = state[key] ?? [];
        for (const meta of entries) {
          if (meta.role === "player" && typeof meta.player_id === "string") {
            presentPlayerIds.push(meta.player_id);
            break; // one entry per key is enough
          }
        }
      }
      void fetch(`/api/rooms/${session.code}/presence-report`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-host-token": session.host_token,
        },
        body: JSON.stringify({ present_player_ids: presentPlayerIds }),
      }).catch(() => {});
    };
    const schedulePresenceReport = () => {
      if (presenceTimer) clearTimeout(presenceTimer);
      presenceTimer = setTimeout(reportPresence, 250);
    };

    const channel = supabase
      .channel(`room:${session.code}`, {
        config: { presence: { key: "host" } },
      })
      .on("broadcast", { event: "players" }, ({ payload }) => {
        const p = payload as {
          players: PlayerPublic[];
          pending_rejoins?: PendingRejoin[];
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
        applyServerState(payload as RoomStatePayload);
      })
      // song_submitted carries no text (by design) — refetch so the submitted indicator
      // on the host TV flips live instead of waiting for the next scene transition.
      .on("broadcast", { event: "song_submitted" }, () => {
        void refetchState();
      })
      // vote_cast fires on every vote upsert; payload has no per-side info. Refetch so the
      // running "N cast" counter ticks live during VOTING.
      .on("broadcast", { event: "vote_cast" }, () => {
        void refetchState();
      })
      .on("presence", { event: "sync" }, schedulePresenceReport)
      .on("presence", { event: "join" }, schedulePresenceReport)
      .on("presence", { event: "leave" }, schedulePresenceReport)
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          void channel.track({ role: "host" });
        }
      });

    return () => {
      cancelled = true;
      if (presenceTimer) clearTimeout(presenceTimer);
      supabase.removeChannel(channel);
    };
  }, [session, applyServerState]);

  const endAndNewRoom = useCallback(async () => {
    if (!confirm("End this room for everyone and start a new one?")) return;
    if (session) {
      // Best-effort — even if this 401s, we still wipe local session and reload.
      await fetch(`/api/rooms/${session.code}/end`, {
        method: "POST",
        headers: { "x-host-token": session.host_token },
      }).catch(() => {});
    }
    clearSession();
    location.reload();
  }, [session]);

  const kickPlayer = useCallback(
    async (playerId: string) => {
      if (!session) return;
      const res = await fetch(`/api/rooms/${session.code}/kick`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-host-token": session.host_token },
        body: JSON.stringify({ player_id: playerId }),
      });
      if (!res.ok) setError((await res.json().catch(() => ({}))).error ?? "Kick failed");
    },
    [session],
  );

  if (creating || !session || !state) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-6 p-8">
        <div className="text-2xl text-white/70">
          {error ? `Error: ${error}` : "Setting up your room…"}
        </div>
        <button
          onClick={() => {
            clearSession();
            location.reload();
          }}
          className="rounded-lg border border-white/30 px-4 py-2 text-sm text-white/70 hover:bg-white/10"
        >
          Reset &amp; retry
        </button>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-6xl flex-col gap-6 p-8">
      <HostHeader code={session.code} scene={state.scene} onEndAndNew={endAndNewRoom} />

      {state.pending_rejoins.length > 0 && (
        <RejoinRequestsPanel
          pending={state.pending_rejoins}
          session={session}
          onError={setError}
        />
      )}

      {state.scene === "LOBBY" ? (
        <LobbyView
          state={state}
          session={session}
          onError={setError}
          onState={setState}
          onServerState={applyServerState}
          pendingGenreRef={pendingGenreRef}
          onKick={kickPlayer}
        />
      ) : state.scene === "BRACKET_REVEAL" ? (
        <BracketRevealView state={state} session={session} onError={setError} />
      ) : state.scene === "MATCHUP_INTRO" ||
        state.scene === "SONG_PICK" ||
        state.scene === "SINGING" ||
        state.scene === "VOTING" ||
        state.scene === "REVEAL" ? (
        <MatchupSceneView state={state} session={session} onError={setError} />
      ) : state.scene === "CHAMPION" ? (
        <ChampionView state={state} session={session} onError={setError} />
      ) : state.scene === "RECAP" ? (
        <RecapView state={state} session={session} onError={setError} />
      ) : state.scene === "ENDED" ? (
        <EndedView />
      ) : (
        <ScenePlaceholder scene={state.scene} />
      )}

      {error && <p className="text-sm text-red-400">Error: {error}</p>}
    </main>
  );
}

function HostHeader({
  code,
  scene,
  onEndAndNew,
}: {
  code: string;
  scene: string;
  onEndAndNew: () => void;
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-6">
      <div>
        <h1 className="text-3xl font-black tracking-tight">Karaoke Bracket</h1>
        <p className="text-white/60">
          Room <span className="font-mono">{code}</span> · {scene}
        </p>
      </div>
      <button
        onClick={onEndAndNew}
        className="rounded-lg border border-red-400/40 px-3 py-2 text-sm text-red-300 hover:bg-red-400/10"
      >
        End &amp; new room
      </button>
    </header>
  );
}

function LobbyView({
  state,
  session,
  onError,
  onState,
  onServerState,
  pendingGenreRef,
  onKick,
}: {
  state: RoomStatePayload;
  session: HostSession;
  onError: (msg: string | null) => void;
  onState: (s: RoomStatePayload) => void;
  onServerState: (s: RoomStatePayload) => void;
  pendingGenreRef: React.MutableRefObject<string | null | undefined>;
  onKick: (playerId: string) => void;
}) {
  const [starting, setStarting] = useState(false);

  const setGenre = useCallback(
    async (genre: string) => {
      if (state.selected_genre === genre) return;
      const before = state.selected_genre;
      // Mark this as our latest local intent BEFORE any await, so any responses/broadcasts
      // that arrive from older POSTs get filtered by applyServerState.
      pendingGenreRef.current = genre;
      onState({ ...state, selected_genre: genre });

      const res = await fetch(`/api/rooms/${session.code}/genre`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-host-token": session.host_token },
        body: JSON.stringify({ genre }),
      });
      if (!res.ok) {
        // Only rollback if the user hasn't since clicked something else.
        if (pendingGenreRef.current === genre) {
          pendingGenreRef.current = before ?? null;
          onState({ ...state, selected_genre: before });
        }
        onError(await res.text());
        return;
      }
      // Don't apply state.selected_genre from this response — our optimistic value is
      // authoritative for the actor. The corresponding broadcast will clear the pending
      // ref via applyServerState once server + client agree.
    },
    [state, session, onError, onState, pendingGenreRef],
  );

  const start = useCallback(async () => {
    setStarting(true);
    onError(null);
    try {
      const res = await fetch(`/api/rooms/${session.code}/start`, {
        method: "POST",
        headers: { "x-host-token": session.host_token },
      });
      if (!res.ok) {
        const msg = (await res.json().catch(() => ({}))).error ?? (await res.text());
        onError(msg);
        return;
      }
      const data = (await res.json()) as { state?: RoomStatePayload };
      if (data.state) onServerState(data.state);
    } finally {
      setStarting(false);
    }
  }, [session, onError, onServerState]);

  const singers = useMemo(
    () => state.players.filter((p) => p.role === "SINGER" && !p.left),
    [state.players],
  );
  const spectators = useMemo(
    () => state.players.filter((p) => p.role === "SPECTATOR" && !p.left),
    [state.players],
  );
  const canStart = singers.length >= 3 && !!state.selected_genre && !starting;

  const joinUrl = useMemo(() => {
    if (typeof window === "undefined") return "";
    return `${window.location.origin}/room?code=${session.code}`;
  }, [session.code]);

  return (
    <section className="grid gap-8 lg:grid-cols-[1fr_1.4fr]">
      <div className="flex flex-col items-center gap-6 rounded-3xl border-2 border-white/15 bg-white/5 p-8">
        <div className="text-center">
          <div className="text-sm uppercase tracking-widest text-white/50">Room code</div>
          <div className="mt-2 font-mono text-7xl font-black tracking-[0.3em]">
            {session.code}
          </div>
        </div>
        <div className="rounded-2xl bg-white p-4">
          <QRCodeSVG value={joinUrl} size={220} />
        </div>
        <p className="text-center text-sm text-white/60">
          Scan or go to <span className="font-mono">{joinUrl.replace(/^https?:\/\//, "")}</span>
        </p>
      </div>

      <div className="flex flex-col gap-6">
        <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-6">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="text-xl font-bold">Players</h2>
            <span className="text-sm text-white/60">
              {singers.length} singing · {spectators.length} watching
            </span>
          </div>
          {state.players.length === 0 ? (
            <p className="text-white/50">Waiting for phones to join…</p>
          ) : (
            <ul className="flex flex-wrap gap-2">
              {state.players
                .filter((p) => !p.left)
                .map((p) => (
                  <li
                    key={p.id}
                    className={`flex items-center gap-2 rounded-xl border border-white/15 bg-black/30 px-3 py-2 ${
                      p.connected ? "" : "opacity-50"
                    }`}
                  >
                    <span className="text-lg">{p.role === "SINGER" ? "🎤" : "👀"}</span>
                    <span className="font-semibold">{p.nickname}</span>
                    {!p.connected && <span className="text-xs text-white/40">(away)</span>}
                    <button
                      onClick={() => onKick(p.id)}
                      className="ml-1 rounded-md px-1.5 text-sm text-white/40 hover:bg-red-400/20 hover:text-red-300"
                      title={`Kick ${p.nickname}`}
                      aria-label={`Kick ${p.nickname}`}
                    >
                      ×
                    </button>
                  </li>
                ))}
            </ul>
          )}
        </div>

        <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-6">
          <h2 className="mb-3 text-xl font-bold">Genre</h2>
          <div className="flex flex-wrap gap-2">
            {GENRES.map((g) => {
              const selected = state.selected_genre === g;
              return (
                <button
                  key={g}
                  onClick={() => setGenre(g)}
                  className={`rounded-xl border-2 px-4 py-2 font-semibold ${
                    selected
                      ? "border-white bg-white text-black"
                      : "border-white/20 bg-black/30 hover:bg-white/10"
                  }`}
                >
                  {g}
                </button>
              );
            })}
          </div>
        </div>

        <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-6">
          <button
            disabled={!canStart}
            onClick={start}
            className={`w-full rounded-2xl px-6 py-6 text-2xl font-black ${
              canStart
                ? "bg-emerald-400 text-black hover:bg-emerald-300"
                : "cursor-not-allowed bg-white/10 text-white/40"
            }`}
          >
            {starting ? "Starting…" : "Start game"}
          </button>
          {!canStart && !starting && (
            <p className="mt-3 text-center text-sm text-white/60">
              Need at least 3 singers{state.selected_genre ? "" : " and a genre"} to start.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

function BracketRevealView({
  state,
  session,
  onError,
}: {
  state: RoomStatePayload;
  session: HostSession;
  onError: (msg: string | null) => void;
}) {
  const bracket = state.bracket;
  const [advancing, setAdvancing] = useState(false);

  const advance = useCallback(async () => {
    setAdvancing(true);
    onError(null);
    try {
      const res = await fetch(`/api/rooms/${session.code}/next`, {
        method: "POST",
        headers: { "x-host-token": session.host_token },
      });
      if (!res.ok) {
        onError((await res.json().catch(() => ({}))).error ?? "Advance failed");
      }
    } finally {
      setAdvancing(false);
    }
  }, [session, onError]);

  if (!bracket) {
    return <ScenePlaceholder scene="BRACKET_REVEAL" note="Bracket data missing — reload." />;
  }
  const totalRounds = bracket.rounds.length;
  const finalLabel = (i: number) => {
    const fromEnd = totalRounds - 1 - i;
    if (fromEnd === 0) return "Final";
    if (fromEnd === 1) return "Semis";
    if (fromEnd === 2) return "Quarters";
    return `Round ${i + 1}`;
  };

  return (
    <section className="flex flex-col gap-6">
      <div className="text-center">
        <div className="text-sm uppercase tracking-widest text-white/50">The bracket</div>
        <div className="mt-1 text-3xl font-black">
          {state.selected_genre ?? "—"} · {countSingers(state)} singers
        </div>
      </div>

      <BracketTree bracket={bracket} totalRounds={totalRounds} finalLabel={finalLabel} />

      <div className="flex justify-center pt-4">
        <button
          onClick={advance}
          disabled={advancing}
          className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300 disabled:opacity-50"
        >
          {advancing ? "Loading…" : "Next → First matchup"}
        </button>
      </div>
    </section>
  );
}

function MatchupSceneView({
  state,
  session,
  onError,
}: {
  state: RoomStatePayload;
  session: HostSession;
  onError: (msg: string | null) => void;
}) {
  const m = state.current_matchup;
  if (!m) return <ScenePlaceholder scene={state.scene} note="Current matchup missing — reload." />;

  // Auto-forfeit trigger: while on SONG_PICK the host client watches the deadline
  // stamped by /next and fires /next itself when it expires. Server /next handler
  // sees who's submitted and closes the matchup as FORFEIT for any missing side(s).
  // Guarded with a ref so we don't fire twice for the same matchup, and the effect
  // resets when the matchup id or deadline changes.
  const timeoutFiredRef = useRef<string | null>(null);
  useEffect(() => {
    if (state.scene !== "SONG_PICK") return;
    const deadline = m.song_pick_deadline;
    if (!deadline) return;
    const key = `${m.id}:${deadline}`;
    if (timeoutFiredRef.current === key) return;

    const msLeft = new Date(deadline).getTime() - Date.now();
    const fire = async () => {
      if (timeoutFiredRef.current === key) return;
      timeoutFiredRef.current = key;
      await fetch(`/api/rooms/${session.code}/next`, {
        method: "POST",
        headers: { "x-host-token": session.host_token },
      }).catch(() => {});
    };

    if (msLeft <= 0) {
      void fire();
      return;
    }
    const timer = setTimeout(() => void fire(), msLeft);
    return () => clearTimeout(timer);
  }, [state.scene, m.id, m.song_pick_deadline, session.code, session.host_token]);

  const post = useCallback(
    async (path: string) => {
      onError(null);
      const res = await fetch(`/api/rooms/${session.code}/${path}`, {
        method: "POST",
        headers: { "x-host-token": session.host_token },
      });
      if (!res.ok) {
        onError((await res.json().catch(() => ({}))).error ?? `${path} failed`);
      }
    },
    [session, onError],
  );

  return (
    <section className="flex flex-col gap-6">
      <MatchupHeader state={state} matchup={m} />
      <GhostForfeitBanner
        state={state}
        matchup={m}
        session={session}
        onError={onError}
      />
      {state.scene === "MATCHUP_INTRO" && (
        <MatchupIntroHost matchup={m} genre={state.selected_genre} onAction={post} />
      )}
      {state.scene === "SONG_PICK" && (
        <SongPickHost matchup={m} genre={state.selected_genre} onAction={post} />
      )}
      {state.scene === "SINGING" && (
        <SingingHost
          matchup={m}
          genre={state.selected_genre}
          activeSide={state.singing_active_side ?? "A"}
          onAction={post}
        />
      )}
      {state.scene === "VOTING" && (
        <VotingHost
          matchup={m}
          genre={state.selected_genre}
          eligibleVoters={countEligibleVoters(state, m)}
          onAction={post}
        />
      )}
      {state.scene === "REVEAL" && (
        <RevealHost
          matchup={m}
          genre={state.selected_genre}
          onAction={post}
          isFinal={!!state.champion_player_id}
        />
      )}
      {state.bracket && (
        <BracketProgress bracket={state.bracket} currentId={m.id} />
      )}
    </section>
  );
}

// Fixed panel at the top of the host TV listing phones that submitted /join-request.
// Renders during any scene so a mid-game rejoin (phone died, replaced with a friend's
// phone) can be approved without waiting for a scene change. Host taps Approve to
// mint a fresh session token and unblock the requesting phone.
function RejoinRequestsPanel({
  pending,
  session,
  onError,
}: {
  pending: PendingRejoin[];
  session: HostSession;
  onError: (msg: string | null) => void;
}) {
  const approve = async (playerId: string) => {
    onError(null);
    const res = await fetch(`/api/rooms/${session.code}/approve-rejoin`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-host-token": session.host_token,
      },
      body: JSON.stringify({ player_id: playerId }),
    });
    if (!res.ok) {
      onError((await res.json().catch(() => ({}))).error ?? "Approve failed");
    }
  };

  return (
    <div className="rounded-2xl border-2 border-yellow-400/60 bg-yellow-400/10 p-4">
      <div className="mb-2 text-xs uppercase tracking-widest text-yellow-200/80">
        Rejoin requests
      </div>
      <div className="flex flex-col gap-2">
        {pending.map((r) => (
          <div
            key={r.player_id}
            className="flex flex-wrap items-center justify-between gap-3"
          >
            <div className="text-lg">
              <span className="font-black text-yellow-100">{r.nickname}</span>
              <span className="text-yellow-100/70"> wants back in.</span>
            </div>
            <button
              onClick={() => approve(r.player_id)}
              className="rounded-lg bg-emerald-400 px-4 py-2 text-sm font-black text-black hover:bg-emerald-300"
            >
              Approve
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

// Renders during MATCHUP_INTRO / SONG_PICK / SINGING when one or both competitors are
// disconnected (per presence-driven `connected` flag). Host can Forfeit (closes the
// matchup with the other player as winner, jumps to REVEAL) or Wait (dismiss the
// banner locally — resets when the matchup changes). Deliberately not shown during
// VOTING/REVEAL: at that point singing is over and voting resolves whether or not
// the singer is present.
function GhostForfeitBanner({
  state,
  matchup,
  session,
  onError,
}: {
  state: RoomStatePayload;
  matchup: CurrentMatchupDetail;
  session: HostSession;
  onError: (msg: string | null) => void;
}) {
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  // Reset dismissals when the current matchup changes so a "wait" on Alice in match 1
  // doesn't suppress a legitimate offline prompt for Alice in match 3.
  useEffect(() => setDismissed(new Set()), [matchup.id]);

  const activeScene =
    state.scene === "MATCHUP_INTRO" ||
    state.scene === "SONG_PICK" ||
    state.scene === "SINGING";
  if (!activeScene) return null;

  const competitorIds = new Set<string>();
  if (matchup.player_a?.id) competitorIds.add(matchup.player_a.id);
  if (matchup.player_b?.id) competitorIds.add(matchup.player_b.id);

  const offline = state.players.filter(
    (p) => competitorIds.has(p.id) && !p.connected && !dismissed.has(p.id) && !p.left,
  );
  if (offline.length === 0) return null;

  const doForfeit = async (playerId: string) => {
    onError(null);
    const res = await fetch(`/api/rooms/${session.code}/forfeit`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-host-token": session.host_token,
      },
      body: JSON.stringify({
        matchup_id: matchup.id,
        forfeiting_player_id: playerId,
      }),
    });
    if (!res.ok) {
      onError((await res.json().catch(() => ({}))).error ?? "Forfeit failed");
    }
  };

  return (
    <div className="rounded-2xl border-2 border-yellow-400/60 bg-yellow-400/10 p-4">
      <div className="mb-2 text-xs uppercase tracking-widest text-yellow-200/80">
        Player offline
      </div>
      <div className="flex flex-col gap-3">
        {offline.map((p) => (
          <div
            key={p.id}
            className="flex flex-wrap items-center justify-between gap-3"
          >
            <div className="text-lg">
              <span className="font-black text-yellow-100">{p.nickname}</span>
              <span className="text-yellow-100/70"> isn&apos;t here right now.</span>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() =>
                  setDismissed((prev) => {
                    const next = new Set(prev);
                    next.add(p.id);
                    return next;
                  })
                }
                className="rounded-lg border border-white/30 px-4 py-2 text-sm font-semibold text-white/80 hover:bg-white/5"
              >
                Wait
              </button>
              <button
                onClick={() => doForfeit(p.id)}
                className="rounded-lg bg-red-500 px-4 py-2 text-sm font-black text-white hover:bg-red-400"
              >
                Forfeit {p.nickname}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function BracketProgress({
  bracket,
  currentId,
}: {
  bracket: BracketSummary;
  currentId: string;
}) {
  const totalRounds = bracket.rounds.length;
  const label = (i: number) => {
    const fromEnd = totalRounds - 1 - i;
    if (fromEnd === 0) return "Final";
    if (fromEnd === 1) return "Semis";
    if (fromEnd === 2) return "Quarters";
    return `R${i + 1}`;
  };
  return (
    <details className="rounded-2xl border border-white/10 bg-black/20" open>
      <summary className="cursor-pointer select-none px-4 py-2 text-xs uppercase tracking-widest text-white/50">
        Tournament progress
      </summary>
      <div
        className="grid gap-3 overflow-x-auto p-3"
        style={{ gridTemplateColumns: `repeat(${totalRounds}, minmax(140px, 1fr))` }}
      >
        {bracket.rounds.map((round) => (
          <div key={round.round_index} className="flex flex-col gap-2">
            <div className="text-center text-[10px] uppercase tracking-widest text-white/40">
              {label(round.round_index)}
            </div>
            <div className="flex flex-1 flex-col justify-around gap-2">
              {round.matchups.map((m) => (
                <BracketProgressCard key={m.id} matchup={m} isCurrent={m.id === currentId} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

function BracketProgressCard({
  matchup,
  isCurrent,
}: {
  matchup: BracketSummary["rounds"][number]["matchups"][number];
  isCurrent: boolean;
}) {
  const isBye = matchup.decided_by === "BYE";
  const line = (ref: { id: string; nickname: string } | null, isB = false) => {
    const winner = matchup.winner_id && ref && matchup.winner_id === ref.id;
    return (
      <div
        className={`truncate rounded px-1.5 py-0.5 text-xs ${
          winner
            ? "bg-emerald-400/15 font-bold text-emerald-200"
            : ref
              ? "text-white/80"
              : "text-white/30"
        }`}
      >
        {ref ? ref.nickname : isBye && isB ? "bye" : "—"}
      </div>
    );
  };
  return (
    <div
      className={`flex flex-col gap-0.5 rounded-lg border p-1 ${
        isCurrent
          ? "border-emerald-400/70 bg-emerald-400/10"
          : matchup.status === "CLOSED"
            ? "border-white/10 bg-black/30"
            : "border-white/15 bg-white/5"
      }`}
    >
      {line(matchup.player_a)}
      {line(matchup.player_b, true)}
    </div>
  );
}

function MatchupHeader({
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
        : fromEnd === 2
          ? "Quarterfinal"
          : `Round ${matchup.round_index + 1}`;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-white/60">
      <div className="text-sm uppercase tracking-widest">{roundLabel}</div>
      <div className="text-sm">
        {state.selected_genre ?? "—"}
        {matchup.category ? ` · ${matchup.category}` : ""}
      </div>
    </div>
  );
}

function CompetitorCard({
  nickname,
  song,
  submitted,
  highlight,
}: {
  nickname: string | null;
  song?: string | null;
  submitted?: boolean;
  highlight?: "winner" | "loser" | null;
}) {
  const border =
    highlight === "winner"
      ? "border-emerald-400/70 bg-emerald-400/10"
      : highlight === "loser"
        ? "border-white/10 bg-black/30 opacity-60"
        : "border-white/20 bg-white/5";
  return (
    <div className={`flex flex-col gap-3 rounded-3xl border-2 p-6 ${border}`}>
      <div className="text-4xl font-black">{nickname ?? "—"}</div>
      {song !== undefined && (
        <div className="mt-2 min-h-[2.5rem] text-lg text-white/80">
          {song ? `🎵 ${song}` : submitted ? "🎵 (submitted)" : "…"}
        </div>
      )}
      {submitted !== undefined && song === undefined && (
        <div className="text-sm text-white/60">
          {submitted ? "✓ Song submitted" : "Waiting for song…"}
        </div>
      )}
    </div>
  );
}

function MatchupIntroHost({
  matchup,
  genre,
  onAction,
}: {
  matchup: CurrentMatchupDetail;
  genre: string | null;
  onAction: (path: string) => Promise<void>;
}) {
  const hasCategory = !!matchup.category;
  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-4">
        <CompetitorCard nickname={matchup.player_a?.nickname ?? null} />
        <CompetitorCard nickname={matchup.player_b?.nickname ?? null} />
      </div>
      <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-8 text-center">
        <div className="text-sm uppercase tracking-widest text-white/50">Category</div>
        <div className="mt-2 text-5xl font-black">
          {hasCategory ? matchup.category : "spin the wheel"}
        </div>
        {hasCategory && genre && (
          <div className="mt-3 text-white/60">
            Songs must fit <span className="font-bold">{genre}</span> ·{" "}
            <span className="font-bold">{matchup.category}</span>
          </div>
        )}
      </div>
      <div className="flex flex-wrap justify-center gap-3">
        {!hasCategory ? (
          <button
            onClick={() => onAction("spin")}
            className="rounded-2xl bg-white px-8 py-4 text-xl font-black text-black hover:bg-white/80"
          >
            🎡 Spin
          </button>
        ) : (
          <>
            <button
              onClick={() => onAction("respin")}
              className="rounded-2xl border-2 border-white/30 px-6 py-4 text-lg font-bold hover:bg-white/10"
            >
              Re-spin
            </button>
            <button
              onClick={() => onAction("next")}
              className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300"
            >
              Next → Song pick
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function useDeadline(deadline: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [deadline]);
  if (!deadline) return null;
  const remaining = Math.max(0, new Date(deadline).getTime() - now);
  return remaining;
}

function formatSeconds(ms: number) {
  const s = Math.ceil(ms / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

function SongPickHost({
  matchup,
  genre,
  onAction,
}: {
  matchup: CurrentMatchupDetail;
  genre: string | null;
  onAction: (path: string) => Promise<void>;
}) {
  const remaining = useDeadline(matchup.song_pick_deadline);
  const aSubmitted = matchup.player_a_submitted;
  const bSubmitted = matchup.player_b_submitted;
  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-6 text-center">
        <div className="text-sm uppercase tracking-widest text-white/50">Pick your song</div>
        <div className="mt-1 text-2xl font-black">
          {genre ?? "—"} · {matchup.category ?? "—"}
        </div>
        {remaining !== null && (
          <div
            className={`mt-3 font-mono text-4xl font-black ${
              remaining < 15_000 ? "text-red-400" : "text-white/80"
            }`}
          >
            {formatSeconds(remaining)}
          </div>
        )}
      </div>
      <div className="grid grid-cols-2 gap-4">
        <CompetitorCard
          nickname={matchup.player_a?.nickname ?? null}
          submitted={aSubmitted}
        />
        <CompetitorCard
          nickname={matchup.player_b?.nickname ?? null}
          submitted={bSubmitted}
        />
      </div>
      <div className="flex justify-center">
        <button
          onClick={() => onAction("next")}
          className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300"
        >
          Next → Singing {!(aSubmitted && bSubmitted) && "(force)"}
        </button>
      </div>
    </div>
  );
}

function SingingHost({
  matchup,
  genre,
  activeSide,
  onAction,
}: {
  matchup: CurrentMatchupDetail;
  genre: string | null;
  activeSide: "A" | "B";
  onAction: (path: string) => Promise<void>;
}) {
  // activeSide comes from the server (rooms.singing_active_side) so phones can render
  // role-aware "you're up" vs "wait your turn". Advancing to B or to VOTING is a server
  // action — no local state to keep in sync.
  const active = activeSide === "A" ? matchup.player_a : matchup.player_b;
  const activeSong = activeSide === "A" ? matchup.player_a_song : matchup.player_b_song;
  const otherName =
    activeSide === "A"
      ? matchup.player_b?.nickname ?? null
      : matchup.player_a?.nickname ?? null;

  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-6 text-center">
        <div className="text-sm uppercase tracking-widest text-white/50">
          {activeSide === "A" ? "Up first" : "Up next"}
        </div>
        <div className="mt-1 text-2xl font-black">
          {genre ?? "—"} · {matchup.category ?? "—"}
        </div>
      </div>

      <div className="rounded-3xl border-2 border-emerald-400/50 bg-emerald-400/10 p-8 text-center">
        <div className="text-5xl">🎤</div>
        <div className="mt-3 text-5xl font-black">{active?.nickname ?? "—"}</div>
        <div className="mt-3 text-2xl text-white/80">
          {activeSong ? `🎵 ${activeSong}` : "(no song submitted)"}
        </div>
      </div>

      <div className="flex justify-center">
        {activeSide === "A" ? (
          <button
            onClick={() => onAction("singing/next")}
            className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300"
          >
            {otherName ? `${otherName}'s turn →` : "Next singer →"}
          </button>
        ) : (
          <button
            onClick={() => onAction("voting/open")}
            className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300"
          >
            Open voting →
          </button>
        )}
      </div>
    </div>
  );
}

function VotingHost({
  matchup,
  genre,
  eligibleVoters,
  onAction,
}: {
  matchup: CurrentMatchupDetail;
  genre: string | null;
  eligibleVoters: number;
  onAction: (path: string) => Promise<void>;
}) {
  const cast = matchup.votes_cast ?? 0;
  const allIn = eligibleVoters > 0 && cast >= eligibleVoters;
  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-6 text-center">
        <div className="text-sm uppercase tracking-widest text-white/50">Vote on your phones!</div>
        <div className="mt-1 text-2xl font-black">
          {genre ?? "—"} · {matchup.category ?? "—"}
        </div>
        <div
          className={`mt-3 font-mono text-4xl font-black ${
            allIn ? "text-emerald-300" : "text-white/80"
          }`}
        >
          {cast}
          <span className="text-white/40"> / </span>
          {eligibleVoters}
        </div>
        <div className="mt-1 text-xs uppercase tracking-widest text-white/50">
          {allIn ? "All votes in" : "Votes cast"}
        </div>
        <div className="mt-2 text-white/60">Who's winning stays hidden until reveal.</div>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <CompetitorCard
          nickname={matchup.player_a?.nickname ?? null}
          song={matchup.player_a_song}
        />
        <CompetitorCard
          nickname={matchup.player_b?.nickname ?? null}
          song={matchup.player_b_song}
        />
      </div>
      <div className="flex justify-center">
        <button
          onClick={() => onAction("voting/close")}
          className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300"
        >
          Close voting → Reveal
        </button>
      </div>
    </div>
  );
}

function RevealHost({
  matchup,
  genre,
  onAction,
  isFinal,
}: {
  matchup: CurrentMatchupDetail;
  genre: string | null;
  onAction: (path: string) => Promise<void>;
  isFinal: boolean;
}) {
  const winnerIsA = matchup.winner_id && matchup.winner_id === matchup.player_a?.id;
  const winnerIsB = matchup.winner_id && matchup.winner_id === matchup.player_b?.id;
  const counts = matchup.vote_counts ?? { a: 0, b: 0 };
  const badge =
    matchup.decided_by === "COIN_FLIP"
      ? "🪙 Coin flip"
      : matchup.decided_by === "VOTE"
        ? "🗳 By vote"
        : matchup.decided_by ?? "";
  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-6 text-center">
        <div className="text-sm uppercase tracking-widest text-white/50">Reveal</div>
        <div className="mt-1 text-2xl font-black">
          {genre ?? "—"} · {matchup.category ?? "—"}
        </div>
        <div className="mt-2 text-white/70">{badge}</div>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <CompetitorScoreCard
          nickname={matchup.player_a?.nickname ?? null}
          song={matchup.player_a_song}
          votes={counts.a}
          isWinner={!!winnerIsA}
        />
        <CompetitorScoreCard
          nickname={matchup.player_b?.nickname ?? null}
          song={matchup.player_b_song}
          votes={counts.b}
          isWinner={!!winnerIsB}
        />
      </div>
      <div className="flex justify-center">
        <button
          onClick={() => onAction("next")}
          className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300"
        >
          {isFinal ? "Crown the champion →" : "Next matchup →"}
        </button>
      </div>
    </div>
  );
}

function CompetitorScoreCard({
  nickname,
  song,
  votes,
  isWinner,
}: {
  nickname: string | null;
  song: string | null;
  votes: number;
  isWinner: boolean;
}) {
  const border = isWinner
    ? "border-emerald-400/70 bg-emerald-400/10"
    : "border-white/15 bg-black/30 opacity-70";
  return (
    <div className={`flex flex-col gap-3 rounded-3xl border-2 p-6 ${border}`}>
      {isWinner && (
        <div className="text-sm font-black text-emerald-300">WINNER</div>
      )}
      <div className="text-4xl font-black">{nickname ?? "—"}</div>
      <div className="text-lg text-white/80">{song ? `🎵 ${song}` : "—"}</div>
      <div className="mt-2 text-3xl font-black">
        {votes} <span className="text-base font-normal text-white/50">votes</span>
      </div>
    </div>
  );
}

function BracketTree({
  bracket,
  totalRounds,
  finalLabel,
}: {
  bracket: BracketSummary;
  totalRounds: number;
  finalLabel: (i: number) => string;
}) {
  return (
    <div
      className="grid gap-4 overflow-x-auto"
      style={{ gridTemplateColumns: `repeat(${totalRounds}, minmax(180px, 1fr))` }}
    >
      {bracket.rounds.map((round) => (
        <div key={round.round_index} className="flex flex-col gap-3">
          <div className="text-center text-xs uppercase tracking-widest text-white/50">
            {finalLabel(round.round_index)}
          </div>
          <div className="flex flex-1 flex-col justify-around gap-3">
            {round.matchups.map((m) => (
              <MatchupCard key={m.id} matchup={m} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function MatchupCard({ matchup }: { matchup: BracketSummary["rounds"][number]["matchups"][number] }) {
  const isBye = matchup.decided_by === "BYE";
  const slot = (
    side: "A" | "B",
    ref: { id: string; nickname: string } | null,
  ) => {
    const winner = matchup.winner_id && ref && matchup.winner_id === ref.id;
    return (
      <div
        key={side}
        className={`flex items-center justify-between rounded-lg border px-3 py-2 text-sm ${
          winner
            ? "border-emerald-400/60 bg-emerald-400/10 font-bold"
            : ref
              ? "border-white/15 bg-black/30"
              : "border-dashed border-white/10 bg-black/10 text-white/40"
        }`}
      >
        <span className="truncate">{ref ? ref.nickname : isBye && side === "B" ? "bye" : "—"}</span>
        {winner && <span className="ml-2 text-emerald-300">▶</span>}
      </div>
    );
  };
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-white/15 bg-white/5 p-2">
      {slot("A", matchup.player_a)}
      {slot("B", matchup.player_b)}
    </div>
  );
}

function countSingers(state: RoomStatePayload) {
  return state.players.filter((p) => p.role === "SINGER" && !p.left).length;
}

// Everyone in the room except the two competitors in this matchup — includes eliminated
// singers (they vote on later matchups) and spectators. Left players are excluded.
function countEligibleVoters(
  state: RoomStatePayload,
  matchup: CurrentMatchupDetail,
) {
  return state.players.filter(
    (p) =>
      !p.left &&
      p.id !== matchup.player_a?.id &&
      p.id !== matchup.player_b?.id,
  ).length;
}

function ScenePlaceholder({ scene, note }: { scene: string; note?: string }) {
  return (
    <div className="rounded-3xl border-2 border-white/15 bg-white/5 p-10 text-center">
      <div className="text-sm uppercase tracking-widest text-white/50">Scene</div>
      <div className="mt-2 font-mono text-3xl font-black">{scene}</div>
      <p className="mt-3 text-white/60">{note ?? "This scene ships in the next slice."}</p>
    </div>
  );
}

function ChampionView({
  state,
  session,
  onError,
}: {
  state: RoomStatePayload;
  session: HostSession;
  onError: (msg: string | null) => void;
}) {
  const champion = state.players.find((p) => p.id === state.champion_player_id);
  const [advancing, setAdvancing] = useState(false);

  const advance = useCallback(async () => {
    setAdvancing(true);
    onError(null);
    try {
      const res = await fetch(`/api/rooms/${session.code}/next`, {
        method: "POST",
        headers: { "x-host-token": session.host_token },
      });
      if (!res.ok) {
        onError((await res.json().catch(() => ({}))).error ?? "Advance failed");
      }
    } finally {
      setAdvancing(false);
    }
  }, [session, onError]);

  return (
    <section className="flex flex-col items-center gap-8 rounded-3xl border-2 border-emerald-400/50 bg-emerald-400/10 p-12 text-center">
      <div className="text-6xl">🏆</div>
      <div>
        <div className="text-sm uppercase tracking-widest text-white/60">Champion</div>
        <div className="mt-2 text-7xl font-black">{champion?.nickname ?? "—"}</div>
      </div>
      <button
        onClick={advance}
        disabled={advancing}
        className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300 disabled:opacity-50"
      >
        {advancing ? "Loading…" : "Next → Recap"}
      </button>
    </section>
  );
}

function RecapView({
  state,
  session,
  onError,
}: {
  state: RoomStatePayload;
  session: HostSession;
  onError: (msg: string | null) => void;
}) {
  const recap = state.recap;
  const [busy, setBusy] = useState<"replay" | "end" | null>(null);
  const champion = state.players.find((p) => p.id === state.champion_player_id);

  const post = useCallback(
    async (path: "replay" | "end") => {
      if (!confirm(path === "replay" ? "Play again with the same crowd?" : "End the game for everyone?")) {
        return;
      }
      setBusy(path);
      onError(null);
      try {
        const res = await fetch(`/api/rooms/${session.code}/${path}`, {
          method: "POST",
          headers: { "x-host-token": session.host_token },
        });
        if (!res.ok) {
          onError((await res.json().catch(() => ({}))).error ?? `${path} failed`);
        }
      } finally {
        setBusy(null);
      }
    },
    [session, onError],
  );

  if (!recap) {
    return <ScenePlaceholder scene="RECAP" note="Recap data missing — reload." />;
  }

  return (
    <section className="flex flex-col gap-6">
      <div className="rounded-3xl border-2 border-emerald-400/50 bg-emerald-400/10 p-6 text-center">
        <div className="text-sm uppercase tracking-widest text-white/60">Champion</div>
        <div className="mt-1 text-4xl font-black">{champion?.nickname ?? "—"}</div>
        {state.selected_genre && (
          <div className="mt-1 text-white/70">{state.selected_genre}</div>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_260px]">
        <RecapBracket recap={recap} championId={state.champion_player_id} />
        <SpectatorPanel spectators={recap.spectators} />
      </div>

      <div className="flex flex-wrap justify-center gap-3 pt-4">
        <button
          onClick={() => post("replay")}
          disabled={busy !== null}
          className="rounded-2xl bg-emerald-400 px-8 py-4 text-xl font-black text-black hover:bg-emerald-300 disabled:opacity-50"
        >
          {busy === "replay" ? "Resetting…" : "🔁 Play again"}
        </button>
        <button
          onClick={() => post("end")}
          disabled={busy !== null}
          className="rounded-2xl border-2 border-red-400/50 px-8 py-4 text-xl font-black text-red-300 hover:bg-red-400/10 disabled:opacity-50"
        >
          {busy === "end" ? "Ending…" : "End game"}
        </button>
      </div>
    </section>
  );
}

function RecapBracket({
  recap,
  championId,
}: {
  recap: RecapPayload;
  championId: string | null;
}) {
  const rounds = useMemo(() => {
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

  const totalRounds = rounds.length;
  const roundLabel = (i: number) => {
    const fromEnd = totalRounds - 1 - i;
    if (fromEnd === 0) return "Final";
    if (fromEnd === 1) return "Semis";
    if (fromEnd === 2) return "Quarters";
    return `Round ${i + 1}`;
  };

  return (
    <div
      className="grid gap-4 overflow-x-auto"
      style={{ gridTemplateColumns: `repeat(${totalRounds}, minmax(220px, 1fr))` }}
    >
      {rounds.map(({ round_index, matchups }) => (
        <div key={round_index} className="flex flex-col gap-3">
          <div className="text-center text-xs uppercase tracking-widest text-white/50">
            {roundLabel(round_index)}
          </div>
          <div className="flex flex-1 flex-col justify-around gap-3">
            {matchups.map((m) => (
              <RecapMatchupCard key={m.id} matchup={m} championId={championId} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function RecapMatchupCard({
  matchup,
  championId,
}: {
  matchup: RecapPayload["matchups"][number];
  championId: string | null;
}) {
  const isBye = matchup.decided_by === "BYE";
  const decidedBadge =
    matchup.decided_by === "COIN_FLIP"
      ? "🪙"
      : matchup.decided_by === "FORFEIT"
        ? "⚠️"
        : matchup.decided_by === "BYE"
          ? "—"
          : null;

  const side = (
    label: "A" | "B",
    ref: { id: string; nickname: string } | null,
    song: string | null,
    votes: number,
  ) => {
    const isWinner = !!(matchup.winner_id && ref && matchup.winner_id === ref.id);
    const isChampion = !!(championId && ref && championId === ref.id);
    return (
      <div
        className={`flex flex-col gap-0.5 rounded-lg border px-2 py-1.5 text-sm ${
          isWinner
            ? "border-emerald-400/60 bg-emerald-400/10"
            : ref
              ? "border-white/15 bg-black/30 opacity-70"
              : "border-dashed border-white/10 bg-black/10 text-white/40"
        }`}
      >
        <div className="flex items-baseline justify-between gap-2">
          <span className={`truncate font-bold ${isWinner ? "" : "text-white/70"}`}>
            {ref ? ref.nickname : isBye && label === "B" ? "bye" : "—"}
            {isChampion && " 🏆"}
          </span>
          {ref && !isBye && (
            <span className="whitespace-nowrap text-xs text-white/60">
              <span className="font-mono">{votes}</span> {votes === 1 ? "vote" : "votes"}
            </span>
          )}
        </div>
        {song && (
          <div className="truncate text-xs text-white/60">🎵 {song}</div>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-1 rounded-xl border border-white/15 bg-white/5 p-2">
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

function SpectatorPanel({ spectators }: { spectators: RecapPayload["spectators"] }) {
  return (
    <aside className="rounded-3xl border-2 border-white/15 bg-white/5 p-4">
      <div className="text-xs uppercase tracking-widest text-white/50">Watching</div>
      {spectators.length === 0 ? (
        <p className="mt-2 text-sm text-white/50">No spectators this round.</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-1.5">
          {spectators.map((s) => (
            <li key={s.id} className="flex items-center gap-2 text-sm">
              <span>👀</span>
              <span className="font-semibold">{s.nickname}</span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function EndedView() {
  return (
    <section className="flex flex-col items-center gap-4 rounded-3xl border-2 border-white/15 bg-white/5 p-12 text-center">
      <div className="text-6xl">👋</div>
      <div className="text-3xl font-black">Game over</div>
      <p className="max-w-md text-white/60">
        Room closed. Tap “End &amp; new room” above to spin up a fresh room with a new code.
      </p>
    </section>
  );
}
