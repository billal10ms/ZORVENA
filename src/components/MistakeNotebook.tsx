import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Download,
  HelpCircle,
  Loader2,
  RotateCcw,
  Trash2,
  Volume2,
} from "lucide-react";
import { ConversationMessage, PartnerId } from "../types";
import { PARTNERS } from "../constants/partners";

interface MistakeNotebookProps {
  messages: ConversationMessage[];
  activePartner: PartnerId;
  onSpeakText: (text: string, key: string) => void;
  onPracticeSentence: (sentence: string) => void;
  speakingKey: string | null;
  onClearSession: () => void;
}

type NotebookTab = "all" | "mistakes" | "clean" | "quiz";

function normalizeAnswer(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[.,!?;:"()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function MistakeNotebook({
  messages,
  activePartner,
  onSpeakText,
  onPracticeSentence,
  speakingKey,
  onClearSession,
}: MistakeNotebookProps) {
  const [filter, setFilter] = useState<NotebookTab>("all");
  const [quizIndex, setQuizIndex] = useState(0);
  const [quizInput, setQuizInput] = useState("");
  const [quizResult, setQuizResult] = useState<"idle" | "correct" | "incorrect" | "revealed">("idle");
  const [showQuizHint, setShowQuizHint] = useState(false);
  const [masteredIds, setMasteredIds] = useState<Record<string, boolean>>({});
  const [attemptedIds, setAttemptedIds] = useState<Record<string, boolean>>({});
  const [quizCompleted, setQuizCompleted] = useState(false);

  const userTurns = messages.filter((m) => m.role === "user");
  const analyzedTurns = userTurns.filter((m) => m.analysis);
  const totalMistakes = analyzedTurns.reduce(
    (sum, m) => sum + (m.analysis?.mistakes.length || 0),
    0
  );

  let cleanStreak = 0;
  for (let i = analyzedTurns.length - 1; i >= 0; i--) {
    if (!analyzedTurns[i].analysis?.hasMistakes) {
      cleanStreak++;
    } else {
      break;
    }
  }

  const visibleTurns = [...userTurns]
    .reverse()
    .filter((turn) => {
      if (filter === "mistakes") return Boolean(turn.analysis?.hasMistakes);
      if (filter === "clean") return Boolean(turn.analysis && !turn.analysis.hasMistakes);
      return true;
    });

  const mistakeTurns = useMemo(
    () =>
      analyzedTurns.filter(
        (turn) =>
          Boolean(turn.analysis?.hasMistakes) &&
          Boolean(turn.analysis?.correctedSentence.trim())
      ),
    [analyzedTurns]
  );

  useEffect(() => {
    if (mistakeTurns.length === 0) {
      setQuizIndex(0);
      setQuizInput("");
      setQuizResult("idle");
      setShowQuizHint(false);
      setMasteredIds({});
      setAttemptedIds({});
      setQuizCompleted(false);
      return;
    }
    if (quizIndex >= mistakeTurns.length) {
      setQuizIndex(mistakeTurns.length - 1);
    }
  }, [mistakeTurns.length, quizIndex]);

  const currentQuizTurn = mistakeTurns[quizIndex] ?? null;
  const masteredCount = mistakeTurns.filter((t) => masteredIds[t.id]).length;

  const resetQuizRound = () => {
    setQuizIndex(0);
    setQuizInput("");
    setQuizResult("idle");
    setShowQuizHint(false);
    setMasteredIds({});
    setAttemptedIds({});
    setQuizCompleted(false);
  };

  const handleSubmitQuizAnswer = (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentQuizTurn?.analysis || !quizInput.trim()) return;

    const userNorm = normalizeAnswer(quizInput);
    const correctedNorm = normalizeAnswer(currentQuizTurn.analysis.correctedSentence);
    const naturalNorm = normalizeAnswer(currentQuizTurn.analysis.naturalAlternative || "");
    const isCorrect =
      userNorm.length > 0 &&
      (userNorm === correctedNorm || (naturalNorm.length > 0 && userNorm === naturalNorm));

    setAttemptedIds((prev) => ({ ...prev, [currentQuizTurn.id]: true }));
    if (isCorrect) {
      setMasteredIds((prev) => ({ ...prev, [currentQuizTurn.id]: true }));
      setQuizResult("correct");
    } else {
      setQuizResult("incorrect");
    }
  };

  const handleRevealQuizAnswer = () => {
    if (!currentQuizTurn) return;
    setAttemptedIds((prev) => ({ ...prev, [currentQuizTurn.id]: true }));
    setQuizResult("revealed");
  };

  const handleNextQuizQuestion = () => {
    if (quizIndex + 1 >= mistakeTurns.length) {
      setQuizCompleted(true);
      return;
    }
    setQuizIndex((prev) => prev + 1);
    setQuizInput("");
    setQuizResult("idle");
    setShowQuizHint(false);
  };

  const handleRetryQuizQuestion = () => {
    setQuizInput("");
    setQuizResult("idle");
  };

  const handleDownloadNotes = () => {
    const lines = [
      `SpeakPair Grammar & Speaking Notes`,
      `Partner: ${PARTNERS[activePartner].name} (${PARTNERS[activePartner].genderLabel})`,
      `Exported: ${new Date().toLocaleString()}`,
      "",
    ];

    userTurns.forEach((turn, idx) => {
      lines.push(`--- Turn ${idx + 1} (${turn.timestamp}) ---`);
      lines.push(`You said: ${turn.text}`);
      if (turn.analysis) {
        lines.push(`Corrected: ${turn.analysis.correctedSentence}`);
        lines.push(`Natural phrasing: ${turn.analysis.naturalAlternative}`);
        if (turn.analysis.mistakes.length > 0) {
          lines.push("Mistakes:");
          turn.analysis.mistakes.forEach((mk) => {
            lines.push(
              `  - [${mk.category}] "${mk.original}" -> "${mk.correction}": ${mk.explanation}`
            );
          });
        } else {
          lines.push("Status: Clean speaking, no grammar mistakes.");
        }
      }
      lines.push("");
    });

    const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `speakpair-notes-${new Date().toISOString().slice(0, 10)}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section
      id="mistake-notebook"
      className="flex h-full flex-col rounded-xl border border-slate-200 bg-white"
    >
      <div className="border-b border-slate-200 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-xl font-semibold text-slate-900">
              Mistake Notebook
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Every spoken sentence inspected for grammar, tense, and natural phrasing.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDownloadNotes}
              disabled={userTurns.length === 0}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export Notes</span>
            </button>
            <button
              type="button"
              onClick={onClearSession}
              disabled={messages.length === 0}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-rose-700 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Reset</span>
            </button>
          </div>
        </div>

        {/* Tabular numeric summary strip */}
        <div className="mt-4 grid grid-cols-3 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50/60 py-2.5">
          <div className="px-3">
            <div className="text-xs text-slate-500">Spoken Turns</div>
            <div className="font-mono-tabular mt-0.5 text-lg font-semibold text-slate-900">
              {userTurns.length}
            </div>
          </div>
          <div className="px-3">
            <div className="text-xs text-slate-500">Mistakes Fixed</div>
            <div className="font-mono-tabular mt-0.5 text-lg font-semibold text-slate-900">
              {totalMistakes}
            </div>
          </div>
          <div className="px-3">
            <div className="text-xs text-slate-500">Clean Streak</div>
            <div className="font-mono-tabular mt-0.5 text-lg font-semibold text-emerald-700">
              {cleanStreak}
            </div>
          </div>
        </div>

        {/* Interactive filter bar */}
        <div className="mt-4 flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
          {(
            [
              { id: "all", label: "All Turns" },
              { id: "mistakes", label: "Needs Fix" },
              { id: "clean", label: "Clean Only" },
              {
                id: "quiz",
                label:
                  mistakeTurns.length > 0
                    ? `Grammar Quiz (${mistakeTurns.length})`
                    : "Grammar Quiz",
              },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filter === tab.id
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Scrollable corrections list or Grammar Quiz mode */}
      {filter === "quiz" ? (
        <div className="flex-1 overflow-y-auto p-5 max-h-[680px]">
          {mistakeTurns.length === 0 ? (
            <div className="flex h-64 flex-col items-center justify-center text-center">
              <p className="text-sm font-medium text-slate-700">
                {userTurns.length === 0
                  ? "No mistakes to quiz yet"
                  : "Clean speaking so far!"}
              </p>
              <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-slate-500">
                {userTurns.length === 0
                  ? "Speak or type a sentence first. Any grammar corrections will appear here so you can practice re-typing them."
                  : "None of your analyzed turns had grammar mistakes yet. Any future corrections will unlock in Grammar Quiz mode."}
              </p>
            </div>
          ) : quizCompleted ? (
            <div className="space-y-4">
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-base font-semibold text-slate-900">
                    Quiz Round Complete
                  </h3>
                  <span className="font-mono-tabular text-sm font-semibold text-emerald-700">
                    {masteredCount} / {mistakeTurns.length} correct
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600">
                  {masteredCount === mistakeTurns.length
                    ? "You corrected every mistake accurately. Great retention!"
                    : "Review any missed fixes below or run another round to lock them in."}
                </p>

                <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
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
                      width={Math.round((masteredCount / mistakeTurns.length) * 1000)}
                      className="fill-emerald-600 transition-all duration-500"
                    />
                  </svg>
                </div>
              </div>

              <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white px-4">
                {mistakeTurns.map((turn) => {
                  const passed = Boolean(masteredIds[turn.id]);
                  return (
                    <li key={`summary-${turn.id}`} className="py-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono-tabular font-medium text-slate-500">
                          Turn {String(turn.turnNumber).padStart(2, "0")}
                        </span>
                        <span
                          className={`font-semibold ${
                            passed ? "text-emerald-700" : "text-amber-700"
                          }`}
                        >
                          {passed ? "Correct" : "Needs Review"}
                        </span>
                      </div>
                      <p className="mt-1 text-slate-400 line-through">
                        “{turn.text}”
                      </p>
                      <p className="mt-0.5 font-medium text-slate-900">
                        “{turn.analysis?.correctedSentence}”
                      </p>
                    </li>
                  );
                })}
              </ul>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={resetQuizRound}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-[#0284C7] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-sky-700 cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Practice Again</span>
                </button>
                <button
                  type="button"
                  onClick={() => setFilter("all")}
                  className="inline-flex min-h-[38px] items-center rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 cursor-pointer"
                >
                  Back to All Turns
                </button>
              </div>
            </div>
          ) : currentQuizTurn?.analysis ? (
            <div className="space-y-4">
              {/* Progress Header */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono-tabular font-medium text-slate-700">
                    Question {quizIndex + 1} of {mistakeTurns.length}
                  </span>
                  <span className="font-mono-tabular text-slate-500">
                    Score: {masteredCount} / {Object.keys(attemptedIds).length || 0}
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-label="Grammar quiz progress"
                  aria-valuemin={0}
                  aria-valuemax={mistakeTurns.length}
                  aria-valuenow={quizIndex + 1}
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
                      width={Math.round(((quizIndex + 1) / mistakeTurns.length) * 1000)}
                      className="fill-[#0284C7] transition-all duration-300"
                    />
                  </svg>
                </div>
              </div>

              {/* Prompt Card */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                  <span className="font-mono-tabular font-medium text-slate-700">
                    Turn {String(currentQuizTurn.turnNumber).padStart(2, "0")}
                  </span>
                  {currentQuizTurn.analysis.mistakes.length > 0 && (
                    <span>
                      Focus:{" "}
                      {Array.from(
                        new Set(
                          currentQuizTurn.analysis.mistakes.map((m) => m.category)
                        )
                      ).join(" · ")}
                    </span>
                  )}
                </div>

                <p className="mt-2 text-xs font-medium text-slate-600">
                  Re-type the corrected version of what you said:
                </p>
                <p className="mt-1.5 text-sm font-medium leading-relaxed text-rose-900">
                  “{currentQuizTurn.text}”
                </p>

                {currentQuizTurn.analysis.mistakes.length > 0 && (
                  <div className="mt-2.5">
                    <button
                      type="button"
                      onClick={() => setShowQuizHint((prev) => !prev)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-800 cursor-pointer"
                    >
                      <HelpCircle className="h-3.5 w-3.5" />
                      <span>{showQuizHint ? "Hide hint" : "Show grammar hint"}</span>
                    </button>
                    {showQuizHint && (
                      <ul className="mt-2 space-y-1 border-t border-slate-200/80 pt-2 text-xs text-slate-600">
                        {currentQuizTurn.analysis.mistakes.map((mk, i) => (
                          <li key={`hint-${currentQuizTurn.id}-${i}`}>
                            <span className="font-medium text-slate-800">
                              {mk.category}:
                            </span>{" "}
                            {mk.explanation}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>

              {/* Answer Input Form */}
              <form onSubmit={handleSubmitQuizAnswer} className="space-y-3">
                <div>
                  <label
                    htmlFor="grammar-quiz-input"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Your corrected sentence
                  </label>
                  <textarea
                    id="grammar-quiz-input"
                    rows={2}
                    value={quizInput}
                    disabled={quizResult === "correct" || quizResult === "revealed"}
                    onChange={(e) => setQuizInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        if (quizResult === "idle" && quizInput.trim()) {
                          handleSubmitQuizAnswer(e as unknown as React.FormEvent);
                        }
                      }
                    }}
                    placeholder="Type the corrected sentence here..."
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-600 focus:outline-none disabled:bg-slate-50 disabled:text-slate-600"
                  />
                </div>

                {quizResult === "idle" && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="submit"
                      disabled={!quizInput.trim()}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-[#0284C7] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-sky-700 disabled:opacity-40 cursor-pointer"
                    >
                      <span>Check Answer</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleRevealQuizAnswer}
                      className="inline-flex min-h-[38px] items-center rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 cursor-pointer"
                    >
                      Reveal Fix
                    </button>
                  </div>
                )}
              </form>

              {/* Result Feedback */}
              {quizResult !== "idle" && (
                <div
                  className={`rounded-xl border p-4 text-xs ${
                    quizResult === "correct"
                      ? "border-emerald-200 bg-emerald-50/70 text-emerald-950"
                      : quizResult === "incorrect"
                        ? "border-rose-200 bg-rose-50/70 text-rose-950"
                        : "border-slate-200 bg-slate-50 text-slate-900"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 font-semibold">
                        {quizResult === "correct" ? (
                          <>
                            <CheckCircle2 className="h-4 w-4 text-emerald-700" />
                            <span>Spot on — great correction!</span>
                          </>
                        ) : quizResult === "incorrect" ? (
                          <>
                            <AlertCircle className="h-4 w-4 text-rose-700" />
                            <span>Not quite — check the corrected version:</span>
                          </>
                        ) : (
                          <span>Corrected version:</span>
                        )}
                      </div>

                      <p className="font-display mt-1.5 text-sm font-medium text-slate-900">
                        “{currentQuizTurn.analysis.correctedSentence}”
                      </p>

                      {currentQuizTurn.analysis.naturalAlternative &&
                        currentQuizTurn.analysis.naturalAlternative !==
                          currentQuizTurn.analysis.correctedSentence && (
                          <p className="mt-1 text-slate-600">
                            <span className="font-medium text-slate-700">
                              Also natural:
                            </span>{" "}
                            “{currentQuizTurn.analysis.naturalAlternative}”
                          </p>
                        )}

                      {quizResult === "incorrect" &&
                        currentQuizTurn.analysis.mistakes[0]?.explanation && (
                          <p className="mt-1.5 leading-relaxed text-slate-700">
                            {currentQuizTurn.analysis.mistakes[0].explanation}
                          </p>
                        )}
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        onSpeakText(
                          currentQuizTurn.analysis!.correctedSentence,
                          `quiz-${currentQuizTurn.id}`
                        )
                      }
                      disabled={
                        speakingKey !== null &&
                        speakingKey !== `quiz-${currentQuizTurn.id}`
                      }
                      className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {speakingKey === `quiz-${currentQuizTurn.id}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
                      ) : (
                        <Volume2 className="h-3.5 w-3.5 text-sky-700" />
                      )}
                      <span>Hear</span>
                    </button>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {quizResult === "incorrect" && (
                      <button
                        type="button"
                        onClick={handleRetryQuizQuestion}
                        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-50 cursor-pointer"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        <span>Try Again</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={handleNextQuizQuestion}
                      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-[#0284C7] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-sky-700 cursor-pointer"
                    >
                      <span>
                        {quizIndex + 1 >= mistakeTurns.length
                          ? "Finish Quiz"
                          : "Next Question"}
                      </span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex-1 divide-y divide-slate-100 overflow-y-auto p-5 max-h-[680px]">
          {visibleTurns.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center text-center">
            <p className="text-sm font-medium text-slate-700">
              {userTurns.length === 0
                ? "Your grammar corrections will appear here"
                : "No turns match this filter"}
            </p>
            <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-slate-500">
              Start a live voice call, hold the mic button, or type a sentence to see instant grammar fixes and natural phrasing.
            </p>
          </div>
        ) : (
          visibleTurns.map((turn) => {
            const analysis = turn.analysis;
            const speakId = `corr-${turn.id}`;
            const isSpeakingThis = speakingKey === speakId;

            return (
              <article key={turn.id} className="py-4 first:pt-0 last:pb-0">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-1.5 text-slate-500">
                    <span className="font-mono-tabular font-medium text-slate-700">
                      Turn {String(turn.turnNumber).padStart(2, "0")}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{turn.timestamp}</span>
                  </div>

                  {turn.analyzing ? (
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-sky-700">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>Checking grammar...</span>
                    </span>
                  ) : analysis ? (
                    analysis.hasMistakes ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700">
                        <AlertCircle className="h-3.5 w-3.5" />
                        <span>
                          {analysis.mistakes.length}{" "}
                          {analysis.mistakes.length === 1 ? "Correction" : "Corrections"}
                        </span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Clean Grammar</span>
                      </span>
                    )
                  ) : null}
                </div>

                {/* User's original spoken text */}
                <p
                  className={`mt-2 text-sm leading-relaxed ${
                    analysis?.hasMistakes
                      ? "text-slate-500 line-through decoration-rose-400/70"
                      : "text-slate-800"
                  }`}
                >
                  “{turn.text}”
                </p>

                {analysis && (
                  <div className="mt-2.5 space-y-2.5">
                    {/* Corrected sentence */}
                    <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium text-emerald-800">
                            {analysis.hasMistakes ? "Corrected Version" : "Well Spoken"}
                          </div>
                          <p className="font-display mt-0.5 text-base font-medium leading-snug text-slate-900">
                            “{analysis.correctedSentence}”
                          </p>
                          {analysis.naturalAlternative &&
                            analysis.naturalAlternative !== analysis.correctedSentence && (
                              <p className="mt-1.5 text-xs text-slate-600">
                                <span className="font-medium text-slate-700">
                                  Even more natural:
                                </span>{" "}
                                “{analysis.naturalAlternative}”
                              </p>
                            )}
                        </div>

                        <div className="flex flex-col gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => onSpeakText(analysis.correctedSentence, speakId)}
                            disabled={speakingKey !== null && !isSpeakingThis}
                            title={`Hear ${PARTNERS[activePartner].name} pronounce the corrected sentence`}
                            className="inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            {isSpeakingThis ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
                            ) : (
                              <Volume2 className="h-3.5 w-3.5 text-sky-700" />
                            )}
                            <span>Hear Fix</span>
                          </button>

                          {analysis.hasMistakes && (
                            <button
                              type="button"
                              onClick={() => onPracticeSentence(analysis.correctedSentence)}
                              className="inline-flex min-h-[30px] items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <span>Practice This</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Individual mistake breakdown */}
                    {analysis.mistakes.length > 0 && (
                      <ul className="space-y-2">
                        {analysis.mistakes.map((mk, idx) => (
                          <li
                            key={`${turn.id}-mk-${idx}`}
                            className="rounded-lg border border-rose-200/70 bg-rose-50/40 px-3 py-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-rose-800">
                                {mk.category}
                              </span>
                              <span aria-hidden="true" className="text-slate-400">
                                ·
                              </span>
                              <span className="text-rose-700 line-through">
                                {mk.original}
                              </span>
                              <span aria-hidden="true" className="text-slate-400">
                                →
                              </span>
                              <span className="font-semibold text-emerald-800">
                                {mk.correction}
                              </span>
                            </div>
                            <p className="mt-1 leading-relaxed text-slate-600">
                              {mk.explanation}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}

                    {analysis.encouragement && (
                      <p className="text-xs text-slate-500">
                        Coach note: {analysis.encouragement}
                      </p>
                    )}
                  </div>
                )}
              </article>
            );
          })
        )}
        </div>
      )}
    </section>
  );
}
