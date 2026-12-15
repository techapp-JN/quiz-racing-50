"use client";

import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { useParams, useRouter } from "next/navigation";
import { QRCodeSVG } from "qrcode.react";
import {
    Users,
    Play,
    CheckCircle,
    Trash2,
    Copy,
    Check,
    RefreshCw,
    Wifi,
    WifiOff,
    Eye,
    ArrowRight,
    Trophy,
    Flame,
    Zap,
    Search,
} from "lucide-react";
import { supabase, isSupabaseConfigured } from "@/lib/supabase";
import {
    PlayerRecord,
    QuestionRecord,
    AnswerPayload,
    TopPlayerEntry,
    CompactRevealPayload,
    CompactFinishPayload,
    PublicQuestionPayload,
    DEFAULT_MAX_PLAYERS,
    calculateScore,
    parseQuestionOptions,
    normalizeRoomCode,
    getDownlinkChannelName,
    getUplinkChannelName,
    buildRankCurve,
    fetchRoomPlayersPaginated,
    batchInsertAnswers,
    persistPlayerScores,
} from "@/lib/services";
import confetti from "canvas-confetti";
import type { RealtimeChannel } from "@supabase/supabase-js";

type GamePhase = "WAITING" | "QUESTION" | "REVEAL" | "FINISHED";

const LOBBY_RENDER_LIMIT = 60;
const FINISHED_DEFAULT_LIMIT = 100;

const OPTION_STYLES = [
    { letter: "A", bg: "bg-rose-500", bar: "bg-rose-500", border: "border-rose-700" },
    { letter: "B", bg: "bg-blue-500", bar: "bg-blue-500", border: "border-blue-700" },
    { letter: "C", bg: "bg-amber-500", bar: "bg-amber-500", border: "border-amber-700" },
    { letter: "D", bg: "bg-emerald-500", bar: "bg-emerald-500", border: "border-emerald-700" },
];

export default function HostRoom() {
    const params = useParams() as { roomCode: string };
    const normalizedCode = normalizeRoomCode(params.roomCode);
    const router = useRouter();

    const [loading, setLoading] = useState(true);
    const [phase, setPhase] = useState<GamePhase>("WAITING");
    const [questions, setQuestions] = useState<QuestionRecord[]>([]);
    const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
    const [timeLeft, setTimeLeft] = useState(0);
    const [timerProgress, setTimerProgress] = useState(1);

    // High-scale windowed UI state (decoupled from 1,000+ raw Map mutations!)
    const [playerCount, setPlayerCount] = useState(0);
    const [lobbyVisiblePlayers, setLobbyVisiblePlayers] = useState<PlayerRecord[]>([]);
    const [top10, setTop10] = useState<TopPlayerEntry[]>([]);
    const [finishedPlayers, setFinishedPlayers] = useState<PlayerRecord[]>([]);
    const [finishedSearch, setFinishedSearch] = useState("");
    const [showAllFinished, setShowAllFinished] = useState(false);

    const [answersCount, setAnswersCount] = useState(0);
    const [optionCounts, setOptionCounts] = useState<Record<string, number>>({ A: 0, B: 0, C: 0, D: 0 });
    const [joinUrl, setJoinUrl] = useState("");
    const [copied, setCopied] = useState(false);
    const [isRealtimeConnected, setIsRealtimeConnected] = useState(false);
    const [isSyncingPlayers, setIsSyncingPlayers] = useState(false);

    // O(1) Mutable Stores & Refs (prevent 1,000x React re-renders & stale closures)
    const roomIdRef = useRef<string | null>(null);
    const downlinkRef = useRef<RealtimeChannel | null>(null);
    const uplinkRef = useRef<RealtimeChannel | null>(null);
    const phaseRef = useRef<GamePhase>("WAITING");
    const questionsRef = useRef<QuestionRecord[]>([]);
    const currentIndexRef = useRef<number>(0);

    // O(1) Map of all players in this room (supports 1,000+ seamlessly)
    const playersMapRef = useRef<Map<string, PlayerRecord>>(new Map());
    const recentJoinIdsRef = useRef<string[]>([]);
    const basePlayersSnapshotRef = useRef<Map<string, { score: number; combo: number }>>(new Map());
    const roundAnswersRef = useRef<Map<string, AnswerPayload>>(new Map());

    const playersDirtyRef = useRef(false);
    const answersDirtyRef = useRef(false);
    const lastSyncedJoinedAtRef = useRef<string | null>(null);
    const revealedIndexRef = useRef<number>(-1);
    const questionEndTimeRef = useRef<number>(0);
    const questionDurationMsRef = useRef<number>(15000);
    const autoRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastRevealPayloadRef = useRef<CompactRevealPayload | null>(null);
    const lastFinishPayloadRef = useRef<CompactFinishPayload | null>(null);
    const lastStateSyncSentAtRef = useRef<number>(0);
    const stateSyncPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => { phaseRef.current = phase; }, [phase]);
    useEffect(() => { questionsRef.current = questions; }, [questions]);
    useEffect(() => { currentIndexRef.current = currentQuestionIndex; }, [currentQuestionIndex]);

    // Client-only Join URL (prevents SSR hydration mismatch on QR code)
    useEffect(() => {
        if (typeof window !== "undefined") {
            setJoinUrl(`${window.location.origin}/game/${normalizedCode}`);
        }
    }, [normalizedCode]);

    // Helper: push a player into the O(1) Map and mark dirty for batched 120ms UI flush
    const upsertPlayerInMap = useCallback((incoming: PlayerRecord, markAsRecent = true) => {
        if (!incoming || !incoming.id) return;
        const activeRoomId = roomIdRef.current;
        if (activeRoomId && incoming.room_id && incoming.room_id !== activeRoomId) return;

        if (incoming.room_id === null) {
            if (playersMapRef.current.delete(incoming.id)) {
                recentJoinIdsRef.current = recentJoinIdsRef.current.filter((id) => id !== incoming.id);
                playersDirtyRef.current = true;
            }
            return;
        }

        const existing = playersMapRef.current.get(incoming.id);
        if (!existing) {
            playersMapRef.current.set(incoming.id, {
                ...incoming,
                score: incoming.score || 0,
                combo: incoming.combo || 0,
            });
            if (markAsRecent) {
                recentJoinIdsRef.current.push(incoming.id);
                if (recentJoinIdsRef.current.length > LOBBY_RENDER_LIMIT * 2) {
                    recentJoinIdsRef.current = recentJoinIdsRef.current.slice(-LOBBY_RENDER_LIMIT);
                }
            }
        } else {
            // Preserve live scores during active gameplay
            playersMapRef.current.set(incoming.id, {
                ...existing,
                name: incoming.name || existing.name,
                avatar: incoming.avatar || existing.avatar,
                score: phaseRef.current === "WAITING" ? (incoming.score ?? existing.score) : existing.score,
                combo: phaseRef.current === "WAITING" ? (incoming.combo ?? existing.combo) : existing.combo,
                joined_at: incoming.joined_at || existing.joined_at,
                session_id: incoming.session_id ?? existing.session_id,
            });
        }

        if (incoming.joined_at) {
            if (!lastSyncedJoinedAtRef.current || incoming.joined_at > lastSyncedJoinedAtRef.current) {
                lastSyncedJoinedAtRef.current = incoming.joined_at;
            }
        }
        playersDirtyRef.current = true;
    }, []);

    // Flush visible lobby roster (newest 60 players) + count in one cheap React update
    const flushLobbyPlayersNow = useCallback(() => {
        const map = playersMapRef.current;
        setPlayerCount(map.size);

        // Show newest joined players first so people scanning QR immediately see their name at the top!
        const seen = new Set<string>();
        const visible: PlayerRecord[] = [];
        const recentIds = recentJoinIdsRef.current;
        for (let i = recentIds.length - 1; i >= 0 && visible.length < LOBBY_RENDER_LIMIT; i--) {
            const id = recentIds[i];
            if (seen.has(id)) continue;
            const p = map.get(id);
            if (p) {
                seen.add(id);
                visible.push(p);
            }
        }
        if (visible.length < Math.min(LOBBY_RENDER_LIMIT, map.size)) {
            const all = Array.from(map.values());
            for (let i = all.length - 1; i >= 0 && visible.length < LOBBY_RENDER_LIMIT; i--) {
                const p = all[i];
                if (!seen.has(p.id)) {
                    seen.add(p.id);
                    visible.push(p);
                }
            }
        }
        setLobbyVisiblePlayers(visible);
        playersDirtyRef.current = false;
    }, []);

    // Broadcast to all 1,000 players on Downlink channel (`quiz_down:${code}`)
    const broadcastDownlink = useCallback((event: string, payload: Record<string, unknown>) => {
        const ch = downlinkRef.current;
        if (!ch) return;
        ch.send({
            type: "broadcast",
            event,
            payload,
        }).catch((err) => console.warn(`Downlink ${event} warning:`, err));
    }, []);

    // Throttled state_sync responder (prevents 500 simultaneous wake-ups from triggering 500 broadcasts!)
    const triggerThrottledStateSync = useCallback(() => {
        const sendNow = () => {
            lastStateSyncSentAtRef.current = Date.now();
            const currentPhase = phaseRef.current;
            const idx = currentIndexRef.current;
            const q = questionsRef.current[idx];

            if (currentPhase === "QUESTION" && q) {
                const remainingMs = Math.max(0, questionEndTimeRef.current - Date.now());
                broadcastDownlink("state_sync", {
                    phase: "QUESTION",
                    questionIndex: idx,
                    totalQuestions: questionsRef.current.length,
                    remainingMs,
                    question: {
                        id: q.id,
                        text: q.text,
                        options: parseQuestionOptions(q.options),
                        time_limit: q.time_limit || 15,
                        sort_order: q.sort_order ?? idx,
                    } as PublicQuestionPayload,
                });
            } else if (currentPhase === "REVEAL" && lastRevealPayloadRef.current) {
                broadcastDownlink("state_sync", {
                    phase: "REVEAL",
                    questionIndex: idx,
                    totalQuestions: questionsRef.current.length,
                    reveal: lastRevealPayloadRef.current,
                });
            } else if (currentPhase === "FINISHED" && lastFinishPayloadRef.current) {
                broadcastDownlink("state_sync", {
                    phase: "FINISHED",
                    finish: lastFinishPayloadRef.current,
                });
            }
        };

        const elapsed = Date.now() - lastStateSyncSentAtRef.current;
        if (elapsed >= 1500) {
            if (stateSyncPendingTimerRef.current) {
                clearTimeout(stateSyncPendingTimerRef.current);
                stateSyncPendingTimerRef.current = null;
            }
            sendNow();
        } else if (!stateSyncPendingTimerRef.current) {
            stateSyncPendingTimerRef.current = setTimeout(() => {
                stateSyncPendingTimerRef.current = null;
                sendNow();
            }, 1500 - elapsed);
        }
    }, [broadcastDownlink]);

    // Incremental / full DB player sync (supports >1,000 players via pagination & delta queries)
    const syncPlayersFromDb = useCallback(
        async (fullRefresh = false) => {
            if (!isSupabaseConfigured() || !roomIdRef.current) return;
            if (fullRefresh) setIsSyncingPlayers(true);
            try {
                const rows = await fetchRoomPlayersPaginated(
                    roomIdRef.current,
                    fullRefresh ? null : lastSyncedJoinedAtRef.current
                );
                if (rows.length > 0) {
                    for (const row of rows) {
                        upsertPlayerInMap(row, true);
                    }
                    flushLobbyPlayersNow();
                } else if (fullRefresh) {
                    flushLobbyPlayersNow();
                }
            } catch (err) {
                console.warn("Incremental player sync error:", err);
            } finally {
                if (fullRefresh) setIsSyncingPlayers(false);
            }
        },
        [upsertPlayerInMap, flushLobbyPlayersNow]
    );

    // Compute compact reveal snapshot (~2.5 KB max even for 10,000 players!) in < 2ms
    const computeRevealData = useCallback(
        (q: QuestionRecord, qIndex: number, answersMap: Map<string, AnswerPayload>) => {
            const counts: Record<string, number> = { A: 0, B: 0, C: 0, D: 0 };
            const changedPlayers: PlayerRecord[] = [];
            const updatedAll: PlayerRecord[] = [];
            const deltasById = new Map<string, number>();
            const correctLetter = q.correct_answer.toUpperCase();

            // Count every submitted answer (including any player whose join broadcast raced)
            answersMap.forEach((ans) => {
                const letter = (ans.selectedOption || "").charAt(0).toUpperCase();
                if (letter in counts) counts[letter] += 1;
            });

            playersMapRef.current.forEach((player, id) => {
                const base = basePlayersSnapshotRef.current.get(id) || {
                    score: player.score || 0,
                    combo: player.combo || 0,
                };
                const ans = answersMap.get(id);
                let newScore = base.score;
                let newCombo = 0;
                let delta = 0;

                if (ans) {
                    const letter = (ans.selectedOption || "").charAt(0).toUpperCase();
                    const isCorrect = letter === correctLetter;
                    if (isCorrect) {
                        delta =
                            typeof ans.scoreAwarded === "number" && ans.scoreAwarded > 0
                                ? ans.scoreAwarded
                                : calculateScore(true, ans.responseTime, q.time_limit);
                        newScore = base.score + delta;
                        newCombo = base.combo + 1;
                    }
                }

                const updated: PlayerRecord = {
                    ...player,
                    score: newScore,
                    combo: newCombo,
                };
                playersMapRef.current.set(id, updated);
                updatedAll.push(updated);
                deltasById.set(id, delta);

                if (newScore !== base.score || newCombo !== base.combo) {
                    changedPlayers.push(updated);
                }
            });

            updatedAll.sort((a, b) => (b.score || 0) - (a.score || 0));

            const topEntries: TopPlayerEntry[] = updatedAll.slice(0, 10).map((p) => ({
                id: p.id,
                name: p.name,
                avatar: p.avatar,
                score: p.score || 0,
                combo: p.combo || 0,
                delta: deltasById.get(p.id) || 0,
            }));

            const rankCurve = buildRankCurve(updatedAll, 150);
            const options = parseQuestionOptions(q.options);
            const correctOptionText =
                options.find((o) => o.trim().toUpperCase().startsWith(correctLetter)) || correctLetter;

            const revealPayload: CompactRevealPayload = {
                questionIndex: qIndex,
                questionId: q.id,
                correctAnswer: correctLetter,
                correctOptionText,
                optionCounts: counts,
                totalPlayers: updatedAll.length,
                topPlayers: topEntries,
                rankCurve,
            };

            return {
                revealPayload,
                topEntries,
                counts,
                changedPlayers,
            };
        },
        []
    );

    // Reveal the answer & commit scores ONLY NOW (instant ~2.5 KB broadcast + chunked background DB persistence)
    const revealAnswer = useCallback(async () => {
        const qIndex = currentIndexRef.current;
        const q = questionsRef.current[qIndex];
        if (!q || phaseRef.current !== "QUESTION") return;
        if (revealedIndexRef.current === qIndex) return;

        revealedIndexRef.current = qIndex;
        if (autoRevealTimerRef.current) {
            clearTimeout(autoRevealTimerRef.current);
            autoRevealTimerRef.current = null;
        }

        // 1. Instant local computation (<2ms for 1,000 players) + ~2.5 KB Downlink Broadcast!
        const initial = computeRevealData(q, qIndex, roundAnswersRef.current);
        lastRevealPayloadRef.current = initial.revealPayload;

        setPhase("REVEAL");
        phaseRef.current = "REVEAL";
        setTimeLeft(0);
        setTimerProgress(0);
        setTop10(initial.topEntries);
        setOptionCounts(initial.counts);
        setAnswersCount(roundAnswersRef.current.size);

        broadcastDownlink("reveal_answer", initial.revealPayload as unknown as Record<string, unknown>);

        if (!isSupabaseConfigured() || !roomIdRef.current) return;

        const activeRoomId = roomIdRef.current;
        const correctLetter = q.correct_answer.toUpperCase();

        // 2. Background DB persistence (non-blocking!):
        //    - Merge any direct-DB fallback answers
        //    - Batch-insert uplink answers in chunks of 500
        //    - Batch-upsert ONLY changed player scores in chunks of 250
        //    - Save compact revealSnapshot into rooms.settings for disconnected REST fallback clients
        try {
            await new Promise((r) => setTimeout(r, 250));

            const { data: existingDbAnswers } = await supabase
                .from("answers")
                .select("player_id, selected_option, response_time, score_awarded")
                .eq("room_id", activeRoomId)
                .eq("question_id", q.id);

            const alreadyInDbIds = new Set<string>();
            let hasNewFallbackFromDb = false;

            if (existingDbAnswers && existingDbAnswers.length > 0) {
                for (const row of existingDbAnswers) {
                    alreadyInDbIds.add(row.player_id);
                    if (!roundAnswersRef.current.has(row.player_id)) {
                        hasNewFallbackFromDb = true;
                        const letter = (row.selected_option || "").charAt(0).toUpperCase();
                        const isCorrect = letter === correctLetter;
                        const responseTime =
                            typeof row.response_time === "number" ? row.response_time : q.time_limit / 2;
                        roundAnswersRef.current.set(row.player_id, {
                            playerId: row.player_id,
                            questionId: q.id,
                            selectedOption: letter,
                            isCorrect,
                            responseTime,
                            scoreAwarded:
                                typeof row.score_awarded === "number" && row.score_awarded > 0
                                    ? row.score_awarded
                                    : calculateScore(isCorrect, responseTime, q.time_limit),
                        });
                    }
                }
            }

            let finalReveal = initial;
            if (hasNewFallbackFromDb && currentIndexRef.current === qIndex && phaseRef.current === "REVEAL") {
                finalReveal = computeRevealData(q, qIndex, roundAnswersRef.current);
                lastRevealPayloadRef.current = finalReveal.revealPayload;
                setTop10(finalReveal.topEntries);
                setOptionCounts(finalReveal.counts);
                setAnswersCount(roundAnswersRef.current.size);
            }

            // Prepare batch insert rows for all answers received via Uplink Broadcast (excluding fallback DB rows)
            const answersToInsert: Array<{
                player_id: string;
                room_id: string;
                question_id: string;
                selected_option: string;
                is_correct: boolean;
                response_time: number;
                score_awarded: number;
            }> = [];

            roundAnswersRef.current.forEach((ans, pid) => {
                if (alreadyInDbIds.has(pid)) return;
                const letter = (ans.selectedOption || "").charAt(0).toUpperCase();
                const isCorrect = letter === correctLetter;
                const responseTime = Number((ans.responseTime || 0).toFixed(2));
                const awarded = isCorrect
                    ? typeof ans.scoreAwarded === "number" && ans.scoreAwarded > 0
                        ? ans.scoreAwarded
                        : calculateScore(true, responseTime, q.time_limit)
                    : 0;
                answersToInsert.push({
                    player_id: pid,
                    room_id: activeRoomId,
                    question_id: q.id,
                    selected_option: letter,
                    is_correct: isCorrect,
                    response_time: responseTime,
                    score_awarded: awarded,
                });
            });

            await Promise.all([
                supabase
                    .from("rooms")
                    .update({
                        settings: {
                            maxPlayers: DEFAULT_MAX_PLAYERS,
                            phase: "REVEAL",
                            questionIndex: qIndex,
                            totalQuestions: questionsRef.current.length,
                            revealSnapshot: finalReveal.revealPayload,
                        },
                    })
                    .eq("id", activeRoomId),
                batchInsertAnswers(answersToInsert),
                persistPlayerScores(finalReveal.changedPlayers),
            ]);
        } catch (err) {
            console.error("Reveal batch persistence error:", err);
        }
    }, [broadcastDownlink, computeRevealData]);

    // O(1) incoming answer handler (flushed to React every 100ms, never 1,000 renders/sec!)
    const registerIncomingAnswer = useCallback((ans: AnswerPayload) => {
        if (phaseRef.current !== "QUESTION") return;
        const currentQ = questionsRef.current[currentIndexRef.current];
        if (!currentQ || ans.questionId !== currentQ.id) return;
        if (!ans.playerId || roundAnswersRef.current.has(ans.playerId)) return;

        const letter = (ans.selectedOption || "").charAt(0).toUpperCase();
        const isCorrect = letter === currentQ.correct_answer.toUpperCase();
        const responseTime = typeof ans.responseTime === "number" ? ans.responseTime : currentQ.time_limit / 2;
        const scoreAwarded = calculateScore(isCorrect, responseTime, currentQ.time_limit);

        roundAnswersRef.current.set(ans.playerId, {
            playerId: ans.playerId,
            questionId: currentQ.id,
            selectedOption: letter,
            isCorrect,
            responseTime,
            scoreAwarded,
        });
        answersDirtyRef.current = true;
    }, []);

    // Batched UI Flusher (120ms tick): guarantees silky 60fps even when 1,000 players join or answer at once!
    useEffect(() => {
        const interval = setInterval(() => {
            if (playersDirtyRef.current) {
                flushLobbyPlayersNow();
            }
            if (answersDirtyRef.current) {
                answersDirtyRef.current = false;
                const count = roundAnswersRef.current.size;
                setAnswersCount(count);

                const totalPlayers = playersMapRef.current.size;
                if (
                    phaseRef.current === "QUESTION" &&
                    totalPlayers > 0 &&
                    count >= totalPlayers &&
                    !autoRevealTimerRef.current
                ) {
                    autoRevealTimerRef.current = setTimeout(() => {
                        autoRevealTimerRef.current = null;
                        revealAnswer();
                    }, 450);
                }
            }
        }, 120);

        return () => clearInterval(interval);
    }, [flushLobbyPlayersNow, revealAnswer]);

    // Main Asymmetric Realtime & Room Init Effect (ZERO postgres_changes during gameplay!)
    useEffect(() => {
        if (!isSupabaseConfigured()) {
            const mockQs: QuestionRecord[] = [
                {
                    id: "q1",
                    text: "ข้อใดเป็น Outcome?",
                    options: JSON.stringify([
                        "A. จำนวนผู้เข้าร่วม",
                        "B. รายงานที่จัดทำ",
                        "C. ผู้เข้าร่วมมีความรู้เพิ่มขึ้น",
                        "D. จำนวนเอกสาร",
                    ]),
                    correct_answer: "C",
                    time_limit: 10,
                    sort_order: 0,
                },
                {
                    id: "q2",
                    text: "สีใดไม่ใช่แม่สี?",
                    options: JSON.stringify(["A. แดง", "B. เหลือง", "C. น้ำเงิน", "D. เขียว"]),
                    correct_answer: "D",
                    time_limit: 10,
                    sort_order: 1,
                },
            ];
            const mockPs: PlayerRecord[] = [
                { id: "1", room_id: normalizedCode, name: "Somchai", avatar: "🚗", score: 0, combo: 0 },
                { id: "2", room_id: normalizedCode, name: "Anan", avatar: "🚕", score: 0, combo: 0 },
                { id: "3", room_id: normalizedCode, name: "Nida", avatar: "🏎️", score: 0, combo: 0 },
            ];
            playersMapRef.current.clear();
            recentJoinIdsRef.current = [];
            mockPs.forEach((p) => upsertPlayerInMap(p, true));
            setQuestions(mockQs);
            questionsRef.current = mockQs;
            flushLobbyPlayersNow();
            setIsRealtimeConnected(true);
            setLoading(false);
            return;
        }

        let isMounted = true;

        setLoading(true);
        playersMapRef.current.clear();
        recentJoinIdsRef.current = [];
        roundAnswersRef.current.clear();
        basePlayersSnapshotRef.current.clear();
        lastSyncedJoinedAtRef.current = null;
        revealedIndexRef.current = -1;
        setPlayerCount(0);
        setLobbyVisiblePlayers([]);
        setQuestions([]);
        setAnswersCount(0);
        setTimeLeft(0);
        setPhase("WAITING");

        let upReady = false;
        let downReady = false;
        const updateConnStatus = () => {
            if (isMounted) setIsRealtimeConnected(upReady && downReady);
        };

        // Channel 1: UPLINK (`quiz_up`) — ONLY Host subscribes! Receives player joins/answers with zero peer fan-out!
        const uplinkChannel = supabase.channel(getUplinkChannelName(normalizedCode), {
            config: { broadcast: { self: false, ack: false } },
        });
        uplinkRef.current = uplinkChannel;

        uplinkChannel
            .on("broadcast", { event: "player_joined" }, (msg) => {
                if (!isMounted) return;
                const payload = (msg?.payload ?? msg) as { player?: PlayerRecord };
                if (payload?.player) {
                    upsertPlayerInMap(payload.player, true);
                }
            })
            .on("broadcast", { event: "player_answered" }, (msg) => {
                if (!isMounted) return;
                const payload = (msg?.payload ?? msg) as AnswerPayload;
                if (payload?.playerId && payload?.questionId) {
                    registerIncomingAnswer(payload);
                }
            })
            .on("broadcast", { event: "request_state" }, () => {
                if (!isMounted) return;
                if (phaseRef.current !== "WAITING") {
                    triggerThrottledStateSync();
                }
            })
            .subscribe((status) => {
                upReady = status === "SUBSCRIBED";
                updateConnStatus();
            });

        // Channel 2: DOWNLINK (`quiz_down`) — ONLY Host broadcasts to all 1,000 listening players!
        const downlinkChannel = supabase.channel(getDownlinkChannelName(normalizedCode), {
            config: { broadcast: { self: false, ack: false } },
        });
        downlinkRef.current = downlinkChannel;

        downlinkChannel.subscribe((status) => {
            downReady = status === "SUBSCRIBED";
            updateConnStatus();
        });

        // Fetch initial room, questions, and paginated players
        const initRoom = async () => {
            const { data: room } = await supabase
                .from("rooms")
                .select("*")
                .eq("code", normalizedCode)
                .maybeSingle();

            if (!isMounted) return;
            if (!room) {
                setLoading(false);
                return;
            }

            roomIdRef.current = room.id;

            const [qRes, loadedPlayers] = await Promise.all([
                supabase
                    .from("questions")
                    .select("*")
                    .eq("room_id", room.id)
                    .order("sort_order", { ascending: true }),
                fetchRoomPlayersPaginated(room.id),
            ]);

            if (!isMounted) return;

            const loadedQuestions = (qRes.data || []) as QuestionRecord[];
            setQuestions(loadedQuestions);
            questionsRef.current = loadedQuestions;

            // Merge DB players with any players who already joined via Uplink Broadcast during init
            for (const p of loadedPlayers) {
                upsertPlayerInMap(p, true);
            }
            flushLobbyPlayersNow();

            const idx = room.current_question_index || 0;
            setCurrentQuestionIndex(idx);
            currentIndexRef.current = idx;

            if (room.status === "FINISHED") {
                const sorted = Array.from(playersMapRef.current.values()).sort(
                    (a, b) => (b.score || 0) - (a.score || 0)
                );
                setFinishedPlayers(sorted);
                setPhase("FINISHED");
            } else if (room.status === "PLAYING") {
                const savedPhase = room.settings?.phase;
                if (savedPhase === "REVEAL") {
                    const sorted = Array.from(playersMapRef.current.values()).sort(
                        (a, b) => (b.score || 0) - (a.score || 0)
                    );
                    setTop10(
                        sorted.slice(0, 10).map((p) => ({
                            id: p.id,
                            name: p.name,
                            avatar: p.avatar,
                            score: p.score || 0,
                            combo: p.combo || 0,
                            delta: 0,
                        }))
                    );
                    if (room.settings?.revealSnapshot) {
                        lastRevealPayloadRef.current = room.settings.revealSnapshot;
                        setOptionCounts(room.settings.revealSnapshot.optionCounts || { A: 0, B: 0, C: 0, D: 0 });
                    }
                    revealedIndexRef.current = idx;
                    setPhase("REVEAL");
                } else {
                    const activeQ = loadedQuestions[idx];
                    if (activeQ) {
                        const dur = (activeQ.time_limit || 15) * 1000;
                        questionDurationMsRef.current = dur;
                        questionEndTimeRef.current = Date.now() + dur;
                        basePlayersSnapshotRef.current.clear();
                        playersMapRef.current.forEach((p, id) => {
                            basePlayersSnapshotRef.current.set(id, { score: p.score || 0, combo: p.combo || 0 });
                        });
                        setTimeLeft(activeQ.time_limit || 15);
                        setTimerProgress(1);
                        setPhase("QUESTION");
                    }
                }
            } else {
                setPhase("WAITING");
            }

            setLoading(false);
        };

        initRoom();

        return () => {
            isMounted = false;
            if (autoRevealTimerRef.current) clearTimeout(autoRevealTimerRef.current);
            if (stateSyncPendingTimerRef.current) clearTimeout(stateSyncPendingTimerRef.current);
            supabase.removeChannel(uplinkChannel);
            supabase.removeChannel(downlinkChannel);
            uplinkRef.current = null;
            downlinkRef.current = null;
        };
    }, [normalizedCode, upsertPlayerInMap, flushLobbyPlayersNow, registerIncomingAnswer, triggerThrottledStateSync]);

    // Incremental Lobby safety-net sync every 4s (downloads 0 rows when idle, catches any missed QR joins!)
    useEffect(() => {
        if (phase !== "WAITING" || !isSupabaseConfigured()) return;
        const interval = setInterval(() => {
            syncPlayersFromDb(false);
        }, 4000);
        return () => clearInterval(interval);
    }, [phase, syncPlayersFromDb]);

    // High-precision smooth countdown timer (20fps GPU bar, zero drift)
    useEffect(() => {
        if (phase !== "QUESTION") return;

        const tick = () => {
            const remaining = Math.max(0, questionEndTimeRef.current - Date.now());
            const duration = Math.max(1000, questionDurationMsRef.current);
            setTimerProgress(remaining / duration);
            setTimeLeft(Math.ceil(remaining / 1000));

            if (remaining <= 0) {
                revealAnswer();
            }
        };

        tick();
        const interval = setInterval(tick, 50);
        return () => clearInterval(interval);
    }, [phase, currentQuestionIndex, revealAnswer]);

    // Launch question idx (0ms UI + ~350-byte Downlink Broadcast + non-blocking DB update)
    const launchQuestion = useCallback(
        (idx: number) => {
            const q = questionsRef.current[idx];
            if (!q) return;

            if (autoRevealTimerRef.current) {
                clearTimeout(autoRevealTimerRef.current);
                autoRevealTimerRef.current = null;
            }

            const timeLimit = q.time_limit || 15;
            const durationMs = timeLimit * 1000;
            const startedAt = Date.now();

            // Snapshot pre-question scores in O(N) (< 0.5ms for 1,000 players)
            basePlayersSnapshotRef.current.clear();
            playersMapRef.current.forEach((p, id) => {
                basePlayersSnapshotRef.current.set(id, { score: p.score || 0, combo: p.combo || 0 });
            });

            roundAnswersRef.current.clear();
            answersDirtyRef.current = false;
            revealedIndexRef.current = -1;
            lastRevealPayloadRef.current = null;
            questionDurationMsRef.current = durationMs;
            questionEndTimeRef.current = startedAt + durationMs;

            const publicQuestion: PublicQuestionPayload = {
                id: q.id,
                text: q.text,
                options: parseQuestionOptions(q.options),
                time_limit: timeLimit,
                sort_order: q.sort_order ?? idx,
            };

            // 1. Instant local state update (0ms)
            setCurrentQuestionIndex(idx);
            currentIndexRef.current = idx;
            setAnswersCount(0);
            setOptionCounts({ A: 0, B: 0, C: 0, D: 0 });
            setTimeLeft(timeLimit);
            setTimerProgress(1);
            setPhase("QUESTION");
            phaseRef.current = "QUESTION";

            // 2. Tiny ~350-byte Downlink Broadcast to all 1,000 players (WITHOUT correct_answer!)
            broadcastDownlink("start_question", {
                questionIndex: idx,
                totalQuestions: questionsRef.current.length,
                startedAt,
                question: publicQuestion,
            });

            // 3. Persist lightweight room state to DB in background (supports disconnected fallback clients)
            if (isSupabaseConfigured() && roomIdRef.current) {
                supabase
                    .from("rooms")
                    .update({
                        status: "PLAYING",
                        current_question_index: idx,
                        settings: {
                            maxPlayers: DEFAULT_MAX_PLAYERS,
                            phase: "QUESTION",
                            questionIndex: idx,
                            totalQuestions: questionsRef.current.length,
                            questionStartedAt: startedAt,
                            currentQuestion: publicQuestion,
                            revealSnapshot: null,
                        },
                    })
                    .eq("id", roomIdRef.current)
                    .then(({ error }) => {
                        if (error) console.error("Failed to update room question state:", error);
                    });
            }
        },
        [broadcastDownlink]
    );

    const startGame = useCallback(() => {
        if (questionsRef.current.length === 0) return;
        // Launch instantly (0ms) and let an incremental delta catch up any last-millisecond joiner
        syncPlayersFromDb(false);
        launchQuestion(0);
    }, [launchQuestion, syncPlayersFromDb]);

    const nextQuestion = useCallback(() => {
        const nextIdx = currentIndexRef.current + 1;
        if (nextIdx >= questionsRef.current.length) {
            const sorted = Array.from(playersMapRef.current.values()).sort(
                (a, b) => (b.score || 0) - (a.score || 0)
            );
            const topEntries: TopPlayerEntry[] = sorted.slice(0, 10).map((p) => ({
                id: p.id,
                name: p.name,
                avatar: p.avatar,
                score: p.score || 0,
                combo: p.combo || 0,
            }));
            const finishPayload: CompactFinishPayload = {
                totalPlayers: sorted.length,
                topPlayers: topEntries,
                rankCurve: buildRankCurve(sorted, 150),
            };
            lastFinishPayloadRef.current = finishPayload;

            setFinishedPlayers(sorted);
            setShowAllFinished(false);
            setFinishedSearch("");
            setPhase("FINISHED");
            phaseRef.current = "FINISHED";

            // ~2 KB Downlink Broadcast to all 1,000 players!
            broadcastDownlink("game_finished", finishPayload as unknown as Record<string, unknown>);
            confetti({ particleCount: 150, spread: 100, origin: { y: 0.6 } });

            if (isSupabaseConfigured() && roomIdRef.current) {
                supabase
                    .from("rooms")
                    .update({
                        status: "FINISHED",
                        settings: {
                            maxPlayers: DEFAULT_MAX_PLAYERS,
                            phase: "FINISHED",
                            finishSnapshot: finishPayload,
                        },
                    })
                    .eq("id", roomIdRef.current)
                    .then(({ error }) => {
                        if (error) console.error("Failed to update FINISHED status:", error);
                    });
            }
            return;
        }

        launchQuestion(nextIdx);
    }, [broadcastDownlink, launchQuestion]);

    const resetRound = useCallback(async () => {
        if (!isSupabaseConfigured()) {
            alert("ระบบจำลอง (Mock Mode) ไม่สามารถล้างข้อมูลได้ กรุณาตั้งค่า Environment Variables");
            return;
        }
        if (!confirm("ต้องการล้างข้อมูลผู้เล่นทั้งหมดและเริ่มรอบใหม่ในห้องเดิมหรือไม่?")) return;

        try {
            const roomId = roomIdRef.current;
            if (roomId) {
                broadcastDownlink("room_reset", {});

                await Promise.all([
                    supabase.from("answers").update({ room_id: null }).eq("room_id", roomId),
                    supabase.from("players").update({ room_id: null }).eq("room_id", roomId),
                    supabase
                        .from("rooms")
                        .update({
                            status: "WAITING",
                            current_question_index: 0,
                            settings: { maxPlayers: DEFAULT_MAX_PLAYERS, phase: "WAITING" },
                        })
                        .eq("id", roomId),
                ]);

                playersMapRef.current.clear();
                recentJoinIdsRef.current = [];
                roundAnswersRef.current.clear();
                basePlayersSnapshotRef.current.clear();
                lastSyncedJoinedAtRef.current = null;
                revealedIndexRef.current = -1;
                lastRevealPayloadRef.current = null;
                lastFinishPayloadRef.current = null;

                setPlayerCount(0);
                setLobbyVisiblePlayers([]);
                setTop10([]);
                setFinishedPlayers([]);
                setAnswersCount(0);
                setCurrentQuestionIndex(0);
                setPhase("WAITING");
            }
        } catch (error) {
            console.error("Reset failed", error);
        }
    }, [broadcastDownlink]);

    // Host keyboard shortcuts (Space / Enter)
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
            if (e.code === "Space" || e.code === "Enter") {
                if (phaseRef.current === "QUESTION") {
                    e.preventDefault();
                    revealAnswer();
                } else if (phaseRef.current === "REVEAL") {
                    e.preventDefault();
                    nextQuestion();
                }
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [revealAnswer, nextQuestion]);

    const copyJoinLink = async () => {
        if (!joinUrl) return;
        try {
            await navigator.clipboard.writeText(joinUrl);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        } catch {
            // Clipboard fallback
        }
    };

    const currentQ = questions[currentQuestionIndex];
    const maxTrackScore = useMemo(() => {
        const highest = top10[0]?.score || 0;
        return Math.max(highest, (currentQuestionIndex + 1) * 150, 200);
    }, [top10, currentQuestionIndex]);

    const filteredFinishedPlayers = useMemo(() => {
        const q = finishedSearch.trim().toLowerCase();
        const withRank = finishedPlayers.map((p, idx) => ({ ...p, rank: idx + 1 }));
        if (q) {
            return withRank.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 100);
        }
        return showAllFinished ? withRank : withRank.slice(0, FINISHED_DEFAULT_LIMIT);
    }, [finishedPlayers, finishedSearch, showAllFinished]);

    if (loading) {
        return (
            <div className="min-h-screen bg-slate-900 text-white flex flex-col items-center justify-center gap-4">
                <Zap size={48} className="text-primary animate-pulse" />
                <p className="text-xl font-bold text-slate-300">กำลังเชื่อมต่อห้อง {normalizedCode}...</p>
            </div>
        );
    }

    // ==========================================
    // VIEW 1: WAITING LOBBY (Windowed for 1,000+ players @ 60fps)
    // ==========================================
    if (phase === "WAITING") {
        const hiddenCount = Math.max(0, playerCount - lobbyVisiblePlayers.length);

        return (
            <div className="min-h-screen bg-gradient-to-b from-slate-950 via-slate-900 to-indigo-950 text-white flex flex-col items-center justify-center p-6 md:p-8 relative">
                <div className="absolute top-4 right-4 md:top-6 md:right-6 flex items-center gap-2 text-xs font-semibold px-3 py-1.5 rounded-full bg-slate-800/80 border border-slate-700">
                    {isRealtimeConnected ? (
                        <>
                            <Wifi size={14} className="text-emerald-400" />
                            <span className="text-emerald-300">Realtime High-Scale พร้อมรับ 1,000+ คน</span>
                        </>
                    ) : (
                        <>
                            <WifiOff size={14} className="text-amber-400 animate-pulse" />
                            <span className="text-amber-300">กำลังเชื่อมต่อ...</span>
                        </>
                    )}
                </div>

                <h1 className="text-5xl md:text-6xl font-extrabold italic mb-8 text-center tracking-tight">
                    QUIZ <span className="text-primary">JUSTNEW</span>
                </h1>

                <div className="flex flex-col lg:flex-row gap-8 lg:gap-12 items-stretch w-full max-w-5xl justify-center">
                    {/* Left: QR Code */}
                    <div className="glass-panel p-6 md:p-8 text-center flex flex-col items-center justify-between lg:w-[360px] shrink-0">
                        <p className="text-slate-300 mb-3 uppercase tracking-widest text-sm font-bold">
                            สแกน QR Code เพื่อเข้าร่วม
                        </p>

                        <div className="bg-white p-4 rounded-2xl shadow-xl mb-5">
                            {joinUrl ? (
                                <QRCodeSVG value={joinUrl} size={230} level="M" includeMargin={false} />
                            ) : (
                                <div className="w-[230px] h-[230px] bg-slate-100 rounded-lg animate-pulse" />
                            )}
                        </div>

                        <div className="w-full space-y-3">
                            <div>
                                <p className="text-slate-400 uppercase tracking-widest text-xs">รหัสเข้าห้อง (Room Code)</p>
                                <p className="text-4xl font-black mt-1 tracking-[0.2em] text-primary font-mono">
                                    {normalizedCode}
                                </p>
                            </div>

                            {joinUrl && (
                                <button
                                    onClick={copyJoinLink}
                                    className="w-full py-2.5 px-3 bg-slate-800/90 hover:bg-slate-700 border border-slate-600/80 rounded-xl text-xs text-slate-300 flex items-center justify-center gap-2 transition active:scale-95"
                                >
                                    {copied ? (
                                        <>
                                            <Check size={14} className="text-emerald-400" />
                                            <span className="text-emerald-300 font-bold">คัดลอกลิงก์แล้ว!</span>
                                        </>
                                    ) : (
                                        <>
                                            <Copy size={14} />
                                            <span className="truncate">{joinUrl.replace(/^https?:\/\//, "")}</span>
                                        </>
                                    )}
                                </button>
                            )}
                        </div>
                    </div>

                    {/* Right: Live Windowed Player Roster */}
                    <div className="flex-1 min-h-[460px] max-h-[540px] glass-panel p-6 flex flex-col">
                        <div className="flex justify-between items-center mb-4 pb-3 border-b border-slate-700/60">
                            <div>
                                <h2 className="text-2xl font-bold flex items-center gap-2">
                                    <Users className="text-secondary" />
                                    ผู้เล่นที่เข้าร่วม
                                </h2>
                                {hiddenCount > 0 && (
                                    <p className="text-xs text-slate-400 mt-0.5">
                                        แสดง {lobbyVisiblePlayers.length} คนล่าสุด (+ อีก {hiddenCount.toLocaleString()} คนในห้อง)
                                    </p>
                                )}
                            </div>
                            <div className="flex gap-2.5 items-center">
                                <button
                                    onClick={() => syncPlayersFromDb(true)}
                                    className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition"
                                    title="รีเฟรชรายชื่อผู้เล่นทั้งหมด"
                                >
                                    <RefreshCw size={18} className={isSyncingPlayers ? "animate-spin text-secondary" : ""} />
                                </button>
                                <button
                                    onClick={resetRound}
                                    className="p-2 rounded-lg bg-slate-800 hover:bg-red-900/40 text-slate-400 hover:text-red-400 transition"
                                    title="ล้างผู้เล่นทั้งหมด"
                                >
                                    <Trash2 size={18} />
                                </button>
                                <span className="text-xl font-black text-secondary bg-secondary/15 px-3.5 py-1 rounded-full border border-secondary/30 font-mono tabular-nums">
                                    {playerCount.toLocaleString()} คน
                                </span>
                            </div>
                        </div>

                        <div className="flex-1 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-2.5 content-start pr-1 custom-scrollbar">
                            {lobbyVisiblePlayers.map((p) => (
                                <div
                                    key={p.id}
                                    className="bg-slate-800/90 border border-slate-700/80 px-3 py-2 rounded-xl flex items-center gap-2 animate-pop-in shadow-sm"
                                >
                                    <span className="text-2xl shrink-0">{p.avatar}</span>
                                    <span className="font-bold truncate text-sm md:text-base" title={p.name}>
                                        {p.name}
                                    </span>
                                </div>
                            ))}
                            {playerCount === 0 && (
                                <div className="col-span-full flex flex-col items-center justify-center text-slate-400 py-20 gap-3">
                                    <div className="w-12 h-12 rounded-full border-2 border-dashed border-slate-600 flex items-center justify-center animate-spin-slow">
                                        <Users size={20} className="text-slate-500" />
                                    </div>
                                    <p className="text-base font-medium">รอผู้เล่นสแกน QR Code เข้าร่วม...</p>
                                    <p className="text-xs text-slate-500">รายชื่อจะเด้งขึ้นมาด้านบนทันทีที่ผู้เล่นกดเข้าร่วมห้อง</p>
                                </div>
                            )}
                        </div>

                        <button
                            onClick={startGame}
                            disabled={questions.length === 0}
                            className="mt-5 w-full py-4 bg-gradient-to-r from-emerald-500 to-green-600 hover:from-emerald-400 hover:to-green-500 disabled:opacity-50 text-white font-extrabold text-2xl rounded-xl shadow-[0_0_25px_rgba(16,185,129,0.4)] transition transform active:scale-[0.99] flex items-center justify-center gap-3"
                        >
                            <Play fill="white" size={24} />
                            เริ่มเกม ({questions.length} ข้อ)
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    // ==========================================
    // VIEW 2: PLAYING (QUESTION & REVEAL)
    // ==========================================
    if (phase === "QUESTION" || phase === "REVEAL") {
        if (!currentQ) {
            return (
                <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center">
                    กำลังโหลดคำถาม...
                </div>
            );
        }

        const options = parseQuestionOptions(currentQ.options);
        const correctLetter = currentQ.correct_answer.toUpperCase();
        const correctOptionFull =
            options.find((o) => o.trim().toUpperCase().startsWith(correctLetter)) || correctLetter;
        const totalAnsweredForChart = Math.max(
            1,
            Object.values(optionCounts).reduce((sum, n) => sum + n, 0)
        );
        const answerPct = playerCount > 0 ? Math.min(100, Math.round((answersCount / playerCount) * 100)) : 0;
        const isLastQuestion = currentQuestionIndex + 1 >= questions.length;
        const timerBarColor =
            timerProgress > 0.45 ? "bg-emerald-400" : timerProgress > 0.2 ? "bg-amber-400" : "bg-rose-500";

        return (
            <div className="min-h-screen bg-slate-950 text-white flex flex-col p-4 md:p-6">
                {phase === "QUESTION" && (
                    <div className="w-full h-2.5 bg-slate-800 rounded-full overflow-hidden mb-4">
                        <div
                            className={`h-full ${timerBarColor} origin-left transition-colors duration-300`}
                            style={{ transform: `scaleX(${Math.max(0, Math.min(1, timerProgress))})` }}
                        />
                    </div>
                )}

                <div className="flex flex-wrap justify-between items-center gap-3 bg-slate-900/90 px-5 py-3.5 rounded-2xl shadow-lg border border-slate-800">
                    <div className="flex items-center gap-3">
                        <span className="text-2xl md:text-3xl font-extrabold italic text-white">
                            Q{currentQuestionIndex + 1}
                            <span className="text-slate-500 text-lg font-semibold"> / {questions.length}</span>
                        </span>
                        <span className="hidden sm:inline-block text-xs font-mono text-slate-400 bg-slate-800 px-2.5 py-1 rounded-md border border-slate-700">
                            {normalizedCode}
                        </span>
                    </div>

                    {phase === "QUESTION" ? (
                        <div
                            className={`text-4xl md:text-5xl font-black font-mono tabular-nums flex items-baseline gap-1.5 ${
                                timeLeft <= 3 ? "text-rose-500 animate-pulse" : "text-primary"
                            }`}
                        >
                            <span>{timeLeft}</span>
                            <span className="text-lg text-slate-400 font-sans font-bold">วิ</span>
                        </div>
                    ) : (
                        <div className="flex items-center gap-2 text-2xl md:text-3xl font-extrabold text-amber-400">
                            <CheckCircle className="text-emerald-400" size={28} />
                            เฉลยคำตอบ!
                        </div>
                    )}

                    <div className="flex items-center gap-3">
                        <div className="bg-slate-800 px-4 py-2 rounded-xl border border-slate-700 flex items-center gap-2 font-bold text-base md:text-lg text-secondary font-mono tabular-nums">
                            <Users size={18} />
                            <span>
                                {answersCount.toLocaleString()} / {playerCount.toLocaleString()}
                            </span>
                            {playerCount > 0 && (
                                <span className="text-xs px-2 py-0.5 rounded-full bg-secondary/20 text-cyan-300">
                                    {answerPct}%
                                </span>
                            )}
                        </div>

                        {phase === "QUESTION" ? (
                            <button
                                onClick={revealAnswer}
                                className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold rounded-xl text-sm md:text-base flex items-center gap-1.5 transition active:scale-95"
                                title="เฉลยทันที (กด Space)"
                            >
                                <Eye size={18} />
                                เฉลยเลย
                            </button>
                        ) : (
                            <button
                                onClick={nextQuestion}
                                className="px-5 py-2.5 bg-primary hover:bg-rose-500 text-white font-extrabold rounded-xl text-sm md:text-base flex items-center gap-2 shadow-lg transition active:scale-95"
                                title="ไปต่อ (กด Space)"
                            >
                                {isLastQuestion ? (
                                    <>
                                        <Trophy size={18} />
                                        สรุปผลผู้ชนะ
                                    </>
                                ) : (
                                    <>
                                        ข้อถัดไป
                                        <ArrowRight size={18} />
                                    </>
                                )}
                            </button>
                        )}
                    </div>
                </div>

                <div className="flex-1 mt-5 flex flex-col gap-5">
                    <div
                        className={`w-full bg-slate-900 border-2 border-slate-700/80 rounded-2xl px-6 md:px-10 flex items-center justify-center text-center shadow-xl transition-all ${
                            phase === "REVEAL" ? "py-5 min-h-[100px]" : "py-8 min-h-[180px]"
                        }`}
                    >
                        <h1
                            className={`font-bold leading-snug ${
                                phase === "REVEAL" ? "text-2xl md:text-3xl text-slate-200" : "text-3xl md:text-5xl text-white"
                            }`}
                        >
                            {currentQ.text}
                        </h1>
                    </div>

                    {phase === "QUESTION" ? (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 flex-1">
                            {options.map((opt: string, idx: number) => {
                                const style = OPTION_STYLES[idx % 4];
                                const letter = opt.trim().charAt(0);
                                const body = opt.replace(/^[A-Da-d][\.\)]\s*/, "").trim();
                                return (
                                    <div
                                        key={idx}
                                        className={`${style.bg} ${style.border} rounded-2xl p-6 flex items-center gap-5 shadow-lg border-b-8`}
                                    >
                                        <div className="w-14 h-14 rounded-xl bg-black/20 flex items-center justify-center text-3xl font-black shrink-0">
                                            {letter}
                                        </div>
                                        <span className="text-2xl md:text-3xl font-bold leading-snug">{body || opt}</span>
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="flex-1 flex flex-col gap-4">
                            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                                <div className="bg-emerald-500/15 border-2 border-emerald-500/60 rounded-2xl p-5 flex flex-col justify-center">
                                    <span className="text-xs uppercase tracking-widest font-bold text-emerald-300 mb-1">
                                        คำตอบที่ถูกต้อง
                                    </span>
                                    <div className="text-2xl md:text-3xl font-extrabold text-white flex items-center gap-2">
                                        <CheckCircle className="text-emerald-400 shrink-0" size={28} />
                                        <span>{correctOptionFull}</span>
                                    </div>
                                </div>

                                <div className="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-2xl p-4 grid grid-cols-4 gap-3 items-end">
                                    {OPTION_STYLES.map((opt) => {
                                        const count = optionCounts[opt.letter] || 0;
                                        const isCorrectChoice = opt.letter === correctLetter;
                                        const pct = Math.round((count / totalAnsweredForChart) * 100);
                                        return (
                                            <div key={opt.letter} className="flex flex-col items-center gap-1.5">
                                                <span className="text-xs font-mono font-bold text-slate-300">
                                                    {count.toLocaleString()} ({pct}%)
                                                </span>
                                                <div className="w-full h-14 bg-slate-800 rounded-lg overflow-hidden flex items-end p-1">
                                                    <div
                                                        className={`w-full rounded transition-all duration-500 ${opt.bar} ${
                                                            isCorrectChoice ? "opacity-100 ring-2 ring-emerald-300" : "opacity-45"
                                                        }`}
                                                        style={{ height: `${Math.max(count > 0 ? 18 : 6, pct)}%` }}
                                                    />
                                                </div>
                                                <div
                                                    className={`text-sm font-black flex items-center gap-1 ${
                                                        isCorrectChoice ? "text-emerald-400" : "text-slate-400"
                                                    }`}
                                                >
                                                    {opt.letter}
                                                    {isCorrectChoice && <Check size={14} />}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>

                            {/* Live Racing Track (Top 10 out of 1,000+) */}
                            <div className="bg-slate-900 rounded-2xl p-5 flex-1 flex flex-col shadow-xl border border-slate-800">
                                <div className="flex items-center justify-between mb-3">
                                    <h2 className="text-lg font-bold text-slate-200 flex items-center gap-2">
                                        🏁 อันดับการแข่งขัน (Top 10 จาก {playerCount.toLocaleString()} คน)
                                    </h2>
                                    <span className="text-xs text-slate-400">
                                        กด Space หรือปุ่มด้านบนเพื่อไปข้อถัดไป
                                    </span>
                                </div>

                                <div className="flex-1 flex flex-col gap-2.5 justify-center">
                                    {top10.map((p, idx) => {
                                        const pct = Math.min(100, Math.max(0, ((p.score || 0) / maxTrackScore) * 100));
                                        const delta = p.delta || 0;
                                        const barWidthPct = Math.max(8, pct);
                                        return (
                                            <div key={p.id} className="flex items-center gap-3">
                                                <div
                                                    className={`w-8 text-right font-black text-sm font-mono ${
                                                        idx === 0
                                                            ? "text-amber-400 text-base"
                                                            : idx === 1
                                                            ? "text-slate-200"
                                                            : idx === 2
                                                            ? "text-amber-600"
                                                            : "text-slate-500"
                                                    }`}
                                                >
                                                    #{idx + 1}
                                                </div>

                                                <div className="flex-1 bg-slate-950 rounded-full h-11 relative overflow-hidden border border-slate-800 racing-track">
                                                    <div
                                                        className={`h-full rounded-full transition-[width] duration-700 ease-out flex items-center justify-end pr-2 ${
                                                            idx === 0
                                                                ? "bg-gradient-to-r from-amber-500/20 via-amber-500/40 to-amber-400/70"
                                                                : "bg-gradient-to-r from-secondary/15 via-secondary/35 to-cyan-400/60"
                                                        }`}
                                                        style={{ width: `${barWidthPct}%` }}
                                                    >
                                                        <div className="flex items-center gap-1.5 whitespace-nowrap">
                                                            <span className="text-xs font-bold bg-slate-950/75 text-white px-2 py-0.5 rounded-full max-w-[120px] truncate">
                                                                {p.name}
                                                            </span>
                                                            <span className="text-2xl drop-shadow-md leading-none">
                                                                {p.avatar}
                                                            </span>
                                                        </div>
                                                    </div>
                                                </div>

                                                <div className="w-36 flex items-center justify-end gap-1.5 font-mono shrink-0">
                                                    {delta > 0 && (
                                                        <span className="text-xs font-bold text-emerald-300 bg-emerald-500/20 border border-emerald-500/40 px-1.5 py-0.5 rounded animate-pop-in">
                                                            +{delta}
                                                        </span>
                                                    )}
                                                    {(p.combo || 0) >= 2 && (
                                                        <span className="text-xs font-bold text-orange-400 flex items-center">
                                                            <Flame size={12} className="fill-orange-400" />
                                                            {p.combo}
                                                        </span>
                                                    )}
                                                    <span className="font-black text-secondary text-lg tabular-nums">
                                                        {p.score || 0}
                                                    </span>
                                                </div>
                                            </div>
                                        );
                                    })}

                                    {top10.length === 0 && (
                                        <div className="text-center text-slate-500 py-8">ยังไม่มีผู้เล่นในห้องนี้</div>
                                    )}
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        );
    }

    // ==========================================
    // VIEW 3: FINISHED (PODIUM + SEARCHABLE LEADERBOARD)
    // ==========================================
    return (
        <div className="min-h-screen bg-gradient-to-b from-slate-950 via-slate-900 to-indigo-950 text-white flex flex-col items-center justify-center p-6 md:p-8 text-center">
            <h1 className="text-5xl md:text-6xl font-extrabold italic mb-2 text-amber-400 drop-shadow-lg">
                🏆 GAME OVER 🏆
            </h1>
            <h2 className="text-2xl md:text-3xl text-primary font-bold mb-10 tracking-wider">CHAMPIONS</h2>

            {finishedPlayers.length > 0 && (
                <div className="flex flex-wrap items-end justify-center gap-4 md:gap-6 mb-10 w-full max-w-3xl">
                    {finishedPlayers[1] && (
                        <div className="glass-panel p-5 w-44 flex flex-col items-center border-slate-400/40 order-2 md:order-1">
                            <span className="text-sm font-black text-slate-300 mb-1">🥈 #2</span>
                            <div className="text-5xl mb-2">{finishedPlayers[1].avatar}</div>
                            <div className="text-lg font-bold truncate w-full">{finishedPlayers[1].name}</div>
                            <div className="text-xl font-mono font-bold text-secondary mt-1">
                                {finishedPlayers[1].score} pts
                            </div>
                        </div>
                    )}

                    <div className="glass-panel p-7 w-56 flex flex-col items-center border-amber-400/60 shadow-[0_0_40px_rgba(251,191,36,0.2)] order-1 md:order-2 md:-translate-y-4">
                        <span className="text-base font-black text-amber-400 mb-1">👑 #1 CHAMPION</span>
                        <div className="text-7xl mb-3 animate-bounce">{finishedPlayers[0].avatar}</div>
                        <div className="text-2xl font-extrabold text-white truncate w-full">
                            {finishedPlayers[0].name}
                        </div>
                        <div className="text-2xl font-mono font-black text-amber-300 mt-1">
                            {finishedPlayers[0].score} pts
                        </div>
                    </div>

                    {finishedPlayers[2] && (
                        <div className="glass-panel p-5 w-44 flex flex-col items-center border-amber-700/40 order-3">
                            <span className="text-sm font-black text-amber-500 mb-1">🥉 #3</span>
                            <div className="text-5xl mb-2">{finishedPlayers[2].avatar}</div>
                            <div className="text-lg font-bold truncate w-full">{finishedPlayers[2].name}</div>
                            <div className="text-xl font-mono font-bold text-secondary mt-1">
                                {finishedPlayers[2].score} pts
                            </div>
                        </div>
                    )}
                </div>
            )}

            <div className="w-full max-w-4xl bg-slate-900/90 rounded-2xl p-6 border border-slate-800 shadow-xl">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                    <h3 className="text-xl font-bold text-slate-300">
                        ตารางอันดับผู้เล่น ({finishedPlayers.length.toLocaleString()} คน)
                    </h3>
                    <div className="relative w-full sm:w-64">
                        <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                        <input
                            type="text"
                            value={finishedSearch}
                            onChange={(e) => setFinishedSearch(e.target.value)}
                            placeholder="ค้นหาชื่อผู้เล่น..."
                            className="w-full bg-slate-800 border border-slate-700 rounded-xl pl-9 pr-3 py-2 text-sm text-white outline-none focus:border-primary"
                        />
                    </div>
                </div>

                <div className="max-h-[340px] overflow-y-auto pr-2 custom-scrollbar space-y-2">
                    {filteredFinishedPlayers.map((p) => (
                        <div
                            key={p.id}
                            className="flex justify-between items-center bg-slate-800/80 px-4 py-3 rounded-xl"
                        >
                            <div className="flex items-center gap-3">
                                <span
                                    className={`font-black w-12 text-left font-mono ${
                                        p.rank === 1
                                            ? "text-amber-400 text-lg"
                                            : p.rank === 2
                                            ? "text-slate-200"
                                            : p.rank === 3
                                            ? "text-amber-600"
                                            : "text-slate-500"
                                    }`}
                                >
                                    #{p.rank}
                                </span>
                                <span className="text-2xl">{p.avatar}</span>
                                <span className="font-bold text-lg">{p.name}</span>
                            </div>
                            <span className="font-mono font-bold text-lg text-secondary">{p.score} pts</span>
                        </div>
                    ))}
                </div>

                {!finishedSearch && !showAllFinished && finishedPlayers.length > FINISHED_DEFAULT_LIMIT && (
                    <button
                        onClick={() => setShowAllFinished(true)}
                        className="mt-4 px-5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm font-bold text-slate-300 transition"
                    >
                        แสดงทั้งหมด ({finishedPlayers.length.toLocaleString()} คน)
                    </button>
                )}
            </div>

            <div className="mt-8 flex flex-wrap justify-center gap-4">
                <button
                    onClick={resetRound}
                    className="flex items-center gap-2 px-7 py-3 bg-red-900/40 hover:bg-red-800/60 border border-red-500/50 rounded-xl text-red-200 font-bold transition"
                >
                    <Trash2 size={20} />
                    ล้างข้อมูลเพื่อเริ่มรอบใหม่
                </button>
                <button
                    onClick={() => router.push("/host/dashboard")}
                    className="px-7 py-3 bg-slate-700 hover:bg-slate-600 rounded-xl text-white font-bold transition"
                >
                    กลับไป Dashboard
                </button>
            </div>
        </div>
    );
}
