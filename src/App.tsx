import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Clock,
  Flame,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Send,
  Square,
  Volume2,
  X,
} from "lucide-react";
import { FluencyScoreWidget } from "./components/FluencyScoreWidget";
import { LiveWaveform } from "./components/LiveWaveform";
import { MistakeNotebook } from "./components/MistakeNotebook";
import { PartnerSelector } from "./components/PartnerSelector";
import { PARTNERS, STRICTNESS_OPTIONS, TOPICS } from "./constants/partners";
import {
  ConversationMessage,
  GrammarAnalysis,
  PartnerId,
  StrictnessLevel,
  TopicId,
} from "./types";
import {
  decode24kHzPCMToAudioBuffer,
  downsampleBuffer,
  encodeFloat32ChunksToWavBase64,
  floatTo16BitPCMBase64,
  playBase64Audio,
} from "./utils/audio";
import {
  countFillersAndWords,
  detectPausesInPcmChunks,
  INITIAL_FLUENCY_STATS,
  LiveFluencyStats,
} from "./utils/fluency";

type CallStatus = "idle" | "connecting" | "connected";
const WS_OPEN = 1;
const LIVE_SESSION_LIMIT_SECONDS = 15 * 60;
const STREAK_STORAGE_KEY = "speakpair_daily_streak_v1";

interface DailyStreakState {
  count: number;
  lastCompletedDate: string | null;
}

function getLocalDateKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getYesterdayDateKey(date = new Date()): string {
  return getLocalDateKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1));
}

function loadStoredStreak(): DailyStreakState {
  if (typeof window === "undefined") {
    return { count: 0, lastCompletedDate: null };
  }
  try {
    const raw = window.localStorage.getItem(STREAK_STORAGE_KEY);
    if (!raw) return { count: 0, lastCompletedDate: null };
    const parsed = JSON.parse(raw) as Partial<DailyStreakState>;
    const count =
      typeof parsed.count === "number" && Number.isFinite(parsed.count) && parsed.count >= 0
        ? Math.floor(parsed.count)
        : 0;
    const lastCompletedDate =
      typeof parsed.lastCompletedDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.lastCompletedDate)
        ? parsed.lastCompletedDate
        : null;
    return { count, lastCompletedDate };
  } catch {
    return { count: 0, lastCompletedDate: null };
  }
}

function formatSecondsMmSs(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = String(Math.floor(clamped / 60)).padStart(2, "0");
  const secs = String(clamped % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

async function safeFetchJson<T>(
  url: string,
  init?: RequestInit,
  retriesLeft = 2,
  timeoutMs = 35000
): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  let rawText = "";
  try {
    res = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
      signal: controller.signal,
    });
    rawText = res.type === "opaqueredirect" ? "" : await res.text();
  } catch (err) {
    window.clearTimeout(timer);
    if (retriesLeft > 0) {
      await fetch("/api/health", { credentials: "same-origin", cache: "no-store" }).catch(() => {});
      const delayMs = (3 - retriesLeft) * 550;
      await new Promise((r) => setTimeout(r, delayMs));
      return safeFetchJson<T>(url, init, retriesLeft - 1, timeoutMs);
    }
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    throw new Error(
      isAbort
        ? "The coaching service took too long to respond. Please speak a shorter sentence or try again."
        : "Unable to reach the coaching service. Please reload the page and try again."
    );
  } finally {
    window.clearTimeout(timer);
  }

  let parsed: (T & { error?: string }) | null = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as T & { error?: string };
    } catch {
      parsed = null;
    }
  }

  if (!parsed || res.type === "opaqueredirect") {
    if (
      retriesLeft > 0 &&
      (res.type === "opaqueredirect" ||
        res.redirected ||
        res.status === 404 ||
        res.status === 502 ||
        res.status === 503 ||
        res.status === 504 ||
        res.status === 0)
    ) {
      await fetch("/api/health", { credentials: "same-origin", cache: "no-store" }).catch(() => {});
      const delayMs = (3 - retriesLeft) * 600;
      await new Promise((r) => setTimeout(r, delayMs));
      return safeFetchJson<T>(url, init, retriesLeft - 1, timeoutMs);
    }
    const snippet = rawText
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 70);
    if (res.status === 404 || snippet.toLowerCase().includes("route could not be found")) {
      throw new Error(
        "The coaching backend service is not running at this URL (HTTP 404). Please open the live full-stack app preview inside AI Studio or reload the page."
      );
    }
    throw new Error(
      `Your preview session expired or could not reach the coaching service (HTTP ${res.status}${
        res.redirected || res.type === "opaqueredirect" ? ", redirected" : ""
      }${snippet ? `: ${snippet}` : ""}). Click Reload Page and try again.`
    );
  }

  if (!res.ok) {
    throw new Error(parsed.error || `Request failed (HTTP ${res.status}).`);
  }

  return parsed;
}

export default function App() {
  const [selectedPartner, setSelectedPartner] = useState<PartnerId>("billal");
  const [strictness, setStrictness] = useState<StrictnessLevel>("balanced");
  const [topic, setTopic] = useState<TopicId>("free");

  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [textInput, setTextInput] = useState("");
  const [isSendingTurn, setIsSendingTurn] = useState(false);

  // Live call state
  const [callStatus, setCallStatus] = useState<CallStatus>("idle");
  const [isMuted, setIsMuted] = useState(false);
  const [partnerSpeaking, setPartnerSpeaking] = useState(false);
  const [liveUserDraft, setLiveUserDraft] = useState("");
  const [livePartnerDraft, setLivePartnerDraft] = useState("");
  const [callSeconds, setCallSeconds] = useState(0);

  // Push-to-talk voice clip recording state
  const [isRecordingClip, setIsRecordingClip] = useState(false);

  // Playback & error state
  const [previewingPartner, setPreviewingPartner] = useState<PartnerId | null>(null);
  const [speakingKey, setSpeakingKey] = useState<string | null>(null);
  const [playbackRate, setPlaybackRate] = useState<1.0 | 0.85>(1.0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [sessionLimitNotice, setSessionLimitNotice] = useState<string | null>(null);
  const [streakState, setStreakState] = useState<DailyStreakState>(() => loadStoredStreak());
  const [todayKey, setTodayKey] = useState<string>(() => getLocalDateKey());
  const [liveFluencyStats, setLiveFluencyStats] =
    useState<LiveFluencyStats>(INITIAL_FLUENCY_STATS);
  const [analyserNode, setAnalyserNode] = useState<AnalyserNode | null>(null);
  const [isVadCapturing, setIsVadCapturing] = useState(false);
  const [micSilentWarning, setMicSilentWarning] = useState(false);
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>("");

  // Audio & WebSocket refs
  const wsRef = useRef<WebSocket | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const isMutedRef = useRef(false);
  const partnerSpeakingRef = useRef(false);
  const partnerSpeakingTimeoutRef = useRef<number | null>(null);
  const vadActiveRef = useRef(false);
  const vadProcessingRef = useRef(false);
  const finishVadTurnRef = useRef<(() => void) | null>(null);
  const playbackRateRef = useRef<1.0 | 0.85>(1.0);
  const callSessionTokenRef = useRef(0);
  const liveConnectTimeoutRef = useRef<number | null>(null);
  const liveActivityTimeoutRef = useRef<number | null>(null);

  const pendingUserTranscriptRef = useRef("");
  const pendingPartnerTranscriptRef = useRef("");
  const hasUserSpokenInLiveTurnRef = useRef(false);
  const pendingLiveTurnPausesRef = useRef(0);
  const turnCounterRef = useRef(0);
  const messagesRef = useRef<ConversationMessage[]>([]);

  const clipCtxRef = useRef<AudioContext | null>(null);
  const clipStreamRef = useRef<MediaStream | null>(null);
  const clipProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const clipChunksRef = useRef<Float32Array[]>([]);
  const currentAudioElRef = useRef<HTMLAudioElement | null>(null);
  const ttsCacheRef = useRef<Map<string, string>>(new Map());
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const refreshAudioInputs = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter((d) => d.kind === "audioinput");
      setAudioInputs(mics);
    } catch {
      // Ignore device enumeration errors
    }
  }, []);

  useEffect(() => {
    void refreshAudioInputs();
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const onChange = () => {
      void refreshAudioInputs();
    };
    md.addEventListener("devicechange", onChange);
    return () => md.removeEventListener("devicechange", onChange);
  }, [refreshAudioInputs]);

  // Keep auth bridge cookie warm and refresh local calendar date after idle/midnight rollover
  useEffect(() => {
    const pingHealth = () => {
      const currentDay = getLocalDateKey();
      setTodayKey((prev) => (prev === currentDay ? prev : currentDay));
      if (document.visibilityState !== "hidden") {
        void fetch("/api/health", {
          credentials: "same-origin",
          cache: "no-store",
        }).catch(() => {});
      }
    };
    pingHealth();
    const interval = window.setInterval(pingHealth, 45000);
    document.addEventListener("visibilitychange", pingHealth);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", pingHealth);
    };
  }, []);

  const recordCompletedSpeakingTurn = useCallback(() => {
    const now = new Date();
    const today = getLocalDateKey(now);
    const yesterday = getYesterdayDateKey(now);
    setTodayKey(today);

    setStreakState((prev) => {
      if (prev.lastCompletedDate === today) {
        return prev;
      }
      const nextCount = prev.lastCompletedDate === yesterday ? prev.count + 1 : 1;
      const nextState: DailyStreakState = {
        count: nextCount,
        lastCompletedDate: today,
      };
      try {
        window.localStorage.setItem(STREAK_STORAGE_KEY, JSON.stringify(nextState));
      } catch {
        // Ignore storage errors in private/restricted browsing modes
      }
      return nextState;
    });
  }, []);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    playbackRateRef.current = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    if (callStatus !== "connected") {
      setCallSeconds(0);
      return;
    }
    const timer = window.setInterval(() => {
      setCallSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [callStatus]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [messages, liveUserDraft, livePartnerDraft]);

  const stopAnyStandaloneAudio = useCallback(() => {
    if (currentAudioElRef.current) {
      currentAudioElRef.current.pause();
      currentAudioElRef.current.src = "";
      currentAudioElRef.current = null;
    }
    setPreviewingPartner(null);
    setSpeakingKey(null);
  }, []);

  const stopLiveAudioQueue = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // Ignore already stopped buffer source
      }
    }
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
    partnerSpeakingRef.current = false;
    setPartnerSpeaking(false);
  }, []);

  const analyzeUtterance = useCallback(
    async (
      messageId: string,
      utterance: string,
      strictnessVal: StrictnessLevel,
      topicVal: TopicId
    ) => {
      try {
        const recentContext = messagesRef.current.slice(-4).map((m) => ({
          role: m.role,
          text: m.text,
        }));

        const data = await safeFetchJson<GrammarAnalysis>("/api/analyze-grammar", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            utterance,
            strictness: strictnessVal,
            topic: topicVal,
            contextMessages: recentContext,
          }),
        });

        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? { ...m, analysis: data as GrammarAnalysis, analyzing: false }
              : m
          )
        );
      } catch (err) {
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, analyzing: false } : m))
        );
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to analyze sentence grammar."
        );
      }
    },
    []
  );

  const commitPendingUserTranscript = useCallback(
    (partnerId: PartnerId, strictnessVal: StrictnessLevel, topicVal: TopicId) => {
      const cleaned = pendingUserTranscriptRef.current.replace(/\s+/g, " ").trim();
      pendingUserTranscriptRef.current = "";
      setLiveUserDraft("");

      if (!cleaned) return;

      turnCounterRef.current += 1;
      hasUserSpokenInLiveTurnRef.current = true;
      const audioPauses = pendingLiveTurnPausesRef.current;
      pendingLiveTurnPausesRef.current = 0;
      const { totalWords, fillerCount, ellipsisPauses } = countFillersAndWords(cleaned);
      const turnPauses = Math.max(audioPauses, ellipsisPauses);
      if (totalWords > 0) {
        setLiveFluencyStats((prev) => ({
          turnCount: prev.turnCount + 1,
          totalWords: prev.totalWords + totalWords,
          fillerCount: prev.fillerCount + fillerCount,
          totalPauses: prev.totalPauses + turnPauses,
        }));
      }

      const msgId = `user-${Date.now()}-${turnCounterRef.current}`;
      const newMessage: ConversationMessage = {
        id: msgId,
        turnNumber: turnCounterRef.current,
        role: "user",
        partnerId,
        text: cleaned,
        timestamp: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
        source: "live",
        analyzing: true,
      };

      setMessages((prev) => [...prev, newMessage]);
      void analyzeUtterance(msgId, cleaned, strictnessVal, topicVal);
    },
    [analyzeUtterance]
  );

  const commitPendingPartnerTranscript = useCallback(
    (partnerId: PartnerId) => {
      const cleaned = pendingPartnerTranscriptRef.current.replace(/\s+/g, " ").trim();
      pendingPartnerTranscriptRef.current = "";
      setLivePartnerDraft("");

      if (!cleaned) return;

      const newMessage: ConversationMessage = {
        id: `partner-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        turnNumber: turnCounterRef.current,
        role: "partner",
        partnerId,
        text: cleaned,
        timestamp: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
        source: "live",
      };

      setMessages((prev) => [...prev, newMessage]);
      if (hasUserSpokenInLiveTurnRef.current) {
        hasUserSpokenInLiveTurnRef.current = false;
        recordCompletedSpeakingTurn();
      }
    },
    [recordCompletedSpeakingTurn]
  );

  const endLiveCall = useCallback(() => {
    hasUserSpokenInLiveTurnRef.current = false;
    pendingLiveTurnPausesRef.current = 0;
    callSessionTokenRef.current += 1;
    if (liveConnectTimeoutRef.current) {
      window.clearTimeout(liveConnectTimeoutRef.current);
      liveConnectTimeoutRef.current = null;
    }
    if (liveActivityTimeoutRef.current) {
      window.clearTimeout(liveActivityTimeoutRef.current);
      liveActivityTimeoutRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onerror = null;
        wsRef.current.onclose = null;
        wsRef.current.close();
      } catch {
        // Ignore close error
      }
      wsRef.current = null;
    }

    if (currentAudioElRef.current) {
      try {
        currentAudioElRef.current.pause();
        currentAudioElRef.current.src = "";
      } catch {
        // Ignore audio cleanup error
      }
      currentAudioElRef.current = null;
    }

    vadActiveRef.current = false;
    vadProcessingRef.current = false;
    finishVadTurnRef.current = null;

    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }

    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((track) => track.stop());
      micStreamRef.current = null;
    }

    if (inputCtxRef.current) {
      void inputCtxRef.current.close();
      inputCtxRef.current = null;
    }

    stopLiveAudioQueue();

    if (outputCtxRef.current) {
      void outputCtxRef.current.close();
      outputCtxRef.current = null;
    }

    if (partnerSpeakingTimeoutRef.current) {
      window.clearTimeout(partnerSpeakingTimeoutRef.current);
      partnerSpeakingTimeoutRef.current = null;
    }

    analyserRef.current = null;
    setAnalyserNode(null);
    setIsVadCapturing(false);
    setMicSilentWarning(false);
    partnerSpeakingRef.current = false;
    setCallStatus("idle");
    setIsMuted(false);
    setPartnerSpeaking(false);
    setLiveUserDraft("");
    setLivePartnerDraft("");
  }, [stopLiveAudioQueue]);

  useEffect(() => {
    if (callStatus === "connected" && callSeconds >= LIVE_SESSION_LIMIT_SECONDS) {
      endLiveCall();
      setSessionLimitNotice(
        "Your 15-minute live practice session limit was reached. Review your Mistake Notebook or start a new call anytime."
      );
    }
  }, [callSeconds, callStatus, endLiveCall]);

  useEffect(() => {
    return () => {
      endLiveCall();
      stopAnyStandaloneAudio();
    };
  }, [endLiveCall, stopAnyStandaloneAudio]);

  const startHandsFreeFallback = useCallback(
    (
      analyser: AnalyserNode,
      inputCtx: AudioContext,
      processor: ScriptProcessorNode,
      silentGain: GainNode,
      activePartnerId: PartnerId,
      activeStrictness: StrictnessLevel,
      activeTopic: TopicId
    ) => {
      vadActiveRef.current = true;
      setCallStatus("connected");
      setErrorMessage(null);
      setMicSilentWarning(false);

      if (inputCtx.state === "suspended") {
        void inputCtx.resume().catch(() => {});
      }

      // Ensure processor graph is connected so onaudioprocess ticks reliably
      try {
        analyser.connect(processor);
        processor.connect(silentGain);
      } catch {
        // Ignore if already connected
      }

      const PRE_ROLL_FRAMES = 10; // ~420ms pre-roll so initial syllables are never clipped
      const CALIBRATION_FRAMES = 5; // ~200ms ambient baseline before VAD onset triggers
      const MIN_SPEECH_MS = 300;
      const SILENCE_HANG_MS = 480;
      const MAX_UTTERANCE_MS = 8500;

      let preRollChunks: Float32Array[] = [];
      let capturedChunks: Float32Array[] = [];
      let noiseFloor = 0.005;
      let calibrationFrames = 0;
      let deadZeroFrames = 0;
      let isSpeechCapturing = false;
      let speechFrames = 0;
      let bargeInFrames = 0;
      let speechStartedAt = 0;
      let lastVoiceAt = 0;
      let peakRmsDuringTurn = 0;
      let userHasSpoken = false;
      let vadTurnCounter = 0;

      // Greet the user asynchronously without blocking voice detection
      void (async () => {
        try {
          const topicLabel =
            TOPICS.find((t) => t.id === activeTopic)?.label || "Free Conversation";
          const greetingText =
            activePartnerId === "billal"
              ? `Hi! I'm Billal. Let's practice ${topicLabel} together—speak naturally whenever you're ready, and I'll help fix any grammar mistakes.`
              : `Hello! I'm Sadia. Let's chat about ${topicLabel}—just start speaking whenever you're ready, and I'll gently guide your grammar.`;

          const data = await safeFetchJson<{ audioBase64?: string; audioMimeType?: string }>(
            "/api/tts",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text: greetingText, partner: activePartnerId }),
            }
          );
          if (
            data.audioBase64 &&
            vadActiveRef.current &&
            !userHasSpoken &&
            !isSpeechCapturing &&
            !vadProcessingRef.current
          ) {
            const greetingId = `partner-${Date.now()}-greet`;
            setMessages((prev) => [
              ...prev,
              {
                id: greetingId,
                turnNumber: turnCounterRef.current,
                role: "partner",
                partnerId: activePartnerId,
                text: greetingText,
                timestamp: new Date().toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
                source: "voice-clip",
                audioBase64: data.audioBase64,
                audioMimeType: data.audioMimeType || "audio/wav",
              },
            ]);
            partnerSpeakingRef.current = true;
            setPartnerSpeaking(true);
            const { audio, promise } = playBase64Audio(
              data.audioBase64,
              data.audioMimeType || "audio/wav",
              playbackRateRef.current
            );
            currentAudioElRef.current = audio;
            await promise.catch(() => {});
            if (currentAudioElRef.current === audio) {
              currentAudioElRef.current = null;
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (
            vadActiveRef.current &&
            (msg.toLowerCase().includes("reload") ||
              msg.toLowerCase().includes("refresh") ||
              msg.includes("HTTP 404") ||
              msg.includes("API key"))
          ) {
            setErrorMessage(msg);
          }
          // Otherwise non-fatal if greeting fails; user can still speak right away
        } finally {
          partnerSpeakingRef.current = false;
          setPartnerSpeaking(false);
        }
      })();

      const finalizeTurn = async (manual: boolean) => {
        if (!isSpeechCapturing) return;
        isSpeechCapturing = false;
        setIsVadCapturing(false);

        const chunksToSend = capturedChunks;
        const turnPeak = peakRmsDuringTurn;
        capturedChunks = [];
        preRollChunks = [];
        speechFrames = 0;
        bargeInFrames = 0;
        peakRmsDuringTurn = 0;

        let totalSamples = 0;
        for (const c of chunksToSend) totalSamples += c.length;

        if (!vadActiveRef.current) {
          setLiveUserDraft("");
          return;
        }

        if (totalSamples < 3200 || (!manual && turnPeak < 0.0045)) {
          setLiveUserDraft("");
          if (manual) {
            setErrorMessage(
              "No audio was captured. Make sure your microphone is not muted and speak for a moment before sending."
            );
          }
          return;
        }

        vadTurnCounter += 1;
        const turnId = vadTurnCounter;
        vadProcessingRef.current = true;
        setLiveUserDraft("Thinking...");

        try {
          // Trim trailing silence frames (>150ms tail) so the uploaded WAV is compact & fast
          let trimEnd = chunksToSend.length;
          const tailKeep = 2;
          const trimThresh = Math.max(noiseFloor * 1.35, 0.005);
          while (trimEnd > tailKeep + 4) {
            const chunk = chunksToSend[trimEnd - 1 - tailKeep];
            let sSq = 0;
            for (let i = 0; i < chunk.length; i++) sSq += chunk[i] * chunk[i];
            if (Math.sqrt(sSq / chunk.length) < trimThresh) {
              trimEnd -= 1;
            } else {
              break;
            }
          }
          const trimmedChunks = chunksToSend.slice(0, trimEnd);
          const audioPauses = detectPausesInPcmChunks(trimmedChunks, 16000, noiseFloor);

          const audioBase64 = encodeFloat32ChunksToWavBase64(trimmedChunks, 16000);
          const historyPayload = messagesRef.current.slice(-4).map((m) => ({
            role: m.role,
            text: m.text,
          }));
          const data = await safeFetchJson<{
            userText?: string;
            replyText: string;
            audioBase64?: string;
            audioMimeType?: string;
            analysis?: GrammarAnalysis;
          }>("/api/coach-turn", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              audioBase64,
              mimeType: "audio/wav",
              partner: activePartnerId,
              strictness: activeStrictness,
              topic: activeTopic,
              history: historyPayload,
              deferTts: true,
            }),
          });

          if (!vadActiveRef.current) return;

          if (data.userText) {
            const spokenText = data.userText;
            const { totalWords, fillerCount, ellipsisPauses } = countFillersAndWords(spokenText);
            const turnPauses = Math.max(audioPauses, ellipsisPauses);
            if (totalWords > 0) {
              setLiveFluencyStats((prev) => ({
                turnCount: prev.turnCount + 1,
                totalWords: prev.totalWords + totalWords,
                fillerCount: prev.fillerCount + fillerCount,
                totalPauses: prev.totalPauses + turnPauses,
              }));
            }
            turnCounterRef.current += 1;
            const nowLabel = new Date().toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
            });
            const partnerMsgId = `partner-${Date.now()}-${turnCounterRef.current}`;
            setMessages((prev) => [
              ...prev,
              {
                id: `user-${Date.now()}-${turnCounterRef.current}`,
                turnNumber: turnCounterRef.current,
                role: "user",
                partnerId: activePartnerId,
                text: spokenText,
                timestamp: nowLabel,
                source: "voice-clip",
                analysis: data.analysis,
              },
              {
                id: partnerMsgId,
                turnNumber: turnCounterRef.current,
                role: "partner",
                partnerId: activePartnerId,
                text: data.replyText,
                timestamp: nowLabel,
                source: "voice-clip",
              },
            ]);

            recordCompletedSpeakingTurn();
            setLiveUserDraft("");
            // Unlock mic capture while partner speech synthesizes & plays so barge-in works immediately
            vadProcessingRef.current = false;
            partnerSpeakingRef.current = true;
            setPartnerSpeaking(true);

            let audioB64 = data.audioBase64;
            let audioMime = data.audioMimeType || "audio/wav";
            if (!audioB64) {
              const ttsData = await safeFetchJson<{
                audioBase64?: string;
                audioMimeType?: string;
              }>("/api/tts", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  text: data.replyText,
                  partner: activePartnerId,
                }),
              });
              audioB64 = ttsData.audioBase64;
              audioMime = ttsData.audioMimeType || "audio/wav";
            }

            if (audioB64 && vadActiveRef.current && partnerSpeakingRef.current && !isSpeechCapturing) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === partnerMsgId
                    ? { ...m, audioBase64: audioB64, audioMimeType: audioMime }
                    : m
                )
              );
              const { audio, promise } = playBase64Audio(
                audioB64,
                audioMime,
                playbackRateRef.current
              );
              currentAudioElRef.current = audio;
              await promise.catch(() => {});
              if (currentAudioElRef.current === audio) {
                currentAudioElRef.current = null;
              }
            }
          }
        } catch (err) {
          if (vadActiveRef.current) {
            setErrorMessage(
              err instanceof Error ? err.message : "Failed to process voice turn."
            );
          }
        } finally {
          if (turnId === vadTurnCounter && !isSpeechCapturing) {
            partnerSpeakingRef.current = false;
            setPartnerSpeaking(false);
            vadProcessingRef.current = false;
            setLiveUserDraft("");
          }
        }
      };

      finishVadTurnRef.current = () => {
        void finalizeTurn(true);
      };

      processor.onaudioprocess = (event) => {
        if (!vadActiveRef.current) return;
        if (isMutedRef.current || vadProcessingRef.current) {
          if (isSpeechCapturing) {
            void finalizeTurn(false);
          } else {
            preRollChunks = [];
            speechFrames = 0;
            bargeInFrames = 0;
          }
          return;
        }

        const rawInput = event.inputBuffer.getChannelData(0);
        let sumSquares = 0;
        for (let i = 0; i < rawInput.length; i++) {
          sumSquares += rawInput[i] * rawInput[i];
        }
        const rms = Math.sqrt(sumSquares / rawInput.length);
        const downsampled = downsampleBuffer(rawInput, inputCtx.sampleRate, 16000);
        const chunkCopy = new Float32Array(downsampled);

        if (rms < 0.00025) {
          deadZeroFrames += 1;
          if (deadZeroFrames === 90) {
            setMicSilentWarning(true);
          }
        } else {
          if (deadZeroFrames >= 90) {
            setMicSilentWarning(false);
          }
          deadZeroFrames = 0;
        }

        const startThreshold = Math.min(0.022, Math.max(noiseFloor * 1.85, 0.009));
        const sustainThreshold = Math.min(
          0.022,
          Math.max(noiseFloor * 1.55, peakRmsDuringTurn * 0.28, 0.0085)
        );
        const now = performance.now();

        // Allow voice barge-in while partner TTS audio is playing
        if (partnerSpeakingRef.current) {
          preRollChunks.push(chunkCopy);
          if (preRollChunks.length > PRE_ROLL_FRAMES) {
            preRollChunks.shift();
          }
          if (rms >= Math.max(startThreshold * 1.4, 0.020)) {
            bargeInFrames += 1;
            if (bargeInFrames >= 2) {
              bargeInFrames = 0;
              if (currentAudioElRef.current) {
                try {
                  currentAudioElRef.current.pause();
                  currentAudioElRef.current.src = "";
                } catch {
                  // Ignore stop error
                }
                currentAudioElRef.current = null;
              }
              vadTurnCounter += 1;
              partnerSpeakingRef.current = false;
              setPartnerSpeaking(false);
              userHasSpoken = true;
              isSpeechCapturing = true;
              speechStartedAt = now;
              lastVoiceAt = now;
              peakRmsDuringTurn = rms;
              capturedChunks = [...preRollChunks];
              preRollChunks = [];
              setIsVadCapturing(true);
              setLiveUserDraft("Listening to you...");
            }
          } else {
            bargeInFrames = 0;
          }
          return;
        }

        if (calibrationFrames < CALIBRATION_FRAMES && rms < 0.018) {
          const sample = Math.min(0.012, Math.max(0.0015, rms));
          noiseFloor =
            calibrationFrames === 0 ? sample : noiseFloor * 0.72 + sample * 0.28;
          calibrationFrames += 1;
          preRollChunks.push(chunkCopy);
          if (preRollChunks.length > PRE_ROLL_FRAMES) {
            preRollChunks.shift();
          }
          return;
        }
        calibrationFrames = CALIBRATION_FRAMES;

        if (!isSpeechCapturing) {
          preRollChunks.push(chunkCopy);
          if (preRollChunks.length > PRE_ROLL_FRAMES) {
            preRollChunks.shift();
          }

          if (rms < startThreshold) {
            noiseFloor = Math.min(
              0.012,
              Math.max(0.0015, noiseFloor * 0.96 + Math.min(rms, 0.015) * 0.04)
            );
            speechFrames = 0;
          } else {
            speechFrames += 1;
            lastVoiceAt = now;
            if (speechFrames >= 2) {
              userHasSpoken = true;
              isSpeechCapturing = true;
              speechStartedAt = now;
              peakRmsDuringTurn = rms;
              capturedChunks = [...preRollChunks];
              preRollChunks = [];
              setIsVadCapturing(true);
              setLiveUserDraft("Listening to you...");
            }
          }
        } else {
          capturedChunks.push(chunkCopy);
          if (rms > peakRmsDuringTurn) {
            peakRmsDuringTurn = rms;
          }
          if (rms > sustainThreshold) {
            lastVoiceAt = now;
          }
          const duration = now - speechStartedAt;
          const silenceElapsed = now - lastVoiceAt;
          if (
            (duration >= MIN_SPEECH_MS && silenceElapsed >= SILENCE_HANG_MS) ||
            duration >= MAX_UTTERANCE_MS
          ) {
            void finalizeTurn(false);
          }
        }
      };
    },
    []
  );

  const startLiveCall = async () => {
    if (callStatus !== "idle") return;
    hasUserSpokenInLiveTurnRef.current = false;
    pendingLiveTurnPausesRef.current = 0;
    setLiveFluencyStats(INITIAL_FLUENCY_STATS);
    setErrorMessage(null);
    setSessionLimitNotice(null);
    setMicSilentWarning(false);
    stopAnyStandaloneAudio();

    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMessage(
        "Microphone capture is not supported in this browser context. Please type your sentence below or open the app in a secure HTTPS tab."
      );
      return;
    }

    callSessionTokenRef.current += 1;
    const sessionToken = callSessionTokenRef.current;
    setCallStatus("connecting");

    const activePartnerId = selectedPartner;
    const activeStrictness = strictness;
    const activeTopic = topic;

    try {
      // Verify backend & auth session before opening microphone or WebSocket upgrade
      let probe: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        probe = await fetch("/api/health", {
          credentials: "same-origin",
          cache: "no-store",
          redirect: "manual",
        });
        if (probe.type !== "opaqueredirect" && !probe.redirected && probe.ok) {
          break;
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 450));
        }
      }
      if (!probe || probe.type === "opaqueredirect" || probe.redirected || !probe.ok) {
        if (probe?.status === 404) {
          throw new Error(
            "The coaching backend service is not running at this URL (HTTP 404). Please open the live full-stack app preview inside AI Studio or reload the page."
          );
        }
        throw new Error(
          `Your preview session needs a quick reload to reach the coaching service (HTTP ${probe?.status || 302}). Click Reload Page and try again.`
        );
      }
      const probeText = await probe.text();
      let probeData: {
        ok?: boolean;
        hasApiKey?: boolean;
        supportsLiveWs?: boolean;
      } | null = null;
      try {
        probeData = JSON.parse(probeText);
      } catch {
        probeData = null;
      }
      if (!probeData?.ok) {
        throw new Error(
          "Your preview session returned an invalid backend response. Click Reload Page and try again."
        );
      }
      if (probeData.hasApiKey === false) {
        throw new Error(
          "GEMINI_API_KEY is missing on the server. Add GEMINI_API_KEY in Vercel Environment Variables (or AI Studio Secrets) and reload."
        );
      }

      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      if (selectedMicId) {
        audioConstraints.deviceId = { exact: selectedMicId };
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
      });
      if (callSessionTokenRef.current !== sessionToken) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      micStreamRef.current = stream;
      void refreshAudioInputs();

      const inputCtx = new AudioContext();
      const outputCtx = new AudioContext({ sampleRate: 24000 });
      await inputCtx.resume();
      await outputCtx.resume();
      if (callSessionTokenRef.current !== sessionToken) {
        void inputCtx.close();
        void outputCtx.close();
        return;
      }
      inputCtxRef.current = inputCtx;
      outputCtxRef.current = outputCtx;
      nextStartTimeRef.current = 0;

      const source = inputCtx.createMediaStreamSource(stream);
      const analyser = inputCtx.createAnalyser();
      analyser.fftSize = 256;
      analyserRef.current = analyser;
      setAnalyserNode(analyser);

      const silentGain = inputCtx.createGain();
      silentGain.gain.value = 0;

      // Keep audio graph actively pulled to destination so analyser never stalls
      source.connect(analyser);
      analyser.connect(silentGain);
      silentGain.connect(inputCtx.destination);

      const processor = inputCtx.createScriptProcessor(2048, 1, 1);
      processorRef.current = processor;

      // Serverless deployments (such as Vercel) run HTTP routes without custom WS upgrades;
      // enter the responsive hands-free HTTPS voice loop immediately without a failed WS handshake.
      if (probeData.supportsLiveWs === false) {
        startHandsFreeFallback(
          analyser,
          inputCtx,
          processor,
          silentGain,
          activePartnerId,
          activeStrictness,
          activeTopic
        );
        return;
      }

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${protocol}//${window.location.host}/live?partner=${activePartnerId}&strictness=${activeStrictness}&topic=${activeTopic}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      let wsReady = false;
      let wsReadyAt = 0;
      let hasReceivedLiveOutput = false;
      let greetingCompleted = false;
      let switchedToFallback = false;
      let liveDeadZeroFrames = 0;
      let liveSpeechFrames = 0;
      let liveSpeechActiveAt = 0;
      let liveLastSpeechAt = 0;
      let liveInPause = false;
      let sentAudioEndForTurn = false;
      let silenceOutBuf: Float32Array<ArrayBuffer> | null = null;

      const clearLiveTimers = () => {
        if (liveConnectTimeoutRef.current) {
          window.clearTimeout(liveConnectTimeoutRef.current);
          liveConnectTimeoutRef.current = null;
        }
        if (liveActivityTimeoutRef.current) {
          window.clearTimeout(liveActivityTimeoutRef.current);
          liveActivityTimeoutRef.current = null;
        }
      };

      const fallbackToVoiceLoop = () => {
        if (switchedToFallback || callSessionTokenRef.current !== sessionToken) return;
        switchedToFallback = true;
        clearLiveTimers();
        if (wsRef.current) {
          try {
            wsRef.current.onopen = null;
            wsRef.current.onmessage = null;
            wsRef.current.onerror = null;
            wsRef.current.onclose = null;
            wsRef.current.close();
          } catch {
            // Ignore cleanup error
          }
          wsRef.current = null;
        }
        startHandsFreeFallback(
          analyser,
          inputCtx,
          processor,
          silentGain,
          activePartnerId,
          activeStrictness,
          activeTopic
        );
      };

      liveConnectTimeoutRef.current = window.setTimeout(() => {
        if (!wsReady && wsRef.current === ws && callSessionTokenRef.current === sessionToken) {
          fallbackToVoiceLoop();
        }
      }, 3500);

      ws.onopen = () => {
        if (callSessionTokenRef.current !== sessionToken) return;
        if (inputCtx.state === "suspended") {
          void inputCtx.resume().catch(() => {});
        }
        analyser.connect(processor);
        processor.connect(silentGain);
      };

      processor.onaudioprocess = (event) => {
        if (callSessionTokenRef.current !== sessionToken) return;
        if (isMutedRef.current) return;

        const inputData = event.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < inputData.length; i++) {
          sumSq += inputData[i] * inputData[i];
        }
        const rms = Math.sqrt(sumSq / inputData.length);

        if (rms < 0.00025) {
          liveDeadZeroFrames += 1;
          if (liveDeadZeroFrames === 90) {
            setMicSilentWarning(true);
          }
        } else {
          if (liveDeadZeroFrames >= 90) {
            setMicSilentWarning(false);
          }
          liveDeadZeroFrames = 0;
        }

        // Wait until Gemini Live session is ready AND give initial greeting a clean start window
        if (!wsReady || !wsRef.current || wsRef.current.readyState !== WS_OPEN) return;
        const now = performance.now();
        const sinceReady = now - wsReadyAt;
        if (!greetingCompleted && sinceReady < 2000 && rms < 0.03) {
          return;
        }

        // Suppress mild speaker echo / room hum while partner is speaking so Billal/Sadia isn't cut off mid-greeting,
        // while still allowing deliberate spoken barge-in (rms >= 0.024).
        let frameToEncode: Float32Array = inputData;
        if (partnerSpeakingRef.current && rms < 0.024) {
          if (!silenceOutBuf || silenceOutBuf.length !== inputData.length) {
            silenceOutBuf = new Float32Array(new ArrayBuffer(inputData.length * 4));
          }
          frameToEncode = silenceOutBuf;
        } else if (!partnerSpeakingRef.current) {
          // Track user speech & silence pauses to flush Gemini Live promptly and recover if Live VAD stalls
          if (rms >= 0.012) {
            liveSpeechFrames += 1;
            if (liveInPause && liveSpeechActiveAt > 0 && !sentAudioEndForTurn) {
              pendingLiveTurnPausesRef.current += 1;
              liveInPause = false;
            }
            liveLastSpeechAt = now;
            sentAudioEndForTurn = false;
            if (liveSpeechFrames >= 3 && liveSpeechActiveAt === 0) {
              liveSpeechActiveAt = now;
            }
          } else {
            liveSpeechFrames = 0;
            if (
              liveSpeechActiveAt > 0 &&
              !sentAudioEndForTurn &&
              now - liveLastSpeechAt >= 240
            ) {
              liveInPause = true;
            }
          }

          if (liveSpeechActiveAt > 0) {
            const silenceMs = now - liveLastSpeechAt;
            const continuousSpeechMs = now - liveSpeechActiveAt;
            if (silenceMs >= 750 && !sentAudioEndForTurn) {
              sentAudioEndForTurn = true;
              liveInPause = false;
              wsRef.current.send(JSON.stringify({ type: "audio_end" }));
            }
            if ((silenceMs >= 5500 || continuousSpeechMs >= 10500) && !switchedToFallback) {
              fallbackToVoiceLoop();
              return;
            }
          }
        }

        const downsampled = downsampleBuffer(frameToEncode, inputCtx.sampleRate, 16000);
        const base64 = floatTo16BitPCMBase64(downsampled);
        wsRef.current.send(JSON.stringify({ type: "audio", data: base64 }));
      };

      ws.onmessage = (event) => {
        if (callSessionTokenRef.current !== sessionToken) return;
        try {
          const msg = JSON.parse(event.data);

          if (msg.type === "ready") {
            wsReady = true;
            wsReadyAt = performance.now();
            if (liveConnectTimeoutRef.current) {
              window.clearTimeout(liveConnectTimeoutRef.current);
              liveConnectTimeoutRef.current = null;
            }
            setCallStatus("connected");
            // Watchdog: if Gemini Live produces zero audio/transcripts within 4.5s of ready,
            // transparently switch to the HTTP turn-based voice loop so the call never sits dead.
            liveActivityTimeoutRef.current = window.setTimeout(() => {
              if (
                !hasReceivedLiveOutput &&
                !switchedToFallback &&
                callSessionTokenRef.current === sessionToken
              ) {
                fallbackToVoiceLoop();
              }
            }, 4500);
            return;
          }

          if (msg.type === "error") {
            clearLiveTimers();
            const errText = String(msg.message || "Live call failed.");
            const isFatalConfig =
              errText.includes("GEMINI_API_KEY") || errText.includes("API key");
            if ((!wsReady || !hasReceivedLiveOutput) && !isFatalConfig) {
              fallbackToVoiceLoop();
            } else {
              setErrorMessage(errText);
              endLiveCall();
            }
            return;
          }

          if (
            msg.type === "input_transcript" ||
            msg.type === "output_transcript" ||
            msg.type === "audio" ||
            msg.type === "turn_complete"
          ) {
            hasReceivedLiveOutput = true;
            liveSpeechActiveAt = 0;
            liveSpeechFrames = 0;
            sentAudioEndForTurn = false;
            if (msg.type === "turn_complete") {
              greetingCompleted = true;
            }
            if (liveActivityTimeoutRef.current) {
              window.clearTimeout(liveActivityTimeoutRef.current);
              liveActivityTimeoutRef.current = null;
            }
          }

          if (msg.type === "input_transcript" && typeof msg.text === "string") {
            if (pendingPartnerTranscriptRef.current.trim()) {
              commitPendingPartnerTranscript(activePartnerId);
            }
            pendingUserTranscriptRef.current += msg.text;
            setLiveUserDraft(
              pendingUserTranscriptRef.current.replace(/\s+/g, " ").trim()
            );
            return;
          }

          if (msg.type === "output_transcript" && typeof msg.text === "string") {
            if (pendingUserTranscriptRef.current.trim()) {
              commitPendingUserTranscript(
                activePartnerId,
                activeStrictness,
                activeTopic
              );
            }
            pendingPartnerTranscriptRef.current += msg.text;
            setLivePartnerDraft(
              pendingPartnerTranscriptRef.current.replace(/\s+/g, " ").trim()
            );
            return;
          }

          if (msg.type === "audio" && typeof msg.data === "string") {
            if (pendingUserTranscriptRef.current.trim()) {
              commitPendingUserTranscript(
                activePartnerId,
                activeStrictness,
                activeTopic
              );
            }
            const outCtx = outputCtxRef.current;
            if (!outCtx) return;

            const audioBuffer = decode24kHzPCMToAudioBuffer(outCtx, msg.data);
            const bufferSource = outCtx.createBufferSource();
            bufferSource.buffer = audioBuffer;
            bufferSource.connect(outCtx.destination);

            const startAt = Math.max(outCtx.currentTime, nextStartTimeRef.current);
            nextStartTimeRef.current = startAt + audioBuffer.duration;

            activeSourcesRef.current.add(bufferSource);
            partnerSpeakingRef.current = true;
            setPartnerSpeaking(true);

            if (partnerSpeakingTimeoutRef.current) {
              window.clearTimeout(partnerSpeakingTimeoutRef.current);
            }
            const msUntilDone = Math.max(
              150,
              (nextStartTimeRef.current - outCtx.currentTime) * 1000 + 120
            );
            partnerSpeakingTimeoutRef.current = window.setTimeout(() => {
              if (activeSourcesRef.current.size === 0) {
                partnerSpeakingRef.current = false;
                setPartnerSpeaking(false);
              }
            }, msUntilDone);

            bufferSource.onended = () => {
              activeSourcesRef.current.delete(bufferSource);
              if (activeSourcesRef.current.size === 0) {
                partnerSpeakingRef.current = false;
                setPartnerSpeaking(false);
              }
            };

            bufferSource.start(startAt);
            return;
          }

          if (msg.type === "interrupted") {
            stopLiveAudioQueue();
            partnerSpeakingRef.current = false;
            commitPendingPartnerTranscript(activePartnerId);
            return;
          }

          if (msg.type === "turn_complete") {
            commitPendingUserTranscript(
              activePartnerId,
              activeStrictness,
              activeTopic
            );
            commitPendingPartnerTranscript(activePartnerId);
            return;
          }

          if (msg.type === "session_closed") {
            commitPendingUserTranscript(
              activePartnerId,
              activeStrictness,
              activeTopic
            );
            commitPendingPartnerTranscript(activePartnerId);
            endLiveCall();
          }
        } catch {
          // Ignore malformed WS message
        }
      };

      ws.onerror = () => {
        if (callSessionTokenRef.current !== sessionToken) return;
        clearLiveTimers();
        if (!wsReady || !hasReceivedLiveOutput) {
          fallbackToVoiceLoop();
        } else {
          setErrorMessage("Live voice connection dropped. You can reconnect or use Speak below.");
          endLiveCall();
        }
      };

      ws.onclose = () => {
        if (callSessionTokenRef.current !== sessionToken) return;
        clearLiveTimers();
        if ((!wsReady || !hasReceivedLiveOutput) && !switchedToFallback) {
          fallbackToVoiceLoop();
          return;
        }
        if (!switchedToFallback) {
          commitPendingUserTranscript(activePartnerId, activeStrictness, activeTopic);
          commitPendingPartnerTranscript(activePartnerId);
          endLiveCall();
        }
      };
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setErrorMessage(
          "Microphone access was blocked. Allow microphone permission in your browser's site settings, then try Start Live Call again."
        );
      } else if (name === "NotFoundError") {
        setErrorMessage(
          "No microphone device was detected. Connect a microphone or type your sentence below."
        );
      } else {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Microphone access is required for live voice calls."
        );
      }
      endLiveCall();
    }
  };

  const speakWithTTS = async (
    text: string,
    partnerId: PartnerId,
    key: string,
    cachedBase64?: string,
    cachedMimeType?: string
  ) => {
    if (speakingKey === key || previewingPartner === partnerId) {
      stopAnyStandaloneAudio();
      return;
    }

    stopAnyStandaloneAudio();
    setErrorMessage(null);
    setSpeakingKey(key);

    try {
      const cacheKey = `${partnerId}:${text}`;
      let base64 = cachedBase64 || ttsCacheRef.current.get(cacheKey);
      let mime = cachedMimeType || "audio/wav";

      if (!base64) {
        const data = await safeFetchJson<{ audioBase64?: string; audioMimeType?: string }>(
          "/api/tts",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text, partner: partnerId }),
          }
        );
        base64 = data.audioBase64;
        mime = data.audioMimeType || "audio/wav";
        if (base64) {
          ttsCacheRef.current.set(cacheKey, base64);
        }
      }

      if (!base64) {
        throw new Error("No audio returned from speech engine.");
      }

      const { audio, promise } = playBase64Audio(base64, mime, playbackRate);
      currentAudioElRef.current = audio;
      await promise;
      currentAudioElRef.current = null;
      setSpeakingKey(null);
    } catch (err) {
      setSpeakingKey(null);
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to play voice audio."
      );
    }
  };

  const handlePreviewVoice = async (partnerId: PartnerId) => {
    if (previewingPartner === partnerId) {
      stopAnyStandaloneAudio();
      return;
    }

    stopAnyStandaloneAudio();
    setErrorMessage(null);
    setPreviewingPartner(partnerId);

    const sampleText = PARTNERS[partnerId].sampleLine;
    const cacheKey = `${partnerId}:${sampleText}`;

    try {
      let base64 = ttsCacheRef.current.get(cacheKey);
      if (!base64) {
        const data = await safeFetchJson<{ audioBase64?: string }>("/api/tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: sampleText, partner: partnerId }),
        });
        base64 = data.audioBase64;
        if (base64) {
          ttsCacheRef.current.set(cacheKey, base64);
        }
      }

      if (!base64) throw new Error("Empty voice sample.");

      const { audio, promise } = playBase64Audio(base64, "audio/wav", playbackRate);
      currentAudioElRef.current = audio;
      await promise;
      currentAudioElRef.current = null;
      setPreviewingPartner(null);
    } catch (err) {
      setPreviewingPartner(null);
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to preview partner voice."
      );
    }
  };

  const submitCoachTurn = async (payload: {
    text?: string;
    audioBase64?: string;
    mimeType?: string;
    source: "voice-clip" | "text";
  }) => {
    setErrorMessage(null);
    setIsSendingTurn(true);
    const activePartnerId = selectedPartner;

    try {
      const historyPayload = messagesRef.current.slice(-4).map((m) => ({
        role: m.role,
        text: m.text,
      }));

      const data = await safeFetchJson<{
        userText: string;
        replyText: string;
        audioBase64?: string;
        audioMimeType?: string;
        analysis?: GrammarAnalysis;
      }>("/api/coach-turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: payload.text,
          audioBase64: payload.audioBase64,
          mimeType: payload.mimeType,
          partner: activePartnerId,
          strictness,
          topic,
          history: historyPayload,
          deferTts: true,
        }),
      });

      turnCounterRef.current += 1;
      const nowLabel = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });

      const userMsg: ConversationMessage = {
        id: `user-${Date.now()}-${turnCounterRef.current}`,
        turnNumber: turnCounterRef.current,
        role: "user",
        partnerId: activePartnerId,
        text: data.userText,
        timestamp: nowLabel,
        source: payload.source,
        analysis: data.analysis,
      };

      const partnerMsgId = `partner-${Date.now()}-${turnCounterRef.current}`;
      const partnerMsg: ConversationMessage = {
        id: partnerMsgId,
        turnNumber: turnCounterRef.current,
        role: "partner",
        partnerId: activePartnerId,
        text: data.replyText,
        timestamp: nowLabel,
        source: payload.source,
        audioBase64: data.audioBase64,
        audioMimeType: data.audioMimeType || "audio/wav",
      };

      setMessages((prev) => [...prev, userMsg, partnerMsg]);
      if (payload.source === "voice-clip") {
        recordCompletedSpeakingTurn();
      }
      setIsSendingTurn(false);

      void speakWithTTS(
        data.replyText,
        activePartnerId,
        `msg-${partnerMsgId}`,
        data.audioBase64,
        data.audioMimeType || "audio/wav"
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Could not send speaking turn."
      );
    } finally {
      setIsSendingTurn(false);
    }
  };

  const handleToggleClipRecording = async () => {
    if (callStatus !== "idle") return;

    if (isRecordingClip) {
      setIsRecordingClip(false);
      analyserRef.current = null;
      setAnalyserNode(null);

      if (clipProcessorRef.current) {
        clipProcessorRef.current.disconnect();
        clipProcessorRef.current.onaudioprocess = null;
        clipProcessorRef.current = null;
      }
      if (clipStreamRef.current) {
        clipStreamRef.current.getTracks().forEach((t) => t.stop());
        clipStreamRef.current = null;
      }
      if (clipCtxRef.current) {
        void clipCtxRef.current.close();
        clipCtxRef.current = null;
      }

      const chunks = clipChunksRef.current;
      clipChunksRef.current = [];
      let totalSamples = 0;
      for (const c of chunks) totalSamples += c.length;

      if (totalSamples < 3200) {
        setErrorMessage("Recording was too short. Speak a full sentence before stopping.");
        return;
      }

      const wavBase64 = encodeFloat32ChunksToWavBase64(chunks, 16000);
      await submitCoachTurn({
        audioBase64: wavBase64,
        mimeType: "audio/wav",
        source: "voice-clip",
      });
      return;
    }

    setErrorMessage(null);
    stopAnyStandaloneAudio();

    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMessage(
        "Microphone capture is not supported in this browser context. Please type your sentence below or open the app in a secure HTTPS tab."
      );
      return;
    }

    try {
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      if (selectedMicId) {
        audioConstraints.deviceId = { exact: selectedMicId };
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
      });
      clipStreamRef.current = stream;
      void refreshAudioInputs();

      const clipAudioCtx = new AudioContext();
      await clipAudioCtx.resume();
      clipCtxRef.current = clipAudioCtx;

      const clipSource = clipAudioCtx.createMediaStreamSource(stream);
      const clipAnalyser = clipAudioCtx.createAnalyser();
      clipAnalyser.fftSize = 256;
      const clipSilentGain = clipAudioCtx.createGain();
      clipSilentGain.gain.value = 0;
      const clipProcessor = clipAudioCtx.createScriptProcessor(2048, 1, 1);
      clipProcessorRef.current = clipProcessor;
      clipChunksRef.current = [];

      clipProcessor.onaudioprocess = (event) => {
        const raw = event.inputBuffer.getChannelData(0);
        const downsampled = downsampleBuffer(raw, clipAudioCtx.sampleRate, 16000);
        clipChunksRef.current.push(new Float32Array(downsampled));
      };

      clipSource.connect(clipAnalyser);
      clipAnalyser.connect(clipProcessor);
      clipProcessor.connect(clipSilentGain);
      clipSilentGain.connect(clipAudioCtx.destination);
      analyserRef.current = clipAnalyser;
      setAnalyserNode(clipAnalyser);
      setIsRecordingClip(true);
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setErrorMessage(
          "Microphone access was blocked. Allow microphone permission in your browser's site settings, then click Speak again."
        );
      } else if (name === "NotFoundError") {
        setErrorMessage(
          "No microphone device was detected. Connect a microphone or type your sentence below."
        );
      } else {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Microphone permission is required to record a voice clip."
        );
      }
    }
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || isSendingTurn) return;

    if (callStatus === "connected" && wsRef.current?.readyState === WS_OPEN) {
      turnCounterRef.current += 1;
      const msgId = `user-${Date.now()}-${turnCounterRef.current}`;
      setMessages((prev) => [
        ...prev,
        {
          id: msgId,
          turnNumber: turnCounterRef.current,
          role: "user",
          partnerId: selectedPartner,
          text: trimmed,
          timestamp: new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          }),
          source: "text",
          analyzing: true,
        },
      ]);
      wsRef.current.send(JSON.stringify({ type: "text", text: trimmed }));
      void analyzeUtterance(msgId, trimmed, strictness, topic);
      setTextInput("");
      return;
    }

    setTextInput("");
    await submitCoachTurn({ text: trimmed, source: "text" });
  };

  const handleClearSession = () => {
    stopAnyStandaloneAudio();
    setMessages([]);
    turnCounterRef.current = 0;
    setErrorMessage(null);
    setSessionLimitNotice(null);
    setLiveFluencyStats(INITIAL_FLUENCY_STATS);
  };

  const activePartnerProfile = PARTNERS[selectedPartner];
  const formattedDuration = formatSecondsMmSs(callSeconds);
  const formattedLimit = formatSecondsMmSs(LIVE_SESSION_LIMIT_SECONDS);
  const remainingSeconds = Math.max(0, LIVE_SESSION_LIMIT_SECONDS - callSeconds);
  const sessionProgressPct = Math.min(100, (callSeconds / LIVE_SESSION_LIMIT_SECONDS) * 100);
  const isSessionWarning = remainingSeconds <= 180 && remainingSeconds > 60;
  const isSessionFinalMinute = remainingSeconds <= 60;
  const yesterdayKey = getYesterdayDateKey();
  const practicedToday = streakState.lastCompletedDate === todayKey;
  const displayedStreak =
    streakState.lastCompletedDate === todayKey ||
    streakState.lastCompletedDate === yesterdayKey
      ? streakState.count
      : 0;

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A]">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-6 px-4 py-3.5 sm:px-6 lg:px-8">
          <a
            href="#practice-studio"
            className="font-display text-xl font-semibold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            SpeakPair
          </a>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-600">
            <a
              href="#practice-studio"
              className="transition-colors hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              Practice Studio
            </a>
            <a
              href="#mistake-notebook"
              className="transition-colors hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              Mistake Notebook
            </a>
            <a
              href="#topics"
              className="transition-colors hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              Topics
            </a>
            <a
              href="#how-it-works"
              className="transition-colors hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              How It Works
            </a>
          </nav>

          <div className="flex items-center gap-4 shrink-0">
            <div
              title={
                practicedToday
                  ? `Daily practice streak: ${displayedStreak} ${displayedStreak === 1 ? "day" : "days"} (completed today)`
                  : displayedStreak > 0
                    ? `Complete 1 full speaking turn today to reach ${displayedStreak + 1} days`
                    : "Complete 1 full speaking turn today to start your streak"
              }
              aria-label={`Daily practice streak: ${displayedStreak} ${displayedStreak === 1 ? "day" : "days"}${practicedToday ? ", completed today" : ""}`}
              className="flex items-center gap-1.5 text-xs whitespace-nowrap shrink-0"
            >
              <Flame
                className={`h-4 w-4 ${
                  practicedToday
                    ? "fill-amber-500 text-amber-500"
                    : displayedStreak > 0
                      ? "text-amber-500"
                      : "text-slate-400"
                }`}
              />
              <span className="font-mono-tabular font-semibold text-slate-900">
                {displayedStreak}
              </span>
              <span className="hidden sm:inline text-slate-600">
                day streak
              </span>
              {practicedToday && (
                <span className="hidden lg:inline font-medium text-emerald-700">
                  · Today
                </span>
              )}
            </div>

            {callStatus === "idle" ? (
              <button
                type="button"
                onClick={startLiveCall}
                disabled={isRecordingClip || isSendingTurn}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#0284C7] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-sky-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Phone className="h-3.5 w-3.5" />
                <span>Start Live Call</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={endLiveCall}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-rose-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-600 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <PhoneOff className="h-3.5 w-3.5" />
                <span>End Call</span>
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
        {/* Compact Hero Introduction */}
        <section className="mb-6 flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl [text-wrap:balance]">
              Speak naturally with Billal &amp; Sadia. Fix every mistake live.
            </h1>
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-slate-600">
              Choose your male or female speaking partner, start a real-time voice call or record a sentence, and get spoken feedback alongside a structured grammar notebook.
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-500 whitespace-nowrap shrink-0">
            <span>2 Voices · Billal &amp; Sadia</span>
            <span aria-hidden="true">·</span>
            <span>Real-Time Grammar Analysis</span>
          </div>
        </section>

        {/* Two-Zone Studio Workspace (60% Left Stage / 40% Right Mistake Notebook) */}
        <div
          id="practice-studio"
          className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12"
        >
          {/* Left Zone: Partner Selection, Voice Controls & Live Conversation */}
          <div className="space-y-6 lg:col-span-7">
            {/* Partner Switcher */}
            <div>
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">
                  1. Choose Your Speaking Partner
                </h2>
                {callStatus !== "idle" && (
                  <span className="text-xs text-slate-500">
                    End the active call to switch voices
                  </span>
                )}
              </div>
              <PartnerSelector
                selectedPartner={selectedPartner}
                onSelectPartner={setSelectedPartner}
                onPreviewVoice={handlePreviewVoice}
                previewingPartner={previewingPartner}
                disabled={callStatus !== "idle"}
              />
            </div>

            {/* Topic & Strictness Controls */}
            <div
              id="topics"
              className="rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="topic-select"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Conversation Topic
                  </label>
                  <select
                    id="topic-select"
                    value={topic}
                    disabled={callStatus !== "idle"}
                    onChange={(e) => setTopic(e.target.value as TopicId)}
                    className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-sky-600 focus:outline-none disabled:bg-slate-50 disabled:text-slate-500"
                  >
                    {TOPICS.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1.5 text-xs text-slate-500">
                    {TOPICS.find((t) => t.id === topic)?.promptHint}
                  </p>
                </div>

                <div>
                  <span className="block text-xs font-semibold text-slate-700">
                    Correction Strictness
                  </span>
                  <div className="mt-1.5 flex items-center gap-1 rounded-lg bg-slate-100 p-1">
                    {STRICTNESS_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={callStatus !== "idle"}
                        onClick={() => setStrictness(opt.id)}
                        className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed ${
                          strictness === opt.id
                            ? "bg-white text-slate-900 shadow-xs"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <p className="mt-1.5 text-xs text-slate-500">
                    {STRICTNESS_OPTIONS.find((s) => s.id === strictness)?.description}
                  </p>
                </div>
              </div>
            </div>

            {/* Inline Error Alert Banner (placed right above the Voice Stage so it stays visible while scrolled) */}
            {errorMessage && (
              <div
                role="alert"
                className="flex items-start justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
              >
                <div className="flex flex-wrap items-center gap-2.5">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-rose-700" />
                  <span>{errorMessage}</span>
                  {(errorMessage.toLowerCase().includes("refresh") ||
                    errorMessage.toLowerCase().includes("reload")) && (
                    <button
                      type="button"
                      onClick={() => window.location.reload()}
                      className="rounded-md bg-rose-700 px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-rose-800 cursor-pointer"
                    >
                      Reload Page
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setErrorMessage(null)}
                  aria-label="Dismiss error"
                  className="rounded-md p-1 text-rose-700 hover:bg-rose-100 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {sessionLimitNotice && (
              <div
                role="status"
                className="flex items-start justify-between gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-950"
              >
                <div className="flex items-center gap-2.5">
                  <Clock className="h-4 w-4 shrink-0 text-sky-700" />
                  <span>{sessionLimitNotice}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setSessionLimitNotice(null)}
                  aria-label="Dismiss notice"
                  className="rounded-md p-1 text-sky-700 hover:bg-sky-100 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {/* Interactive Voice Stage & Live Transcript */}
            <section className="rounded-xl border border-slate-200 bg-white">
              {/* Voice Stage Header */}
              <div className="border-b border-slate-200 p-5">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <img
                      src={activePartnerProfile.avatarUrl}
                      alt={activePartnerProfile.name}
                      referrerPolicy="no-referrer"
                      className="h-11 w-11 rounded-lg border border-slate-200 object-cover"
                    />
                    <div>
                      <div className="flex items-center gap-2">
                        <h2 className="font-display text-lg font-semibold text-slate-900">
                          Speaking with {activePartnerProfile.name}
                        </h2>
                        <span className="text-xs text-slate-500">
                          ({activePartnerProfile.genderLabel})
                        </span>
                      </div>
                      <p className="text-xs text-slate-600">
                        {callStatus === "connecting" && "Connecting voice session..."}
                        {callStatus === "connected" &&
                          (partnerSpeaking
                            ? `${activePartnerProfile.name} is speaking — interrupt anytime`
                            : isMuted
                              ? "Microphone muted"
                              : micSilentWarning
                                ? "Microphone seems silent — check your input device or system mic volume"
                                : "Listening — speak naturally")}
                        {callStatus === "idle" &&
                          (isRecordingClip
                            ? "Recording voice clip — click Stop & Send when finished"
                            : "Ready for live call, voice clip, or typed practice")}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    {audioInputs.length > 1 && callStatus === "idle" && !isRecordingClip && (
                      <select
                        aria-label="Microphone input device"
                        value={selectedMicId}
                        onChange={(e) => setSelectedMicId(e.target.value)}
                        className="max-w-[190px] rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-sky-600 focus:outline-none"
                      >
                        <option value="">Default Microphone</option>
                        {audioInputs.map((mic, idx) => (
                          <option key={mic.deviceId || idx} value={mic.deviceId}>
                            {mic.label || `Microphone ${idx + 1}`}
                          </option>
                        ))}
                      </select>
                    )}

                    {callStatus === "idle" ? (
                      <div className="flex items-center gap-1.5 text-xs text-slate-500 whitespace-nowrap">
                        <Clock className="h-3.5 w-3.5 text-slate-400" />
                        <span className="font-mono-tabular">
                          Session limit · {formattedLimit}
                        </span>
                      </div>
                    ) : (
                      <div className="flex items-baseline gap-1 font-mono-tabular text-sm whitespace-nowrap">
                        <span
                          className={`font-semibold ${
                            isSessionFinalMinute
                              ? "text-rose-700"
                              : isSessionWarning
                                ? "text-amber-700"
                                : "text-slate-900"
                          }`}
                        >
                          {formattedDuration}
                        </span>
                        <span className="text-xs text-slate-400">
                          / {formattedLimit}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Live Session Time Progress Bar */}
                {callStatus !== "idle" && (
                  <div className="mt-3.5">
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                      <span
                        className={
                          isSessionFinalMinute
                            ? "font-medium text-rose-700"
                            : isSessionWarning
                              ? "font-medium text-amber-700"
                              : "text-slate-500"
                        }
                      >
                        {callStatus === "connecting"
                          ? "15-minute live session limit"
                          : isSessionFinalMinute
                            ? "Final minute — wrap up your last sentence"
                            : isSessionWarning
                              ? "Less than 3 minutes left in this call"
                              : "Session time progress"}
                      </span>
                      <span
                        className={`font-mono-tabular whitespace-nowrap ${
                          isSessionFinalMinute
                            ? "font-semibold text-rose-700"
                            : isSessionWarning
                              ? "font-medium text-amber-700"
                              : "text-slate-500"
                        }`}
                      >
                        {formatSecondsMmSs(remainingSeconds)} left
                      </span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label="Live call session time progress"
                      aria-valuemin={0}
                      aria-valuemax={LIVE_SESSION_LIMIT_SECONDS}
                      aria-valuenow={callSeconds}
                      className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100"
                    >
                      <svg
                        viewBox="0 0 1000 6"
                        preserveAspectRatio="none"
                        className="block h-full w-full"
                        aria-hidden="true"
                      >
                        <rect
                          x="0"
                          y="0"
                          height="6"
                          rx="3"
                          width={Math.round(
                            Math.max(
                              callStatus === "connected" ? 12 : 0,
                              sessionProgressPct * 10
                            )
                          )}
                          className={`transition-all duration-500 ${
                            isSessionFinalMinute
                              ? "fill-rose-600"
                              : isSessionWarning
                                ? "fill-amber-500"
                                : "fill-[#0284C7]"
                          }`}
                        />
                      </svg>
                    </div>
                  </div>
                )}

                {/* Live Audio Waveform */}
                <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50/80 px-4 py-2">
                  <LiveWaveform
                    active={callStatus === "connected" || isRecordingClip}
                    muted={isMuted}
                    partnerSpeaking={partnerSpeaking}
                    analyser={analyserNode}
                    accentColor={activePartnerProfile.accentColor}
                  />
                </div>

                {/* Primary Voice Action Bar */}
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  {callStatus === "idle" ? (
                    <button
                      type="button"
                      onClick={startLiveCall}
                      disabled={isRecordingClip || isSendingTurn}
                      className="inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-[#0284C7] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-sky-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Phone className="h-4 w-4" />
                      <span>Start Live Call with {activePartnerProfile.name}</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setIsMuted((prev) => !prev)}
                        className={`inline-flex min-h-[42px] items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          isMuted
                            ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
                            : "border-slate-200 bg-white text-slate-800 hover:bg-slate-50"
                        }`}
                      >
                        {isMuted ? (
                          <>
                            <MicOff className="h-4 w-4" />
                            <span>Unmute Mic</span>
                          </>
                        ) : (
                          <>
                            <Mic className="h-4 w-4" />
                            <span>Mute Mic</span>
                          </>
                        )}
                      </button>

                      {isVadCapturing && (
                        <button
                          type="button"
                          onClick={() => finishVadTurnRef.current?.()}
                          className="inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-[#0284C7] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-sky-700 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Send className="h-4 w-4" />
                          <span>Send Voice Now</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={endLiveCall}
                        className="inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-rose-700 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <PhoneOff className="h-4 w-4" />
                        <span>End Call</span>
                      </button>
                    </>
                  )}

                  {callStatus === "idle" && (
                    <button
                      type="button"
                      onClick={handleToggleClipRecording}
                      disabled={isSendingTurn}
                      className={`inline-flex min-h-[42px] items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                        isRecordingClip
                          ? "border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100"
                          : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      {isRecordingClip ? (
                        <>
                          <Square className="h-3.5 w-3.5 fill-current" />
                          <span>Stop &amp; Send Clip</span>
                        </>
                      ) : (
                        <>
                          <Mic className="h-4 w-4 text-slate-600" />
                          <span>Record Voice Clip</span>
                        </>
                      )}
                    </button>
                  )}

                  <div className="ml-auto flex items-center gap-1 rounded-lg bg-slate-100 p-1">
                    <button
                      type="button"
                      onClick={() => setPlaybackRate(0.85)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        playbackRate === 0.85
                          ? "bg-white text-slate-900 shadow-xs"
                          : "text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      0.85x Slow
                    </button>
                    <button
                      type="button"
                      onClick={() => setPlaybackRate(1.0)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        playbackRate === 1.0
                          ? "bg-white text-slate-900 shadow-xs"
                          : "text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      1.0x Normal
                    </button>
                  </div>
                </div>

                {/* Live Call Fluency Score Widget */}
                <FluencyScoreWidget
                  stats={liveFluencyStats}
                  callActive={callStatus === "connected"}
                />
              </div>

              {/* Conversation Transcript Log */}
              <div className="max-h-[380px] min-h-[240px] space-y-4 overflow-y-auto p-5">
                {messages.length === 0 && !liveUserDraft && !livePartnerDraft ? (
                  <div className="flex h-48 flex-col items-center justify-center text-center">
                    <p className="text-sm font-medium text-slate-700">
                      No conversation yet
                    </p>
                    <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500">
                      Click <strong className="font-semibold text-slate-700">Start Live Call</strong> to speak continuously with {activePartnerProfile.name}, record a single voice clip, or type a sentence below.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        const topicObj = TOPICS.find((t) => t.id === topic);
                        if (topicObj) setTextInput(topicObj.starterSentence);
                      }}
                      className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 cursor-pointer"
                    >
                      Load sample sentence with mistakes
                    </button>
                  </div>
                ) : (
                  <>
                    {messages.map((msg) => {
                      const isUser = msg.role === "user";
                      const partnerInfo = PARTNERS[msg.partnerId];
                      const speakId = `msg-${msg.id}`;
                      const isPlayingThis = speakingKey === speakId;

                      return (
                        <div
                          key={msg.id}
                          className={`flex flex-col ${
                            isUser ? "items-end" : "items-start"
                          }`}
                        >
                          <div className="mb-1 flex items-center gap-1.5 text-xs text-slate-500">
                            <span className="font-medium text-slate-700">
                              {isUser ? "You" : partnerInfo.name}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>{msg.timestamp}</span>
                          </div>

                          <div
                            className={`max-w-[88%] rounded-xl px-4 py-3 text-sm leading-relaxed ${
                              isUser
                                ? "border border-sky-200 bg-sky-50/70 text-slate-900"
                                : "border border-slate-200 bg-slate-50 text-slate-900"
                            }`}
                          >
                            <p>{msg.text}</p>

                            {!isUser && (
                              <div className="mt-2 flex items-center justify-end border-t border-slate-200/70 pt-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    speakWithTTS(
                                      msg.text,
                                      msg.partnerId,
                                      speakId,
                                      msg.audioBase64,
                                      msg.audioMimeType
                                    )
                                  }
                                  disabled={speakingKey !== null && !isPlayingThis}
                                  className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-700 hover:text-sky-900 disabled:opacity-40 cursor-pointer"
                                >
                                  {isPlayingThis ? (
                                    <>
                                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                      <span>Playing voice...</span>
                                    </>
                                  ) : (
                                    <>
                                      <Volume2 className="h-3.5 w-3.5" />
                                      <span>Play {partnerInfo.name}&apos;s voice</span>
                                    </>
                                  )}
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {liveUserDraft && (
                      <div className="flex flex-col items-end">
                        <span className="mb-1 text-xs text-slate-500">
                          You (listening...)
                        </span>
                        <div className="flex max-w-[88%] items-center gap-3 rounded-xl border border-sky-200 bg-sky-50/40 px-4 py-2.5 text-sm text-slate-700">
                          <span>{liveUserDraft}</span>
                          {isVadCapturing && (
                            <button
                              type="button"
                              onClick={() => finishVadTurnRef.current?.()}
                              className="rounded-md bg-[#0284C7] px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-sky-700 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              Send Now
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {livePartnerDraft && (
                      <div className="flex flex-col items-start">
                        <span className="mb-1 text-xs text-slate-500">
                          {activePartnerProfile.name} (speaking...)
                        </span>
                        <div className="max-w-[88%] rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-2.5 text-sm text-slate-800">
                          {livePartnerDraft}
                        </div>
                      </div>
                    )}

                    {isSendingTurn && (
                      <div className="flex items-center gap-2 text-xs text-slate-500">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
                        <span>
                          {activePartnerProfile.name} is checking your grammar and preparing a spoken reply...
                        </span>
                      </div>
                    )}
                    <div ref={transcriptEndRef} />
                  </>
                )}
              </div>

              {/* Voice & Text Composer Bar */}
              <div className="border-t border-slate-200 bg-slate-50/50 p-4">
                <form onSubmit={handleSendText} className="flex flex-wrap items-center gap-2">
                  {callStatus === "idle" ? (
                    <button
                      type="button"
                      onClick={handleToggleClipRecording}
                      disabled={isSendingTurn}
                      title={isRecordingClip ? "Stop recording and send to partner" : "Record a voice message"}
                      className={`inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border px-3.5 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 ${
                        isRecordingClip
                          ? "border-rose-300 bg-rose-600 text-white hover:bg-rose-700"
                          : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
                      }`}
                    >
                      {isRecordingClip ? (
                        <>
                          <Square className="h-3.5 w-3.5 fill-current" />
                          <span>Stop &amp; Send</span>
                        </>
                      ) : (
                        <>
                          <Mic className="h-4 w-4 text-sky-700" />
                          <span>Speak</span>
                        </>
                      )}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setIsMuted((prev) => !prev)}
                        className={`inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border px-3.5 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          isMuted
                            ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
                            : "border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
                        }`}
                      >
                        {isMuted ? (
                          <>
                            <MicOff className="h-4 w-4" />
                            <span>Mic Muted</span>
                          </>
                        ) : (
                          <>
                            <Mic className="h-4 w-4" />
                            <span>Mic Live</span>
                          </>
                        )}
                      </button>

                      {isVadCapturing && (
                        <button
                          type="button"
                          onClick={() => finishVadTurnRef.current?.()}
                          className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg bg-[#0284C7] px-3.5 py-2 text-sm font-semibold text-white transition-colors hover:bg-sky-700 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Send className="h-3.5 w-3.5" />
                          <span>Send Voice</span>
                        </button>
                      )}
                    </>
                  )}

                  <input
                    type="text"
                    value={textInput}
                    onChange={(e) => setTextInput(e.target.value)}
                    placeholder={
                      isRecordingClip
                        ? "Listening to your voice... click Stop & Send when finished"
                        : callStatus === "connected"
                          ? `Speak into your mic or type a message to ${activePartnerProfile.name}...`
                          : `Click Speak to use your mic, or type for ${activePartnerProfile.name}...`
                    }
                    disabled={isSendingTurn || isRecordingClip}
                    className="min-h-[42px] min-w-[200px] flex-1 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-600 focus:outline-none disabled:bg-slate-100"
                  />

                  <button
                    type="submit"
                    disabled={!textInput.trim() || isSendingTurn || isRecordingClip}
                    className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {isSendingTurn ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Send className="h-4 w-4" />
                    )}
                    <span>Send</span>
                  </button>
                </form>
              </div>
            </section>
          </div>

          {/* Right Zone: Real-Time Mistake & Grammar Notebook */}
          <div className="lg:col-span-5">
            <MistakeNotebook
              messages={messages}
              activePartner={selectedPartner}
              onSpeakText={(text, key) => speakWithTTS(text, selectedPartner, key)}
              onPracticeSentence={(sentence) => setTextInput(sentence)}
              speakingKey={speakingKey}
              onClearSession={handleClearSession}
            />
          </div>
        </div>

        {/* Concise Editorial Architecture Guide */}
        <section
          id="how-it-works"
          className="mt-10 rounded-xl border border-slate-200 bg-white p-6"
        >
          <h2 className="font-display text-xl font-semibold text-slate-900">
            How Your Speaking &amp; Grammar Partner Works
          </h2>
          <div className="mt-4 grid grid-cols-1 gap-6 md:grid-cols-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                01. Dual Voice Personas
              </h3>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                Switch anytime between Billal (male voice) and Sadia (female voice). Both run on dedicated neural speech models for natural conversational pacing and clear pronunciation.
              </p>
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                02. Real-Time Barge-In Voice Call
              </h3>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                During a Live Call, your 16kHz microphone audio streams over WebSocket to Gemini Live, while 24kHz voice responses play back immediately—you can interrupt naturally mid-sentence.
              </p>
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                03. Structured Mistake Notebook
              </h3>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                Every sentence you speak is checked for tense, articles, prepositions, and phrasing. You can replay the corrected sentence in Billal&apos;s or Sadia&apos;s voice and export your notes.
              </p>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
