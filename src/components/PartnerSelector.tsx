import { useState } from "react";
import { Loader2, User, Volume2 } from "lucide-react";
import { PARTNERS } from "../constants/partners";
import { PartnerId } from "../types";

interface PartnerSelectorProps {
  selectedPartner: PartnerId;
  onSelectPartner: (partner: PartnerId) => void;
  onPreviewVoice: (partner: PartnerId) => void;
  previewingPartner: PartnerId | null;
  disabled?: boolean;
}

export function PartnerSelector({
  selectedPartner,
  onSelectPartner,
  onPreviewVoice,
  previewingPartner,
  disabled = false,
}: PartnerSelectorProps) {
  const [imgFailed, setImgFailed] = useState<Record<string, boolean>>({});
  const partnerList = [PARTNERS.billal, PARTNERS.sadia];

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      {partnerList.map((partner) => {
        const isSelected = selectedPartner === partner.id;
        const isPreviewing = previewingPartner === partner.id;

        return (
          <div
            key={partner.id}
            className={`group relative flex flex-col justify-between rounded-xl border bg-white p-4 transition-all duration-150 ${
              isSelected
                ? "border-sky-600 ring-2 ring-sky-600/15"
                : "border-slate-200 hover:border-slate-300"
            }`}
          >
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSelectPartner(partner.id)}
              className={`flex w-full items-start gap-3.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 ${
                disabled ? "cursor-not-allowed opacity-70" : "cursor-pointer"
              }`}
            >
              <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-slate-100">
                {!imgFailed[partner.id] ? (
                  <img
                    src={partner.avatarUrl}
                    alt={`${partner.name} — ${partner.genderLabel}`}
                    referrerPolicy="no-referrer"
                    onError={() =>
                      setImgFailed((prev) => ({ ...prev, [partner.id]: true }))
                    }
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-slate-100 text-slate-500">
                    <User className="h-6 w-6" />
                  </div>
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-display text-lg font-semibold text-slate-900">
                    {partner.name}
                  </span>
                  {isSelected && (
                    <span className="text-xs font-semibold text-sky-700 whitespace-nowrap shrink-0">
                      Active Partner
                    </span>
                  )}
                </div>

                <div className="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500 truncate">
                  <span className="whitespace-nowrap shrink-0">{partner.genderLabel}</span>
                  <span aria-hidden="true" className="shrink-0">·</span>
                  <span className="truncate">{partner.roleTitle}</span>
                </div>

                <p className="mt-2 text-xs leading-relaxed text-slate-600">
                  {partner.voiceDescription}
                </p>
              </div>
            </button>

            <div className="mt-3.5 flex items-center justify-between border-t border-slate-100 pt-3">
              <span className="text-xs text-slate-500">
                Voice profile · {partner.voiceName}
              </span>
              <button
                type="button"
                onClick={() => onPreviewVoice(partner.id)}
                disabled={previewingPartner !== null && !isPreviewing}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isPreviewing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
                    <span>Playing...</span>
                  </>
                ) : (
                  <>
                    <Volume2 className="h-3.5 w-3.5 text-slate-600" />
                    <span>Test Voice</span>
                  </>
                )}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
