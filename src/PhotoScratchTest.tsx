import { DotLottieReact } from "@lottiefiles/dotlottie-react";
import type { DotLottie } from "@lottiefiles/dotlottie-web";
import { Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { GameSymbolIcon } from "./game/GameSymbolIcon";
import {
    isCountdownSoundUnlocked,
    unlockCountdownSound,
} from "./game/InitialCountdown";
import {
    resolveStageCoachPhase,
    StageCoachHint,
} from "./game/StageCoachHint";
import {
    beginPhotoPhase,
    finishPhotoHand,
    isGameModeUrl,
    loadGameSession,
    navigateTo,
    recordPhotoCardResult,
    type GameSession,
} from "./game/gameSession";
import {
    buildBodySymbols,
    buildTopSymbols,
    clearInProgressSequence,
    clickColorSequence,
    EMPTY_COLOR_SEQUENCE,
    loadSymbolTypes,
    lostColorSets,
    outcomeForColorSets,
    photoHuntSymbolCount,
    popEntireColorSet,
    SYMBOL_TYPE_COUNT,
    tripleBubbleColors,
    unclickColorSet,
    type ColorSequence,
    type MatchGameOutcome,
} from "./game/matchGame";
import {
    GarmentGLRenderer,
    MAX_PIXEL_RATIO,
    PRESENT_ZOOM,
    type ImageLayerCameras,
} from "./glRenderer";
import {
    CANVAS_HEIGHT,
    CANVAS_WIDTH,
    parseTrackedMesh,
    PHOTO_SYMBOL_POINT_COUNT,
    sampleMeshUvToWorld,
    sampleTrackedMesh,
    trackedWorldToUv,
    type TrackedMesh,
    type TrackedMeshSample,
    type Vec2,
} from "./meshGeometry";
import {
  buildBubbleSoundBank,
  comboSound,
  correctTapSound,
    EMPTY_BUBBLE_SOUND_BANK,
    fetchBubbleSounds,
    playBubbleSound,
    preloadBubbleSounds,
    wrongTapSound,
    type BubbleSoundBank,
} from "./shared/bubbleSounds";
import { ComboBurst, comboBurstSrc } from "./shared/ComboBurst";
import { fetchCatalogPhotoCards, type CatalogPhotoCard } from "./shared/catalog";
import { playThemeIntro, releaseMediaElement } from "./shared/media";
import type { BubbleSlotInfo } from "./shared/symbols";
import { fetchThemeCatalog } from "./shared/themes";
import { useDeviceParallax, type ParallaxState } from "./useDeviceParallax";

const BACK_LAYER_SRC = "/photo-scratch/background.jpg";
const MID_LAYER_SRC = "/photo-scratch/mid.png";
const FRONT_LAYER_SRC = "/photo-scratch/foreground.png";
const MESH_SRC = "/photo-scratch/mesh.json";
const THEME_POSTER_COVER_MS = 1600;

type PhotoScratchCardEntry = CatalogPhotoCard;

function readCardIdFromLocation(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("card")?.trim() || "";
}

async function fetchPhotoScratchIndex(): Promise<PhotoScratchCardEntry[]> {
  return fetchCatalogPhotoCards();
}

const SCRATCH_RADIUS = 0.045;
const MANUAL_SCRATCH_PATH_STEP = SCRATCH_RADIUS * 0.65 * CANVAS_HEIGHT;
const MANUAL_SCRATCH_MAX_POINTS = 40;
const AUTO_SCRATCH_STORAGE_KEY = "sugar-scratchie:auto-scratch";
const SOUND_STORAGE_KEY = "sugar-scratchie:sound";
const AUTO_SCRATCH_RADIUS = 0.092;
const AUTO_SCRATCH_DIAGONAL_LINES = 18;
const AUTO_SCRATCH_PATH_STEP_UV = AUTO_SCRATCH_RADIUS * 0.72;
const AUTO_SCRATCH_FILL_BATCH = 36;
const AUTO_SCRATCH_MAX_PER_FRAME = 32;
const FULL_REVEAL_MANUAL_THRESHOLD = 0.7;
/** Once this share of the garment is scratched, auto scratch clears the rest. */
const AUTO_FINISH_REVEAL_FRACTION = 0.9;
/** How long the round result stays up before the next card. */
const GAME_OUTCOME_DELAY_MS = 1500;
const FOREGROUND_CHROMA = false;
// Room bg needs extra overscan beyond PRESENT_ZOOM so tilt + finger parallax
// never reveals the stage letterboxing.
const PARALLAX_MAX_X = 22;
const PARALLAX_MAX_Y = 16;
// Opposite room drift while scratching — girl layers stay locked.
const PARALLAX_FINGER_MAX = 16;
const PARALLAX_FINGER_GAIN = 0.22;
const BG_OVERSCAN = Math.max(
  PRESENT_ZOOM,
  1 + (2 * (PARALLAX_MAX_X + PARALLAX_FINGER_MAX)) / CANVAS_WIDTH,
  1 + (2 * (PARALLAX_MAX_Y + PARALLAX_FINGER_MAX)) / CANVAS_HEIGHT,
);
// Idle “alive” sway for synced bikini + clothes before the first scratch.
// Soft motion after load — mostly up/down with a slight right drift.
const IDLE_SWAY_AMP_X = 2.8;
const IDLE_SWAY_AMP_Y = 5.5;
const IDLE_SWAY_PERIOD_MS = 4200;
const IDLE_SWAY_EASE = 0.04;
// Softly ease girl cam toward lock (center) / unlock — no hard snap.
const GIRL_CAM_EASE = 0.085;
// Room blur eases slower than the girl lock; keep blur subtle.
const BG_FX_EASE = 0.035;
const BG_BLUR_PX = 7;
const BG_BRIGHTNESS_DIM = 0.8;

type ScratchMark = { u: number; v: number; radius: number };

/** Skip GPU sample when the stroke is nowhere near the symbol. */
const SYMBOL_REVEAL_UV_RADIUS = 0.06;
/** Require the scratch map itself to be clear at the symbol UV — stops icons
 * floating over still-opaque clothing just because a stroke passed nearby. */
const SYMBOL_SCRATCH_REVEAL_THRESHOLD = 0.55;
/** Lottie backing store matches the CSS marker so the find-bounce doesn't
 * upscale a soft 42px canvas. */
const BODY_SYMBOL_ICON_PX = 44;
/** Played on a successful tap once that file is in the bubble set. */
const AFTER_CLICK_SLOT = "after_click";
/** Played on a tap that is not the color in play. */
const POP_ERROR_SLOT = "pop_error";
const POP_ERROR_MS = 900;
/** Bubbles bounce in one after another: delay per bubble, and how many steps before it stops growing. */
const BUBBLE_POP_STAGGER_MS = 45;
const BUBBLE_POP_STAGGER_MAX_STEPS = 8;
/** Square drawing buffer a bubble lottie uses when it cannot be measured (mid-bounce). */
const BUBBLE_CANVAS_FALLBACK_PX = 128;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function bubbleSlotSrc(
  slots: readonly BubbleSlotInfo[],
  slot: string,
): string | null {
  const found = slots.find((entry) => entry.slot === slot && entry.ready && entry.src);
  return found?.src ?? null;
}

function clamp(value: number, lo: number, hi: number) {
  return value < lo ? lo : value > hi ? hi : value;
}

type AutoScratchSettings = {
  enabled: boolean;
  speed: number;
};

const AUTO_SCRATCH_DEFAULTS: AutoScratchSettings = {
  enabled: false,
  speed: 58,
};

type GameResult = "win" | "lose";

function buildSessionSymbols(): number[] {
  return buildBodySymbols("photo");
}

/** True once enough is scratched for auto scratch to take over the last stretch. */
function hasReachedAutoFinish(revealedCount: number, sampleCount: number) {
  if (sampleCount === 0) return false;
  return revealedCount >= Math.ceil(sampleCount * AUTO_FINISH_REVEAL_FRACTION);
}

function isGarmentFullyRevealed(
  revealedCount: number,
  sampleCount: number,
  autoMode: boolean,
) {
  if (sampleCount === 0) return false;
  if (autoMode) return revealedCount >= sampleCount;
  return (
    revealedCount >= Math.ceil(sampleCount * FULL_REVEAL_MANUAL_THRESHOLD)
  );
}

/** asian_2_slot_01 → asian_2; bare ids pass through. */
function parentMotionCardId(entryId: string): string {
  const match = entryId.trim().match(/^(.*)_slot_\d+$/i);
  return match ? match[1] : entryId.trim();
}

function playlistForParent(
  cards: PhotoScratchCardEntry[],
  parentId: string,
): PhotoScratchCardEntry[] {
  const parent = parentId.trim();
  if (!parent) return [];
  const prefix = `${parent}_slot_`;
  return cards
    .filter((card) => card.id === parent || card.id.startsWith(prefix))
    .sort((a, b) =>
      a.id.localeCompare(b.id, undefined, { numeric: true, sensitivity: "base" }),
    );
}

function playlistForGameSession(
  cards: PhotoScratchCardEntry[],
  session: GameSession,
): PhotoScratchCardEntry[] {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const ordered: PhotoScratchCardEntry[] = [];
  for (const id of session.wonPhotoIds) {
    const card = byId.get(id);
    if (card) ordered.push(card);
  }
  return ordered;
}

function loadSoundEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = localStorage.getItem(SOUND_STORAGE_KEY);
    if (!raw) return true;
    const parsed = JSON.parse(raw) as { enabled?: boolean };
    return parsed.enabled ?? true;
  } catch {
    return true;
  }
}

function loadAutoScratchSettings(): AutoScratchSettings {
  if (typeof window === "undefined") return AUTO_SCRATCH_DEFAULTS;
  try {
    const raw = localStorage.getItem(AUTO_SCRATCH_STORAGE_KEY);
    if (!raw) return AUTO_SCRATCH_DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<AutoScratchSettings>;
    return {
      enabled: parsed.enabled ?? AUTO_SCRATCH_DEFAULTS.enabled,
      speed: clamp(
        Number(parsed.speed) || AUTO_SCRATCH_DEFAULTS.speed,
        1,
        120,
      ),
    };
  } catch {
    return AUTO_SCRATCH_DEFAULTS;
  }
}

function buildRevealSamples(mesh: TrackedMesh | null): Vec2[] {
  const samplesAcross = 13;
  const samplesDown = 18;
  const garment = mesh?.garment ?? null;
  const cols = mesh?.cols ?? 0;
  const rows = mesh?.rows ?? 0;
  const points: Vec2[] = [];

  for (let yIndex = 0; yIndex <= samplesDown; yIndex += 1) {
    for (let xIndex = 0; xIndex <= samplesAcross; xIndex += 1) {
      const u = xIndex / samplesAcross;
      const v = yIndex / samplesDown;
      if (garment && cols > 0 && rows > 0) {
        const col = Math.round(u * (cols - 1));
        const row = Math.round(v * (rows - 1));
        if (!garment[row * cols + col]) continue;
      }
      points.push({ x: u, y: v });
    }
  }

  return points;
}

function densifyScratchPath(points: Vec2[], maxStep: number): Vec2[] {
  if (points.length === 0) return [];
  const out: Vec2[] = [{ x: points[0].x, y: points[0].y }];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= maxStep) {
      out.push(b);
      continue;
    }
    const steps = Math.ceil(dist / maxStep);
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      out.push({ x: a.x + dx * t, y: a.y + dy * t });
    }
  }
  return out;
}

function isGarmentUv(mesh: TrackedMesh | null, u: number, v: number) {
  const garment = mesh?.garment ?? null;
  const cols = mesh?.cols ?? 0;
  const rows = mesh?.rows ?? 0;
  if (!garment || cols <= 0 || rows <= 0) return true;
  const col = Math.round(clamp(u, 0, 1) * (cols - 1));
  const row = Math.round(clamp(v, 0, 1) * (rows - 1));
  return Boolean(garment[row * cols + col]);
}

// Parallel ↙ strokes (u+v = const): top → bottom on each line; lines sweep top-left → bottom-right.
function buildAutoScratchPath(mesh: TrackedMesh | null): Vec2[] {
  const lineCount = AUTO_SCRATCH_DIAGONAL_LINES;
  const lines: { startU: number; startV: number; points: Vec2[] }[] = [];

  for (let i = 0; i <= lineCount; i += 1) {
    const s = (i / lineCount) * 2;
    let startU: number;
    let startV: number;
    let endU: number;
    let endV: number;
    if (s <= 1) {
      startU = s;
      startV = 0;
      endU = 0;
      endV = s;
    } else {
      const t = s - 1;
      startU = 1;
      startV = 1 - t;
      endU = 1 - t;
      endV = 1;
    }

    const span = Math.hypot(endU - startU, endV - startV);
    if (span < 1e-6) continue;

    const linePoints: Vec2[] = [];
    const stepsAlong = Math.max(
      2,
      Math.ceil(span / (AUTO_SCRATCH_PATH_STEP_UV * 1.8)),
    );
    for (let j = 0; j <= stepsAlong; j += 1) {
      const f = j / stepsAlong;
      const u = startU + (endU - startU) * f;
      const v = startV + (endV - startV) * f;
      if (!isGarmentUv(mesh, u, v)) continue;
      linePoints.push({ x: u, y: v });
    }
    if (linePoints.length === 0) continue;
    lines.push({
      startU: linePoints[0].x,
      startV: linePoints[0].y,
      points: linePoints,
    });
  }

  lines.sort((a, b) => {
    if (Math.abs(a.startV - b.startV) > 1e-4) return a.startV - b.startV;
    return a.startU - b.startU;
  });

  const sparse: Vec2[] = [];
  for (const line of lines) {
    sparse.push(...densifyScratchPath(line.points, AUTO_SCRATCH_PATH_STEP_UV));
  }
  return sparse;
}

function worldPointToStage(
  worldPoint: Vec2,
  canvas: HTMLCanvasElement,
  stage: HTMLElement,
  camera: { x: number; y: number },
): Vec2 {
  const canvasRect = canvas.getBoundingClientRect();
  const stageRect = stage.getBoundingClientRect();
  const refClipX = (worldPoint.x / CANVAS_WIDTH) * 2 - 1;
  const refClipY = 1 - (worldPoint.y / CANVAS_HEIGHT) * 2;
  const presentX =
    ((refClipX * PRESENT_ZOOM + camera.x + 1) / 2) * CANVAS_WIDTH;
  const presentY =
    ((1 - (refClipY * PRESENT_ZOOM + camera.y)) / 2) * CANVAS_HEIGHT;
  const clientX =
    canvasRect.left + (presentX / CANVAS_WIDTH) * canvasRect.width;
  const clientY =
    canvasRect.top + (presentY / CANVAS_HEIGHT) * canvasRect.height;
  return { x: clientX - stageRect.left, y: clientY - stageRect.top };
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load ${src}`));
    // Bust HTTP cache so rematched cutouts show up without a hard refresh war.
    const join = src.includes("?") ? "&" : "?";
    img.src = `${src}${join}t=${Date.now()}`;
  });
}

function workCardPreviewPath(cardId: string, file: string) {
  return `/api/files/preview?path=${encodeURIComponent(`.tmp/photo-flow/${cardId}/${file}`)}`;
}

async function loadWorkCardAssets(cardId: string) {
  const [back, mid, front, meshRes] = await Promise.all([
    loadImage(workCardPreviewPath(cardId, "background.png")),
    loadImage(workCardPreviewPath(cardId, "bikini.png")),
    loadImage(workCardPreviewPath(cardId, "clothes.png")),
    fetch(workCardPreviewPath(cardId, "mesh.json"), { cache: "no-store" }),
  ]);
  if (!meshRes.ok)
    throw new Error(`Work-folder mesh missing (${meshRes.status})`);
  const meshData = await meshRes.json();
  const mesh = parseTrackedMesh(meshData);
  if (!mesh) throw new Error(`Invalid work-folder mesh for ${cardId}`);
  return { back, mid, front, mesh, label: `${cardId} (unpublished preview)` };
}

async function loadSampleAssets() {
  const [back, mid, front, meshRes] = await Promise.all([
    loadImage(BACK_LAYER_SRC),
    loadImage(MID_LAYER_SRC),
    loadImage(FRONT_LAYER_SRC),
    fetch(MESH_SRC),
  ]);
  if (!meshRes.ok) throw new Error(`Failed to load mesh (${meshRes.status})`);
  const meshData = await meshRes.json();
  const mesh = parseTrackedMesh(meshData);
  if (!mesh) throw new Error("Invalid photo-scratch mesh.json");
  return { back, mid, front, mesh, label: "Sample assets" };
}

function resolvePublishedEntry(
  cards: PhotoScratchCardEntry[],
  cardId: string,
): PhotoScratchCardEntry | undefined {
  const exact = cards.find((card) => card.id === cardId);
  if (exact) return exact;
  // Motion-card id → first published photo-scratch slot (asian_2 → asian_2_slot_01).
  const prefix = `${cardId}_`;
  return cards.find((card) => card.id.startsWith(prefix));
}

async function loadCardAssets(cardId: string) {
  const cards = await fetchPhotoScratchIndex();
  const entry = resolvePublishedEntry(cards, cardId);
  if (!entry) throw new Error(`Photo card not found: ${cardId}`);
    const [back, mid, front, meshRes] = await Promise.all([
    loadImage(entry.background),
    loadImage(entry.bikini),
    loadImage(entry.clothes),
    fetch(`${entry.mesh}${entry.mesh.includes("?") ? "&" : "?"}t=${Date.now()}`, {
      cache: "no-store",
    }),
  ]);
  if (!meshRes.ok) throw new Error(`Failed to load mesh (${meshRes.status})`);
  const meshData = await meshRes.json();
  const mesh = parseTrackedMesh(meshData);
  if (!mesh) throw new Error(`Invalid mesh for card ${cardId}`);
  return { back, mid, front, mesh, label: entry.label };
}

async function loadCardAssetsWithFallback(cardId: string) {
  try {
    return await loadCardAssets(cardId);
  } catch (publishedError) {
    try {
      return await loadWorkCardAssets(cardId);
    } catch {
      throw publishedError;
    }
  }
}

function densifyStrokeSegment(
  from: Vec2,
  to: Vec2,
  maxStep: number,
  maxPoints: number,
): Vec2[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= maxStep) return [from, to];
  const steps = Math.ceil(dist / maxStep);
  const points: Vec2[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    points.push({ x: from.x + dx * t, y: from.y + dy * t });
  }
  if (points.length <= maxPoints) return points;
  const kept: Vec2[] = [points[0]];
  const lastIndex = points.length - 1;
  for (let i = 1; i < maxPoints - 1; i += 1) {
    const idx = Math.round((i / (maxPoints - 1)) * lastIndex);
    kept.push(points[idx]);
  }
  kept.push(points[lastIndex]);
  return kept;
}

function toGlSample(
  sample: TrackedMeshSample,
  garment: number[] | null = null,
) {
  return {
    cols: sample.cols,
    rows: sample.rows,
    uv: sample.uv,
    verts: sample.verts,
    vis: sample.vis,
    garment,
  };
}

function pxToClipX(px: number, cssWidth: number) {
  return clamp((px / cssWidth) * 2, -(PRESENT_ZOOM - 1), PRESENT_ZOOM - 1);
}

function pxToClipY(px: number, cssHeight: number) {
  return clamp((px / cssHeight) * 2, -(PRESENT_ZOOM - 1), PRESENT_ZOOM - 1);
}

function groupCamerasFromParallax(
  state: ParallaxState | null,
  cssWidth: number,
  cssHeight: number,
): ImageLayerCameras {
  const group = state?.group ?? { x: 0, y: 0 };
  const cam = {
    x: pxToClipX(group.x, cssWidth),
    y: pxToClipY(group.y, cssHeight),
  };
  return { back: cam, mid: cam, front: cam };
}

function motionStatusLabel(status: string) {
  switch (status) {
    case "active":
      return "motion active";
    case "pending":
      return "requesting…";
    case "denied":
      return "permission denied";
    case "insecure":
      return "needs HTTPS";
    case "unsupported":
      return "unsupported";
    default:
      return "idle";
  }
}

export function PhotoScratchTest() {
  const bgImageRef = useRef<HTMLImageElement>(null);
  const fgCanvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const introVideoElRef = useRef<HTMLVideoElement>(null);
  const fgRendererRef = useRef<GarmentGLRenderer | null>(null);
  const trackedMeshRef = useRef<TrackedMesh | null>(null);
  const trackedSampleRef = useRef<TrackedMeshSample | null>(null);
  const backImageRef = useRef<HTMLImageElement | null>(null);
  const midImageRef = useRef<HTMLImageElement | null>(null);
  const frontImageRef = useRef<HTMLImageElement | null>(null);
  const marksRef = useRef<ScratchMark[]>([]);
  const bodyMarkerRefs = useRef<(HTMLDivElement | null)[]>([]);
  const revealedPointsRef = useRef<boolean[]>(
    Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false),
  );
  const lastScratchWorldRef = useRef<Vec2 | null>(null);
  const isScratchingRef = useRef(false);
  const scratchStartedRef = useRef(false);
  const idleSwayRef = useRef<Vec2>({ x: 0, y: 0 });
  const girlCamRef = useRef<Vec2>({ x: 0, y: 0 });
  const bgBlurRef = useRef(0);
  const bgBrightnessRef = useRef(1);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const objectUrlsRef = useRef<string[]>([]);
  const revealSamplesRef = useRef<Vec2[]>([]);
  const revealedRef = useRef<boolean[]>([]);
  const revealedCountRef = useRef(0);
  /** The 90% hand-off to auto scratch happens once per round. */
  const autoFinishStartedRef = useRef(false);
  const autoPathRef = useRef<Vec2[]>([]);
  const autoPathIndexRef = useRef(0);
  const autoPathProgressRef = useRef(0);
  const lastFrameTimeRef = useRef(0);
  // Tap sounds: right taps climb the scale, wrong taps pick an ouch at random.
  const bubbleSoundBankRef = useRef<BubbleSoundBank>(EMPTY_BUBBLE_SOUND_BANK);
  const tapStepRef = useRef(0);
  /** Consecutive finished sets without a wrong tap — drives combo moan / burst. */
  const comboStreakRef = useRef(0);
  const lastRightSoundRef = useRef<string | null>(null);
  const lastWrongSoundRef = useRef<string | null>(null);
  const claimedRef = useRef(false);
  const gameResultPendingRef = useRef<GameResult | null>(null);
  const gameResultTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gameResultLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const tryResolveGameRef = useRef<() => void>(() => undefined);
  const advanceAfterScratchRef = useRef<() => void>(() => undefined);
  const completedCardIdsRef = useRef<string[]>([]);
  const applyScratchAtUvRef = useRef<
    (u: number, v: number, radius: number) => void
  >(() => {});
  const parallaxStateRef = useRef<ParallaxState | null>({
    fg: { x: 0, y: 0 },
    bg: { x: 0, y: 0 },
    group: { x: 0, y: 0 },
  });

  const parallax = useDeviceParallax({
    stageRef,
    stateOutRef: parallaxStateRef,
    maxX: PARALLAX_MAX_X,
    maxY: PARALLAX_MAX_Y,
    // Smaller rangeDeg = more travel per degree of tilt (compass feels livelier).
    rangeDeg: 12,
    bgGain: 1.15,
    fingerGain: PARALLAX_FINGER_GAIN,
    fingerMax: PARALLAX_FINGER_MAX,
    fingerMovesGroup: false,
    smooth: 0.12,
  });

  const [loadError, setLoadError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [showMesh, setShowMesh] = useState(false);
  const [scratchCount, setScratchCount] = useState(0);
  const [isScratching, setIsScratching] = useState(false);
  const [pageOrigin, setPageOrigin] = useState("");
  const [usingSample, setUsingSample] = useState(true);
  const [uploadLabel, setUploadLabel] = useState("Sample assets");
  const [backSrc, setBackSrc] = useState(BACK_LAYER_SRC);
  const [midSrc, setMidSrc] = useState(MID_LAYER_SRC);
  const [frontSrc, setFrontSrc] = useState(FRONT_LAYER_SRC);
  const [showLayerBg, setShowLayerBg] = useState(true);
  const [showLayerMid, setShowLayerMid] = useState(true);
  const [showLayerClothes, setShowLayerClothes] = useState(true);
  const showLayersRef = useRef({
    bg: true,
    mid: true,
    clothes: true,
  });
  showLayersRef.current = {
    bg: showLayerBg,
    mid: showLayerMid,
    clothes: showLayerClothes,
  };
  const [sessionSymbols, setSessionSymbols] =
    useState<number[]>(buildSessionSymbols);
  const sessionSymbolsRef = useRef(sessionSymbols);
  sessionSymbolsRef.current = sessionSymbols;
  const [topSymbols, setTopSymbols] = useState(() => buildTopSymbols("photo"));
  const topSymbolsRef = useRef(topSymbols);
  topSymbolsRef.current = topSymbols;
  const [matchBubbleColors, setMatchBubbleColors] = useState<ReadonlyMap<number, string>>(
    () => new Map(),
  );
  const matchBubbleColorsRef = useRef(matchBubbleColors);
  matchBubbleColorsRef.current = matchBubbleColors;
  const [colorSequence, setColorSequence] = useState<ColorSequence>(EMPTY_COLOR_SEQUENCE);
  const colorSequenceRef = useRef(colorSequence);
  colorSequenceRef.current = colorSequence;
  const [matchOutcome, setMatchOutcome] = useState<MatchGameOutcome | null>(
    null,
  );
  const matchOutcomeRef = useRef<MatchGameOutcome | null>(null);
  const [revealedSymbols, setRevealedSymbols] = useState(0);
  const [bodyRevealed, setBodyRevealed] = useState<boolean[]>(() =>
    Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false),
  );
  const [clickedBubbles, setClickedBubbles] = useState<boolean[]>(() =>
    Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false),
  );
  const clickedBubblesRef = useRef(clickedBubbles);
  clickedBubblesRef.current = clickedBubbles;
  /** Bubbles removed by a wrong tap. Their set can no longer finish. */
  const [poppedBubbles, setPoppedBubbles] = useState<boolean[]>(() =>
    Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false),
  );
  const poppedBubblesRef = useRef(poppedBubbles);
  poppedBubblesRef.current = poppedBubbles;
  const [popError, setPopError] = useState<{ index: number; token: number } | null>(null);
  const popErrorTimerRef = useRef<number | null>(null);
  const bubblePlayersRef = useRef(new Map<number, DotLottie>());
  // Combo lottie on top of the stage; `token` restarts it on back-to-back combos.
  const [comboBurst, setComboBurst] = useState<{ src: string; token: number } | null>(null);
  const [bodyFindHits, setBodyFindHits] = useState<boolean[]>(() =>
    Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false),
  );
  const bodyFindHitsRef = useRef(bodyFindHits);
  bodyFindHitsRef.current = bodyFindHits;
  const [hasBodySymbols, setHasBodySymbols] = useState(false);
  /** Points on the loaded mesh that this round actually hunts. 0 = no hunt. */
  const [huntTotal, setHuntTotal] = useState(0);
  const huntTotalRef = useRef(0);
  const [soundEnabled, setSoundEnabled] = useState(loadSoundEnabled);
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const [autoScratch, setAutoScratch] = useState<AutoScratchSettings>(
    loadAutoScratchSettings,
  );
  const autoScratchRef = useRef(autoScratch);
  autoScratchRef.current = autoScratch;
  const revealedSymbolsRef = useRef(0);
  revealedSymbolsRef.current = revealedSymbols;
  const hasBodySymbolsRef = useRef(false);
  hasBodySymbolsRef.current = hasBodySymbols;
  const [claimed, setClaimed] = useState(false);
  const [gameResult, setGameResult] = useState<GameResult | null>(null);
  const gameResultRef = useRef<GameResult | null>(null);
  gameResultRef.current = gameResult;
  const [gameResultLeaving, setGameResultLeaving] = useState(false);
  const [playlist, setPlaylist] = useState<PhotoScratchCardEntry[]>([]);
  const [selectedCardId, setSelectedCardId] = useState("");
  const [completedCardIds, setCompletedCardIds] = useState<string[]>([]);
  completedCardIdsRef.current = completedCardIds;
  const [introVideoUrl, setIntroVideoUrl] = useState("");
  const [introActive, setIntroActive] = useState(false);
  /** Starts muted for autoplay policy; may unmute after playThemeIntro succeeds. */
  const [introMuted, setIntroMuted] = useState(true);
  const introActiveRef = useRef(false);
  introActiveRef.current = introActive;
  /**
   * Cold refresh has no audio gesture — wait for Tap to play. Play/Continue
   * already called unlockCountdownSound(), so this starts true then.
   */
  const [entryReady, setEntryReady] = useState(
    () => !loadSoundEnabled() || isCountdownSoundUnlocked(),
  );
  const entryReadyRef = useRef(entryReady);
  entryReadyRef.current = entryReady;
  const pendingIntroEntryRef = useRef<{
    entry: PhotoScratchCardEntry | undefined;
  } | null>(null);
  const introShownForThemeRef = useRef(new Set<string>());
  const themePosterByIdRef = useRef(new Map<string, string>());
  const posterCoverTimerRef = useRef<number | null>(null);
  const playlistRef = useRef(playlist);
  playlistRef.current = playlist;
  const selectedCardIdRef = useRef(selectedCardId);
  selectedCardIdRef.current = selectedCardId;
  const [themeBubbles, setThemeBubbles] = useState<ReadonlyMap<string, BubbleSlotInfo[]>>(
    () => new Map(),
  );

  function trackObjectUrl(url: string) {
    objectUrlsRef.current.push(url);
    return url;
  }

  function revokeObjectUrls() {
    for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
    objectUrlsRef.current = [];
  }

  function loadImageFromFile(file: File): Promise<HTMLImageElement> {
    return loadImage(trackObjectUrl(URL.createObjectURL(file)));
  }

  function clearGameResultTimer() {
    if (gameResultTimerRef.current !== null) {
      window.clearTimeout(gameResultTimerRef.current);
      gameResultTimerRef.current = null;
    }
  }

  function photoHuntComplete(found: number) {
    const total = huntTotalRef.current;
    return total > 0 && found >= total;
  }

  function isBodyScratchLocked() {
    if (!entryReadyRef.current) return true;
    if (introActiveRef.current) return true;
    return false;
  }

  function onMatchEntryTap() {
    unlockCountdownSound();
    setEntryReady(true);
  }

  function clearPosterCoverTimer() {
    if (posterCoverTimerRef.current != null) {
      window.clearTimeout(posterCoverTimerRef.current);
      posterCoverTimerRef.current = null;
    }
  }

  function posterForEntry(entry: PhotoScratchCardEntry | undefined): string {
    const fromCard = entry?.poster?.trim() || "";
    if (fromCard) return fromCard;
    const themeId = entry?.theme_id?.trim() || "";
    if (!themeId) return "";
    return themePosterByIdRef.current.get(themeId) ?? "";
  }

  function armIntroForEntry(entry: PhotoScratchCardEntry | undefined) {
    if (!entryReadyRef.current) {
      pendingIntroEntryRef.current = { entry };
      return;
    }
    pendingIntroEntryRef.current = null;
    const themeId = entry?.theme_id?.trim() || "";
    if (!themeId || introShownForThemeRef.current.has(themeId)) return;
    const url = posterForEntry(entry);
    if (!url || revealedSymbolsRef.current > 0) {
      clearPosterCoverTimer();
      setIntroVideoUrl("");
      setIntroActive(false);
      introActiveRef.current = false;
      return;
    }
    introShownForThemeRef.current.add(themeId);
    setIntroVideoUrl(url);
    setIntroActive(true);
    introActiveRef.current = true;
    clearPosterCoverTimer();
    posterCoverTimerRef.current = window.setTimeout(() => {
      posterCoverTimerRef.current = null;
      dismissIntro();
    }, THEME_POSTER_COVER_MS);
  }

  function dismissIntro() {
    clearPosterCoverTimer();
    const intro = introVideoElRef.current;
    if (intro) {
      try {
        intro.pause();
      } catch {
        // ignore
      }
      releaseMediaElement(intro);
    }
    setIntroActive(false);
    introActiveRef.current = false;
  }

  function resetGameOutcome() {
    clearGameResultTimer();
    if (gameResultLeaveTimerRef.current !== null) {
      window.clearTimeout(gameResultLeaveTimerRef.current);
      gameResultLeaveTimerRef.current = null;
    }
    gameResultPendingRef.current = null;
    gameResultRef.current = null;
    matchOutcomeRef.current = null;
    setGameResult(null);
    setGameResultLeaving(false);
    setMatchOutcome(null);
  }

  function resetMatchRound() {
    const symbols = buildBodySymbols(
      "photo",
      huntTotalRef.current > 0
        ? huntTotalRef.current
        : PHOTO_SYMBOL_POINT_COUNT,
    );
    sessionSymbolsRef.current = symbols;
    setSessionSymbols(symbols);
    const colors = tripleBubbleColors(symbols);
    matchBubbleColorsRef.current = colors;
    setMatchBubbleColors(colors);
    colorSequenceRef.current = EMPTY_COLOR_SEQUENCE;
    setColorSequence(EMPTY_COLOR_SEQUENCE);
    if (popErrorTimerRef.current !== null) {
      window.clearTimeout(popErrorTimerRef.current);
      popErrorTimerRef.current = null;
    }
    setPopError(null);
    setComboBurst(null);
    const blankBubbles = Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false);
    clickedBubblesRef.current = blankBubbles;
    setClickedBubbles(blankBubbles);
    poppedBubblesRef.current = blankBubbles;
    setPoppedBubbles(blankBubbles);
    tapStepRef.current = 0;
    comboStreakRef.current = 0;
    lastRightSoundRef.current = null;
    lastWrongSoundRef.current = null;
    setTopSymbols(buildTopSymbols("photo"));
    setMatchOutcome(null);
  }

  function applyMesh(mesh: TrackedMesh) {
    trackedMeshRef.current = mesh;
    trackedSampleRef.current = sampleTrackedMesh(mesh, 0);
    revealedPointsRef.current = Array.from(
      { length: PHOTO_SYMBOL_POINT_COUNT },
      () => false,
    );
    revealSamplesRef.current = buildRevealSamples(mesh);
    revealedRef.current = new Array(revealSamplesRef.current.length).fill(
      false,
    );
    revealedCountRef.current = 0;
    autoFinishStartedRef.current = false;
    autoPathRef.current = buildAutoScratchPath(mesh);
    autoPathIndexRef.current = 0;
    autoPathProgressRef.current = 0;
    claimedRef.current = false;
    setClaimed(false);
    const huntCount = photoHuntSymbolCount(mesh.symbolPoints?.length ?? 0);
    huntTotalRef.current = huntCount;
    setHuntTotal(huntCount);
    hasBodySymbolsRef.current = huntCount > 0;
    resetGameOutcome();
    resetMatchRound();
    setRevealedSymbols(0);
    setBodyRevealed(Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false));
    setBodyFindHits(Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false));
    bodyFindHitsRef.current = Array.from(
      { length: PHOTO_SYMBOL_POINT_COUNT },
      () => false,
    );
    setHasBodySymbols(huntCount > 0);
    setAutoScratch((current) =>
      current.enabled ? { ...current, enabled: false } : current,
    );
  }

  async function applyLoadedAssets(assets: {
    back: HTMLImageElement;
    mid: HTMLImageElement;
    front: HTMLImageElement;
    mesh: TrackedMesh;
    label: string;
  }) {
    backImageRef.current = assets.back;
    midImageRef.current = assets.mid;
    frontImageRef.current = assets.front;
    applyMesh(assets.mesh);
    marksRef.current = [];
    lastScratchWorldRef.current = null;
    scratchStartedRef.current = false;
    fgRendererRef.current?.clearScratch();
    setScratchCount(0);
    setBackSrc(assets.back.src);
    setMidSrc(assets.mid.src);
    setFrontSrc(assets.front.src);
    setUploadLabel(assets.label);
    setReady(true);
    setLoadError(null);
  }

  async function loadAssetsFromSample() {
    revokeObjectUrls();
    const cardId = readCardIdFromLocation();

    if (isGameModeUrl()) {
      const existing = loadGameSession();
      if (
        existing &&
        (existing.phase === "photo_reveal" || existing.phase === "photo") &&
        existing.wonPhotoIds.length > 0
      ) {
        const session = beginPhotoPhase() ?? existing;
        const index = await fetchPhotoScratchIndex();
        const hand = playlistForGameSession(index, session);
        setPlaylist(hand);
        setCompletedCardIds(session.completedPhotoIds);
        completedCardIdsRef.current = session.completedPhotoIds;
        const remaining = hand.filter(
          (entry) => !session.completedPhotoIds.includes(entry.id),
        );
        const start =
          (cardId && remaining.find((entry) => entry.id === cardId)) ||
          remaining[0] ||
          hand[0];
        if (!start) {
          setLoadError("No won photocards left to play.");
          setReady(false);
          return;
        }
        setSelectedCardId(start.id);
        const url = new URL(window.location.href);
        url.searchParams.set("card", start.id);
        url.searchParams.set("game", "1");
        window.history.replaceState({}, "", url.toString());
        const assets = await loadCardAssets(start.id);
        setUsingSample(false);
        await applyLoadedAssets(assets);
        armIntroForEntry(start);
        return;
      }
    }

    if (!cardId) {
      const assets = await loadSampleAssets();
      setPlaylist([]);
      setSelectedCardId("");
      setCompletedCardIds([]);
      setUsingSample(true);
      await applyLoadedAssets(assets);
      armIntroForEntry(undefined);
      return;
    }

    const index = await fetchPhotoScratchIndex();
    const entry = resolvePublishedEntry(index, cardId);
    const parentId = parentMotionCardId(entry?.id ?? cardId);
    const siblings = playlistForParent(index, parentId);
    setPlaylist(siblings);
    setCompletedCardIds([]);

    if (entry) {
      setSelectedCardId(entry.id);
      const url = new URL(window.location.href);
      url.searchParams.set("card", entry.id);
      window.history.replaceState({}, "", url.toString());
      const assets = await loadCardAssets(entry.id);
      setUsingSample(false);
      await applyLoadedAssets(assets);
      armIntroForEntry(entry);
      return;
    }

    const assets = await loadCardAssetsWithFallback(cardId);
    setSelectedCardId(cardId);
    setUsingSample(false);
    await applyLoadedAssets(assets);
  }

  async function applyUploadedLayer(
    slot: "back" | "mid" | "front",
    file: File,
  ) {
    const img = await loadImageFromFile(file);
    if (slot === "back") {
      backImageRef.current = img;
      setBackSrc(img.src);
    }
    if (slot === "mid") {
      midImageRef.current = img;
      setMidSrc(img.src);
    }
    if (slot === "front") {
      frontImageRef.current = img;
      setFrontSrc(img.src);
    }
    if (!trackedMeshRef.current) {
      const meshRes = await fetch(MESH_SRC);
      if (!meshRes.ok)
        throw new Error(`Failed to load mesh (${meshRes.status})`);
      const mesh = parseTrackedMesh(await meshRes.json());
      if (!mesh) throw new Error("Invalid photo-scratch mesh.json");
      applyMesh(mesh);
    }
    setUsingSample(false);
    setUploadLabel(file.name);
    setReady(true);
    resetScratches();
    setLoadError(null);
  }

  async function applyFullPhoto(file: File) {
    revokeObjectUrls();
    const img = await loadImageFromFile(file);
    backImageRef.current = img;
    midImageRef.current = img;
    frontImageRef.current = img;
    setBackSrc(img.src);
    setMidSrc(img.src);
    setFrontSrc(img.src);
    if (!trackedMeshRef.current) {
      const meshRes = await fetch(MESH_SRC);
      if (!meshRes.ok)
        throw new Error(`Failed to load mesh (${meshRes.status})`);
      const mesh = parseTrackedMesh(await meshRes.json());
      if (!mesh) throw new Error("Invalid photo-scratch mesh.json");
      applyMesh(mesh);
    }
    setUsingSample(false);
    setUploadLabel(file.name);
    resetScratches();
    setReady(true);
    setLoadError(null);
  }

  useEffect(() => {
    setPageOrigin(window.location.origin);
  }, []);

  useEffect(() => {
    loadSymbolTypes().catch(() => undefined);
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.style.setProperty("--bg-base-scale", String(BG_OVERSCAN));
    stage.style.setProperty("--bg-base-x", "0px");
    stage.style.setProperty("--bg-base-y", "0px");
    stage.style.setProperty("--bg-blur", "0px");
    stage.style.setProperty("--bg-brightness", "1");
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function boot() {
      try {
        await loadAssetsFromSample();
        if (cancelled) return;
      } catch (error) {
        if (!cancelled) {
          setLoadError(
            error instanceof Error ? error.message : "Failed to load assets",
          );
        }
      }
    }

    void boot();
    return () => {
      cancelled = true;
      revokeObjectUrls();
    };
  }, []);

  useEffect(() => {
    const fgCanvas = fgCanvasRef.current;
    if (!fgCanvas || !ready) return;

    // Drop any prior renderer on this canvas before creating a new one.
    fgRendererRef.current?.dispose({ loseContext: false });
    fgRendererRef.current = null;

    let fgRenderer: GarmentGLRenderer;
    try {
      const pixelRatio = Math.min(
        MAX_PIXEL_RATIO,
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
      );
      fgRenderer = new GarmentGLRenderer(
        fgCanvas,
        CANVAS_WIDTH,
        CANVAS_HEIGHT,
        {
          alpha: true,
          preserveDrawingBuffer: true,
          pixelRatio,
        },
      );
      fgRendererRef.current = fgRenderer;
    } catch (error) {
      setLoadError(
        error instanceof Error ? error.message : "WebGL2 unavailable",
      );
      return;
    }

    let frameId = 0;
    lastFrameTimeRef.current = performance.now();
    const render = () => {
      const now = performance.now();
      const dt = Math.min(
        0.05,
        Math.max(0, (now - lastFrameTimeRef.current) / 1000),
      );
      lastFrameTimeRef.current = now;

      const sample = trackedSampleRef.current;
      const rect = fgCanvas.getBoundingClientRect();
      const cameras = groupCamerasFromParallax(
        parallaxStateRef.current,
        rect.width || CANVAS_WIDTH,
        rect.height || CANVAS_HEIGHT,
      );

      const autoSettings = autoScratchRef.current;
      const huntComplete =
        !hasBodySymbolsRef.current ||
        photoHuntComplete(revealedSymbolsRef.current);
      // Past 90% scratched, auto scratch may clear the rest even with symbols unfound.
      const autoMayRun =
        huntComplete ||
        (autoFinishStartedRef.current &&
          hasReachedAutoFinish(
            revealedCountRef.current,
            revealSamplesRef.current.length,
          ));
      if (
        autoSettings.enabled &&
        autoMayRun &&
        !isBodyScratchLocked() &&
        !introActiveRef.current &&
        sample &&
        gameResultPendingRef.current === null &&
        !claimedRef.current
      ) {
        const path = autoPathRef.current;
        if (path.length > 0 && autoPathIndexRef.current < path.length) {
          autoPathProgressRef.current += autoSettings.speed * dt;
          let scratched = 0;
          while (
            autoPathProgressRef.current >= 1 &&
            autoPathIndexRef.current < path.length &&
            scratched < AUTO_SCRATCH_MAX_PER_FRAME
          ) {
            autoPathProgressRef.current -= 1;
            const pt = path[autoPathIndexRef.current];
            applyScratchAtUvRef.current(pt.x, pt.y, AUTO_SCRATCH_RADIUS);
            autoPathIndexRef.current += 1;
            scratched += 1;
          }
        }

        const pathDone =
          path.length === 0 || autoPathIndexRef.current >= path.length;
        const sampleCount = revealSamplesRef.current.length;
        const garmentComplete =
          sampleCount > 0 && revealedCountRef.current >= sampleCount;
        if (!garmentComplete && sampleCount > 0 && pathDone) {
          const samples = revealSamplesRef.current;
          const revealed = revealedRef.current;
          let filled = 0;
          for (
            let i = 0;
            i < samples.length && filled < AUTO_SCRATCH_FILL_BATCH;
            i += 1
          ) {
            if (revealed[i]) continue;
            const pt = samples[i];
            applyScratchAtUvRef.current(pt.x, pt.y, AUTO_SCRATCH_RADIUS);
            filled += 1;
          }
        }
      }

      // Synced bikini + clothes idle sway (up/down + diagonal to the right).
      // Active whenever the finger is up — same gentle motion as after load.
      const phase = (now / IDLE_SWAY_PERIOD_MS) * Math.PI * 2;
      const wantIdle = !isScratchingRef.current;
      const wave = Math.sin(phase);
      // Same phase on X/Y → diagonal; bias X positive so the drift leans right.
      const targetIdleX = wantIdle
        ? wave * IDLE_SWAY_AMP_X + Math.abs(wave) * 1.2
        : 0;
      const targetIdleY = wantIdle ? wave * IDLE_SWAY_AMP_Y : 0;
      const idle = idleSwayRef.current;
      idle.x += (targetIdleX - idle.x) * IDLE_SWAY_EASE;
      idle.y += (targetIdleY - idle.y) * IDLE_SWAY_EASE;

      // Ease girl cam toward center while scratching; ease back to tilt/idle after.
      // Hard-locking to {0,0} felt like a dry snap to the middle.
      const scratching = isScratchingRef.current;
      const liveCam = {
        x: cameras.front.x + pxToClipX(idle.x, rect.width || CANVAS_WIDTH),
        y: cameras.front.y + pxToClipY(idle.y, rect.height || CANVAS_HEIGHT),
      };
      const targetCam = scratching ? { x: 0, y: 0 } : liveCam;
      const girlCam = girlCamRef.current;
      girlCam.x += (targetCam.x - girlCam.x) * GIRL_CAM_EASE;
      girlCam.y += (targetCam.y - girlCam.y) * GIRL_CAM_EASE;
      const groupCam = { x: girlCam.x, y: girlCam.y };

      // Ease room blur + brightness in/out with scratch.
      const blurTarget = scratching ? BG_BLUR_PX : 0;
      const brightnessTarget = scratching ? BG_BRIGHTNESS_DIM : 1;
      bgBlurRef.current += (blurTarget - bgBlurRef.current) * BG_FX_EASE;
      bgBrightnessRef.current +=
        (brightnessTarget - bgBrightnessRef.current) * BG_FX_EASE;
      if (stageRef.current) {
        stageRef.current.style.setProperty(
          "--bg-blur",
          `${bgBlurRef.current.toFixed(2)}px`,
        );
        stageRef.current.style.setProperty(
          "--bg-brightness",
          bgBrightnessRef.current.toFixed(3),
        );
      }

      const sampleCount = revealSamplesRef.current.length;
      const autoMode = autoScratchRef.current.enabled;
      const canClaim =
        !hasBodySymbolsRef.current ||
        photoHuntComplete(revealedSymbolsRef.current);
      const hideClothes =
        claimedRef.current ||
        (canClaim &&
          isGarmentFullyRevealed(
            revealedCountRef.current,
            sampleCount,
            autoMode,
          ));
      if (hideClothes && !claimedRef.current) {
        claimedRef.current = true;
        setClaimed(true);
        tryResolveGameRef.current();
      }

      const layers = showLayersRef.current;
      fgRenderer.renderPhotoForeground(
        layers.mid ? midImageRef.current : null,
        layers.clothes && !hideClothes ? frontImageRef.current : null,
        sample
          ? toGlSample(sample, trackedMeshRef.current?.garment ?? null)
          : null,
        showMesh,
        groupCam,
        FOREGROUND_CHROMA,
      );

      // Pin revealed Lottie symbols to their mesh-UV anchors.
      const bodyPoints = trackedMeshRef.current?.symbolPoints;
      const stage = stageRef.current;
      if (
        bodyPoints &&
        photoHuntSymbolCount(bodyPoints.length) > 0 &&
        sample &&
        stage
      ) {
        const frontCam = fgRenderer.getFrontPresentCamera();
        for (let index = 0; index < bodyPoints.length; index += 1) {
          const marker = bodyMarkerRefs.current[index];
          if (!marker) continue;
          const revealed = revealedPointsRef.current[index];
          const visible = Boolean(revealed);
          const world = sampleMeshUvToWorld(
            sample,
            bodyPoints[index].u,
            bodyPoints[index].v,
          );
          const stagePos = worldPointToStage(world, fgCanvas, stage, frontCam);
          marker.style.display = visible ? "flex" : "none";
          if (visible) {
            marker.style.transform = `translate(${stagePos.x}px, ${stagePos.y}px)`;
          }
          marker.classList.toggle("is-revealed", visible);
        }
      }
      frameId = requestAnimationFrame(render);
    };
    frameId = requestAnimationFrame(render);

    return () => {
      cancelAnimationFrame(frameId);
      // Same canvas may remount a renderer when showMesh toggles — don't loseContext.
      fgRendererRef.current?.dispose({ loseContext: false });
      fgRendererRef.current = null;
    };
  }, [ready, showMesh]);

  useEffect(() => {
    const fgCanvas = fgCanvasRef.current;
    if (!fgCanvas || !ready) return;

    const blockTouchScroll = (event: TouchEvent) => {
      if (event.cancelable) event.preventDefault();
    };
    fgCanvas.addEventListener("touchstart", blockTouchScroll, {
      passive: false,
    });
    fgCanvas.addEventListener("touchmove", blockTouchScroll, {
      passive: false,
    });

    return () => {
      fgCanvas.removeEventListener("touchstart", blockTouchScroll);
      fgCanvas.removeEventListener("touchmove", blockTouchScroll);
    };
  }, [ready]);

  function getCanvasPoint(clientX: number, clientY: number): Vec2 | null {
    const canvas = fgCanvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const presentX = ((clientX - rect.left) / rect.width) * CANVAS_WIDTH;
    const presentY = ((clientY - rect.top) / rect.height) * CANVAS_HEIGHT;
    const frontCam = fgRendererRef.current?.getFrontPresentCamera() ?? {
      x: 0,
      y: 0,
    };
    const refClipX =
      ((presentX / CANVAS_WIDTH) * 2 - 1 - frontCam.x) / PRESENT_ZOOM;
    const refClipY =
      (1 - (presentY / CANVAS_HEIGHT) * 2 - frontCam.y) / PRESENT_ZOOM;
    return {
      x: ((refClipX + 1) / 2) * CANVAS_WIDTH,
      y: ((1 - refClipY) / 2) * CANVAS_HEIGHT,
    };
  }

  function applyScratchAtUv(u: number, v: number, radius: number) {
    if (gameResultPendingRef.current !== null || claimedRef.current) return;
    if (isBodyScratchLocked()) {
      return;
    }

    marksRef.current = [...marksRef.current, { u, v, radius }].slice(-180);
    fgRendererRef.current?.paintScratch(u, v, radius);
    setScratchCount(marksRef.current.length);

    const samples = revealSamplesRef.current;
    const revealed = revealedRef.current;
    for (let i = 0; i < samples.length; i += 1) {
      if (revealed[i]) continue;
      const distance = Math.hypot(
        (u - samples[i].x) / radius,
        (v - samples[i].y) / radius,
      );
      if (distance <= 1) {
        revealed[i] = true;
        revealedCountRef.current += 1;
      }
    }

    if (
      !autoFinishStartedRef.current &&
      hasReachedAutoFinish(revealedCountRef.current, samples.length)
    ) {
      autoFinishStartedRef.current = true;
      beginFinishAutoScratch();
    }

    const bodyPoints = trackedMeshRef.current?.symbolPoints;
    if (bodyPoints && photoHuntSymbolCount(bodyPoints.length) > 0) {
      const newlyRevealed: number[] = [];
      const revealedBefore = revealedPointsRef.current.slice();
      const renderer = fgRendererRef.current;
      for (let index = 0; index < bodyPoints.length; index += 1) {
        if (revealedPointsRef.current[index]) continue;
        const distance = Math.hypot(
          u - bodyPoints[index].u,
          v - bodyPoints[index].v,
        );
        if (distance > SYMBOL_REVEAL_UV_RADIUS) continue;
        // Must have actually punched the clothing at this UV — proximity alone
        // used to pop icons on top of still-blue foil.
        if (
          !renderer ||
          renderer.scratchAmountAt(bodyPoints[index].u, bodyPoints[index].v) <
            SYMBOL_SCRATCH_REVEAL_THRESHOLD
        ) {
          continue;
        }
        revealedPointsRef.current[index] = true;
        newlyRevealed.push(index);
      }
      if (newlyRevealed.length > 0) {
        const nextSymbolCount = revealedPointsRef.current.filter(Boolean).length;
        revealedSymbolsRef.current = nextSymbolCount;
        setRevealedSymbols(nextSymbolCount);
        setBodyRevealed(revealedPointsRef.current.slice());
        if (nextSymbolCount >= bodyPoints.length) {
          beginFinishAutoScratch();
        }
      }
    }

    const canClaim =
      !hasBodySymbolsRef.current ||
      photoHuntComplete(revealedSymbolsRef.current);
    if (
      canClaim &&
      isGarmentFullyRevealed(
        revealedCountRef.current,
        samples.length,
        autoScratchRef.current.enabled,
      )
    ) {
      if (!claimedRef.current) {
        claimedRef.current = true;
        setClaimed(true);
      }
      tryResolveGameRef.current();
    }
  }
  applyScratchAtUvRef.current = applyScratchAtUv;

  function addScratch(clientX: number, clientY: number) {
    const point = getCanvasPoint(clientX, clientY);
    const sample = trackedSampleRef.current;
    if (!point || !sample) return;

    const last = lastScratchWorldRef.current;
    const strokePoints =
      last !== null
        ? densifyStrokeSegment(
            last,
            point,
            MANUAL_SCRATCH_PATH_STEP,
            MANUAL_SCRATCH_MAX_POINTS,
          )
        : [point];

    let applied = false;
    for (const strokePoint of strokePoints) {
      const uv = trackedWorldToUv(sample, strokePoint);
      if (!uv) continue;
      applyScratchAtUv(uv.x, uv.y, SCRATCH_RADIUS);
      applied = true;
    }
    if (applied) lastScratchWorldRef.current = point;
  }

  function updateSoundEnabled(enabled: boolean) {
    if (enabled) unlockCountdownSound();
    setSoundEnabled(enabled);
  }

  function updateAutoScratch(patch: Partial<AutoScratchSettings>) {
    if (
      patch.enabled &&
      (isBodyScratchLocked() ||
        (hasBodySymbolsRef.current &&
          !photoHuntComplete(revealedSymbolsRef.current)))
    ) {
      return;
    }
    setAutoScratch((current) => ({ ...current, ...patch }));
  }

  function beginFinishAutoScratch() {
    // Already running (user toggle, or the 90% trigger fired first): keep the
    // current path position so the reveal continues instead of restarting.
    if (!autoScratchRef.current.enabled) {
      autoPathIndexRef.current = 0;
      autoPathProgressRef.current = 0;
    }
    autoScratchRef.current = { ...autoScratchRef.current, enabled: true };
    setAutoScratch((current) =>
      current.enabled ? current : { ...current, enabled: true },
    );
  }

  function tryResolveGame() {
    if (gameResultPendingRef.current !== null) return;
    const sampleCount = revealSamplesRef.current.length;
    if (
      !isGarmentFullyRevealed(
        revealedCountRef.current,
        sampleCount,
        autoScratchRef.current.enabled,
      )
    ) {
      return;
    }
    if (
      hasBodySymbolsRef.current &&
      !photoHuntComplete(revealedSymbolsRef.current)
    ) {
      return;
    }
    if (gameResultPendingRef.current !== null) return;
    let outcome: GameResult;
    let match: MatchGameOutcome | null = null;
    if (hasBodySymbolsRef.current) {
      const sets = matchBubbleColorsRef.current.size;
      const done = colorSequenceRef.current.done.length;
      const lost = lostColorSets(
        sessionSymbolsRef.current,
        matchBubbleColorsRef.current,
        poppedBubblesRef.current,
        colorSequenceRef.current.done,
      ).size;
      if (sets > 0 && done + lost < sets) return;
      match = outcomeForColorSets(done);
      outcome = match.result;
    } else {
      const LEGACY_WIN_MATCH_COUNT = 3;
      const counts = new Array(SYMBOL_TYPE_COUNT).fill(0);
      outcome = "lose";
      for (const id of sessionSymbolsRef.current) {
        counts[id] += 1;
        if (counts[id] >= LEGACY_WIN_MATCH_COUNT) {
          outcome = "win";
          break;
        }
      }
    }
    gameResultPendingRef.current = outcome;
    matchOutcomeRef.current = match;
    gameResultRef.current = outcome;
    setMatchOutcome(match);
    setAutoScratch((current) =>
      current.enabled ? { ...current, enabled: false } : current,
    );
    clearGameResultTimer();
    gameResultTimerRef.current = window.setTimeout(() => {
      gameResultTimerRef.current = null;
      advanceAfterScratchRef.current();
    }, GAME_OUTCOME_DELAY_MS);
  }
  tryResolveGameRef.current = tryResolveGame;

  function advanceAfterScratch() {
    const finishedId = selectedCardId;
    if (!finishedId) {
      resetScratches();
      return;
    }

    const inGame = isGameModeUrl() && loadGameSession()?.phase === "photo";
    const match = matchOutcomeRef.current ?? matchOutcome;
    const result =
      gameResultPendingRef.current ?? gameResultRef.current ?? gameResult;
    let diamonds = 0;
    if (match) {
      diamonds = match.prize;
    } else if (result === "win") {
      diamonds = 1;
    }
    if (inGame) {
      recordPhotoCardResult(finishedId, diamonds);
    }

    if (!completedCardIdsRef.current.includes(finishedId)) {
      const nextCompleted = [...completedCardIdsRef.current, finishedId];
      completedCardIdsRef.current = nextCompleted;
      setCompletedCardIds(nextCompleted);
    }
    const done = completedCardIdsRef.current;
    const nextCard = playlist.find(
      (entry) => entry.id !== finishedId && !done.includes(entry.id),
    );
    resetGameOutcome();
    claimedRef.current = false;
    setClaimed(false);
    if (!nextCard) {
      setSelectedCardId("");
      if (inGame) {
        finishPhotoHand();
        navigateTo("/game");
      }
      return;
    }
    setSelectedCardId(nextCard.id);
    const url = new URL(window.location.href);
    url.searchParams.set("card", nextCard.id);
    if (inGame) url.searchParams.set("game", "1");
    window.history.replaceState({}, "", url.toString());
    void loadCardAssets(nextCard.id)
      .then((assets) => {
        revokeObjectUrls();
        return applyLoadedAssets(assets);
      })
      .then(() => {
        armIntroForEntry(nextCard);
      })
      .catch((error) => {
        setLoadError(
          error instanceof Error ? error.message : "Failed to load next card",
        );
      });
  }
  advanceAfterScratchRef.current = advanceAfterScratch;

  function resetScratches() {
    marksRef.current = [];
    lastScratchWorldRef.current = null;
    scratchStartedRef.current = false;
    idleSwayRef.current = { x: 0, y: 0 };
    fgRendererRef.current?.clearScratch();
    setScratchCount(0);
    revealedPointsRef.current = Array.from(
      { length: PHOTO_SYMBOL_POINT_COUNT },
      () => false,
    );
    revealedRef.current = new Array(revealSamplesRef.current.length).fill(
      false,
    );
    revealedCountRef.current = 0;
    autoFinishStartedRef.current = false;
    autoPathIndexRef.current = 0;
    autoPathProgressRef.current = 0;
    claimedRef.current = false;
    setClaimed(false);
    resetGameOutcome();
    resetMatchRound();
    setRevealedSymbols(0);
    setBodyRevealed(Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false));
    setBodyFindHits(Array.from({ length: PHOTO_SYMBOL_POINT_COUNT }, () => false));
    bodyFindHitsRef.current = Array.from(
      { length: PHOTO_SYMBOL_POINT_COUNT },
      () => false,
    );
    setAutoScratch((current) => ({ ...current, enabled: false }));
  }

  useEffect(() => () => {
    clearGameResultTimer();
    if (posterCoverTimerRef.current != null) {
      window.clearTimeout(posterCoverTimerRef.current);
    }
    if (popErrorTimerRef.current !== null) window.clearTimeout(popErrorTimerRef.current);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchBubbleSounds()
      .then((sounds) => {
        if (cancelled) return;
        const bank = buildBubbleSoundBank(sounds);
        bubbleSoundBankRef.current = bank;
        preloadBubbleSounds(bank);
      })
      .catch(() => {
        // If the tap-sound catalog is unavailable, taps stay silent (no synthesized fallback).
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchThemeCatalog()
      .then((catalog) => {
        if (cancelled) return;
        const next = new Map<string, BubbleSlotInfo[]>();
        const posters = new Map<string, string>();
        for (const theme of catalog.themes) {
          if (theme.id && theme.bubbles?.length) next.set(theme.id, theme.bubbles);
          const poster = theme.poster?.trim();
          if (theme.id && poster) posters.set(theme.id, poster);
        }
        themePosterByIdRef.current = posters;
        setThemeBubbles(next);
        const current = playlistRef.current.find(
          (item) => item.id === selectedCardIdRef.current,
        );
        if (current) armIntroForEntry(current);
      })
      .catch(() => {
        // A missing catalog still lets the round play; finds fall back to the symbol icon.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!entryReady) return;
    const pending = pendingIntroEntryRef.current;
    if (!pending) return;
    pendingIntroEntryRef.current = null;
    armIntroForEntry(pending.entry);
  }, [entryReady]);

  // Android/iOS block unmuted autoplay after refresh or async mount — kick
  // playback with a muted fallback so the intro still runs.
  useEffect(() => {
    if (!introActive || !introVideoUrl) {
      setIntroMuted(true);
      return;
    }
    const video = introVideoElRef.current;
    if (!video) return;
    let cancelled = false;
    void playThemeIntro(video, soundEnabled).then((result) => {
      if (cancelled) return;
      if (!result.playing) {
        dismissIntro();
        return;
      }
      setIntroMuted(result.muted);
    });
    const safetyId = window.setTimeout(() => {
      if (!cancelled && introActiveRef.current) dismissIntro();
    }, 20_000);
    return () => {
      cancelled = true;
      window.clearTimeout(safetyId);
    };
  }, [introActive, introVideoUrl, soundEnabled]);

  useEffect(() => {
    try {
      localStorage.setItem(
        SOUND_STORAGE_KEY,
        JSON.stringify({ enabled: soundEnabled }),
      );
    } catch {
      // Ignore storage write failures (e.g. private mode / quota).
    }
  }, [soundEnabled]);

  useEffect(() => {
    try {
      localStorage.setItem(
        AUTO_SCRATCH_STORAGE_KEY,
        JSON.stringify(autoScratch),
      );
    } catch {
      // Ignore storage write failures (e.g. private mode / quota).
    }
  }, [autoScratch]);

  async function enableMotion() {
    const ok = await parallax.requestPermission();
    if (!ok) {
      if (parallax.isInsecure) {
        setLoadError(
          "Open https:// on your phone (not http://) and accept the certificate warning.",
        );
      } else if (parallax.isDenied) {
        setLoadError(
          "Motion permission denied — allow Motion & Orientation in Safari settings.",
        );
      } else {
        setLoadError("Could not enable motion sensors.");
      }
      return;
    }
    setLoadError(null);
  }

  function trackFingerParallax(clientX: number, clientY: number) {
    const last = lastPointerRef.current;
    lastPointerRef.current = { x: clientX, y: clientY };
    if (!last) return;
    parallax.addFingerDelta(clientX - last.x, clientY - last.y);
  }

  function onPointerDown(clientX: number, clientY: number) {
    if (introActiveRef.current) return;
    if (isBodyScratchLocked()) {
      return;
    }
    isScratchingRef.current = true;
    scratchStartedRef.current = true;
    setIsScratching(true);
    lastScratchWorldRef.current = null;
    lastPointerRef.current = { x: clientX, y: clientY };
    addScratch(clientX, clientY);
  }

  function onPointerMove(clientX: number, clientY: number) {
    trackFingerParallax(clientX, clientY);
    if (!isScratchingRef.current) return;
    addScratch(clientX, clientY);
  }

  function onPointerUp() {
    isScratchingRef.current = false;
    setIsScratching(false);
    lastScratchWorldRef.current = null;
    lastPointerRef.current = null;
    parallax.releaseFinger();
  }

  function showPopError(index: number) {
    if (popErrorTimerRef.current !== null) {
      window.clearTimeout(popErrorTimerRef.current);
    }
    setPopError((current) => ({ index, token: (current?.token ?? 0) + 1 }));
    popErrorTimerRef.current = window.setTimeout(() => {
      popErrorTimerRef.current = null;
      setPopError((current) => (current?.index === index ? null : current));
    }, POP_ERROR_MS);
  }

  function playWrongTapSound() {
    if (!soundEnabledRef.current) return;
    const src = wrongTapSound(bubbleSoundBankRef.current, lastWrongSoundRef.current);
    if (!src) {
      refreshBubbleSoundBank();
      return;
    }
    lastWrongSoundRef.current = src;
    playBubbleSound(src);
  }

  /** Loads the tap-sound catalog. Taps never fall back to the old synthesized ding. */
  function refreshBubbleSoundBank() {
    void fetchBubbleSounds()
      .then((sounds) => {
        const bank = buildBubbleSoundBank(sounds);
        bubbleSoundBankRef.current = bank;
        preloadBubbleSounds(bank);
      })
      .catch(() => undefined);
  }

  /** Next note up the scale. */
  function playRightTapSound() {
    tapStepRef.current += 1;
    if (!soundEnabledRef.current) return;
    const src = correctTapSound(
      bubbleSoundBankRef.current,
      tapStepRef.current,
      lastRightSoundRef.current,
    );
    if (!src) {
      refreshBubbleSoundBank();
      return;
    }
    lastRightSoundRef.current = src;
    playBubbleSound(src);
  }

  /**
   * Wrong color while a same-color set is in play (or tapping a lost set):
   * - First miss: one error pop + ouch, combo streak restarts, in-progress taps clear.
   * - Leftover bubbles of that lost color: remove silently (no second error).
   */
  function penalizeWrongTap(index: number, typeId: number) {
    const body = sessionSymbolsRef.current;
    const sequence = colorSequenceRef.current;
    const alreadyLost = lostColorSets(
      body,
      matchBubbleColorsRef.current,
      poppedBubblesRef.current,
      sequence.done,
    ).has(typeId);

    if (alreadyLost) {
      const popped = poppedBubblesRef.current.slice();
      popped[index] = true;
      poppedBubblesRef.current = popped;
      setPoppedBubbles(popped);
      tryResolveGameRef.current();
      return;
    }

    const popped = popEntireColorSet(body, poppedBubblesRef.current, typeId);
    poppedBubblesRef.current = popped;
    setPoppedBubbles(popped);

    if (
      sequence.typeId !== null &&
      sequence.typeId !== typeId &&
      !sequence.done.includes(sequence.typeId)
    ) {
      const clicked = unclickColorSet(
        body,
        clickedBubblesRef.current,
        sequence.typeId,
      );
      clickedBubblesRef.current = clicked;
      setClickedBubbles(clicked);
    }

    const cleared = clearInProgressSequence(sequence);
    colorSequenceRef.current = cleared;
    setColorSequence(cleared);

    showPopError(index);
    playWrongTapSound();
    comboStreakRef.current = 0;
    tryResolveGameRef.current();
  }

  /** Plays on top of the last tap of a set: streak 2 = combo, 3 = nice, 4+ = ultra. */
  function playComboSoundForSet(streak: number) {
    const burstSrc = comboBurstSrc(streak);
    // The full-stage burst is motion. The note still plays.
    if (burstSrc && !prefersReducedMotion()) {
      setComboBurst((current) => ({ src: burstSrc, token: (current?.token ?? 0) + 1 }));
    }
    if (!soundEnabledRef.current) return;
    const src = comboSound(bubbleSoundBankRef.current, streak);
    if (src) playBubbleSound(src);
  }

  function onBubbleClick(index: number) {
    if (clickedBubblesRef.current[index] || poppedBubblesRef.current[index]) return;
    const body = sessionSymbolsRef.current;
    const typeId = body[index];
    const color = typeId === undefined ? undefined : matchBubbleColorsRef.current.get(typeId);
    if (typeId === undefined || color === undefined) return;
    const sequence = colorSequenceRef.current;
    const lostSets = lostColorSets(
      body,
      matchBubbleColorsRef.current,
      poppedBubblesRef.current,
      sequence.done,
    );
    // Combo / sequence needs the same color: any other color in play is wrong.
    const wrong =
      lostSets.has(typeId) ||
      sequence.done.includes(typeId) ||
      (sequence.typeId !== null && sequence.typeId !== typeId);
    if (wrong) {
      penalizeWrongTap(index, typeId);
      return;
    }
    const next = clickColorSequence(
      body,
      matchBubbleColorsRef.current,
      sequence,
      index,
    );
    if (!next) {
      penalizeWrongTap(index, typeId);
      return;
    }
    const clicked = clickedBubblesRef.current.slice();
    clicked[index] = true;
    clickedBubblesRef.current = clicked;
    setClickedBubbles(clicked);
    const completed = next.done.length > sequence.done.length;
    colorSequenceRef.current = next;
    setColorSequence(next);
    playRightTapSound();
    if (completed) {
      comboStreakRef.current += 1;
      playComboSoundForSet(comboStreakRef.current);
      tryResolveGameRef.current();
    }
  }

  const parallaxState = parallaxStateRef.current;
  const symbolsHuntComplete =
    hasBodySymbols && huntTotal > 0 && revealedSymbols >= huntTotal;
  const lostSetCount = lostColorSets(
    sessionSymbols,
    matchBubbleColors,
    poppedBubbles,
    colorSequence.done,
  ).size;
  const setsLeft = matchBubbleColors.size - colorSequence.done.length - lostSetCount;
  const stageCoachPhase = resolveStageCoachPhase({
    active:
      hasBodySymbols &&
      entryReady &&
      !introActive &&
      !gameResult &&
      !matchOutcome,
    found: revealedSymbols,
    total: huntTotal,
    awaitingSequence: claimed && setsLeft > 0,
  });
  const autoScratchLocked =
    introActive || (hasBodySymbols && !symbolsHuntComplete);
  const activeThemeId =
    playlist.find((entry) => entry.id === selectedCardId)?.theme_id?.trim() ?? "";
  const activeBubbles = themeBubbles.get(activeThemeId) ?? [];
  const reducedMotion = prefersReducedMotion();
  const remainingCards = playlist.filter(
    (entry) => !completedCardIds.includes(entry.id),
  );
  const activePlaylistLabel =
    playlist.find((entry) => entry.id === selectedCardId)?.label ?? uploadLabel;

  return (
    <main className="app-shell photo-scratch-page">
      <section className="prototype photo-scratch-prototype">
        <aside className="panel photo-scratch-panel">
          <header className="photo-scratch-header">
            <h1>
              {isGameModeUrl() ? "GAME · photo scratches" : "Photo scratch test"}
            </h1>
            <p>
              {playlist.length > 0
                ? `${activePlaylistLabel} · ${remainingCards.length}/${playlist.length} left${
                    isGameModeUrl() ? " · win diamonds" : ""
                  }`
                : "Upload pictures, scratch the clothes layer, and drag or tilt to move the scene."}
            </p>
            {isGameModeUrl() ? (
              <p>
                <a href="/game">Back to Game</a>
              </p>
            ) : null}
          </header>

          <section className="photo-scratch-flow" aria-label="Scratch flow">
            <h2>Flow</h2>
            <ol>
              <li>
                Upload background, bikini, and clothes — or open with{" "}
                <code>?card=</code>.
              </li>
              <li>Click and drag on the canvas to scratch the clothes off.</li>
              <li>Tap Enable motion for tilt parallax (top bar on phone).</li>
            </ol>
          </section>

          <section
            className="photo-scratch-uploads"
            aria-label="Make from picture"
          >
            <h2>Make from picture</h2>
            <p className="photo-scratch-upload-note">
              Current: <strong>{uploadLabel}</strong>
              {usingSample ? " (room + separated bikini/clothes PNGs)" : ""}
            </p>
            <div className="photo-scratch-upload-grid">
              <label className="photo-scratch-upload-field">
                <span>Full photo (quick test)</span>
                <input
                  accept="image/jpeg,image/png,image/webp"
                  type="file"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (!file) return;
                    void applyFullPhoto(file).catch((error) => {
                      setLoadError(
                        error instanceof Error
                          ? error.message
                          : "Upload failed",
                      );
                    });
                  }}
                />
              </label>
              <label className="photo-scratch-upload-field">
                <span>Background</span>
                <input
                  accept="image/jpeg,image/png,image/webp"
                  type="file"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (!file) return;
                    void applyUploadedLayer("back", file).catch((error) => {
                      setLoadError(
                        error instanceof Error
                          ? error.message
                          : "Upload failed",
                      );
                    });
                  }}
                />
              </label>
              <label className="photo-scratch-upload-field">
                <span>Reveal (bikini)</span>
                <input
                  accept="image/png,image/webp"
                  type="file"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (!file) return;
                    void applyUploadedLayer("mid", file).catch((error) => {
                      setLoadError(
                        error instanceof Error
                          ? error.message
                          : "Upload failed",
                      );
                    });
                  }}
                />
              </label>
              <label className="photo-scratch-upload-field">
                <span>Scratch layer (clothes)</span>
                <input
                  accept="image/png,image/webp"
                  type="file"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (!file) return;
                    void applyUploadedLayer("front", file).catch((error) => {
                      setLoadError(
                        error instanceof Error
                          ? error.message
                          : "Upload failed",
                      );
                    });
                  }}
                />
              </label>
            </div>
            <button
              type="button"
              className="photo-scratch-sample-btn"
              onClick={() => {
                void loadAssetsFromSample()
                  .then(() => resetScratches())
                  .catch((error) => {
                    setLoadError(
                      error instanceof Error
                        ? error.message
                        : "Failed to load sample",
                    );
                  });
              }}
            >
              Load sample assets
            </button>
          </section>

          <section
            className="photo-scratch-layers"
            aria-label="Layer stack"
          >
            <h2>Layers</h2>
            <p className="photo-scratch-upload-note">
              Stack bottom → top. Toggle one off to see what sits underneath.
            </p>
            <div className="photo-scratch-layer-grid">
              {(
                [
                  {
                    id: "bg",
                    label: "1. Background",
                    hint: "room",
                    src: backSrc,
                    on: showLayerBg,
                    set: setShowLayerBg,
                  },
                  {
                    id: "mid",
                    label: "2. Bikini",
                    hint: "mid / reveal",
                    src: midSrc,
                    on: showLayerMid,
                    set: setShowLayerMid,
                  },
                  {
                    id: "clothes",
                    label: "3. Clothes",
                    hint: "top / scratch",
                    src: frontSrc,
                    on: showLayerClothes,
                    set: setShowLayerClothes,
                  },
                ] as const
              ).map((layer) => (
                <label
                  key={layer.id}
                  className={`photo-scratch-layer-card${layer.on ? " is-on" : " is-off"}`}
                >
                  <span className="photo-scratch-layer-thumb">
                    <img src={layer.src} alt="" draggable={false} />
                  </span>
                  <span className="photo-scratch-layer-meta">
                    <span className="photo-scratch-layer-title">
                      {layer.label}
                    </span>
                    <span className="photo-scratch-layer-hint">{layer.hint}</span>
                    <span className="photo-scratch-layer-toggle">
                      <input
                        type="checkbox"
                        checked={layer.on}
                        onChange={(event) => layer.set(event.target.checked)}
                      />
                      {layer.on ? "visible" : "hidden"}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <div className="photo-scratch-layer-actions">
              <button
                type="button"
                onClick={() => {
                  setShowLayerBg(true);
                  setShowLayerMid(true);
                  setShowLayerClothes(true);
                }}
              >
                Show all
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowLayerBg(true);
                  setShowLayerMid(false);
                  setShowLayerClothes(false);
                }}
              >
                Solo bg
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowLayerBg(false);
                  setShowLayerMid(true);
                  setShowLayerClothes(false);
                }}
              >
                Solo bikini
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowLayerBg(false);
                  setShowLayerMid(false);
                  setShowLayerClothes(true);
                }}
              >
                Solo clothes
              </button>
            </div>
          </section>

          <div className="photo-scratch-controls">
            {isGameModeUrl() ? (
              <a href="/game">
                GAME {completedCardIds.length + (selectedCardId ? 1 : 0)}/
                {playlist.length || "?"} · diamonds
              </a>
            ) : null}
            {parallax.showEnableButton ? (
              <button
                type="button"
                onClick={() => void enableMotion()}
                disabled={parallax.isPending}
              >
                {parallax.isPending ? "Enabling…" : "Enable motion"}
              </button>
            ) : null}
            {parallax.isActive ? (
              <button type="button" onClick={() => parallax.recalibrate()}>
                Recalibrate
              </button>
            ) : null}
            <button type="button" onClick={() => setShowMesh((v) => !v)}>
              {showMesh ? "Hide mesh" : "Mesh"}
            </button>
            <button type="button" onClick={resetScratches}>
              Reset scratches
            </button>
            <span className="photo-scratch-count">Marks: {scratchCount}</span>
            {hasBodySymbols ? (
              <span className="photo-scratch-count">
                Symbols: {revealedSymbols}/{huntTotal}
              </span>
            ) : null}
            {playlist.length > 0 ? (
              <span className="photo-scratch-count">
                Left {remainingCards.length}/{playlist.length}
                {claimed ? " · claimed" : ""}
              </span>
            ) : null}
          </div>

          <fieldset className="photo-scratch-settings">
            <legend>Sound</legend>
            <label className="checkbox-label">
              <input
                checked={soundEnabled}
                onChange={(event) =>
                  updateSoundEnabled(event.currentTarget.checked)
                }
                type="checkbox"
              />
              Game sounds
            </label>
          </fieldset>

          <fieldset className="photo-scratch-settings">
            <legend>Auto scratch</legend>
            {autoScratchLocked ? (
              <p className="auto-scratch-hint">
                {`Find all ${huntTotal} matches, or scratch ${Math.round(AUTO_FINISH_REVEAL_FRACTION * 100)}% — auto scratch finishes the reveal.`}
              </p>
            ) : null}
            <label className="checkbox-label">
              <input
                checked={autoScratch.enabled}
                disabled={autoScratchLocked}
                onChange={(event) =>
                  updateAutoScratch({ enabled: event.currentTarget.checked })
                }
                type="checkbox"
              />
              Enable auto scratch
            </label>
            <label>
              Speed ({autoScratch.speed.toFixed(0)} pts/s)
              <input
                disabled={!autoScratch.enabled}
                max={120}
                min={1}
                onChange={(event) =>
                  updateAutoScratch({ speed: Number(event.currentTarget.value) })
                }
                step={1}
                type="range"
                value={autoScratch.speed}
              />
            </label>
          </fieldset>

          {loadError ? (
            <p className="photo-scratch-error">{loadError}</p>
          ) : null}

          <div className="photo-scratch-meta">
            <div>
              Phone URL:{" "}
              <code>{pageOrigin ? `${pageOrigin}/photo-scratch` : "…"}</code>
            </div>
            <div>
              Parallax: {motionStatusLabel(parallax.status)} · secure:{" "}
              {typeof window !== "undefined" && window.isSecureContext
                ? "yes"
                : "no"}
            </div>
            {parallax.isActive && parallaxState ? (
              <div>
                group ({parallaxState.group.x.toFixed(1)},{" "}
                {parallaxState.group.y.toFixed(1)})
              </div>
            ) : null}
            {parallax.isInsecure ? (
              <div className="photo-scratch-warn">
                Motion needs HTTPS on your phone.
              </div>
            ) : null}
          </div>
        </aside>

        <div
          ref={stageRef}
          className={`stage photo-scratch-stage${ready ? " is-ready" : ""}${isScratching ? " is-finger-dragging is-scratching" : ""}${showLayerBg ? "" : " is-bg-hidden"}${
            gameResult ? " is-game-over" : ""
          }${introActive ? " is-intro-video-phase" : ""}`}
        >
          {!entryReady ? (
            <div
              className="match-audio-gate"
              role="button"
              tabIndex={0}
              aria-label="Tap to play"
              onClick={onMatchEntryTap}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onMatchEntryTap();
                }
              }}
            >
              <span className="match-audio-gate-label">Tap to play</span>
            </div>
          ) : null}
          {introActive && introVideoUrl ? (
            <div className="photo-scratch-intro-video" aria-hidden="true">
              <img
                alt=""
                decoding="async"
                fetchPriority="high"
                src={introVideoUrl}
                onError={dismissIntro}
              />
            </div>
          ) : null}
          {comboBurst ? (
            <ComboBurst
              key={comboBurst.token}
              src={comboBurst.src}
              onDone={() =>
                setComboBurst((current) =>
                  current?.token === comboBurst.token ? null : current,
                )
              }
            />
          ) : null}
          <StageCoachHint
            key={stageCoachPhase}
            phase={stageCoachPhase}
            found={revealedSymbols}
            total={huntTotal}
          />
          <div
            className={`bg-drag-scale${isScratching ? " is-bg-blurred" : ""}`}
            aria-hidden="true"
          >
            <img
              ref={bgImageRef}
              className="layer-bg photo-scratch-bg-layer"
              src={backSrc}
              alt=""
              draggable={false}
            />
          </div>
          <div className="photo-scratch-fg-drag-scale">
            <canvas
              ref={fgCanvasRef}
              className="photo-scratch-fg-layer"
              // Drawing-buffer size is set by GarmentGLRenderer from devicePixelRatio;
              // CSS (width/height 100%) keeps the logical 390×672 stage size.
              width={CANVAS_WIDTH}
              height={CANVAS_HEIGHT}
              style={{ touchAction: "none", cursor: "crosshair" }}
              onPointerDown={(event) => {
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                onPointerDown(event.clientX, event.clientY);
              }}
              onPointerMove={(event) => {
                event.preventDefault();
                onPointerMove(event.clientX, event.clientY);
              }}
              onPointerUp={(event) => {
                event.preventDefault();
                onPointerUp();
              }}
              onPointerCancel={onPointerUp}
            />
            {hasBodySymbols
              ? sessionSymbols.map((typeId, index) => {
                  const revealed = Boolean(bodyRevealed[index]);
                  const color = revealed ? matchBubbleColors.get(typeId) : undefined;
                  const bubbleSrc = color ? bubbleSlotSrc(activeBubbles, color) : null;
                  const picked = Boolean(color && clickedBubbles[index]);
                  const finished =
                    color !== undefined && colorSequence.done.includes(typeId);
                  const markerClass = [
                    "body-symbol-marker",
                    revealed ? "is-revealed" : "",
                    color ? "is-color" : "",
                    // After the scratch, symbols outside a set of three go gray.
                    claimed && revealed && !color ? "is-missed" : "",
                    picked ? "is-picked" : "",
                    finished ? "is-done" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  const afterSrc = bubbleSlotSrc(activeBubbles, AFTER_CLICK_SLOT);
                  const popSrc = bubbleSlotSrc(activeBubbles, POP_ERROR_SLOT);
                  const showPop = popError?.index === index && Boolean(popSrc) && !reducedMotion;
                  // A popped bubble shows its pop animation, then leaves the symbol bare.
                  const bubbleGone = Boolean(poppedBubbles[index]) && !showPop;
                  const showAfter =
                    Boolean(clickedBubbles[index] && afterSrc && !reducedMotion && !showPop);
                  const overlaySrc = showPop ? popSrc : showAfter ? afterSrc : bubbleSrc;
                  const bubbleFace = overlaySrc ? (
                    <span className="body-symbol-bubble" aria-hidden="true">
                      <DotLottieReact
                        key={showPop ? `pop-${index}-${popError?.token}` : showAfter ? `after-${index}` : `bubble-${index}`}
                        src={overlaySrc}
                        autoplay={!reducedMotion}
                        loop={!showPop && !showAfter && !reducedMotion}
                        useFrameInterpolation={false}
                        // Square fallback buffer: while the bounce scales the bubble to 0 the
                        // player cannot measure it, and the default 300x150 would squash it.
                        width={BUBBLE_CANVAS_FALLBACK_PX}
                        height={BUBBLE_CANVAS_FALLBACK_PX}
                        dotLottieRefCallback={(player) => {
                          if (player) bubblePlayersRef.current.set(index, player);
                          else bubblePlayersRef.current.delete(index);
                        }}
                        style={{ width: "100%", height: "100%" }}
                      />
                    </span>
                  ) : (
                    <span
                      className="bubble-ring"
                      data-color={showPop ? "pop" : color}
                      aria-hidden="true"
                    />
                  );
                  return (
                    <div
                      key={`body-symbol-${index}`}
                      ref={(el) => {
                        bodyMarkerRefs.current[index] = el;
                      }}
                      className={markerClass}
                    >
                      {revealed ? (
                        <span className="body-symbol-icon">
                          <GameSymbolIcon
                            typeId={typeId}
                            size={BODY_SYMBOL_ICON_PX}
                            paused
                          />
                        </span>
                      ) : null}
                      {claimed && revealed && color && !bubbleGone ? (
                        <button
                          type="button"
                          className="bubble-hit"
                          style={{
                            animationDelay: `${Math.min(index, BUBBLE_POP_STAGGER_MAX_STEPS) * BUBBLE_POP_STAGGER_MS}ms`,
                          }}
                          aria-disabled={clickedBubbles[index] || poppedBubbles[index] || undefined}
                          aria-label={`${color.charAt(0).toUpperCase()}${color.slice(1)} bubble`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={() => onBubbleClick(index)}
                          onAnimationEnd={(event) => {
                            // The bounce skews the size the player measured; re-measure at rest.
                            if (event.target === event.currentTarget) {
                              bubblePlayersRef.current.get(index)?.resize();
                            }
                          }}
                        >
                          {bubbleFace}
                        </button>
                      ) : null}
                    </div>
                  );
                })
              : null}
          </div>
          <div className="mobile-sound-wrap">
            <button
              type="button"
              className={`mobile-reset mobile-sound-toggle${soundEnabled ? "" : " is-muted"}`}
              aria-label={soundEnabled ? "Mute sounds" : "Unmute sounds"}
              aria-pressed={soundEnabled}
              onClick={() => updateSoundEnabled(!soundEnabled)}
            >
              {soundEnabled ? (
                <Volume2 aria-hidden="true" size={20} strokeWidth={2.2} />
              ) : (
                <VolumeX aria-hidden="true" size={20} strokeWidth={2.2} />
              )}
            </button>
          </div>
        </div>
      </section>
    </main>
  );
}
