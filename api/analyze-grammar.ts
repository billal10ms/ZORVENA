import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";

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
      headers: { "User-Agent": "aistudio-build" },
    },
  });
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

const GRAMMAR_ANALYSIS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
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
    "hasMistakes",
    "correctedSentence",
    "naturalAlternative",
    "encouragement",
    "mistakes",
  ],
};

function loadHydrogenCooldownUntil(): number {
  try {
    if (fs.existsSync(COOLDOWN_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(COOLDOWN_FILE, "utf8")) as {
        hydrogenCooldownUntil?: number;
      };
      return Number(parsed.hydrogenCooldownUntil) || 0;
    }
  } catch {
    // Ignore
  }
  return 0;
}

function saveHydrogenCooldownUntil(until: number): void {
  try {
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(COOLDOWN_FILE)) {
      existing = JSON.parse(fs.readFileSync(COOLDOWN_FILE, "utf8")) as Record<
        string,
        unknown
      >;
    }
    existing.hydrogenCooldownUntil = until;
    fs.writeFileSync(COOLDOWN_FILE, JSON.stringify(existing), "utf8");
  } catch {
    // Ignore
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

function isFallbackEligible(err: unknown): boolean {
  if (isAuthError(err)) return false;
  const { combinedLower } = extractErrorDetails(err);
  const name = err instanceof Error ? err.name.toLowerCase() : "";
  return (
    isQuotaError(err) ||
    combinedLower.includes("503") ||
    combinedLower.includes("unavailable") ||
    combinedLower.includes("high demand") ||
    combinedLower.includes("overload") ||
    name.includes("abort") ||
    name.includes("timeout") ||
    combinedLower.includes("timed out") ||
    combinedLower.includes("abort") ||
    combinedLower.includes("deadline") ||
    combinedLower.includes("404") ||
    combinedLower.includes("not_found") ||
    combinedLower.includes("not found") ||
    combinedLower.includes("invalid_argument") ||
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

async function withRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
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
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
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
    const utterance = typeof body.utterance === "string" ? body.utterance.trim() : "";
    if (!utterance) {
      return sendJson(res, 400, { error: "Utterance text is required." });
    }

    const strictness = body.strictness || "balanced";
    const topic = body.topic || "free";
    const contextMessages = Array.isArray(body.contextMessages)
      ? body.contextMessages
      : [];

    const contextText =
      contextMessages.length > 0
        ? contextMessages
            .slice(-4)
            .map((m: { role?: string; text?: string }) => `${m.role}: ${m.text}`)
            .join("\n")
        : "None";

    const contents = `Recent conversation context:\n${contextText}\n\nUser's latest spoken sentence to inspect:\n"${utterance}"`;
    const systemInstruction = `You are an expert English speaking and grammar evaluator.
Topic: ${getTopicLabel(topic)}.
Evaluation mode: ${getStrictnessDirective(strictness)}
Examine the user's exact spoken utterance carefully. Do NOT invent errors if the sentence is completely natural and grammatically correct (including normal spoken contractions like "I'm" or "don't"). However, catch every real mistake in verb tense, subject-verb agreement, articles (a/an/the), prepositions, singular/plural forms, word order, or unnatural phrasing. Note that speech transcripts may lack punctuation—do NOT flag missing commas or periods as speaking mistakes.`;

    const ai = getAI();

    const runModel = async (
      model: "gemini-4-hydrogen" | "gemini-3.1-flash-lite" | "gemini-2.5-flash"
    ) => {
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
              systemInstruction,
              responseMimeType: "application/json",
              responseSchema: GRAMMAR_ANALYSIS_SCHEMA,
              abortSignal,
            },
          })
        );

      const resp =
        model === "gemini-4-hydrogen"
          ? await runOnce()
          : await withRetry(runOnce, 2);
      return resp.text;
    };

    const models: Array<
      "gemini-3.1-flash-lite" | "gemini-4-hydrogen" | "gemini-2.5-flash"
    > =
      Date.now() < loadHydrogenCooldownUntil()
        ? ["gemini-3.1-flash-lite", "gemini-2.5-flash"]
        : ["gemini-3.1-flash-lite", "gemini-4-hydrogen", "gemini-2.5-flash"];

    let raw: string | undefined;
    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      try {
        raw = await runModel(model);
        break;
      } catch (err) {
        if (model === "gemini-4-hydrogen" && isFallbackEligible(err)) {
          saveHydrogenCooldownUntil(
            Date.now() + (isQuotaError(err) ? COOLDOWN_MS : 3 * 60 * 1000)
          );
        }
        if (!isFallbackEligible(err) || i === models.length - 1) {
          throw err;
        }
      }
    }

    return sendJson(res, 200, safeParseModelJson(raw));
  } catch (err) {
    const { status, message } = formatApiError(err);
    return sendJson(res, status, { error: message });
  }
}
