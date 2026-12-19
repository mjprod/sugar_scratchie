import { PHOTO_BODY_SYMBOL_COUNT } from "./matchGame";

export type StageCoachPhase = "hunt" | "sequence" | "hidden";

export function resolveStageCoachPhase(options: {
  active: boolean;
  found: number;
  total?: number;
  awaitingSequence?: boolean;
}): StageCoachPhase {
  const total = options.total ?? PHOTO_BODY_SYMBOL_COUNT;
  if (!options.active) return "hidden";
  if (options.found >= total) {
    return options.awaitingSequence ? "sequence" : "hidden";
  }
  return "hunt";
}

export function stageCoachLabel(
  phase: StageCoachPhase,
  found: number,
  total = PHOTO_BODY_SYMBOL_COUNT,
): string {
  if (phase === "sequence") return "Tap the same color";
  if (phase !== "hunt") return "";
  if (found <= 0) return "Match the symbols on her";
  return `${found} of ${total} found — keep scratching`;
}

type StageCoachHintProps = {
  phase: StageCoachPhase;
  found: number;
  total?: number;
};

/** On-stage coaching pill for the body-symbol hunt. */
export function StageCoachHint({
  phase,
  found,
  total = PHOTO_BODY_SYMBOL_COUNT,
}: StageCoachHintProps) {
  if (phase === "hidden") return null;
  const label = stageCoachLabel(phase, found, total);
  if (!label) return null;

  return (
    <p className={`stage-coach stage-coach--${phase}`} aria-live="polite">
      <span key={`${phase}-${found}`} className="stage-coach-label">
        {label}
      </span>
    </p>
  );
}
