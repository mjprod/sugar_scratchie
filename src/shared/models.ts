import { api, operatorFetch } from "./api";
import {
  DEFAULT_BACKGROUND_MOTION_PROMPT,
  DEFAULT_DRESS_PROMPT,
  DEFAULT_THEME,
} from "../videoFlow/schema";

export type ModelInfluencerProfile = {
  influencerName?: string | null;
  influencerCity?: string | null;
  influencerCountry?: string | null;
  influencerFlag?: string | null;
  /** Uploaded SVG flag URL, e.g. "/models/julianaval/flag.svg". */
  influencerFlagSvg?: string | null;
  /** Card overlay gradient start, e.g. "#ff8fab". */
  cardOverlayColorStart?: string | null;
  /** Card overlay gradient end, e.g. "#ff0a54". */
  cardOverlayColorEnd?: string | null;
  /** Foil pack 3D light 1 (hemisphere sky / key), e.g. "#ffffff". */
  cardLightColor1?: string | null;
  /** Foil pack 3D light 2 (hemisphere ground / fill), e.g. "#1a1020". */
  cardLightColor2?: string | null;
  /** Freeform labels for dashboard filtering, e.g. ["latina", "featured"]. */
  tags?: string[];
  /** Creator social profile URLs shown on the player creator screen. */
  instagramUrl?: string | null;
  tiktokUrl?: string | null;
  xUrl?: string | null;
  onlyfansUrl?: string | null;
};

export const MODEL_SOCIAL_FIELDS = [
  { key: "instagramUrl", label: "Instagram", placeholder: "https://instagram.com/…" },
  { key: "tiktokUrl", label: "TikTok", placeholder: "https://tiktok.com/@…" },
  { key: "xUrl", label: "X", placeholder: "https://x.com/…" },
  { key: "onlyfansUrl", label: "OnlyFans", placeholder: "https://onlyfans.com/…" },
] as const;

export type ModelSocialKey = (typeof MODEL_SOCIAL_FIELDS)[number]["key"];

/** Live in the app, hidden, or retired while buyers keep what they already own. */
export const INFLUENCER_STATUSES = ["published", "unpublished", "deprecated"] as const;
export type InfluencerStatus = (typeof INFLUENCER_STATUSES)[number];

export const INFLUENCER_STATUS_OPTIONS: {
  value: InfluencerStatus;
  label: string;
  hint: string;
}[] = [
  {
    value: "published",
    label: "Published",
    hint: "Visible in the app. Players can buy her packs and cards.",
  },
  {
    value: "unpublished",
    label: "Unpublished",
    hint: "Hidden from players. They cannot find or buy her.",
  },
  {
    value: "deprecated",
    label: "Deprecated",
    hint: "She is no longer with us. Hidden from the store, but players who already bought her packs and cards keep them.",
  },
];

export function influencerStatusOf(model: { status?: string | null }): InfluencerStatus {
  if (model.status === "unpublished" || model.status === "deprecated") return model.status;
  return "published";
}

/** Live in the store, or taken off while owners keep what they already have. */
export const CARD_STATUSES = ["published", "unpublished"] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

export const CARD_STATUS_OPTIONS: {
  value: CardStatus;
  label: string;
  hint: string;
}[] = [
  {
    value: "published",
    label: "Published",
    hint: "Players can find and buy this card.",
  },
  {
    value: "unpublished",
    label: "Unpublished",
    hint: "Hidden from the store. Players who already own it can still play it.",
  },
];

/** Missing status counts as published so older API payloads stay live. */
export function cardStatusOf(card: { status?: string | null }): CardStatus {
  return card.status === "unpublished" ? "unpublished" : "published";
}

export async function updateCardStatus(cardId: string, status: CardStatus): Promise<void> {
  await api(`/api/cards/${encodeURIComponent(cardId)}`, {
    method: "PUT",
    body: JSON.stringify({ status }),
  });
}

export async function setPhotoScratchSlotStatus(
  setId: string,
  slotId: string,
  status: CardStatus,
): Promise<{ status: CardStatus }> {
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/status`,
    {
      method: "PATCH",
      body: JSON.stringify({ status }),
    },
  );
}

export type ModelGlobalMedia = {
  /** Foil 3D pack video 1, e.g. "/models/julianaval/pack-face.mp4". */
  packFaceVideoUrl?: string | null;
  /** Foil 3D pack video 2. */
  packFaceVideoUrl2?: string | null;
  /** Still first-frame poster for foil pack 1. */
  packFacePosterUrl?: string | null;
  /** Still first-frame poster for foil pack 2. */
  packFacePosterUrl2?: string | null;
  /** Home swipe motion video. */
  swipeVideoUrl?: string | null;
  /** Still photo for swipe card / discovery poster, e.g. "/models/julianaval/swipe-poster.webp". */
  swipePosterUrl?: string | null;
  /** Ultra card video trailer, e.g. "/models/julianaval/ultra-card-trailer.mp4". */
  ultraCardTrailerUrl?: string | null;
  /** Still first-frame poster for the ultra card trailer. */
  ultraCardTrailerPosterUrl?: string | null;
  /** Landscape model cover (recommended 820×312), e.g. "/models/julianaval/cover.webp". */
  coverUrl?: string | null;
  /** Source photo for this girl, e.g. "/models/julianaval/main-picture.webp". */
  mainPictureUrl?: string | null;
  /** Transparent profile dress cutout 1× (347×626), e.g. "/models/julianaval/profile-dress.webp". */
  profileDressUrl?: string | null;
  /** Transparent profile dress cutout 2× (566×1024). */
  profileDress2xUrl?: string | null;
  /** Product label for foil pack 1 (replaces "Pack Nº …" when set). */
  cardPackName?: string | null;
  /** Product label for foil pack 2. */
  cardPackName2?: string | null;
};

export type ModelInfo = {
  id: string;
  label: string;
  avatar: string | null;
  created_at?: number | null;
  /** theme_id → public URL for model×theme collection avatar. */
  theme_avatars?: Record<string, string>;
  /** theme_id → this girl's movie sticker mp4. */
  theme_movie_stickers?: Record<string, string>;
  /** theme_id → still grabbed from that girl's movie sticker. */
  theme_movie_sticker_posters?: Record<string, string>;
  /** Invite-landing demo: scratch this model's card when the invitee has none. */
  defaultModal?: boolean;
  defaultModalCardId?: string | null;
  status?: InfluencerStatus;
} & ModelInfluencerProfile &
  ModelGlobalMedia;

export type ModelVideoKind = "pack-face" | "pack-face-2" | "swipe" | "ultra-card-trailer";

export type ModelPosterKind =
  | "pack-face-poster"
  | "pack-face-2-poster"
  | "swipe-poster"
  | "ultra-card-trailer-poster"
  | "cover"
  | "main-picture"
  | "profile-dress";

export const MODEL_VIDEO_POSTER_KIND: Record<ModelVideoKind, ModelPosterKind> = {
  "pack-face": "pack-face-poster",
  "pack-face-2": "pack-face-2-poster",
  swipe: "swipe-poster",
  "ultra-card-trailer": "ultra-card-trailer-poster",
};

export function modelPosterUrl(
  model: Pick<
    ModelGlobalMedia,
    | "packFacePosterUrl"
    | "packFacePosterUrl2"
    | "swipePosterUrl"
    | "ultraCardTrailerPosterUrl"
  >,
  kind: ModelVideoKind,
): string | null | undefined {
  if (kind === "pack-face") return model.packFacePosterUrl;
  if (kind === "pack-face-2") return model.packFacePosterUrl2;
  if (kind === "ultra-card-trailer") return model.ultraCardTrailerPosterUrl;
  return model.swipePosterUrl;
}

export type UpdateModelPayload = {
  label?: string;
  defaultModal?: boolean;
  defaultModalCardId?: string | null;
  status?: InfluencerStatus;
} & ModelInfluencerProfile &
  Pick<ModelGlobalMedia, "cardPackName" | "cardPackName2">;

export type PhotoInfo = {
  id: string;
  src: string;
};

export type CardWithModel = {
  id: string;
  label: string;
  model_id?: string;
  photos?: PhotoInfo[];
};

export type ModelsListResponse = {
  models: ModelInfo[];
  /** Player-app origin used for invite landing page URLs. */
  lpPublicUrl?: string;
};

export async function fetchModels(): Promise<ModelInfo[]> {
  const data = await fetchModelsList();
  return data.models;
}

export async function fetchModelsList(): Promise<ModelsListResponse> {
  try {
    const data = await api<ModelsListResponse>("/api/models");
    return {
      models: data.models ?? [],
      lpPublicUrl: data.lpPublicUrl,
    };
  } catch {
    try {
      const response = await fetch("/models/index.json", { cache: "no-store" });
      if (!response.ok) return { models: [] };
      const data = (await response.json()) as { models?: ModelInfo[] };
      return { models: data.models ?? [] };
    } catch {
      return { models: [] };
    }
  }
}

export async function createModel(
  id: string,
  label: string,
  profile?: ModelInfluencerProfile,
): Promise<ModelInfo> {
  return api<ModelInfo>("/api/models", {
    method: "POST",
    body: JSON.stringify({ id, label, ...profile }),
  });
}

export async function updateModel(
  modelId: string,
  payload: UpdateModelPayload | string,
): Promise<ModelInfo> {
  const body = typeof payload === "string" ? { label: payload } : payload;
  return api<ModelInfo>(`/api/models/${encodeURIComponent(modelId)}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function deleteModel(modelId: string): Promise<void> {
  await api(`/api/models/${encodeURIComponent(modelId)}`, { method: "DELETE" });
}

/** Recursively deletes a motion card (videos, mesh, video-flow draft). Photo sets are separate. */
export async function deleteCard(cardId: string): Promise<void> {
  await api(`/api/cards/${encodeURIComponent(cardId)}`, { method: "DELETE" });
}

/** standard = dealt in packs; premium = one per model × theme; ultra = one per model. */
export type CardTier = "standard" | "premium" | "ultra";

/** Diamonds. `price` is the first play (the unlock for premium / ultra). */
export type CardPricing = {
  tier: CardTier;
  price: number;
  replay_price: number;
  max_win: number;
};

export async function updateCardPricing(cardId: string, pricing: CardPricing): Promise<void> {
  await api(`/api/cards/${encodeURIComponent(cardId)}`, {
    method: "PUT",
    body: JSON.stringify(pricing),
  });
}

export async function assignCardToModel(cardId: string, modelId: string): Promise<void> {
  await api(`/api/cards/${encodeURIComponent(cardId)}`, {
    method: "PUT",
    body: JSON.stringify({ model_id: modelId }),
  });
}

/** Create an empty Video Flow draft for a new motion card, assigned to a model. */
export async function createMotionCardDraft(
  cardId: string,
  cardLabel: string,
  modelId: string,
): Promise<void> {
  const id = cardId.trim();
  const label = cardLabel.trim() || id;
  await api(`/api/video-flow/${encodeURIComponent(id)}/draft`, {
    method: "POST",
    body: JSON.stringify({
      image: "",
      theme: DEFAULT_THEME,
      background_motion_prompt: DEFAULT_BACKGROUND_MOTION_PROMPT,
      foreground_motion_prompt: DEFAULT_BACKGROUND_MOTION_PROMPT,
      dress_prompt: DEFAULT_DRESS_PROMPT,
      dress_reference_image: "",
      card_id: id,
      card_label: label,
      model_id: modelId.trim(),
      resolution: "720p",
      enhance_dress_prompt: true,
      tracker: "all",
      write_webm: false,
      compress_preset: "mobile",
      source_mode: "upload",
      source_prompt: "",
      face_image: "",
      bikini_image: "",
      base_image: "",
    }),
  });
}

export async function reorderModelCards(modelId: string, cardIds: string[]): Promise<void> {
  await api(`/api/models/${encodeURIComponent(modelId)}/cards/order`, {
    method: "PUT",
    body: JSON.stringify({ card_ids: cardIds }),
  });
}

export async function uploadModelAvatar(modelId: string, file: File): Promise<ModelInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(`/api/models/${encodeURIComponent(modelId)}/avatar`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ModelInfo>;
}

export async function uploadModelThemeAvatar(
  modelId: string,
  themeId: string,
  file: File,
): Promise<ModelInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(
    `/api/models/${encodeURIComponent(modelId)}/themes/${encodeURIComponent(themeId)}/avatar`,
    {
      method: "POST",
      body: form,
    },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ModelInfo>;
}

export async function deleteModelThemeAvatar(
  modelId: string,
  themeId: string,
): Promise<ModelInfo> {
  return api<ModelInfo>(
    `/api/models/${encodeURIComponent(modelId)}/themes/${encodeURIComponent(themeId)}/avatar`,
    { method: "DELETE" },
  );
}

async function uploadModelThemeFile(
  modelId: string,
  themeId: string,
  path: string,
  file: File,
): Promise<ModelInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(
    `/api/models/${encodeURIComponent(modelId)}/themes/${encodeURIComponent(themeId)}/${path}`,
    { method: "POST", body: form },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ModelInfo>;
}

/** Uploads this girl's movie sticker. A new clip clears her previous poster frame. */
export async function uploadModelThemeMovieSticker(
  modelId: string,
  themeId: string,
  file: File,
): Promise<ModelInfo> {
  return uploadModelThemeFile(modelId, themeId, "movie-sticker", file);
}

/** Uploads the still grabbed from this girl's movie sticker. */
export async function uploadModelThemeMovieStickerPoster(
  modelId: string,
  themeId: string,
  file: File,
): Promise<ModelInfo> {
  return uploadModelThemeFile(modelId, themeId, "movie-sticker-poster", file);
}

/** Removes this girl's movie sticker clip and poster for one theme. */
export async function deleteModelThemeMovieSticker(
  modelId: string,
  themeId: string,
): Promise<ModelInfo> {
  return api<ModelInfo>(
    `/api/models/${encodeURIComponent(modelId)}/themes/${encodeURIComponent(themeId)}/movie-sticker`,
    { method: "DELETE" },
  );
}

export async function uploadCardTrailer(cardId: string, file: File): Promise<{
  id: string;
  trailer?: string | null;
  trailerPoster?: string | null;
  theme_id?: string | null;
}> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(`/api/cards/${encodeURIComponent(cardId)}/trailer`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<{
    id: string;
    trailer?: string | null;
    trailerPoster?: string | null;
    theme_id?: string | null;
  }>;
}

export async function uploadCardTrailerPoster(cardId: string, file: File): Promise<{
  id: string;
  trailer?: string | null;
  trailerPoster?: string | null;
  motionPoster?: string | null;
}> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(
    `/api/cards/${encodeURIComponent(cardId)}/trailer-poster`,
    {
      method: "POST",
      body: form,
    },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<{
    id: string;
    trailer?: string | null;
    trailerPoster?: string | null;
    motionPoster?: string | null;
  }>;
}

export async function uploadCardMotionPoster(cardId: string, file: File): Promise<{
  id: string;
  trailer?: string | null;
  trailerPoster?: string | null;
  motionPoster?: string | null;
}> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(
    `/api/cards/${encodeURIComponent(cardId)}/motion-poster`,
    {
      method: "POST",
      body: form,
    },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<{
    id: string;
    trailer?: string | null;
    trailerPoster?: string | null;
    motionPoster?: string | null;
  }>;
}

export async function deleteCardTrailer(cardId: string): Promise<{
  id: string;
  trailer?: string | null;
  trailerPoster?: string | null;
}> {
  return api<{ id: string; trailer?: string | null; trailerPoster?: string | null }>(
    `/api/cards/${encodeURIComponent(cardId)}/trailer`,
    { method: "DELETE" },
  );
}

export async function uploadModelFlagSvg(modelId: string, file: File): Promise<ModelInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(`/api/models/${encodeURIComponent(modelId)}/flag`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ModelInfo>;
}

export async function deleteModelFlagSvg(modelId: string): Promise<ModelInfo> {
  return api<ModelInfo>(`/api/models/${encodeURIComponent(modelId)}/flag`, {
    method: "DELETE",
  });
}

export async function uploadModelVideo(
  modelId: string,
  kind: ModelVideoKind,
  file: File,
): Promise<ModelInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(
    `/api/models/${encodeURIComponent(modelId)}/${kind}`,
    {
      method: "POST",
      body: form,
    },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ModelInfo>;
}

export async function uploadModelPackFace(modelId: string, file: File): Promise<ModelInfo> {
  return uploadModelVideo(modelId, "pack-face", file);
}

export async function uploadModelPackFace2(modelId: string, file: File): Promise<ModelInfo> {
  return uploadModelVideo(modelId, "pack-face-2", file);
}

export async function uploadModelSwipe(modelId: string, file: File): Promise<ModelInfo> {
  return uploadModelVideo(modelId, "swipe", file);
}

export async function uploadModelSwipePoster(
  modelId: string,
  file: File,
): Promise<ModelInfo> {
  return uploadModelPoster(modelId, "swipe-poster", file);
}

export async function uploadModelCover(modelId: string, file: File): Promise<ModelInfo> {
  return uploadModelPoster(modelId, "cover", file);
}

/** Workspace path the video flow sends when this girl has a main picture. */
export function modelMainPictureWorkspacePath(model: {
  id: string;
  mainPictureUrl?: string | null;
}): string {
  const id = model.id.trim();
  const url = model.mainPictureUrl?.trim() || "";
  if (!id || !url) return "";
  const filename = url.split("/").pop()?.split("?")[0] ?? "";
  if (!filename) return "";
  return `public/models/${id}/${filename}`;
}

export async function fetchModelMainPicturePath(modelId: string): Promise<string> {
  const id = modelId.trim();
  if (!id) return "";
  const models = await fetchModels();
  const model = models.find((entry) => entry.id === id);
  return model ? modelMainPictureWorkspacePath(model) : "";
}

export async function uploadModelMainPicture(modelId: string, file: File): Promise<ModelInfo> {
  return uploadModelPoster(modelId, "main-picture", file);
}

export async function uploadModelProfileDress(
  modelId: string,
  file: File,
): Promise<ModelInfo> {
  return uploadModelPoster(modelId, "profile-dress", file);
}

export async function uploadModelPoster(
  modelId: string,
  kind: ModelPosterKind,
  file: File,
): Promise<ModelInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(
    `/api/models/${encodeURIComponent(modelId)}/${kind}`,
    {
      method: "POST",
      body: form,
    },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ModelInfo>;
}

export async function uploadCardPhoto(cardId: string, file: File): Promise<PhotoInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(`/api/cards/${encodeURIComponent(cardId)}/photos`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<PhotoInfo>;
}

export async function deleteCardPhoto(cardId: string, photoId: string): Promise<void> {
  await api(`/api/cards/${encodeURIComponent(cardId)}/photos/${encodeURIComponent(photoId)}`, {
    method: "DELETE",
  });
}

export type PhotoScratchLayerType = "background" | "bikini" | "clothes";

export type PhotoScratchImageChoice = {
  model: string;
  label: string;
  src: string;
};

export type PhotoScratchSlot = {
  id: string;
  label: string;
  background?: string;
  bikini?: string;
  clothes?: string;
  pending_bg?: string;
  pending_bikini?: string;
  pending_clothes?: string;
  pending_bg_choices?: PhotoScratchImageChoice[];
  pending_bikini_choices?: PhotoScratchImageChoice[];
  pending_clothes_choices?: PhotoScratchImageChoice[];
  /** Optional per-slot prompts for each layer. */
  prompt_background?: string;
  prompt_bikini?: string;
  prompt_clothes?: string;
  /** Clothes reference image (workspace path or URL); captioned into the top prompt. */
  clothes_ref?: string;
  /** Whole-number price shown in the game UI; copied to the catalog on publish. */
  card_price?: number | null;
  /** Catalog visibility once this slot is published as a photo game. */
  status?: CardStatus;
  /** Per-slot static photo mesh URL (not the motion-card video mesh). */
  mesh?: string;
  has_symbols?: boolean;
  /** Bikini + clothes are RGBA cutouts (girl without background). */
  has_cutout?: boolean;
  /** Derived cutout PNG URLs — originals stay on bikini/clothes. */
  bikini_cutout?: string;
  clothes_cutout?: string;
  /** Pristine pre-zoom cutouts for Zooming live preview. */
  bikini_cutout_src?: string;
  clothes_cutout_src?: string;
  /** Top warped onto bikini pose (before cutout). */
  has_match?: boolean;
  clothes_matched?: string;
  /** Difference blend (|bikini − matched|) for Match QA. */
  match_overlay?: string;
  /** 50/50 mixed blend of bikini + matched top. */
  match_blend?: string;
  match_pose_ok?: boolean;
  match_iou?: number | null;
  match_method?: string | null;
  /** Adjust step confirmed (or cutout already exists). */
  has_adjust?: boolean;
  /** Last manual nudge from match_meta. */
  match_nudge_scale?: number | null;
  match_nudge_tx?: number | null;
  match_nudge_ty?: number | null;
  /** Zooming step confirmed (or legacy meshed slot). */
  has_zoom?: boolean;
  /** Last zoom applied to cutouts (from zoom_meta). */
  zoom_scale?: number | null;
  zoom_tx?: number | null;
  zoom_ty?: number | null;
};

const SLOT_PROMPT_KEY: Record<PhotoScratchLayerType, keyof PhotoScratchSlot> = {
  background: "prompt_background",
  bikini: "prompt_bikini",
  clothes: "prompt_clothes",
};

export function slotLayerPrompt(
  slot: PhotoScratchSlot,
  layer: PhotoScratchLayerType,
): string {
  const value = slot[SLOT_PROMPT_KEY[layer]];
  return typeof value === "string" ? value.trim() : "";
}

/** Default AI prompts (mirrors backend/services/grok.py). Theme is filled from the card theme. */
export function defaultPhotoScratchPrompt(
  layer: PhotoScratchLayerType,
  theme: string,
  options?: { withBackground?: boolean },
): string {
  const scenery = theme.trim() || "stylish";
  if (layer === "background") {
    return (
      `Empty ${scenery} themed room/scene backdrop only — no people, no faces, no body. ` +
      "No furniture and no props — no chairs, desks, tables, sofas, beds, counters, or objects. " +
      "Bare themed walls and floor only. " +
      "Photorealistic, soft professional lighting, 9:16 vertical, suitable as a scratch-card background plate."
    );
  }
  if (layer === "bikini") {
    if (options?.withBackground) {
      return (
        `Composite edit with two references: (1) the ENVIRONMENT / room to keep, ` +
        `(2) the WOMAN whose identity to keep. Put the exact same woman from reference 2 ` +
        `into the full scene from reference 1. Completely replace her original plain wall / ` +
        `studio backdrop. She wears a flattering ${scenery} bikini/swimwear. ` +
        `Each picture gets its own pose and position in the frame (the backend picks a new one ` +
        `every time, not a fixed pose for photo 1, photo 2, and so on). Keep only face, identity, ` +
        `hair, skin tone, and body proportions — do NOT copy her source pose or camera crop. ` +
        "She stands on the floor and does not touch, lean on, sit on, or hold any furniture or object. " +
        "Full body, photorealistic, 9:16. Do not invent a different woman."
      );
    }
    return (
      `Using this exact same woman from the reference image, change her outfit to a ` +
      `flattering ${scenery} bikini/swimwear and restage her with a new pose and a new ` +
      `position in the frame (the backend picks a fresh one each generation). ` +
      `Keep face, identity, hair, skin tone, and body proportions. ` +
      `Clean studio / transparent-friendly backdrop. Full body, photorealistic, 9:16. ` +
      "Do not invent a different woman."
    );
  }
  return (
    `Using this exact same woman, pose, framing, and background, change only her outfit ` +
    `to a fully clothed ${scenery} costume/dress suitable for a scratch-card top layer. ` +
    `Make the costume a little bigger / fuller than skintight: slightly looser sleeves, ` +
    `bodice, and skirt so fabric covers a bit past the bikini silhouette. OPAQUE full ` +
    `coverage — no sheer fabric, no open zipper, no see-through panels. The bikini must ` +
    `be completely hidden; no bikini print or skin where clothing should be. ` +
    `Keep face, identity, hair, skin, hands, body pose, camera angle, and the entire ` +
    `background identical. Lock every limb: same arm angles, elbow bends, hand positions, ` +
    `hip stance, and leg placement as the reference — do not raise, lower, or shift either ` +
    `arm. FRONT VIEW ONLY — she faces the camera as in the reference. Do NOT show her ` +
    `back, rear shoulder, spine, or buttocks, and do NOT twist the torso so one side ` +
    `looks like a back view. If an arm is raised (hand in hair), keep that exact raised ` +
    `arm silhouette — only change fabric; no second sleeve or back-of-body fill in the ` +
    `armpit. Exactly one left arm and one right arm — no ghost limbs or duplicate sleeves. ` +
    `Only replace the bikini with clothing; do not restage the body. ` +
    `EXPOSURE LOCK — keep the exact same bright exposure and lighting as the reference; ` +
    `do not darken the image, lower brightness, or crush shadows even if the outfit is dark. ` +
    `FACE LOCK — keep her face identical to the reference: same eyes, nose, mouth, and ` +
    `expression. No horizontal seams, smears, double mouths, or sliced nose. Keep her ` +
    `face sharp and in focus — clear eyes, natural skin detail, not soft or ` +
    `airbrushed-blurry. Photorealistic, 9:16 framing. Do not invent a different woman ` +
    "or move the camera."
  );
}

export type PhotoScratchVariationOption = {
  label: string;
  text: string;
};

export type PhotoScratchVariationCatalog = {
  poses: PhotoScratchVariationOption[];
  scenes: PhotoScratchVariationOption[];
  placements: PhotoScratchVariationOption[];
};

export type PhotoScratchVariationChoice = {
  slot_id: string;
  pose: string;
  scene: string;
  placement: string;
};

export async function fetchPhotoScratchVariationCatalog(): Promise<PhotoScratchVariationCatalog> {
  return api<PhotoScratchVariationCatalog>("/api/photo-scratch/variations");
}

export async function savePhotoScratchVariationCatalog(
  catalog: PhotoScratchVariationCatalog,
): Promise<PhotoScratchVariationCatalog> {
  return api<PhotoScratchVariationCatalog>("/api/photo-scratch/variations", {
    method: "PUT",
    body: JSON.stringify(catalog),
  });
}

/** A model's group of 10 photo-scratch slots. Not tied to any motion card. */
export type PhotoSet = {
  id: string;
  label: string;
  model_id: string | null;
  theme_id: string | null;
  sort_order: number;
  done: number;
  draft: number;
  mesh_count: number;
  symbols_count: number;
  published: number;
  poster: string | null;
};

export async function fetchPhotoSets(modelId = ""): Promise<PhotoSet[]> {
  const params = modelId.trim() ? `?model=${encodeURIComponent(modelId.trim())}` : "";
  const data = await api<{ sets: PhotoSet[] }>(`/api/photo-sets${params}`);
  return data.sets;
}

export async function createPhotoSet(input: {
  model_id: string;
  theme_id?: string | null;
  label?: string;
}): Promise<PhotoSet> {
  return api<PhotoSet>("/api/photo-sets", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updatePhotoSet(
  setId: string,
  patch: { label?: string; theme_id?: string | null },
): Promise<PhotoSet> {
  return api<PhotoSet>(`/api/photo-sets/${encodeURIComponent(setId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function deletePhotoSet(setId: string): Promise<void> {
  await api(`/api/photo-sets/${encodeURIComponent(setId)}`, { method: "DELETE" });
}

export async function fetchPhotoScratchSlots(
  setId: string,
  theme = "",
): Promise<PhotoScratchSlot[]> {
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  const data = await api<{ slots: PhotoScratchSlot[] }>(
    `/api/photo-sets/${encodeURIComponent(setId)}${params}`,
  );
  return data.slots;
}

export async function generatePhotoScratchLayer(
  setId: string,
  layer: PhotoScratchLayerType,
  theme: string,
  provider: string,
  imageModel: string,
  sourceImage = "",
  slotId = "",
  prompt = "",
  count = 10,
  fillEmptyOnly = true,
  variations: PhotoScratchVariationChoice[] = [],
  approve = true,
): Promise<{ id: string; status: string }> {
  return api(`/api/photo-sets/${encodeURIComponent(setId)}/generate`, {
    method: "POST",
    body: JSON.stringify({
      theme,
      count: slotId ? 1 : count,
      provider,
      image_model: imageModel,
      layer,
      image: sourceImage,
      slot_id: slotId,
      prompt,
      fill_empty_only: slotId ? false : fillEmptyOnly,
      variations,
      approve,
    }),
  });
}

/** @deprecated Prefer generatePhotoScratchLayer(setId, "background", ...) */
export async function generatePhotoScratchBackgrounds(
  cardId: string,
  theme: string,
  provider: string,
  imageModel: string,
): Promise<{ id: string; status: string }> {
  return generatePhotoScratchLayer(cardId, "background", theme, provider, imageModel);
}

export async function uploadPhotoScratchLayer(
  setId: string,
  slotId: string,
  layer: PhotoScratchLayerType,
  file: File,
  theme = "",
): Promise<PhotoScratchSlot> {
  const form = new FormData();
  form.append("file", file);
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  const response = await operatorFetch(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/${layer}${params}`,
    { method: "POST", body: form },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<PhotoScratchSlot>;
}

export async function deletePhotoScratchLayer(
  setId: string,
  slotId: string,
  layer: PhotoScratchLayerType,
  theme = "",
): Promise<PhotoScratchSlot> {
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  return api<PhotoScratchSlot>(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/${layer}${params}`,
    { method: "DELETE" },
  );
}

export async function approvePhotoScratchLayer(
  setId: string,
  slotId: string,
  layer: PhotoScratchLayerType,
  theme = "",
  choice = "",
): Promise<PhotoScratchSlot> {
  const search = new URLSearchParams({ layer });
  if (theme.trim()) search.set("theme", theme.trim());
  if (choice.trim()) search.set("choice", choice.trim());
  return api<PhotoScratchSlot>(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/approve-layer?${search}`,
    { method: "POST" },
  );
}

export async function rejectPhotoScratchLayer(
  setId: string,
  slotId: string,
  layer: PhotoScratchLayerType,
  theme = "",
): Promise<PhotoScratchSlot> {
  const search = new URLSearchParams({ layer });
  if (theme.trim()) search.set("theme", theme.trim());
  return api<PhotoScratchSlot>(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/reject-layer?${search}`,
    { method: "POST" },
  );
}

export async function setPhotoScratchSlotPrompt(
  setId: string,
  slotId: string,
  layer: PhotoScratchLayerType,
  prompt: string,
  theme = "",
): Promise<PhotoScratchSlot> {
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  return api<PhotoScratchSlot>(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/prompt${params}`,
    {
      method: "PATCH",
      body: JSON.stringify({ layer, prompt }),
    },
  );
}

/** Set (or clear, when `image` is empty) the clothes reference; empty `slotId` = every slot. */
export async function setPhotoScratchClothesRef(
  setId: string,
  image: string,
  slotId = "",
  theme = "",
): Promise<PhotoScratchSlot[]> {
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  const data = await api<{ slots: PhotoScratchSlot[] }>(
    `/api/photo-sets/${encodeURIComponent(setId)}/clothes-ref${params}`,
    {
      method: "PATCH",
      body: JSON.stringify({ image: image.trim(), slot_id: slotId }),
    },
  );
  return data.slots;
}

/** Matches the backend `CARD_PRICE_MAX` (Postgres INTEGER ceiling). */
export const CARD_PRICE_MAX = 2_147_483_647;

export async function setPhotoScratchSlotPrice(
  setId: string,
  slotId: string,
  cardPrice: number | null,
  theme = "",
): Promise<PhotoScratchSlot> {
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  return api<PhotoScratchSlot>(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/price${params}`,
    {
      method: "PATCH",
      body: JSON.stringify({ card_price: cardPrice }),
    },
  );
}

export async function publishPhotoScratchGame(
  setId: string,
  slotId = "",
): Promise<{
  published: number;
  set_id: string;
  first_id?: string | null;
  slot_id?: string | null;
}> {
  const params = slotId.trim()
    ? `?slot_id=${encodeURIComponent(slotId.trim())}`
    : "";
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/publish-game${params}`,
    { method: "POST" },
  );
}

export function photoScratchPlayHref(setId: string, slotEntryId?: string | null): string {
  const id = (slotEntryId || setId).trim();
  if (!id) return "/photo-scratch";
  return `/photo-scratch?card=${encodeURIComponent(id)}`;
}

export function photoScratchSlotPlayHref(setId: string, slotId: string): string {
  return photoScratchPlayHref(`${setId.trim()}_${slotId.trim()}`);
}

export function photoScratchSlotIsDone(slot: PhotoScratchSlot): boolean {
  return Boolean(
    slot.background &&
      slot.bikini &&
      slot.clothes &&
      slot.has_match &&
      slot.has_cutout &&
      slot.has_zoom &&
      slot.mesh &&
      slot.has_symbols,
  );
}

export async function matchPhotoScratchSlot(
  setId: string,
  slotId: string,
  theme = "",
  options?: {
    relock?: boolean;
    scale?: number;
    tx?: number;
    ty?: number;
    confirmAdjust?: boolean;
    asIs?: boolean;
  },
): Promise<{ id: string; status: string }> {
  const params = new URLSearchParams();
  if (theme.trim()) params.set("theme", theme.trim());
  if (options?.relock) params.set("relock", "true");
  if (options?.asIs) params.set("as_is", "true");
  if (options?.scale != null) params.set("scale", String(options.scale));
  if (options?.tx != null) params.set("tx", String(options.tx));
  if (options?.ty != null) params.set("ty", String(options.ty));
  if (options?.confirmAdjust) params.set("confirm_adjust", "true");
  const q = params.toString() ? `?${params.toString()}` : "";
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/match${q}`,
    { method: "POST" },
  );
}

export async function confirmPhotoScratchSlotAdjust(
  setId: string,
  slotId: string,
  theme = "",
): Promise<PhotoScratchSlot> {
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/confirm-adjust${params}`,
    { method: "POST" },
  );
}

export async function cutoutPhotoScratchSlot(
  setId: string,
  slotId: string,
  theme = "",
): Promise<{ id: string; status: string }> {
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/cutout${params}`,
    { method: "POST" },
  );
}

export async function zoomPhotoScratchSlot(
  setId: string,
  slotId: string,
  theme = "",
  options?: {
    scale?: number;
    tx?: number;
    ty?: number;
    apply?: boolean;
    confirm?: boolean;
  },
): Promise<PhotoScratchSlot> {
  const params = new URLSearchParams();
  if (theme.trim()) params.set("theme", theme.trim());
  if (options?.scale != null) params.set("scale", String(options.scale));
  if (options?.tx != null) params.set("tx", String(options.tx));
  if (options?.ty != null) params.set("ty", String(options.ty));
  if (options?.apply) params.set("apply", "true");
  if (options?.confirm) params.set("confirm", "true");
  const q = params.toString() ? `?${params.toString()}` : "";
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/zoom${q}`,
    { method: "POST" },
  );
}

export async function generatePhotoScratchSlotMesh(
  setId: string,
  slotId: string,
  theme = "",
): Promise<{ id: string; status: string }> {
  const params = theme.trim() ? `?theme=${encodeURIComponent(theme.trim())}` : "";
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/mesh${params}`,
    { method: "POST" },
  );
}

export async function fetchPhotoScratchSlotSymbols(
  setId: string,
  slotId: string,
): Promise<{ points: Array<{ u: number; v: number }>; required: number; complete: boolean }> {
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/symbol-points`,
  );
}

export async function savePhotoScratchSlotSymbols(
  setId: string,
  slotId: string,
  points: Array<{ u: number; v: number }>,
): Promise<PhotoScratchSlot> {
  return api(
    `/api/photo-sets/${encodeURIComponent(setId)}/${encodeURIComponent(slotId)}/symbol-points`,
    {
      method: "POST",
      body: JSON.stringify({ points }),
    },
  );
}

/** @deprecated Prefer approvePhotoScratchLayer(setId, slotId, "background", ...) */
export async function approvePhotoScratchBg(
  cardId: string,
  slotId: string,
  theme = "",
): Promise<PhotoScratchSlot> {
  return approvePhotoScratchLayer(cardId, slotId, "background", theme);
}

/** @deprecated Prefer rejectPhotoScratchLayer(cardId, slotId, "background", ...) */
export async function rejectPhotoScratchBg(
  cardId: string,
  slotId: string,
  theme = "",
): Promise<PhotoScratchSlot> {
  return rejectPhotoScratchLayer(cardId, slotId, "background", theme);
}
