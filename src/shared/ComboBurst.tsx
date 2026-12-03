import { DotLottieReact } from "@lottiefiles/dotlottie-react";
import type { DotLottie } from "@lottiefiles/dotlottie-web";
import { useEffect, useRef, useState } from "react";

/** Streak length (consecutive finished sets) at which each combo burst starts; the last holds. */
const COMBO_BURSTS: readonly { sets: number; src: string }[] = [
  { sets: 2, src: "/lotties/combo/combo-2x.json" },
  { sets: 3, src: "/lotties/combo/combo-3x.json" },
  { sets: 4, src: "/lotties/combo/combo-4x.json" },
];

/** Safety net so the burst always leaves, even if the "complete" event never fires. */
const COMBO_BURST_MAX_MS = 4000;

/** Matches `.combo-burst` max size. Without an explicit square buffer the player
 * falls back to 300×150 when it cannot measure the box and squashes the art. */
const COMBO_BURST_SIZE_PX = 360;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Lottie for a combo streak of `streak` finished sets in a row; null for streak 1. */
export function comboBurstSrc(streak: number): string | null {
  let best: { sets: number; src: string } | null = null;
  for (const burst of COMBO_BURSTS) {
    if (burst.sets <= streak && (best === null || burst.sets > best.sets)) best = burst;
  }
  return best?.src ?? null;
}

type ComboBurstProps = {
  src: string;
  onDone: () => void;
};

/** Plays a combo lottie once on top of the stage, then reports done so the caller can hide it. */
export function ComboBurst({ src, onDone }: ComboBurstProps) {
  const reducedMotion = prefersReducedMotion();
  const [player, setPlayer] = useState<DotLottie | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    if (reducedMotion) {
      onDoneRef.current();
      return;
    }
    const timer = window.setTimeout(() => onDoneRef.current(), COMBO_BURST_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [reducedMotion, src]);

  useEffect(() => {
    if (!player || reducedMotion) return;
    const onComplete = () => onDoneRef.current();
    player.addEventListener("complete", onComplete);
    return () => player.removeEventListener("complete", onComplete);
  }, [player, reducedMotion]);

  if (reducedMotion) return null;

  return (
    <div className="combo-burst" aria-hidden="true">
      <DotLottieReact
        src={src}
        autoplay
        loop={false}
        useFrameInterpolation={false}
        dotLottieRefCallback={setPlayer}
        width={COMBO_BURST_SIZE_PX}
        height={COMBO_BURST_SIZE_PX}
        style={{ width: "100%", height: "100%" }}
      />
    </div>
  );
}
