import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../shared/api";
import { fetchModelMainPicturePath } from "../shared/models";
import { readCurrentModelId, readMainPictureRequest, writeCurrentModelId } from "../shared/currentModel";
import { labelFromProjectId } from "./projects";
import type { VideoFlowProject } from "./projects";
import {
  backgroundMotionPromptForTheme,
  DEFAULT_THEME,
  DEFAULT_VIDEO_FLOW_JSON,
  dressPromptForTheme,
  dressPromptForThemeWithReference,
  isStockBackgroundMotionPromptText,
  isStockDressPromptText,
  DEFAULT_PICTURE_MODELS,
  defaultPicturePrompts,
  isStockPictureTakePrompt,
  normalizePictureModels,
  normalizePicturePrompts,
  normalizeTheme,
  pictureCompareModeOf,
  picturePromptForTake,
  pictureVariationCountOf,
  type PictureCompareMode,
  type PictureModels,
  type PicturePrompts,
  type PictureTake,
  type PictureVariationCount,
  parseVideoFlowJson,
  stringifyVideoFlowJson,
  type VideoFlowJson,
} from "./schema";
import {
  DEFAULT_DRESS_VIDEO_MODEL,
  DEFAULT_PORTRAIT_PROMPT,
  DEFAULT_SOURCE_IMAGE_MODEL,
  DEFAULT_SOURCE_IMAGE_PROVIDER,
  isStockPortraitPrompt,
  readActiveProjectId,
  readFlowJsonText,
  readStoredFlowJson,
  readStoredVideoFlowDraft,
  storedDraftFromApi,
  writeActiveProjectId,
  writeStoredFlowJson,
  writeStoredVideoFlowDraft,
  type SourceImageMode,
  type StoredVideoFlowDraft,
  type AiProvider,
  type SourceImageModel,
  type BackgroundVideoModel,
  type DressVideoModel,
  canUseAiProvider,
} from "./storage";
import { DEFAULT_MESH_TUNE, meshTuneToApi } from "./meshTune";
import { MESH_TRACKER_MODES, type MeshTrackerMode } from "./ui";
import { parseCompressPreset, type CompressPreset } from "./schema";

type JobInfo = {
  id: string;
  kind: string;
  command: string[];
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  logs: string[];
};

type HealthResponse = {
  ok: boolean;
  xai_key_loaded: boolean;
  wavespeed_key_loaded: boolean;
  bfl_key_loaded?: boolean;
  flux_klein_url_set?: boolean;
};

function looksLikeWorkspaceRootPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "/" || trimmed === ".") return true;
  return /(?:^|\/)sugar_scratchie\/?$/.test(trimmed);
}

const DRAFT_SAVE_ERROR_PREFIX = "Could not save card settings";

function draftSaveErrorMessage(caught: unknown): string {
  const raw = caught instanceof Error ? caught.message : String(caught);
  if (raw.includes("operator-unauthorized")) {
    return `${DRAFT_SAVE_ERROR_PREFIX}: dashboard session expired — sign in again at /dashboard/login, then re-pick the theme.`;
  }
  return `${DRAFT_SAVE_ERROR_PREFIX}: ${raw}`;
}

function isAbortError(caught: unknown): boolean {
  return caught instanceof Error && caught.name === "AbortError";
}

type PromptSnapshot = {
  picturePrompts: PicturePrompts;
  backgroundMotionPrompt: string;
  dressPrompt: string;
  dressReferenceImage: string;
  backgroundVideoModel: string;
  dressVideoModel: string;
  enhancePrompt: boolean;
  overlapPrompt: string;
  overlapPromptEnabled: boolean;
};

function promptFingerprint(input: PromptSnapshot): string {
  return JSON.stringify([
    input.picturePrompts,
    input.backgroundMotionPrompt,
    input.dressPrompt,
    input.dressReferenceImage,
    input.backgroundVideoModel,
    input.dressVideoModel,
    input.enhancePrompt,
    input.overlapPrompt,
    input.overlapPromptEnabled,
  ]);
}

function serverUpdatedMs(updatedAt: number | undefined): number {
  const stamp = updatedAt ?? 0;
  if (!stamp) return 0;
  return stamp > 10_000_000_000 ? stamp : stamp * 1000;
}

function draftPayload(
  draft: StoredVideoFlowDraft,
  flow: VideoFlowJson,
  enhancePrompt: boolean,
): Record<string, unknown> {
  return {
    // Never persist the workspace root as the source image (corrupt save).
    image: looksLikeWorkspaceRootPath(draft.image) ? "" : draft.image,
    theme: draft.theme || DEFAULT_THEME,
    picture_prompts: draft.picturePrompts,
    picture_variation_count: draft.pictureVariationCount,
    picture_compare_mode: draft.pictureCompareMode,
    picture_models: draft.pictureModels,
    background_motion_prompt:
      draft.backgroundMotionPrompt || flow.defaults.background_motion_prompt,
    foreground_motion_prompt:
      draft.foregroundMotionPrompt || draft.backgroundMotionPrompt || flow.defaults.background_motion_prompt,
    dress_prompt: draft.dressPrompt || flow.defaults.dress_prompt,
    dress_reference_image: draft.dressReferenceImage || flow.defaults.dress_reference_image,
    card_id: draft.cardId,
    card_label: draft.cardLabel || labelFromProjectId(draft.cardId),
    model_id: draft.modelId,
    resolution: draft.resolution || flow.defaults.resolution,
    enhance_dress_prompt: enhancePrompt,
    tracker: draft.tracker || flow.defaults.tracker,
    mesh_tune: meshTuneToApi(draft.meshTune),
    write_webm: draft.writeWebm,
    compress_preset: draft.compressPreset,
    source_mode: "upload",
    source_prompt: draft.sourcePrompt,
    face_image: draft.faceImage,
    bikini_image: draft.bikiniImage,
    base_image: draft.baseImage,
    provider: draft.aiProvider,
    image_model: draft.sourceImageModel,
    background_video_model: draft.backgroundVideoModel,
    dress_video_model: draft.dressVideoModel,
    overlap_prompt: draft.overlapPrompt,
    overlap_prompt_enabled: draft.overlapPromptEnabled,
  };
}

export type UseVideoFlowStateOptions = {
  /** Picture Flow: skip /api/jobs polling and background /api/health refresh. */
  disableBackgroundRefresh?: boolean;
  /** Picture Flow: skip localStorage + server draft autosave. */
  disableDraftAutosave?: boolean;
  /** Keep ?card= in the URL on boot (shareable Picture Flow links). */
  preserveCardQuery?: boolean;
};

export function useVideoFlowState(options: UseVideoFlowStateOptions = {}) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const storedFlow = readStoredFlowJson();
  const initialFlow = storedFlow
    ? parseVideoFlowJson(stringifyVideoFlowJson(storedFlow))
    : DEFAULT_VIDEO_FLOW_JSON;

  if (storedFlow && JSON.stringify(storedFlow.pipeline) !== JSON.stringify(initialFlow.pipeline)) {
    writeStoredFlowJson(initialFlow);
  }

  const [flow, setFlow] = useState<VideoFlowJson>(initialFlow);
  const storedDraft = readStoredVideoFlowDraft();

  const [flowJsonText, setFlowJsonText] = useState(readFlowJsonText());
  const [error, setError] = useState("");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [jobs, setJobs] = useState<JobInfo[]>([]);
  const [projects, setProjects] = useState<VideoFlowProject[]>([]);
  const [enhancePrompt, setEnhancePrompt] = useState(flow.defaults.enhance_dress_prompt);

  const bootCardId =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("card")?.trim() || ""
      : "";
  const bootModelId =
    typeof window !== "undefined" ? readCurrentModelId() : "";
  // URL ?card= wins over localStorage. Never hydrate image/label from a draft
  // that belongs to a different card — that caused Shine 4 to show Shine 3's image.
  // A girl chosen on Models wins over another girl's last card. A draft with no
  // girl does not belong to every girl — that kept the previous card open.
  const storedModelId = storedDraft?.modelId?.trim() ?? "";
  const storedMatchesGirl = !bootModelId || storedModelId === bootModelId;
  const hydrateFromStored =
    Boolean(storedDraft?.cardId) &&
    (!bootCardId || storedDraft?.cardId === bootCardId) &&
    storedMatchesGirl;

  const [image, setImage] = useState(
    hydrateFromStored && !looksLikeWorkspaceRootPath(storedDraft?.image ?? "")
      ? (storedDraft?.image ?? "")
      : "",
  );
  const [theme, setTheme] = useState(
    hydrateFromStored ? (storedDraft?.theme?.trim() || DEFAULT_THEME) : DEFAULT_THEME,
  );
  const [pictureVariationCount, setPictureVariationCount] = useState<PictureVariationCount>(
    hydrateFromStored ? pictureVariationCountOf(storedDraft?.pictureVariationCount) : 3,
  );
  const [pictureCompareMode, setPictureCompareMode] = useState<PictureCompareMode>(
    hydrateFromStored ? pictureCompareModeOf(storedDraft?.pictureCompareMode) : "prompts",
  );
  const [pictureModels, setPictureModels] = useState<PictureModels>(
    hydrateFromStored
      ? normalizePictureModels(storedDraft?.pictureModels, storedDraft?.sourceImageModel)
      : DEFAULT_PICTURE_MODELS,
  );
  const [picturePrompts, setPicturePrompts] = useState<PicturePrompts>(
    hydrateFromStored
      ? (storedDraft?.picturePrompts ?? defaultPicturePrompts(storedDraft?.theme ?? DEFAULT_THEME))
      : defaultPicturePrompts(DEFAULT_THEME),
  );
  const [backgroundMotionPrompt, setBackgroundMotionPrompt] = useState(
    hydrateFromStored
      ? (storedDraft?.backgroundMotionPrompt ?? flow.defaults.background_motion_prompt)
      : flow.defaults.background_motion_prompt,
  );
  const [dressPrompt, setDressPrompt] = useState(
    hydrateFromStored
      ? (storedDraft?.dressPrompt ?? flow.defaults.dress_prompt)
      : flow.defaults.dress_prompt,
  );
  const [dressReferenceImage, setDressReferenceImage] = useState(
    hydrateFromStored
      ? (storedDraft?.dressReferenceImage ?? flow.defaults.dress_reference_image)
      : flow.defaults.dress_reference_image,
  );
  // Another girl's last card must not become the open id. Hydrating her id with
  // this girl's empty image and theme makes the persist effect overwrite her draft.
  const [cardId, setCardId] = useState(() => {
    if (bootCardId) return bootCardId;
    if (!storedMatchesGirl) return "";
    return storedDraft?.cardId || readActiveProjectId();
  });
  const [cardLabel, setCardLabel] = useState(
    hydrateFromStored ? (storedDraft?.cardLabel ?? "") : "",
  );
  const [modelId, setModelIdState] = useState(
    hydrateFromStored ? (storedDraft?.modelId ?? "") : bootModelId,
  );
  const modelIdRef = useRef(modelId);
  const setModelId = useCallback((next: string) => {
    modelIdRef.current = next;
    setModelIdState(next);
  }, []);
  const [writeWebm, setWriteWebm] = useState(storedDraft?.writeWebm ?? flow.defaults.write_webm);
  const [compressPreset, setCompressPreset] = useState<CompressPreset>(
    storedDraft?.compressPreset ?? parseCompressPreset(flow.defaults.compress_preset),
  );
  const [resolution, setResolution] = useState(storedDraft?.resolution ?? flow.defaults.resolution);
  const [tracker, setTracker] = useState<MeshTrackerMode>(
    storedDraft?.tracker ?? flow.defaults.tracker,
  );
  const [meshTune, setMeshTune] = useState(storedDraft?.meshTune ?? DEFAULT_MESH_TUNE);
  const [sourceMode, setSourceMode] = useState<SourceImageMode>("upload");
  const [sourcePrompt, setSourcePrompt] = useState(() => {
    const saved = storedDraft?.sourcePrompt || DEFAULT_PORTRAIT_PROMPT;
    return isStockPortraitPrompt(saved) ? DEFAULT_PORTRAIT_PROMPT : saved;
  });
  const [faceImage, setFaceImage] = useState(storedDraft?.faceImage ?? "");
  const [bikiniImage, setBikiniImage] = useState(storedDraft?.bikiniImage ?? "");
  const [baseImage, setBaseImage] = useState(storedDraft?.baseImage ?? "");
  const [aiProvider, setAiProvider] = useState<AiProvider>(
    storedDraft?.aiProvider ?? DEFAULT_SOURCE_IMAGE_PROVIDER,
  );
  const [sourceImageModel, setSourceImageModel] = useState<SourceImageModel>(
    storedDraft?.sourceImageModel ?? DEFAULT_SOURCE_IMAGE_MODEL,
  );
  const [backgroundVideoModel, setBackgroundVideoModel] = useState<BackgroundVideoModel>(
    storedDraft?.backgroundVideoModel ?? "grok-imagine",
  );
  const [dressVideoModel, setDressVideoModel] = useState<DressVideoModel>(
    storedDraft?.dressVideoModel ?? DEFAULT_DRESS_VIDEO_MODEL,
  );
  const [overlapPrompt, setOverlapPrompt] = useState(
    hydrateFromStored ? (storedDraft?.overlapPrompt ?? "") : "",
  );
  const [overlapPromptEnabled, setOverlapPromptEnabled] = useState(
    hydrateFromStored ? storedDraft?.overlapPromptEnabled === true : false,
  );

  const canUseGrok = Boolean(health?.xai_key_loaded);
  const canUseWavespeed = Boolean(health?.wavespeed_key_loaded);
  const canUseSourceAi = canUseAiProvider(aiProvider, health);
  const kleinReady = Boolean(health?.bfl_key_loaded || health?.flux_klein_url_set);
  const activeProjectId = cardId.trim();

  async function refreshHealth() {
    const data = await api<HealthResponse>("/api/health");
    setHealth(data);
  }

  async function refreshJobs() {
    const data = await api<{ jobs: JobInfo[] }>("/api/jobs");
    setJobs(data.jobs);
  }

  const refreshProjects = useCallback(async () => {
    try {
      const data = await api<{ flows: VideoFlowProject[] }>("/api/video-flow");
      setProjects(data.flows);
      return data.flows;
    } catch {
      setProjects([]);
      return [];
    }
  }, []);

  const selectionTokenRef = useRef(0);
  const desiredCardIdRef = useRef(cardId.trim());
  const switchingCardRef = useRef(false);
  // The mount effect may still be choosing her card. Saving before that lands
  // posts the blank setup onto whoever cardId points at.
  const bootPendingRef = useRef(true);
  const draftSaveSeqRef = useRef(0);
  const draftAbortRef = useRef<AbortController | null>(null);
  const draftTimerRef = useRef(0);
  const latestPersistRef = useRef<Promise<void>>(Promise.resolve());
  const initialPromptFingerprint = promptFingerprint({
    picturePrompts,
    backgroundMotionPrompt,
    dressPrompt,
    dressReferenceImage,
    backgroundVideoModel,
    dressVideoModel,
    enhancePrompt,
    overlapPrompt,
    overlapPromptEnabled,
  });
  const lastSavedPromptFingerprint = useRef(initialPromptFingerprint);
  const latestPromptFingerprint = useRef(initialPromptFingerprint);
  const enhancePromptRef = useRef(enhancePrompt);
  enhancePromptRef.current = enhancePrompt;
  const [promptsDirty, setPromptsDirty] = useState(false);
  const [draftSaving, setDraftSaving] = useState(false);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const applyVideoFlowDraft = useCallback((draft: StoredVideoFlowDraft) => {
    // Never apply a draft for a card the user is no longer on.
    if (desiredCardIdRef.current && draft.cardId !== desiredCardIdRef.current) return;
    // Prefer newer local theme / dress reference when the server draft is still default/empty
    // (debounce save can race with selectProject and wipe in-progress UI edits).
    const local = readStoredVideoFlowDraft();
    const sameCard = local?.cardId === draft.cardId;
    const serverTheme = (draft.theme ?? "").trim();
    const localTheme = sameCard ? (local.theme ?? "").trim() : "";
    const themeToApply =
      localTheme &&
      localTheme !== serverTheme &&
      (!serverTheme || serverTheme === DEFAULT_THEME)
        ? localTheme
        : serverTheme || DEFAULT_THEME;
    const serverRef = (draft.dressReferenceImage ?? "").trim();
    const localRef = sameCard ? (local.dressReferenceImage ?? "").trim() : "";
    let dressRefToApply = serverRef || localRef;
    const serverFace = (draft.faceImage ?? "").trim();
    const localFace = sameCard ? (local.faceImage ?? "").trim() : "";
    const serverBikini = (draft.bikiniImage ?? "").trim();
    const localBikini = sameCard ? (local.bikiniImage ?? "").trim() : "";
    const serverBase = (draft.baseImage ?? "").trim();
    const localBase = sameCard ? (local.baseImage ?? "").trim() : "";
    const baseToApply = serverBase || localBase;
    const localImageRaw = sameCard ? (local.image ?? "").trim() : "";
    const serverImageRaw = (draft.image ?? "").trim();
    const localImage = looksLikeWorkspaceRootPath(localImageRaw) ? "" : localImageRaw;
    const serverImage = looksLikeWorkspaceRootPath(serverImageRaw) ? "" : serverImageRaw;
    // localStorage is written on each keystroke. A server draft fetched while
    // that save is still in flight is older — keep the photo the operator just picked.
    const localUpdatedMs = sameCard ? (local?.localUpdatedAt ?? 0) : 0;
    const localPromptsNewer = localUpdatedMs > serverUpdatedMs(draft.updatedAt) + 1500;
    const imageToApply =
      localPromptsNewer && localImage ? localImage : serverImage || localImage;
    // A server draft saved before the debounced POST has the previous girl's
    // face or bikini — never let it wipe the photo just picked.
    const faceToApply = localPromptsNewer && localFace ? localFace : serverFace || localFace;
    const bikiniToApply =
      localPromptsNewer && localBikini ? localBikini : serverBikini || localBikini;

    let motion =
      draft.backgroundMotionPrompt || draft.foregroundMotionPrompt || "";
    let dress = draft.dressPrompt || "";
    let picturePromptsToApply = normalizePicturePrompts(
      draft.picturePrompts,
      themeToApply,
      undefined,
    );
    // Same clock as the photo above — keep prompts typed while the save is in flight.
    if (localPromptsNewer) dressRefToApply = localRef;
    const localPrompts = sameCard ? local?.picturePrompts : undefined;
    if (localPromptsNewer && local) {
      const localMotion = (local.backgroundMotionPrompt || local.foregroundMotionPrompt || "").trim();
      const localDress = (local.dressPrompt || "").trim();
      if (localMotion) motion = localMotion;
      if (localDress) dress = localDress;
      if (localPrompts?.some((text) => (text ?? "").trim())) {
        picturePromptsToApply = normalizePicturePrompts(localPrompts, themeToApply);
      }
    } else if (localPrompts) {
      picturePromptsToApply = picturePromptsToApply.map((text, index) => {
        const take = (index + 1) as PictureTake;
        const localText = (localPrompts[index] ?? "").trim();
        if (
          localText &&
          !isStockPictureTakePrompt(localText, themeToApply, take) &&
          isStockPictureTakePrompt(text, themeToApply, take)
        ) {
          return localText;
        }
        return text;
      }) as PicturePrompts;
    }
    if (!localPromptsNewer && local) {
      const localDress = (local.dressPrompt || "").trim();
      if (
        localDress &&
        !isStockDressPromptText(localDress, themeToApply) &&
        isStockDressPromptText(dress, themeToApply)
      ) {
        dress = localDress;
      }
      const localMotion = (local.backgroundMotionPrompt || local.foregroundMotionPrompt || "").trim();
      if (
        localMotion &&
        !isStockBackgroundMotionPromptText(localMotion, themeToApply) &&
        isStockBackgroundMotionPromptText(motion, themeToApply)
      ) {
        motion = localMotion;
      }
    }
    if (isStockBackgroundMotionPromptText(motion, themeToApply)) {
      motion = backgroundMotionPromptForTheme(themeToApply);
    }
    // If we kept a local theme the server lacked, rewrite stock prompts to match.
    if (
      themeToApply !== serverTheme &&
      themeToApply &&
      themeToApply !== DEFAULT_THEME
    ) {
      if (isStockBackgroundMotionPromptText(motion, serverTheme || DEFAULT_THEME)) {
        motion = backgroundMotionPromptForTheme(themeToApply);
      }
      if (isStockDressPromptText(dress, serverTheme || DEFAULT_THEME)) {
        dress = dressRefToApply
          ? dressPromptForThemeWithReference(themeToApply)
          : dressPromptForTheme(themeToApply);
      }
    } else if (dressRefToApply && isStockDressPromptText(dress, themeToApply)) {
      dress = dressPromptForThemeWithReference(themeToApply);
    }
    picturePromptsToApply = picturePromptsToApply.map((text, index) => {
      const take = (index + 1) as PictureTake;
      if (
        isStockPictureTakePrompt(text, serverTheme || DEFAULT_THEME, take) ||
        isStockPictureTakePrompt(text, themeToApply, take)
      ) {
        return picturePromptForTake(themeToApply, take);
      }
      return text;
    }) as PicturePrompts;

    setImage(imageToApply);
    setTheme(themeToApply);
    setPicturePrompts(picturePromptsToApply);
    setPictureVariationCount(pictureVariationCountOf(draft.pictureVariationCount));
    setPictureCompareMode(pictureCompareModeOf(draft.pictureCompareMode));
    setPictureModels(normalizePictureModels(draft.pictureModels, draft.sourceImageModel));
    setBackgroundMotionPrompt(motion);
    setDressPrompt(dress);
    setDressReferenceImage(dressRefToApply);
    setCardId(draft.cardId);
    setCardLabel(draft.cardLabel);
    setModelId(draft.modelId);
    if (draft.modelId.trim()) writeCurrentModelId(draft.modelId);
    setWriteWebm(draft.writeWebm);
    setCompressPreset(draft.compressPreset ?? "mobile");
    setResolution(draft.resolution);
    setTracker(draft.tracker);
    setMeshTune(draft.meshTune ?? DEFAULT_MESH_TUNE);
    setSourceMode("upload");
    setSourcePrompt(
      isStockPortraitPrompt(draft.sourcePrompt) ? DEFAULT_PORTRAIT_PROMPT : draft.sourcePrompt || DEFAULT_PORTRAIT_PROMPT,
    );
    setFaceImage(faceToApply);
    setBikiniImage(bikiniToApply);
    setBaseImage(baseToApply);
    setAiProvider(draft.aiProvider);
    setSourceImageModel(draft.sourceImageModel);
    const backgroundVideoModelToApply =
      localPromptsNewer && local?.backgroundVideoModel
        ? local.backgroundVideoModel
        : draft.backgroundVideoModel;
    const dressVideoModelToApply =
      localPromptsNewer && local?.dressVideoModel
        ? local.dressVideoModel
        : (draft.dressVideoModel ?? DEFAULT_DRESS_VIDEO_MODEL);
    setBackgroundVideoModel(backgroundVideoModelToApply);
    setDressVideoModel(dressVideoModelToApply);
    let overlapPromptToApply = draft.overlapPrompt ?? "";
    let overlapEnabledToApply = draft.overlapPromptEnabled === true;
    if (sameCard && local) {
      if (localPromptsNewer) {
        overlapPromptToApply = local.overlapPrompt ?? "";
        overlapEnabledToApply = local.overlapPromptEnabled === true;
      } else if (!overlapPromptToApply.trim() && (local.overlapPrompt ?? "").trim()) {
        overlapPromptToApply = local.overlapPrompt ?? "";
        overlapEnabledToApply = local.overlapPromptEnabled === true;
      }
    }
    setOverlapPrompt(overlapPromptToApply);
    setOverlapPromptEnabled(overlapEnabledToApply);
    const appliedFingerprint = promptFingerprint({
      picturePrompts: picturePromptsToApply,
      backgroundMotionPrompt: motion,
      dressPrompt: dress,
      dressReferenceImage: dressRefToApply,
      backgroundVideoModel: backgroundVideoModelToApply,
      dressVideoModel: dressVideoModelToApply,
      enhancePrompt: enhancePromptRef.current,
      overlapPrompt: overlapPromptToApply,
      overlapPromptEnabled: overlapEnabledToApply,
    });
    latestPromptFingerprint.current = appliedFingerprint;
    if (!localPromptsNewer) lastSavedPromptFingerprint.current = appliedFingerprint;
    setPromptsDirty(appliedFingerprint !== lastSavedPromptFingerprint.current);
    const girl = draft.modelId.trim();
    if (girl && (!imageToApply.trim() || !faceToApply.trim())) {
      void fetchModelMainPicturePath(girl)
        .then((path) => {
          if (!path) return;
          if (desiredCardIdRef.current && draft.cardId !== desiredCardIdRef.current) return;
          const latest = readStoredVideoFlowDraft();
          if (latest?.cardId !== draft.cardId) return;
          if ((latest?.modelId ?? "").trim() !== girl) return;
          if (!imageToApply.trim()) setImage((current) => (current.trim() ? current : path));
          if (!faceToApply.trim() && !readMainPictureRequest()) {
            setFaceImage((current) => (current.trim() ? current : path));
          }
        })
        .catch(() => undefined);
    }
    writeStoredVideoFlowDraft({
      ...draft,
      image: imageToApply,
      theme: themeToApply,
      picturePrompts: picturePromptsToApply,
      pictureVariationCount: pictureVariationCountOf(draft.pictureVariationCount),
      pictureCompareMode: pictureCompareModeOf(draft.pictureCompareMode),
      pictureModels: normalizePictureModels(draft.pictureModels, draft.sourceImageModel),
      backgroundMotionPrompt: motion,
      foregroundMotionPrompt: motion,
      dressPrompt: dress,
      dressReferenceImage: dressRefToApply,
      faceImage: faceToApply,
      bikiniImage: bikiniToApply,
      baseImage: baseToApply,
      backgroundVideoModel: backgroundVideoModelToApply,
      dressVideoModel: dressVideoModelToApply,
      overlapPrompt: overlapPromptToApply,
      overlapPromptEnabled: overlapEnabledToApply,
      localUpdatedAt: localPromptsNewer
        ? localUpdatedMs
        : serverUpdatedMs(draft.updatedAt) || Date.now(),
    });
    writeActiveProjectId(draft.cardId);
    switchingCardRef.current = false;
  }, []);

  const selectProject = useCallback(
    async (projectId: string, projectList?: VideoFlowProject[]) => {
      const id = projectId.trim();
      if (!id) return;
      setError("");

      // Claim this selection immediately so a slower in-flight load for another
      // card (e.g. Shine 3) cannot overwrite Shine 4 when it finishes later.
      const token = selectionTokenRef.current + 1;
      selectionTokenRef.current = token;
      desiredCardIdRef.current = id;
      switchingCardRef.current = true;
      try {
      const catalog = projectList ?? projectsRef.current;
      const listed = catalog.find((entry) => entry.card_id === id);
      const label = listed?.draft?.card_label?.trim() || labelFromProjectId(id);
      const nextModelId = listed?.draft?.model_id?.trim() ?? "";
      // Update id/label immediately; image/prompts arrive with the server draft.
      // Do not clear image here — an empty flash looks like a user edit and can
      // reject the background step.
      setCardId(id);
      setCardLabel(label);
      setModelId(nextModelId);
      writeActiveProjectId(id);

      const applyIfCurrent = (draft: StoredVideoFlowDraft) => {
        if (selectionTokenRef.current !== token) return;
        if (draft.cardId !== id) return;
        applyVideoFlowDraft(draft);
      };

      // Always load the server draft for the selected id. Cached list drafts can be
      // incomplete after the lightweight list_flows summary change.
      try {
        const data = await api<{ draft: NonNullable<VideoFlowProject["draft"]> }>(
          `/api/video-flow/${encodeURIComponent(id)}/draft`,
        );
        if (selectionTokenRef.current !== token) return;
        const parsed = storedDraftFromApi(data.draft);
        if (parsed && parsed.cardId === id) {
          try {
            const stateData = await api<{ steps: VideoFlowProject["steps"] }>(
              `/api/video-flow/${encodeURIComponent(id)}/state`,
            );
            if (selectionTokenRef.current !== token) return;
            if (stateData.steps.mesh.status !== "approved") {
              parsed.tracker = flow.defaults.tracker;
            }
          } catch {
            parsed.tracker = flow.defaults.tracker;
          }
          applyIfCurrent(parsed);
          return;
        }
      } catch {
        // Fall through — use listed draft or empty shell.
      }

      if (selectionTokenRef.current !== token) return;
      if (listed?.draft) {
        const parsed = storedDraftFromApi(listed.draft);
        if (parsed && parsed.cardId === id) {
          if (listed.steps.mesh.status !== "approved") {
            parsed.tracker = flow.defaults.tracker;
          }
          applyIfCurrent(parsed);
          return;
        }
      }

      applyIfCurrent({
        image: "",
        theme: DEFAULT_THEME,
        picturePrompts: defaultPicturePrompts(DEFAULT_THEME),
        pictureVariationCount: 3,
        pictureCompareMode: "prompts",
        pictureModels: DEFAULT_PICTURE_MODELS,
        backgroundMotionPrompt: flow.defaults.background_motion_prompt,
        foregroundMotionPrompt: flow.defaults.background_motion_prompt,
        dressPrompt: flow.defaults.dress_prompt,
        dressReferenceImage: flow.defaults.dress_reference_image,
        cardId: id,
        cardLabel: label,
        modelId: nextModelId,
        writeWebm: flow.defaults.write_webm,
        compressPreset: parseCompressPreset(flow.defaults.compress_preset),
        resolution: flow.defaults.resolution,
        tracker: flow.defaults.tracker,
        meshTune: DEFAULT_MESH_TUNE,
        sourceMode: "upload",
        sourcePrompt: DEFAULT_PORTRAIT_PROMPT,
        faceImage: "",
        bikiniImage: "",
        baseImage: "",
        aiProvider: DEFAULT_SOURCE_IMAGE_PROVIDER,
        sourceImageModel: DEFAULT_SOURCE_IMAGE_MODEL,
        backgroundVideoModel: "grok-imagine",
        dressVideoModel: DEFAULT_DRESS_VIDEO_MODEL,
        overlapPrompt: "",
        overlapPromptEnabled: false,
      });
      } finally {
        if (selectionTokenRef.current === token) switchingCardRef.current = false;
      }
    },
    [applyVideoFlowDraft, flow.defaults],
  );

  useEffect(() => {
    if (optionsRef.current.disableBackgroundRefresh) return;
    // Health is fetched once, retried until the backend answers (it may still
    // be starting up), and re-checked when the window regains focus.
    let healthLoaded = false;
    const loadHealth = () =>
      refreshHealth()
        .then(() => {
          healthLoaded = true;
        })
        .catch(() => undefined);

    loadHealth().catch(() => undefined);
    refreshJobs().catch(() => undefined);
    const timer = window.setInterval(() => {
      refreshJobs().catch(() => undefined);
      if (!healthLoaded) void loadHealth();
    }, 3000);
    const onFocus = () => void loadHealth();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    const bootCard = params.get("card")?.trim() || "";
    const bootModel = readCurrentModelId();
    const sendMainPicture = readMainPictureRequest();
    const sendMain = async (girl: string) => {
      const id = girl.trim();
      if (!sendMainPicture || !id) return;
      const path = await fetchModelMainPicturePath(id);
      if (cancelled || !path) return;
      if (modelIdRef.current.trim() !== id) return;
      setImage(path);
      setFaceImage((current) => (current.trim() === path ? "" : current));
    };
    refreshProjects()
      .then(async (list) => {
        if (cancelled) return;
        const keepModel = (id: string) => {
          const girl = id.trim();
          if (!girl) return;
          writeCurrentModelId(girl);
          params.set("model", girl);
        };
        if (bootCard) {
          // Consume ?card= immediately so a later projects refresh cannot re-open
          // an older card from a stale URL. Keep the girl that card belongs to.
          const listed = list.find((entry) => entry.card_id === bootCard);
          keepModel(listed?.draft?.model_id?.trim() || bootModel);
          if (!optionsRef.current.preserveCardQuery) {
            params.delete("card");
          }
          const query = params.toString();
          window.history.replaceState(
            null,
            "",
            `${window.location.pathname}${query ? `?${query}` : ""}`,
          );
          // Pass the fresh list — projectsRef may not have re-rendered yet.
          await selectProject(bootCard, list);
          await sendMain(modelIdRef.current);
          return;
        }
        if (bootModel) {
          keepModel(bootModel);
          const query = params.toString();
          window.history.replaceState(
            null,
            "",
            `${window.location.pathname}${query ? `?${query}` : ""}`,
          );
          const storedId = storedDraft?.cardId?.trim() || readActiveProjectId();
          const listedStored = list.find((entry) => entry.card_id === storedId);
          const storedModel = (
            listedStored?.draft?.model_id ||
            storedDraft?.modelId ||
            ""
          ).trim();
          if (storedId && storedModel === bootModel) {
            await selectProject(storedId, list);
            await sendMain(bootModel);
            return;
          }
          const hers = list.find((entry) => (entry.draft?.model_id || "").trim() === bootModel);
          if (hers) {
            await selectProject(hers.card_id, list);
            await sendMain(bootModel);
            return;
          }
          // selectProject bumps this while the catalog request is in flight.
          // The ref may still hold a hydrated id this branch is about to leave.
          if (selectionTokenRef.current !== 0) return;
          setCardId("");
          desiredCardIdRef.current = "";
          setModelId(bootModel);
          if (sendMainPicture) {
            await sendMain(bootModel);
            return;
          }
          const requestedModel = bootModel;
          void fetchModelMainPicturePath(requestedModel)
            .then((path) => {
              if (cancelled || !path) return;
              if (selectionTokenRef.current !== 0 || desiredCardIdRef.current.trim()) return;
              if (modelIdRef.current.trim() !== requestedModel) return;
              setImage((current) => (current.trim() ? current : path));
              setFaceImage((current) => (current.trim() ? current : path));
            })
            .catch(() => undefined);
          return;
        }
        const storedId = storedDraft?.cardId?.trim() || readActiveProjectId();
        if (storedId) {
          // Ensure server draft wins over a possibly mixed localStorage draft.
          await selectProject(storedId, list);
          return;
        }
        if (list.length > 0) {
          await selectProject(list[0].card_id, list);
        }
      })
      .finally(() => {
        if (!cancelled) bootPendingRef.current = false;
      });
    return () => {
      cancelled = true;
    };
    // Boot once on mount — do not re-run when selectProject identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fieldsRef = useRef({
    image,
    theme,
    picturePrompts,
    pictureVariationCount,
    pictureCompareMode,
    pictureModels,
    backgroundMotionPrompt,
    dressPrompt,
    dressReferenceImage,
    cardId,
    cardLabel,
    modelId,
    writeWebm,
    compressPreset,
    resolution,
    tracker,
    meshTune,
    sourcePrompt,
    faceImage,
    bikiniImage,
    baseImage,
    aiProvider,
    sourceImageModel,
    backgroundVideoModel,
    dressVideoModel,
    enhancePrompt,
    overlapPrompt,
    overlapPromptEnabled,
    flow,
  });
  fieldsRef.current = {
    image,
    theme,
    picturePrompts,
    pictureVariationCount,
    pictureCompareMode,
    pictureModels,
    backgroundMotionPrompt,
    dressPrompt,
    dressReferenceImage,
    cardId,
    cardLabel,
    modelId,
    writeWebm,
    compressPreset,
    resolution,
    tracker,
    meshTune,
    sourcePrompt,
    faceImage,
    bikiniImage,
    baseImage,
    aiProvider,
    sourceImageModel,
    backgroundVideoModel,
    dressVideoModel,
    enhancePrompt,
    overlapPrompt,
    overlapPromptEnabled,
    flow,
  };

  const rememberDraft = useCallback((): StoredVideoFlowDraft | null => {
    const fields = fieldsRef.current;
    const id = fields.cardId.trim();
    if (!id) return null;
    if (desiredCardIdRef.current && id !== desiredCardIdRef.current) return null;
    const draft: StoredVideoFlowDraft = {
      image: fields.image,
      theme: fields.theme,
      picturePrompts: fields.picturePrompts,
      pictureVariationCount: fields.pictureVariationCount,
      pictureCompareMode: fields.pictureCompareMode,
      pictureModels: fields.pictureModels,
      backgroundMotionPrompt: fields.backgroundMotionPrompt,
      foregroundMotionPrompt: fields.backgroundMotionPrompt,
      dressPrompt: fields.dressPrompt,
      dressReferenceImage: fields.dressReferenceImage,
      cardId: id,
      cardLabel: fields.cardLabel,
      modelId: fields.modelId,
      writeWebm: fields.writeWebm,
      compressPreset: fields.compressPreset,
      resolution: fields.resolution,
      tracker: fields.tracker,
      meshTune: fields.meshTune,
      sourceMode: "upload",
      sourcePrompt: fields.sourcePrompt,
      faceImage: fields.faceImage,
      bikiniImage: fields.bikiniImage,
      baseImage: fields.baseImage,
      aiProvider: fields.aiProvider,
      sourceImageModel: fields.sourceImageModel,
      backgroundVideoModel: fields.backgroundVideoModel,
      dressVideoModel: fields.dressVideoModel,
      overlapPrompt: fields.overlapPrompt,
      overlapPromptEnabled: fields.overlapPromptEnabled,
      localUpdatedAt: Date.now(),
    };
    writeStoredVideoFlowDraft(draft);
    writeActiveProjectId(id);
    return draft;
  }, []);

  const saveDraft = useCallback(() => {
    window.clearTimeout(draftTimerRef.current);
    const id = fieldsRef.current.cardId.trim();
    if (!id) {
      const message = `${DRAFT_SAVE_ERROR_PREFIX}: enter a card id first.`;
      setError(message);
      return Promise.reject(new Error(message));
    }
    if (
      switchingCardRef.current ||
      (desiredCardIdRef.current && id !== desiredCardIdRef.current)
    ) {
      const message = `${DRAFT_SAVE_ERROR_PREFIX}: card is still loading.`;
      setError(message);
      return Promise.reject(new Error(message));
    }
    draftAbortRef.current?.abort();
    const controller = new AbortController();
    draftAbortRef.current = controller;
    const seq = ++draftSaveSeqRef.current;
    const draft = rememberDraft();
    const liveFlow = fieldsRef.current.flow;
    const liveEnhance = fieldsRef.current.enhancePrompt;
    if (!draft) {
      const message = `${DRAFT_SAVE_ERROR_PREFIX}: card is still loading.`;
      setError(message);
      return Promise.reject(new Error(message));
    }
    const fingerprint = promptFingerprint({
      picturePrompts: draft.picturePrompts,
      backgroundMotionPrompt: draft.backgroundMotionPrompt,
      dressPrompt: draft.dressPrompt,
      dressReferenceImage: draft.dressReferenceImage,
      backgroundVideoModel: draft.backgroundVideoModel,
      dressVideoModel: draft.dressVideoModel,
      enhancePrompt: liveEnhance,
      overlapPrompt: draft.overlapPrompt,
      overlapPromptEnabled: draft.overlapPromptEnabled,
    });
    const task = (async () => {
      setDraftSaving(true);
      try {
        await api(`/api/video-flow/${encodeURIComponent(draft.cardId)}/draft`, {
          method: "POST",
          body: JSON.stringify(draftPayload(draft, liveFlow, liveEnhance)),
          signal: controller.signal,
        });
        if (seq !== draftSaveSeqRef.current) return;
        lastSavedPromptFingerprint.current = fingerprint;
        setPromptsDirty(latestPromptFingerprint.current !== fingerprint);
        setError((current) => (current.startsWith(DRAFT_SAVE_ERROR_PREFIX) ? "" : current));
      } catch (caught) {
        if (seq !== draftSaveSeqRef.current || isAbortError(caught)) return;
        const message = draftSaveErrorMessage(caught);
        setError(message);
        throw new Error(message);
      } finally {
        if (seq === draftSaveSeqRef.current) setDraftSaving(false);
      }
    })();
    const waited = task.then(() => {
      if (seq === draftSaveSeqRef.current) return;
      return latestPersistRef.current;
    });
    latestPersistRef.current = waited.catch(() => undefined);
    return waited;
  }, [rememberDraft]);

  useEffect(() => {
    if (looksLikeWorkspaceRootPath(image)) setImage("");
  }, [image]);

  useEffect(() => {
    if (optionsRef.current.disableDraftAutosave) return;
    if (bootPendingRef.current) return;
    const id = cardId.trim();
    if (!id) return;
    // Skip a different card's fields while a switch is in progress — otherwise
    // Shine 4's id would be saved with Shine 3's image. Keystrokes on the card
    // you are already on still flush below once the switch finishes.
    if (desiredCardIdRef.current && id !== desiredCardIdRef.current) return;
    const fingerprint = promptFingerprint({
      picturePrompts,
      backgroundMotionPrompt,
      dressPrompt,
      dressReferenceImage,
      backgroundVideoModel,
      dressVideoModel,
      enhancePrompt,
      overlapPrompt,
      overlapPromptEnabled,
    });
    latestPromptFingerprint.current = fingerprint;
    setPromptsDirty(fingerprint !== lastSavedPromptFingerprint.current);
    if (switchingCardRef.current) return;
    rememberDraft();
    window.clearTimeout(draftTimerRef.current);
    draftTimerRef.current = window.setTimeout(() => {
      if (switchingCardRef.current) return;
      if (desiredCardIdRef.current && id !== desiredCardIdRef.current) return;
      void saveDraft().catch(() => undefined);
    }, 500);
    return () => window.clearTimeout(draftTimerRef.current);
  }, [
    image,
    theme,
    picturePrompts,
    pictureVariationCount,
    pictureCompareMode,
    pictureModels,
    backgroundMotionPrompt,
    dressPrompt,
    dressReferenceImage,
    cardId,
    cardLabel,
    modelId,
    writeWebm,
    compressPreset,
    resolution,
    tracker,
    meshTune,
    sourceMode,
    sourcePrompt,
    faceImage,
    bikiniImage,
    baseImage,
    aiProvider,
    sourceImageModel,
    backgroundVideoModel,
    dressVideoModel,
    overlapPrompt,
    overlapPromptEnabled,
    flow,
    enhancePrompt,
    rememberDraft,
    saveDraft,
  ]);

  const updateTheme = useCallback(
    (nextRaw: string) => {
      const previousTheme = normalizeTheme(theme);
      const themeForPrompts = normalizeTheme(nextRaw);
      const dressTemplate = dressReferenceImage.trim()
        ? dressPromptForThemeWithReference
        : dressPromptForTheme;
      setTheme(nextRaw);
      setPicturePrompts((current) =>
        current.map((text, index) => {
          const take = (index + 1) as PictureTake;
          return isStockPictureTakePrompt(text, previousTheme, take)
            ? picturePromptForTake(themeForPrompts, take)
            : text;
        }) as PicturePrompts,
      );
      setBackgroundMotionPrompt((current) =>
        isStockBackgroundMotionPromptText(current, previousTheme)
          ? backgroundMotionPromptForTheme(themeForPrompts)
          : current,
      );
      setDressPrompt((current) =>
        isStockDressPromptText(current, previousTheme)
          ? dressTemplate(themeForPrompts)
          : current,
      );
    },
    [theme, dressReferenceImage],
  );

  const applyThemeToPrompts = useCallback(() => {
    const themeForPrompts = normalizeTheme(theme);
    setPicturePrompts(defaultPicturePrompts(themeForPrompts));
    setBackgroundMotionPrompt(backgroundMotionPromptForTheme(themeForPrompts));
    setDressPrompt(
      dressReferenceImage.trim()
        ? dressPromptForThemeWithReference(themeForPrompts)
        : dressPromptForTheme(themeForPrompts),
    );
  }, [theme, dressReferenceImage]);

  const updateDressReferenceImage = useCallback(
    (nextReference: string) => {
      setDressReferenceImage(nextReference);
      const themeForPrompts = normalizeTheme(theme);
      setDressPrompt((current) => {
        if (!isStockDressPromptText(current, themeForPrompts)) return current;
        return nextReference.trim()
          ? dressPromptForThemeWithReference(themeForPrompts)
          : dressPromptForTheme(themeForPrompts);
      });
    },
    [theme],
  );

  function applyFlowDefinition(next: VideoFlowJson) {
    setFlow(next);
    writeStoredFlowJson(next);
    setFlowJsonText(stringifyVideoFlowJson(next));
    setEnhancePrompt(next.defaults.enhance_dress_prompt);
    setPicturePrompts(defaultPicturePrompts(theme));
    setBackgroundMotionPrompt(next.defaults.background_motion_prompt);
    setDressPrompt(next.defaults.dress_prompt);
    setDressReferenceImage(next.defaults.dress_reference_image);
    setResolution(next.defaults.resolution);
    setTracker(next.defaults.tracker);
    setWriteWebm(next.defaults.write_webm);
    setCompressPreset(parseCompressPreset(next.defaults.compress_preset));
  }

  function applyJsonFromDesigner() {
    applyFlowDefinition(parseVideoFlowJson(flowJsonText));
  }

  return {
    flow,
    flowJsonText,
    setFlowJsonText,
    error,
    setError,
    health,
    jobs,
    projects,
    activeProjectId,
    enhancePrompt,
    setEnhancePrompt,
    image,
    setImage,
    theme,
    updateTheme,
    applyThemeToPrompts,
    picturePrompts,
    setPicturePrompts,
    pictureVariationCount,
    setPictureVariationCount,
    pictureCompareMode,
    setPictureCompareMode,
    pictureModels,
    setPictureModels,
    backgroundMotionPrompt,
    setBackgroundMotionPrompt,
    dressPrompt,
    setDressPrompt,
    dressReferenceImage,
    setDressReferenceImage: updateDressReferenceImage,
    cardId,
    setCardId,
    cardLabel,
    setCardLabel,
    modelId,
    setModelId,
    writeWebm,
    setWriteWebm,
    compressPreset,
    setCompressPreset,
    resolution,
    setResolution,
    tracker,
    setTracker,
    meshTune,
    setMeshTune,
    sourceMode,
    setSourceMode,
    sourcePrompt,
    setSourcePrompt,
    faceImage,
    setFaceImage,
    bikiniImage,
    setBikiniImage,
    baseImage,
    setBaseImage,
    aiProvider,
    setAiProvider,
    sourceImageModel,
    setSourceImageModel,
    backgroundVideoModel,
    setBackgroundVideoModel,
    dressVideoModel,
    setDressVideoModel,
    overlapPrompt,
    setOverlapPrompt,
    overlapPromptEnabled,
    setOverlapPromptEnabled,
    canUseGrok,
    canUseWavespeed,
    canUseSourceAi,
    kleinReady,
    refreshHealth,
    refreshJobs,
    refreshProjects,
    selectProject,
    promptsDirty,
    draftSaving,
    saveDraft,
    applyFlowDefinition,
    applyVideoFlowDraft,
    applyJsonFromDesigner,
  };
}

export type VideoFlowStateBundle = ReturnType<typeof useVideoFlowState>;
