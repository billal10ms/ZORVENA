import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import { GoogleGenAI } from "@google/genai";

type PartnerId = "billal" | "sadia";

const COOLDOWN_FILE = "/tmp/speakpair_cooldowns.json";
const COOLDOWN_MS = 30 * 60 * 1000;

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
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

const globalTtsStore = globalThis as typeof globalThis & {
  __speakpairTtsCooldownUntil?: number;
};

function loadTtsCooldownUntil(): number {
  if (globalTtsStore.__speakpairTtsCooldownUntil) {
    return globalTtsStore.__speakpairTtsCooldownUntil;
  }
  try {
    if (fs.existsSync(COOLDOWN_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(COOLDOWN_FILE, "utf8")) as {
        ttsLiteCooldownUntil?: number;
      };
      const val = Number(parsed.ttsLiteCooldownUntil) || 0;
      globalTtsStore.__speakpairTtsCooldownUntil = val;
      return val;
    }
  } catch {
    // Ignore cache read failures
  }
  return 0;
}

function saveTtsCooldownUntil(until: number): void {
  globalTtsStore.__speakpairTtsCooldownUntil = until;
  try {
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(COOLDOWN_FILE)) {
      existing = JSON.parse(fs.readFileSync(COOLDOWN_FILE, "utf8")) as Record<
        string,
        unknown
      >;
    }
    existing.ttsLiteCooldownUntil = until;
    fs.writeFileSync(COOLDOWN_FILE, JSON.stringify(existing), "utf8");
  } catch {
    // Non-fatal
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
  const timeoutMs = model === "gemini-3.8-flash-lite-tts" ? 4500 : 12000;
  const part =
    model === "gemini-2.5-flash-preview-tts"
      ? { text }
      : { text, speechMetadata: { style } };

  const response = await withTimeoutAbort(timeoutMs, (abortSignal) =>
    ai.models.generateContent({
      model,
      contents: [
        {
          role: "user",
          parts: [part],
        },
      ],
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
    response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)
      ?.inlineData?.data;

  if (!inlineAudio) {
    throw new Error("TTS model returned no audio data.");
  }
  return ensureWavBase64(inlineAudio);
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
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      return sendJson(res, 400, {
        error: "Text is required for speech synthesis.",
      });
    }

    const partnerId: PartnerId = body.partner === "sadia" ? "sadia" : "billal";
    const voiceName = partnerId === "sadia" ? "Kore" : "Charon";
    const style =
      partnerId === "billal"
        ? "Warm, calm, articulate male English speaking coach with clear pronunciation"
        : "Warm, friendly, expressive female English speaking coach with clear pronunciation";

    const ai = getAI();
    const cooldownUntil = loadTtsCooldownUntil();
    const models: Array<
      | "gemini-3.8-flash-lite-tts"
      | "gemini-3.8-flash-tts"
      | "gemini-2.5-flash-preview-tts"
    > =
      Date.now() < cooldownUntil
        ? ["gemini-2.5-flash-preview-tts", "gemini-3.8-flash-tts"]
        : [
            "gemini-3.8-flash-lite-tts",
            "gemini-2.5-flash-preview-tts",
            "gemini-3.8-flash-tts",
          ];

    let audioBase64: string | undefined;
    let lastErr: unknown;

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      try {
        audioBase64 = await callTtsModel(ai, model, text, style, voiceName);
        break;
      } catch (err) {
        lastErr = err;
        if (model === "gemini-3.8-flash-lite-tts" && isFallbackEligible(err)) {
          saveTtsCooldownUntil(
            Date.now() + (isQuotaError(err) ? COOLDOWN_MS : 5 * 60 * 1000)
          );
        }
        if (!isFallbackEligible(err) || i === models.length - 1) {
          throw err;
        }
      }
    }

    if (!audioBase64) {
      throw lastErr || new Error("Speech synthesis failed.");
    }

    return sendJson(res, 200, { audioBase64, audioMimeType: "audio/wav" });
  } catch (err) {
    const { status, message } = formatApiError(err);
    return sendJson(res, status, { error: message });
  }
}
