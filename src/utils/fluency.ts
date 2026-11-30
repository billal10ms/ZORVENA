export interface LiveFluencyStats {
  turnCount: number;
  totalWords: number;
  fillerCount: number;
  totalPauses: number;
}

export const INITIAL_FLUENCY_STATS: LiveFluencyStats = {
  turnCount: 0,
  totalWords: 0,
  fillerCount: 0,
  totalPauses: 0,
};

const UNAMBIGUOUS_FILLER_REGEX = /\b(um+|uh+|uhh+|er+|erm+|ah+|hmm+|mhm|you know|i mean)\b/gi;
const HEDGED_LIKE_REGEX = /(?:,\s*like\s*,|\blike\s+like\b)/gi;

export function countFillersAndWords(text: string): {
  totalWords: number;
  fillerCount: number;
  ellipsisPauses: number;
} {
  const cleaned = text.trim();
  if (!cleaned) {
    return { totalWords: 0, fillerCount: 0, ellipsisPauses: 0 };
  }

  const words = cleaned.split(/\s+/).filter(Boolean);
  let fillerWords = 0;

  const primaryMatches = cleaned.match(UNAMBIGUOUS_FILLER_REGEX);
  if (primaryMatches) {
    for (const match of primaryMatches) {
      fillerWords += match.trim().split(/\s+/).length;
    }
  }

  const likeMatches = cleaned.match(HEDGED_LIKE_REGEX);
  if (likeMatches) {
    fillerWords += likeMatches.length;
  }

  const ellipsisMatches = cleaned.match(/(\.\.\.|…|\s—\s)/g);
  const ellipsisPauses = ellipsisMatches ? ellipsisMatches.length : 0;

  return {
    totalWords: words.length,
    fillerCount: Math.min(words.length, fillerWords),
    ellipsisPauses,
  };
}

/**
 * Counts mid-utterance hesitation pauses (>= 240ms of low energy bounded by active speech)
 * from captured 16kHz Float32 PCM chunks.
 */
export function detectPausesInPcmChunks(
  chunks: Float32Array[],
  sampleRate: number,
  noiseFloor: number
): number {
  if (chunks.length === 0) return 0;

  let totalLength = 0;
  for (const c of chunks) totalLength += c.length;
  if (totalLength < sampleRate * 0.4) return 0;

  const windowSize = Math.max(160, Math.round(sampleRate * 0.04)); // 40ms frames
  const speechThreshold = Math.max(noiseFloor * 1.45, 0.0075);
  const minPauseWindows = 6; // ~240ms mid-sentence gap

  let seenSpeech = false;
  let silentWindows = 0;
  let pauseCount = 0;

  let chunkIdx = 0;
  let sampleIdx = 0;

  while (chunkIdx < chunks.length) {
    let sumSq = 0;
    let count = 0;

    while (count < windowSize && chunkIdx < chunks.length) {
      const chunk = chunks[chunkIdx];
      const v = chunk[sampleIdx];
      sumSq += v * v;
      count += 1;
      sampleIdx += 1;
      if (sampleIdx >= chunk.length) {
        chunkIdx += 1;
        sampleIdx = 0;
      }
    }

    if (count < windowSize * 0.5) break;
    const rms = Math.sqrt(sumSq / count);

    if (rms >= speechThreshold) {
      if (seenSpeech && silentWindows >= minPauseWindows) {
        pauseCount += 1;
      }
      seenSpeech = true;
      silentWindows = 0;
    } else if (seenSpeech) {
      silentWindows += 1;
    }
  }

  return pauseCount;
}

export interface FluencySummary {
  hasData: boolean;
  score: number;
  ratingLabel: "Smooth" | "Steady" | "Hesitant" | "Ready";
  speechWords: number;
  cleanSpeechPct: number;
  fillerRatePct: number;
  avgPausesPerTurn: string;
}

export function calculateFluencySummary(stats: LiveFluencyStats): FluencySummary {
  const hasData = stats.turnCount > 0 && stats.totalWords > 0;
  const speechWords = Math.max(0, stats.totalWords - stats.fillerCount);

  if (!hasData) {
    return {
      hasData: false,
      score: 0,
      ratingLabel: "Ready",
      speechWords: 0,
      cleanSpeechPct: 100,
      fillerRatePct: 0,
      avgPausesPerTurn: "0.0",
    };
  }

  const fillerRatio = stats.fillerCount / Math.max(1, stats.totalWords);
  const cleanSpeechPct = Math.round(((stats.totalWords - stats.fillerCount) / stats.totalWords) * 100);
  const fillerRatePct = Math.round(fillerRatio * 100);
  const pausesPerTurn = stats.totalPauses / Math.max(1, stats.turnCount);

  const fillerPenalty = Math.min(45, Math.round(fillerRatio * 180));
  const pausePenalty = Math.min(45, Math.round(pausesPerTurn * 10));
  const score = Math.max(10, Math.min(100, 100 - fillerPenalty - pausePenalty));

  const ratingLabel: FluencySummary["ratingLabel"] =
    score >= 85 ? "Smooth" : score >= 65 ? "Steady" : "Hesitant";

  return {
    hasData: true,
    score,
    ratingLabel,
    speechWords,
    cleanSpeechPct,
    fillerRatePct,
    avgPausesPerTurn: pausesPerTurn.toFixed(1),
  };
}
