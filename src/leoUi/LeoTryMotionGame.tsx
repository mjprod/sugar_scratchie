import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { WalletProvider } from "@/contexts/WalletContext";
import { ScratchPrototype } from "@/features/game/scratch/ScratchPrototype";
import scratchCss from "@/features/game/scratch/styles.css?inline";
import {
  getGameAudioPrefs,
  setGameAudioMuted,
} from "@/services/gameAudioPrefs";
import { DashboardAuthProvider } from "../dashGame/DashboardAuthProvider";
import "@/features/game/game.css";

/**
 * Leo "Try Motion Card": plays the card made in this flow (published
 * /cards/<id>/ clips + /mesh/<id>.json) through the lab skipToPlay path, so we
 * don't need a catalog entry or a URL handoff that would remount /leo-ui.
 */
export function LeoTryMotionGame({
  cardId,
  version,
  onReady,
  onClose,
  onAccept,
}: {
  cardId: string;
  /** Changes when the card is regenerated — keeps the browser from replaying stale clips. */
  version?: string | number;
  onReady?: () => void;
  /** X — dismiss try, stay on Game Created. */
  onClose?: () => void;
  /** Check — publish card and leave for Models. */
  onAccept?: () => void;
}) {
  const [cssReady, setCssReady] = useState(false);
  const labCard = useMemo(() => {
    const base = `/cards/${encodeURIComponent(cardId)}`;
    const bust = version ? `?v=${version}` : "";
    return {
      id: cardId,
      label: cardId,
      bottom: `${base}/background.mp4${bust}`,
      foreground: `${base}/foreground.mp4${bust}`,
      mesh: `${cardId}.json`,
      chromaKey: false,
      model_id: "leo-try",
    };
  }, [cardId, version]);

  useLayoutEffect(() => {
    document.documentElement.dataset.scratchGame = "1";
    return () => {
      delete document.documentElement.dataset.scratchGame;
    };
  }, []);

  // Force master mute for the try overlay; restore the prior pref on leave.
  useEffect(() => {
    const wasMuted = getGameAudioPrefs().muted;
    setGameAudioMuted(true);
    return () => {
      setGameAudioMuted(wasMuted);
    };
  }, []);

  useEffect(() => {
    const style = document.createElement("style");
    style.setAttribute("data-leo-try-scratch", "1");
    style.textContent = scratchCss;
    document.head.appendChild(style);
    setCssReady(true);
    return () => {
      style.remove();
    };
  }, []);

  if (!cssReady) return null;

  return (
    <div className="leo-ui__try-motion-game">
      <DashboardAuthProvider>
        <WalletProvider>
          <div className="app-shell app-shell--game">
            <div className="stage-game">
              <ScratchPrototype
                skipToPlay
                labCard={labCard}
                tryChrome
                onPlayReady={onReady}
                onLeave={onClose}
                onFinish={onAccept ?? onClose}
              />
            </div>
          </div>
        </WalletProvider>
      </DashboardAuthProvider>
    </div>
  );
}
