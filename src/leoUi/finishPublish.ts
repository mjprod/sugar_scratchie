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
  timings?: { steps?: Partial<Record<VideoFlowStepKey, StepTiming>> };
};

type StepTiming = { started_at?: number; ended_at?: number };

/**
 * Mesh is created (tracked, artifacts on disk) — approved or not. Leo approves it on the
 * Approve Mesh page, so "Generating Mesh" ends here. The backend clears `ended_at` when a
 * step restarts, so this is false while a re-run is in flight.
 */
export function meshFinished(state: {
  steps: { mesh?: { status: string; artifacts: string[] } };
  timings?: { steps?: { mesh?: StepTiming; compress?: StepTiming } };
}): boolean {
  const mesh = state.steps.mesh;
  if (!mesh) return false;
  const meshTiming = state.timings?.steps?.mesh;
  const compress = state.timings?.steps?.compress;
  // A running compress deletes the mesh when it lands.
  if (compress?.started_at && !compress.ended_at) return false;
  // Approvals recovered from disk carry no timings at all.
  if (mesh.status === "approved" && !meshTiming && !compress) return true;
  const meshEnd = meshTiming?.ended_at;
  // A mesh tracked before the latest compress is stale (wrong delivery clip).
  if (!meshEnd || meshEnd < (compress?.ended_at ?? 0)) return false;
  return mesh.status === "approved" || mesh.artifacts.length > 0;
}

/** Finalize delivery, then track once — Mask/Symbols edit that lattice. */
const MESH_PREFIX_STEPS = ["boomerang", "card", "compress", "mesh"] as const;
const FINISH_STEPS = [...MESH_PREFIX_STEPS, "symbols"] as const;

type MeshPrefixStep = (typeof MESH_PREFIX_STEPS)[number];
type FinishStep = (typeof FINISH_STEPS)[number];

/** Survives leaving /leo-ui so publish can finish after navigating to Models. */
const running = new Map<string, Promise<void>>();

type MeshPrefixOpts = {
  force?: boolean;
  onState?: (state: LiteFlowState) => void;
  onStep?: (step: MeshPrefixStep) => void;
};

type MeshPrefixEntry = {
  force: boolean;
  promise: Promise<LiteFlowState>;
  /** Re-Run asked for force while a plain run was still going — chain it before resolve. */
  pendingForce?: { fields: LiteDraftInput; opts?: MeshPrefixOpts };
};

/** In-page mesh prefix (boomerang → card → mesh) — separate from background publish. */
const meshPrefixRunning = new Map<string, MeshPrefixEntry>();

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
 *
 * Re-Run (force) while a plain run is in flight upgrades that same promise so Next
 * and Re-Run both wait for the forced mesh — otherwise Next opens Approve Mesh on
 * the lattice the force job is about to delete.
 */
export async function runThroughMesh(
  cardId: string,
  fields: LiteDraftInput,
  opts?: MeshPrefixOpts,
): Promise<LiteFlowState> {
  const id = cardId.trim();
  if (!id) throw new Error("Missing card.");
  const force = Boolean(opts?.force);
  const inFlight = meshPrefixRunning.get(id);
  if (inFlight) {
    if (force && !inFlight.force) {
      inFlight.force = true;
      inFlight.pendingForce = { fields, opts };
    }
    const state = await inFlight.promise;
    opts?.onState?.(state);
    return state;
  }

  const entry: MeshPrefixEntry = { force, promise: null as unknown as Promise<LiteFlowState> };
  entry.promise = (async () => {
    let state: LiteFlowState | undefined;
    let error: unknown;
    try {
      state = await runMeshPrefix(id, fields, force, opts);
    } catch (caught) {
      error = caught;
    }
    // Drain Re-Run upgrades before resolving so every waiter sees the forced mesh.
    while (entry.pendingForce) {
      const next = entry.pendingForce;
      entry.pendingForce = undefined;
      entry.force = true;
      state = await runMeshPrefix(id, next.fields, true, next.opts);
      error = undefined;
    }
    if (error) throw error;
    return state!;
  })();
  meshPrefixRunning.set(id, entry);
  try {
    return await entry.promise;
  } finally {
    if (meshPrefixRunning.get(id) === entry) meshPrefixRunning.delete(id);
  }
}

async function runMeshPrefix(
  id: string,
  fields: LiteDraftInput,
  forceMesh: boolean,
  opts?: MeshPrefixOpts,
): Promise<LiteFlowState> {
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
    // A forced re-run is only done once the step ends later than the run it replaces.
    const replacedEnd = forceStep ? (state.timings?.steps?.[step]?.ended_at ?? 0) : 0;
    if (!(await stepInFlight(id, step))) await enqueueStep(id, step, fields, forceStep);
    state = await waitApproved(id, step, true, replacedEnd);
    opts?.onState?.(state);
  }
  return state;
}

async function waitApproved(
  cardId: string,
  step: FinishStep,
  /** Leo's Approve Mesh page approves mesh itself, so a finished-but-unapproved mesh is done. */
  returnWhenMeshFinished = false,
  /** Ignore results whose `ended_at` is not newer than this (the run being replaced). */
  endedAfter = 0,
): Promise<LiteFlowState> {
  for (let i = 0; i < 180; i += 1) {
    const state = await loadState(cardId);
    if (endedAfter && (state.timings?.steps?.[step]?.ended_at ?? 0) <= endedAfter) {
      await sleep(2000);
      continue;
    }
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
