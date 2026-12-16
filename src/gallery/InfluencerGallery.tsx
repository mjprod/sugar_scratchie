import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from "react";
import { api } from "../shared/api";
import { hrefWithModel } from "../shared/currentModel";
import { fetchModels, fetchPhotoSets, type ModelInfo, type PhotoSet } from "../shared/models";
import { fetchThemes, type ThemeInfo } from "../shared/themes";
import { COSPLAY_THEMES } from "../sugarDress/lib/dressEdit";
import {
  deleteGalleryCouple,
  fetchGalleryWithCouples,
  type GalleryCouple,
  type GalleryImage,
} from "../sugarDress/lib/modelGallery";

type PhotoCard = {
  id: string;
  set_id?: string;
  slot_id?: string;
  label?: string;
  background?: string;
  bikini?: string;
  clothes?: string;
  model_id?: string | null;
  theme_id?: string | null;
};

type MotionCard = {
  id: string;
  label: string;
  model_id?: string | null;
  theme_id?: string | null;
  background?: string;
  foreground?: string;
  trailerPoster?: string | null;
  motionPoster?: string | null;
  photos?: { id: string; src: string }[];
};

type Frame = "portrait" | "square" | "wide";

type HistoryTile = {
  id: string;
  src: string;
  title: string;
  caption: string;
  href: string;
  frame: Frame;
};

type Cluster = {
  id: string;
  label: string;
  tiles: HistoryTile[];
  /** Set on a gallery couple, so it can be unpaired. */
  coupleId?: string;
};

type Block = {
  id: string;
  label: string;
  clusters: Cluster[];
};

type Shelf = {
  id: string;
  label: string;
  blocks: Block[];
};

const STILL = /\.(avif|gif|jpe?g|png|webp)(\?|$)/i;
const VIDEO = /\.(m4v|mov|mp4|webm)(\?|$)/i;
const LEAD_TILES = 6;

const FRAME_SIZE: Record<Frame, { width: number; height: number }> = {
  portrait: { width: 390, height: 672 },
  square: { width: 512, height: 512 },
  wide: { width: 820, height: 312 },
};

function modelName(model: Pick<ModelInfo, "id" | "label" | "influencerName">): string {
  return model.influencerName?.trim() || model.label.trim() || model.id;
}

function mediaSrc(value: string | null | undefined): string {
  const raw = value?.trim() ?? "";
  if (!raw || VIDEO.test(raw)) return "";
  if (raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("/")) return raw;
  if (raw.startsWith("public/")) return `/${raw.slice("public/".length)}`;
  if (!STILL.test(raw) && !raw.includes("/")) return "";
  return `/${raw.replace(/^\/+/, "")}`;
}

function formatWhen(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const ms = seconds > 1e12 ? seconds : seconds * 1000;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(ms));
}

function errorText(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : fallback;
  try {
    const body = JSON.parse(raw) as { detail?: unknown };
    if (typeof body.detail === "string" && body.detail.trim()) return body.detail;
  } catch {
    /* The API sometimes returns plain text. */
  }
  return raw || fallback;
}

function readModelQuery(): string {
  return new URLSearchParams(window.location.search).get("model")?.trim() ?? "";
}

function pictureHref(card: PhotoCard): string {
  const setId = card.set_id?.trim() ?? "";
  const slotId = card.slot_id?.trim() ?? "";
  if (!setId) return "/dashboard/picture-flow";
  const params = new URLSearchParams({ set: setId });
  if (slotId) params.set("slot", slotId);
  return `/dashboard/picture-flow?${params.toString()}`;
}

function isBikini(image: GalleryImage): boolean {
  if (image.kind === "bikini") return true;
  if (image.kind === "cosplay") return false;
  return image.prompt.trim().toLowerCase().startsWith("bikini");
}

function themeLabel(id: string, labels: Map<string, string>): string {
  if (!id || id === "none") return "Dress";
  return labels.get(id) ?? COSPLAY_THEMES.find((theme) => theme.id === id)?.label ?? id;
}

function pushTile(tiles: HistoryTile[], seen: Set<string>, tile: HistoryTile | null) {
  if (!tile?.src || seen.has(tile.src)) return;
  seen.add(tile.src);
  tiles.push(tile);
}

function galleryTile(modelId: string, image: GalleryImage, fallback: string): HistoryTile | null {
  const src = mediaSrc(image.url || image.path);
  if (!src) return null;
  const when = formatWhen(image.created_at);
  const prompt = image.prompt.trim();
  const generic =
    !prompt ||
    prompt.toLowerCase() === fallback.toLowerCase() ||
    prompt.toLowerCase() === "bikini" ||
    prompt.toLowerCase() === "generated" ||
    /^cosplay\b/i.test(prompt);
  return {
    id: `${modelId}-${image.id}`,
    src,
    title: generic ? when || fallback : prompt,
    caption: generic ? "" : when,
    href: hrefWithModel("/dashboard/video-flow/dress", modelId),
    frame: "portrait",
  };
}

function shelfCount(shelf: Shelf): number {
  return shelf.blocks.reduce(
    (total, block) => total + block.clusters.reduce((sum, cluster) => sum + cluster.tiles.length, 0),
    0,
  );
}

function keepBlocks(blocks: Block[]): Block[] {
  return blocks
    .map((block) => ({
      ...block,
      clusters: block.clusters.filter((cluster) => cluster.tiles.length > 0),
    }))
    .filter((block) => block.clusters.length > 0);
}

function themeBuckets<T>(
  rows: T[],
  themeId: (row: T) => string,
  order: Map<string, number>,
  labels: Map<string, string>,
): { id: string; label: string; rows: T[] }[] {
  const buckets = new Map<string, T[]>();
  for (const row of rows) {
    const id = themeId(row).trim() || "none";
    const list = buckets.get(id) ?? [];
    list.push(row);
    buckets.set(id, list);
  }
  return [...buckets.entries()]
    .sort((a, b) => (order.get(a[0]) ?? 10_000) - (order.get(b[0]) ?? 10_000) || themeLabel(a[0], labels).localeCompare(themeLabel(b[0], labels)))
    .map(([id, items]) => ({ id, label: themeLabel(id, labels), rows: items }));
}

function slotIndex(card: PhotoCard): number {
  const fromId = /slot_(\d+)/i.exec(card.slot_id ?? "");
  if (fromId) return Number(fromId[1]);
  const fromLabel = /(\d+)\s*$/.exec(card.label ?? "");
  return fromLabel ? Number(fromLabel[1]) : 999;
}

const PICTURE_LAYERS: { field: "background" | "bikini" | "clothes"; title: string }[] = [
  { field: "background", title: "Background" },
  { field: "bikini", title: "Biquini" },
  { field: "clothes", title: "Top" },
];

type PictureSet = {
  id: string;
  label: string;
  themeId: string;
  slots: PhotoCard[];
};

function pictureSets(rows: PhotoCard[], parents: Map<string, PhotoSet>): PictureSet[] {
  const groups = new Map<string, PhotoCard[]>();
  for (const row of rows) {
    const id = row.set_id?.trim() || row.id;
    const list = groups.get(id) ?? [];
    list.push(row);
    groups.set(id, list);
  }
  return [...groups.values()]
    .map((slots) => {
      const id = slots[0]?.set_id?.trim() || slots[0]?.id || "";
      const parent = parents.get(id);
      const themeId =
        slots.map((slot) => slot.theme_id?.trim() || "").find(Boolean) || parent?.theme_id?.trim() || "";
      slots.sort(
        (a, b) => slotIndex(a) - slotIndex(b) || (a.label ?? "").localeCompare(b.label ?? "", undefined, { numeric: true }),
      );
      return { id, label: parent?.label?.trim() || slots[0]?.label?.trim() || id, themeId, slots };
    })
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

function themedBlocks<T>(
  rows: T[],
  themeId: (row: T) => string,
  toCluster: (row: T) => Cluster,
  order: Map<string, number>,
  labels: Map<string, string>,
): Block[] {
  const blocks: Block[] = [];
  for (const group of themeBuckets(rows, themeId, order, labels)) {
    const clusters = group.rows.map(toCluster).filter((cluster) => cluster.tiles.length > 0);
    if (clusters.length === 0) continue;
    if (group.id === "none") {
      for (const cluster of clusters) {
        blocks.push({ id: cluster.id, label: cluster.label, clusters: [{ ...cluster, label: "" }] });
      }
      continue;
    }
    blocks.push({ id: group.id, label: group.label, clusters });
  }
  return blocks;
}

function buildHistory(
  model: ModelInfo,
  images: GalleryImage[],
  couples: GalleryCouple[],
  photos: PhotoCard[],
  photoSets: PhotoSet[],
  cards: MotionCard[],
  themes: ThemeInfo[],
): Shelf[] {
  const labels = new Map(themes.map((theme) => [theme.id, theme.label]));
  const order = new Map(themes.map((theme) => [theme.id, theme.sort_order]));
  const seen = new Set<string>();
  const shelves: Shelf[] = [];
  const addShelf = (id: string, label: string, blocks: Block[]) => {
    const kept = keepBlocks(blocks);
    if (kept.length) shelves.push({ id, label, blocks: kept });
  };

  const profile: HistoryTile[] = [];
  const profileHref = `/dashboard/models?model=${encodeURIComponent(model.id)}`;
  const profileStills: { id: string; src: string | null | undefined; title: string; frame: Frame }[] = [
    { id: "avatar", src: model.avatar, title: "Portrait", frame: "square" },
    { id: "main", src: model.mainPictureUrl, title: "Main picture", frame: "portrait" },
    { id: "dress", src: model.profileDressUrl, title: "Profile dress", frame: "portrait" },
    { id: "cover", src: model.coverUrl, title: "Cover", frame: "wide" },
    { id: "pack", src: model.packFacePosterUrl, title: "Pack", frame: "portrait" },
    { id: "pack-2", src: model.packFacePosterUrl2, title: "Pack 2", frame: "portrait" },
    { id: "swipe", src: model.swipePosterUrl, title: "Swipe", frame: "portrait" },
    { id: "ultra", src: model.ultraCardTrailerPosterUrl, title: "Trailer", frame: "portrait" },
  ];
  for (const still of profileStills) {
    pushTile(profile, seen, {
      id: `${model.id}-${still.id}`,
      src: mediaSrc(still.src),
      title: still.title,
      caption: "",
      href: profileHref,
      frame: still.frame,
    });
  }
  const avatars = Object.entries(model.theme_avatars ?? {}).sort(
    (a, b) => (order.get(a[0]) ?? 10_000) - (order.get(b[0]) ?? 10_000) || themeLabel(a[0], labels).localeCompare(themeLabel(b[0], labels)),
  );
  for (const [themeId, url] of avatars) {
    pushTile(profile, seen, {
      id: `${model.id}-theme-${themeId}`,
      src: mediaSrc(url),
      title: themeLabel(themeId, labels),
      caption: "Theme portrait",
      href: profileHref,
      frame: "square",
    });
  }
  addShelf("profile", "Profile", [{ id: "profile", label: "", clusters: [{ id: "profile", label: "", tiles: profile }] }]);

  const coupleLabel = (image: GalleryImage) =>
    image.kind === "bikini" ? "Bikini" : image.kind === "cosplay" ? themeLabel(image.theme || "none", labels) : "Still";
  const coupleSeen = new Set<string>();
  addShelf("couples", "Couples", [
    {
      id: "couples",
      label: "",
      clusters: couples.map((couple, index) => {
        const tiles: HistoryTile[] = [];
        const href = hrefWithModel("/dashboard/video-flow/dress", model.id);
        const roles = [["Before", couple.first], ["After", couple.second], ["Clothes", couple.third]] as const;
        for (const [role, image] of roles) {
          if (!image) continue;
          const src = mediaSrc(image.url || image.path);
          if (!src) continue;
          coupleSeen.add(src);
          tiles.push({
            id: `${couple.id}-${role}`,
            src,
            title: role === "Clothes" ? role : `${role} · ${coupleLabel(image)}`,
            caption: "",
            href,
            frame: "portrait",
          });
        }
        const when = formatWhen(couple.created_at);
        return {
          id: couple.id,
          label: `Couple ${couples.length - index}${when ? ` · ${when}` : ""}`,
          tiles,
          coupleId: couple.id,
        };
      }),
    },
  ]);

  const sorted = [...images].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  const bikini: HistoryTile[] = [];
  const other: HistoryTile[] = [];
  const cosplay = new Map<string, GalleryImage[]>();
  for (const image of sorted) {
    if (isBikini(image)) {
      pushTile(bikini, seen, galleryTile(model.id, image, "Bikini"));
      continue;
    }
    if (image.kind === "cosplay") {
      const themeId = image.theme || "none";
      const rows = cosplay.get(themeId) ?? [];
      rows.push(image);
      cosplay.set(themeId, rows);
      continue;
    }
    pushTile(other, seen, galleryTile(model.id, image, "Saved still"));
  }
  addShelf("bikini", "Bikini", [{ id: "bikini", label: "", clusters: [{ id: "bikini", label: "", tiles: bikini }] }]);

  const dressOrder = [
    ...COSPLAY_THEMES.map((theme) => theme.id).filter((id) => cosplay.has(id)),
    ...[...cosplay.keys()]
      .filter((id) => id !== "none" && !COSPLAY_THEMES.some((theme) => theme.id === id))
      .sort((a, b) => themeLabel(a, labels).localeCompare(themeLabel(b, labels))),
    ...(cosplay.has("none") ? ["none"] : []),
  ];
  const dressBlocks: Block[] = dressOrder.map((themeId) => {
    const tiles: HistoryTile[] = [];
    const label = themeId === "none" ? "Other" : themeLabel(themeId, labels);
    for (const image of cosplay.get(themeId) ?? []) pushTile(tiles, seen, galleryTile(model.id, image, label));
    return { id: themeId, label, clusters: [{ id: themeId, label: "", tiles }] };
  });
  const untagged = dressBlocks.find((block) => block.id === "none");
  if (other.length && untagged) untagged.clusters[0]?.tiles.push(...other);
  else if (other.length) dressBlocks.push({ id: "other", label: "Other", clusters: [{ id: "other", label: "", tiles: other }] });
  addShelf("dress", "Dress", dressBlocks);

  const parents = new Map(photoSets.map((set) => [set.id, set]));
  const herPhotos = photos.filter((card) => (card.model_id ?? "").trim() === model.id);
  addShelf(
    "pictures",
    "Picture cards",
    themedBlocks(
      pictureSets(herPhotos, parents),
      (set) => set.themeId,
      (set) => {
        const tiles: HistoryTile[] = [];
        for (const slot of set.slots) {
          const slotLabel = slot.label?.trim() || "Photo";
          for (const layer of PICTURE_LAYERS) {
            pushTile(tiles, seen, {
              id: `${slot.id}-${layer.field}`,
              src: mediaSrc(slot[layer.field]),
              title: `${slotLabel} · ${layer.title}`,
              caption: "",
              href: pictureHref(slot),
              frame: "portrait",
            });
          }
        }
        return { id: set.id, label: set.label, tiles };
      },
      order,
      labels,
    ),
  );

  const herCards = [...cards.filter((card) => (card.model_id ?? "").trim() === model.id)].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { numeric: true }),
  );
  const cardHref = (cardId: string) => `/dashboard/video-flow/run?card=${encodeURIComponent(cardId)}`;
  addShelf(
    "motion",
    "Motion cards",
    themedBlocks(
      herCards,
      (card) => card.theme_id ?? "",
      (card) => {
        const tiles: HistoryTile[] = [];
        const href = cardHref(card.id);
        const stills: { id: string; src: string | null | undefined; title: string }[] = [
          { id: "motion", src: card.motionPoster, title: "Motion" },
          { id: "trailer", src: card.trailerPoster, title: "Trailer" },
          { id: "background", src: card.background, title: "Background" },
          { id: "foreground", src: card.foreground, title: "Foreground" },
        ];
        for (const still of stills) {
          pushTile(tiles, seen, {
            id: `${card.id}-${still.id}`,
            src: mediaSrc(still.src),
            title: still.title,
            caption: "",
            href,
            frame: "portrait",
          });
        }
        for (const photo of card.photos ?? []) {
          pushTile(tiles, seen, {
            id: `${card.id}-photo-${photo.id}`,
            src: mediaSrc(photo.src),
            title: "Source photo",
            caption: "",
            href,
            frame: "portrait",
          });
        }
        return { id: card.id, label: card.label.trim() || card.id, tiles };
      },
      order,
      labels,
    ),
  );

  return shelves;
}

export function InfluencerGallery({ blurb }: { blurb: string }) {
  const selectId = useId();
  const selectRef = useRef<HTMLSelectElement>(null);
  const summaryRef = useRef<HTMLParagraphElement>(null);
  const userPicked = useRef(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [photos, setPhotos] = useState<PhotoCard[]>([]);
  const [cards, setCards] = useState<MotionCard[]>([]);
  const [photoSets, setPhotoSets] = useState<PhotoSet[]>([]);
  const [themes, setThemes] = useState<ThemeInfo[]>([]);
  const [images, setImages] = useState<GalleryImage[]>([]);
  const [couples, setCouples] = useState<GalleryCouple[]>([]);
  const [modelId, setModelId] = useState(readModelQuery);
  const [error, setError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [loading, setLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(() => Boolean(readModelQuery()));
  const [settledId, setSettledId] = useState("");
  const [deletingId, setDeletingId] = useState("");
  const [pendingCouple, setPendingCouple] = useState<{ id: string; label: string } | null>(null);
  const confirmRef = useRef<HTMLDialogElement>(null);
  const confirmTitleId = useId();

  useEffect(() => {
    const sync = () => {
      userPicked.current = false;
      setModelId(readModelQuery());
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void (async () => {
      try {
        const modelRows = await fetchModels();
        const [themeRows, photoPayload, cardPayload, setRows] = await Promise.all([
          fetchThemes().catch(() => [] as ThemeInfo[]),
          api<{ cards?: PhotoCard[] }>("/api/photo-scratch").catch(() => ({ cards: [] as PhotoCard[] })),
          api<{ cards?: MotionCard[] }>("/api/cards").catch(() => ({ cards: [] as MotionCard[] })),
          fetchPhotoSets().catch(() => [] as PhotoSet[]),
        ]);
        if (cancelled) return;
        setModels(modelRows);
        setPhotos(photoPayload.cards ?? []);
        setCards(cardPayload.cards ?? []);
        setPhotoSets(setRows);
        setThemes(themeRows);
      } catch (err) {
        if (cancelled) return;
        setError(errorText(err, "Could not load influencers"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!modelId) {
      setImages([]);
      setCouples([]);
      setHistoryError("");
      setHistoryLoading(false);
      setSettledId("");
      return;
    }
    let cancelled = false;
    setHistoryLoading(true);
    setHistoryError("");
    setImages([]);
    setCouples([]);
    void fetchGalleryWithCouples(modelId)
      .then((data) => {
        if (cancelled) return;
        setImages(data.images);
        setCouples(data.couples);
      })
      .catch((err: unknown) => {
        if (!cancelled) setHistoryError(errorText(err, "Could not load her saved stills"));
      })
      .finally(() => {
        if (!cancelled) {
          setHistoryLoading(false);
          setSettledId(modelId);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [modelId]);

  const people = useMemo(
    () =>
      [...models].sort((a, b) =>
        modelName(a).localeCompare(modelName(b), undefined, { sensitivity: "base" }),
      ),
    [models],
  );
  const selected = people.find((model) => model.id === modelId) ?? null;
  const shelves = useMemo(
    () => (selected ? buildHistory(selected, images, couples, photos, photoSets, cards, themes) : []),
    [cards, couples, images, photoSets, photos, selected, themes],
  );
  const stillCount = shelves.reduce((total, shelf) => total + shelfCount(shelf), 0);

  useEffect(() => {
    if (!userPicked.current || loading || modelId !== settledId) return;
    userPicked.current = false;
    if (modelId) summaryRef.current?.focus();
    else selectRef.current?.focus();
  }, [loading, modelId, settledId, stillCount]);

  const onPick = (event: ChangeEvent<HTMLSelectElement>) => {
    const id = event.currentTarget.value;
    userPicked.current = true;
    setModelId(id);
    setImages([]);
    setCouples([]);
    setHistoryError("");
    setHistoryLoading(Boolean(id));
    setSettledId("");
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("model", id);
    else url.searchParams.delete("model");
    const next = `${url.pathname}${url.search}${url.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== current) window.history.pushState(null, "", next);
  };

  const summary = !selected
    ? "Choose an influencer to see her history."
    : historyLoading
      ? `Loading history for ${modelName(selected)}.`
      : stillCount === 0
        ? `Nothing saved for ${modelName(selected)} yet.`
        : `${modelName(selected)}. ${stillCount} ${stillCount === 1 ? "still" : "stills"}.`;

  const askDeleteCouple = (id: string, label: string) => {
    setPendingCouple({ id, label });
    const dialog = confirmRef.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLButtonElement>('button[value="cancel"]')?.focus();
  };
  const onConfirmClose = () => {
    const dialog = confirmRef.current;
    if (!dialog) return;
    const choice = dialog.returnValue;
    dialog.returnValue = "";
    const target = pendingCouple;
    setPendingCouple(null);
    if (choice !== "delete" || !target || !modelId) return;
    setDeletingId(target.id);
    setHistoryError("");
    void deleteGalleryCouple(modelId, target.id)
      .then(() => setCouples((rows) => rows.filter((row) => row.id !== target.id)))
      .catch((err: unknown) => setHistoryError(errorText(err, "Could not delete the couple")))
      .finally(() => setDeletingId(""));
  };

  let shown = 0;

  return (
    <main className="asset-gallery">
      <div className="asset-gallery-inner">
        <header className="asset-gallery-head">
          <p className="asset-gallery-kicker">Gallery</p>
          <h1>Influencers</h1>
          <p>{blurb}</p>
        </header>
        <dialog
          ref={confirmRef}
          className="asset-gallery-dialog"
          aria-labelledby={confirmTitleId}
          closedby="any"
          onClose={onConfirmClose}
        >
          <h1 id={confirmTitleId}>Delete {pendingCouple?.label.split(" · ")[0] ?? "this couple"}?</h1>
          <p>The pictures are no longer kept together. Each picture stays in her gallery.</p>
          <form method="dialog" className="asset-gallery-form-actions">
            <button type="submit" value="cancel" autoFocus>
              Cancel
            </button>
            <button type="submit" value="delete">
              Delete
            </button>
          </form>
        </dialog>
        {error ? (
          <p className="asset-gallery-status" role="alert">
            {error}
          </p>
        ) : null}
        {loading ? <p className="asset-gallery-status">Loading…</p> : null}
        {!loading && !error ? (
          <search className="asset-gallery-picker">
            <label htmlFor={selectId}>Influencer</label>
            <select
              ref={selectRef}
              id={selectId}
              name="influencer"
              value={selected ? modelId : ""}
              onChange={onPick}
            >
              <option value="">Choose an influencer</option>
              {people.map((model) => (
                <option key={model.id} value={model.id}>
                  {modelName(model)}
                </option>
              ))}
            </select>
          </search>
        ) : null}
        {!loading && modelId && !selected ? (
          <p className="asset-gallery-status" role="alert">
            That influencer is not in the catalog.
          </p>
        ) : null}
        {selected ? (
          <p ref={summaryRef} className="asset-gallery-summary" tabIndex={-1}>
            {summary}
          </p>
        ) : null}
        {historyError ? (
          <p className="asset-gallery-status" role="alert">
            {historyError}
          </p>
        ) : null}
        {selected && !historyLoading && shelves.length > 1 ? (
          <nav className="asset-gallery-jump" aria-label="History">
            <ul className="asset-gallery-index">
              {shelves.map((shelf) => (
                <li key={shelf.id}>
                  <a href={`#history-${shelf.id}`}>
                    {shelf.label}
                    <span className="asset-gallery-count">{shelfCount(shelf)}</span>
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
        {selected && !historyLoading ? (
          <div className="asset-gallery-themes">
            {shelves.map((shelf) => (
              <section key={shelf.id} className="asset-gallery-theme" aria-labelledby={`history-${shelf.id}`}>
                <h2 id={`history-${shelf.id}`}>
                  {shelf.label}
                  <span className="asset-gallery-count">{shelfCount(shelf)}</span>
                </h2>
                {shelf.blocks.map((block) => (
                  <div key={block.id} className="asset-gallery-block">
                    {block.label ? <h3>{block.label}</h3> : null}
                    {block.clusters.map((cluster) => (
                      <div key={cluster.id} className="asset-gallery-cluster">
                        {cluster.coupleId ? (
                          <div className="asset-gallery-cluster-head">
                            <h4>{cluster.label}</h4>
                            <button
                              type="button"
                              className="asset-gallery-delete"
                              disabled={deletingId === cluster.coupleId}
                              onClick={() => askDeleteCouple(cluster.coupleId!, cluster.label)}
                            >
                              {deletingId === cluster.coupleId ? "Deleting…" : "Delete couple"}
                            </button>
                          </div>
                        ) : cluster.label ? (
                          <h4>{cluster.label}</h4>
                        ) : null}
                        <ul className="asset-gallery-board">
                          {cluster.tiles.map((tile) => {
                            const index = shown;
                            shown += 1;
                            const lead = index < LEAD_TILES;
                            const size = FRAME_SIZE[tile.frame];
                            return (
                              <li
                                key={tile.id}
                                className={lead ? "asset-gallery-tile is-lead" : "asset-gallery-tile"}
                                data-frame={tile.frame}
                              >
                                <a href={tile.href}>
                                  <img
                                    src={tile.src}
                                    alt=""
                                    width={size.width}
                                    height={size.height}
                                    decoding="async"
                                    {...(lead ? {} : { loading: "lazy" as const })}
                                    {...(index === 0 ? { fetchPriority: "high" as const } : {})}
                                  />
                                  <span className="asset-gallery-title">{tile.title}</span>
                                  {tile.caption ? (
                                    <span className="asset-gallery-caption">{tile.caption}</span>
                                  ) : null}
                                </a>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ))}
                  </div>
                ))}
              </section>
            ))}
          </div>
        ) : null}
      </div>
    </main>
  );
}
