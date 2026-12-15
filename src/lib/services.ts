import { supabase, isSupabaseConfigured } from './supabase';
import type { RealtimeChannel } from '@supabase/supabase-js';

export interface RoomSettings {
    maxPlayers?: number;
    timeLimit?: number;
    baseScore?: number;
    phase?: 'WAITING' | 'QUESTION' | 'REVEAL' | 'FINISHED';
    questionStartedAt?: number;
    questionIndex?: number;
    totalQuestions?: number;
    currentQuestion?: PublicQuestionPayload | null;
    revealSnapshot?: CompactRevealPayload | null;
    finishSnapshot?: CompactFinishPayload | null;
}

export interface RoomRecord {
    id: string;
    code: string;
    status: 'WAITING' | 'PLAYING' | 'FINISHED';
    current_question_index: number;
    settings?: RoomSettings | null;
    created_at?: string;
}

export interface CreateQuestionInput {
    text: string;
    options: string[];
    correct_answer: string;
    time_limit?: number;
}

export interface PlayerRecord {
    id: string;
    room_id: string | null;
    name: string;
    avatar: string;
    score: number;
    combo: number;
    joined_at?: string;
    session_id?: string | null;
}

export interface QuestionRecord {
    id: string;
    room_id?: string;
    text: string;
    options: string[] | string;
    correct_answer: string;
    time_limit: number;
    sort_order: number;
}

/** Question payload sent to players during QUESTION phase (strictly omits correct_answer!) */
export interface PublicQuestionPayload {
    id: string;
    text: string;
    options: string[];
    time_limit: number;
    sort_order: number;
}

export interface AnswerPayload {
    playerId: string;
    questionId: string;
    selectedOption: string;
    responseTime: number;
    isCorrect?: boolean;
    scoreAwarded?: number;
}

export interface TopPlayerEntry {
    id: string;
    name: string;
    avatar: string;
    score: number;
    combo: number;
    delta?: number;
}

/**
 * Compact [score, firstRank] descending breakpoints (~1.5 KB max even for 10,000 players).
 * Replaces O(N) per-player maps so Broadcast fan-out stays ~2.5 KB instead of 150+ KB!
 */
export type RankCurvePoint = [number, number];

export interface CompactRevealPayload {
    questionIndex: number;
    questionId: string;
    correctAnswer: string;
    correctOptionText: string;
    optionCounts: Record<string, number>;
    totalPlayers: number;
    topPlayers: TopPlayerEntry[];
    rankCurve: RankCurvePoint[];
}

export interface CompactFinishPayload {
    totalPlayers: number;
    topPlayers: TopPlayerEntry[];
    rankCurve: RankCurvePoint[];
}

export const BASE_SCORE = 100;
export const MAX_SPEED_BONUS = 100;
export const DEFAULT_MAX_PLAYERS = 1000;

export const calculateScore = (
    isCorrect: boolean,
    responseTimeSeconds: number,
    timeLimitSeconds: number
): number => {
    if (!isCorrect) return 0;
    const limit = Math.max(1, timeLimitSeconds || 15);
    const clampedElapsed = Math.max(0, Math.min(limit, responseTimeSeconds));
    const speedRatio = Math.max(0, (limit - clampedElapsed) / limit);
    const speedBonus = Math.round(speedRatio * MAX_SPEED_BONUS);
    return BASE_SCORE + speedBonus;
};

export const parseQuestionOptions = (rawOptions: string[] | string | undefined | null): string[] => {
    if (!rawOptions) return [];
    if (Array.isArray(rawOptions)) return rawOptions;
    try {
        const parsed = JSON.parse(rawOptions);
        return Array.isArray(parsed) ? parsed : [String(parsed)];
    } catch {
        return [String(rawOptions)];
    }
};

export const normalizeRoomCode = (code: string) => (code || '').trim().toUpperCase();

/**
 * Asymmetric Broadcast Channels (prevents N^2 fan-out at 1,000+ players!):
 * - Downlink (`quiz_down`): 1 Host sends -> 1,000 Players listen (O(N))
 * - Uplink   (`quiz_up`):   1,000 Players send via REST -> 1 Host listens (O(N), zero peer fan-out!)
 */
export const getDownlinkChannelName = (roomCode: string) => `quiz_down:${normalizeRoomCode(roomCode)}`;
export const getUplinkChannelName = (roomCode: string) => `quiz_up:${normalizeRoomCode(roomCode)}`;

/**
 * Builds a bounded <=150-point [score, firstRank] descending curve from a pre-sorted descending player list.
 * Runs in O(N) time (< 1ms for 1,000 players) and serializes to ~1.5 KB max.
 */
export const buildRankCurve = (sortedDescPlayers: PlayerRecord[], maxPoints = 150): RankCurvePoint[] => {
    const n = sortedDescPlayers.length;
    if (n === 0) return [];

    // Collapse to unique (score, firstRank) using standard competition ranking (1, 1, 3...)
    const uniquePoints: RankCurvePoint[] = [];
    let lastScore = Number.NaN;
    for (let i = 0; i < n; i++) {
        const s = sortedDescPlayers[i].score || 0;
        if (s !== lastScore) {
            uniquePoints.push([s, i + 1]);
            lastScore = s;
        }
    }

    if (uniquePoints.length <= maxPoints) {
        return uniquePoints;
    }

    // Evenly sample maxPoints while preserving highest and lowest bounds
    const sampled: RankCurvePoint[] = [];
    const step = (uniquePoints.length - 1) / (maxPoints - 1);
    for (let i = 0; i < maxPoints; i++) {
        const idx = i === maxPoints - 1 ? uniquePoints.length - 1 : Math.round(i * step);
        sampled.push(uniquePoints[idx]);
    }
    return sampled;
};

/**
 * Resolves a player's rank from Top-10 exact list or binary-search interpolation on the compact rankCurve.
 * O(log(150)) time (< 0.01ms).
 */
export const resolvePlayerRank = (
    playerId: string,
    score: number,
    topPlayers: TopPlayerEntry[],
    rankCurve: RankCurvePoint[],
    totalPlayers: number
): number => {
    if (totalPlayers <= 1) return 1;

    const topIdx = topPlayers.findIndex((p) => p.id === playerId);
    if (topIdx !== -1) return topIdx + 1;

    if (!rankCurve || rankCurve.length === 0) {
        return Math.min(totalPlayers, topPlayers.length + 1);
    }

    // rankCurve is sorted descending by score: rankCurve[0] is highest score
    if (score >= rankCurve[0][0]) return rankCurve[0][1];
    const lastIdx = rankCurve.length - 1;
    if (score <= rankCurve[lastIdx][0]) return rankCurve[lastIdx][1];

    let lo = 0;
    let hi = lastIdx;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const midScore = rankCurve[mid][0];
        if (midScore === score) {
            return rankCurve[mid][1];
        }
        if (midScore > score) {
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }

    // Now hi < lo, with rankCurve[hi][0] > score > rankCurve[lo][0]
    const [sHigh, rHigh] = rankCurve[Math.max(0, hi)];
    const [sLow, rLow] = rankCurve[Math.min(lastIdx, lo)];
    if (sHigh === sLow) return rHigh;

    const ratio = (sHigh - score) / (sHigh - sLow);
    const estimated = Math.round(rHigh + ratio * (rLow - rHigh));
    return Math.max(1, Math.min(totalPlayers, estimated));
};

// Cache whether Realtime server supports v2.97+ httpSend endpoint to avoid repeated 404s on older deployments
let preferLegacyRestBroadcast = false;

/**
 * Sends a broadcast event directly to the Host's uplink channel via REST (without opening a WebSocket
 * subscription on `quiz_up`), eliminating N^2 peer fan-out for 1,000+ concurrent players!
 * Includes automatic fallback between `httpSend()` and classic REST `send()` + 1 retry with jittered backoff.
 */
export const sendToHostUplink = async (
    uplinkChannel: RealtimeChannel | null,
    event: string,
    payload: Record<string, unknown>,
    retries = 1
): Promise<boolean> => {
    if (!uplinkChannel || !isSupabaseConfigured()) return false;

    const attemptOnce = async (): Promise<boolean> => {
        if (!preferLegacyRestBroadcast && typeof uplinkChannel.httpSend === 'function') {
            try {
                const res = await uplinkChannel.httpSend(event, payload, { timeout: 5000 });
                if (res.success) return true;
                if (res.status === 404) {
                    preferLegacyRestBroadcast = true;
                } else {
                    return false;
                }
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : '';
                if (msg.includes('404') || msg.includes('v2.97')) {
                    preferLegacyRestBroadcast = true;
                } else {
                    return false;
                }
            }
        }

        try {
            const status = await uplinkChannel.send({
                type: 'broadcast',
                event,
                payload,
            });
            return status === 'ok';
        } catch {
            return false;
        }
    };

    for (let attempt = 0; attempt <= retries; attempt++) {
        const ok = await attemptOnce();
        if (ok) return true;
        if (attempt < retries) {
            await new Promise((r) => setTimeout(r, 200 + Math.random() * 250));
        }
    }
    return false;
};

export const generateRoomCode = () => {
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
};

// Fallback memory state for local dev without DB setup
const mockRooms: Record<string, RoomRecord> = {};
const mockPlayers: Record<string, PlayerRecord[]> = {};
const mockQuestions: Record<string, QuestionRecord[]> = {};

export const createGame = async (questions: CreateQuestionInput[]) => {
    if (!isSupabaseConfigured()) {
        console.warn("Using mock createGame! Supabase not configured.");
        const code = generateRoomCode();
        mockRooms[code] = {
            id: code,
            code,
            status: 'WAITING',
            current_question_index: 0,
            settings: { maxPlayers: DEFAULT_MAX_PLAYERS, phase: 'WAITING' },
        };
        mockPlayers[code] = [];
        mockQuestions[code] = questions?.length
            ? questions.map((q, idx) => ({
                  id: `q_${idx + 1}`,
                  room_id: code,
                  text: q.text,
                  options: JSON.stringify(q.options),
                  correct_answer: q.correct_answer,
                  time_limit: q.time_limit || 15,
                  sort_order: idx,
              }))
            : [
                  {
                      id: 'q1',
                      room_id: code,
                      text: 'ข้อใดเป็น Outcome?',
                      options: JSON.stringify([
                          'A. จำนวนผู้เข้าร่วม',
                          'B. รายงานที่จัดทำ',
                          'C. ผู้เข้าร่วมมีความรู้เพิ่มขึ้น',
                          'D. จำนวนเอกสาร',
                      ]),
                      correct_answer: 'C',
                      time_limit: 10,
                      sort_order: 0,
                  },
                  {
                      id: 'q2',
                      room_id: code,
                      text: 'สีใดไม่ใช่แม่สี?',
                      options: JSON.stringify(['A. แดง', 'B. เหลือง', 'C. น้ำเงิน', 'D. เขียว']),
                      correct_answer: 'D',
                      time_limit: 10,
                      sort_order: 1,
                  },
              ];
        return mockRooms[code];
    }

    const code = generateRoomCode();

    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_URL.trim().startsWith('http')) {
        throw new Error(`URL ต้องขึ้นต้นด้วย http(s). ค่าปัจจุบันของคุณคือ: "${process.env.NEXT_PUBLIC_SUPABASE_URL}"`);
    }

    try {
        const { data: room, error: roomError } = await supabase
            .from('rooms')
            .insert([
                {
                    code,
                    status: 'WAITING',
                    current_question_index: 0,
                    settings: {
                        maxPlayers: DEFAULT_MAX_PLAYERS,
                        timeLimit: 15,
                        baseScore: BASE_SCORE,
                        phase: 'WAITING',
                    },
                },
            ])
            .select()
            .single();

        if (roomError) {
            throw new Error("Supabase insert error: " + (roomError.message || JSON.stringify(roomError)));
        }

        const finalQuestions =
            questions && questions.length > 0
                ? questions.map((q, idx) => ({
                      room_id: room.id,
                      text: q.text,
                      options: JSON.stringify(q.options),
                      correct_answer: q.correct_answer,
                      time_limit: q.time_limit || 15,
                      sort_order: idx,
                  }))
                : [
                      {
                          room_id: room.id,
                          text: 'ข้อใดเป็น Outcome (ผลลัพธ์)?',
                          options: JSON.stringify([
                              'A. จำนวนผู้เข้าร่วม',
                              'B. รายงานที่จัดทำ',
                              'C. ผู้เข้าร่วมมีความรู้เพิ่มขึ้น',
                              'D. จำนวนเอกสาร',
                          ]),
                          correct_answer: 'C',
                          time_limit: 10,
                          sort_order: 0,
                      },
                  ];

        const { error: qError } = await supabase.from('questions').insert(finalQuestions);
        if (qError) {
            throw new Error("บันทึกคำถามไม่สำเร็จ: " + (qError.message || JSON.stringify(qError)));
        }

        return room;
    } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        throw new Error("เกิดข้อผิดพลาดในการเชื่อมต่อ: " + message);
    }
};

/**
 * Ultra-lightweight join optimized for 1,000 concurrent QR scans:
 * Accepts pre-fetched `cachedRoom` and `isBrandNewSession` to avoid redundant SELECT round-trips.
 */
export const joinGame = async (
    code: string,
    name: string,
    avatar: string,
    sessionId: string,
    opts?: { cachedRoom?: RoomRecord | null; isBrandNewSession?: boolean }
) => {
    const cleanCode = normalizeRoomCode(code);
    const cleanName = name.trim();

    if (!isSupabaseConfigured()) {
        const room: RoomRecord = mockRooms[cleanCode] || {
            id: cleanCode,
            code: cleanCode,
            status: 'WAITING',
            current_question_index: 0,
            settings: { phase: 'WAITING', maxPlayers: DEFAULT_MAX_PLAYERS },
        };
        const player: PlayerRecord = {
            id: `p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: cleanName,
            avatar,
            score: 0,
            combo: 0,
            room_id: room.id,
            session_id: sessionId,
            joined_at: new Date().toISOString(),
        };
        mockPlayers[cleanCode] = [...(mockPlayers[cleanCode] || []), player];
        return { room, player, playerId: player.id };
    }

    let room = opts?.cachedRoom || null;
    if (!room) {
        const { data, error: roomError } = await supabase
            .from('rooms')
            .select('*')
            .eq('code', cleanCode)
            .maybeSingle();

        if (roomError || !data) {
            throw new Error('ไม่พบห้องเกม หรือรหัสห้องไม่ถูกต้อง');
        }
        room = data as RoomRecord;
    }

    // Only check for existing session if this browser already had a session_id (saves 1,000 SELECTs on fresh scans!)
    if (!opts?.isBrandNewSession) {
        const { data: existingPlayer } = await supabase
            .from('players')
            .select('id, room_id, name, avatar, score, combo, joined_at, session_id')
            .eq('room_id', room.id)
            .eq('session_id', sessionId)
            .maybeSingle();

        if (existingPlayer) {
            const { data: updatedPlayer, error: updateErr } = await supabase
                .from('players')
                .update({ name: cleanName, avatar })
                .eq('id', existingPlayer.id)
                .select('id, room_id, name, avatar, score, combo, joined_at, session_id')
                .single();

            if (updateErr) throw updateErr;
            return { room, player: updatedPlayer as PlayerRecord, playerId: updatedPlayer.id };
        }
    }

    if (room.status === 'FINISHED') {
        throw new Error('เกมในห้องนี้จบลงแล้ว');
    }
    if (room.status !== 'WAITING') {
        throw new Error('เกมเริ่มไปแล้ว ไม่สามารถเข้าห้องใหม่กลางคันได้');
    }

    const { data: newPlayer, error: playerError } = await supabase
        .from('players')
        .insert([
            {
                room_id: room.id,
                name: cleanName,
                avatar,
                score: 0,
                combo: 0,
                session_id: sessionId,
            },
        ])
        .select('id, room_id, name, avatar, score, combo, joined_at, session_id')
        .single();

    if (playerError || !newPlayer) {
        throw new Error(playerError?.message || 'ไม่สามารถเข้าร่วมห้องได้ กรุณาลองใหม่');
    }

    return { room, player: newPlayer as PlayerRecord, playerId: newPlayer.id };
};

/**
 * Fetches ALL players in a room safely past PostgREST's 1,000-row single-response cap using pagination.
 * Supports incremental sync via `afterJoinedAt` so lobby polling downloads 0 rows when idle!
 */
export const fetchRoomPlayersPaginated = async (
    roomId: string,
    afterJoinedAt?: string | null
): Promise<PlayerRecord[]> => {
    if (!isSupabaseConfigured()) return [];

    const pageSize = 1000;
    const all: PlayerRecord[] = [];
    let from = 0;

    while (true) {
        let query = supabase
            .from('players')
            .select('id, room_id, name, avatar, score, combo, joined_at, session_id')
            .eq('room_id', roomId)
            .order('joined_at', { ascending: true })
            .range(from, from + pageSize - 1);

        if (afterJoinedAt) {
            query = query.gt('joined_at', afterJoinedAt);
        }

        const { data, error } = await query;
        if (error || !data || data.length === 0) break;

        all.push(...(data as PlayerRecord[]));
        if (data.length < pageSize) break;
        from += pageSize;

        // Hard safety cap (up to 5,000 rows)
        if (from >= 5000) break;
    }

    return all;
};

/**
 * Fallback direct single-answer DB insert (ONLY called if uplink Broadcast fails after retry).
 * Never updates `players.score` so scores remain hidden until Reveal.
 */
export const recordAnswer = async (
    playerId: string,
    roomId: string,
    questionId: string,
    option: string,
    isCorrect: boolean,
    responseTime: number,
    scoreAwarded: number
) => {
    if (!isSupabaseConfigured()) return;

    const { error } = await supabase.from('answers').insert([
        {
            player_id: playerId,
            room_id: roomId,
            question_id: questionId,
            selected_option: option,
            is_correct: isCorrect,
            response_time: Number(responseTime.toFixed(2)),
            score_awarded: scoreAwarded,
        },
    ]);

    if (error) throw error;
};

/**
 * Host-side chunked batch insert of all answers for a question (500 rows/chunk -> 2 calls for 1,000 players!).
 * Eliminates 1,000 concurrent player DB writes during the answering spike!
 */
export const batchInsertAnswers = async (
    rows: Array<{
        player_id: string;
        room_id: string;
        question_id: string;
        selected_option: string;
        is_correct: boolean;
        response_time: number;
        score_awarded: number;
    }>
) => {
    if (!isSupabaseConfigured() || rows.length === 0) return;

    const chunkSize = 500;
    for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize);
        const { error } = await supabase.from('answers').insert(chunk);
        if (error) {
            console.warn(`Batch answers insert chunk ${i} failed:`, error.message);
        }
    }
};

/**
 * Host-side chunked batch upsert of ONLY changed player scores/combos (250 rows/chunk -> <= 4 calls for 1,000 players!).
 */
export const persistPlayerScores = async (changedPlayers: PlayerRecord[]) => {
    if (!isSupabaseConfigured() || changedPlayers.length === 0) return;

    const payload = changedPlayers
        .filter((p) => p.id && p.room_id)
        .map((p) => ({
            id: p.id,
            room_id: p.room_id,
            name: p.name,
            avatar: p.avatar,
            score: p.score || 0,
            combo: p.combo || 0,
            session_id: p.session_id || null,
        }));

    if (payload.length === 0) return;

    const chunkSize = 250;
    for (let i = 0; i < payload.length; i += chunkSize) {
        const chunk = payload.slice(i, i + chunkSize);
        const { error } = await supabase.from('players').upsert(chunk, { onConflict: 'id' });
        if (error) {
            console.warn(`Score upsert chunk ${i} failed, falling back to throttled updates:`, error.message);
            // Bounded concurrency fallback (20 at a time so we never saturate browser sockets)
            for (let j = 0; j < chunk.length; j += 20) {
                const mini = chunk.slice(j, j + 20);
                await Promise.all(
                    mini.map((p) =>
                        supabase
                            .from('players')
                            .update({ score: p.score, combo: p.combo })
                            .eq('id', p.id)
                    )
                );
            }
        }
    }
};

export const getExistingSessionId = (): string | null => {
    try {
        return window.localStorage.getItem('quiz_session_id');
    } catch {
        return null;
    }
};

export const getOrCreateSessionId = (): { sessionId: string; isNew: boolean } => {
    const generated = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    try {
        const existing = window.localStorage.getItem('quiz_session_id');
        if (existing) {
            return { sessionId: existing, isNew: false };
        }
        window.localStorage.setItem('quiz_session_id', generated);
        return { sessionId: generated, isNew: true };
    } catch {
        return { sessionId: generated, isNew: true };
    }
};
