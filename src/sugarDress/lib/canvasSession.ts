import type { Camera } from './camera'
import type { ChainMap } from './laneChain'
import type { CanvasItem, GenMeta } from '../types'

/** A flow image. `parent` is the input it was made from (the "before" of a couple). */
export type SessionFlowRow = {
  src: string
  itemId: string | null
  parent?: { src: string; itemId: string | null }
}

/** One flow run, in the shape the canvas keeps while you work. */
export type SessionFlow = {
  modelId: string
  photos: SessionFlowRow[]
  results: Map<string, SessionFlowRow[]>
  made: Map<string, number>
  failed: Map<string, number>
  signatures?: Map<string, string>
  discarded: Set<string>
  columns: Map<string, { x: number; width: number; rowHeight: number }>
  nextColumnX: number
  top: number
}

export type CanvasSession = {
  items: CanvasItem[]
  chain: ChainMap
  camera: Camera
  flow: SessionFlow | null
}

type Media = { kind: 'url'; url: string } | { kind: 'file'; blob: Blob }

type StoredSrc = string

type StoredItem = Omit<CanvasItem, 'src' | 'prior' | 'genMeta'> & {
  src: StoredSrc
  prior?: StoredSrc[]
  genMeta?: Omit<GenMeta, 'startSrc' | 'refs'> & { startSrc?: StoredSrc; refs?: StoredSrc[] }
}

type StoredRow = { src: StoredSrc; itemId: string | null; parent?: { src: StoredSrc; itemId: string | null } }

type StoredFlow = {
  modelId: string
  photos: StoredRow[]
  results: [string, StoredRow[]][]
  made: [string, number][]
  failed: [string, number][]
  signatures?: [string, string][]
  discarded: string[]
  columns: [string, { x: number; width: number; rowHeight: number }][]
  nextColumnX: number
  top: number
}

type StoredSession = {
  media: Record<string, Media>
  /** Maps live canvas src strings to packed media keys so later saves can skip re-fetching blobs. */
  srcIndex?: Record<string, string>
  items: StoredItem[]
  chain: ChainMap
  camera: Camera
  flow: StoredFlow | null
}

const DB_NAME = 'sugar-dress-canvas'
const STORE = 'sessions'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Could not open the saved job'))
  })
}

async function fileFor(src: string): Promise<Media> {
  if (!src.startsWith('blob:') && !src.startsWith('data:')) return { kind: 'url', url: src }
  const blob = await (await fetch(src)).blob()
  return { kind: 'file', blob }
}

async function packSrc(src: string, media: Record<string, Media>, seen: Map<string, string>): Promise<string> {
  const existing = seen.get(src)
  if (existing) return existing
  const key = `m${seen.size}`
  seen.set(src, key)
  try {
    media[key] = await fileFor(src)
  } catch {
    media[key] = { kind: 'url', url: src }
  }
  return key
}

function unpackSrc(key: string, media: Record<string, Media>, urls: Map<string, string>): string {
  const cached = urls.get(key)
  if (cached) return cached
  const row = media[key]
  if (!row) return ''
  const url = row.kind === 'url' ? row.url : URL.createObjectURL(row.blob)
  urls.set(key, url)
  return url
}

async function packItem(item: CanvasItem, media: Record<string, Media>, seen: Map<string, string>): Promise<StoredItem> {
  const { src, prior, genMeta, ...rest } = item
  const stored: StoredItem = { ...rest, src: await packSrc(src, media, seen) }
  if (prior?.length) stored.prior = await Promise.all(prior.map((row) => packSrc(row, media, seen)))
  if (genMeta) {
    const { startSrc, refs, ...meta } = genMeta
    stored.genMeta = {
      ...meta,
      ...(startSrc ? { startSrc: await packSrc(startSrc, media, seen) } : {}),
      ...(refs?.length ? { refs: await Promise.all(refs.map((row) => packSrc(row, media, seen))) } : {}),
    }
  }
  return stored
}

function unpackItem(item: StoredItem, media: Record<string, Media>, urls: Map<string, string>): CanvasItem | null {
  const src = unpackSrc(item.src, media, urls)
  if (!src || !item.id) return null
  const { prior, genMeta, ...rest } = item
  const unpacked: CanvasItem = { ...rest, src }
  if (prior?.length) unpacked.prior = prior.map((key) => unpackSrc(key, media, urls)).filter(Boolean)
  if (genMeta) {
    const { startSrc, refs, ...meta } = genMeta
    unpacked.genMeta = {
      ...meta,
      ...(startSrc ? { startSrc: unpackSrc(startSrc, media, urls) } : {}),
      ...(refs?.length ? { refs: refs.map((key) => unpackSrc(key, media, urls)).filter(Boolean) } : {}),
    }
  }
  return unpacked
}

let writeTail: Promise<void> = Promise.resolve()

/** Remember this girl's canvas and flow run so a refresh opens the same job. */
export function saveCanvasSession(modelId: string, session: CanvasSession): Promise<void> {
  const id = modelId.trim()
  if (!id) return Promise.resolve()
  const job = writeTail.then(() => writeSession(id, session))
  writeTail = job.then(
    () => undefined,
    () => undefined,
  )
  return job
}

async function readStoredSession(modelId: string): Promise<StoredSession | null> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly')
    const req = tx.objectStore(STORE).get(modelId)
    req.onsuccess = () => resolve(req.result && typeof req.result === 'object' ? (req.result as StoredSession) : null)
    req.onerror = () => reject(req.error ?? new Error('Could not read the saved job'))
  })
}

async function writeSession(modelId: string, session: CanvasSession): Promise<void> {
  const prior = await readStoredSession(modelId)
  const media: Record<string, Media> = prior?.media ? { ...prior.media } : {}
  const seen = new Map<string, string>(Object.entries(prior?.srcIndex ?? {}))
  const items = await Promise.all(session.items.map((item) => packItem(item, media, seen)))
  let flow: StoredFlow | null = null
  if (session.flow && session.flow.modelId === modelId) {
    const packRow = async (row: SessionFlowRow): Promise<StoredRow> => ({
      src: await packSrc(row.src, media, seen),
      itemId: row.itemId,
      ...(row.parent
        ? { parent: { src: await packSrc(row.parent.src, media, seen), itemId: row.parent.itemId } }
        : {}),
    })
    flow = {
      modelId,
      photos: await Promise.all(session.flow.photos.map(packRow)),
      results: await Promise.all(
        [...session.flow.results].map(async ([stepId, rows]) => [stepId, await Promise.all(rows.map(packRow))] as const),
      ),
      made: [...session.flow.made],
      failed: [...session.flow.failed],
      ...(session.flow.signatures ? { signatures: [...session.flow.signatures] } : {}),
      discarded: [...session.flow.discarded],
      columns: [...session.flow.columns],
      nextColumnX: session.flow.nextColumnX,
      top: session.flow.top,
    }
  }
  const stored: StoredSession = {
    media,
    srcIndex: Object.fromEntries(seen),
    items,
    chain: session.chain,
    camera: session.camera,
    flow,
  }
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(stored, modelId)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('Could not save the job'))
  })
}

export async function loadCanvasSession(modelId: string): Promise<CanvasSession | null> {
  const id = modelId.trim()
  if (!id) return null
  const db = await openDb()
  const stored = await new Promise<StoredSession | null>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly')
    const req = tx.objectStore(STORE).get(id)
    req.onsuccess = () => resolve(req.result && typeof req.result === 'object' ? (req.result as StoredSession) : null)
    req.onerror = () => reject(req.error ?? new Error('Could not read the saved job'))
  })
  if (!stored?.media || !Array.isArray(stored.items)) return null
  const urls = new Map<string, string>()
  const items = stored.items
    .map((item) => unpackItem(item, stored.media, urls))
    .filter((item): item is CanvasItem => item != null)
  const chain = stored.chain && typeof stored.chain === 'object' ? stored.chain : {}
  const camera = stored.camera ?? { x: 0, y: 0, scale: 1 }
  const raw = stored.flow
  const unpackRow = (row: StoredRow): SessionFlowRow => ({
    src: unpackSrc(row.src, stored.media, urls),
    itemId: row.itemId,
    ...(row.parent
      ? { parent: { src: unpackSrc(row.parent.src, stored.media, urls), itemId: row.parent.itemId } }
      : {}),
  })
  const flow: SessionFlow | null =
    raw && raw.modelId === id
      ? {
          modelId: id,
          photos: (raw.photos ?? []).map(unpackRow),
          results: new Map((raw.results ?? []).map(([stepId, rows]) => [stepId, rows.map(unpackRow)])),
          made: new Map(raw.made ?? []),
          failed: new Map(raw.failed ?? []),
          ...(raw.signatures ? { signatures: new Map(raw.signatures) } : {}),
          discarded: new Set(raw.discarded ?? []),
          columns: new Map(raw.columns ?? []),
          nextColumnX: raw.nextColumnX ?? 0,
          top: raw.top ?? 0,
        }
      : null
  return { items, chain, camera, flow }
}
