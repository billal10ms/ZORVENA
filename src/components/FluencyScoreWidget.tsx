import { Activity } from "lucide-react";
import { calculateFluencySummary, LiveFluencyStats } from "../utils/fluency";

interface FluencyScoreWidgetProps {
  stats: LiveFluencyStats;
  callActive: boolean;
}

export function FluencyScoreWidget({ stats, callActive }: FluencyScoreWidgetProps) {
  const summary = calculateFluencySummary(stats);

  const ratingColorClass =
    !summary.hasData
      ? "text-slate-500"
      : summary.score >= 85
        ? "text-emerald-700"
        : summary.score >= 65
          ? "text-sky-700"
          : "text-amber-700";

  const barFillClass =
    !summary.hasData
      ? "fill-slate-300"
      : summary.score >= 85
        ? "fill-emerald-600"
        : summary.score >= 65
          ? "fill-[#0284C7]"
          : "fill-amber-500";

  return (
    <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-slate-500" />
          <span className="text-xs font-semibold text-slate-900">
            Fluency Score
          </span>
          <span className="text-xs text-slate-500">
            · Pauses &amp; speech-to-filler ratio
          </span>
        </div>

        <div className="flex items-baseline gap-2 font-mono-tabular whitespace-nowrap">
          {summary.hasData ? (
            <>
              <span className="text-base font-semibold text-slate-900">
                {summary.score}
              </span>
              <span className="text-xs text-slate-400">/ 100</span>
              <span className={`text-xs font-medium ${ratingColorClass}`}>
                · {summary.ratingLabel}
              </span>
            </>
          ) : (
            <span className="text-xs text-slate-500">
              {callActive
                ? "Listening for first utterance..."
                : "Starts on your first live call utterance"}
            </span>
          )}
        </div>
      </div>

      {summary.hasData && (
        <>
          <div
            role="progressbar"
            aria-label="Live call fluency score"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={summary.score}
            className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200/80"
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
                width={Math.round(summary.score * 10)}
                className={`transition-all duration-500 ${barFillClass}`}
              />
            </svg>
          </div>

          <div className="mt-3 grid grid-cols-3 divide-x divide-slate-200 border-t border-slate-200/80 pt-2.5">
            <div className="pr-3">
              <div className="text-[11px] text-slate-500">Pauses</div>
              <div className="font-mono-tabular mt-0.5 text-sm font-semibold text-slate-900">
                {stats.totalPauses}
                <span className="ml-1 text-[11px] font-normal text-slate-500">
                  ({summary.avgPausesPerTurn}/turn)
                </span>
              </div>
            </div>

            <div className="px-3">
              <div className="text-[11px] text-slate-500">Speech / Filler</div>
              <div className="font-mono-tabular mt-0.5 text-sm font-semibold text-slate-900">
                {summary.cleanSpeechPct}% clean
                <span className="ml-1 text-[11px] font-normal text-slate-500">
                  ({summary.speechWords}:{stats.fillerCount})
                </span>
              </div>
            </div>

            <div className="pl-3">
              <div className="text-[11px] text-slate-500">Measured Speech</div>
              <div className="font-mono-tabular mt-0.5 text-sm font-semibold text-slate-900">
                {stats.totalWords}
                <span className="ml-1 text-[11px] font-normal text-slate-500">
                  words · {stats.turnCount} {stats.turnCount === 1 ? "turn" : "turns"}
                </span>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
