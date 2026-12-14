import { CATALOG_TTL_MS, cachedRequest } from '../../../lib/cachedRequest'
import { normalizeMediaUrl } from '../../../lib/mediaUrl'
import { api } from '../scratch/api'

export type ThemeInfo = {
  id: string
  label: string
  sort_order: number
  created_at?: number | null
  /** One-time in-game intro clip shared by every motion card in this theme. */
  intro?: string | null
  /** Movie sticker clip. The poster is a still from its first frame. */
  movie_sticker?: string | null
  movie_sticker_poster?: string | null
  /** Photo-scratch sticker still. */
  photo_sticker?: string | null
  /** Optional loop that replaces the game-wide default for this theme. */
  bgm?: string | null
  cardOverlayColorStart?: string | null
  cardOverlayColorEnd?: string | null
  cardLightColor1?: string | null
  cardLightColor2?: string | null
}

export type ThemeCatalog = {
  themes: ThemeInfo[]
  defaultBgm: string | null
}

/** Theme intro clips are off for performance; flip to re-enable. */
export const THEME_INTROS_ENABLED = false

function emptyCatalog(): ThemeCatalog {
  return { themes: [], defaultBgm: null }
}

const THEME_MEDIA_KEYS = [
  'bgm',
  'movie_sticker',
  'movie_sticker_poster',
  'photo_sticker',
] as const

function normalizeThemeMedia(theme: ThemeInfo): ThemeInfo {
  const next: ThemeInfo = { ...theme }
  for (const key of THEME_MEDIA_KEYS) {
    const raw = theme[key]
    if (typeof raw === 'string' && raw.trim()) next[key] = normalizeMediaUrl(raw.trim())
  }
  return next
}

/** Themes plus the game-wide default music URL (read-only, shared across callers). */
export function fetchThemeCatalog(modelId?: string | null): Promise<ThemeCatalog> {
  const trimmed = modelId?.trim() ?? ''
  const path = trimmed
    ? `/api/themes?model=${encodeURIComponent(trimmed)}`
    : '/api/themes'
  return cachedRequest(path, CATALOG_TTL_MS, async () => {
    try {
      const data = await api<{ themes: ThemeInfo[]; default_bgm?: string | null }>(path)
      const defaultBgm =
        typeof data.default_bgm === 'string'
          ? normalizeMediaUrl(data.default_bgm.trim())
          : ''
      return {
        themes: Array.isArray(data.themes)
          ? data.themes.map((theme) => normalizeThemeMedia(theme))
          : [],
        defaultBgm: defaultBgm || null,
      }
    } catch {
      return emptyCatalog()
    }
  })
}

/** Themes list for motion intro clips (read-only, shared across callers). */
export function fetchThemes(modelId?: string | null): Promise<ThemeInfo[]> {
  return fetchThemeCatalog(modelId).then((catalog) => catalog.themes)
}

/** Lowercased theme id/label → intro clip, movie sticker clip, or poster URL. */
export function indexThemeHandStartMedia(themes: ThemeInfo[]): {
  intros: Map<string, string>
  movieStickers: Map<string, string>
  movieStickerPosters: Map<string, string>
} {
  const intros = new Map<string, string>()
  const movieStickers = new Map<string, string>()
  const movieStickerPosters = new Map<string, string>()
  for (const theme of themes) {
    const id = theme.id.trim().toLowerCase()
    const label = theme.label.trim().toLowerCase()
    const keys = id ? [id] : []
    if (label && label !== id) keys.push(label)
    const intro = theme.intro?.trim() || ''
    if (intro) {
      for (const key of keys) intros.set(key, intro)
    }
    const sticker = theme.movie_sticker?.trim() || ''
    if (sticker) {
      for (const key of keys) movieStickers.set(key, sticker)
    }
    const poster = theme.movie_sticker_poster?.trim() || ''
    if (poster) {
      for (const key of keys) movieStickerPosters.set(key, poster)
    }
  }
  return { intros, movieStickers, movieStickerPosters }
}
