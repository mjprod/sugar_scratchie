import { api, operatorFetch } from "./api";
import type { BubbleSlotInfo } from "./symbols";

export type ThemeCardColors = {
  cardOverlayColorStart?: string | null;
  cardOverlayColorEnd?: string | null;
  cardLightColor1?: string | null;
  cardLightColor2?: string | null;
};

export type ThemeInfo = {
  id: string;
  label: string;
  sort_order: number;
  created_at?: number | null;
  /** One-time in-game intro clip shared by every motion card in this theme. */
  intro?: string | null;
  /** Background photo for this theme. Not a frame of the intro clip. */
  poster?: string | null;
  /** Movie sticker clip. The poster is a still from its first frame. */
  movie_sticker?: string | null;
  movie_sticker_poster?: string | null;
  /** Photo-scratch sticker still. */
  photo_sticker?: string | null;
  /** Optional loop that replaces the game-wide default for this theme. */
  bgm?: string | null;
  /** reuse plays a symbol group. own plays files uploaded for this theme. */
  bubble_mode?: "reuse" | "own";
  bubble_group_id?: string | null;
  bubbles?: BubbleSlotInfo[];
} & ThemeCardColors;

export type ThemeCatalog = {
  themes: ThemeInfo[];
  defaultBgm: string | null;
};

export async function fetchThemeCatalog(): Promise<ThemeCatalog> {
  const data = await api<{ themes: ThemeInfo[]; default_bgm?: string | null }>("/api/themes");
  const defaultBgm = typeof data.default_bgm === "string" ? data.default_bgm.trim() : "";
  return {
    themes: Array.isArray(data.themes) ? data.themes : [],
    defaultBgm: defaultBgm || null,
  };
}

export async function fetchThemes(): Promise<ThemeInfo[]> {
  return (await fetchThemeCatalog()).themes;
}

export async function createTheme(
  id: string,
  label: string,
  colors?: ThemeCardColors,
): Promise<ThemeInfo> {
  return api<ThemeInfo>("/api/themes", {
    method: "POST",
    body: JSON.stringify({ id, label, ...(colors ?? {}) }),
  });
}

export async function updateTheme(
  themeId: string,
  payload: {
    label?: string;
    sort_order?: number;
    bubble_mode?: "reuse" | "own";
    bubble_group_id?: string | null;
  } & ThemeCardColors,
): Promise<ThemeInfo> {
  return api<ThemeInfo>(`/api/themes/${encodeURIComponent(themeId)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function deleteTheme(themeId: string): Promise<void> {
  await api(`/api/themes/${encodeURIComponent(themeId)}`, { method: "DELETE" });
}

export async function reorderThemes(themeIds: string[]): Promise<ThemeInfo[]> {
  const data = await api<{ themes: ThemeInfo[] }>("/api/themes/order", {
    method: "PUT",
    body: JSON.stringify({ theme_ids: themeIds }),
  });
  return Array.isArray(data.themes) ? data.themes : [];
}

/** Uploads the theme background photo. Separate from any intro clip. */
export async function uploadThemePoster(themeId: string, file: File): Promise<ThemeInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(`/api/themes/${encodeURIComponent(themeId)}/poster`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ThemeInfo>;
}

export async function deleteThemePoster(themeId: string): Promise<ThemeInfo> {
  return api<ThemeInfo>(`/api/themes/${encodeURIComponent(themeId)}/poster`, {
    method: "DELETE",
  });
}

async function uploadThemeFile(path: string, file: File): Promise<ThemeInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(path, { method: "POST", body: form });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ThemeInfo>;
}

/** Uploads the movie sticker mp4. A new clip clears the previous poster frame. */
export async function uploadThemeMovieSticker(themeId: string, file: File): Promise<ThemeInfo> {
  return uploadThemeFile(`/api/themes/${encodeURIComponent(themeId)}/movie-sticker`, file);
}

/** Uploads the still grabbed from the movie sticker's first frame. */
export async function uploadThemeMovieStickerPoster(
  themeId: string,
  file: File,
): Promise<ThemeInfo> {
  return uploadThemeFile(
    `/api/themes/${encodeURIComponent(themeId)}/movie-sticker-poster`,
    file,
  );
}

/** Uploads the photo-scratch sticker. Stored as WebP. */
export async function uploadThemePhotoSticker(themeId: string, file: File): Promise<ThemeInfo> {
  return uploadThemeFile(`/api/themes/${encodeURIComponent(themeId)}/photo-sticker`, file);
}

/** Uploads the one-time intro clip played in-game before the player's first scratch. */
export async function uploadThemeIntro(themeId: string, file: File): Promise<ThemeInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(`/api/themes/${encodeURIComponent(themeId)}/intro`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ThemeInfo>;
}

export async function deleteThemeIntro(themeId: string): Promise<ThemeInfo> {
  return api<ThemeInfo>(`/api/themes/${encodeURIComponent(themeId)}/intro`, {
    method: "DELETE",
  });
}

async function uploadMp3(path: string, file: File): Promise<Response> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(path, { method: "POST", body: form });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response;
}

export async function uploadDefaultBgm(file: File): Promise<string> {
  const response = await uploadMp3("/api/bgm/default", file);
  const data = (await response.json()) as { default_bgm?: string | null };
  const url = data.default_bgm?.trim() || "";
  if (!url) throw new Error("Default background music was not stored");
  return url;
}

export async function deleteDefaultBgm(): Promise<void> {
  await api("/api/bgm/default", { method: "DELETE" });
}

export async function uploadThemeBgm(themeId: string, file: File): Promise<ThemeInfo> {
  const response = await uploadMp3(`/api/themes/${encodeURIComponent(themeId)}/bgm`, file);
  return response.json() as Promise<ThemeInfo>;
}

export async function uploadThemeBubble(
  themeId: string,
  slot: string,
  file: File,
): Promise<ThemeInfo> {
  const form = new FormData();
  form.append("file", file);
  const response = await operatorFetch(
    `/api/themes/${encodeURIComponent(themeId)}/bubbles/${encodeURIComponent(slot)}`,
    { method: "POST", body: form },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || response.statusText);
  }
  return response.json() as Promise<ThemeInfo>;
}

export async function deleteThemeBgm(themeId: string): Promise<ThemeInfo> {
  return api<ThemeInfo>(`/api/themes/${encodeURIComponent(themeId)}/bgm`, {
    method: "DELETE",
  });
}
