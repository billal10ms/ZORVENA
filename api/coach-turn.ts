import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";

type PartnerId = "billal" | "sadia";

const COOLDOWN_FILE = "/tmp/speakpair_cooldowns.json";
const COOLDOWN_MS = 30 * 60 * 1000;

interface CooldownState {
  ttsLiteCooldownUntil: number;
  flashLiteCooldownUntil: number;
  hydrogenCooldownUntil: number;
}

const globalCooldownStore = globalThis as typeof globalThis & {
  __speakpairCooldowns?: CooldownState;
};

interface ReqWithBody extends IncomingMessage {
  body?: unknown;
}

async function readJsonBody(req: ReqWithBody): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === "object") {
    return req.body as Record<string, unknown>;
  }
  if (typeof req.body === "string" && req.body.trim()) {
    return JSON.parse(req.body) as Record<string, unknown>;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

function getAI(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is missing. Add it in your deployment Environment Variables (or Settings > Secrets) and redeploy."
    );
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      timeout: 22000,
      retryOptions: { attempts: 1 },
      headers: { "User-Agent": "aistudio-build" },
    },
  });
}

function loadCooldownState(): CooldownState {
  if (globalCooldownStore.__speakpairCooldowns) {
    return globalCooldownStore.__speakpairCooldowns;
  }
  try {
    if (fs.existsSync(COOLDOWN_FILE)) {
      const parsed = JSON.parse(
        fs.readFileSync(COOLDOWN_FILE, "utf8")
      ) as Partial<CooldownState>;
      const loaded: CooldownState = {
        ttsLiteCooldownUntil: Number(parsed.ttsLiteCooldownUntil) || 0,
        flashLiteCooldownUntil: Number(parsed.flashLiteCooldownUntil) || 0,
        hydrogenCooldownUntil: Number(parsed.hydrogenCooldownUntil) || 0,
      };
      globalCooldownStore.__speakpairCooldowns = loaded;
      return loaded;
    }
  } catch {
    // Ignore
  }
  const initial: CooldownState = {
    ttsLiteCooldownUntil: 0,
    flashLiteCooldownUntil: 0,
    hydrogenCooldownUntil: 0,
  };
  globalCooldownStore.__speakpairCooldowns = initial;
  return initial;
}

function persistCooldownState(state: CooldownState): void {
  globalCooldownStore.__speakpairCooldowns = state;
  try {
    fs.writeFileSync(COOLDOWN_FILE, JSON.stringify(state), "utf8");
  } catch {
    // Ignore
  }
}

function getTopicLabel(topic: unknown): string {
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

function getStrictnessDirective(strictness: unknown): string {
  switch (strictness) {
    case "gentle":
      return "Correct only noticeable grammar or clarity errors warmly without interrupting the flow. Praise effort and model the corrected sentence gently.";
    case "strict":
      return "Carefully catch EVERY grammar, tense, article (a/an/the), preposition, plural, and awkward phrasing mistake—even subtle ones. State the exact corrected version clearly before continuing the conversation.";
    default:
      return "Notice every clear grammar, tense, preposition, or phrasing mistake. Briefly and kindly tell the user the corrected way to say it, then respond naturally and ask a follow-up question.";
  }
}

function buildInstruction(
  partner: PartnerId,
  strictness: unknown,
  topic: unknown
): string {
  const name = partner === "sadia" ? "Sadia" : "Billal";
  const persona =
    name === "Billal"
      ? "You are Billal, a warm, calm, articulate male English speaking partner and grammar coach."
      : "You are Sadia, a warm, encouraging, expressive female English speaking partner and grammar coach.";

  return `${persona}
Topic focus: ${getTopicLabel(topic)}.
Correction style: ${getStrictnessDirective(strictness)}

Rules for your spoken responses:
1. Always act like a real, attentive human speaking partner—not a textbook.
2. Listen carefully to what the learner said. If they made any grammar, tense, article, preposition, or phrasing mistake, briefly share the natural correction aloud (e.g., "Quick tip—say 'I went yesterday.'").
3. If their sentence was accurate, acknowledge it briefly and naturally.
4. End with one short follow-up question to keep them talking.
5. Keep replyText crisp and conversational (1 to 2 short sentences, max 35 words) so spoken turns feel fast and natural.`;
}

const MULTIMODAL_COACH_TURN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    userText: {
      type: Type.STRING,
      description:
        "Exact verbatim transcript of what the learner spoke, preserving any grammar mistakes without fixing them. Empty string if only silence or background noise.",
    },
    replyText: { type: Type.STRING },
    hasMistakes: { type: Type.BOOLEAN },
    correctedSentence: { type: Type.STRING },
    naturalAlternative: { type: Type.STRING },
    encouragement: { type: Type.STRING },
    mistakes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          original: { type: Type.STRING },
          correction: { type: Type.STRING },
          category: { type: Type.STRING },
          explanation: { type: Type.STRING },
        },
        required: ["original", "correction", "category", "explanation"],
      },
    },
  },
  required: [
    "userText",
    "replyText",
    "hasMistakes",
    "correctedSentence",
    "naturalAlternative",
    "encouragement",
    "mistakes",
  ],
};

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
      // Ignore parse failure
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

function isUnavailableError(err: unknown): boolean {
  const { combinedLower } = extractErrorDetails(err);
  return (
    combinedLower.includes("503") ||
    combinedLower.includes("unavailable") ||
    combinedLower.includes("high demand") ||
    combinedLower.includes("overload")
  );
}

function isFallbackEligible(err: unknown): boolean {
  if (isAuthError(err)) return false;
  const { combinedLower } = extractErrorDetails(err);
  const name = err instanceof Error ? err.name.toLowerCase() : "";
  return (
    isQuotaError(err) ||
    isUnavailableError(err) ||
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
        msg.includes("timed out") ||
        msg.includes("deadline") ||
        msg.includes("econnreset");
      if (!isTransient || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr;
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
        "Your Gemini API key was rejected by Google (invalid key or missing permissions). Verify GEMINI_API_KEY in Vercel Environment Variables and trigger a fresh Redeploy.",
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
        "Gemini API quota limit reached. Please wait a moment or check your billing quota.",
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

export default async function handler(req: ReqWithBody, res: ServerResponse) {
  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "Method not allowed." });
  }

  try {
    const body = await readJsonBody(req);
    const {
      text,
      audioBase64,
      mimeType = "audio/webm",
      partner = "billal",
      strictness = "balanced",
      topic = "free",
      history = [],
      deferTts = false,
    } = body;

    const partnerId: PartnerId = partner === "sadia" ? "sadia" : "billal";
    const ai = getAI();
    const cooldownState = loadCooldownState();

    const providedText = typeof text === "string" ? text.trim() : "";
    const hasAudio = Boolean(audioBase64 && typeof audioBase64 === "string");

    if (!providedText && !hasAudio) {
      return sendJson(res, 400, {
        error:
          "No speech or text was detected. Please speak clearly closer to your microphone.",
      });
    }

    const partnerLabel = partnerId === "sadia" ? "Sadia" : "Billal";
    const historyBlock =
      Array.isArray(history) && history.length > 0
        ? history
            .slice(-4)
            .map(
              (m: { role?: string; text?: string }) =>
                `${m.role === "user" ? "Learner" : partnerLabel}: ${m.text}`
            )
            .join("\n")
        : "Conversation just started.";

    const cleanMimeType =
      typeof mimeType === "string" && mimeType.includes(";")
        ? mimeType.split(";")[0].trim()
        : typeof mimeType === "string" && mimeType.trim()
          ? mimeType.trim()
          : "audio/webm";

    const contents = hasAudio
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

    const coachSystem = `${buildInstruction(partnerId, strictness, topic)}
Additionally, return accurate structured grammar analysis in JSON. Do not flag punctuation omissions in voice transcripts as mistakes.`;

    // Order lowest-latency models first, skipping cooled-down models in memory/tmp
    const allModels: Array<
      "gemini-3.1-flash-lite" | "gemini-4-hydrogen" | "gemini-2.5-flash"
    > = ["gemini-3.1-flash-lite", "gemini-4-hydrogen", "gemini-2.5-flash"];
    const now = Date.now();
    const activeModels = allModels.filter((m) => {
      if (m === "gemini-3.1-flash-lite" && now < cooldownState.flashLiteCooldownUntil) {
        return false;
      }
      if (m === "gemini-4-hydrogen" && now < cooldownState.hydrogenCooldownUntil) {
        return false;
      }
      return true;
    });
    const modelsToTry =
      activeModels.length > 0 ? activeModels : ["gemini-2.5-flash" as const];

    let coachRaw: string | undefined;
    for (let i = 0; i < modelsToTry.length; i++) {
      const model = modelsToTry[i];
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
              contents,
              config: {
                ...(model === "gemini-4-hydrogen"
                  ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                  : model === "gemini-2.5-flash"
                    ? { thinkingConfig: { thinkingBudget: 0 } }
                    : {}),
                systemInstruction: coachSystem,
                responseMimeType: "application/json",
                responseSchema: MULTIMODAL_COACH_TURN_SCHEMA,
                abortSignal,
              },
            })
          );
        const resp =
          i < modelsToTry.length - 1 ? await runOnce() : await withRetry(runOnce, 1);
        coachRaw = resp.text;
        break;
      } catch (err) {
        if (isFallbackEligible(err)) {
          const ttl = isQuotaError(err) ? COOLDOWN_MS : 5 * 60 * 1000;
          if (model === "gemini-3.1-flash-lite") {
            cooldownState.flashLiteCooldownUntil = Date.now() + ttl;
            persistCooldownState(cooldownState);
          } else if (model === "gemini-4-hydrogen") {
            cooldownState.hydrogenCooldownUntil = Date.now() + ttl;
            persistCooldownState(cooldownState);
          }
        }
        if (!isFallbackEligible(err) || i === modelsToTry.length - 1) {
          throw err;
        }
      }
    }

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
    const isSilenceMarker =
      /^[\[(]?\s*(silence|no speech|inaudible|background noise|noise|music|blank_audio)\s*[\])]?\.?$/i.test(
        rawTranscript
      );
    const userText = isSilenceMarker ? "" : rawTranscript;

    if (!userText) {
      return sendJson(res, 400, {
        error:
          "No speech or text was detected. Please speak clearly closer to your microphone.",
      });
    }

    const replyText: string =
      coachData.replyText ||
      "That's a great point—tell me a little more about it!";
    const analysisPayload = {
      hasMistakes: Boolean(coachData.hasMistakes),
      correctedSentence: coachData.correctedSentence || userText,
      naturalAlternative:
        coachData.naturalAlternative || coachData.correctedSentence || userText,
      encouragement:
        coachData.encouragement ||
        "Keep speaking naturally—you're doing well!",
      mistakes: Array.isArray(coachData.mistakes) ? coachData.mistakes : [],
    };

    if (deferTts) {
      return sendJson(res, 200, {
        userText,
        replyText,
        analysis: analysisPayload,
      });
    }

    let replyAudioBase64: string | undefined;
    const voiceName = partnerId === "sadia" ? "Kore" : "Charon";
    const style =
      partnerId === "billal"
        ? "Warm, calm, articulate male English speaking coach with clear pronunciation"
        : "Warm, friendly, expressive female English speaking coach with clear pronunciation";

    const ttsModels: Array<
      | "gemini-3.8-flash-lite-tts"
      | "gemini-3.8-flash-tts"
      | "gemini-2.5-flash-preview-tts"
    > =
      Date.now() < cooldownState.ttsLiteCooldownUntil
        ? ["gemini-2.5-flash-preview-tts", "gemini-3.8-flash-tts"]
        : [
            "gemini-3.8-flash-lite-tts",
            "gemini-2.5-flash-preview-tts",
            "gemini-3.8-flash-tts",
          ];

    try {
      for (let i = 0; i < ttsModels.length; i++) {
        const model = ttsModels[i];
        try {
          const tMs = model === "gemini-3.8-flash-lite-tts" ? 4500 : 12000;
          const part =
            model === "gemini-2.5-flash-preview-tts"
              ? { text: replyText }
              : { text: replyText, speechMetadata: { style } };
          const resTts = await withTimeoutAbort(tMs, (abortSignal) =>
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
          const inlineAudio =
            resTts.candidates?.[0]?.content?.parts?.find(
              (p) => p.inlineData?.data
            )?.inlineData?.data;
          if (inlineAudio) {
            replyAudioBase64 = ensureWavBase64(inlineAudio);
            break;
          }
        } catch (err) {
          if (model === "gemini-3.8-flash-lite-tts" && isFallbackEligible(err)) {
            cooldownState.ttsLiteCooldownUntil =
              Date.now() + (isQuotaError(err) ? COOLDOWN_MS : 5 * 60 * 1000);
            persistCooldownState(cooldownState);
          }
          if (!isFallbackEligible(err) || i === ttsModels.length - 1) {
            break;
          }
        }
      }
    } catch {
      replyAudioBase64 = undefined;
    }

    return sendJson(res, 200, {
      userText,
      replyText,
      audioBase64: replyAudioBase64,
      audioMimeType: replyAudioBase64 ? "audio/wav" : undefined,
      analysis: analysisPayload,
    });
  } catch (err) {
    const { status, message } = formatApiError(err);
    return sendJson(res, status, { error: message });
  }
}
