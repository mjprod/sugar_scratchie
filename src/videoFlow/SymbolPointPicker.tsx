import { Button, Flex, Text } from "@radix-ui/themes";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  drawMeshLines,
  parseTrackedMesh,
  randomSymbolPoints,
  sampleMeshUvToWorld,
  sampleTrackedMesh,
  SYMBOL_POINT_COUNT,
  trackedWorldToUv,
  type SymbolPoint,
  type TrackedMesh,
  type Vec2,
} from "../meshGeometry";
import { api } from "../shared/api";

type SymbolPointsResponse = {
  points: SymbolPoint[];
  required: number;
  complete: boolean;
};

/** Subset of video-flow state returned by POST /symbol-points (approve). */
type SymbolPointsSaveResult = {
  steps: Record<string, { status?: string }>;
};

/** Live picker state for hosts that render their own tools (Leo). */
export type SymbolPickerMeta = {
  count: number;
  showMesh: boolean;
  showPoints: boolean;
  saving: boolean;
};

export type SymbolPointPickerHandle = {
  randomize: () => void;
  undo: () => void;
  clear: () => void;
  toggleMesh: () => void;
  togglePoints: () => void;
  /** Resolves true when the 12 points were saved. */
  save: () => Promise<boolean>;
};

type SymbolPointPickerProps = {
  cardId: string;
  foregroundVideo: string;
  meshJsonPath: string;
  onSaved: (flowState: SymbolPointsSaveResult) => void;
  onError: (message: string) => void;
  /** Stage only — no copy or buttons; the host drives it through the ref handle. */
  embedded?: boolean;
  onMeta?: (meta: SymbolPickerMeta) => void;
};

function canvasPointFromEvent(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): Vec2 | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: ((clientX - rect.left) / rect.width) * CANVAS_WIDTH,
    y: ((clientY - rect.top) / rect.height) * CANVAS_HEIGHT,
  };
}

export const SymbolPointPicker = forwardRef<SymbolPointPickerHandle, SymbolPointPickerProps>(
function SymbolPointPicker({
  cardId,
  foregroundVideo,
  meshJsonPath,
  onSaved,
  onError,
  embedded = false,
  onMeta,
}, ref) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const timeRef = useRef(0);
  const meshRef = useRef<TrackedMesh | null>(null);
  const [points, setPoints] = useState<SymbolPoint[]>([]);
  const [mesh, setMesh] = useState<TrackedMesh | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showMesh, setShowMesh] = useState(true);
  const [showPoints, setShowPoints] = useState(true);
  const [reloadToken, setReloadToken] = useState(0);
  const [meshTime, setMeshTime] = useState(0);

  // Hosts pass inline callbacks; keep them out of loadData's deps or every parent
  // render reloads the mesh and re-seeds (wiping cleared / hand-placed points).
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const loadData = useCallback(async () => {
    const onError = (message: string) => onErrorRef.current(message);
    setLoading(true);
    onError("");
    try {
      const [meshResponse, pointsResponse] = await Promise.all([
        fetch(meshJsonPath, { cache: "no-store" }),
        api<SymbolPointsResponse>(
          `/api/video-flow/${encodeURIComponent(cardId)}/symbol-points`,
        ),
      ]);
      if (!meshResponse.ok) {
        throw new Error(`Mesh not found (${meshResponse.status})`);
      }
      const meshData = parseTrackedMesh(await meshResponse.json());
      if (!meshData) {
        throw new Error("Invalid mesh JSON");
      }
      meshRef.current = meshData;
      setMesh(meshData);
      const refTime = meshData.frames[Math.floor(meshData.frames.length / 2)]?.t ?? 0;
      setMeshTime(refTime);
      // After mesh generation, seed 12 body suggestions if none are saved yet.
      if (pointsResponse.points.length === 0) {
        const sample = sampleTrackedMesh(meshData, refTime);
        const suggested = randomSymbolPoints(
          sample,
          SYMBOL_POINT_COUNT,
          meshData.garment,
        );
        setPoints(
          suggested.length === SYMBOL_POINT_COUNT
            ? suggested
            : pointsResponse.points,
        );
      } else {
        setPoints(pointsResponse.points);
      }
    } catch (caught) {
      meshRef.current = null;
      setMesh(null);
      setPoints([]);
      onError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [cardId, meshJsonPath]);

  useEffect(() => {
    void loadData();
  }, [loadData, reloadToken]);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const meshNow = meshRef.current;
    if (!canvas || !meshNow) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const sample = sampleTrackedMesh(meshNow, meshTime);
    ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    if (showMesh) {
      drawMeshLines(ctx, sample);
    }
    if (showPoints) {
      for (let index = 0; index < points.length; index += 1) {
        const point = points[index];
        const world = sampleMeshUvToWorld(sample, point.u, point.v);
        ctx.beginPath();
        ctx.arc(world.x, world.y, 14, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255, 217, 120, 0.9)";
        ctx.fill();
        ctx.strokeStyle = "rgba(20, 18, 16, 0.85)";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = "#141210";
        ctx.font = "bold 12px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(index + 1), world.x, world.y);
      }
    }
  }, [meshTime, points, showMesh, showPoints]);

  useEffect(() => {
    redraw();
  }, [redraw]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onTimeUpdate = () => {
      timeRef.current = video.currentTime;
      setMeshTime(video.currentTime);
    };
    video.addEventListener("timeupdate", onTimeUpdate);
    return () => video.removeEventListener("timeupdate", onTimeUpdate);
  }, [mesh]);

  // Swapping the clip (e.g. the swimwear peek) restarts it; resume at the same point so the mesh stays in step.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const resume = () => {
      video.currentTime = timeRef.current;
    };
    video.addEventListener("loadedmetadata", resume);
    return () => video.removeEventListener("loadedmetadata", resume);
  }, [foregroundVideo]);

  function handleCanvasClick(event: React.MouseEvent<HTMLCanvasElement>) {
    if (points.length >= SYMBOL_POINT_COUNT) return;
    const canvas = canvasRef.current;
    const meshNow = meshRef.current;
    if (!canvas || !meshNow) return;
    const world = canvasPointFromEvent(canvas, event.clientX, event.clientY);
    if (!world) return;
    const sample = sampleTrackedMesh(meshNow, meshTime);
    const uv = trackedWorldToUv(sample, world);
    if (!uv) return;
    setPoints((current) => [...current, { u: uv.x, v: uv.y }]);
  }

  function handleGenerateRandom() {
    const meshNow = meshRef.current;
    if (!meshNow) return;
    const sample = sampleTrackedMesh(meshNow, meshTime);
    const generated = randomSymbolPoints(
      sample,
      SYMBOL_POINT_COUNT,
      meshNow.garment,
    );
    if (generated.length !== SYMBOL_POINT_COUNT) {
      onError(
        "No body/garment cells to place points in — edit the garment mask first.",
      );
      return;
    }
    onError("");
    setPoints(generated);
  }

  async function handleSave(): Promise<boolean> {
    if (points.length !== SYMBOL_POINT_COUNT) {
      onError(`Place all ${SYMBOL_POINT_COUNT} points first (${points.length}/${SYMBOL_POINT_COUNT}).`);
      return false;
    }
    setSaving(true);
    onError("");
    try {
      const data = await api<SymbolPointsSaveResult>(
        `/api/video-flow/${encodeURIComponent(cardId)}/symbol-points`,
        {
          method: "POST",
          body: JSON.stringify({ points }),
        },
      );
      onSaved(data);
      return true;
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      setSaving(false);
    }
  }

  useImperativeHandle(ref, () => ({
    randomize: handleGenerateRandom,
    undo: () => setPoints((current) => current.slice(0, -1)),
    clear: () => setPoints([]),
    toggleMesh: () => setShowMesh((current) => !current),
    togglePoints: () => setShowPoints((current) => !current),
    save: handleSave,
  }));

  const onMetaRef = useRef(onMeta);
  onMetaRef.current = onMeta;
  useEffect(() => {
    onMetaRef.current?.({ count: points.length, showMesh, showPoints, saving });
  }, [points.length, showMesh, showPoints, saving]);

  const stage = (
    <div className="symbol-picker-stage">
      <video
        ref={videoRef}
        className="symbol-picker-video"
        src={foregroundVideo}
        muted
        playsInline
        loop
        autoPlay
      />
      <canvas
        ref={canvasRef}
        className="symbol-picker-canvas"
        width={CANVAS_WIDTH}
        height={CANVAS_HEIGHT}
        onClick={handleCanvasClick}
      />
    </div>
  );

  // Embedded hosts show load/mesh errors through onError; keep the stage mounted.
  if (embedded) return stage;

  if (loading) {
    return <Text size="2">Loading mesh…</Text>;
  }

  if (!mesh) {
    return (
      <Text size="2" color="red">
        Mesh unavailable — generate mesh first.
      </Text>
    );
  }

  return (
    <Flex direction="column" gap="3">
      <Text size="2" color="gray">
        {SYMBOL_POINT_COUNT} body suggestions are placed automatically after mesh generation
        (garment mask interior — not hair or mesh fringe). Regenerate, click to add by hand, then
        save. Coordinates stay in mesh UV space at runtime.
      </Text>

      {stage}

      <Flex gap="2" wrap="wrap">
        <Button type="button" onClick={handleGenerateRandom}>
          Generate random 12
        </Button>
        <Button type="button" variant="soft" onClick={() => setShowMesh((current) => !current)}>
          {showMesh ? "Hide mesh" : "Show mesh"}
        </Button>
        <Button type="button" variant="soft" onClick={() => setShowPoints((current) => !current)}>
          {showPoints ? "Hide points" : "Show points"}
        </Button>
        <Button type="button" variant="soft" onClick={() => setReloadToken((current) => current + 1)}>
          Reload mesh
        </Button>
        <Button
          type="button"
          variant="soft"
          disabled={points.length === 0}
          onClick={() => setPoints((current) => current.slice(0, -1))}
        >
          Clear last
        </Button>
        <Button
          type="button"
          variant="soft"
          color="red"
          disabled={points.length === 0}
          onClick={() => setPoints([])}
        >
          Clear all
        </Button>
      </Flex>

      <Flex align="center" justify="between" gap="3" wrap="wrap">
        <Text size="2" weight="medium">
          {points.length}/{SYMBOL_POINT_COUNT} points placed
        </Text>
        <Button
          type="button"
          disabled={points.length !== SYMBOL_POINT_COUNT || saving}
          onClick={() => void handleSave()}
        >
          {saving ? "Saving…" : "Save & continue"}
        </Button>
      </Flex>
    </Flex>
  );
});
