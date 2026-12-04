import { normalizeMediaUrl } from "@/lib/mediaUrl";
import { getHdVideoEnabled } from "@/services/videoQualityPrefs";
import { api } from "../scratch/api";

/** Slim shelf row from GET /api/cards (player). */
export type CatalogMotionCard = {
  id: string;
  label: string;
  model_id?: string;
  theme_id?: string;
  tier?: string;
  sort_order?: number;
  price?: number;
  replayPrice?: number;
  maxWin?: number;
  poster?: string;
};

/** Play media from GET /api/cards/{id}/play. */
export type MotionPlayCard = {
  id: string;
  label: string;
  model_id?: string;
  theme_id?: string;
  bottom: string;
  foreground: string;
  bottomHd?: string;
  foregroundHd?: string;
  /** Public mesh URL, e.g. `/mesh/girl_1.json`. */
  mesh: string;
  poster?: string;
  chromaKey: boolean;
};

/** Slim shelf row from GET /api/photo-scratch (player). */
export type CatalogPhotoCard = {
  id: string;
  label: string;
  model_id?: string;
  theme_id?: string;
  sort_order?: number;
  cardPrice?: number;
  poster?: string;
};

/** Play media from GET /api/photo-scratch/{id}/play. */
export type PhotoPlayCard = {
  id: string;
  label: string;
  model_id?: string;
  theme_id?: string;
  background: string;
  bikini: string;
  clothes: string;
  mesh: string;
  intro?: string;
  cardPrice?: number;
};

type CardsPayload = { cards?: unknown[] };
type PhotoPayload = { cards?: unknown[] };

/**
 * Convert a workspace path (`public/cards/...`) to a site URL (`/cards/...`).
 * Absolute http(s) host URLs under Vite media prefixes are rewritten to
 * same-origin paths via normalizeMediaUrl (CORS-safe for WebGL textures).
 */
export function toPublicMediaUrl(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("/")
  ) {
    return normalizeMediaUrl(trimmed);
  }
  const queryStart = trimmed.search(/[?#]/);
  const pathPart = queryStart >= 0 ? trimmed.slice(0, queryStart) : trimmed;
  const query = queryStart >= 0 ? trimmed.slice(queryStart) : "";
  const withoutPublic = pathPart.startsWith("public/")
    ? pathPart.slice("public/".length)
    : pathPart;
  const parts = withoutPublic.split("/").filter(Boolean);
  return normalizeMediaUrl(`/${parts.map(encodeURIComponent).join("/")}${query}`);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function motionShelfFromRow(entry: unknown): CatalogMotionCard | null {
  const row = asRecord(entry);
  if (!row) return null;
  const id = optionalString(row.id);
  const label = optionalString(row.label);
  if (!id || !label) return null;
  const posterRaw =
    optionalString(row.poster) ??
    optionalString(row.motionPoster) ??
    optionalString(row.trailerPoster);
  return {
    id,
    label,
    model_id: optionalString(row.modelId) ?? optionalString(row.model_id),
    theme_id: optionalString(row.themeId) ?? optionalString(row.theme_id),
    tier: optionalString(row.tier),
    sort_order:
      optionalNumber(row.sortOrder) ?? optionalNumber(row.sort_order) ?? 0,
    price: optionalNumber(row.price),
    replayPrice:
      optionalNumber(row.replayPrice) ?? optionalNumber(row.replay_price),
    maxWin: optionalNumber(row.maxWin) ?? optionalNumber(row.max_win),
    poster: posterRaw ? toPublicMediaUrl(posterRaw) : undefined,
  };
}

function parseMotionShelf(data: CardsPayload): CatalogMotionCard[] {
  if (!Array.isArray(data.cards)) return [];
  const cards: CatalogMotionCard[] = [];
  for (const entry of data.cards) {
    const card = motionShelfFromRow(entry);
    if (card) cards.push(card);
  }
  return cards;
}

function photoShelfFromRow(entry: unknown): CatalogPhotoCard | null {
  const row = asRecord(entry);
  if (!row) return null;
  const id = optionalString(row.id);
  const label = optionalString(row.label);
  if (!id || !label) return null;
  const posterRaw =
    optionalString(row.poster) ??
    optionalString(row.clothes) ??
    optionalString(row.bikini) ??
    optionalString(row.background);
  return {
    id,
    label,
    model_id: optionalString(row.modelId) ?? optionalString(row.model_id),
    theme_id: optionalString(row.themeId) ?? optionalString(row.theme_id),
    sort_order:
      optionalNumber(row.sortOrder) ?? optionalNumber(row.sort_order) ?? 0,
    cardPrice:
      optionalNumber(row.price) ?? optionalNumber(row.cardPrice) ?? optionalNumber(row.card_price),
    poster: posterRaw ? toPublicMediaUrl(posterRaw) : undefined,
  };
}

function parsePhotoShelf(data: PhotoPayload): CatalogPhotoCard[] {
  if (!Array.isArray(data.cards)) return [];
  const cards: CatalogPhotoCard[] = [];
  for (const entry of data.cards) {
    const card = photoShelfFromRow(entry);
    if (card) cards.push(card);
  }
  return cards;
}

function motionPlayFromRow(entry: unknown): MotionPlayCard | null {
  const row = asRecord(entry);
  if (!row) return null;
  const id = optionalString(row.id);
  const label = optionalString(row.label);
  const bottom =
    optionalString(row.bottom) ?? optionalString(row.background);
  const foreground = optionalString(row.foreground);
  const meshRaw = optionalString(row.mesh);
  if (!id || !label || !bottom || !foreground || !meshRaw) return null;
  const bottomHd = optionalString(row.backgroundHd) ?? optionalString(row.background_hd);
  const foregroundHd =
    optionalString(row.foregroundHd) ?? optionalString(row.foreground_hd);
  const posterRaw = optionalString(row.poster);
  const mesh = meshRaw.includes("/")
    ? toPublicMediaUrl(meshRaw)
    : toPublicMediaUrl(`mesh/${meshRaw}`);
  return {
    id,
    label,
    model_id: optionalString(row.modelId) ?? optionalString(row.model_id),
    theme_id: optionalString(row.themeId) ?? optionalString(row.theme_id),
    bottom: toPublicMediaUrl(bottom),
    foreground: toPublicMediaUrl(foreground),
    ...(bottomHd && foregroundHd
      ? {
          bottomHd: toPublicMediaUrl(bottomHd),
          foregroundHd: toPublicMediaUrl(foregroundHd),
        }
      : {}),
    mesh,
    poster: posterRaw ? toPublicMediaUrl(posterRaw) : undefined,
    chromaKey: row.chromaKey === true || row.chroma_key === true || id === "original",
  };
}

function photoPlayFromRow(entry: unknown): PhotoPlayCard | null {
  const row = asRecord(entry);
  if (!row) return null;
  const id = optionalString(row.id);
  const label = optionalString(row.label);
  const background = optionalString(row.background);
  const bikini = optionalString(row.bikini);
  const clothes = optionalString(row.clothes);
  const mesh = optionalString(row.mesh);
  if (!id || !label || !background || !bikini || !clothes || !mesh) return null;
  const introRaw = optionalString(row.intro);
  return {
    id,
    label,
    model_id: optionalString(row.modelId) ?? optionalString(row.model_id),
    theme_id: optionalString(row.themeId) ?? optionalString(row.theme_id),
    background: toPublicMediaUrl(background),
    bikini: toPublicMediaUrl(bikini),
    clothes: toPublicMediaUrl(clothes),
    mesh: toPublicMediaUrl(mesh),
    intro: introRaw ? toPublicMediaUrl(introRaw) : undefined,
    cardPrice: optionalNumber(row.price) ?? optionalNumber(row.cardPrice),
  };
}

let motionCatalogPromise: Promise<CatalogMotionCard[]> | null = null;
let photoCatalogPromise: Promise<CatalogPhotoCard[]> | null = null;

async function loadCatalogMotionCards(): Promise<CatalogMotionCard[]> {
  try {
    const data = await api<CardsPayload>("/api/cards");
    const cards = parseMotionShelf(data);
    if (cards.length > 0) return cards;
  } catch {
    // API down — use the static write-through mirror when present.
  }
  try {
    const response = await fetch("/cards/index.json", { cache: "no-store" });
    if (!response.ok) return [];
    return parseMotionShelf((await response.json()) as CardsPayload);
  } catch {
    return [];
  }
}

async function loadCatalogPhotoCards(): Promise<CatalogPhotoCard[]> {
  try {
    const data = await api<PhotoPayload>("/api/photo-scratch");
    const cards = parsePhotoShelf(data);
    if (cards.length > 0) return cards;
  } catch {
    // API down — use the static write-through mirror when present.
  }
  try {
    const response = await fetch("/photo-scratch/index.json", { cache: "no-store" });
    if (!response.ok) return [];
    return parsePhotoShelf((await response.json()) as PhotoPayload);
  } catch {
    return [];
  }
}

/**
 * Swap in the HD clips when the player turned on HD Videos and the card has
 * them. Only the scratch game should call this — thumbnails and posters keep
 * the light delivery clips.
 */
export function withPreferredVideoQuality(
  card: MotionPlayCard,
  hd?: boolean,
): MotionPlayCard {
  if (!card.bottomHd || !card.foregroundHd) return card;
  const enabled = hd ?? getHdVideoEnabled();
  if (!enabled) return card;
  return { ...card, bottom: card.bottomHd, foreground: card.foregroundHd };
}

/** Page-lifetime memo — settle/enrich callers share one in-flight fetch. */
export function fetchCatalogMotionCards(): Promise<CatalogMotionCard[]> {
  if (!motionCatalogPromise) {
    motionCatalogPromise = loadCatalogMotionCards();
  }
  return motionCatalogPromise;
}

export function fetchCatalogPhotoCards(): Promise<CatalogPhotoCard[]> {
  if (!photoCatalogPromise) {
    photoCatalogPromise = loadCatalogPhotoCards();
  }
  return photoCatalogPromise;
}

const motionPlayCache = new Map<string, Promise<MotionPlayCard | null>>();
const photoPlayCache = new Map<string, Promise<PhotoPlayCard | null>>();

export function fetchMotionPlay(cardId: string): Promise<MotionPlayCard | null> {
  const id = cardId.trim();
  if (!id) return Promise.resolve(null);
  let pending = motionPlayCache.get(id);
  if (!pending) {
    pending = (async () => {
      try {
        const data = await api<unknown>(
          `/api/cards/${encodeURIComponent(id)}/play`,
        );
        const card = motionPlayFromRow(data);
        if (!card) {
          motionPlayCache.delete(id);
          return null;
        }
        return withPreferredVideoQuality(card);
      } catch {
        motionPlayCache.delete(id);
        return null;
      }
    })();
    motionPlayCache.set(id, pending);
  }
  return pending;
}

export function fetchPhotoPlay(cardId: string): Promise<PhotoPlayCard | null> {
  const id = cardId.trim();
  if (!id) return Promise.resolve(null);
  let pending = photoPlayCache.get(id);
  if (!pending) {
    pending = (async () => {
      try {
        const data = await api<unknown>(
          `/api/photo-scratch/${encodeURIComponent(id)}/play`,
        );
        const card = photoPlayFromRow(data);
        if (!card) {
          photoPlayCache.delete(id);
          return null;
        }
        return card;
      } catch {
        photoPlayCache.delete(id);
        return null;
      }
    })();
    photoPlayCache.set(id, pending);
  }
  return pending;
}

/** Basename for `/mesh/{name}` fetches when the play payload still has a full URL. */
export function meshFileName(mesh: string): string {
  const trimmed = mesh.trim();
  if (!trimmed) return "";
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  const parts = withoutQuery.split("/").filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}
