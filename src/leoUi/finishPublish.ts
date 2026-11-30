import { api } from "../shared/api";
import {
  parseTrackedMesh,
  randomSymbolPoints,
  sampleTrackedMesh,
  SYMBOL_POINT_COUNT,
} from "../meshGeometry";
import {
  liteRequestBody,
  type LiteDraftInput,
} from "../videoFlow/lite/defaults";
import type { VideoFlowStepKey } from "../videoFlow/schema";

type LiteStepState = {
  status: "locked" | "ready" | "review" | "approved";
  artifacts: string[];
};

type LiteFlowState = {
  card_id: string;
  steps: Partial<Record<VideoFlowStepKey, LiteStepState>>;
  complete: boolean;
  timings?: { steps?: Partial<Record<VideoFlowStepKey, { ended_at?: number }>> };
};

/**
 * Mesh is created (tracked, artifacts on disk) — approved or not. Leo approves it on the
 * Approve Mesh page, so "Generating Mesh" ends here. The backend clears `ended_at` when a
 * step restarts, so this is false while a re-run is in flight.
 */
export function meshFinished(state: {
  steps: { mesh?: { status: string; artifacts: string[] } };
  timings?: { steps?: { mesh?: { ended_at?: number }; compress?: { ended_at?: number } } };
}): boolean {
  const mesh = state.steps.mesh;
  if (!mesh) return false;
  if (mesh.status === "approved") return true;
  const meshEnd = state.timings?.steps?.mesh?.ended_at;
  const compressEnd = state.timings?.steps?.compress?.ended_at ?? 0;
  // A mesh tracked before the latest compress is stale (wrong delivery clip).
  return Boolean(meshEnd) && meshEnd! >= compressEnd && mesh.artifacts.length > 0;
}

/** Finalize delivery, then track once — Mask/Symbols edit that lattice. */
const MESH_PREFIX_STEPS = ["boomerang", "card", "compress", "mesh"] as const;
const FINISH_STEPS = [...MESH_PREFIX_STEPS, "symbols"] as const;

type MeshPrefixStep = (typeof MESH_PREFIX_STEPS)[number];
type FinishStep = (typeof FINISH_STEPS)[number];

/** Survives leaving /leo-ui so publish can finish after navigating to Models. */
const running = new Map<string, Promise<void>>();
/** In-page mesh prefix (boomerang → card → mesh) — separate from background publish. */
const meshPrefixRunning = new Set<string>();

function sleep(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function loadState(cardId: string): Promise<LiteFlowState> {
  return api<LiteFlowState>(
    `/api/video-flow/${encodeURIComponent(cardId)}/state`,
  );
}

async function approveStep(
  cardId: string,
  step: VideoFlowStepKey,
): Promise<LiteFlowState> {
  return api<LiteFlowState>(
    `/api/video-flow/${encodeURIComponent(cardId)}/approve`,
    { method: "POST", body: JSON.stringify({ step }) },
  );
}

async function placeSymbols(cardId: string): Promise<LiteFlowState> {
  const url = `/mesh/${encodeURIComponent(cardId)}.json`;
  let mesh = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await fetch(url, { cache: "no-store" });
    if (response.ok) {
      mesh = parseTrackedMesh(await response.json());
      if (mesh) break;
    }
    await sleep(1000);
  }
  if (!mesh) throw new Error("Mesh not ready for symbols.");
  // Hand-placed points win: only approve them, never overwrite with a random set.
  if (mesh.symbolPoints?.length === SYMBOL_POINT_COUNT) return approveStep(cardId, "symbols");
  const points = randomSymbolPoints(
    sampleTrackedMesh(mesh, 0),
    SYMBOL_POINT_COUNT,
    mesh.garment,
  );
  if (points.length !== SYMBOL_POINT_COUNT) {
    throw new Error("Could not place symbols.");
  }
  return api<LiteFlowState>(
    `/api/video-flow/${encodeURIComponent(cardId)}/symbol-points`,
    { method: "POST", body: JSON.stringify({ points }) },
  );
}

async function enqueueStep(
  cardId: string,
  step: FinishStep,
  fields: LiteDraftInput,
  force = false,
): Promise<void> {
  await api("/api/jobs/video-flow/step", {
    method: "POST",
    body: JSON.stringify({
      ...liteRequestBody({ ...fields, cardId }),
      step,
      force,
    }),
  });
}

/**
 * A step job for this card is already queued/running (e.g. the page reloaded mid-run).
 * Enqueuing again would run the step twice — the second run republishes the mesh and
 * keeps the card "busy" long after the first finished.
 */
async function stepInFlight(cardId: string, step: VideoFlowStepKey): Promise<boolean> {
  const { jobs } = await api<{
    jobs: { kind: string; status: string; command: string[] }[];
  }>("/api/jobs");
  return jobs.some(
    (job) =>
      job.kind === "video-flow-step" &&
      job.command[1] === step &&
      job.command[2] === cardId &&
      (job.status === "queued" || job.status === "running"),
  );
}

/**
 * Approve a review step only once its job is done. `/state` skips ffprobe, so a clip
 * ffmpeg is still writing can already look like "review".
 */
async function approveWhenIdle(
  cardId: string,
  step: VideoFlowStepKey,
): Promise<LiteFlowState> {
  for (let i = 0; i < 180; i += 1) {
    if (!(await stepInFlight(cardId, step))) return approveStep(cardId, step);
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for ${step} to finish.`);
}

/**
 * Run boomerang → card → compress → mesh so Mask/Symbols use the delivery mesh.
 * Skips steps already approved. Safe to await on the Meshing screen.
 */
export async function runThroughMesh(
  cardId: string,
  fields: LiteDraftInput,
  opts?: {
    force?: boolean;
    onState?: (state: LiteFlowState) => void;
    onStep?: (step: MeshPrefixStep) => void;
  },
): Promise<LiteFlowState> {
  const id = cardId.trim();
  if (!id) throw new Error("Missing card.");
  if (meshPrefixRunning.has(id)) {
    // Another call is already driving this card — poll until mesh lands.
    for (let i = 0; i < 180; i += 1) {
      const state = await loadState(id);
      opts?.onState?.(state);
      if (meshFinished(state)) return state;
      await sleep(2000);
    }
    throw new Error("Timed out waiting for mesh.");
  }
  meshPrefixRunning.add(id);
  try {
    await api(`/api/video-flow/${encodeURIComponent(id)}/draft`, {
      method: "POST",
      body: JSON.stringify(liteRequestBody({ ...fields, cardId: id })),
    });

    let state = await loadState(id);
    opts?.onState?.(state);

    for (const step of ["picture", "background", "dress"] as const) {
      if (state.steps[step]?.status === "review") {
        state = await approveWhenIdle(id, step);
        opts?.onState?.(state);
      }
    }

    const forceMesh = Boolean(opts?.force);
    for (const step of MESH_PREFIX_STEPS) {
      state = await loadState(id);
      opts?.onState?.(state);
      // Remake mesh: re-run compress (clears mesh) then track the delivery clip once.
      const forceStep = forceMesh && (step === "mesh" || step === "compress");
      const done = step === "mesh" ? meshFinished(state) : state.steps[step]?.status === "approved";
      if (done && !forceStep) {
        continue;
      }
      opts?.onStep?.(step);
      if (!(await stepInFlight(id, step))) await enqueueStep(id, step, fields, forceStep);
      state = await waitApproved(id, step, true);
      opts?.onState?.(state);
    }
    return state;
  } finally {
    meshPrefixRunning.delete(id);
  }
}

async function waitApproved(
  cardId: string,
  step: FinishStep,
  /** Leo's Approve Mesh page approves mesh itself, so a finished-but-unapproved mesh is done. */
  returnWhenMeshFinished = false,
): Promise<LiteFlowState> {
  for (let i = 0; i < 180; i += 1) {
    const state = await loadState(cardId);
    if (state.complete) return state;
    const status = state.steps[step]?.status;
    if (status === "approved") return state;
    if (returnWhenMeshFinished && step === "mesh" && meshFinished(state)) return state;
    if (status === "review") {
      // Finish steps shouldn't review, but clear the gate if they do.
      return approveWhenIdle(cardId, step);
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for ${step}.`);
}

/**
 * Background finish: boomerang → card → compress → mesh → symbols.
 * Safe to call after leaving Leo — does not touch React state.
 */
export function finishAndPublishCard(
  cardId: string,
  fields: LiteDraftInput,
): Promise<void> {
  const id = cardId.trim();
  if (!id) return Promise.resolve();
  // Already publishing: hand back that run so callers wait for the real result.
  const inFlight = running.get(id);
  if (inFlight) return inFlight;

  const run = (async () => {
    try {
      await api(`/api/video-flow/${encodeURIComponent(id)}/draft`, {
        method: "POST",
        body: JSON.stringify(liteRequestBody({ ...fields, cardId: id })),
      });

      let state = await loadState(id);
      if (state.complete) return;

      // Unlock the finish chain if dress/background are still sitting in review.
      for (const step of ["picture", "background", "dress"] as const) {
        if (state.steps[step]?.status === "review") {
          state = await approveWhenIdle(id, step);
        }
      }

      for (const step of FINISH_STEPS) {
        state = await loadState(id);
        if (state.complete) return;
        if (state.steps[step]?.status === "approved") continue;

        if (step === "symbols") {
          state = await placeSymbols(id);
          continue;
        }

        await enqueueStep(id, step, fields);
        state = await waitApproved(id, step);
      }
    } finally {
      running.delete(id);
    }
  })();
  running.set(id, run);
  return run;
}
