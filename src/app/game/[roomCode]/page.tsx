"use client";

import { Suspense, useEffect, useState, useRef, useCallback } from "react";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import { supabase, isSupabaseConfigured } from "@/lib/supabase";
import {
    joinGame,
    recordAnswer,
    calculateScore,
    parseQuestionOptions,
    normalizeRoomCode,
    getDownlinkChannelName,
    getUplinkChannelName,
    sendToHostUplink,
    resolvePlayerRank,
    getExistingSessionId,
    getOrCreateSessionId,
    PlayerRecord,
    RoomRecord,
    PublicQuestionPayload,
    CompactRevealPayload,
    CompactFinishPayload,
} from "@/lib/services";
import {
    Zap,
    CheckCircle2,
    XCircle,
    Clock,
    Lock,
    Trophy,
    Flame,
    Wifi,
    WifiOff,
    Sparkles,
} from "lucide-react";
import type { RealtimeChannel } from "@supabase/supabase-js";

const AVATARS = ["🚗", "🏎️", "🚕", "🚙", "🚓", "🚌", "🚑", "🚀", "🛸", "🏍️", "🐼", "🦊"];

const OPTION_STYLES = [
    { bg: "bg-rose-500 active:bg-rose-600", border: "border-rose-700" },
    { bg: "bg-blue-500 active:bg-blue-600", border: "border-blue-700" },
    { bg: "bg-amber-500 active:bg-amber-600", border: "border-amber-700" },
    { bg: "bg-emerald-500 active:bg-emerald-600", border: "border-emerald-700" },
];

type PlayerPhase = "WAITING" | "QUESTION" | "REVEAL" | "FINISHED";

interface RevealFeedback {
    correctAnswer: string;
    correctOptionText: string;
    isCorrect: boolean;
    delta: number;
    selectedOption: string | null;
    rank?: number;
    totalPlayers?: number;
}

interface PendingChoice {
    questionId: string;
    selectedOption: string;
    responseTime: number;
    timeLimit: number;
}

function PlayerGameInner() {
    const params = useParams() as { roomCode: string };
    const normalizedCode = normalizeRoomCode(params.roomCode);
    const searchParams = useSearchParams();
    const nameParam = searchParams.get("name") || "";
    const router = useRouter();

    const [name, setName] = useState(nameParam);
    const [avatar, setAvatar] = useState(AVATARS[0]);
    const [loading, setLoading] = useState(false);
    const [checkingSession, setCheckingSession] = useState(true);
    const [error, setError] = useState("");
    const [joined, setJoined] = useState(false);

    // Core Game State
    const [playerId, setPlayerId] = useState<string | null>(null);
    const [phase, setPhase] = useState<PlayerPhase>("WAITING");
    const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
    const [totalQuestions, setTotalQuestions] = useState(0);
    const [questionData, setQuestionData] = useState<PublicQuestionPayload | null>(null);
    const [hasAnswered, setHasAnswered] = useState(false);
    const [selectedOption, setSelectedOption] = useState<string | null>(null);

    // Displayed Score & Combo — STRICTLY frozen during QUESTION phase, only updated at REVEAL!
    const [displayedScore, setDisplayedScore] = useState(0);
    const [displayedCombo, setDisplayedCombo] = useState(0);
    const [revealFeedback, setRevealFeedback] = useState<RevealFeedback | null>(null);
    const [finalRank, setFinalRank] = useState<{ rank: number; totalPlayers: number } | null>(null);

    // Smooth Timer & Connection State
    const [timeLeft, setTimeLeft] = useState<number | null>(null);
    const [timerProgress, setTimerProgress] = useState(1);
    const [isRealtimeConnected, setIsRealtimeConnected] = useState(false);

    // Refs for zero-stale-closure high-scale performance
    const cachedRoomRef = useRef<RoomRecord | null>(null);
    const roomIdRef = useRef<string | null>(null);
    const playerRecordRef = useRef<PlayerRecord | null>(null);
    const uplinkChannelRef = useRef<RealtimeChannel | null>(null);
    const phaseRef = useRef<PlayerPhase>("WAITING");
    const currentIndexRef = useRef<number>(0);
    const currentQuestionIdRef = useRef<string | null>(null);
    const appliedRevealQuestionIdRef = useRef<string | null>(null);
    const hasAnsweredRef = useRef<boolean>(false);
    const selectedOptionRef = useRef<string | null>(null);
    const pendingChoiceRef = useRef<PendingChoice | null>(null);
    const displayedScoreRef = useRef<number>(0);
    const displayedComboRef = useRef<number>(0);
    const questionStartTimeRef = useRef<number>(0);
    const questionEndTimeRef = useRef<number>(0);
    const questionDurationMsRef = useRef<number>(15000);

    useEffect(() => { phaseRef.current = phase; }, [phase]);
    useEffect(() => { currentIndexRef.current = currentQuestionIndex; }, [currentQuestionIndex]);
    useEffect(() => { displayedScoreRef.current = displayedScore; }, [displayedScore]);
    useEffect(() => { displayedComboRef.current = displayedCombo; }, [displayedCombo]);

    // Enter QUESTION phase cleanly (ZERO DB queries, keeps displayedScore strictly frozen!)
    const enterQuestionPhase = useCallback(
        (qIndex: number, q: PublicQuestionPayload, total: number, remainingMs?: number) => {
            const limitMs = (q.time_limit || 15) * 1000;
            const effectiveRemaining =
                typeof remainingMs === "number" ? Math.max(0, Math.min(limitMs, remainingMs)) : limitMs;
            const now = Date.now();

            const isSameQuestion =
                phaseRef.current === "QUESTION" &&
                currentIndexRef.current === qIndex &&
                currentQuestionIdRef.current === q.id;

            if (!isSameQuestion) {
                hasAnsweredRef.current = false;
                selectedOptionRef.current = null;
                pendingChoiceRef.current = null;
                setHasAnswered(false);
                setSelectedOption(null);
                setRevealFeedback(null);
            }

            currentQuestionIdRef.current = q.id;
            questionDurationMsRef.current = limitMs;
            questionStartTimeRef.current = now - (limitMs - effectiveRemaining);
            questionEndTimeRef.current = now + effectiveRemaining;

            setCurrentQuestionIndex(qIndex);
            currentIndexRef.current = qIndex;
            if (total > 0) setTotalQuestions(total);
            setQuestionData({
                ...q,
                options: parseQuestionOptions(q.options),
            });
            setTimeLeft(Math.ceil(effectiveRemaining / 1000));
            setTimerProgress(effectiveRemaining / Math.max(1000, limitMs));
            setPhase("QUESTION");
            phaseRef.current = "QUESTION";
        },
        []
    );

    // Apply compact ~2.5 KB Reveal Payload (idempotent — NEVER double-scores, ONLY updates score NOW!)
    const applyCompactReveal = useCallback((payload: CompactRevealPayload | null | undefined, activePlayerId: string) => {
        if (!payload || !payload.questionId) return;

        // Idempotency guard (prevents duplicate state_sync / poll from adding score twice)
        if (appliedRevealQuestionIdRef.current === payload.questionId && phaseRef.current === "REVEAL") {
            return;
        }
        appliedRevealQuestionIdRef.current = payload.questionId;

        const correctLetter = (payload.correctAnswer || "").toUpperCase();
        const pending = pendingChoiceRef.current;

        let isCorrect = false;
        let delta = 0;
        let chosen: string | null = selectedOptionRef.current;
        let nextScore = displayedScoreRef.current;
        let nextCombo = 0;

        // Check if Host's exact Top 10 already includes this player (authoritative)
        const topMatch = payload.topPlayers?.find((p) => p.id === activePlayerId);

        if (pending && pending.questionId === payload.questionId) {
            chosen = pending.selectedOption;
            isCorrect = pending.selectedOption === correctLetter;
            delta = isCorrect ? calculateScore(true, pending.responseTime, pending.timeLimit) : 0;
            nextScore = topMatch ? topMatch.score : displayedScoreRef.current + delta;
            nextCombo = topMatch ? topMatch.combo : isCorrect ? displayedComboRef.current + 1 : 0;
        } else if (topMatch) {
            delta = topMatch.delta || 0;
            isCorrect = delta > 0;
            nextScore = topMatch.score;
            nextCombo = topMatch.combo;
        }

        const rank = resolvePlayerRank(
            activePlayerId,
            nextScore,
            payload.topPlayers || [],
            payload.rankCurve || [],
            payload.totalPlayers || 1
        );

        displayedScoreRef.current = nextScore;
        displayedComboRef.current = nextCombo;

        setTimeLeft(0);
        setTimerProgress(0);
        setDisplayedScore(nextScore);
        setDisplayedCombo(nextCombo);
        setRevealFeedback({
            correctAnswer: correctLetter,
            correctOptionText: payload.correctOptionText || correctLetter,
            isCorrect,
            delta,
            selectedOption: chosen,
            rank,
            totalPlayers: payload.totalPlayers,
        });
        setPhase("REVEAL");
        phaseRef.current = "REVEAL";
    }, []);

    // Apply compact ~2.5 KB Finish Payload
    const applyCompactFinish = useCallback((payload: CompactFinishPayload | null | undefined, activePlayerId: string) => {
        const topMatch = payload?.topPlayers?.find((p) => p.id === activePlayerId);
        const finalScore = topMatch ? topMatch.score : displayedScoreRef.current;
        const finalCombo = topMatch ? topMatch.combo : displayedComboRef.current;

        if (topMatch) {
            setDisplayedScore(finalScore);
            setDisplayedCombo(finalCombo);
            displayedScoreRef.current = finalScore;
            displayedComboRef.current = finalCombo;
        }

        if (payload && payload.totalPlayers > 0) {
            const rank = resolvePlayerRank(
                activePlayerId,
                finalScore,
                payload.topPlayers || [],
                payload.rankCurve || [],
                payload.totalPlayers
            );
            setFinalRank({ rank, totalPlayers: payload.totalPlayers });
        }

        setPhase("FINISHED");
        phaseRef.current = "FINISHED";
    }, []);

    const handleKickedOrReset = useCallback(() => {
        setJoined(false);
        setPlayerId(null);
        playerRecordRef.current = null;
        appliedRevealQuestionIdRef.current = null;
        currentQuestionIdRef.current = null;
        setPhase("WAITING");
        phaseRef.current = "WAITING";
        setDisplayedScore(0);
        setDisplayedCombo(0);
        displayedScoreRef.current = 0;
        displayedComboRef.current = 0;
        setHasAnswered(false);
        hasAnsweredRef.current = false;
        setSelectedOption(null);
        selectedOptionRef.current = null;
        pendingChoiceRef.current = null;
        setRevealFeedback(null);
        setFinalRank(null);
        setError("เกมในรอบนี้ถูกล้างข้อมูลแล้ว กรุณาเข้าร่วมใหม่เพื่อเล่นรอบต่อไป");
    }, []);

    // Step 1 on QR Scan: Minimal 1-query room check (0 player queries for fresh scanners, 0 question queries!)
    useEffect(() => {
        let isMounted = true;

        const checkExistingSession = async () => {
            if (!isSupabaseConfigured()) {
                setCheckingSession(false);
                return;
            }

            try {
                const { data: room } = await supabase
                    .from("rooms")
                    .select("*")
                    .eq("code", normalizedCode)
                    .maybeSingle();

                if (!isMounted) return;

                if (!room) {
                    setError(`ไม่พบห้องเกมรหัส "${normalizedCode}" กรุณาตรวจสอบรหัสห้องอีกครั้ง`);
                    setCheckingSession(false);
                    return;
                }

                const typedRoom = room as RoomRecord;
                cachedRoomRef.current = typedRoom;
                roomIdRef.current = typedRoom.id;

                // Only query `players` if this browser ALREADY has a saved session_id (saves 1,000 DB reads on fresh QR scans!)
                const existingSessionId = getExistingSessionId();
                if (existingSessionId) {
                    const { data: existingPlayer } = await supabase
                        .from("players")
                        .select("id, room_id, name, avatar, score, combo, joined_at, session_id")
                        .eq("room_id", typedRoom.id)
                        .eq("session_id", existingSessionId)
                        .maybeSingle();

                    if (!isMounted) return;

                    if (existingPlayer) {
                        const p = existingPlayer as PlayerRecord;
                        playerRecordRef.current = p;
                        setName(p.name);
                        setAvatar(p.avatar);
                        setPlayerId(p.id);
                        setDisplayedScore(p.score || 0);
                        setDisplayedCombo(p.combo || 0);
                        displayedScoreRef.current = p.score || 0;
                        displayedComboRef.current = p.combo || 0;
                        setJoined(true);
                        setCheckingSession(false);
                        return;
                    }
                }

                if (typedRoom.status === "FINISHED") {
                    setError("เกมในห้องนี้จบลงแล้ว");
                } else if (typedRoom.status !== "WAITING") {
                    setError("เกมในห้องนี้เริ่มไปแล้ว กรุณารอรอบถัดไป");
                }
            } catch (err) {
                console.warn("Session check error:", err);
            } finally {
                if (isMounted) setCheckingSession(false);
            }
        };

        checkExistingSession();
        return () => {
            isMounted = false;
        };
    }, [normalizedCode]);

    // Step 2 after Join: Single Read-Only Downlink WebSocket + Unsubscribed Uplink REST Channel (ZERO N^2 fan-out, ZERO postgres_changes!)
    useEffect(() => {
        if (!joined || !playerId) return;

        if (!isSupabaseConfigured()) {
            setIsRealtimeConnected(true);
            setPhase("WAITING");
            return;
        }

        let isMounted = true;

        // Unsubscribed Uplink channel (0 WebSockets, sends directly to Host via REST Broadcast!)
        const uplinkChannel = supabase.channel(getUplinkChannelName(normalizedCode), {
            config: { broadcast: { self: false, ack: false } },
        });
        uplinkChannelRef.current = uplinkChannel;

        // Announce join to Host IMMEDIATELY (~30ms, only Host receives it — 0 peer fan-out!)
        if (playerRecordRef.current) {
            sendToHostUplink(uplinkChannel, "player_joined", { player: playerRecordRef.current }, 2);
        }

        // Apply initial state immediately from cachedRoom if reconnecting mid-game
        const cached = cachedRoomRef.current;
        if (cached) {
            if (cached.status === "FINISHED") {
                applyCompactFinish(cached.settings?.finishSnapshot, playerId);
            } else if (cached.status === "PLAYING") {
                const s = cached.settings;
                if (s?.phase === "REVEAL" && s.revealSnapshot) {
                    applyCompactReveal(s.revealSnapshot, playerId);
                } else if (s?.phase === "QUESTION" && s.currentQuestion) {
                    const elapsed = s.questionStartedAt ? Date.now() - s.questionStartedAt : 0;
                    const limitMs = (s.currentQuestion.time_limit || 15) * 1000;
                    enterQuestionPhase(
                        cached.current_question_index || 0,
                        s.currentQuestion,
                        s.totalQuestions || 0,
                        Math.max(0, limitMs - elapsed)
                    );
                }
            }
        }

        // Single Read-Only Downlink WebSocket (`quiz_down:${code}`) — receives ONLY Host's broadcasts!
        const downlinkChannel = supabase.channel(getDownlinkChannelName(normalizedCode), {
            config: { broadcast: { self: false, ack: false } },
        });

        downlinkChannel
            .on("broadcast", { event: "start_question" }, (msg) => {
                if (!isMounted) return;
                const payload = (msg?.payload ?? msg) as {
                    questionIndex: number;
                    totalQuestions?: number;
                    question?: PublicQuestionPayload;
                };
                if (!payload?.question) return;
                enterQuestionPhase(payload.questionIndex, payload.question, payload.totalQuestions || 0);
            })
            .on("broadcast", { event: "reveal_answer" }, (msg) => {
                if (!isMounted) return;
                const payload = (msg?.payload ?? msg) as CompactRevealPayload;
                applyCompactReveal(payload, playerId);
            })
            .on("broadcast", { event: "game_finished" }, (msg) => {
                if (!isMounted) return;
                const payload = (msg?.payload ?? msg) as CompactFinishPayload;
                applyCompactFinish(payload, playerId);
            })
            .on("broadcast", { event: "state_sync" }, (msg) => {
                if (!isMounted) return;
                const payload = (msg?.payload ?? msg) as {
                    phase?: PlayerPhase;
                    questionIndex?: number;
                    totalQuestions?: number;
                    remainingMs?: number;
                    question?: PublicQuestionPayload;
                    reveal?: CompactRevealPayload;
                    finish?: CompactFinishPayload;
                };
                if (!payload) return;
                if (payload.phase === "QUESTION" && payload.question) {
                    enterQuestionPhase(
                        payload.questionIndex || 0,
                        payload.question,
                        payload.totalQuestions || 0,
                        payload.remainingMs
                    );
                } else if (payload.phase === "REVEAL" && payload.reveal) {
                    applyCompactReveal(payload.reveal, playerId);
                } else if (payload.phase === "FINISHED") {
                    applyCompactFinish(payload.finish, playerId);
                }
            })
            .on("broadcast", { event: "room_reset" }, () => {
                if (!isMounted) return;
                handleKickedOrReset();
            })
            .subscribe((status) => {
                if (!isMounted) return;
                const connected = status === "SUBSCRIBED";
                setIsRealtimeConnected(connected);

                // Only request state sync if room was already PLAYING (never storm Host during WAITING lobby!)
                if (connected && cachedRoomRef.current?.status === "PLAYING") {
                    sendToHostUplink(uplinkChannel, "request_state", { playerId }, 0);
                }
            });

        // Resync seamlessly when user wakes phone screen during active gameplay
        const onVisibilityChange = () => {
            if (document.visibilityState === "visible" && phaseRef.current !== "WAITING") {
                sendToHostUplink(uplinkChannel, "request_state", { playerId }, 0);
            }
        };
        document.addEventListener("visibilitychange", onVisibilityChange);

        return () => {
            isMounted = false;
            document.removeEventListener("visibilitychange", onVisibilityChange);
            supabase.removeChannel(downlinkChannel);
            supabase.removeChannel(uplinkChannel);
            uplinkChannelRef.current = null;
        };
    }, [joined, playerId, normalizedCode, enterQuestionPhase, applyCompactReveal, applyCompactFinish, handleKickedOrReset]);

    // Jittered HTTP Fallback Polling ONLY when WebSocket is disconnected (strict Wi-Fi firewall or WS quota overflow!)
    // Reads ONLY `rooms` (0 queries to `questions` or `players`!) with randomized jitter to prevent thundering herds.
    useEffect(() => {
        if (!joined || !playerId || isRealtimeConnected || !isSupabaseConfigured()) return;

        let active = true;
        let timerId: ReturnType<typeof setTimeout> | null = null;

        const pollOnce = async () => {
            if (!active) return;
            try {
                const { data: room } = await supabase
                    .from("rooms")
                    .select("status, current_question_index, settings")
                    .eq("code", normalizedCode)
                    .maybeSingle();

                if (!active || !room) return;
                const settings = (room.settings || {}) as NonNullable<RoomRecord["settings"]>;

                if (room.status === "FINISHED") {
                    applyCompactFinish(settings.finishSnapshot, playerId);
                    return;
                }

                if (room.status === "WAITING" && phaseRef.current !== "WAITING") {
                    handleKickedOrReset();
                    return;
                }

                if (room.status === "PLAYING") {
                    const dbIdx = room.current_question_index || 0;
                    if (settings.phase === "QUESTION" && settings.currentQuestion) {
                        if (phaseRef.current !== "QUESTION" || currentIndexRef.current !== dbIdx) {
                            const elapsed = settings.questionStartedAt ? Date.now() - settings.questionStartedAt : 0;
                            const limitMs = (settings.currentQuestion.time_limit || 15) * 1000;
                            enterQuestionPhase(
                                dbIdx,
                                settings.currentQuestion,
                                settings.totalQuestions || 0,
                                Math.max(0, limitMs - elapsed)
                            );
                        }
                    } else if (settings.phase === "REVEAL" && settings.revealSnapshot) {
                        applyCompactReveal(settings.revealSnapshot, playerId);
                    }
                }
            } catch {
                // Retry on next jittered tick
            } finally {
                if (active) {
                    const jitteredDelay = 2200 + Math.floor(Math.random() * 1400);
                    timerId = setTimeout(pollOnce, jitteredDelay);
                }
            }
        };

        timerId = setTimeout(pollOnce, 1200 + Math.floor(Math.random() * 1000));
        return () => {
            active = false;
            if (timerId) clearTimeout(timerId);
        };
    }, [
        joined,
        playerId,
        isRealtimeConnected,
        normalizedCode,
        enterQuestionPhase,
        applyCompactReveal,
        applyCompactFinish,
        handleKickedOrReset,
    ]);

    // High-precision local countdown timer (20fps GPU progress bar, zero drift)
    useEffect(() => {
        if (phase !== "QUESTION") return;

        const tick = () => {
            const remaining = Math.max(0, questionEndTimeRef.current - Date.now());
            const duration = Math.max(1000, questionDurationMsRef.current);
            setTimerProgress(remaining / duration);
            setTimeLeft(Math.ceil(remaining / 1000));
        };

        tick();
        const interval = setInterval(tick, 50);
        return () => clearInterval(interval);
    }, [phase, currentQuestionIndex]);

    const handleJoin = async (e?: React.FormEvent) => {
        if (e) e.preventDefault();
        const trimmedName = name.trim();
        if (!trimmedName) {
            setError("กรุณากรอกชื่อเล่นของคุณ");
            return;
        }
        if (loading) return;

        setLoading(true);
        setError("");

        const { sessionId, isNew } = getOrCreateSessionId();

        try {
            const { room, player, playerId: joinedPlayerId } = await joinGame(
                normalizedCode,
                trimmedName,
                avatar,
                sessionId,
                { cachedRoom: cachedRoomRef.current, isBrandNewSession: isNew }
            );
            cachedRoomRef.current = room;
            roomIdRef.current = room.id;
            playerRecordRef.current = player;
            setName(trimmedName);
            setPlayerId(joinedPlayerId);
            setDisplayedScore(player.score || 0);
            setDisplayedCombo(player.combo || 0);
            displayedScoreRef.current = player.score || 0;
            displayedComboRef.current = player.combo || 0;
            setJoined(true);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : "ไม่สามารถเข้าร่วมห้องได้ กรุณาลองใหม่");
        } finally {
            setLoading(false);
        }
    };

    // Answer Submission: 0ms UI lock-in + O(1) Uplink REST Broadcast to Host (ZERO DB writes under normal flow!)
    const handleSelectOption = async (selectedOptionStr: string) => {
        if (hasAnsweredRef.current || phaseRef.current !== "QUESTION") return;
        if (timeLeft !== null && timeLeft <= 0) return;
        if (!questionData || !playerId) return;

        const optionLetter = selectedOptionStr.trim().charAt(0).toUpperCase();
        const responseTime = Math.max(0.05, (Date.now() - questionStartTimeRef.current) / 1000);
        const timeLimit = questionData.time_limit || 15;

        // 1. Instant 0ms UI lock-in (NO spoiler, NO early score update!)
        hasAnsweredRef.current = true;
        selectedOptionRef.current = optionLetter;
        pendingChoiceRef.current = {
            questionId: questionData.id,
            selectedOption: optionLetter,
            responseTime,
            timeLimit,
        };
        setHasAnswered(true);
        setSelectedOption(optionLetter);

        if (!isSupabaseConfigured()) return;

        // 2. Send directly to Host via Uplink REST Broadcast (0 fan-out to other 999 players, 0 Postgres load!)
        const delivered = await sendToHostUplink(
            uplinkChannelRef.current,
            "player_answered",
            {
                playerId,
                questionId: questionData.id,
                selectedOption: optionLetter,
                responseTime: Number(responseTime.toFixed(2)),
            },
            1
        );

        // 3. Fallback ONLY if Uplink Broadcast failed after retry: write directly to `answers` so Host reconciles at Reveal
        if (!delivered && roomIdRef.current) {
            try {
                await recordAnswer(playerId, roomIdRef.current, questionData.id, optionLetter, false, responseTime, 0);
            } catch (err) {
                console.error("Fallback answer persistence failed:", err);
            }
        }
    };

    // ==========================================
    // SCREEN 0: CHECKING SESSION
    // ==========================================
    if (checkingSession) {
        return (
            <div className="min-h-[100dvh] bg-slate-950 text-white flex flex-col items-center justify-center p-4 gap-3">
                <Zap size={40} className="text-primary animate-pulse" />
                <p className="text-slate-300 font-bold">กำลังเชื่อมต่อห้อง {normalizedCode}...</p>
            </div>
        );
    }

    // ==========================================
    // SCREEN 1: JOIN ROOM (AFTER QR SCAN)
    // ==========================================
    if (!joined) {
        return (
            <div className="min-h-[100dvh] bg-gradient-to-b from-slate-950 via-slate-900 to-indigo-950 flex flex-col items-center justify-center p-4">
                <form
                    onSubmit={handleJoin}
                    className="glass-panel p-6 w-full max-w-sm flex flex-col items-center space-y-5 shadow-2xl"
                >
                    <div className="text-center space-y-1.5">
                        <h1 className="text-3xl font-extrabold italic text-white">
                            QUIZ <span className="text-primary">JUSTNEW</span>
                        </h1>
                        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-primary/15 border border-primary/30 text-xs font-bold text-rose-200 font-mono tracking-widest">
                            ROOM: {normalizedCode}
                        </div>
                    </div>

                    {error && (
                        <div className="text-red-300 text-sm font-bold bg-red-900/40 border border-red-500/40 p-3 rounded-xl w-full text-center">
                            {error}
                        </div>
                    )}

                    <div className="w-full space-y-1.5">
                        <label className="text-slate-300 font-bold text-sm">ชื่อเล่นของคุณ</label>
                        <input
                            type="text"
                            placeholder="พิมพ์ชื่อเล่น..."
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            autoFocus
                            className="w-full bg-slate-800/90 p-3.5 rounded-xl text-white outline-none border border-slate-600 focus:border-primary focus:ring-2 focus:ring-primary/30 text-lg transition"
                            maxLength={15}
                        />
                    </div>

                    <div className="w-full">
                        <label className="text-slate-300 font-bold text-sm block mb-2">เลือกตัวละคร</label>
                        <div className="grid grid-cols-4 gap-2">
                            {AVATARS.map((a) => (
                                <button
                                    type="button"
                                    key={a}
                                    onClick={() => setAvatar(a)}
                                    className={`text-3xl p-2.5 border-2 rounded-xl transition transform active:scale-90 ${
                                        avatar === a
                                            ? "bg-primary/25 border-primary scale-105 shadow-md"
                                            : "border-transparent bg-slate-800/80 hover:bg-slate-700"
                                    }`}
                                >
                                    {a}
                                </button>
                            ))}
                        </div>
                    </div>

                    <button
                        type="submit"
                        disabled={loading}
                        className="w-full bg-gradient-to-r from-primary to-rose-600 hover:from-rose-500 hover:to-primary disabled:opacity-50 text-white p-4 rounded-xl font-extrabold text-xl transition transform active:scale-95 shadow-lg"
                    >
                        {loading ? "กำลังเข้าห้อง..." : "เข้าร่วมห้อง"}
                    </button>
                </form>
            </div>
        );
    }

    // ==========================================
    // SCREEN 2: WAITING LOBBY
    // ==========================================
    if (phase === "WAITING") {
        return (
            <div className="min-h-[100dvh] bg-gradient-to-b from-slate-950 via-slate-900 to-indigo-950 text-white flex flex-col items-center justify-center p-6 text-center space-y-6">
                <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-800/90 border border-slate-700 text-xs font-semibold">
                    {isRealtimeConnected ? (
                        <>
                            <Wifi size={14} className="text-emerald-400" />
                            <span className="text-emerald-300">เชื่อมต่อห้อง {normalizedCode} แล้ว</span>
                        </>
                    ) : (
                        <>
                            <WifiOff size={14} className="text-amber-400 animate-pulse" />
                            <span className="text-amber-300">เชื่อมต่อโหมดสำรอง (พร้อมเล่น)</span>
                        </>
                    )}
                </div>

                <div className="text-7xl animate-bounce">{avatar}</div>
                <div className="space-y-1">
                    <h2 className="text-3xl font-extrabold">{name}</h2>
                    <p className="text-emerald-400 text-sm font-bold flex items-center justify-center gap-1.5">
                        <CheckCircle2 size={16} />
                        ชื่อของคุณขึ้นบนหน้าจอหลักแล้ว!
                    </p>
                </div>

                <div className="glass-panel px-6 py-4 rounded-2xl flex items-center gap-3">
                    <Zap className="text-amber-400 animate-pulse" />
                    <span className="text-lg font-bold text-white">รอพิธีกรกดเริ่มเกม...</span>
                </div>

                <p className="text-slate-400 text-sm">เตรียมนิ้วให้พร้อม มองที่หน้าจอหลักไว้เลย!</p>
            </div>
        );
    }

    // ==========================================
    // SCREEN 3: FINISHED
    // ==========================================
    if (phase === "FINISHED") {
        return (
            <div className="min-h-[100dvh] bg-gradient-to-b from-slate-950 via-slate-900 to-indigo-950 text-white flex flex-col items-center justify-center p-6 text-center space-y-5">
                <div className="flex items-center gap-2 text-amber-400">
                    <Trophy size={36} />
                    <h1 className="text-4xl font-extrabold italic">จบเกมแล้ว!</h1>
                </div>

                <div className="text-7xl animate-bounce-slow">{avatar}</div>
                <h2 className="text-2xl font-bold">{name}</h2>

                <div className="glass-panel p-6 w-full max-w-sm border-t-4 border-t-primary space-y-3">
                    {finalRank && (
                        <div className="inline-block px-4 py-1 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-300 font-extrabold text-sm">
                            อันดับที่ #{finalRank.rank.toLocaleString()} จาก {finalRank.totalPlayers.toLocaleString()} คน
                        </div>
                    )}
                    <p className="text-slate-400 text-xs uppercase tracking-widest">คะแนนรวมของคุณ</p>
                    <p className="text-5xl font-black font-mono text-white tabular-nums">{displayedScore}</p>
                    <div className="text-sm font-bold text-amber-400 flex items-center justify-center gap-1">
                        <Flame size={16} className="fill-amber-400" />
                        Combo ล่าสุด: x{displayedCombo}
                    </div>
                </div>

                <button
                    onClick={() => router.push("/")}
                    className="mt-4 px-8 py-4 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl font-bold transition active:scale-95"
                >
                    กลับหน้าแรก
                </button>
            </div>
        );
    }

    // ==========================================
    // SCREEN 4: PLAYING (QUESTION & REVEAL)
    // ==========================================
    const options = parseQuestionOptions(questionData?.options);
    const timerBarColor =
        timerProgress > 0.45 ? "bg-emerald-400" : timerProgress > 0.2 ? "bg-amber-400" : "bg-rose-500";
    const isTimedOutWaitingReveal = phase === "QUESTION" && !hasAnswered && timeLeft === 0;

    return (
        <div className="min-h-[100dvh] bg-slate-950 text-white flex flex-col p-4">
            {phase === "QUESTION" && (
                <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden mb-3">
                    <div
                        className={`h-full ${timerBarColor} origin-left transition-colors duration-300`}
                        style={{ transform: `scaleX(${Math.max(0, Math.min(1, timerProgress))})` }}
                    />
                </div>
            )}

            {/* Player HUD (Score is STRICTLY locked until REVEAL!) */}
            <div className="flex justify-between items-center mb-4 bg-slate-900 px-4 py-3 rounded-2xl border border-slate-800">
                <div className="flex items-center gap-2 font-bold min-w-0">
                    <span className="text-2xl shrink-0">{avatar}</span>
                    <div className="min-w-0">
                        <div className="truncate max-w-[100px] text-sm">{name}</div>
                        <div className="text-[11px] text-slate-400 font-mono">
                            ข้อ {currentQuestionIndex + 1}
                            {totalQuestions > 0 ? `/${totalQuestions}` : ""}
                        </div>
                    </div>
                </div>

                <div
                    className={`text-2xl font-black font-mono tabular-nums ${
                        phase === "REVEAL"
                            ? "text-amber-400 text-base"
                            : timeLeft !== null && timeLeft <= 3
                            ? "text-rose-500 animate-pulse"
                            : "text-primary"
                    }`}
                >
                    {phase === "REVEAL" ? "เฉลย!" : timeLeft !== null ? `${timeLeft}s` : ""}
                </div>

                <div className="text-right shrink-0">
                    <div className="text-amber-400 text-sm font-black font-mono tabular-nums">
                        {displayedScore} pts
                    </div>
                    {displayedCombo >= 2 && (
                        <div className="text-orange-400 text-[11px] font-bold flex items-center justify-end gap-0.5">
                            <Flame size={11} className="fill-orange-400" />x{displayedCombo}
                        </div>
                    )}
                </div>
            </div>

            {phase === "REVEAL" && revealFeedback ? (
                <div className="flex-1 flex flex-col items-center justify-center text-center space-y-5 animate-pop-in px-2">
                    {revealFeedback.isCorrect ? (
                        <>
                            <div className="w-24 h-24 rounded-full bg-emerald-500/20 border-2 border-emerald-400 flex items-center justify-center shadow-[0_0_40px_rgba(16,185,129,0.35)]">
                                <CheckCircle2 size={56} className="text-emerald-400" />
                            </div>
                            <h2 className="text-4xl font-extrabold text-emerald-400">ตอบถูกต้อง! 🎉</h2>
                            <div className="inline-flex items-center gap-2 bg-emerald-500/20 border border-emerald-400/50 px-6 py-2.5 rounded-2xl">
                                <Sparkles className="text-amber-300" size={22} />
                                <span className="text-3xl font-black font-mono text-white">
                                    +{revealFeedback.delta} คะแนน
                                </span>
                            </div>
                        </>
                    ) : revealFeedback.selectedOption ? (
                        <>
                            <div className="w-24 h-24 rounded-full bg-rose-500/20 border-2 border-rose-500 flex items-center justify-center">
                                <XCircle size={56} className="text-rose-400" />
                            </div>
                            <h2 className="text-3xl font-extrabold text-rose-400">ยังไม่ถูกนะ!</h2>
                            <p className="text-slate-400 text-sm">
                                คุณเลือกข้อ <span className="font-bold text-white">{revealFeedback.selectedOption}</span> (+0 คะแนน)
                            </p>
                        </>
                    ) : (
                        <>
                            <div className="w-24 h-24 rounded-full bg-amber-500/20 border-2 border-amber-500 flex items-center justify-center">
                                <Clock size={52} className="text-amber-400" />
                            </div>
                            <h2 className="text-3xl font-extrabold text-amber-400">ตอบไม่ทันเวลา!</h2>
                        </>
                    )}

                    <div className="w-full max-w-sm bg-slate-900 border border-slate-700 rounded-2xl p-4 space-y-1">
                        <div className="text-xs text-slate-400 uppercase tracking-wider">คำตอบที่ถูกต้อง</div>
                        <div className="text-lg font-extrabold text-emerald-300">
                            {revealFeedback.correctOptionText}
                        </div>
                    </div>

                    {revealFeedback.rank && revealFeedback.totalPlayers && (
                        <div className="px-4 py-2 rounded-full bg-slate-800 border border-slate-700 text-sm font-bold text-slate-200">
                            อันดับปัจจุบัน:{" "}
                            <span className="text-amber-400 font-mono">#{revealFeedback.rank.toLocaleString()}</span> /{" "}
                            {revealFeedback.totalPlayers.toLocaleString()}
                        </div>
                    )}

                    <p className="text-slate-400 text-sm animate-pulse">รอพิธีกรไปข้อถัดไป...</p>
                </div>
            ) : hasAnswered || isTimedOutWaitingReveal ? (
                <div className="flex-1 flex flex-col items-center justify-center text-center space-y-5 animate-pop-in px-4">
                    {hasAnswered ? (
                        <>
                            <div className="w-24 h-24 rounded-full bg-secondary/20 border-2 border-secondary flex items-center justify-center shadow-[0_0_30px_rgba(24,144,255,0.3)]">
                                <Lock size={44} className="text-secondary" />
                            </div>
                            <h2 className="text-3xl font-extrabold text-white">ล็อกคำตอบแล้ว!</h2>
                            {selectedOption && (
                                <div className="px-5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-lg font-bold">
                                    คุณเลือกข้อ{" "}
                                    <span className="text-primary text-2xl font-black ml-1">{selectedOption}</span>
                                </div>
                            )}
                            <p className="text-slate-400 text-base">
                                ลุ้นผลคะแนนพร้อมกันตอนเฉลยบนหน้าจอหลัก...
                            </p>
                        </>
                    ) : (
                        <>
                            <div className="w-24 h-24 rounded-full bg-amber-500/20 border-2 border-amber-500 flex items-center justify-center">
                                <Clock size={48} className="text-amber-400" />
                            </div>
                            <h2 className="text-3xl font-extrabold text-amber-400">หมดเวลา!</h2>
                            <p className="text-slate-400">รอเฉลยคำตอบสักครู่...</p>
                        </>
                    )}
                </div>
            ) : (
                <div className="flex-1 flex flex-col space-y-3">
                    {questionData && (
                        <div className="bg-slate-900 p-4 rounded-2xl border border-slate-700/80 shadow-md text-center text-lg font-bold leading-snug">
                            {questionData.text}
                        </div>
                    )}

                    <div className="flex-1 flex flex-col gap-3">
                        {options.length > 0
                            ? options.map((optStr, idx) => {
                                  const style = OPTION_STYLES[idx % 4];
                                  const letter = optStr.trim().charAt(0);
                                  const body = optStr.replace(/^[A-Da-d][\.\)]\s*/, "").trim();
                                  return (
                                      <button
                                          key={idx}
                                          onClick={() => handleSelectOption(optStr)}
                                          className={`flex-1 min-h-[72px] ${style.bg} ${style.border} rounded-2xl flex items-center justify-start px-5 border-b-[6px] active:border-b-0 active:translate-y-1.5 transition-transform duration-75 py-3 gap-4 touch-manipulation select-none`}
                                      >
                                          <span className="w-11 h-11 rounded-xl bg-black/20 flex items-center justify-center text-2xl font-black text-white shrink-0">
                                              {letter}
                                          </span>
                                          <span className="text-lg font-bold text-white text-left leading-tight break-words">
                                              {body || optStr}
                                          </span>
                                      </button>
                                  );
                              })
                            : ["A", "B", "C", "D"].map((opt, idx) => {
                                  const style = OPTION_STYLES[idx % 4];
                                  return (
                                      <button
                                          key={opt}
                                          onClick={() => handleSelectOption(`${opt}. `)}
                                          className={`flex-1 min-h-[72px] ${style.bg} ${style.border} rounded-2xl flex items-center justify-center border-b-[6px] active:border-b-0 active:translate-y-1.5 transition-transform duration-75 touch-manipulation select-none`}
                                      >
                                          <span className="text-5xl font-black text-white drop-shadow-md">{opt}</span>
                                      </button>
                                  );
                              })}
                    </div>
                </div>
            )}
        </div>
    );
}

export default function PlayerJoin() {
    return (
        <Suspense
            fallback={
                <div className="min-h-[100dvh] bg-slate-950 text-white flex flex-col items-center justify-center gap-3">
                    <Zap size={40} className="text-primary animate-pulse" />
                    <p className="text-slate-300 font-bold">กำลังโหลดห้องเกม...</p>
                </div>
            }
        >
            <PlayerGameInner />
        </Suspense>
    );
}
