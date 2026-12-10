import { BIKINI_LOOKS, COSPLAY_THEMES, LINGERIE_LOOKS, type BikiniKind } from './dressEdit'

export type PoolLook = { costume: string; reference?: string }

const DB = 'sugar-dress-outfits'
const STORE = 'cosplay-pool'
const DB_VERSION = 2
const usedPool = new Map<string, Set<string>>()
const usedBikini: Record<BikiniKind, Set<string>> = {
  bikini: new Set<string>(),
  lingerie: new Set<string>(),
}

export const ADD_POOLS = [
  ...COSPLAY_THEMES.map((theme) => ({ id: theme.id, label: theme.label })),
  { id: 'bikini', label: 'Bikini' },
  { id: 'lingerie', label: 'Lingerie' },
]

type Row = { id: string; themeId: string; src: string }

function outfitCostume(themeId: string, label: string): string {
  const name = themeId === 'teacher' ? 'teacher' : label.toLowerCase()
  return `a sexually suggestive ${name} costume: the clothes worn in the second image, with the chest panel cut to the forward curve already visible in the first image, and the chest cloth reaches the side of the breast and is stretched out to the outer breast edge in the first image. Copy only those clothes. Do not copy the face, body, pose, or background from the second image. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered`
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, DB_VERSION)
    req.onupgradeneeded = (event) => {
      const db = req.result
      const store = db.objectStoreNames.contains(STORE)
        ? req.transaction!.objectStore(STORE)
        : db.createObjectStore(STORE, { keyPath: 'id' })
      if (event.oldVersion < 2 && !store.indexNames.contains('themeId')) {
        store.createIndex('themeId', 'themeId', { unique: false })
      }
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
    req.onerror = () => reject(req.error ?? new Error('Could not open the outfit pool'))
  })
}

function readTheme(db: IDBDatabase, themeId: string): Promise<Row[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly')
    const store = tx.objectStore(STORE)
    const useIndex = store.indexNames.contains('themeId')
    const req = useIndex ? store.index('themeId').getAll(themeId) : store.getAll()
    req.onsuccess = () => {
      const rows = (req.result as Row[]) ?? []
      resolve(useIndex ? rows : rows.filter((row) => row.themeId === themeId))
    }
    req.onerror = () => reject(req.error ?? new Error('Could not read the outfit pool'))
  })
}

/** Saved outfit photos for one theme. ponytail: scans the whole store; add an index if a theme holds hundreds. */
export async function outfitsFor(themeId: string): Promise<string[]> {
  const db = await openDb()
  try {
    const rows = await readTheme(db, themeId)
    return rows.map((row) => row.src)
  } finally {
    db.close()
  }
}

export async function addOutfit(themeId: string, src: string): Promise<void> {
  const db = await openDb()
  try {
    const rows = await readTheme(db, themeId)
    if (rows.some((row) => row.src === src)) return
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).add({ id: crypto.randomUUID(), themeId, src })
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('Could not save the outfit'))
    })
  } finally {
    db.close()
  }
}

/** Static costumes plus saved outfit photos. Teacher still spends the first five written looks first. */
export function pickThemeLooks(
  themeId: string,
  count: number,
  references: string[],
  random: () => number = Math.random,
): PoolLook[] {
  const theme = COSPLAY_THEMES.find((item) => item.id === themeId)
  if (!theme || count < 1) return []
  const looks: PoolLook[] = [
    ...theme.costumes.map((costume) => ({ costume })),
    ...references.filter(Boolean).map((reference) => ({
      costume: outfitCostume(theme.id, theme.label),
      reference,
    })),
  ]
  const seen = usedPool.get(themeId) ?? new Set<string>()
  const key = (look: PoolLook) => look.reference ?? look.costume
  const n = Math.min(count, looks.length)
  let bag = looks.filter((look) => !seen.has(key(look)))
  if (themeId === 'teacher') {
    const front = bag.filter((look) => !look.reference && theme.costumes.indexOf(look.costume) < 5)
    if (front.length >= n) bag = front
    else if (front.length) bag = [...front, ...bag.filter((look) => !front.includes(look))]
  }
  if (bag.length < n) {
    seen.clear()
    bag = [...looks]
  } else {
    bag = [...bag]
  }
  const out: PoolLook[] = []
  while (out.length < n) {
    const i = Math.min(bag.length - 1, Math.floor(random() * bag.length))
    const look = bag.splice(i, 1)[0]
    if (look) out.push(look)
  }
  for (const look of out) seen.add(key(look))
  usedPool.set(themeId, seen)
  return out
}

function bikiniPhotoLook(kind: BikiniKind): string {
  return kind === 'lingerie'
    ? 'sexy lace lingerie: the lingerie worn in the second image. Copy only those clothes. Do not copy the face, body, pose, or background from the second image. No skirt and no skirt hem.'
    : 'sexy bikini: the bikini worn in the second image, a top and a separate bottom. Copy only those clothes. Do not copy the face, body, pose, or background from the second image.'
}

/** Written bikini or lingerie looks plus saved photos. A saved photo joins the pool. */
export function pickBikiniLooks(
  kind: BikiniKind,
  count: number,
  references: string[],
  random: () => number = Math.random,
): PoolLook[] {
  const catalog = kind === 'lingerie' ? LINGERIE_LOOKS : BIKINI_LOOKS
  const looks: PoolLook[] = [
    ...catalog.map((costume) => ({ costume })),
    ...references.filter(Boolean).map((reference) => ({
      costume: bikiniPhotoLook(kind),
      reference,
    })),
  ]
  const seen = usedBikini[kind]
  const key = (look: PoolLook) => look.reference ?? look.costume
  const n = Math.min(count, looks.length)
  let bag = looks.filter((look) => !seen.has(key(look)))
  if (bag.length < n) {
    seen.clear()
    bag = [...looks]
  } else {
    bag = [...bag]
  }
  const out: PoolLook[] = []
  while (out.length < n) {
    const i = Math.min(bag.length - 1, Math.floor(random() * bag.length))
    const look = bag.splice(i, 1)[0]
    if (!look) continue
    const mini = kind === 'bikini' && !look.reference && !look.costume.includes('asymmetrical geometric cut-out') && random() < 0.9
    out.push(mini ? { costume: miniBikini(look.costume) } : look)
    seen.add(key(look))
  }
  return out
}

function miniBikini(costume: string): string {
  const phrase = 'sexy bikini: cloth panels only large enough to cover the nipples. Mini describes only the cloth.'
  const at = costume.indexOf('sexy bikini:')
  return at < 0 ? phrase : `${costume.slice(0, at)}${phrase}`
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('cosplayPool')
if (isDirectRun) {
  const police = COSPLAY_THEMES.find((theme) => theme.id === 'police')
  const written = pickThemeLooks('police', 1, ['pic://outfit'], () => 0)[0]
  const added = pickThemeLooks('college', 1, ['pic://outfit'], () => 0.999)[0]
  const teacher = pickThemeLooks('teacher', 1, ['pic://teacher'], () => 0.99)[0]
  if (
    !police ||
    written?.reference ||
    written?.costume !== police.costumes[0] ||
    added?.reference !== 'pic://outfit' ||
    !added.costume.includes('second image') ||
    !added.costume.includes('No gloves') ||
    !added.costume.includes('college uniform costume') ||
    teacher?.reference ||
    !/tan high-waisted|pinstripe|gray knit cardigan|purple satin|slit on each side/.test(teacher?.costume ?? '') ||
    pickBikiniLooks('bikini', 1, ['pic://bikini'], () => 0)[0]?.reference ||
    pickBikiniLooks('lingerie', 1, ['pic://lingerie'], () => 0.999)[0]?.reference !== 'pic://lingerie' ||
    !pickBikiniLooks('bikini', 1, [], () => 0)[0]?.costume.includes('cloth panels only large enough to cover the nipples') ||
    pickBikiniLooks('bikini', 1, [], () => 0)[0]?.costume.includes('a little larger') ||
    pickBikiniLooks('bikini', 1, [], () => 0)[0]?.costume.includes('The breast must not be reduced') ||
    pickBikiniLooks('bikini', 1, [], () => 0.95)[0]?.costume.includes('only covers nipples') ||
    pickBikiniLooks('lingerie', 1, [], () => 0)[0]?.costume.includes('only covers nipples')
  ) {
    throw new Error('cosplay pool pick')
  }
  console.log('cosplayPool ok')
}
