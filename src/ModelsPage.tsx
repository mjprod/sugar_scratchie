import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Images,
  Import,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
  Upload,
  UserRound,
  X,
} from "lucide-react";
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Container,
  Dialog,
  Flex,
  Grid,
  Heading,
  Popover,
  Select,
  Table,
  Text,
  TextField,
} from "@radix-ui/themes";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "./shared/api";
import { hrefWithModel, writeCurrentModelId } from "./shared/currentModel";
import {
  COUNTRY_FLAG_OPTIONS,
  countryFlagSvgUrl,
  fetchCountryFlagFile,
} from "./shared/countryFlags";
import { suggestCardId } from "./shared/groupCards";
import { inferThemeFromLabel, themeKey } from "./game/session";
import {
  assignCardToModel,
  createModel,
  createMotionCardDraft,
  deleteCard,
  deleteModel,
  deleteModelFlagSvg,
  fetchModels,
  fetchPhotoScratchSlots,
  photoScratchPlayHref,
  reorderModelCards,
  updateCardPricing,
  updateCardStatus,
  updateModel,
  uploadCardTrailer,
  uploadCardTrailerPoster,
  uploadCardMotionPoster,
  uploadModelAvatar,
  uploadModelFlagSvg,
  uploadModelThemeAvatar,
  uploadModelVideo,
  uploadModelPoster,
  uploadModelCover,
  uploadModelMainPicture,
  CARD_STATUS_OPTIONS,
  INFLUENCER_STATUS_OPTIONS,
  MODEL_SOCIAL_FIELDS,
  MODEL_VIDEO_POSTER_KIND,
  cardStatusOf,
  influencerStatusOf,
  setPhotoScratchSlotStatus,
  deleteModelThemeMovieSticker,
  uploadModelThemeMovieSticker,
  uploadModelThemeMovieStickerPoster,
  type CardPricing,
  type CardStatus,
  type InfluencerStatus,
  type CardTier,
  type ModelInfo,
  type ModelSocialKey,
  type ModelVideoKind,
  type PhotoInfo,
  type PhotoScratchSlot,
} from "./shared/models";
import { CardPricingControl, CardTierBadge } from "./CardPricingControl";
import {
  fetchThemes,
  uploadThemeMovieSticker,
  uploadThemeMovieStickerPoster,
  uploadThemePhotoSticker,
  uploadThemePoster,
  type ThemeInfo,
} from "./shared/themes";
import {
  labelFromProjectId,
  PROJECT_ID_PATTERN,
  slugifyProjectId,
  type VideoFlowProject,
} from "./videoFlow/projects";
import { captureVideoFirstFrame, captureVideoSrcFirstFrame, dataUrlToFile } from "./shared/media";
import { InfluencerN8nButton } from "./InfluencerN8nDialog";
import { loadModelQueueSpots, ModelQueueLink, type ModelQueueSpot } from "./modelQueue";
import { OperatorStatusBar } from "./OperatorStatusBar";
import { ModelVideoSlot } from "./ModelVideoSlot";
import { previewSource } from "./videoFlow/ui";

function modelVideoPosterKey(modelId: string, kind: ModelVideoKind) {
  return `${modelId}:${kind}`;
}

type CardInfo = {
  id: string;
  label: string;
  model_id?: string | null;
  sort_order?: number;
  /** Workspace-relative or public path to background.mp4 (from /api/cards). */
  background?: string;
  /** Workspace-relative or public path to foreground.mp4 (from /api/cards). */
  foreground?: string;
  photos?: PhotoInfo[];
  /** Slots with 3 layers + per-slot photo mesh + symbols. */
  photo_scratch_done?: number;
  /** Slots with any layer present but not fully done. */
  photo_scratch_draft?: number;
  /** Slots that have a photo-scratch mesh.json (not motion-card). */
  photo_scratch_mesh_count?: number;
  /** Slots that have 16 symbol points on their photo mesh. */
  photo_scratch_symbols_count?: number;
  /** True when this row is a Video Flow draft that has not been published as a card yet. */
  draft?: boolean;
  /** Theme from the card's Video Flow draft (scenery + costume), when one exists. */
  theme?: string;
  /** Catalog theme id persisted on card meta (e.g. "police"). */
  theme_id?: string | null;
  /** Collection trailer preview URL when uploaded. */
  trailer?: string | null;
  /** First-frame poster for the trailer. */
  trailerPoster?: string | null;
  /** First-frame poster for the motion clip (foreground/background). */
  motionPoster?: string | null;
  /** Diamonds; `price` is the first play (unlock for premium / ultra). */
  price?: number;
  tier?: CardTier;
  replay_price?: number;
  max_win?: number;
  /** published in the store, or unpublished while owners keep what they own. */
  status?: CardStatus;
};

/** Published photo card from `/api/photo-scratch` — owned by model + theme, not a motion child. */
type PublishedPhotoInfo = {
  id: string;
  card_id: string;
  slot_id: string;
  label: string;
  background?: string;
  bikini?: string;
  clothes?: string;
  mesh?: string;
  model_id?: string | null;
  theme_id?: string | null;
  status?: CardStatus;
};

function modelSocials(model: ModelInfo): Record<ModelSocialKey, string> {
  return {
    instagramUrl: model.instagramUrl?.trim() ?? "",
    tiktokUrl: model.tiktokUrl?.trim() ?? "",
    xUrl: model.xUrl?.trim() ?? "",
    onlyfansUrl: model.onlyfansUrl?.trim() ?? "",
  };
}

function cardPricing(card: CardInfo): CardPricing {
  return {
    tier: card.tier ?? "standard",
    price: card.price ?? 0,
    replay_price: card.replay_price ?? 0,
    max_win: card.max_win ?? 0,
  };
}

function slotLayersComplete(slot: PhotoScratchSlot): boolean {
  return Boolean(slot.background && slot.bikini && slot.clothes);
}

function slotHasAnyLayer(slot: PhotoScratchSlot): boolean {
  return Boolean(
    slot.background ||
      slot.bikini ||
      slot.clothes ||
      slot.pending_bg ||
      slot.pending_bikini ||
      slot.pending_clothes,
  );
}

function slotIsDone(slot: PhotoScratchSlot): boolean {
  return Boolean(
    slotLayersComplete(slot) &&
      slot.has_match &&
      slot.has_cutout &&
      slot.has_zoom &&
      slot.mesh &&
      slot.has_symbols,
  );
}

function photoScratchCountsFromSlots(slots: PhotoScratchSlot[]): {
  photo_scratch_done: number;
  photo_scratch_draft: number;
  photo_scratch_mesh_count: number;
  photo_scratch_symbols_count: number;
} {
  let done = 0;
  let draft = 0;
  let mesh = 0;
  let symbols = 0;
  for (const slot of slots) {
    if (slot.mesh) mesh += 1;
    if (slot.has_symbols) symbols += 1;
    if (!slotHasAnyLayer(slot)) continue;
    if (slotIsDone(slot)) done += 1;
    else draft += 1;
  }
  return {
    photo_scratch_done: done,
    photo_scratch_draft: draft,
    photo_scratch_mesh_count: mesh,
    photo_scratch_symbols_count: symbols,
  };
}

const iconProps = { size: 16, strokeWidth: 2 } as const;

function playCardHref(modelId: string, cardId: string): string {
  return `/?model=${encodeURIComponent(modelId)}&card=${encodeURIComponent(cardId)}`;
}

function playAllHref(modelId: string): string {
  return `/?model=${encodeURIComponent(modelId)}`;
}

function editCardHref(cardId: string, modelId = ""): string {
  const params = new URLSearchParams({ card: cardId });
  if (modelId.trim()) params.set("model", modelId.trim());
  return `/dashboard/video-flow/run?${params.toString()}`;
}

function motionCardVideoSrc(card: CardInfo): string {
  // Prefer foreground (the moving performer) for the motion-card miniature.
  const raw = card.foreground?.trim() || card.background?.trim() || "";
  return raw ? previewSource(raw) : "";
}

/** Open Picture Flow to edit one published photo (workshop still keyed by card_id + slot). */
function photoEditHref(photo: PublishedPhotoInfo): string {
  const cardId = photo.card_id?.trim() || "";
  const slotId = photo.slot_id?.trim() || "";
  if (!cardId) return photoScratchPlayHref(photo.id);
  const base = `/dashboard/picture-flow?card=${encodeURIComponent(cardId)}`;
  return slotId ? `${base}&slot=${encodeURIComponent(slotId)}` : base;
}

function modelDetailHref(modelId: string): string {
  return `/dashboard/models?model=${encodeURIComponent(modelId)}`;
}

function readSelectedModelId(): string {
  return new URLSearchParams(window.location.search).get("model")?.trim() ?? "";
}

function modelInitial(label: string, id: string): string {
  const source = (label.trim() || id.trim() || "?").charAt(0);
  return source.toLowerCase();
}

function modelDisplayTitle(model: ModelInfo): string {
  return model.influencerName?.trim() || model.label;
}

/** Plain-text title with emoji flag for selects / strings (no SVG). */
function modelDisplayTitleWithFlag(model: ModelInfo): string {
  const name = modelDisplayTitle(model);
  if (model.influencerFlagSvg) return name;
  const flag = model.influencerFlag?.trim();
  return flag ? `${flag} ${name}` : name;
}

function modelLocationLine(model: ModelInfo): string {
  const city = model.influencerCity?.trim() ?? "";
  const country = model.influencerCountry?.trim() ?? "";
  if (city && country) return `${city}, ${country}`;
  return city || country;
}

function parseTagInput(value: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of value.split(",")) {
    const tag = part.trim().toLowerCase();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function formatTagsInput(tags: string[] | null | undefined): string {
  return (tags ?? []).join(", ");
}

function modelTags(model: ModelInfo): string[] {
  return model.tags ?? [];
}

const PRESET_MODEL_TAGS = ["featured", "new", "vip", "exclusive", "latina"];

const TAG_COLORS = [
  "crimson",
  "pink",
  "plum",
  "violet",
  "indigo",
  "cyan",
  "teal",
  "amber",
  "orange",
] as const;

function tagColor(tag: string): (typeof TAG_COLORS)[number] {
  let hash = 0;
  for (let i = 0; i < tag.length; i += 1) {
    hash = (hash * 31 + tag.charCodeAt(i)) >>> 0;
  }
  return TAG_COLORS[hash % TAG_COLORS.length]!;
}

function mergeTagSuggestions(existing: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of [...PRESET_MODEL_TAGS, ...existing]) {
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function modelGradientCss(
  startRaw: string | null | undefined,
  endRaw: string | null | undefined,
): string {
  const start = startRaw?.trim() ?? "";
  const end = endRaw?.trim() ?? "";
  if (!start && !end) return "";
  if (start && end) return `linear-gradient(90deg, ${start}, ${end})`;
  return start || end;
}

function normalizeHexColor(value: string): string {
  const raw = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
    const [, a, b, c] = raw;
    return `#${a}${a}${b}${b}${c}${c}`.toLowerCase();
  }
  return "#000000";
}

function ColorField({
  busy,
  label,
  value,
  onChange,
}: {
  busy: boolean;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const pickerValue = normalizeHexColor(value || "#000000");
  return (
    <label>
      <Text as="div" mb="1" size="1" weight="medium">
        {label}
      </Text>
      <Flex align="center" gap="2">
        <input
          disabled={busy}
          type="color"
          value={pickerValue}
          onChange={(event) => onChange(event.currentTarget.value)}
          style={{
            width: 36,
            height: 32,
            padding: 0,
            border: "1px solid var(--gray-a6)",
            borderRadius: 6,
            background: "transparent",
            cursor: busy ? "not-allowed" : "pointer",
          }}
        />
        <TextField.Root
          disabled={busy}
          placeholder="#ff8fab"
          style={{ flex: 1 }}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      </Flex>
    </label>
  );
}

function sortModelCards(cards: CardInfo[]): CardInfo[] {
  return [...cards].sort((a, b) => {
    // Published cards keep sort_order; drafts sort after them by id.
    if (Boolean(a.draft) !== Boolean(b.draft)) return a.draft ? 1 : -1;
    const orderA = a.sort_order ?? 0;
    const orderB = b.sort_order ?? 0;
    if (orderA !== orderB) return orderA - orderB;
    return a.id.localeCompare(b.id);
  });
}

const PREFERRED_THEME_ORDER = ["Police", "Teacher", "Nurse", "Gym", "Firegirl"] as const;
const UNTHEMED_LABEL = "Unthemed";

/** Resolve a card's THEME category for grouping (draft theme → label hints → Unthemed). */
function resolveCardTheme(card: CardInfo): string {
  const fromDraft = card.theme?.trim();
  if (fromDraft) return fromDraft;
  return inferThemeFromLabel(card.label) ?? UNTHEMED_LABEL;
}

function resolveThemeCatalogId(themeLabel: string, catalog: ThemeInfo[]): string | null {
  const key = themeKey(themeLabel);
  const match = catalog.find(
    (theme) => theme.id === key || themeKey(theme.label) === key,
  );
  return match?.id ?? null;
}

type ThemeCardGroup = {
  theme: string;
  cards: CardInfo[];
  /** Set when the group exists only because of photos (no motion cards). */
  themeId?: string | null;
};

function groupCardsByTheme(
  cards: CardInfo[],
  preferredOrder: string[] = [...PREFERRED_THEME_ORDER],
): ThemeCardGroup[] {
  const groups = new Map<string, ThemeCardGroup>();
  const order: string[] = [];

  for (const card of cards) {
    const theme = resolveCardTheme(card);
    const key = themeKey(theme);
    let group = groups.get(key);
    if (!group) {
      group = { theme, cards: [] };
      groups.set(key, group);
      order.push(key);
    }
    group.cards.push(card);
  }

  const preferredKeys = preferredOrder.map((theme) => themeKey(theme));
  const preferredRank = new Map(preferredKeys.map((key, index) => [key, index]));

  order.sort((a, b) => {
    const unthemedKey = themeKey(UNTHEMED_LABEL);
    if (a === unthemedKey) return 1;
    if (b === unthemedKey) return -1;
    const rankA = preferredRank.get(a);
    const rankB = preferredRank.get(b);
    if (rankA != null && rankB != null) return rankA - rankB;
    if (rankA != null) return -1;
    if (rankB != null) return 1;
    return (groups.get(a)?.theme ?? a).localeCompare(groups.get(b)?.theme ?? b);
  });

  return order.map((key) => groups.get(key)!);
}

/** Motion theme groups plus photo-only themes so photos aren’t trapped behind motion cards. */
function themeGroupsForModel(
  modelCards: CardInfo[],
  photos: PublishedPhotoInfo[],
  modelId: string,
  themeCatalog: ThemeInfo[],
  preferredOrder: string[],
): ThemeCardGroup[] {
  const groups = groupCardsByTheme(modelCards, preferredOrder);
  const coveredKeys = new Set(groups.map((group) => themeKey(group.theme)));
  const coveredThemeIds = new Set<string>();
  for (const group of groups) {
    const themeId =
      group.cards.find((card) => card.theme_id)?.theme_id?.trim() ||
      resolveThemeCatalogId(group.theme, themeCatalog);
    if (themeId) coveredThemeIds.add(themeId);
  }

  let needsUnthemed = false;
  const extras: ThemeCardGroup[] = [];
  for (const photo of photos) {
    if ((photo.model_id ?? "") !== modelId) continue;
    const themeId = photo.theme_id?.trim() || "";
    if (!themeId) {
      needsUnthemed = true;
      continue;
    }
    if (coveredThemeIds.has(themeId)) continue;
    const theme = themeCatalog.find((entry) => entry.id === themeId);
    const label = theme?.label?.trim() || themeId;
    const key = themeKey(label);
    if (coveredKeys.has(key)) continue;
    coveredKeys.add(key);
    coveredThemeIds.add(themeId);
    extras.push({ theme: label, cards: [], themeId });
  }

  if (needsUnthemed && !coveredKeys.has(themeKey(UNTHEMED_LABEL))) {
    extras.push({ theme: UNTHEMED_LABEL, cards: [], themeId: null });
  }

  if (extras.length === 0) return groups;

  const preferredKeys = preferredOrder.map((theme) => themeKey(theme));
  const preferredRank = new Map(preferredKeys.map((key, index) => [key, index]));
  const merged = [...groups, ...extras];
  merged.sort((a, b) => {
    const keyA = themeKey(a.theme);
    const keyB = themeKey(b.theme);
    const unthemedKey = themeKey(UNTHEMED_LABEL);
    if (keyA === unthemedKey) return 1;
    if (keyB === unthemedKey) return -1;
    const rankA = preferredRank.get(keyA);
    const rankB = preferredRank.get(keyB);
    if (rankA != null && rankB != null) return rankA - rankB;
    if (rankA != null) return -1;
    if (rankB != null) return 1;
    return a.theme.localeCompare(b.theme);
  });
  return merged;
}

function draftCardsFromFlows(flows: VideoFlowProject[], publishedIds: Set<string>): CardInfo[] {
  const drafts: CardInfo[] = [];
  for (const flow of flows) {
    if (publishedIds.has(flow.card_id)) continue;
    const modelId = flow.draft?.model_id?.trim();
    if (!modelId) continue;
    drafts.push({
      id: flow.card_id,
      label: flow.draft?.card_label?.trim() || labelFromProjectId(flow.card_id),
      model_id: modelId,
      draft: true,
      photos: [],
      photo_scratch_done: 0,
      photo_scratch_draft: 0,
      photo_scratch_mesh_count: 0,
      photo_scratch_symbols_count: 0,
      theme: flow.draft?.theme?.trim() || undefined,
    });
  }
  return drafts;
}

async function enrichDraftPhotoScratchCounts(drafts: CardInfo[]): Promise<CardInfo[]> {
  if (drafts.length === 0) return drafts;
  return Promise.all(
    drafts.map(async (card) => {
      try {
        const slots = await fetchPhotoScratchSlots(card.id, card.theme ?? "");
        return {
          ...card,
          ...photoScratchCountsFromSlots(slots),
        };
      } catch {
        return card;
      }
    }),
  );
}

function themesByCardId(flows: VideoFlowProject[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const flow of flows) {
    const theme = flow.draft?.theme?.trim();
    if (theme) map.set(flow.card_id, theme);
  }
  return map;
}

function formatLoadError(caught: unknown): string {
  if (caught instanceof Error) {
    const message = caught.message.trim();
    if (!message || message === "Error") {
      return "Could not reach the API. Try Refresh — the server may still be starting.";
    }
    if (/failed to fetch|networkerror|load failed|etimedout|econnrefused/i.test(message)) {
      return "Could not reach the API. Try Refresh — the server may still be starting.";
    }
    return message;
  }
  const text = String(caught).trim();
  return text && text !== "Error"
    ? text
    : "Could not reach the API. Try Refresh — the server may still be starting.";
}

export function ModelsPage() {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [cards, setCards] = useState<CardInfo[]>([]);
  const [draftCards, setDraftCards] = useState<CardInfo[]>([]);
  const [photoCatalog, setPhotoCatalog] = useState<PublishedPhotoInfo[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [newModelId, setNewModelId] = useState("");
  const [newModelLabel, setNewModelLabel] = useState("");
  const [editingId, setEditingId] = useState("");
  const [editingLabel, setEditingLabel] = useState("");
  const [editingName, setEditingName] = useState("");
  const [editingCity, setEditingCity] = useState("");
  const [editingCountry, setEditingCountry] = useState("");
  const [editingFlag, setEditingFlag] = useState("");
  const [editingColorStart, setEditingColorStart] = useState("");
  const [editingColorEnd, setEditingColorEnd] = useState("");
  const [editingLightColor1, setEditingLightColor1] = useState("");
  const [editingLightColor2, setEditingLightColor2] = useState("");
  const [newModelName, setNewModelName] = useState("");
  const [newModelCity, setNewModelCity] = useState("");
  const [newModelCountry, setNewModelCountry] = useState("");
  const [newModelFlagFile, setNewModelFlagFile] = useState<File | null>(null);
  const [newModelColorStart, setNewModelColorStart] = useState("");
  const [newModelColorEnd, setNewModelColorEnd] = useState("");
  const [newModelLightColor1, setNewModelLightColor1] = useState("");
  const [newModelLightColor2, setNewModelLightColor2] = useState("");
  const [newModelTags, setNewModelTags] = useState("");
  const [modelSearch, setModelSearch] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [creatingCardFor, setCreatingCardFor] = useState("");
  const [newCardId, setNewCardId] = useState("");
  const [newCardLabel, setNewCardLabel] = useState("");
  const [themeCatalog, setThemeCatalog] = useState<ThemeInfo[]>([]);
  const [createModelOpen, setCreateModelOpen] = useState(false);
  const [addDefaultOpen, setAddDefaultOpen] = useState(false);
  const [addDefaultModelId, setAddDefaultModelId] = useState("");
  const [addDefaultCardId, setAddDefaultCardId] = useState("");
  const [selectedModelId, setSelectedModelId] = useState(readSelectedModelId);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const themeAvatarInputRef = useRef<HTMLInputElement>(null);
  const trailerInputRef = useRef<HTMLInputElement>(null);
  const themePosterInputRef = useRef<HTMLInputElement>(null);
  const movieStickerInputRef = useRef<HTMLInputElement>(null);
  const themeMovieStickerInputRef = useRef<HTMLInputElement>(null);
  const photoStickerInputRef = useRef<HTMLInputElement>(null);
  const flagInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const modelPosterInputRef = useRef<HTMLInputElement>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);
  const mainPictureInputRef = useRef<HTMLInputElement>(null);
  const trailerPosterInputRef = useRef<HTMLInputElement>(null);
  const motionPosterInputRef = useRef<HTMLInputElement>(null);
  const [avatarTargetId, setAvatarTargetId] = useState("");
  const [themeAvatarTarget, setThemeAvatarTarget] = useState<{
    modelId: string;
    themeId: string;
  } | null>(null);
  const [trailerTargetId, setTrailerTargetId] = useState("");
  const [trailerPosterTargetId, setTrailerPosterTargetId] = useState("");
  const [motionPosterTargetId, setMotionPosterTargetId] = useState("");
  const [themePosterTargetId, setThemePosterTargetId] = useState("");
  const [movieStickerTarget, setMovieStickerTarget] = useState<{
    modelId: string;
    themeId: string;
  } | null>(null);
  const [photoStickerTargetId, setPhotoStickerTargetId] = useState("");
  const [themePosterPreview, setThemePosterPreview] = useState<Record<string, string>>({});
  const [movieStickerPreview, setMovieStickerPreview] = useState<Record<string, string>>({});
  const [themeMovieStickerPreview, setThemeMovieStickerPreview] = useState<Record<string, string>>(
    {},
  );
  const [themeMovieStickerTargetId, setThemeMovieStickerTargetId] = useState("");
  const [photoStickerPreview, setPhotoStickerPreview] = useState<Record<string, string>>({});
  const [flagTargetId, setFlagTargetId] = useState("");
  const [videoTarget, setVideoTarget] = useState<{
    modelId: string;
    kind: ModelVideoKind;
  } | null>(null);
  const [posterTarget, setPosterTarget] = useState<{
    modelId: string;
    kind: ModelVideoKind;
  } | null>(null);
  const [coverTargetId, setCoverTargetId] = useState("");
  const [mainPictureTargetId, setMainPictureTargetId] = useState("");
  /** First-frame poster previews keyed by `modelVideoPosterKey`. */
  const [videoPosters, setVideoPosters] = useState<Record<string, string>>({});
  const [queueSpots, setQueueSpots] = useState<Map<string, ModelQueueSpot>>(() => new Map());

  useEffect(() => {
    const sync = () => setSelectedModelId(readSelectedModelId());
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      loadModelQueueSpots()
        .then((spots) => {
          if (!cancelled) setQueueSpots(spots);
        })
        .catch(() => {
          if (!cancelled) setQueueSpots(new Map());
        });
    };
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (selectedModelId) writeCurrentModelId(selectedModelId);
  }, [selectedModelId]);

  const themePosterPreviewRef = useRef(themePosterPreview);
  themePosterPreviewRef.current = themePosterPreview;
  const photoStickerPreviewRef = useRef(photoStickerPreview);
  photoStickerPreviewRef.current = photoStickerPreview;
  useEffect(() => {
    return () => {
      for (const url of Object.values(themePosterPreviewRef.current)) {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
      }
      for (const url of Object.values(photoStickerPreviewRef.current)) {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
      }
    };
  }, []);

  async function refresh() {
    const [nextModels, assets, flowData, nextThemes, photoData] = await Promise.all([
      fetchModels(),
      api<{ cards: CardInfo[] }>("/api/cards"),
      api<{ flows: VideoFlowProject[] }>("/api/video-flow").catch(() => ({ flows: [] as VideoFlowProject[] })),
      fetchThemes().catch(() => [] as ThemeInfo[]),
      api<{ cards: PublishedPhotoInfo[] }>("/api/photo-scratch").catch(() => ({
        cards: [] as PublishedPhotoInfo[],
      })),
    ]);
    const themes = themesByCardId(flowData.flows);
    const themeLabelById = new Map(nextThemes.map((theme) => [theme.id, theme.label]));
    const published = assets.cards.map((card) => ({
      ...card,
      theme:
        card.theme ??
        (card.theme_id ? themeLabelById.get(card.theme_id) : undefined) ??
        themes.get(card.id),
      photo_scratch_done: card.photo_scratch_done ?? 0,
      photo_scratch_draft: card.photo_scratch_draft ?? 0,
      photo_scratch_mesh_count: card.photo_scratch_mesh_count ?? 0,
      photo_scratch_symbols_count: card.photo_scratch_symbols_count ?? 0,
    }));
    const drafts = await enrichDraftPhotoScratchCounts(
      draftCardsFromFlows(flowData.flows, new Set(published.map((card) => card.id))),
    );
    setModels(nextModels);
    setCards(published);
    setDraftCards(drafts);
    setPhotoCatalog(photoData.cards ?? []);
    setThemeCatalog(nextThemes);
    setError("");
  }

  useEffect(() => {
    refresh().catch((caught) => setError(formatLoadError(caught)));
  }, []);

  const allKnownCardIds = useMemo(
    () => [...cards.map((card) => card.id), ...draftCards.map((card) => card.id)],
    [cards, draftCards],
  );

  const cardsByModel = useMemo(() => {
    const map = new Map<string, CardInfo[]>();
    for (const card of [...cards, ...draftCards]) {
      if (!card.model_id) continue;
      const bucket = map.get(card.model_id) ?? [];
      bucket.push(card);
      map.set(card.model_id, bucket);
    }
    for (const [modelId, bucket] of map) {
      map.set(modelId, sortModelCards(bucket));
    }
    return map;
  }, [cards, draftCards]);

  /** Published motion cards only — invite demos cannot use video-flow drafts. */
  const publishedCardsByModel = useMemo(() => {
    const map = new Map<string, CardInfo[]>();
    for (const card of cards) {
      if (!card.model_id || card.id === "original" || card.draft) continue;
      const bucket = map.get(card.model_id) ?? [];
      bucket.push(card);
      map.set(card.model_id, bucket);
    }
    for (const [modelId, bucket] of map) {
      map.set(modelId, sortModelCards(bucket));
    }
    return map;
  }, [cards]);

  const importableCards = useMemo(
    () => cards.filter((card) => card.id !== "original"),
    [cards],
  );

  const unassignedCards = useMemo(
    () =>
      sortModelCards(
        cards.filter((card) => card.id !== "original" && !card.model_id),
      ),
    [cards],
  );

  const selectedModel = useMemo(
    () => models.find((model) => model.id === selectedModelId) ?? null,
    [models, selectedModelId],
  );

  const allModelTags = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const model of models) {
      for (const tag of modelTags(model)) {
        if (seen.has(tag)) continue;
        seen.add(tag);
        out.push(tag);
      }
    }
    return out.sort((a, b) => a.localeCompare(b));
  }, [models]);

  const filteredModels = useMemo(() => {
    const query = modelSearch.trim().toLowerCase();
    return models.filter((model) => {
      // Default influencers live only in the section above — not duplicated here.
      if (model.defaultModal) return false;
      const tags = modelTags(model);
      if (selectedTags.length > 0 && !selectedTags.every((tag) => tags.includes(tag))) {
        return false;
      }
      if (!query) return true;
      const haystack = [
        model.id,
        model.label,
        model.status ?? "",
        model.influencerName ?? "",
        model.influencerCity ?? "",
        model.influencerCountry ?? "",
        ...tags,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [modelSearch, models, selectedTags]);

  const defaultInfluencers = useMemo(
    () =>
      models
        .filter((model) => model.defaultModal)
        .sort((a, b) => a.id.localeCompare(b.id)),
    [models],
  );

  const addableDefaultModels = useMemo(
    () =>
      models
        .filter(
          (model) =>
            !model.defaultModal &&
            influencerStatusOf(model) === "published" &&
            (publishedCardsByModel.get(model.id) ?? []).length > 0,
        )
        .sort((a, b) => a.id.localeCompare(b.id)),
    [models, publishedCardsByModel],
  );

  async function handleNewModelFlagCountrySelect(countryCode: string) {
    setError("");
    try {
      const file = await fetchCountryFlagFile(countryCode);
      setNewModelFlagFile(file);
      if (!newModelCountry.trim()) {
        const option = COUNTRY_FLAG_OPTIONS.find((item) => item.code === countryCode);
        if (option) setNewModelCountry(option.name);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  function clearNewModelForm() {
    setNewModelId("");
    setNewModelLabel("");
    setNewModelName("");
    setNewModelCity("");
    setNewModelCountry("");
    setNewModelFlagFile(null);
    setNewModelColorStart("");
    setNewModelColorEnd("");
    setNewModelLightColor1("");
    setNewModelLightColor2("");
    setNewModelTags("");
  }

  async function handleCreateModel() {
    setBusy(true);
    setError("");
    try {
      const created = await createModel(
        newModelId.trim(),
        newModelLabel.trim() || newModelId.trim(),
        {
          influencerName: newModelName.trim() || null,
          influencerCity: newModelCity.trim() || null,
          influencerCountry: newModelCountry.trim() || null,
          cardOverlayColorStart: newModelColorStart.trim() || null,
          cardOverlayColorEnd: newModelColorEnd.trim() || null,
          cardLightColor1: newModelLightColor1.trim() || null,
          cardLightColor2: newModelLightColor2.trim() || null,
          tags: parseTagInput(newModelTags),
        },
      );
      if (newModelFlagFile) {
        await uploadModelFlagSvg(created.id, newModelFlagFile);
      }
      clearNewModelForm();
      setCreateModelOpen(false);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleRenameModel(modelId: string) {
    setBusy(true);
    setError("");
    try {
      await updateModel(modelId, {
        label: editingLabel.trim(),
        influencerName: editingName.trim(),
        influencerCity: editingCity.trim(),
        influencerCountry: editingCountry.trim(),
        influencerFlag: editingFlag.trim(),
        cardOverlayColorStart: editingColorStart.trim(),
        cardOverlayColorEnd: editingColorEnd.trim(),
        cardLightColor1: editingLightColor1.trim(),
        cardLightColor2: editingLightColor2.trim(),
      });
      setEditingId("");
      setEditingLabel("");
      setEditingName("");
      setEditingCity("");
      setEditingCountry("");
      setEditingFlag("");
      setEditingColorStart("");
      setEditingColorEnd("");
      setEditingLightColor1("");
      setEditingLightColor2("");
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveStatus(modelId: string, status: InfluencerStatus) {
    setBusy(true);
    setError("");
    try {
      await updateModel(modelId, { status });
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveTags(modelId: string, tags: string[]) {
    setBusy(true);
    setError("");
    try {
      await updateModel(modelId, { tags });
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleSetDefaultModal(
    modelId: string,
    cardId: string | null,
  ): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      if (cardId) {
        await updateModel(modelId, {
          defaultModal: true,
          defaultModalCardId: cardId,
        });
      } else {
        await updateModel(modelId, {
          defaultModal: false,
          defaultModalCardId: null,
        });
      }
      await refresh();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSocials(modelId: string, socials: Record<ModelSocialKey, string>) {
    setBusy(true);
    setError("");
    try {
      await updateModel(modelId, {
        instagramUrl: socials.instagramUrl.trim(),
        tiktokUrl: socials.tiktokUrl.trim(),
        xUrl: socials.xUrl.trim(),
        onlyfansUrl: socials.onlyfansUrl.trim(),
      });
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveCardPricing(cardId: string, pricing: CardPricing) {
    setBusy(true);
    setError("");
    try {
      await updateCardPricing(cardId, pricing);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveCardStatus(cardId: string, status: CardStatus) {
    setBusy(true);
    setError("");
    try {
      await updateCardStatus(cardId, status);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleSavePhotoStatus(
    cardId: string,
    slotId: string,
    status: CardStatus,
  ) {
    setBusy(true);
    setError("");
    try {
      await setPhotoScratchSlotStatus(cardId, slotId, status);
      const photoId = `${cardId}_${slotId}`;
      setPhotoCatalog((current) =>
        current.map((photo) =>
          photo.id === photoId || (photo.card_id === cardId && photo.slot_id === slotId)
            ? { ...photo, status }
            : photo,
        ),
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteModel(modelId: string) {
    const linked = cardsByModel.get(modelId) ?? [];
    const cardNote =
      linked.length > 0
        ? ` This will also permanently delete ${linked.length} motion card${linked.length === 1 ? "" : "s"} (videos, photo-scratch, mesh, video-flow).`
        : "";
    if (!window.confirm(`Delete model “${modelId}”?${cardNote}`)) return;
    setBusy(true);
    setError("");
    try {
      await deleteModel(modelId);
      if (selectedModelId === modelId) {
        window.history.pushState(null, "", "/dashboard/models");
        setSelectedModelId("");
      }
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCard(card: CardInfo) {
    const kind = card.draft ? "draft motion card" : "motion card";
    if (
      !window.confirm(
        `Delete ${kind} “${card.label}” (${card.id})?\n\nThis permanently removes videos, photo-scratch slots, mesh, video-flow work, and published photo games.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await deleteCard(card.id);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleAssignCard(cardId: string, modelId: string) {
    setBusy(true);
    setError("");
    try {
      await assignCardToModel(cardId, modelId);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleMoveCard(modelId: string, cardId: string, direction: -1 | 1) {
    const modelCards = (cardsByModel.get(modelId) ?? []).filter((card) => !card.draft);
    const index = modelCards.findIndex((card) => card.id === cardId);
    if (index < 0) return;
    const theme = themeKey(resolveCardTheme(modelCards[index]!));
    const themeIndexes = modelCards
      .map((card, cardIndex) => ({ card, cardIndex }))
      .filter(({ card }) => themeKey(resolveCardTheme(card)) === theme)
      .map(({ cardIndex }) => cardIndex);
    const posInTheme = themeIndexes.indexOf(index);
    const swapWith = themeIndexes[posInTheme + direction];
    if (posInTheme < 0 || swapWith == null) return;
    const nextIds = modelCards.map((card) => card.id);
    const tmp = nextIds[index]!;
    nextIds[index] = nextIds[swapWith]!;
    nextIds[swapWith] = tmp;
    setBusy(true);
    setError("");
    try {
      await reorderModelCards(modelId, nextIds);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleAvatarUpload(modelId: string, file: File) {
    setBusy(true);
    setError("");
    try {
      await uploadModelAvatar(modelId, file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleThemeAvatarUpload(modelId: string, themeId: string, file: File) {
    setBusy(true);
    setError("");
    try {
      await uploadModelThemeAvatar(modelId, themeId, file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleTrailerUpload(cardId: string, file: File) {
    setBusy(true);
    setError("");
    try {
      const poster = await captureVideoFirstFrame(file).catch(() => null);
      await uploadCardTrailer(cardId, file);
      await refresh();
      if (poster) {
        try {
          await uploadCardTrailerPoster(
            cardId,
            dataUrlToFile(poster, "trailer-poster.webp"),
          );
          await refresh();
        } catch (caughtPoster) {
          setError(caughtPoster instanceof Error ? caughtPoster.message : String(caughtPoster));
        }
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleTrailerPosterUpload(cardId: string, file: File) {
    setBusy(true);
    setError("");
    try {
      await uploadCardTrailerPoster(cardId, file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateTrailerPoster(cardId: string, trailerUrl: string) {
    setBusy(true);
    setError("");
    try {
      const poster = await captureVideoSrcFirstFrame(trailerUrl);
      await uploadCardTrailerPoster(
        cardId,
        dataUrlToFile(poster, "trailer-poster.webp"),
      );
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleMotionPosterUpload(cardId: string, file: File) {
    setBusy(true);
    setError("");
    try {
      await uploadCardMotionPoster(cardId, file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateMotionPoster(cardId: string, motionUrl: string) {
    setBusy(true);
    setError("");
    try {
      const poster = await captureVideoSrcFirstFrame(motionUrl);
      await uploadCardMotionPoster(
        cardId,
        dataUrlToFile(poster, "motion-poster.webp"),
      );
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleThemePosterUpload(themeId: string, file: File) {
    const preview = URL.createObjectURL(file);
    setThemePosterPreview((current) => {
      const previous = current[themeId];
      if (previous?.startsWith("blob:")) URL.revokeObjectURL(previous);
      return { ...current, [themeId]: preview };
    });
    setBusy(true);
    setError("");
    try {
      await uploadThemePoster(themeId, file);
      await refresh();
    } catch (caught) {
      setThemePosterPreview((current) => {
        if (current[themeId] === preview) {
          URL.revokeObjectURL(preview);
          const next = { ...current };
          delete next[themeId];
          return next;
        }
        return current;
      });
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleThemeMovieStickerUpload(themeId: string, file: File) {
    setBusy(true);
    setError("");
    const poster = await captureVideoFirstFrame(file).catch(() => null);
    if (poster) setThemeMovieStickerPreview((current) => ({ ...current, [themeId]: poster }));
    try {
      try {
        await uploadThemeMovieSticker(themeId, file);
      } catch (caught) {
        if (poster) {
          setThemeMovieStickerPreview((current) => {
            if (current[themeId] !== poster) return current;
            const next = { ...current };
            delete next[themeId];
            return next;
          });
        }
        setError(caught instanceof Error ? caught.message : String(caught));
        return;
      }

      await refresh().catch(() => undefined);
      if (!poster) {
        setError("Theme movie sticker saved, but a poster frame could not be generated.");
        return;
      }

      try {
        await uploadThemeMovieStickerPoster(
          themeId,
          dataUrlToFile(poster, "movie-sticker-poster.webp"),
        );
        await refresh();
      } catch (caught) {
        const detail = caught instanceof Error ? caught.message : String(caught);
        setError(`Theme movie sticker saved, but the poster was not stored. ${detail}`);
        setThemeMovieStickerPreview((current) => {
          if (current[themeId] !== poster) return current;
          const next = { ...current };
          delete next[themeId];
          return next;
        });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleMovieStickerDelete(modelId: string, themeId: string) {
    if (
      !window.confirm(
        "Remove this girl's movie sticker for this theme? Players will fall back to the theme default.",
      )
    ) {
      return;
    }
    const previewKey = movieStickerPreviewKey(modelId, themeId);
    setBusy(true);
    setError("");
    try {
      await deleteModelThemeMovieSticker(modelId, themeId);
      setMovieStickerPreview((current) => {
        if (!current[previewKey]) return current;
        const next = { ...current };
        delete next[previewKey];
        return next;
      });
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleMovieStickerUpload(modelId: string, themeId: string, file: File) {
    const previewKey = movieStickerPreviewKey(modelId, themeId);
    setBusy(true);
    setError("");
    const poster = await captureVideoFirstFrame(file).catch(() => null);
    if (poster) setMovieStickerPreview((current) => ({ ...current, [previewKey]: poster }));
    try {
      try {
        await uploadModelThemeMovieSticker(modelId, themeId, file);
      } catch (caught) {
        if (poster) {
          setMovieStickerPreview((current) => {
            if (current[previewKey] !== poster) return current;
            const next = { ...current };
            delete next[previewKey];
            return next;
          });
        }
        setError(caught instanceof Error ? caught.message : String(caught));
        return;
      }

      // The clip upload removes the previous poster. Refresh before the new
      // frame is stored so a poster failure cannot keep that deleted URL.
      await refresh().catch(() => undefined);
      if (!poster) {
        setError("Movie sticker saved, but a poster frame could not be generated.");
        return;
      }

      try {
        await uploadModelThemeMovieStickerPoster(
          modelId,
          themeId,
          dataUrlToFile(poster, "movie-sticker-poster.webp"),
        );
        await refresh();
      } catch (caught) {
        const detail = caught instanceof Error ? caught.message : String(caught);
        setError(`Movie sticker saved, but the poster was not stored. ${detail}`);
        if (poster) {
          setMovieStickerPreview((current) => {
            if (current[previewKey] !== poster) return current;
            const next = { ...current };
            delete next[previewKey];
            return next;
          });
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function handlePhotoStickerUpload(themeId: string, file: File) {
    const preview = URL.createObjectURL(file);
    setPhotoStickerPreview((current) => {
      const previous = current[themeId];
      if (previous?.startsWith("blob:")) URL.revokeObjectURL(previous);
      return { ...current, [themeId]: preview };
    });
    setBusy(true);
    setError("");
    try {
      await uploadThemePhotoSticker(themeId, file);
      await refresh();
    } catch (caught) {
      setPhotoStickerPreview((current) => {
        if (current[themeId] !== preview) return current;
        URL.revokeObjectURL(preview);
        const next = { ...current };
        delete next[themeId];
        return next;
      });
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleFlagUpload(modelId: string, file: File) {
    setBusy(true);
    setError("");
    try {
      await uploadModelFlagSvg(modelId, file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleFlagCountrySelect(modelId: string, countryCode: string) {
    setBusy(true);
    setError("");
    try {
      const file = await fetchCountryFlagFile(countryCode);
      await uploadModelFlagSvg(modelId, file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleFlagDelete(modelId: string) {
    if (!window.confirm("Remove this flag SVG? The emoji fallback will be used instead.")) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await deleteModelFlagSvg(modelId);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleVideoUpload(modelId: string, kind: ModelVideoKind, file: File) {
    setBusy(true);
    setError("");
    const posterKey = modelVideoPosterKey(modelId, kind);
    const posterKind = MODEL_VIDEO_POSTER_KIND[kind];
    try {
      const poster = await captureVideoFirstFrame(file).catch(() => null);
      if (poster) {
        setVideoPosters((prev) => ({ ...prev, [posterKey]: poster }));
      }

      await uploadModelVideo(modelId, kind, file);
      await refresh();

      if (poster) {
        try {
          await uploadModelPoster(
            modelId,
            posterKind,
            dataUrlToFile(poster, `${posterKind}.webp`),
          );
          await refresh();
        } catch (caughtPoster) {
          setError(caughtPoster instanceof Error ? caughtPoster.message : String(caughtPoster));
        }
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleModelPosterUpload(
    modelId: string,
    kind: ModelVideoKind,
    file: File,
  ) {
    setBusy(true);
    setError("");
    try {
      await uploadModelPoster(modelId, MODEL_VIDEO_POSTER_KIND[kind], file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleCoverUpload(modelId: string, file: File) {
    setBusy(true);
    setError("");
    try {
      await uploadModelCover(modelId, file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleMainPictureUpload(modelId: string, file: File) {
    setBusy(true);
    setError("");
    try {
      await uploadModelMainPicture(modelId, file);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateModelPoster(
    modelId: string,
    kind: ModelVideoKind,
    videoUrl: string,
  ) {
    setBusy(true);
    setError("");
    const posterKey = modelVideoPosterKey(modelId, kind);
    const posterKind = MODEL_VIDEO_POSTER_KIND[kind];
    try {
      const poster = await captureVideoSrcFirstFrame(videoUrl);
      setVideoPosters((prev) => ({ ...prev, [posterKey]: poster }));
      await uploadModelPoster(
        modelId,
        posterKind,
        dataUrlToFile(poster, `${posterKind}.webp`),
      );
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  function openCreateCard(modelId: string) {
    const suggested = suggestCardId(modelId, allKnownCardIds);
    setCreatingCardFor(modelId);
    setNewCardId(suggested);
    setNewCardLabel(labelFromProjectId(suggested));
    setError("");
  }

  function closeCreateCard() {
    setCreatingCardFor("");
    setNewCardId("");
    setNewCardLabel("");
  }

  async function handleCreateCard(modelId: string) {
    const id = slugifyProjectId(newCardId);
    if (!PROJECT_ID_PATTERN.test(id)) {
      setError("Card id must be lowercase letters, numbers, and underscores.");
      return;
    }
    if (allKnownCardIds.includes(id)) {
      setError(`Card “${id}” already exists.`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await createMotionCardDraft(id, newCardLabel.trim() || labelFromProjectId(id), modelId);
      closeCreateCard();
      window.location.href = editCardHref(id, modelId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setBusy(false);
    }
  }

  return (
    <main className="dashboard-root">
      <Container size="4">
        <Flex direction="column" gap="4" py="6">
          <OperatorStatusBar />
          <Flex align="center" justify="between" wrap="wrap" gap="3">
            <Box>
              <Text className="eyebrow" size="2">
                Sugar Scratchie
              </Text>
              <Heading size="7">Models</Heading>
              <Text color="gray" size="2">
                A model is a girl/persona. Motion cards and photo cards both belong to the model — photos are not children of a motion card.
              </Text>
            </Box>
            <Flex gap="2" wrap="wrap">
              <Button
                color="gray"
                variant="soft"
                onClick={() => refresh().catch((caught) => setError(formatLoadError(caught)))}
              >
                <LoaderCircle {...iconProps} />
                Refresh
              </Button>
            </Flex>
          </Flex>

          {error ? (
            <Callout.Root color="red">
              <Callout.Icon>
                <AlertTriangle {...iconProps} />
              </Callout.Icon>
              <Callout.Text>{error}</Callout.Text>
            </Callout.Root>
          ) : null}

          {selectedModel ? (
            <ModelDetail
              busy={busy}
              creatingCardFor={creatingCardFor}
              editingCity={editingCity}
              editingColorEnd={editingColorEnd}
              editingColorStart={editingColorStart}
              editingLightColor1={editingLightColor1}
              editingLightColor2={editingLightColor2}
              editingCountry={editingCountry}
              editingFlag={editingFlag}
              editingId={editingId}
              editingLabel={editingLabel}
              editingName={editingName}
              importableCards={importableCards}
              model={selectedModel}
              queueSpot={queueSpots.get(selectedModel.id) ?? null}
              modelCards={cardsByModel.get(selectedModel.id) ?? []}
              models={models}
              photoCatalog={photoCatalog}
              newCardId={newCardId}
              newCardLabel={newCardLabel}
              preferredThemeOrder={
                themeCatalog.length > 0
                  ? themeCatalog.map((theme) => theme.label)
                  : [...PREFERRED_THEME_ORDER]
              }
              suggestedTags={allModelTags}
              themeCatalog={themeCatalog}
              videoPosters={videoPosters}
              onAssignCard={(cardId, modelId) => void handleAssignCard(cardId, modelId)}
              onAvatarClick={() => {
                setAvatarTargetId(selectedModel.id);
                avatarInputRef.current?.click();
              }}
              onThemeAvatarClick={(themeId) => {
                setThemeAvatarTarget({ modelId: selectedModel.id, themeId });
                themeAvatarInputRef.current?.click();
              }}
              onTrailerClick={(cardId) => {
                setTrailerTargetId(cardId);
                trailerInputRef.current?.click();
              }}
              onTrailerPosterClick={(cardId) => {
                setTrailerPosterTargetId(cardId);
                trailerPosterInputRef.current?.click();
              }}
              onGenerateTrailerPoster={(cardId, trailerUrl) =>
                void handleGenerateTrailerPoster(cardId, trailerUrl)
              }
              onMotionPosterClick={(cardId) => {
                setMotionPosterTargetId(cardId);
                motionPosterInputRef.current?.click();
              }}
              onGenerateMotionPoster={(cardId, motionUrl) =>
                void handleGenerateMotionPoster(cardId, motionUrl)
              }
              onThemePosterClick={(themeId) => {
                setThemePosterTargetId(themeId);
                themePosterInputRef.current?.click();
              }}
              onMovieStickerClick={(themeId) => {
                setMovieStickerTarget({ modelId: selectedModel.id, themeId });
                movieStickerInputRef.current?.click();
              }}
              onThemeMovieStickerClick={(themeId) => {
                setThemeMovieStickerTargetId(themeId);
                themeMovieStickerInputRef.current?.click();
              }}
              onMovieStickerDelete={(modelId, themeId) => {
                void handleMovieStickerDelete(modelId, themeId);
              }}
              onPhotoStickerClick={(themeId) => {
                setPhotoStickerTargetId(themeId);
                photoStickerInputRef.current?.click();
              }}
              themePosterPreview={themePosterPreview}
              movieStickerPreview={movieStickerPreview}
              themeMovieStickerPreview={themeMovieStickerPreview}
              photoStickerPreview={photoStickerPreview}
              onFlagClick={() => {
                setFlagTargetId(selectedModel.id);
                flagInputRef.current?.click();
              }}
              onFlagDelete={() => void handleFlagDelete(selectedModel.id)}
              onFlagCountrySelect={(countryCode) =>
                void handleFlagCountrySelect(selectedModel.id, countryCode)
              }
              onVideoClick={(kind) => {
                setVideoTarget({ modelId: selectedModel.id, kind });
                videoInputRef.current?.click();
              }}
              onPosterClick={(kind) => {
                setPosterTarget({ modelId: selectedModel.id, kind });
                modelPosterInputRef.current?.click();
              }}
              onGeneratePoster={(kind, videoUrl) =>
                void handleGenerateModelPoster(selectedModel.id, kind, videoUrl)
              }
              onSwipePosterClick={() => {
                setPosterTarget({ modelId: selectedModel.id, kind: "swipe" });
                modelPosterInputRef.current?.click();
              }}
              onCoverClick={() => {
                setCoverTargetId(selectedModel.id);
                coverInputRef.current?.click();
              }}
              onMainPictureClick={() => {
                setMainPictureTargetId(selectedModel.id);
                mainPictureInputRef.current?.click();
              }}
              onSaveStatus={(status) => void handleSaveStatus(selectedModel.id, status)}
              onSaveTags={(tags) => void handleSaveTags(selectedModel.id, tags)}
              onSetDefaultModal={(cardId) =>
                void handleSetDefaultModal(selectedModel.id, cardId)
              }
              onSaveSocials={(socials) => void handleSaveSocials(selectedModel.id, socials)}
              onSaveCardPricing={(cardId, pricing) => void handleSaveCardPricing(cardId, pricing)}
              onSaveCardStatus={(cardId, status) => void handleSaveCardStatus(cardId, status)}
              onSavePhotoStatus={(cardId, slotId, status) =>
                void handleSavePhotoStatus(cardId, slotId, status)
              }
              onCancelCreateCard={closeCreateCard}
              onCancelRename={() => {
                setEditingId("");
                setEditingLabel("");
                setEditingName("");
                setEditingCity("");
                setEditingCountry("");
                setEditingFlag("");
                setEditingColorStart("");
                setEditingColorEnd("");
                setEditingLightColor1("");
                setEditingLightColor2("");
              }}
              onCardIdChange={setNewCardId}
              onCardLabelChange={setNewCardLabel}
              onCreateCard={() => void handleCreateCard(selectedModel.id)}
              onDeleteCard={(card) => void handleDeleteCard(card)}
              onDeleteModel={() => void handleDeleteModel(selectedModel.id)}
              onDetachCard={(cardId) => void handleAssignCard(cardId, "")}
              onEditingCityChange={setEditingCity}
              onEditingColorEndChange={setEditingColorEnd}
              onEditingColorStartChange={setEditingColorStart}
              onEditingLightColor1Change={setEditingLightColor1}
              onEditingLightColor2Change={setEditingLightColor2}
              onEditingCountryChange={setEditingCountry}
              onEditingFlagChange={setEditingFlag}
              onEditingLabelChange={setEditingLabel}
              onEditingNameChange={setEditingName}
              onMoveCard={(cardId, direction) => void handleMoveCard(selectedModel.id, cardId, direction)}
              onOpenCreateCard={() => openCreateCard(selectedModel.id)}
              onRename={() => void handleRenameModel(selectedModel.id)}
              onStartRename={() => {
                setEditingId(selectedModel.id);
                setEditingLabel(selectedModel.label);
                setEditingName(selectedModel.influencerName ?? "");
                setEditingCity(selectedModel.influencerCity ?? "");
                setEditingCountry(selectedModel.influencerCountry ?? "");
                setEditingFlag(selectedModel.influencerFlag ?? "");
                setEditingColorStart(selectedModel.cardOverlayColorStart ?? "");
                setEditingColorEnd(selectedModel.cardOverlayColorEnd ?? "");
                setEditingLightColor1(selectedModel.cardLightColor1 ?? "");
                setEditingLightColor2(selectedModel.cardLightColor2 ?? "");
              }}
            />
          ) : (
            <>
              <Dialog.Root open={createModelOpen} onOpenChange={setCreateModelOpen}>
                <Dialog.Trigger>
                  <Button size="3" variant="soft">
                    <Plus {...iconProps} />
                    Create model
                  </Button>
                </Dialog.Trigger>
                <Dialog.Content style={{ maxWidth: 520 }}>
                  <Dialog.Title>Create model</Dialog.Title>
                  <Dialog.Description size="2" mb="3">
                    Add a girl/persona. You can attach motion cards after.
                  </Dialog.Description>
                  <CreateModelFields
                    busy={busy}
                    modelCity={newModelCity}
                    modelColorEnd={newModelColorEnd}
                    modelColorStart={newModelColorStart}
                    modelLightColor1={newModelLightColor1}
                    modelLightColor2={newModelLightColor2}
                    modelCountry={newModelCountry}
                    modelFlagFile={newModelFlagFile}
                    modelId={newModelId}
                    modelLabel={newModelLabel}
                    modelName={newModelName}
                    modelTags={newModelTags}
                    stacked
                    onModelCityChange={setNewModelCity}
                    onModelColorEndChange={setNewModelColorEnd}
                    onModelColorStartChange={setNewModelColorStart}
                    onModelLightColor1Change={setNewModelLightColor1}
                    onModelLightColor2Change={setNewModelLightColor2}
                    onModelCountryChange={setNewModelCountry}
                    onModelFlagCountrySelect={(countryCode) =>
                      void handleNewModelFlagCountrySelect(countryCode)
                    }
                    onModelFlagFileChange={setNewModelFlagFile}
                    onModelIdChange={setNewModelId}
                    onModelLabelChange={setNewModelLabel}
                    onModelNameChange={setNewModelName}
                    onModelTagsChange={setNewModelTags}
                    suggestedTags={allModelTags}
                    onSubmit={() => void handleCreateModel()}
                  />
                  <Flex gap="2" mt="3" justify="end">
                    <Dialog.Close>
                      <Button color="gray" disabled={busy} variant="soft">
                        Cancel
                      </Button>
                    </Dialog.Close>
                  </Flex>
                </Dialog.Content>
              </Dialog.Root>

              {models.length > 0 ? (
                <Flex direction="column" gap="3">
                  <Card size="3">
                    <Flex align="center" justify="between" gap="2" mb="2" wrap="wrap">
                      <Box>
                        <Heading size="4">Default influencers</Heading>
                        <Text as="div" color="gray" size="2">
                          Invite landing demos. When a new influencer has no card yet, the page
                          scratches one of these.
                        </Text>
                      </Box>
                      <Dialog.Root
                        open={addDefaultOpen}
                        onOpenChange={(open) => {
                          setAddDefaultOpen(open);
                          if (!open) {
                            setAddDefaultModelId("");
                            setAddDefaultCardId("");
                          } else if (addableDefaultModels[0]) {
                            const first = addableDefaultModels[0];
                            setAddDefaultModelId(first.id);
                            const firstCards = publishedCardsByModel.get(first.id) ?? [];
                            setAddDefaultCardId(firstCards[0]?.id ?? "");
                          }
                        }}
                      >
                        <Dialog.Trigger>
                          <Button
                            size="2"
                            variant="soft"
                            disabled={addableDefaultModels.length === 0}
                          >
                            <Plus {...iconProps} />
                            Add default
                          </Button>
                        </Dialog.Trigger>
                        <Dialog.Content style={{ maxWidth: 440 }}>
                          <Dialog.Title>Add default influencer</Dialog.Title>
                          <Dialog.Description size="2" mb="3">
                            Pick a model and which of their published motion cards the invite
                            demo plays.
                          </Dialog.Description>
                          <Flex direction="column" gap="3">
                            <label>
                              <Text as="div" mb="1" size="1" weight="medium" color="gray">
                                Model
                              </Text>
                              <Select.Root
                                size="2"
                                value={addDefaultModelId}
                                onValueChange={(value) => {
                                  setAddDefaultModelId(value);
                                  const nextCards = publishedCardsByModel.get(value) ?? [];
                                  setAddDefaultCardId(nextCards[0]?.id ?? "");
                                }}
                              >
                                <Select.Trigger placeholder="Pick a model" />
                                <Select.Content>
                                  {addableDefaultModels.map((model) => (
                                    <Select.Item key={model.id} value={model.id}>
                                      {modelDisplayTitle(model)} ({model.id})
                                    </Select.Item>
                                  ))}
                                </Select.Content>
                              </Select.Root>
                            </label>
                            <label>
                              <Text as="div" mb="1" size="1" weight="medium" color="gray">
                                Motion card
                              </Text>
                              <Select.Root
                                size="2"
                                value={addDefaultCardId}
                                onValueChange={setAddDefaultCardId}
                                disabled={!addDefaultModelId}
                              >
                                <Select.Trigger placeholder="Pick a card" />
                                <Select.Content>
                                  {(publishedCardsByModel.get(addDefaultModelId) ?? []).map(
                                    (card) => (
                                      <Select.Item key={card.id} value={card.id}>
                                        {card.label} ({card.id})
                                      </Select.Item>
                                    ),
                                  )}
                                </Select.Content>
                              </Select.Root>
                            </label>
                            <Flex gap="2" justify="end">
                              <Dialog.Close>
                                <Button color="gray" disabled={busy} variant="soft">
                                  Cancel
                                </Button>
                              </Dialog.Close>
                              <Button
                                disabled={busy || !addDefaultModelId || !addDefaultCardId}
                                onClick={() => {
                                  void handleSetDefaultModal(
                                    addDefaultModelId,
                                    addDefaultCardId,
                                  ).then((ok) => {
                                    if (!ok) return;
                                    setAddDefaultOpen(false);
                                    setAddDefaultModelId("");
                                    setAddDefaultCardId("");
                                  });
                                }}
                              >
                                Add
                              </Button>
                            </Flex>
                          </Flex>
                        </Dialog.Content>
                      </Dialog.Root>
                    </Flex>
                    {defaultInfluencers.length === 0 ? (
                      <Text color="gray" size="2">
                        None yet. Use Add default, or open a model and turn on Invite demo
                        default.
                      </Text>
                    ) : (
                      <Flex direction="column" gap="2">
                        {defaultInfluencers.map((model) => {
                          const count = (publishedCardsByModel.get(model.id) ?? []).length;
                          const queueSpot = queueSpots.get(model.id);
                          return (
                            <Flex
                              key={model.id}
                              align="center"
                              gap="3"
                              justify="between"
                              wrap="wrap"
                              className="models-list-card"
                              style={{ textDecoration: "none" }}
                            >
                              <a
                                href={modelDetailHref(model.id)}
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 12,
                                  minWidth: 0,
                                  flex: 1,
                                  textDecoration: "none",
                                  color: "inherit",
                                }}
                              >
                                <ModelAvatar model={model} size={44} />
                                <Box style={{ minWidth: 0 }}>
                                  <Text as="div" size="3" weight="bold" truncate>
                                    <Flex align="center" gap="2" asChild>
                                      <span>
                                        <ModelFlagMark model={model} size={16} />
                                        {modelDisplayTitle(model)}
                                        <InfluencerStatusBadge status={model.status} />
                                      </span>
                                    </Flex>
                                  </Text>
                                  <Text as="div" color="gray" size="2">
                                    Demo card: {model.defaultModalCardId || "—"} · {count}{" "}
                                    motion card{count === 1 ? "" : "s"}
                                  </Text>
                                </Box>
                              </a>
                              <Flex gap="2" align="center">
                                {queueSpot ? <ModelQueueLink spot={queueSpot} /> : null}
                                <Badge color="pink" size="1" variant="solid">
                                  default
                                </Badge>
                                <Button
                                  color="red"
                                  size="1"
                                  variant="soft"
                                  disabled={busy}
                                  onClick={() => {
                                    void handleSetDefaultModal(model.id, null);
                                  }}
                                >
                                  Remove
                                </Button>
                              </Flex>
                            </Flex>
                          );
                        })}
                      </Flex>
                    )}
                  </Card>

                  <Heading size="4">Models</Heading>
                  <TextField.Root
                    placeholder="Search name, city, country, or tag"
                    value={modelSearch}
                    onChange={(event) => setModelSearch(event.currentTarget.value)}
                  >
                    <TextField.Slot>
                      <Search {...iconProps} />
                    </TextField.Slot>
                  </TextField.Root>
                  {allModelTags.length > 0 ? (
                    <Flex gap="2" wrap="wrap">
                      {allModelTags.map((tag) => {
                        const active = selectedTags.includes(tag);
                        return (
                          <Button
                            key={tag}
                            color={tagColor(tag)}
                            size="1"
                            variant={active ? "solid" : "soft"}
                            onClick={() =>
                              setSelectedTags((current) =>
                                current.includes(tag)
                                  ? current.filter((item) => item !== tag)
                                  : [...current, tag],
                              )
                            }
                          >
                            {tag}
                          </Button>
                        );
                      })}
                    </Flex>
                  ) : null}
                  {filteredModels.length > 0 ? (
                    filteredModels.map((model) => {
                    const count = (cardsByModel.get(model.id) ?? []).length;
                    const location = modelLocationLine(model);
                    const tags = modelTags(model);
                    const queueSpot = queueSpots.get(model.id);
                    const cardBody = (
                      <>
                        <ModelAvatar model={model} size={44} />
                        <Box style={{ minWidth: 0, flex: 1 }}>
                          <Flex align="center" gap="2">
                            <Text as="div" size="3" weight="bold" truncate>
                              <Flex align="center" gap="2" asChild>
                                <span>
                                  <ModelFlagMark model={model} size={16} />
                                  {modelDisplayTitle(model)}
                                </span>
                              </Flex>
                            </Text>
                            <InfluencerStatusBadge status={model.status} />
                          </Flex>
                          <Text as="div" color="gray" size="2">
                            {location || `${count} motion card${count === 1 ? "" : "s"}`}
                          </Text>
                          {location ? (
                            <Text as="div" color="gray" size="1">
                              {count} motion card{count === 1 ? "" : "s"}
                            </Text>
                          ) : null}
                          {tags.length > 0 ? (
                            <Flex gap="1" mt="1" wrap="wrap">
                              {tags.map((tag) => (
                                <Badge
                                  key={tag}
                                  color={tagColor(tag)}
                                  size="1"
                                  variant={selectedTags.includes(tag) ? "solid" : "soft"}
                                  role="button"
                                  tabIndex={0}
                                  aria-pressed={selectedTags.includes(tag)}
                                  style={{ cursor: "pointer" }}
                                  onClick={(event) => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setSelectedTags((current) =>
                                      current.includes(tag)
                                        ? current.filter((item) => item !== tag)
                                        : [...current, tag],
                                    );
                                  }}
                                  onKeyDown={(event) => {
                                    if (event.key !== "Enter" && event.key !== " ") return;
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setSelectedTags((current) =>
                                      current.includes(tag)
                                        ? current.filter((item) => item !== tag)
                                        : [...current, tag],
                                    );
                                  }}
                                >
                                  {tag}
                                </Badge>
                              ))}
                            </Flex>
                          ) : null}
                        </Box>
                      </>
                    );
                    if (!queueSpot) {
                      return (
                        <a key={model.id} className="models-list-card" href={modelDetailHref(model.id)}>
                          {cardBody}
                        </a>
                      );
                    }
                    return (
                      <div key={model.id} className="models-list-card">
                        <a className="models-list-card-main" href={modelDetailHref(model.id)}>
                          {cardBody}
                        </a>
                        <ModelQueueLink spot={queueSpot} />
                      </div>
                    );
                  })
                  ) : (
                    <Text color="gray" size="2">
                      No models match this search.
                    </Text>
                  )}
                </Flex>
              ) : (
                <Card size="3">
                  <Text color="gray">No models yet. Create your first model above.</Text>
                </Card>
              )}

              {unassignedCards.length > 0 ? (
                <Card size="3">
                  <Heading size="4" mb="1">
                    Unassigned motion cards
                  </Heading>
                  <Text color="gray" mb="3" size="2">
                    Cards with no girl yet — assign one below.
                  </Text>
                  <Table.Root size="1" variant="surface">
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeaderCell>Motion card</Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell>Assign to girl</Table.ColumnHeaderCell>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {unassignedCards.map((card) => (
                        <Table.Row key={card.id}>
                          <Table.Cell>
                            {card.label} <CodeInline>{card.id}</CodeInline>
                            {card.theme ? (
                              <Badge color="iris" ml="2" variant="soft" title="Theme">
                                {card.theme}
                              </Badge>
                            ) : null}
                          </Table.Cell>
                          <Table.Cell>
                            <Flex align="center" gap="2" wrap="wrap">
                              <Select.Root
                                disabled={busy || models.length === 0}
                                value=""
                                onValueChange={(value) => void handleAssignCard(card.id, value)}
                              >
                                <Select.Trigger placeholder="Choose girl…" style={{ minWidth: 180 }} />
                                <Select.Content>
                                  {models.map((model) => (
                                    <Select.Item key={model.id} value={model.id}>
                                      {modelDisplayTitleWithFlag(model)}
                                      {(cardsByModel.get(model.id) ?? []).length === 0 ? " (empty)" : ""}
                                    </Select.Item>
                                  ))}
                                </Select.Content>
                              </Select.Root>
                              <Button asChild size="1" variant="soft">
                                <a href={editCardHref(card.id, card.model_id ?? "")} title={`Edit ${card.label} in Video Flow`}>
                                  <Pencil {...iconProps} />
                                  Edit
                                </a>
                              </Button>
                              <Button
                                color="red"
                                disabled={busy}
                                size="1"
                                title="Delete motion card"
                                variant="soft"
                                onClick={() => void handleDeleteCard(card)}
                              >
                                <Trash2 {...iconProps} />
                                Delete
                              </Button>
                            </Flex>
                          </Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table.Root>
                </Card>
              ) : null}
            </>
          )}

          {selectedModelId && !selectedModel && models.length > 0 ? (
            <Callout.Root color="amber">
              <Callout.Icon>
                <AlertTriangle {...iconProps} />
              </Callout.Icon>
              <Callout.Text>
                Model “{selectedModelId}” was not found.{" "}
                <a href="/dashboard/models">Back to models</a>
              </Callout.Text>
            </Callout.Root>
          ) : null}
        </Flex>
      </Container>

      <input
        ref={avatarInputRef}
        accept="image/jpeg,image/png,image/webp"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && avatarTargetId) void handleAvatarUpload(avatarTargetId, file);
        }}
      />
      <input
        ref={themeAvatarInputRef}
        accept="image/jpeg,image/png,image/webp"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && themeAvatarTarget) {
            void handleThemeAvatarUpload(
              themeAvatarTarget.modelId,
              themeAvatarTarget.themeId,
              file,
            );
          }
        }}
      />
      <input
        ref={trailerInputRef}
        accept="video/mp4,video/webm,.mp4,.webm"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && trailerTargetId) void handleTrailerUpload(trailerTargetId, file);
        }}
      />
      <input
        ref={themePosterInputRef}
        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && themePosterTargetId) {
            void handleThemePosterUpload(themePosterTargetId, file);
          }
        }}
      />
      <input
        ref={themeMovieStickerInputRef}
        accept="video/mp4,.mp4"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && themeMovieStickerTargetId) {
            void handleThemeMovieStickerUpload(themeMovieStickerTargetId, file);
          }
        }}
      />
      <input
        ref={movieStickerInputRef}
        accept="video/mp4,.mp4"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && movieStickerTarget) {
            void handleMovieStickerUpload(
              movieStickerTarget.modelId,
              movieStickerTarget.themeId,
              file,
            );
          }
        }}
      />
      <input
        ref={photoStickerInputRef}
        accept="image/webp,image/png,image/jpeg,.webp,.png,.jpg,.jpeg"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && photoStickerTargetId) {
            void handlePhotoStickerUpload(photoStickerTargetId, file);
          }
        }}
      />
      <input
        ref={trailerPosterInputRef}
        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && trailerPosterTargetId) {
            void handleTrailerPosterUpload(trailerPosterTargetId, file);
          }
        }}
      />
      <input
        ref={motionPosterInputRef}
        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && motionPosterTargetId) {
            void handleMotionPosterUpload(motionPosterTargetId, file);
          }
        }}
      />
      <input
        ref={flagInputRef}
        accept="image/svg+xml,.svg"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && flagTargetId) void handleFlagUpload(flagTargetId, file);
        }}
      />
      <input
        ref={videoInputRef}
        accept="video/mp4,video/webm,.mp4,.webm"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && videoTarget) {
            void handleVideoUpload(videoTarget.modelId, videoTarget.kind, file);
          }
        }}
      />
      <input
        ref={modelPosterInputRef}
        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && posterTarget) {
            void handleModelPosterUpload(posterTarget.modelId, posterTarget.kind, file);
          }
        }}
      />
      <input
        ref={coverInputRef}
        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && coverTargetId) void handleCoverUpload(coverTargetId, file);
        }}
      />
      <input
        ref={mainPictureInputRef}
        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
        aria-label="Upload main picture"
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file && mainPictureTargetId) void handleMainPictureUpload(mainPictureTargetId, file);
        }}
      />
    </main>
  );
}

function CodeInline({ children }: { children: ReactNode }) {
  return (
    <Text as="span" color="gray" size="1">
      <code>{children}</code>
    </Text>
  );
}

function ModelFlagMark({ model, size = 18 }: { model: ModelInfo; size?: number }) {
  if (model.influencerFlagSvg) {
    return (
      <img
        alt=""
        src={model.influencerFlagSvg}
        style={{
          width: size,
          height: size,
          objectFit: "contain",
          display: "block",
          flexShrink: 0,
        }}
      />
    );
  }
  const emoji = model.influencerFlag?.trim();
  if (!emoji) return null;
  return (
    <Text as="span" size="3" style={{ lineHeight: 1 }}>
      {emoji}
    </Text>
  );
}

function CountryFlagPicker({
  busy,
  size = "1",
  triggerLabel = "Pick a country flag…",
  onSelect,
}: {
  busy: boolean;
  size?: "1" | "2";
  triggerLabel?: string;
  onSelect: (countryCode: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const filteredOptions = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return COUNTRY_FLAG_OPTIONS;
    return COUNTRY_FLAG_OPTIONS.filter((option) => option.name.toLowerCase().includes(normalized));
  }, [query]);

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <Popover.Trigger>
        <Button disabled={busy} size={size} type="button" variant="soft">
          <Search {...iconProps} />
          {triggerLabel}
        </Button>
      </Popover.Trigger>
      <Popover.Content align="start" style={{ width: 260, padding: 8 }}>
        <Flex direction="column" gap="2">
          <TextField.Root
            autoFocus
            placeholder="Search countries…"
            size="1"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          >
            <TextField.Slot>
              <Search {...iconProps} />
            </TextField.Slot>
          </TextField.Root>
          <Box style={{ maxHeight: 260, overflowY: "auto" }}>
            {filteredOptions.length === 0 ? (
              <Text color="gray" size="1">
                No countries found
              </Text>
            ) : (
              <Flex direction="column" gap="1">
                {filteredOptions.map((option) => (
                  <Button
                    key={option.code}
                    size="1"
                    style={{ justifyContent: "flex-start" }}
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      onSelect(option.code);
                      setOpen(false);
                      setQuery("");
                    }}
                  >
                    <img
                      alt=""
                      src={countryFlagSvgUrl(option.code)}
                      style={{
                        width: 20,
                        height: 15,
                        objectFit: "cover",
                        borderRadius: 2,
                        border: "1px solid var(--gray-a5)",
                        flexShrink: 0,
                      }}
                    />
                    <Text truncate>{option.name}</Text>
                  </Button>
                ))}
              </Flex>
            )}
          </Box>
        </Flex>
      </Popover.Content>
    </Popover.Root>
  );
}

function ModelAvatar({ model, size }: { model: ModelInfo; size: number }) {
  return (
    <Box
      className="models-list-avatar"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.22),
      }}
    >
      {model.avatar ? (
        <img alt="" src={model.avatar} />
      ) : (
        <span aria-hidden>{modelInitial(model.label, model.id)}</span>
      )}
    </Box>
  );
}

const MODEL_MEDIA_THUMB = {
  width: 72,
  height: 128,
  borderRadius: 8,
  marginBottom: 8,
} as const;

/** Facebook desktop cover recommendation (820×312); mobile safe center is 640×360. */
const MODEL_COVER_THUMB = {
  width: "100%",
  maxWidth: 410,
  aspectRatio: "820 / 312",
  borderRadius: 8,
  marginBottom: 8,
} as const;

const MODEL_MAIN_PICTURE_THUMB = {
  width: "100%",
  maxWidth: 220,
  aspectRatio: "3 / 4",
  borderRadius: 8,
  marginBottom: 8,
} as const;

const MODEL_MEDIA_CARD_STYLE = {
  border: "1px solid var(--gray-a6)",
  borderRadius: 12,
  padding: 12,
  background: "var(--gray-a2)",
  height: "100%",
  display: "flex",
  flexDirection: "column",
} as const;

function mediaPathBasename(path: string) {
  const trimmed = path.trim();
  if (!trimmed) return "";
  return trimmed.split("/").pop()?.split("?")[0] ?? trimmed;
}

function ModelMainPictureSlot({
  busy,
  pathHint,
  url,
  onUpload,
}: {
  busy: boolean;
  pathHint: string;
  url?: string | null;
  onUpload: () => void;
}) {
  const src = url?.trim() || "";
  const [previewOpen, setPreviewOpen] = useState(false);
  const thumbShellStyle = {
    position: "relative" as const,
    ...MODEL_MAIN_PICTURE_THUMB,
    overflow: "hidden" as const,
    background: "var(--gray-a3)",
  };

  return (
    <Box style={MODEL_MEDIA_CARD_STYLE}>
      <Text as="div" mb="1" size="2" weight="bold">
        Main picture
      </Text>
      <Text as="div" color="gray" mb="2" size="1">
        Clear photo of this girl. Covers, swipe, trailers, and every card are made from this
        picture. The long side is kept up to 2048 px.
      </Text>
      {src ? (
        <button
          type="button"
          aria-label="Enlarge main picture"
          title="Click preview to enlarge"
          onClick={() => setPreviewOpen(true)}
          style={{
            ...thumbShellStyle,
            display: "block",
            border: "none",
            padding: 0,
            cursor: "pointer",
          }}
        >
          <img
            alt="Main picture of this girl"
            src={src}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "contain",
              display: "block",
            }}
          />
        </button>
      ) : (
        <Box
          style={{
            ...thumbShellStyle,
            display: "grid",
            placeItems: "center",
            color: "var(--gray-a9)",
            fontSize: 12,
          }}
        >
          No main picture yet
        </Box>
      )}
      <Text as="div" color="gray" mb="2" size="1">
        <CodeInline>{pathHint}</CodeInline>
        {src ? ` · ${mediaPathBasename(src)}` : null}
      </Text>
      <Flex gap="2" mt="auto" wrap="wrap">
        <Button disabled={busy} size="1" variant="soft" onClick={onUpload}>
          <Upload {...iconProps} />
          {src ? "Replace main picture" : "Upload main picture"}
        </Button>
      </Flex>
      {src ? (
        <Dialog.Root open={previewOpen} onOpenChange={setPreviewOpen}>
          <Dialog.Content style={{ maxWidth: 520 }}>
            <Dialog.Title>Main picture</Dialog.Title>
            <Box
              my="3"
              style={{
                display: "grid",
                placeItems: "center",
                borderRadius: 8,
                background: "var(--gray-a3)",
              }}
            >
              <img
                alt="Main picture of this girl"
                src={src}
                style={{
                  width: "100%",
                  maxHeight: "70vh",
                  objectFit: "contain",
                  display: "block",
                }}
              />
            </Box>
            <Flex justify="end">
              <Dialog.Close>
                <Button size="2" variant="soft">
                  Close
                </Button>
              </Dialog.Close>
            </Flex>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}
    </Box>
  );
}

function ModelCoverSlot({
  busy,
  pathHint,
  url,
  onUpload,
}: {
  busy: boolean;
  pathHint: string;
  url?: string | null;
  onUpload: () => void;
}) {
  const src = url?.trim() || "";
  const [previewOpen, setPreviewOpen] = useState(false);
  const thumbShellStyle = {
    position: "relative" as const,
    ...MODEL_COVER_THUMB,
    overflow: "hidden" as const,
    background: "var(--gray-a3)",
  };

  return (
    <Box style={{ ...MODEL_MEDIA_CARD_STYLE, height: "auto" }}>
      <Text as="div" mb="1" size="1" weight="medium">
        Cover image
      </Text>
      <Text as="div" color="gray" mb="2" size="1">
        Recommended 820 × 312 (Facebook desktop). Smartphone-safe center crop is 640 × 360.
      </Text>
      {src ? (
        <button
          type="button"
          aria-label="Enlarge cover image preview"
          title="Click preview to enlarge"
          onClick={() => setPreviewOpen(true)}
          style={{
            ...thumbShellStyle,
            display: "block",
            border: "none",
            padding: 0,
            cursor: "pointer",
          }}
        >
          <img
            alt="Model cover"
            src={src}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              display: "block",
            }}
          />
        </button>
      ) : (
        <Box
          style={{
            ...thumbShellStyle,
            display: "grid",
            placeItems: "center",
            color: "var(--gray-a9)",
            fontSize: 12,
          }}
        >
          No cover yet
        </Box>
      )}
      <Text as="div" color="gray" mb="2" size="1">
        <CodeInline>{pathHint}</CodeInline>
        {src ? ` · ${mediaPathBasename(src)}` : null}
      </Text>
      <Flex gap="2" wrap="wrap">
        <Button disabled={busy} size="1" variant="soft" onClick={onUpload}>
          <Upload {...iconProps} />
          {src ? "Replace cover" : "Upload cover"}
        </Button>
      </Flex>
      {src ? (
        <Dialog.Root open={previewOpen} onOpenChange={setPreviewOpen}>
          <Dialog.Content style={{ maxWidth: 860 }}>
            <Dialog.Title>Cover image</Dialog.Title>
            <Box
              my="3"
              style={{
                aspectRatio: "820 / 312",
                overflow: "hidden",
                borderRadius: 8,
                background: "var(--gray-a3)",
              }}
            >
              <img
                alt="Model cover"
                src={src}
                style={{
                  width: "100%",
                  height: "100%",
                  objectFit: "cover",
                  display: "block",
                }}
              />
            </Box>
            <Flex justify="end">
              <Dialog.Close>
                <Button size="2" variant="soft">
                  Close
                </Button>
              </Dialog.Close>
            </Flex>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}
    </Box>
  );
}

function SwipeMotionVideoSlot({
  busy,
  url,
  savedPosterUrl,
  uploadPosterUrl,
  pathHint,
  posterPathHint,
  onUpload,
  onPosterUpload,
  onGeneratePoster,
}: {
  busy: boolean;
  url?: string | null;
  savedPosterUrl?: string | null;
  uploadPosterUrl?: string;
  pathHint: string;
  posterPathHint: string;
  onUpload: () => void;
  onPosterUpload: () => void;
  onGeneratePoster?: () => void;
}) {
  const label = "Swipe motion video";
  const src = url?.trim() || "";
  const savedPoster = savedPosterUrl?.trim() || "";
  const uploadPoster = uploadPosterUrl?.trim() || "";
  const [srcPoster, setSrcPoster] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [dialogPlaying, setDialogPlaying] = useState(false);
  const dialogVideoRef = useRef<HTMLVideoElement>(null);

  function handlePreviewOpenChange(open: boolean) {
    setPreviewOpen(open);
    if (!open) setDialogPlaying(false);
  }

  useEffect(() => {
    setSrcPoster("");
    if (!src || savedPoster || uploadPoster) return;

    let cancelled = false;
    void captureVideoSrcFirstFrame(src)
      .then((frame) => {
        if (!cancelled) setSrcPoster(frame);
      })
      .catch(() => {
        // Keep the idle placeholder when capture fails.
      });

    return () => {
      cancelled = true;
    };
  }, [src, savedPoster, uploadPoster]);

  useEffect(() => {
    if (!previewOpen || !dialogPlaying || !src) return;
    const video = dialogVideoRef.current;
    if (!video) return;
    try {
      video.currentTime = 0;
    } catch {
      // ignore
    }
    void video.play().catch(() => undefined);
  }, [previewOpen, dialogPlaying, src]);

  const previewFrame = savedPoster || uploadPoster || srcPoster;
  const thumbShellStyle = {
    position: "relative" as const,
    ...MODEL_MEDIA_THUMB,
    overflow: "hidden" as const,
    background: "var(--gray-a3)",
  };

  return (
    <Box style={MODEL_MEDIA_CARD_STYLE}>
      <Text as="div" mb="2" size="1" weight="medium">
        {label}
      </Text>
      {previewFrame ? (
        <button
          type="button"
          aria-label="Enlarge swipe photo"
          title="Click photo to enlarge · play video inside preview"
          onClick={() => handlePreviewOpenChange(true)}
          style={{
            ...thumbShellStyle,
            display: "block",
            border: "none",
            padding: 0,
            cursor: "pointer",
          }}
        >
          <img
            alt="Swipe motion photo"
            src={previewFrame}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              display: "block",
            }}
          />
          <Box
            aria-hidden="true"
            style={{
              position: "absolute",
              right: 6,
              bottom: 6,
              width: 22,
              height: 22,
              borderRadius: 999,
              background: "oklch(1 0 0 / 0.92)",
              display: "grid",
              placeItems: "center",
              boxShadow: "0 2px 8px oklch(0 0 0 / 0.22)",
            }}
          >
            <Search {...iconProps} style={{ width: 12, height: 12 }} />
          </Box>
        </button>
      ) : src ? (
        <Box style={thumbShellStyle}>
          <Flex align="center" justify="center" height="100%">
            <LoaderCircle
              {...iconProps}
              style={{ animation: "spin 1s linear infinite", opacity: 0.45 }}
            />
          </Flex>
        </Box>
      ) : (
        <Box
          style={{
            ...thumbShellStyle,
            display: "grid",
            placeItems: "center",
          }}
        >
          <Text color="gray" size="1">
            —
          </Text>
        </Box>
      )}
      <Text as="div" color="gray" mb="2" size="1" style={{ wordBreak: "break-all" }}>
        {src || `Saves to public/${pathHint}`}
      </Text>
      <Box mb="2" style={{ minHeight: 52 }}>
        <Text as="div" mb="1" size="1" weight="medium">
          Swipe photo
        </Text>
        <Text as="div" color="gray" size="1" style={{ wordBreak: "break-all", lineHeight: 1.35 }}>
          {savedPoster
            ? mediaPathBasename(savedPoster)
            : `Saves to public/${posterPathHint}`}
        </Text>
      </Box>
      <Flex direction="column" gap="2" style={{ marginTop: "auto" }}>
        <Button disabled={busy} size="1" variant="soft" onClick={onPosterUpload}>
          <Images {...iconProps} />
          {savedPoster ? "Replace photo" : "Upload photo"}
        </Button>
        {onGeneratePoster && src && !savedPoster ? (
          <Button disabled={busy} size="1" variant="soft" onClick={onGeneratePoster}>
            Generate poster
          </Button>
        ) : null}
        <Button disabled={busy} size="1" variant="soft" onClick={onUpload}>
          <Upload {...iconProps} />
          {src ? "Replace video" : "Upload video"}
        </Button>
      </Flex>

      {previewFrame ? (
        <Dialog.Root open={previewOpen} onOpenChange={handlePreviewOpenChange}>
          <Dialog.Content style={{ maxWidth: 420, padding: 0, overflow: "hidden" }}>
            <Box p="4" pb="3">
              <Dialog.Title mb="1">{label}</Dialog.Title>
              <Dialog.Description size="1" color="gray">
                {dialogPlaying && src ? src : savedPoster || "Swipe photo preview"}
              </Dialog.Description>
            </Box>
            {dialogPlaying && src ? (
              <video
                ref={dialogVideoRef}
                key={src}
                controls
                autoPlay
                loop
                muted
                playsInline
                preload="auto"
                src={src}
                style={{
                  width: "100%",
                  display: "block",
                  aspectRatio: "9 / 16",
                  objectFit: "cover",
                  background: "#111",
                }}
              />
            ) : (
              <img
                alt="Swipe motion enlarged photo"
                src={previewFrame}
                style={{
                  width: "100%",
                  display: "block",
                  aspectRatio: "9 / 16",
                  objectFit: "cover",
                  background: "#111",
                }}
              />
            )}
            <Flex justify="between" align="center" gap="2" p="3" pt="2" wrap="wrap">
              <Flex gap="2" wrap="wrap">
                {dialogPlaying ? (
                  <Button
                    size="2"
                    variant="soft"
                    onClick={() => {
                      const video = dialogVideoRef.current;
                      try {
                        video?.pause();
                        if (video) video.currentTime = 0;
                      } catch {
                        // ignore
                      }
                      setDialogPlaying(false);
                    }}
                  >
                    Show photo
                  </Button>
                ) : (
                  <Button
                    size="2"
                    variant="solid"
                    disabled={!src}
                    onClick={() => setDialogPlaying(true)}
                  >
                    <Play {...iconProps} />
                    Play video
                  </Button>
                )}
              </Flex>
              <Dialog.Close>
                <Button size="2" variant="soft">
                  Close
                </Button>
              </Dialog.Close>
            </Flex>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}
    </Box>
  );
}

function InfluencerStatusBadge({ status }: { status?: string | null }) {
  const value = influencerStatusOf({ status });
  const color = value === "published" ? "green" : value === "deprecated" ? "amber" : "gray";
  const label = INFLUENCER_STATUS_OPTIONS.find((option) => option.value === value)?.label ?? "Published";
  return (
    <Badge color={color} size="1" variant="soft">
      {label}
    </Badge>
  );
}

function CardStatusBadge({
  status,
  busy,
  onToggle,
}: {
  status?: string | null;
  busy?: boolean;
  /** One-click flip. Saves immediately — no draft/confirm step. */
  onToggle?: (status: CardStatus) => void;
}) {
  const value = cardStatusOf({ status });
  const color = value === "published" ? "green" : "gray";
  const label = CARD_STATUS_OPTIONS.find((option) => option.value === value)?.label ?? "Published";
  if (!onToggle) {
    return (
      <Badge color={color} size="1" variant="soft">
        {label}
      </Badge>
    );
  }
  const next = value === "published" ? "unpublished" : "published";
  return (
    <button
      type="button"
      className="models-card-status-badge-btn"
      disabled={busy}
      title={value === "published" ? "Unpublish this card" : "Publish this card"}
      onClick={() => onToggle(next)}
    >
      <Badge color={color} size="1" variant="soft">
        {label}
      </Badge>
    </button>
  );
}

function InfluencerStatusControl({
  model,
  busy,
  onSave,
}: {
  model: ModelInfo;
  busy: boolean;
  onSave: (status: InfluencerStatus) => void;
}) {
  const current = influencerStatusOf(model);
  const [draft, setDraft] = useState<InfluencerStatus>(current);
  useEffect(() => {
    setDraft(current);
  }, [model.id, current]);
  const selected =
    INFLUENCER_STATUS_OPTIONS.find((option) => option.value === draft) ??
    INFLUENCER_STATUS_OPTIONS[0];
  const hintId = `influencer-status-hint-${model.id}`;
  return (
    <fieldset className="influencer-status" aria-describedby={hintId}>
      <legend>Status</legend>
      <p className="influencer-status-hint" id={hintId}>
        {selected.hint}
      </p>
      <div className="influencer-status-options">
        {INFLUENCER_STATUS_OPTIONS.map((option) => {
          const id = `influencer-status-${model.id}-${option.value}`;
          return (
            <label key={option.value} htmlFor={id}>
              <input
                type="radio"
                id={id}
                name={`influencer-status-${model.id}`}
                value={option.value}
                checked={draft === option.value}
                disabled={busy}
                aria-describedby={hintId}
                onChange={() => setDraft(option.value)}
              />
              {option.label}
            </label>
          );
        })}
      </div>
      <Button
        type="button"
        size="1"
        disabled={busy || draft === current}
        onClick={() => onSave(draft)}
      >
        Save status
      </Button>
    </fieldset>
  );
}

function ModelDetail({
  busy,
  creatingCardFor,
  editingCity,
  editingColorEnd,
  editingColorStart,
  editingLightColor1,
  editingLightColor2,
  editingCountry,
  editingFlag,
  editingId,
  editingLabel,
  editingName,
  importableCards,
  model,
  queueSpot = null,
  modelCards,
  models,
  photoCatalog,
  newCardId,
  newCardLabel,
  preferredThemeOrder,
  suggestedTags,
  themeCatalog,
  themePosterPreview,
  movieStickerPreview,
  themeMovieStickerPreview,
  photoStickerPreview,
  videoPosters,
  onAssignCard,
  onAvatarClick,
  onThemeAvatarClick,
  onTrailerClick,
  onTrailerPosterClick,
  onGenerateTrailerPoster,
  onMotionPosterClick,
  onGenerateMotionPoster,
  onThemePosterClick,
  onMovieStickerClick,
  onThemeMovieStickerClick,
  onMovieStickerDelete,
  onPhotoStickerClick,
  onCancelCreateCard,
  onCancelRename,
  onCardIdChange,
  onCardLabelChange,
  onCreateCard,
  onDeleteCard,
  onDeleteModel,
  onDetachCard,
  onEditingCityChange,
  onEditingColorEndChange,
  onEditingColorStartChange,
  onEditingLightColor1Change,
  onEditingLightColor2Change,
  onEditingCountryChange,
  onEditingFlagChange,
  onEditingLabelChange,
  onEditingNameChange,
  onFlagClick,
  onFlagCountrySelect,
  onFlagDelete,
  onMoveCard,
  onOpenCreateCard,
  onRename,
  onStartRename,
  onVideoClick,
  onPosterClick,
  onGeneratePoster,
  onSwipePosterClick,
  onCoverClick,
  onMainPictureClick,
  onSaveStatus,
  onSaveTags,
  onSetDefaultModal,
  onSaveSocials,
  onSaveCardPricing,
  onSaveCardStatus,
  onSavePhotoStatus,
}: {
  busy: boolean;
  creatingCardFor: string;
  editingCity: string;
  editingColorEnd: string;
  editingColorStart: string;
  editingLightColor1: string;
  editingLightColor2: string;
  editingCountry: string;
  editingFlag: string;
  editingId: string;
  editingLabel: string;
  editingName: string;
  importableCards: CardInfo[];
  model: ModelInfo;
  queueSpot?: ModelQueueSpot | null;
  modelCards: CardInfo[];
  models: ModelInfo[];
  photoCatalog: PublishedPhotoInfo[];
  newCardId: string;
  newCardLabel: string;
  preferredThemeOrder: string[];
  suggestedTags: string[];
  themeCatalog: ThemeInfo[];
  themePosterPreview: Record<string, string>;
  movieStickerPreview: Record<string, string>;
  themeMovieStickerPreview: Record<string, string>;
  photoStickerPreview: Record<string, string>;
  videoPosters: Record<string, string>;
  onAssignCard: (cardId: string, modelId: string) => void;
  onAvatarClick: () => void;
  onThemeAvatarClick: (themeId: string) => void;
  onTrailerClick: (cardId: string) => void;
  onTrailerPosterClick: (cardId: string) => void;
  onGenerateTrailerPoster: (cardId: string, trailerUrl: string) => void;
  onMotionPosterClick: (cardId: string) => void;
  onGenerateMotionPoster: (cardId: string, motionUrl: string) => void;
  onThemePosterClick: (themeId: string) => void;
  onMovieStickerClick: (themeId: string) => void;
  onThemeMovieStickerClick: (themeId: string) => void;
  onMovieStickerDelete: (modelId: string, themeId: string) => void;
  onPhotoStickerClick: (themeId: string) => void;
  onCancelCreateCard: () => void;
  onCancelRename: () => void;
  onCardIdChange: (value: string) => void;
  onCardLabelChange: (value: string) => void;
  onCreateCard: () => void;
  onDeleteCard: (card: CardInfo) => void;
  onDeleteModel: () => void;
  onDetachCard: (cardId: string) => void;
  onEditingCityChange: (value: string) => void;
  onEditingColorEndChange: (value: string) => void;
  onEditingColorStartChange: (value: string) => void;
  onEditingLightColor1Change: (value: string) => void;
  onEditingLightColor2Change: (value: string) => void;
  onEditingCountryChange: (value: string) => void;
  onEditingFlagChange: (value: string) => void;
  onEditingLabelChange: (value: string) => void;
  onEditingNameChange: (value: string) => void;
  onFlagClick: () => void;
  onFlagCountrySelect: (countryCode: string) => void;
  onFlagDelete: () => void;
  onMoveCard: (cardId: string, direction: -1 | 1) => void;
  onOpenCreateCard: () => void;
  onRename: () => void;
  onStartRename: () => void;
  onVideoClick: (kind: ModelVideoKind) => void;
  onPosterClick: (kind: ModelVideoKind) => void;
  onGeneratePoster: (kind: ModelVideoKind, videoUrl: string) => void;
  onSwipePosterClick: () => void;
  onCoverClick: () => void;
  onMainPictureClick: () => void;
  onSaveStatus: (status: InfluencerStatus) => void;
  onSaveTags: (tags: string[]) => void;
  onSetDefaultModal: (cardId: string | null) => void;
  onSaveSocials: (socials: Record<ModelSocialKey, string>) => void;
  onSaveCardPricing: (cardId: string, pricing: CardPricing) => void;
  onSaveCardStatus: (cardId: string, status: CardStatus) => void;
  onSavePhotoStatus: (cardId: string, slotId: string, status: CardStatus) => void;
}) {
  const candidates = importableCards.filter((card) => card.model_id !== model.id);
  const publishedCards = modelCards.filter((entry) => !entry.draft);
  const locationLine = modelLocationLine(model);
  const gradientCss = modelGradientCss(
    model.cardOverlayColorStart,
    model.cardOverlayColorEnd,
  );
  const lightGradientCss = modelGradientCss(
    model.cardLightColor1,
    model.cardLightColor2,
  );
  const [tagsDraft, setTagsDraft] = useState(formatTagsInput(model.tags));
  const tagsSaveTimer = useRef<number | null>(null);
  const savedSocials = modelSocials(model);
  const [socialsDraft, setSocialsDraft] = useState(savedSocials);
  const firstPublishedCardId = publishedCards[0]?.id || "";
  const [defaultCardId, setDefaultCardId] = useState(
    model.defaultModalCardId || firstPublishedCardId,
  );

  useEffect(() => {
    setDefaultCardId(model.defaultModalCardId || firstPublishedCardId);
  }, [model.id, model.defaultModalCardId, firstPublishedCardId]);

  useEffect(() => {
    setTagsDraft(formatTagsInput(model.tags));
  }, [model.id, model.tags]);

  useEffect(() => {
    setSocialsDraft(modelSocials(model));
  }, [model.id, model.instagramUrl, model.tiktokUrl, model.xUrl, model.onlyfansUrl]);

  const socialsDirty = MODEL_SOCIAL_FIELDS.some(
    ({ key }) => socialsDraft[key].trim() !== savedSocials[key],
  );

  useEffect(() => {
    return () => {
      if (tagsSaveTimer.current != null) window.clearTimeout(tagsSaveTimer.current);
    };
  }, [model.id]);

  const savedTagsKey = formatTagsInput(model.tags);
  const tagsDirty = formatTagsInput(parseTagInput(tagsDraft)) !== savedTagsKey;

  function commitTags(nextValue: string) {
    setTagsDraft(nextValue);
    const nextTags = parseTagInput(nextValue);
    if (formatTagsInput(nextTags) === savedTagsKey) return;
    if (tagsSaveTimer.current != null) window.clearTimeout(tagsSaveTimer.current);
    tagsSaveTimer.current = window.setTimeout(() => {
      onSaveTags(nextTags);
    }, 250);
  }

  return (
    <Flex direction="column" gap="3">
      <Button asChild color="gray" size="2" variant="soft" style={{ alignSelf: "flex-start" }}>
        <a href="/dashboard/models">
          <ArrowLeft {...iconProps} />
          All models
        </a>
      </Button>

      <Card size="3">
        <Flex align="start" gap="3" mb="3">
          <ModelAvatar model={model} size={72} />
          <Box style={{ flex: 1 }}>
            {editingId === model.id ? (
              <Flex direction="column" gap="2">
                <Grid columns={{ initial: "1", sm: "2" }} gap="2">
                  <label>
                    <Text as="div" mb="1" size="1" weight="medium">
                      Label
                    </Text>
                    <TextField.Root
                      disabled={busy}
                      value={editingLabel}
                      onChange={(event) => onEditingLabelChange(event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    <Text as="div" mb="1" size="1" weight="medium">
                      Influencer name
                    </Text>
                    <TextField.Root
                      disabled={busy}
                      placeholder="Juliana"
                      value={editingName}
                      onChange={(event) => onEditingNameChange(event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    <Text as="div" mb="1" size="1" weight="medium">
                      City
                    </Text>
                    <TextField.Root
                      disabled={busy}
                      placeholder="Buenos Aires"
                      value={editingCity}
                      onChange={(event) => onEditingCityChange(event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    <Text as="div" mb="1" size="1" weight="medium">
                      Country
                    </Text>
                    <TextField.Root
                      disabled={busy}
                      placeholder="Argentina"
                      value={editingCountry}
                      onChange={(event) => onEditingCountryChange(event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    <Text as="div" mb="1" size="1" weight="medium">
                      Flag emoji (optional fallback)
                    </Text>
                    <TextField.Root
                      disabled={busy}
                      placeholder="🇦🇷"
                      value={editingFlag}
                      onChange={(event) => onEditingFlagChange(event.currentTarget.value)}
                    />
                  </label>
                  <Box>
                    <Text as="div" mb="1" size="1" weight="medium">
                      Flag SVG
                    </Text>
                    <Flex align="center" gap="2" wrap="wrap">
                      {model.influencerFlagSvg ? (
                        <img
                          alt=""
                          src={model.influencerFlagSvg}
                          style={{
                            width: 36,
                            height: 27,
                            objectFit: "cover",
                            borderRadius: 4,
                            border: "1px solid var(--gray-a6)",
                            background: "var(--gray-a2)",
                            flexShrink: 0,
                          }}
                        />
                      ) : (
                        <Text color="gray" size="1">
                          No SVG yet
                        </Text>
                      )}
                      <CountryFlagPicker busy={busy} size="1" onSelect={onFlagCountrySelect} />
                      <Button disabled={busy} size="1" variant="soft" onClick={onFlagClick}>
                        <Upload {...iconProps} />
                        Upload SVG
                      </Button>
                      {model.influencerFlagSvg ? (
                        <Button
                          color="red"
                          disabled={busy}
                          size="1"
                          variant="soft"
                          onClick={onFlagDelete}
                        >
                          <Trash2 {...iconProps} />
                          Remove
                        </Button>
                      ) : null}
                    </Flex>
                  </Box>
                </Grid>
                <Box mt="3">
                  <InfluencerN8nButton busy={busy} modelId={model.id} name={editingName} />
                </Box>
                <Box>
                  <Text as="div" mb="2" size="1" weight="bold">
                    Card overlay
                  </Text>
                  <Grid columns={{ initial: "1", sm: "2" }} gap="2">
                    <ColorField
                      busy={busy}
                      label="Start"
                      value={editingColorStart}
                      onChange={onEditingColorStartChange}
                    />
                    <ColorField
                      busy={busy}
                      label="End"
                      value={editingColorEnd}
                      onChange={onEditingColorEndChange}
                    />
                  </Grid>
                </Box>
                <Box>
                  <Text as="div" mb="2" size="1" weight="bold">
                    Card light
                  </Text>
                  <Grid columns={{ initial: "1", sm: "2" }} gap="2">
                    <ColorField
                      busy={busy}
                      label="Light 1"
                      value={editingLightColor1}
                      onChange={onEditingLightColor1Change}
                    />
                    <ColorField
                      busy={busy}
                      label="Light 2"
                      value={editingLightColor2}
                      onChange={onEditingLightColor2Change}
                    />
                  </Grid>
                </Box>
                <Flex align="center" gap="2" wrap="wrap">
                  <Button disabled={busy} size="1" onClick={onRename}>
                    Save
                  </Button>
                  <Button disabled={busy} size="1" variant="soft" onClick={onCancelRename}>
                    Cancel
                  </Button>
                </Flex>
              </Flex>
            ) : (
              <>
                <Flex align="center" gap="2" wrap="wrap">
                  <ModelFlagMark model={model} size={22} />
                  <Heading size="4">{modelDisplayTitle(model)}</Heading>
                  <Badge color="plum" variant="soft">
                    {model.id}
                  </Badge>
                  <InfluencerStatusBadge status={model.status} />
                  {queueSpot ? <ModelQueueLink spot={queueSpot} /> : null}
                  {modelTags(model).map((tag) => (
                    <Badge key={tag} color={tagColor(tag)} variant="soft">
                      {tag}
                    </Badge>
                  ))}
                  {gradientCss ? (
                    <Box
                      aria-hidden
                      style={{
                        width: 56,
                        height: 18,
                        borderRadius: 999,
                        background: gradientCss,
                        border: "1px solid var(--gray-a6)",
                      }}
                      title={
                        model.cardOverlayColorStart && model.cardOverlayColorEnd
                          ? `Overlay ${model.cardOverlayColorStart} → ${model.cardOverlayColorEnd}`
                          : `Overlay ${model.cardOverlayColorStart ?? model.cardOverlayColorEnd ?? ""}`
                      }
                    />
                  ) : null}
                  {lightGradientCss ? (
                    <Box
                      aria-hidden
                      style={{
                        width: 56,
                        height: 18,
                        borderRadius: 999,
                        background: lightGradientCss,
                        border: "1px solid var(--gray-a6)",
                      }}
                      title={`Light ${model.cardLightColor1} → ${model.cardLightColor2}`}
                    />
                  ) : null}
                </Flex>
              </>
            )}
            <Text as="div" color="gray" mt="1" size="2">
              {[
                editingId === model.id ? null : locationLine || null,
                `${publishedCards.length} published`,
                modelCards.some((card) => card.draft)
                  ? `${modelCards.filter((card) => card.draft).length} draft`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </Box>
        </Flex>

        <InfluencerStatusControl
          busy={busy}
          model={model}
          onSave={onSaveStatus}
        />

        <Flex gap="2" mb={creatingCardFor === model.id ? "2" : "3"} wrap="wrap">
          {publishedCards.length > 0 ? (
            <Button asChild size="1">
              <a href={playAllHref(model.id)}>
                <Play {...iconProps} />
                Play all
              </a>
            </Button>
          ) : null}
          <Button
            disabled={busy}
            size="1"
            variant={creatingCardFor === model.id ? "solid" : "soft"}
            onClick={creatingCardFor === model.id ? onCancelCreateCard : onOpenCreateCard}
          >
            <Plus {...iconProps} />
            New motion card
          </Button>
          <Button asChild size="1" variant="soft">
            <a href={hrefWithModel("/dashboard/video-flow/run", model.id)}>Run flow</a>
          </Button>
          <Button asChild size="1" variant="soft">
            <a href={hrefWithModel("/dashboard/video-flow/dress", model.id)}>Dress</a>
          </Button>
          <Button asChild size="1" variant="soft">
            <a href={`/dashboard/packs?model=${encodeURIComponent(model.id)}`}>Packs</a>
          </Button>
          <Button disabled={busy} size="1" variant="soft" onClick={onStartRename}>
            Edit profile
          </Button>
          <Button disabled={busy} size="1" variant="soft" onClick={onAvatarClick}>
            <Upload {...iconProps} />
            Avatar
          </Button>
          <Button disabled={busy} size="1" variant="soft" onClick={onFlagClick}>
            <Upload {...iconProps} />
            Flag SVG
          </Button>
          <Button color="red" disabled={busy} size="1" variant="soft" onClick={onDeleteModel}>
            <Trash2 {...iconProps} />
            Delete
          </Button>
        </Flex>

        {creatingCardFor === model.id ? (
          <Box mb="3" style={{ maxWidth: 420 }}>
            <CreateCardForm
              busy={busy}
              cardId={newCardId}
              cardLabel={newCardLabel}
              onCancel={onCancelCreateCard}
              onCardIdChange={onCardIdChange}
              onCardLabelChange={onCardLabelChange}
              onSubmit={onCreateCard}
            />
          </Box>
        ) : null}

        <Box mb="3">
          <Flex align="center" justify="between" gap="2" mb="2" wrap="wrap">
            <Box>
              <Text as="div" size="2" weight="bold">
                Invite demo default
              </Text>
              <Text as="div" color="gray" size="1">
                When a new influencer has no motion card yet, the landing page scratches
                this model’s card. Shows as a pink “default” badge on the Models list.
              </Text>
            </Box>
            {model.defaultModal ? (
              <Badge color="pink" variant="solid">
                default
              </Badge>
            ) : (
              <Badge color="gray" variant="soft">
                off
              </Badge>
            )}
          </Flex>
          {publishedCards.length === 0 ? (
            <Text color="gray" size="2">
              Create a motion card first, then you can mark this model as the invite demo.
            </Text>
          ) : (
            <Flex align="end" gap="2" wrap="wrap">
              <Box style={{ minWidth: 220 }}>
                <Text as="div" mb="1" size="1" weight="medium" color="gray">
                  Demo card
                </Text>
                <Select.Root
                  size="2"
                  value={defaultCardId}
                  onValueChange={(value) => {
                    setDefaultCardId(value);
                    // Already a default: persist the new card immediately.
                    if (
                      model.defaultModal &&
                      value &&
                      value !== (model.defaultModalCardId || "")
                    ) {
                      onSetDefaultModal(value);
                    }
                  }}
                  disabled={busy}
                >
                  <Select.Trigger placeholder="Pick a card" />
                  <Select.Content>
                    {publishedCards.map((card) => (
                      <Select.Item key={card.id} value={card.id}>
                        {card.label} ({card.id})
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
              </Box>
              {model.defaultModal ? (
                <>
                  {defaultCardId &&
                  defaultCardId !== (model.defaultModalCardId || "") ? (
                    <Button
                      size="2"
                      disabled={busy}
                      onClick={() => onSetDefaultModal(defaultCardId)}
                    >
                      Save demo card
                    </Button>
                  ) : null}
                  <Button
                    color="red"
                    size="2"
                    variant="soft"
                    disabled={busy}
                    onClick={() => onSetDefaultModal(null)}
                  >
                    Remove default
                  </Button>
                </>
              ) : (
                <Button
                  size="2"
                  disabled={busy || !defaultCardId}
                  onClick={() => onSetDefaultModal(defaultCardId)}
                >
                  Make default
                </Button>
              )}
            </Flex>
          )}
        </Box>

        <Box mb="3">
          <div className="model-tags-section">
          <Flex align="center" justify="between" gap="2" mb="2" wrap="wrap">
            <Box>
              <Text as="div" size="2" weight="bold">
                Tags
              </Text>
              <Text as="div" color="gray" size="1">
                Click a suggestion or type your own. Saves as you add or remove.
              </Text>
            </Box>
            {tagsDirty ? (
              <Badge color="amber" variant="soft">
                Saving…
              </Badge>
            ) : (
              <Badge color="gray" variant="soft">
                Saved
              </Badge>
            )}
          </Flex>
          <TagsEditor
            busy={busy}
            suggestions={suggestedTags}
            value={tagsDraft}
            onChange={commitTags}
          />
        </div>
        </Box>

        <Box mb="3">
          <Text as="div" mb="1" size="2" weight="bold">
            Global media
          </Text>
          <Text as="div" color="gray" mb="2" size="1">
            Main picture is the source for this girl. Cover, home swipe, and ultra trailer
            are what the product app shows, via <CodeInline>/api/models</CodeInline>. Foil
            packs are on the Packs page.
          </Text>
          <Grid columns={{ initial: "1", sm: "2" }} gap="3" mb="3" style={{ alignItems: "stretch" }}>
            <ModelMainPictureSlot
              busy={busy}
              pathHint={`models/${model.id}/main-picture.*`}
              url={model.mainPictureUrl}
              onUpload={onMainPictureClick}
            />
            <ModelCoverSlot
              busy={busy}
              pathHint={`models/${model.id}/cover.*`}
              url={model.coverUrl}
              onUpload={onCoverClick}
            />
          </Grid>
          <Grid columns={{ initial: "1", sm: "2" }} gap="3" style={{ alignItems: "stretch" }}>
            <SwipeMotionVideoSlot
              busy={busy}
              pathHint={`models/${model.id}/swipe.*`}
              posterPathHint={`models/${model.id}/swipe-poster.webp`}
              url={model.swipeVideoUrl}
              savedPosterUrl={model.swipePosterUrl}
              uploadPosterUrl={videoPosters[modelVideoPosterKey(model.id, "swipe")]}
              onPosterUpload={onSwipePosterClick}
              onGeneratePoster={
                model.swipeVideoUrl
                  ? () => onGeneratePoster("swipe", model.swipeVideoUrl!)
                  : undefined
              }
              onUpload={() => onVideoClick("swipe")}
            />
            <ModelVideoSlot
              busy={busy}
              label="Ultra card video trailer"
              pathHint={`models/${model.id}/ultra-card-trailer.*`}
              posterPathHint={`models/${model.id}/ultra-card-trailer-poster.webp`}
              photoLabel="Trailer poster"
              url={model.ultraCardTrailerUrl}
              savedPosterUrl={model.ultraCardTrailerPosterUrl}
              uploadPosterUrl={videoPosters[modelVideoPosterKey(model.id, "ultra-card-trailer")]}
              onUpload={() => onVideoClick("ultra-card-trailer")}
              onPosterUpload={() => onPosterClick("ultra-card-trailer")}
              onGeneratePoster={
                model.ultraCardTrailerUrl
                  ? () => onGeneratePoster("ultra-card-trailer", model.ultraCardTrailerUrl!)
                  : undefined
              }
            />
          </Grid>
        </Box>

        <Box mb="3">
          <Text as="div" mb="2" size="2" weight="bold">
            Social links
          </Text>
          <Grid columns={{ initial: "1", sm: "2", lg: "4" }} gap="2">
            {MODEL_SOCIAL_FIELDS.map(({ key, label, placeholder }) => (
              <label key={key}>
                <Text as="div" mb="1" size="1" weight="medium">
                  {label}
                </Text>
                <TextField.Root
                  disabled={busy}
                  placeholder={placeholder}
                  value={socialsDraft[key]}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setSocialsDraft((current) => ({ ...current, [key]: value }));
                  }}
                />
              </label>
            ))}
          </Grid>
          <Flex align="center" gap="2" mt="2" wrap="wrap">
            <Button
              disabled={busy || !socialsDirty}
              size="1"
              onClick={() => onSaveSocials(socialsDraft)}
            >
              Save social links
            </Button>
            {socialsDirty ? (
              <Text color="gray" size="1">
                Unsaved link changes
              </Text>
            ) : null}
          </Flex>
        </Box>

        {(() => {
          const themeGroups = themeGroupsForModel(
            modelCards,
            photoCatalog,
            model.id,
            themeCatalog,
            preferredThemeOrder,
          );
          if (themeGroups.length === 0) {
            return (
              <Text color="gray" size="2">
                No motion or photo cards yet. Create a motion card above or import one below.
              </Text>
            );
          }
          return (
            <Box className="models-card-list">
              {themeGroups.map((group) => {
                const publishedInTheme = group.cards.filter((card) => !card.draft);
                const themeId =
                  group.themeId !== undefined
                    ? group.themeId
                    : group.cards.find((card) => card.theme_id)?.theme_id ??
                      resolveThemeCatalogId(group.theme, themeCatalog);
                const themeAvatarUrl =
                  themeId && model.theme_avatars ? model.theme_avatars[themeId] : undefined;
                const themeRecord = themeId
                  ? themeCatalog.find((theme) => theme.id === themeId)
                  : undefined;
                const savedPoster = themeRecord?.poster?.trim() || "";
                const themePosterUrl = themeId
                  ? themePosterPreview[themeId] || savedPoster
                  : "";
                const girlMovieStickerClip = themeId
                  ? model.theme_movie_stickers?.[themeId]
                  : undefined;
                const girlMovieStickerPoster = themeId
                  ? model.theme_movie_sticker_posters?.[themeId]
                  : undefined;
                const inheritedMovieStickerClip = themeRecord?.movie_sticker;
                const inheritedMovieStickerPoster = themeRecord?.movie_sticker_poster;
                const inheritedMovieSticker =
                  inheritedMovieStickerClip || inheritedMovieStickerPoster;
                const movieStickerSavedPoster = girlMovieStickerPoster
                  ? girlMovieStickerPoster
                  : girlMovieStickerClip
                    ? undefined
                    : inheritedMovieStickerPoster;
                const movieStickerSrc = themeId
                  ? stickerPreviewSrc(
                      movieStickerPreview[movieStickerPreviewKey(model.id, themeId)],
                      movieStickerSavedPoster,
                    )
                  : "";
                const movieStickerMissingPoster =
                  Boolean(girlMovieStickerClip) && !girlMovieStickerPoster && !movieStickerSrc;
                const themeMovieStickerSrc = themeId
                  ? stickerPreviewSrc(
                      themeMovieStickerPreview[themeId],
                      themeRecord?.movie_sticker_poster,
                    )
                  : "";
                const photoStickerSrc = themeId
                  ? stickerPreviewSrc(photoStickerPreview[themeId], themeRecord?.photo_sticker)
                  : "";
                return (
                  <div key={themeKey(group.theme)} className="models-theme-group">
                    <div className="models-theme-group-header">
                      <Text className="models-theme-group-eyebrow" color="gray" size="1" weight="medium">
                        Theme
                      </Text>
                      <Flex align="center" gap="3" justify="between" wrap="wrap">
                        <Flex align="center" gap="2" wrap="wrap">
                          <Heading as="h3" size="3">
                            {group.theme}
                          </Heading>
                          <Badge color="iris" size="1" variant="soft">
                            {group.cards.length}
                          </Badge>
                        </Flex>
                        <Flex align="center" gap="2">
                          {themeId ? (
                            <ThemePosterCard
                              busy={busy}
                              src={
                                themePosterUrl.startsWith("blob:")
                                  ? themePosterUrl
                                  : themePosterUrl
                                    ? previewSource(themePosterUrl)
                                    : ""
                              }
                              onUpload={() => onThemePosterClick(themeId)}
                            />
                          ) : null}
                          {themeId ? (
                            <ThemeStickerSlot
                              busy={busy}
                              label="girl movie sticker"
                              hint={
                                movieStickerMissingPoster
                                  ? "Clip saved; poster missing"
                                  : !girlMovieStickerClip &&
                                      !girlMovieStickerPoster &&
                                      inheritedMovieSticker
                                    ? "Theme default"
                                    : undefined
                              }
                              src={movieStickerSrc}
                              onUpload={() => onMovieStickerClick(themeId)}
                              onRemove={
                                girlMovieStickerClip || girlMovieStickerPoster
                                  ? () => onMovieStickerDelete(model.id, themeId)
                                  : undefined
                              }
                            />
                          ) : null}
                          {themeId ? (
                            <ThemeStickerSlot
                              busy={busy}
                              label="theme movie sticker"
                              src={themeMovieStickerSrc}
                              onUpload={() => onThemeMovieStickerClick(themeId)}
                            />
                          ) : null}
                          {themeId ? (
                            <button
                              aria-label={
                                themeAvatarUrl ? "Replace theme avatar" : "Upload theme avatar"
                              }
                              className="models-theme-avatar-btn"
                              disabled={busy}
                              title={
                                themeAvatarUrl ? "Replace theme avatar" : "Upload theme avatar"
                              }
                              type="button"
                              onClick={() => onThemeAvatarClick(themeId)}
                            >
                              {themeAvatarUrl ? (
                                <img alt="" className="models-theme-avatar" src={themeAvatarUrl} />
                              ) : (
                                <span className="models-theme-avatar models-theme-avatar--empty">
                                  <Upload size={14} strokeWidth={2} />
                                </span>
                              )}
                            </button>
                          ) : null}
                        </Flex>
                      </Flex>
                    </div>
                    {group.cards.length > 0 ? (
                      <ThemeCardStrip
                        busy={busy}
                        cards={group.cards}
                        modelId={model.id}
                        publishedInTheme={publishedInTheme}
                        onDeleteCard={onDeleteCard}
                        onDetachCard={onDetachCard}
                        onMoveCard={onMoveCard}
                        onSaveCardPricing={onSaveCardPricing}
                        onSaveCardStatus={onSaveCardStatus}
                        onTrailerClick={onTrailerClick}
                        onTrailerPosterClick={onTrailerPosterClick}
                        onGenerateTrailerPoster={onGenerateTrailerPoster}
                        onMotionPosterClick={onMotionPosterClick}
                        onGenerateMotionPoster={onGenerateMotionPoster}
                      />
                    ) : (
                      <Text color="gray" size="1">
                        No motion cards in this theme.
                      </Text>
                    )}
                    <ThemePhotosSection
                      busy={busy}
                      modelId={model.id}
                      photos={photoCatalog}
                      photoStickerSrc={photoStickerSrc}
                      themeId={themeId}
                      onPhotoStickerClick={
                        themeId ? () => onPhotoStickerClick(themeId) : undefined
                      }
                      onSavePhotoStatus={onSavePhotoStatus}
                    />
                  </div>
                );
              })}
            </Box>
          );
        })()}

        {candidates.length > 0 ? (
          <Flex align="center" gap="2" mt="3" wrap="wrap">
            <Import {...iconProps} />
            <Select.Root disabled={busy} value="" onValueChange={(value) => onAssignCard(value, model.id)}>
              <Select.Trigger placeholder="Import an existing motion card…" style={{ minWidth: 240 }} />
              <Select.Content>
                {candidates
                  .slice()
                  .sort((a, b) => Number(Boolean(a.model_id)) - Number(Boolean(b.model_id)))
                  .map((card) => {
                    const owner = card.model_id
                      ? (() => {
                          const entry = models.find((item) => item.id === card.model_id);
                          return entry ? modelDisplayTitleWithFlag(entry) : card.model_id;
                        })()
                      : null;
                    return (
                      <Select.Item key={card.id} value={card.id}>
                        {card.label} ({card.id})
                        {owner ? ` — from ${owner}` : " — unassigned"}
                      </Select.Item>
                    );
                  })}
              </Select.Content>
            </Select.Root>
          </Flex>
        ) : null}
      </Card>
    </Flex>
  );
}

function ThemeCardStrip({
  busy,
  cards,
  modelId,
  publishedInTheme,
  onDeleteCard,
  onDetachCard,
  onMoveCard,
  onSaveCardPricing,
  onSaveCardStatus,
  onTrailerClick,
  onTrailerPosterClick,
  onGenerateTrailerPoster,
  onMotionPosterClick,
  onGenerateMotionPoster,
}: {
  busy: boolean;
  cards: CardInfo[];
  modelId: string;
  publishedInTheme: CardInfo[];
  onDeleteCard: (card: CardInfo) => void;
  onDetachCard: (cardId: string) => void;
  onMoveCard: (cardId: string, direction: 1 | -1) => void;
  onSaveCardPricing: (cardId: string, pricing: CardPricing) => void;
  onSaveCardStatus: (cardId: string, status: CardStatus) => void;
  onTrailerClick: (cardId: string) => void;
  onTrailerPosterClick: (cardId: string) => void;
  onGenerateTrailerPoster: (cardId: string, trailerUrl: string) => void;
  onMotionPosterClick: (cardId: string) => void;
  onGenerateMotionPoster: (cardId: string, motionUrl: string) => void;
}) {
  const firstId = cards[0]?.id ?? "";
  const [selectedId, setSelectedId] = useState(firstId);
  useEffect(() => {
    if (cards.some((card) => card.id === selectedId)) return;
    setSelectedId(cards[0]?.id ?? "");
  }, [cards, selectedId]);

  const selectedIndex = cards.findIndex((card) => card.id === selectedId);
  const selected = selectedIndex >= 0 ? cards[selectedIndex] : cards[0];
  if (!selected) return null;

  const publishedIndex = publishedInTheme.findIndex((entry) => entry.id === selected.id);
  const tabId = (cardId: string) => `theme-card-tab-${modelId}-${cardId}`;
  const panelId = `theme-card-panel-${modelId}-${selected.id}`;

  return (
    <div className="models-theme-strip">
      <div
        aria-label="Motion cards"
        className="models-theme-strip-track"
        role="tablist"
      >
        {cards.map((card, index) => {
          const selectedCard = card.id === selected.id;
          const isDraft = Boolean(card.draft);
          return (
            <button
              key={card.id}
              aria-controls={panelId}
              aria-selected={selectedCard}
              className={
                selectedCard
                  ? "models-theme-strip-tile is-selected"
                  : "models-theme-strip-tile"
              }
              id={tabId(card.id)}
              role="tab"
              tabIndex={selectedCard ? 0 : -1}
              type="button"
              onClick={() => setSelectedId(card.id)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                event.preventDefault();
                const delta = event.key === "ArrowRight" ? 1 : -1;
                const next = cards[(index + delta + cards.length) % cards.length];
                if (!next) return;
                setSelectedId(next.id);
                document.getElementById(tabId(next.id))?.focus();
              }}
            >
              <span className="models-theme-strip-thumb" aria-hidden="true">
                <StaticMotionThumb card={card} />
                {isDraft ? (
                  <span className="models-theme-strip-chip is-draft">draft</span>
                ) : cardStatusOf(card) === "unpublished" ? (
                  <span className="models-theme-strip-chip is-off">off</span>
                ) : null}
              </span>
              <span className="models-theme-strip-label">
                {index + 1}. {card.label}
              </span>
            </button>
          );
        })}
      </div>

      <div
        aria-labelledby={tabId(selected.id)}
        className="models-theme-strip-detail"
        id={panelId}
        role="tabpanel"
      >
        <SelectedCardPanel
          busy={busy}
          card={selected}
          index={Math.max(0, selectedIndex)}
          modelId={modelId}
          publishedCount={publishedInTheme.length}
          publishedIndex={publishedIndex}
          onDelete={() => onDeleteCard(selected)}
          onDetach={() => onDetachCard(selected.id)}
          onMoveDown={() => onMoveCard(selected.id, 1)}
          onMoveUp={() => onMoveCard(selected.id, -1)}
          onSavePricing={(pricing) => onSaveCardPricing(selected.id, pricing)}
          onSaveStatus={(status) => onSaveCardStatus(selected.id, status)}
          onTrailerClick={() => onTrailerClick(selected.id)}
          onTrailerPosterClick={() => onTrailerPosterClick(selected.id)}
          onGenerateTrailerPoster={() => {
            const trailer = selected.trailer?.trim();
            if (trailer) onGenerateTrailerPoster(selected.id, previewSource(trailer));
          }}
          onMotionPosterClick={() => onMotionPosterClick(selected.id)}
          onGenerateMotionPoster={() => {
            const motion = motionCardVideoSrc(selected);
            if (motion) onGenerateMotionPoster(selected.id, motion);
          }}
        />
      </div>
    </div>
  );
}

/** Non-interactive poster for the theme strip (tiles are already buttons). */
function StaticMotionThumb({ card }: { card: CardInfo }) {
  const poster = card.motionPoster?.trim()
    ? previewSource(card.motionPoster)
    : "";
  if (poster) {
    return (
      <span className="models-card-thumb models-card-thumb--static">
        <img alt="" className="models-card-thumb-media" src={poster} />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      className="models-card-thumb models-card-thumb--empty models-card-thumb--static"
    />
  );
}

function movieStickerPreviewKey(modelId: string, themeId: string): string {
  return `${modelId}:${themeId}`;
}

function stickerPreviewSrc(preview: string | undefined, saved: string | null | undefined): string {
  const raw = preview || saved?.trim() || "";
  if (!raw) return "";
  if (raw.startsWith("blob:") || raw.startsWith("data:")) return raw;
  return previewSource(raw);
}

function ThemeStickerSlot({
  busy,
  label,
  hint,
  src,
  onUpload,
  onRemove,
}: {
  busy: boolean;
  label: string;
  hint?: string;
  src: string;
  onUpload: () => void;
  onRemove?: () => void;
}) {
  const filled = Boolean(src);
  const title = hint
    ? `${hint}. ${filled ? `Replace ${label}` : `Upload ${label}`}`
    : filled
      ? `Replace ${label}`
      : `Upload ${label}`;
  return (
    <span className="models-theme-sticker-wrap">
      <button
        type="button"
        className={filled ? "models-theme-sticker is-filled" : "models-theme-sticker"}
        disabled={busy}
        aria-label={filled ? `Replace ${label}` : `Upload ${label}`}
        title={title}
        onClick={onUpload}
      >
        {filled ? (
          <img alt="" src={src} />
        ) : (
          <span className="models-theme-sticker-empty">
            <Upload size={12} strokeWidth={2} />
          </span>
        )}
      </button>
      {onRemove ? (
        <button
          type="button"
          className="models-theme-sticker-remove"
          disabled={busy}
          aria-label={`Remove ${label}`}
          title={`Remove ${label}`}
          onClick={onRemove}
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

function ThemePosterCard({
  busy,
  src,
  onUpload,
}: {
  busy: boolean;
  src: string;
  onUpload: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    setAttempt(0);
    return () => {
      alive.current = false;
    };
  }, [src]);
  const shown =
    !src || src.startsWith("blob:") || attempt === 0
      ? src
      : `${src}${src.includes("?") ? "&" : "?"}retry=${attempt}`;
  return (
    <button
      type="button"
      className="models-theme-poster-btn"
      disabled={busy}
      title={src ? "Replace theme poster" : "Upload theme poster"}
      onClick={onUpload}
    >
      {shown ? (
        <img
          alt=""
          className="models-theme-poster-img"
          decoding="async"
          src={shown}
          onError={() => {
            if (src.startsWith("blob:") || attempt >= 2) return;
            window.setTimeout(() => {
              if (!alive.current) return;
              setAttempt((current) => (current < 2 ? current + 1 : current));
            }, 200);
          }}
        />
      ) : (
        <span className="models-theme-poster-empty">
          <Upload size={14} strokeWidth={2} />
        </span>
      )}
    </button>
  );
}

function SelectedCardPanel({
  busy,
  card,
  index,
  modelId,
  publishedCount,
  publishedIndex,
  onDelete,
  onDetach,
  onMoveDown,
  onMoveUp,
  onSavePricing,
  onSaveStatus,
  onTrailerClick,
  onTrailerPosterClick,
  onGenerateTrailerPoster,
  onMotionPosterClick,
  onGenerateMotionPoster,
}: {
  busy: boolean;
  card: CardInfo;
  index: number;
  modelId: string;
  publishedCount: number;
  publishedIndex: number;
  onDelete: () => void;
  onDetach: () => void;
  onMoveDown: () => void;
  onMoveUp: () => void;
  onSavePricing: (pricing: CardPricing) => void;
  onSaveStatus: (status: CardStatus) => void;
  onTrailerClick: () => void;
  onTrailerPosterClick: () => void;
  onGenerateTrailerPoster: () => void;
  onMotionPosterClick: () => void;
  onGenerateMotionPoster: () => void;
}) {
  const isDraft = Boolean(card.draft);
  const hasTrailer = Boolean(card.trailer?.trim());
  const hasMotionVideo = Boolean(motionCardVideoSrc(card));
  const hasMotionPoster = Boolean(card.motionPoster?.trim());

  if (isDraft) {
    return (
      <div className="models-card-panel">
        <div className="models-card-panel-head">
          <div className="models-card-panel-title">
            <Text size="3" weight="medium">
              {index + 1}. {card.label}
            </Text>
            <Badge color="amber" size="1" variant="soft">
              draft
            </Badge>
          </div>
          <Flex align="center" gap="2" wrap="wrap">
            <Button asChild size="1">
              <a href={editCardHref(card.id, modelId)}>
                <Pencil {...iconProps} />
                Continue in Video Flow
              </a>
            </Button>
            <Button
              color="red"
              disabled={busy}
              size="1"
              variant="ghost"
              onClick={onDelete}
            >
              <Trash2 {...iconProps} />
              Delete
            </Button>
          </Flex>
        </div>
        <Text as="p" className="models-card-panel-note" color="gray" size="2">
          Not published yet. Finish the video in Video Flow, then publish it — pricing
          and trailer show up here after that.
        </Text>
      </div>
    );
  }

  return (
    <div className="models-card-panel">
      <div className="models-card-panel-head">
        <div className="models-card-panel-title">
          <Text size="3" weight="medium">
            {index + 1}. {card.label}
          </Text>
          <CardStatusBadge busy={busy} status={card.status} onToggle={onSaveStatus} />
          <CardTierBadge tier={card.tier} />
        </div>
        <Flex align="center" gap="1" wrap="wrap">
          <Button
            color="gray"
            disabled={busy || publishedIndex <= 0}
            size="1"
            title="Move earlier"
            variant="ghost"
            onClick={onMoveUp}
          >
            <ChevronUp {...iconProps} />
          </Button>
          <Button
            color="gray"
            disabled={busy || publishedIndex < 0 || publishedIndex >= publishedCount - 1}
            size="1"
            title="Move later"
            variant="ghost"
            onClick={onMoveDown}
          >
            <ChevronDown {...iconProps} />
          </Button>
          <Button asChild size="1" variant="soft">
            <a href={editCardHref(card.id, modelId)}>
              <Pencil {...iconProps} />
              Edit
            </a>
          </Button>
          <Button asChild size="1" variant="soft">
            <a href={playCardHref(modelId, card.id)}>
              <Play {...iconProps} />
              Play
            </a>
          </Button>
          <Button
            color="gray"
            disabled={busy}
            size="1"
            title="Detach from model"
            variant="ghost"
            onClick={onDetach}
          >
            <X {...iconProps} />
          </Button>
          <Button
            color="red"
            disabled={busy}
            size="1"
            title="Delete card"
            variant="ghost"
            onClick={onDelete}
          >
            <Trash2 {...iconProps} />
          </Button>
        </Flex>
      </div>

      <div className="models-card-panel-section">
        <Text className="models-card-panel-label" color="gray" size="1" weight="medium">
          Pricing
        </Text>
        <CardPricingControl busy={busy} pricing={cardPricing(card)} onSave={onSavePricing} />
      </div>

      <div className="models-card-panel-section">
        <Text className="models-card-panel-label" color="gray" size="1" weight="medium">
          Media
        </Text>
        <Flex align="center" gap="2" wrap="wrap">
          {hasMotionVideo ? (
            <Button disabled={busy} size="1" variant="soft" onClick={onMotionPosterClick}>
              <Images {...iconProps} />
              {hasMotionPoster ? "Poster" : "Add poster"}
            </Button>
          ) : null}
          {!hasMotionPoster && hasMotionVideo ? (
            <Button disabled={busy} size="1" variant="ghost" onClick={onGenerateMotionPoster}>
              Generate poster
            </Button>
          ) : null}
          <Button disabled={busy} size="1" variant="soft" onClick={onTrailerClick}>
            <Upload {...iconProps} />
            {hasTrailer ? "Replace trailer" : "Add trailer"}
          </Button>
          {hasTrailer ? (
            <Button disabled={busy} size="1" variant="ghost" onClick={onTrailerPosterClick}>
              Trailer photo
            </Button>
          ) : null}
          {hasTrailer && !card.trailerPoster?.trim() ? (
            <Button disabled={busy} size="1" variant="ghost" onClick={onGenerateTrailerPoster}>
              Generate trailer photo
            </Button>
          ) : null}
        </Flex>
      </div>
    </div>
  );
}

function publishedPhotoPoster(photo: PublishedPhotoInfo): string {
  const raw = photo.clothes || photo.bikini || photo.background || "";
  return raw ? previewSource(raw) : "";
}

function ThemePhotosSection({
  busy,
  modelId,
  photos,
  photoStickerSrc,
  themeId,
  onPhotoStickerClick,
  onSavePhotoStatus,
}: {
  busy: boolean;
  modelId: string;
  photos: PublishedPhotoInfo[];
  photoStickerSrc: string;
  themeId: string | null | undefined;
  onPhotoStickerClick?: () => void;
  onSavePhotoStatus: (cardId: string, slotId: string, status: CardStatus) => void;
}) {
  // Published photo cards belong to the model + theme — not to a motion card.
  const themePhotos = useMemo(
    () =>
      photos.filter((photo) => {
        if ((photo.model_id ?? "") !== modelId) return false;
        if (!themeId) return !photo.theme_id;
        return photo.theme_id === themeId;
      }),
    [photos, modelId, themeId],
  );

  return (
    <div className="models-theme-photos">
      <Flex align="center" gap="2" justify="between" wrap="wrap">
        <Text className="models-card-panel-label" color="gray" size="1" weight="medium">
          Photos
        </Text>
        <Flex align="center" gap="2">
          <Text color="gray" size="1">
            {themePhotos.length} card{themePhotos.length === 1 ? "" : "s"}
          </Text>
          {onPhotoStickerClick ? (
            <ThemeStickerSlot
              busy={busy}
              label="photo sticker"
              src={photoStickerSrc}
              onUpload={onPhotoStickerClick}
            />
          ) : null}
        </Flex>
      </Flex>

      {themePhotos.length === 0 ? (
        <Text color="gray" size="1">
          No photo cards in this theme yet.
        </Text>
      ) : (
        <div className="models-card-ps-thumbs">
          {themePhotos.map((photo) => {
            const status = cardStatusOf(photo);
            const poster = publishedPhotoPoster(photo);
            return (
              <div
                key={photo.id}
                className={`models-card-ps-thumb${
                  status === "unpublished" ? " is-unpublished" : ""
                }`}
                title={photo.label}
              >
                <a
                  className="models-card-ps-thumb-link"
                  href={photoEditHref(photo)}
                  title={`Edit ${photo.label} in Picture Flow`}
                >
                  {poster ? (
                    <img alt="" src={poster} />
                  ) : (
                    <span className="models-card-thumb models-card-thumb--empty" />
                  )}
                </a>
                <button
                  type="button"
                  className={
                    status === "published"
                      ? "models-card-ps-thumb-status is-on"
                      : "models-card-ps-thumb-status is-off"
                  }
                  disabled={busy}
                  aria-label={status === "published" ? "Unpublish photo" : "Publish photo"}
                  title={status === "published" ? "On — click to unpublish" : "Off — click to publish"}
                  onClick={() =>
                    onSavePhotoStatus(
                      photo.card_id,
                      photo.slot_id,
                      status === "published" ? "unpublished" : "published",
                    )
                  }
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function TagsEditor({
  busy,
  suggestions = [],
  value,
  onChange,
}: {
  busy: boolean;
  suggestions?: string[];
  value: string;
  onChange: (value: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const tags = parseTagInput(value);
  const query = draft.trim().toLowerCase();
  const availableSuggestions = mergeTagSuggestions(suggestions)
    .filter((tag) => !tags.includes(tag))
    .filter((tag) => !query || tag.includes(query));

  function setTags(next: string[]) {
    onChange(formatTagsInput(next));
  }

  function addTags(raw: string) {
    const incoming = parseTagInput(raw);
    if (incoming.length === 0) {
      setDraft("");
      return;
    }
    const next = [...tags];
    const seen = new Set(next);
    let added = false;
    for (const tag of incoming) {
      if (seen.has(tag)) continue;
      seen.add(tag);
      next.push(tag);
      added = true;
    }
    setDraft("");
    if (added) setTags(next);
  }

  return (
    <Flex direction="column" gap="2">
      <div className="model-tags-well">
        {tags.map((tag) => (
          <Badge key={tag} className="model-tags-chip" color={tagColor(tag)} size="2" variant="soft">
            {tag}
            <button
              aria-label={`Remove ${tag}`}
              className="model-tags-chip-remove"
              disabled={busy}
              type="button"
              onClick={() => setTags(tags.filter((item) => item !== tag))}
            >
              <X size={12} strokeWidth={2.5} />
            </button>
          </Badge>
        ))}
        <input
          className="model-tags-input"
          aria-label="Add tag"
          disabled={busy}
          placeholder={tags.length === 0 ? "Type a tag and press Enter" : "Add another…"}
          value={draft}
          onChange={(event) => {
            const next = event.currentTarget.value;
            if (next.includes(",")) {
              addTags(next);
              return;
            }
            setDraft(next);
          }}
          onKeyDown={(event) => {
            if (event.key === "Backspace" && !draft && tags.length > 0) {
              setTags(tags.slice(0, -1));
              return;
            }
            if (event.key !== "Enter") return;
            event.preventDefault();
            if (availableSuggestions.length === 1 && query) {
              addTags(availableSuggestions[0]!);
              return;
            }
            addTags(draft);
          }}
        />
      </div>
      {availableSuggestions.length > 0 ? (
        <div className="model-tags-suggest">
          {availableSuggestions.map((tag) => (
            <Button
              key={tag}
              color={tagColor(tag)}
              disabled={busy}
              size="1"
              variant="soft"
              onClick={() => addTags(tag)}
            >
              <Plus size={12} strokeWidth={2.5} />
              {tag}
            </Button>
          ))}
        </div>
      ) : null}
    </Flex>
  );
}

function FlagSvgFilePreview({ file, size = 28 }: { file: File; size?: number }) {
  const [src, setSrc] = useState("");

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  if (!src) return null;
  return (
    <img
      alt=""
      src={src}
      style={{
        width: size,
        height: Math.round((size * 3) / 4),
        objectFit: "cover",
        display: "block",
        flexShrink: 0,
        borderRadius: 4,
        border: "1px solid var(--gray-a6)",
        background: "var(--gray-a2)",
      }}
    />
  );
}

function CreateModelFields({
  busy,
  modelCity,
  modelColorEnd,
  modelColorStart,
  modelLightColor1,
  modelLightColor2,
  modelCountry,
  modelFlagFile,
  modelId,
  modelLabel,
  modelName,
  modelTags,
  stacked = false,
  suggestedTags = [],
  onModelCityChange,
  onModelColorEndChange,
  onModelColorStartChange,
  onModelLightColor1Change,
  onModelLightColor2Change,
  onModelCountryChange,
  onModelFlagCountrySelect,
  onModelFlagFileChange,
  onModelIdChange,
  onModelLabelChange,
  onModelNameChange,
  onModelTagsChange,
  onSubmit,
}: {
  busy: boolean;
  modelCity: string;
  modelColorEnd: string;
  modelColorStart: string;
  modelLightColor1: string;
  modelLightColor2: string;
  modelCountry: string;
  modelFlagFile: File | null;
  modelId: string;
  modelLabel: string;
  modelName: string;
  modelTags: string;
  stacked?: boolean;
  suggestedTags?: string[];
  onModelCityChange: (value: string) => void;
  onModelColorEndChange: (value: string) => void;
  onModelColorStartChange: (value: string) => void;
  onModelLightColor1Change: (value: string) => void;
  onModelLightColor2Change: (value: string) => void;
  onModelCountryChange: (value: string) => void;
  onModelFlagCountrySelect: (countryCode: string) => void;
  onModelFlagFileChange: (file: File | null) => void;
  onModelIdChange: (value: string) => void;
  onModelLabelChange: (value: string) => void;
  onModelNameChange: (value: string) => void;
  onModelTagsChange: (value: string) => void;
  onSubmit: () => void;
}) {
  return (
    <Flex direction="column" gap="3">
      <Grid columns={stacked ? "1" : { initial: "1", md: "2" }} gap="3">
        <label>
          <Text as="div" mb="1" size="2" weight="medium">
            Model id
          </Text>
          <TextField.Root
            disabled={busy}
            placeholder="janja"
            value={modelId}
            onChange={(event) => onModelIdChange(event.currentTarget.value)}
          />
        </label>
        <label>
          <Text as="div" mb="1" size="2" weight="medium">
            Label
          </Text>
          <TextField.Root
            disabled={busy}
            placeholder="janja"
            value={modelLabel}
            onChange={(event) => onModelLabelChange(event.currentTarget.value)}
          />
        </label>
        <label>
          <Text as="div" mb="1" size="2" weight="medium">
            Influencer name
          </Text>
          <TextField.Root
            disabled={busy}
            placeholder="Juliana"
            value={modelName}
            onChange={(event) => onModelNameChange(event.currentTarget.value)}
          />
        </label>
        <Box>
          <Text as="div" mb="1" size="2" weight="medium">
            Flag SVG
          </Text>
          <Flex align="center" gap="2" wrap="wrap">
            {modelFlagFile ? <FlagSvgFilePreview file={modelFlagFile} size={32} /> : null}
            <CountryFlagPicker busy={busy} size="2" onSelect={onModelFlagCountrySelect} />
            <Button asChild disabled={busy} size="2" variant="soft">
              <label style={{ cursor: busy ? "not-allowed" : "pointer" }}>
                <Upload {...iconProps} />
                {modelFlagFile ? "Change SVG" : "Choose SVG"}
                <input
                  accept="image/svg+xml,.svg"
                  disabled={busy}
                  hidden
                  type="file"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0] ?? null;
                    event.currentTarget.value = "";
                    onModelFlagFileChange(file);
                  }}
                />
              </label>
            </Button>
            {modelFlagFile ? (
              <>
                <Text color="gray" size="1" truncate style={{ maxWidth: 160 }}>
                  {modelFlagFile.name}
                </Text>
                <Button
                  color="gray"
                  disabled={busy}
                  size="1"
                  variant="ghost"
                  onClick={() => onModelFlagFileChange(null)}
                >
                  Clear
                </Button>
              </>
            ) : null}
          </Flex>
        </Box>
        <label>
          <Text as="div" mb="1" size="2" weight="medium">
            City
          </Text>
          <TextField.Root
            disabled={busy}
            placeholder="Buenos Aires"
            value={modelCity}
            onChange={(event) => onModelCityChange(event.currentTarget.value)}
          />
        </label>
        <label>
          <Text as="div" mb="1" size="2" weight="medium">
            Country
          </Text>
          <TextField.Root
            disabled={busy}
            placeholder="Argentina"
            value={modelCountry}
            onChange={(event) => onModelCountryChange(event.currentTarget.value)}
          />
        </label>
      </Grid>
      <Box>
        <Text as="div" mb="1" size="2" weight="medium">
          Tags
        </Text>
        <TagsEditor
          busy={busy}
          suggestions={suggestedTags}
          value={modelTags}
          onChange={onModelTagsChange}
        />
      </Box>
      <Box>
        <Text as="div" mb="2" size="2" weight="bold">
          Card overlay
        </Text>
        <Grid columns={stacked ? "1" : { initial: "1", md: "2" }} gap="3">
          <ColorField
            busy={busy}
            label="Start"
            value={modelColorStart}
            onChange={onModelColorStartChange}
          />
          <ColorField
            busy={busy}
            label="End"
            value={modelColorEnd}
            onChange={onModelColorEndChange}
          />
        </Grid>
      </Box>
      <Box>
        <Text as="div" mb="2" size="2" weight="bold">
          Card light
        </Text>
        <Grid columns={stacked ? "1" : { initial: "1", md: "2" }} gap="3">
          <ColorField
            busy={busy}
            label="Light 1"
            value={modelLightColor1}
            onChange={onModelLightColor1Change}
          />
          <ColorField
            busy={busy}
            label="Light 2"
            value={modelLightColor2}
            onChange={onModelLightColor2Change}
          />
        </Grid>
      </Box>
      <Flex align={stacked ? "stretch" : "end"}>
        <Button
          disabled={busy || !modelId.trim()}
          style={stacked ? { width: "100%" } : undefined}
          onClick={onSubmit}
        >
          <UserRound {...iconProps} />
          Create model
        </Button>
      </Flex>
    </Flex>
  );
}

function CreateCardForm({
  busy,
  cardId,
  cardLabel,
  onCancel,
  onCardIdChange,
  onCardLabelChange,
  onSubmit,
}: {
  busy: boolean;
  cardId: string;
  cardLabel: string;
  onCancel: () => void;
  onCardIdChange: (value: string) => void;
  onCardLabelChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    rootRef.current?.scrollIntoView({ block: "nearest" });
  }, []);

  return (
    <Flex
      ref={rootRef}
      direction="column"
      gap="3"
      style={{
        padding: 12,
        borderRadius: 10,
        background: "var(--gray-2)",
        border: "1px solid var(--gray-5)",
      }}
    >
      <label>
        <Text as="div" mb="1" size="1" weight="medium">
          Card id
        </Text>
        <TextField.Root
          autoFocus
          disabled={busy}
          placeholder="shine_5"
          value={cardId}
          onChange={(event) => onCardIdChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && cardId.trim()) onSubmit();
          }}
        />
      </label>
      <label>
        <Text as="div" mb="1" size="1" weight="medium">
          Label
        </Text>
        <TextField.Root
          disabled={busy}
          placeholder="Shine 5"
          value={cardLabel}
          onChange={(event) => onCardLabelChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && cardId.trim()) onSubmit();
          }}
        />
      </label>
      <Flex gap="2" justify="end">
        <Button color="gray" disabled={busy} variant="soft" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={busy || !cardId.trim()} onClick={onSubmit}>
          <Plus {...iconProps} />
          Create & edit
        </Button>
      </Flex>
    </Flex>
  );
}
