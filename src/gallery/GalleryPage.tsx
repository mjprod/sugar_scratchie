import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from "react";
import { ImagePlus, Sparkles } from "lucide-react";
import { api } from "../shared/api";
import { hrefWithModel } from "../shared/currentModel";
import { fetchModels, type ModelInfo } from "../shared/models";
import { fetchThemes, type ThemeInfo } from "../shared/themes";
import { fetchGallery, type GalleryImage } from "../sugarDress/lib/modelGallery";
import { InfluencerGallery } from "./InfluencerGallery";
import { NewBackgroundDialog } from "./NewBackgroundDialog";
import { GALLERY_SECTIONS, gallerySectionFromPath, type GallerySectionId } from "./sections";

type PhotoCard = {
  id: string;
  card_id?: string;
  slot_id?: string;
  label?: string;
  background?: string;
  bikini?: string;
  clothes?: string;
  model_id?: string | null;
  theme_id?: string | null;
};

type Tile = {
  id: string;
  src: string;
  alt: string;
  title: string;
  caption: string;
  href: string;
  modelId: string;
  frame: "portrait" | "square";
};

const STILL = /\.(avif|gif|jpe?g|png|webp)(\?|$)/i;
const VIDEO = /\.(m4v|mov|mp4|webm)(\?|$)/i;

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

function pictureHref(card: PhotoCard): string {
  const cardId = card.card_id?.trim() ?? "";
  const slotId = card.slot_id?.trim() ?? "";
  if (!cardId) return `/dashboard/picture-flow`;
  const params = new URLSearchParams({ card: cardId });
  if (slotId) params.set("slot", slotId);
  return `/dashboard/picture-flow?${params.toString()}`;
}

function pushTile(tiles: Tile[], seen: Set<string>, tile: Tile) {
  if (!tile.src || seen.has(tile.src)) return;
  seen.add(tile.src);
  tiles.push(tile);
}

function buildTiles(
  section: GallerySectionId,
  models: ModelInfo[],
  photos: PhotoCard[],
  galleries: { model: ModelInfo; images: GalleryImage[] }[],
): Tile[] {
  const tiles: Tile[] = [];
  const seen = new Set<string>();
  const byId = new Map(models.map((model) => [model.id, model]));

  const nameFor = (modelId: string | null | undefined) => {
    const id = modelId?.trim() ?? "";
    if (!id) return "Unassigned";
    const model = byId.get(id);
    return model ? modelName(model) : id;
  };

  if (section === "models") {
    for (const model of models) {
      const name = modelName(model);
      const href = `/dashboard/models?model=${encodeURIComponent(model.id)}`;
      const avatar = mediaSrc(model.avatar);
      pushTile(tiles, seen, {
        id: `${model.id}-avatar`,
        src: avatar,
        alt: `${name} portrait`,
        title: name,
        caption: "Portrait",
        href,
        modelId: model.id,
        frame: "square",
      });
      for (const [themeId, url] of Object.entries(model.theme_avatars ?? {})) {
        pushTile(tiles, seen, {
          id: `${model.id}-theme-${themeId}`,
          src: mediaSrc(url),
          alt: `${name} ${themeId} portrait`,
          title: name,
          caption: themeId,
          href,
          modelId: model.id,
          frame: "square",
        });
      }
    }
    return tiles;
  }

  if (section === "biquini" || section === "dress") {
    const field = section === "biquini" ? "bikini" : "clothes";
    const layerLabel = section === "biquini" ? "Biquini" : "Top";
    for (const card of photos) {
      const src = mediaSrc(card[field]);
      const modelId = card.model_id?.trim() ?? "";
      const title = card.label?.trim() || card.id;
      pushTile(tiles, seen, {
        id: `${card.id}-${field}`,
        src,
        alt: `${title} ${layerLabel}`,
        title,
        caption: nameFor(modelId),
        href: pictureHref(card),
        modelId,
        frame: "portrait",
      });
    }
  }

  if (section === "biquini" || section === "dress") {
    const kind = section === "biquini" ? "bikini" : "cosplay";
    for (const entry of galleries) {
      const name = modelName(entry.model);
      const href = hrefWithModel("/dashboard/video-flow/dress", entry.model.id);
      for (const image of entry.images) {
        const matches =
          image.kind === kind ||
          (kind === "bikini" && image.prompt.trim().toLowerCase().startsWith("bikini"));
        if (!matches) continue;
        pushTile(tiles, seen, {
          id: `${entry.model.id}-${image.id}`,
          src: mediaSrc(image.url || image.path),
          alt: image.prompt.trim() || `${name} ${kind} still`,
          title: name,
          caption: image.prompt.trim() || (kind === "bikini" ? "Bikini" : "Dress"),
          href,
          modelId: entry.model.id,
          frame: "portrait",
        });
      }
    }
  }

  if (section === "dress") {
    for (const model of models) {
      const name = modelName(model);
      pushTile(tiles, seen, {
        id: `${model.id}-profile-dress`,
        src: mediaSrc(model.profileDressUrl),
        alt: `${name} profile dress`,
        title: name,
        caption: "Profile dress",
        href: `/dashboard/models?model=${encodeURIComponent(model.id)}`,
        modelId: model.id,
        frame: "portrait",
      });
    }
  }

  return tiles;
}

type CardSlotRef = { cardId: string; slotId: string };

type BackgroundRemoval =
  | { kind: "library"; themeId: string; imageId: string; slots: CardSlotRef[] }
  | { kind: "poster"; themeId: string; slots: CardSlotRef[] }
  | { kind: "cards"; slots: CardSlotRef[] };

type BackgroundStill = {
  id: string;
  src: string;
  alt: string;
  caption?: string;
  remove: BackgroundRemoval;
};

type ThemeBackgroundImage = {
  id: string;
  theme_id: string;
  url: string;
  prompt?: string;
};

type BackgroundGroup = {
  id: string;
  label: string;
  stills: BackgroundStill[];
};

function backgroundGroups(
  themes: ThemeInfo[],
  photos: PhotoCard[],
  library: ThemeBackgroundImage[],
  posters = true,
): BackgroundGroup[] {
  const ordered = [...themes].sort(
    (a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label),
  );
  const groups = new Map<string, BackgroundGroup>();
  const seen = new Map<string, Set<string>>();

  const groupFor = (id: string, label: string) => {
    let group = groups.get(id);
    if (!group) {
      group = { id, label, stills: [] };
      groups.set(id, group);
      seen.set(id, new Set());
    }
    return group;
  };

  const add = (themeId: string, label: string, still: BackgroundStill) => {
    if (!still.src) return null;
    const group = groupFor(themeId, label);
    const used = seen.get(themeId);
    if (!used) return null;
    const existing = group.stills.find((item) => item.src === still.src);
    if (existing) {
      for (const slot of still.remove.slots) {
        const already = existing.remove.slots.some(
          (item) => item.cardId === slot.cardId && item.slotId === slot.slotId,
        );
        if (!already) existing.remove.slots.push(slot);
      }
      return existing;
    }
    used.add(still.src);
    group.stills.push(still);
    return still;
  };

  for (const theme of ordered) {
    groupFor(theme.id, theme.label);
    if (!posters) continue;
    const poster = mediaSrc(theme.poster);
    if (!poster) continue;
    add(theme.id, theme.label, {
      id: `${theme.id}-poster`,
      src: poster,
      alt: `${theme.label} background`,
      remove: { kind: "poster", themeId: theme.id, slots: [] },
    });
  }

  for (const image of library) {
    const themeId = image.theme_id.trim();
    if (!themeId) continue;
    const src = mediaSrc(image.url);
    if (!src) continue;
    const theme = themes.find((entry) => entry.id === themeId);
    const label = theme?.label ?? themeId;
    const caption = image.prompt?.trim() ?? "";
    add(themeId, label, {
      id: `${themeId}-library-${image.id}`,
      src,
      alt: caption ? `${label} background, ${caption}` : `${label} background`,
      caption,
      remove: { kind: "library", themeId, imageId: image.id, slots: [] },
    });
  }

  for (const card of photos) {
    const themeId = card.theme_id?.trim() ?? "";
    if (!themeId) continue;
    const src = mediaSrc(card.background);
    if (!src) continue;
    const theme = themes.find((entry) => entry.id === themeId);
    const label = theme?.label ?? themeId;
    const slot =
      card.card_id?.trim() && card.slot_id?.trim()
        ? { cardId: card.card_id.trim(), slotId: card.slot_id.trim() }
        : null;
    add(themeId, label, {
      id: `${themeId}-${src}`,
      src,
      alt: `${label} background`,
      remove: { kind: "cards", slots: slot ? [slot] : [] },
    });
  }

  return [...groups.values()];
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

function BackgroundAdder({
  label,
  noun,
  busy,
  pending,
  onAi,
  onFile,
}: {
  label: string;
  noun: string;
  busy: boolean;
  pending: boolean;
  onAi: () => void;
  onFile: (file: File) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  const onChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) onFile(file);
  };

  return (
    <li className="asset-gallery-tile">
      <div className="asset-gallery-add">
        <button type="button" disabled={pending} onClick={onAi}>
          <Sparkles aria-hidden="true" size={16} strokeWidth={2.25} />
          AI
        </button>
        <button
          type="button"
          className="asset-gallery-add-upload"
          disabled={busy}
          onClick={() => inputRef.current?.click()}
        >
          <ImagePlus aria-hidden="true" size={16} strokeWidth={2.25} />
          Upload
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          hidden
          tabIndex={-1}
          disabled={busy}
          aria-label={`Upload a ${label} ${noun}`}
          onChange={onChange}
        />
        {pending ? <p className="asset-gallery-status">Uploading…</p> : null}
      </div>
    </li>
  );
}

function BackgroundGallery({
  title = "Background",
  blurb,
  noun = "background",
  apiPath = "/api/gallery/backgrounds",
  includeSceneCards = true,
}: {
  title?: string;
  blurb: string;
  noun?: string;
  apiPath?: string;
  includeSceneCards?: boolean;
}) {
  const [themes, setThemes] = useState<ThemeInfo[]>([]);
  const [photos, setPhotos] = useState<PhotoCard[]>([]);
  const [library, setLibrary] = useState<ThemeBackgroundImage[]>([]);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [createRequest, setCreateRequest] = useState<{ themeId: string; nonce: number } | null>(
    null,
  );
  const [reloadKey, setReloadKey] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<BackgroundRemoval | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [uploadingThemeId, setUploadingThemeId] = useState("");
  const confirmRef = useRef<HTMLDialogElement>(null);
  const confirmTitleId = useId();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    void (async () => {
      try {
        const [themeRows, photoPayload, libraryPayload] = await Promise.all([
          fetchThemes(),
          includeSceneCards
            ? api<{ cards?: PhotoCard[] }>("/api/photo-scratch")
            : Promise.resolve({ cards: [] as PhotoCard[] }),
          api<{ images?: ThemeBackgroundImage[] }>(apiPath),
        ]);
        if (cancelled) return;
        setThemes(themeRows);
        setPhotos(photoPayload.cards ?? []);
        setLibrary(libraryPayload.images ?? []);
      } catch (err) {
        if (cancelled) return;
        setLoadError(errorText(err, "Could not load the gallery"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiPath, includeSceneCards, reloadKey]);

  const groups = useMemo(
    () => backgroundGroups(themes, includeSceneCards ? photos : [], library, includeSceneCards),
    [includeSceneCards, library, photos, themes],
  );
  const openCreate = (themeId: string) => {
    setCreateRequest({ themeId, nonce: Date.now() });
  };
  const uploadQueue = useRef<{ themeId: string; file: File }[]>([]);
  const uploadActive = useRef(false);
  const runUpload = (themeId: string, file: File) => {
    uploadActive.current = true;
    setUploadingThemeId(themeId);
    setError("");
    const body = new FormData();
    body.set("theme_id", themeId);
    body.set("file", file);
    void api(`${apiPath}/upload`, { method: "POST", body })
      .then(() => setReloadKey((current) => current + 1))
      .catch((err: unknown) => setError(errorText(err, `Could not upload the ${noun}`)))
      .finally(() => {
        const next = uploadQueue.current.shift();
        if (next) {
          runUpload(next.themeId, next.file);
          return;
        }
        uploadActive.current = false;
        setUploadingThemeId("");
      });
  };
  const uploadBackground = (themeId: string, file: File) => {
    if (uploadActive.current) {
      uploadQueue.current.push({ themeId, file });
      return;
    }
    runUpload(themeId, file);
  };
  const askDelete = (remove: BackgroundRemoval) => {
    if (remove.kind === "cards" && remove.slots.length === 0) return;
    setPendingDelete(remove);
    const dialog = confirmRef.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLButtonElement>('button[value="cancel"]')?.focus();
  };
  const onConfirmClose = () => {
    const dialog = confirmRef.current;
    if (!dialog) return;
    const choice = dialog.returnValue;
    dialog.returnValue = "";
    const target = pendingDelete;
    setPendingDelete(null);
    if (choice !== "delete" || !target) return;
    setDeleting(true);
    setError("");
    void (async () => {
      try {
        if (target.kind === "library") {
          await api(
            `${apiPath}/${encodeURIComponent(target.themeId)}/${encodeURIComponent(target.imageId)}`,
            { method: "DELETE" },
          );
        } else if (target.kind === "poster") {
          await api(`/api/themes/${encodeURIComponent(target.themeId)}/poster`, { method: "DELETE" });
        }
        if (target.slots.length > 0) {
          await api("/api/gallery/backgrounds/clear", {
            method: "POST",
            body: JSON.stringify({
              slots: target.slots.map((slot) => ({ card_id: slot.cardId, slot_id: slot.slotId })),
            }),
          });
        }
        setReloadKey((current) => current + 1);
      } catch (err) {
        setError(errorText(err, `Could not delete the ${noun}`));
      } finally {
        setDeleting(false);
      }
    })();
  };

  return (
    <main className="asset-gallery">
      <div className="asset-gallery-inner">
        <header className="asset-gallery-head">
          <p className="asset-gallery-kicker">Gallery</p>
          <h1>{title}</h1>
          <p>{blurb}</p>
        </header>
        <NewBackgroundDialog
          themes={themes.map((theme) => ({ id: theme.id, label: theme.label }))}
          request={createRequest}
          createPath={apiPath}
          noun={noun}
          onCreated={() => setReloadKey((current) => current + 1)}
          onFailed={(message) => setError(message)}
        />
        <dialog
          ref={confirmRef}
          className="asset-gallery-dialog"
          aria-labelledby={confirmTitleId}
          closedby="any"
          onClose={onConfirmClose}
        >
          <h1 id={confirmTitleId}>Delete this background?</h1>
          <p>It will be removed from this theme.</p>
          <form method="dialog" className="asset-gallery-form-actions">
            <button type="submit" value="cancel" autoFocus>
              Cancel
            </button>
            <button type="submit" value="delete" disabled={deleting}>
              Delete
            </button>
          </form>
        </dialog>
        {loadError ? <p className="asset-gallery-status">{loadError}</p> : null}
        {error ? <p className="asset-gallery-status" role="alert">{error}</p> : null}
        {loading ? <p className="asset-gallery-status">Loading…</p> : null}
        {!loading && !loadError ? (
          <div className="asset-gallery-themes">
            {groups.map((group, groupIndex) => (
              <section key={group.id} className="asset-gallery-theme" aria-labelledby={`theme-${group.id}`}>
                <div className="asset-gallery-theme-head">
                  <h2 id={`theme-${group.id}`}>{group.label}</h2>
                </div>
                <ul className="asset-gallery-board">
                    {group.stills.map((still, index) => (
                      <li key={still.id} className="asset-gallery-tile" data-frame="portrait">
                        <figure>
                          <img
                            src={still.src}
                            alt={still.alt}
                            width={390}
                            height={672}
                            decoding="async"
                            loading={groupIndex === 0 && index < 4 ? "eager" : "lazy"}
                            fetchPriority={groupIndex === 0 && index === 0 ? "high" : "low"}
                          />
                          {still.caption ? (
                            <figcaption className="asset-gallery-caption">{still.caption}</figcaption>
                          ) : null}
                        </figure>
                        {still.remove.kind === "cards" && still.remove.slots.length === 0 ? null : (
                          <button
                            type="button"
                            className="asset-gallery-delete"
                            disabled={deleting}
                            onClick={() => askDelete(still.remove)}
                          >
                            Delete
                          </button>
                        )}
                      </li>
                    ))}
                    <BackgroundAdder
                      label={group.label}
                      noun={noun}
                      busy={Boolean(uploadingThemeId)}
                      pending={uploadingThemeId === group.id}
                      onAi={() => openCreate(group.id)}
                      onFile={(file) => uploadBackground(group.id, file)}
                    />
                  </ul>
              </section>
            ))}
          </div>
        ) : null}
      </div>
    </main>
  );
}

function ModelGalleryPage({
  section,
  meta,
}: {
  section: GallerySectionId | null;
  meta: (typeof GALLERY_SECTIONS)[number] | null;
}) {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [photos, setPhotos] = useState<PhotoCard[]>([]);
  const [galleries, setGalleries] = useState<{ model: ModelInfo; images: GalleryImage[] }[]>([]);
  const [modelId, setModelId] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!section) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    setModelId("");
    const needsPhotos = section !== "models";
    const needsGallery = section === "biquini" || section === "dress";
    void (async () => {
      try {
        const [modelRows, photoPayload] = await Promise.all([
          fetchModels(),
          needsPhotos
            ? api<{ cards?: PhotoCard[] }>("/api/photo-scratch")
            : Promise.resolve({ cards: [] as PhotoCard[] }),
        ]);
        const galleryRows = needsGallery
          ? await Promise.all(
              modelRows.map(async (model) => {
                try {
                  return { model, images: await fetchGallery(model.id) };
                } catch {
                  return { model, images: [] as GalleryImage[] };
                }
              }),
            )
          : [];
        if (cancelled) return;
        setModels(modelRows);
        setPhotos(photoPayload.cards ?? []);
        setGalleries(galleryRows);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load the gallery");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [section]);

  const tiles = useMemo(
    () => (section ? buildTiles(section, models, photos, galleries) : []),
    [section, models, photos, galleries],
  );
  const modelOptions = useMemo(() => {
    const ids = new Set(tiles.map((tile) => tile.modelId).filter(Boolean));
    return models.filter((model) => ids.has(model.id));
  }, [models, tiles]);
  const shown = modelId ? tiles.filter((tile) => tile.modelId === modelId) : tiles;

  if (!meta || !section) {
    return (
      <main className="asset-gallery">
        <div className="asset-gallery-inner">
          <p className="asset-gallery-kicker">Gallery</p>
          <h1>Gallery</h1>
          <ul className="asset-gallery-index">
            {GALLERY_SECTIONS.map((entry) => (
              <li key={entry.id}>
                <a href={entry.href}>{entry.label}</a>
              </li>
            ))}
          </ul>
        </div>
      </main>
    );
  }

  return (
    <main className="asset-gallery">
      <div className="asset-gallery-inner">
        <header className="asset-gallery-head">
          <p className="asset-gallery-kicker">Gallery</p>
          <h1>{meta.label}</h1>
          <p>{meta.blurb}</p>
        </header>
        {modelOptions.length > 1 ? (
          <label className="asset-gallery-filter">
            <span>Model</span>
            <select value={modelId} onChange={(event) => setModelId(event.target.value)}>
              <option value="">All</option>
              {modelOptions.map((model) => (
                <option key={model.id} value={model.id}>
                  {modelName(model)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {error ? <p className="asset-gallery-status">{error}</p> : null}
        {loading ? <p className="asset-gallery-status">Loading…</p> : null}
        {!loading && !error && shown.length === 0 ? (
          <p className="asset-gallery-status">Nothing here yet.</p>
        ) : null}
        {shown.length > 0 ? (
          <ul className="asset-gallery-board">
            {shown.map((tile, index) => (
              <li key={tile.id} className="asset-gallery-tile" data-frame={tile.frame}>
                <a href={tile.href}>
                  <img
                    src={tile.src}
                    alt={tile.alt}
                    width={tile.frame === "square" ? 512 : 390}
                    height={tile.frame === "square" ? 512 : 672}
                    decoding="async"
                    loading={index < 6 ? "eager" : "lazy"}
                    fetchPriority={index === 0 ? "high" : "low"}
                  />
                  <span className="asset-gallery-title">{tile.title}</span>
                  <span className="asset-gallery-caption">{tile.caption}</span>
                </a>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </main>
  );
}

export function GalleryPage() {
  const section = gallerySectionFromPath(window.location.pathname);
  const meta = GALLERY_SECTIONS.find((entry) => entry.id === section) ?? null;
  if (section === "background" && meta) return <BackgroundGallery blurb={meta.blurb} />;
  if (section === "influencers" && meta) return <InfluencerGallery blurb={meta.blurb} />;
  if ((section === "biquini" || section === "dress") && meta) {
    const reference = section === "biquini";
    return (
      <BackgroundGallery
        title={meta.label}
        blurb={meta.blurb}
        noun={reference ? "biquini" : "dress"}
        apiPath={reference ? "/api/gallery/biquinis" : "/api/gallery/dresses"}
        includeSceneCards={false}
      />
    );
  }
  return <ModelGalleryPage section={section} meta={meta} />;
}
