import dotenv from "dotenv";
dotenv.config();

import express from "express";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import {
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  ThinkingLevel,
  Type,
} from "@google/genai";
import { WebSocket, WebSocketServer } from "ws";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

function getAI(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is missing. Add it in Settings > Secrets to start speaking sessions."
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: 22000,
      retryOptions: { attempts: 1 },
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function getBetaAI(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is missing. Add it in Settings > Secrets to start speaking sessions."
    );
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      timeout: 22000,
      retryOptions: { attempts: 1 },
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

type PartnerId = "billal" | "sadia";
type StrictnessLevel = "gentle" | "balanced" | "strict";

function getVoiceName(partner: string | undefined): "Charon" | "Kore" {
  return partner === "sadia" ? "Kore" : "Charon";
}

function getPartnerName(partner: string | undefined): "Billal" | "Sadia" {
  return partner === "sadia" ? "Sadia" : "Billal";
}

function getTopicLabel(topic: string | undefined): string {
  switch (topic) {
    case "daily":
      return "Daily Life and Small Talk";
    case "interview":
      return "Job Interview Preparation";
    case "travel":
      return "Travel, Hotels, and Directions";
    case "tech":
      return "Workplace Updates and Team Standups";
    default:
      return "Open Everyday Conversation";
  }
}

function getStrictnessDirective(strictness: string | undefined): string {
  switch (strictness as StrictnessLevel) {
    case "gentle":
      return "Correct only noticeable grammar or clarity errors warmly without interrupting the flow. Praise effort and model the corrected sentence gently.";
    case "strict":
      return "Carefully catch EVERY grammar, tense, article (a/an/the), preposition, plural, and awkward phrasing mistake—even subtle ones. State the exact corrected version clearly before continuing the conversation.";
    default:
      return "Notice every clear grammar, tense, preposition, or phrasing mistake. Briefly and kindly tell the user the corrected way to say it, then respond naturally and ask a follow-up question.";
  }
}

function buildLiveSystemInstruction(
  partner: string | undefined,
  strictness: string | undefined,
  topic: string | undefined
): string {
  const name = getPartnerName(partner);
  const persona =
    name === "Billal"
      ? "You are Billal, a warm, calm, articulate male English speaking partner and grammar coach."
      : "You are Sadia, a warm, encouraging, expressive female English speaking partner and grammar coach.";

  return `${persona}
Topic focus: ${getTopicLabel(topic)}.
Correction style: ${getStrictnessDirective(strictness)}

Rules for your spoken responses:
1. Always act like a real, attentive human speaking partner—not a robotic textbook.
2. Listen carefully to what the user just said. If they made any grammar, verb tense, article, preposition, or awkward phrasing mistake, gently point out the mistake and say the natural corrected sentence aloud (e.g., "Quick tip—instead of 'I go yesterday', say 'I went yesterday.'").
3. If their sentence was grammatically accurate, compliment them briefly or acknowledge naturally.
4. Immediately follow up with a friendly response and one short question to keep them talking.
5. Keep each spoken turn crisp and natural (1 to 2 short sentences, max 35 words) so replies are fast and conversational.`;
}

const GRAMMAR_ANALYSIS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    hasMistakes: {
      type: Type.BOOLEAN,
      description:
        "True if there are any grammar, tense, article, preposition, word choice, or unnatural phrasing errors in the user's utterance.",
    },
    correctedSentence: {
      type: Type.STRING,
      description:
        "The full user sentence rewritten cleanly with all grammar mistakes fixed while preserving original meaning.",
    },
    naturalAlternative: {
      type: Type.STRING,
      description:
        "How a fluent, confident speaker would say the same idea naturally in conversation.",
    },
    encouragement: {
      type: Type.STRING,
      description:
        "One short, encouraging coaching remark tailored to what the user said.",
    },
    mistakes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          original: {
            type: Type.STRING,
            description: "The exact mistaken phrase or word from the user.",
          },
          correction: {
            type: Type.STRING,
            description: "The corrected phrase or word.",
          },
          category: {
            type: Type.STRING,
            description:
              "Short label such as Tense, Grammar, Preposition, Article, Word Choice, Plural/Agreement, or Phrasing.",
          },
          explanation: {
            type: Type.STRING,
            description:
              "Clear, plain-language 1-sentence explanation of why the correction is needed.",
          },
        },
        required: ["original", "correction", "category", "explanation"],
      },
    },
  },
  required: [
    "hasMistakes",
    "correctedSentence",
    "naturalAlternative",
    "encouragement",
    "mistakes",
  ],
};

const COACH_TURN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    userText: {
      type: Type.STRING,
      description:
        "Exact verbatim transcript of what the learner spoke, preserving any grammar mistakes without fixing them. Empty string if only silence or background noise.",
    },
    replyText: {
      type: Type.STRING,
      description:
        "The partner's natural spoken reply (1-2 concise sentences, max 35 words): warmly reacts to the user, briefly corrects any mistake aloud if present, and asks a short follow-up question.",
    },
    ...GRAMMAR_ANALYSIS_SCHEMA.properties,
  },
  required: ["userText", "replyText", ...GRAMMAR_ANALYSIS_SCHEMA.required],
};

async function withRetry<T>(fn: () => Promise<T>, retries = 1): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      const isTransient =
        msg.includes("503") ||
        msg.includes("unavailable") ||
        msg.includes("high demand") ||
        msg.includes("try again later") ||
        msg.includes("timed out") ||
        msg.includes("deadline") ||
        msg.includes("econnreset");
      if (!isTransient || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
    }
  }
  throw lastErr;
}

const COOLDOWN_FILE = "/tmp/speakpair_cooldowns.json";
const COOLDOWN_MS = 30 * 60 * 1000;

interface CooldownState {
  ttsLiteCooldownUntil: number;
  hydrogenCooldownUntil: number;
  transcribeCooldownUntil: number;
}

function loadCooldownState(): CooldownState {
  try {
    if (fs.existsSync(COOLDOWN_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(COOLDOWN_FILE, "utf8")) as Partial<CooldownState>;
      return {
        ttsLiteCooldownUntil: Number(parsed.ttsLiteCooldownUntil) || 0,
        hydrogenCooldownUntil: Number(parsed.hydrogenCooldownUntil) || 0,
        transcribeCooldownUntil: Number(parsed.transcribeCooldownUntil) || 0,
      };
    }
  } catch {
    // Ignore unreadable cache
  }
  return {
    ttsLiteCooldownUntil: 0,
    hydrogenCooldownUntil: 0,
    transcribeCooldownUntil: 0,
  };
}

const cooldownState: CooldownState = loadCooldownState();

function persistCooldownState(): void {
  try {
    fs.writeFileSync(COOLDOWN_FILE, JSON.stringify(cooldownState), "utf8");
  } catch {
    // Non-fatal if /tmp write fails
  }
}

function extractErrorDetails(err: unknown): {
  combinedLower: string;
  readable: string;
} {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const bodyRaw =
    err && typeof err === "object" && "body" in err
      ? String((err as { body?: unknown }).body ?? "")
      : "";
  const combined = `${rawMsg}\n${bodyRaw}`;
  let readable = rawMsg;

  for (const candidate of [bodyRaw, rawMsg]) {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const obj = Array.isArray(parsed) ? parsed[0] : parsed;
      if (obj && typeof obj === "object") {
        const errField = (obj as { error?: { message?: unknown } }).error;
        if (errField?.message) {
          readable = String(errField.message);
          break;
        }
        if ("message" in obj && (obj as { message?: unknown }).message) {
          readable = String((obj as { message?: unknown }).message);
          break;
        }
      }
    } catch {
      // Fall through
    }
  }

  return {
    combinedLower: combined.toLowerCase(),
    readable: readable || rawMsg,
  };
}

function isAuthError(err: unknown): boolean {
  const { combinedLower } = extractErrorDetails(err);
  return (
    combinedLower.includes("api_key_invalid") ||
    combinedLower.includes("api key not valid") ||
    combinedLower.includes("403") ||
    combinedLower.includes("permission_denied") ||
    combinedLower.includes("unauthenticated")
  );
}

function isQuotaError(err: unknown): boolean {
  const { combinedLower } = extractErrorDetails(err);
  return (
    combinedLower.includes("429") ||
    combinedLower.includes("quota") ||
    combinedLower.includes("resource_exhausted") ||
    combinedLower.includes("exceeded")
  );
}

function isUnavailableOrOverloadedError(err: unknown): boolean {
  const { combinedLower } = extractErrorDetails(err);
  return (
    combinedLower.includes("503") ||
    combinedLower.includes("unavailable") ||
    combinedLower.includes("high demand") ||
    combinedLower.includes("overload")
  );
}

function isFallbackEligibleError(err: unknown): boolean {
  if (isAuthError(err)) return false;
  const { combinedLower } = extractErrorDetails(err);
  const name = err instanceof Error ? err.name.toLowerCase() : "";
  return (
    isQuotaError(err) ||
    isUnavailableOrOverloadedError(err) ||
    name.includes("abort") ||
    name.includes("timeout") ||
    combinedLower.includes("timed out") ||
    combinedLower.includes("abort") ||
    combinedLower.includes("deadline") ||
    combinedLower.includes("404") ||
    combinedLower.includes("not_found") ||
    combinedLower.includes("not found") ||
    combinedLower.includes("invalid_argument") ||
    combinedLower.includes("400") ||
    combinedLower.includes("unsupported")
  );
}

async function withTimeoutAbort<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Model request timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const ttsMemoryCache = new Map<string, string>();

function ensureWavBase64(base64Audio: string): string {
  const buf = Buffer.from(base64Audio, "base64");
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46
  ) {
    return base64Audio;
  }
  const wavHeader = Buffer.alloc(44);
  const dataSize = buf.length;
  wavHeader.write("RIFF", 0);
  wavHeader.writeUInt32LE(36 + dataSize, 4);
  wavHeader.write("WAVE", 8);
  wavHeader.write("fmt ", 12);
  wavHeader.writeUInt32LE(16, 16);
  wavHeader.writeUInt16LE(1, 20);
  wavHeader.writeUInt16LE(1, 22);
  wavHeader.writeUInt32LE(24000, 24);
  wavHeader.writeUInt32LE(24000 * 2, 28);
  wavHeader.writeUInt16LE(2, 32);
  wavHeader.writeUInt16LE(16, 34);
  wavHeader.write("data", 36);
  wavHeader.writeUInt32LE(dataSize, 40);
  return Buffer.concat([wavHeader, buf]).toString("base64");
}

async function callTtsModel(
  ai: GoogleGenAI,
  model:
    | "gemini-3.8-flash-lite-tts"
    | "gemini-3.8-flash-tts"
    | "gemini-2.5-flash-preview-tts",
  text: string,
  style: string,
  voiceName: "Charon" | "Kore"
): Promise<string> {
  const timeoutMs = model === "gemini-3.8-flash-lite-tts" ? 8000 : 18000;
  const part =
    model === "gemini-2.5-flash-preview-tts"
      ? { text }
      : { text, speechMetadata: { style } };
  const runCall = () =>
    withTimeoutAbort(timeoutMs, (abortSignal) =>
      ai.models.generateContent({
        model,
        contents: [{ role: "user", parts: [part] }],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
          abortSignal,
        },
      })
    );

  const response =
    model === "gemini-3.8-flash-lite-tts"
      ? await runCall()
      : await withRetry(runCall, 1);

  const inlineAudio =
    response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)
      ?.inlineData?.data;
  if (!inlineAudio) {
    throw new Error("TTS model returned no audio data.");
  }
  return ensureWavBase64(inlineAudio);
}

async function synthesizePartnerSpeech(
  ai: GoogleGenAI,
  text: string,
  partner: PartnerId
): Promise<string> {
  const cacheKey = `${partner}:${text}`;
  const cached = ttsMemoryCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const voiceName = getVoiceName(partner);
  const style =
    partner === "billal"
      ? "Warm, calm, articulate male English speaking coach with clear pronunciation"
      : "Warm, friendly, expressive female English speaking coach with clear pronunciation";

  const models: Array<
    | "gemini-3.8-flash-lite-tts"
    | "gemini-3.8-flash-tts"
    | "gemini-2.5-flash-preview-tts"
  > =
    Date.now() < cooldownState.ttsLiteCooldownUntil
      ? ["gemini-3.8-flash-tts", "gemini-2.5-flash-preview-tts"]
      : [
          "gemini-3.8-flash-lite-tts",
          "gemini-3.8-flash-tts",
          "gemini-2.5-flash-preview-tts",
        ];

  let base64Audio: string | undefined;
  let lastErr: unknown;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      base64Audio = await callTtsModel(ai, model, text, style, voiceName);
      break;
    } catch (err) {
      lastErr = err;
      if (model === "gemini-3.8-flash-lite-tts") {
        if (isQuotaError(err)) {
          cooldownState.ttsLiteCooldownUntil = Date.now() + COOLDOWN_MS;
          persistCooldownState();
        } else if (isUnavailableOrOverloadedError(err)) {
          cooldownState.ttsLiteCooldownUntil = Date.now() + 3 * 60 * 1000;
          persistCooldownState();
        }
      }
      if (!isFallbackEligibleError(err) || i === models.length - 1) {
        throw err;
      }
    }
  }

  if (!base64Audio) {
    throw lastErr || new Error("Speech synthesis failed.");
  }

  if (ttsMemoryCache.size >= 60) {
    const oldestKey = ttsMemoryCache.keys().next().value;
    if (oldestKey) ttsMemoryCache.delete(oldestKey);
  }
  ttsMemoryCache.set(cacheKey, base64Audio);
  return base64Audio;
}

function formatApiError(err: unknown): { status: number; message: string } {
  const { combinedLower, readable } = extractErrorDetails(err);
  if (readable.includes("GEMINI_API_KEY")) {
    return { status: 400, message: readable };
  }
  if (
    combinedLower.includes("api_key_invalid") ||
    combinedLower.includes("api key not valid") ||
    combinedLower.includes("403") ||
    combinedLower.includes("permission_denied")
  ) {
    return {
      status: 401,
      message:
        "Your Gemini API key was rejected by Google (invalid key or missing permissions). Please verify GEMINI_API_KEY.",
    };
  }
  if (
    combinedLower.includes("429") ||
    combinedLower.includes("resource_exhausted") ||
    combinedLower.includes("quota") ||
    combinedLower.includes("exceeded")
  ) {
    return {
      status: 429,
      message:
        "Gemini API quota limit reached. Please wait a moment or add a billing-enabled API key in Settings > Secrets.",
    };
  }
  if (
    combinedLower.includes("503") ||
    combinedLower.includes("unavailable") ||
    combinedLower.includes("high demand")
  ) {
    return {
      status: 500,
      message:
        "The speech or grammar model is temporarily busy. Please try again in a few seconds.",
    };
  }
  return { status: 500, message: readable || "Unexpected server error." };
}

function safeParseModelJson<T>(rawText: string | undefined): T {
  const trimmed = (rawText ?? "{}").trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const match =
      trimmed.match(/```json\s*([\s\S]*?)\s*```/) ||
      trimmed.match(/(\{[\s\S]*\})/);
    if (match?.[1]) {
      return JSON.parse(match[1]) as T;
    }
    throw new Error("Received an unreadable response from the grammar engine.");
  }
}

async function generateJsonWithFallback(
  ai: GoogleGenAI,
  contents: string | { parts: unknown[] },
  systemInstruction: string,
  responseSchema: Record<string, unknown>,
  preferFlashLite = false
): Promise<string | undefined> {
  const baseOrder: Array<
    "gemini-4-hydrogen" | "gemini-3.1-flash-lite" | "gemini-2.5-flash"
  > = preferFlashLite
    ? ["gemini-3.1-flash-lite", "gemini-4-hydrogen", "gemini-2.5-flash"]
    : ["gemini-4-hydrogen", "gemini-3.1-flash-lite", "gemini-2.5-flash"];

  const models =
    Date.now() < cooldownState.hydrogenCooldownUntil
      ? baseOrder.filter((m) => m !== "gemini-4-hydrogen")
      : baseOrder;

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      const timeoutMs =
        model === "gemini-2.5-flash"
          ? 12000
          : model === "gemini-4-hydrogen"
            ? 8000
            : 6000;
      const runOnce = () =>
        withTimeoutAbort(timeoutMs, (abortSignal) =>
          ai.models.generateContent({
            model,
            contents: contents as Parameters<
              GoogleGenAI["models"]["generateContent"]
            >[0]["contents"],
            config: {
              ...(model === "gemini-4-hydrogen"
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : model === "gemini-2.5-flash"
                  ? { thinkingConfig: { thinkingBudget: 0 } }
                  : {}),
              systemInstruction,
              responseMimeType: "application/json",
              responseSchema,
              abortSignal,
            },
          })
        );
      const response =
        i < models.length - 1 ? await runOnce() : await withRetry(runOnce, 1);
      return response.text;
    } catch (err) {
      if (model === "gemini-4-hydrogen" && isFallbackEligibleError(err)) {
        cooldownState.hydrogenCooldownUntil =
          Date.now() + (isQuotaError(err) ? COOLDOWN_MS : 3 * 60 * 1000);
        persistCooldownState();
      }
      if (!isFallbackEligibleError(err) || i === models.length - 1) {
        console.error(
          `[generateJsonWithFallback] ${model} failed:`,
          err instanceof Error ? err.message : err
        );
        throw err;
      }
    }
  }
  return undefined;
}

async function startServer() {
  const app = express();
  app.use((req, res, next) => {
    delete req.headers["if-none-match"];
    delete req.headers["if-modified-since"];
    const origSetHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      if (name.toLowerCase() === "cache-control") {
        return origSetHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      }
      return origSetHeader(name, value);
    }) as typeof res.setHeader;
    origSetHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    origSetHeader("Pragma", "no-cache");
    origSetHeader("Expires", "0");
    next();
  });
  app.use(express.json({ limit: "25mb" }));

  // Health check
  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      hasApiKey: Boolean(process.env.GEMINI_API_KEY),
      supportsLiveWs: true,
    });
  });

  // Analyze a spoken or typed utterance for grammar & speaking mistakes
  app.post("/api/analyze-grammar", async (req, res) => {
    try {
      const { utterance, strictness = "balanced", topic = "free", contextMessages = [] } =
        req.body ?? {};
      if (!utterance || typeof utterance !== "string" || !utterance.trim()) {
        return res.status(400).json({ error: "Utterance text is required." });
      }

      const ai = getBetaAI();
      const contextText = Array.isArray(contextMessages) && contextMessages.length > 0
        ? contextMessages
            .slice(-4)
            .map((m: { role: string; text: string }) => `${m.role}: ${m.text}`)
            .join("\n")
        : "None";

      const raw = await generateJsonWithFallback(
        ai,
        `Recent conversation context:\n${contextText}\n\nUser's latest spoken sentence to inspect:\n"${utterance.trim()}"`,
        `You are an expert English speaking and grammar evaluator.
Topic: ${getTopicLabel(topic)}.
Evaluation mode: ${getStrictnessDirective(strictness)}
Examine the user's exact spoken utterance carefully. Do NOT invent errors if the sentence is completely natural and grammatically correct (including normal spoken contractions like "I'm" or "don't"). However, catch every real mistake in verb tense, subject-verb agreement, articles (a/an/the), prepositions, singular/plural forms, word order, or unnatural phrasing. Note that speech transcripts may lack punctuation—do NOT flag missing commas or periods as speaking mistakes.`,
        GRAMMAR_ANALYSIS_SCHEMA,
        true
      );

      const parsed = safeParseModelJson(raw);
      return res.json(parsed);
    } catch (err) {
      const { status, message } = formatApiError(err);
      return res.status(status).json({ error: message });
    }
  });

  // Turn-based voice clip or text practice: single multimodal call + optional deferred TTS
  app.post("/api/coach-turn", async (req, res) => {
    try {
      const {
        text,
        audioBase64,
        mimeType = "audio/webm",
        partner = "billal",
        strictness = "balanced",
        topic = "free",
        history = [],
        deferTts = false,
      } = req.body ?? {};

      const partnerId: PartnerId = partner === "sadia" ? "sadia" : "billal";
      const ai = getBetaAI();
      const providedText = typeof text === "string" ? text.trim() : "";
      const hasAudio = Boolean(audioBase64 && typeof audioBase64 === "string");

      if (!providedText && !hasAudio) {
        return res
          .status(400)
          .json({ error: "No speech or text was detected. Please speak clearly closer to your microphone." });
      }

      const reqStart = Date.now();
      const historyBlock =
        Array.isArray(history) && history.length > 0
          ? history
              .slice(-4)
              .map(
                (m: { role: string; text: string }) =>
                  `${m.role === "user" ? "Learner" : getPartnerName(partnerId)}: ${m.text}`
              )
              .join("\n")
          : "Conversation just started.";

      const cleanMimeType =
        typeof mimeType === "string" && mimeType.includes(";")
          ? mimeType.split(";")[0].trim()
          : typeof mimeType === "string" && mimeType.trim()
            ? mimeType.trim()
            : "audio/webm";

      const coachContents = hasAudio
        ? {
            parts: [
              {
                inlineData: {
                  mimeType: cleanMimeType,
                  data: audioBase64 as string,
                },
              },
              {
                text: `Conversation so far:\n${historyBlock}\n\nListen carefully to the learner's audio. Set "userText" to the exact verbatim spoken words (preserving any grammar mistakes or filler words like "um" or "uh" without fixing or removing them; use "" if only silence/background noise). Then provide your grammar analysis and concise spoken reply.`,
              },
            ],
          }
        : `Conversation so far:\n${historyBlock}\n\nLearner just said:\n"${providedText}"\nSet "userText" to "${providedText}".`;

      const tCoach = Date.now();
      const coachRaw = await generateJsonWithFallback(
        ai,
        coachContents,
        `${buildLiveSystemInstruction(partnerId, strictness, topic)}
Additionally, provide an accurate structured grammar analysis in the JSON response. Do not flag punctuation omissions in voice transcripts as mistakes.`,
        COACH_TURN_SCHEMA,
        true
      );
      const coachMs = Date.now() - tCoach;

      const coachData = safeParseModelJson<{
        userText?: string;
        replyText?: string;
        hasMistakes?: boolean;
        correctedSentence?: string;
        naturalAlternative?: string;
        encouragement?: string;
        mistakes?: unknown[];
      }>(coachRaw);

      const rawTranscript = providedText || (coachData.userText ?? "").trim();
      const isSilenceMarker = /^[\[(]?\s*(silence|no speech|inaudible|background noise|noise|music|blank_audio)\s*[\])]?\.?$/i.test(
        rawTranscript
      );
      const userText = isSilenceMarker ? "" : rawTranscript;

      if (!userText) {
        return res
          .status(400)
          .json({ error: "No speech or text was detected. Please speak clearly closer to your microphone." });
      }

      const replyText: string =
        coachData.replyText || "That's a great point—tell me a little more about it!";
      const analysisPayload = {
        hasMistakes: Boolean(coachData.hasMistakes),
        correctedSentence: coachData.correctedSentence || userText,
        naturalAlternative: coachData.naturalAlternative || coachData.correctedSentence || userText,
        encouragement: coachData.encouragement || "Keep speaking naturally—you're doing well!",
        mistakes: Array.isArray(coachData.mistakes) ? coachData.mistakes : [],
      };

      if (deferTts) {
        console.log(`[coach-turn deferTts] total=${Date.now() - reqStart}ms coach=${coachMs}ms`);
        return res.json({
          userText,
          replyText,
          analysis: analysisPayload,
        });
      }

      let replyAudioBase64: string | undefined;
      const tTts = Date.now();
      try {
        replyAudioBase64 = await synthesizePartnerSpeech(
          ai,
          replyText,
          partnerId
        );
      } catch {
        replyAudioBase64 = undefined;
      }
      const ttsMs = Date.now() - tTts;
      console.log(
        `[coach-turn] total=${Date.now() - reqStart}ms coach=${coachMs}ms tts=${ttsMs}ms`
      );

      return res.json({
        userText,
        replyText,
        audioBase64: replyAudioBase64,
        audioMimeType: replyAudioBase64 ? "audio/wav" : undefined,
        analysis: analysisPayload,
      });
    } catch (err) {
      console.error("[coach-turn error]", err);
      const { status, message } = formatApiError(err);
      return res.status(status).json({ error: message });
    }
  });

  // Synthesize any sentence in Billal's or Sadia's voice
  app.post("/api/tts", async (req, res) => {
    try {
      const { text, partner = "billal" } = req.body ?? {};
      if (!text || typeof text !== "string" || !text.trim()) {
        return res.status(400).json({ error: "Text is required for speech synthesis." });
      }
      const partnerId: PartnerId = partner === "sadia" ? "sadia" : "billal";
      const betaAi = getBetaAI();
      const audioBase64 = await synthesizePartnerSpeech(betaAi, text.trim(), partnerId);
      return res.json({ audioBase64, audioMimeType: "audio/wav" });
    } catch (err) {
      const { status, message } = formatApiError(err);
      return res.status(status).json({ error: message });
    }
  });

  // Ensure unknown /api/* paths always return JSON 404
  app.use("/api", (_req, res) => {
    return res.status(404).json({ error: "Coaching API route not found." });
  });

  // Frontend serving (Vite dev middleware or production static files)
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      const indexPath = path.join(distDir, "index.html");
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send("Build files not found. Run npm run build first.");
      }
    });
  }

  const server = http.createServer(app);

  // Dedicated WebSocket server for Gemini Live API (/live)
  const wss = new WebSocketServer({ noServer: true });
  wss.on("error", (err) => {
    console.error("WebSocketServer error:", err.message);
  });

  server.on("upgrade", (request, socket, head) => {
    const reqUrl = request.url || "";
    if (reqUrl.startsWith("/live")) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } else {
      // Do not destroy Vite HMR upgrades if any; let other listeners handle or close cleanly
      socket.destroy();
    }
  });

  wss.on("connection", async (clientWs: WebSocket, req) => {
    clientWs.on("error", () => {
      // Prevent unhandled socket error from crashing the server
    });
    const urlObj = new URL(req.url || "/live", `http://${req.headers.host || "localhost"}`);
    const partnerParam = urlObj.searchParams.get("partner") || "billal";
    const strictnessParam = urlObj.searchParams.get("strictness") || "balanced";
    const topicParam = urlObj.searchParams.get("topic") || "free";

    const partnerId: PartnerId = partnerParam === "sadia" ? "sadia" : "billal";
    const voiceName = getVoiceName(partnerId);

    let liveSession: Awaited<ReturnType<GoogleGenAI["live"]["connect"]>> | null = null;
    let isClosed = false;

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    try {
      const ai = getBetaAI();

      const LIVE_CONNECT_TIMEOUT_MS = 4500;
      let connectTimedOut = false;
      const connectedSession = await new Promise<
        Awaited<ReturnType<GoogleGenAI["live"]["connect"]>>
      >((resolve, reject) => {
        const timeoutHandle = setTimeout(() => {
          connectTimedOut = true;
          reject(new Error("Live voice session connection timed out."));
        }, LIVE_CONNECT_TIMEOUT_MS);

        ai.live
          .connect({
            model: "gemini-3.8-live",
            config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              systemInstruction: buildLiveSystemInstruction(
                partnerId,
                strictnessParam,
                topicParam
              ),
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                const content = message.serverContent;
                if (!content) return;

                if (content.inputTranscription?.text) {
                  sendJson({
                    type: "input_transcript",
                    text: content.inputTranscription.text,
                  });
                }

                if (content.outputTranscription?.text) {
                  sendJson({
                    type: "output_transcript",
                    text: content.outputTranscription.text,
                  });
                }

                for (const part of content.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    sendJson({
                      type: "audio",
                      data: part.inlineData.data,
                    });
                  }
                }

                if (content.interrupted) {
                  sendJson({ type: "interrupted" });
                }

                if (
                  content.turnComplete ||
                  (content as { generationComplete?: boolean }).generationComplete
                ) {
                  sendJson({ type: "turn_complete" });
                }
              },
              onerror: (event: ErrorEvent) => {
                sendJson({
                  type: "error",
                  message: event.message || "Live voice session encountered an error.",
                });
              },
              onclose: () => {
                if (!isClosed) {
                  sendJson({ type: "session_closed" });
                }
              },
            },
          })
          .then((sess) => {
            clearTimeout(timeoutHandle);
            if (connectTimedOut || isClosed) {
              try {
                sess.close();
              } catch {
                // Ignore cleanup error
              }
              return;
            }
            resolve(sess);
          })
          .catch((err) => {
            clearTimeout(timeoutHandle);
            reject(err);
          });
      });

      liveSession = connectedSession;

      sendJson({
        type: "ready",
        partner: partnerId,
        voiceName,
      });

      // Have Billal or Sadia greet the learner warmly right away
      liveSession.sendRealtimeInput({
        text: `Hi ${getPartnerName(partnerId)}! Please greet me warmly in 1-2 short sentences and ask me an opening question about "${getTopicLabel(topicParam)}".`,
      });
    } catch (err) {
      const { message } = formatApiError(err);
      sendJson({ type: "error", message });
      clientWs.close();
      return;
    }

    clientWs.on("message", (rawMessage) => {
      if (!liveSession || isClosed) return;
      try {
        const parsed = JSON.parse(rawMessage.toString());
        if (parsed.type === "audio" && typeof parsed.data === "string") {
          liveSession.sendRealtimeInput({
            audio: {
              data: parsed.data,
              mimeType: "audio/pcm;rate=16000",
            },
          });
        } else if (parsed.type === "audio_end") {
          liveSession.sendRealtimeInput({
            audioStreamEnd: true,
          });
        } else if (parsed.type === "text" && typeof parsed.text === "string") {
          liveSession.sendRealtimeInput({
            text: parsed.text,
          });
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    clientWs.on("close", () => {
      isClosed = true;
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // Ignore close cleanup errors
        }
        liveSession = null;
      }
    });
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`SpeakPair server listening on http://localhost:${PORT}`);
  });
}

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});

startServer();
