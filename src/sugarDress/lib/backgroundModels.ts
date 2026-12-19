/** Mountain themes always use Flux. Old stored ids resolve here and never select a deleted engine. */

export type BackgroundModel = 'flux'

const STORAGE_KEY = 'sugar-dress-bg-model'
const SEED_KEY = 'sugar-dress-bg-seed'
const RANDOM_SEED_KEY = 'sugar-dress-bg-random-seed'

export function parseBackgroundModel(_v: unknown): BackgroundModel {
  return 'flux'
}

export function loadBackgroundModel(): BackgroundModel {
  try {
    return parseBackgroundModel(localStorage.getItem(STORAGE_KEY))
  } catch {
    return 'flux'
  }
}

export function loadBackgroundRandomSeed(): boolean {
  try {
    const v = localStorage.getItem(RANDOM_SEED_KEY)
    if (v === '0' || v === 'false') return false
    return true
  } catch {
    return true
  }
}

export function saveBackgroundRandomSeed(random: boolean) {
  try {
    localStorage.setItem(RANDOM_SEED_KEY, random ? '1' : '0')
  } catch {
    /* ignore */
  }
}

export function loadBackgroundSeed(): number | undefined {
  try {
    const v = localStorage.getItem(SEED_KEY)
    if (!v) return undefined
    const n = Number(v)
    return Number.isFinite(n) ? Math.trunc(n) : undefined
  } catch {
    return undefined
  }
}

export function saveBackgroundSeed(seed: number | undefined) {
  try {
    if (seed == null) localStorage.removeItem(SEED_KEY)
    else localStorage.setItem(SEED_KEY, String(Math.trunc(seed)))
  } catch {
    /* ignore */
  }
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('backgroundModels')
if (isDirectRun) {
  const stale = [
    undefined,
    'flux',
    'z-image-q8',
    'z-image-bf16',
    'qwen-q8',
    'qwen-lightning',
    'z-image-turbo',
    'qwen-base',
  ]
  for (const id of stale) {
    if (parseBackgroundModel(id) !== 'flux') throw new Error(String(id))
  }
  if (loadBackgroundModel() !== 'flux') throw new Error('load')
  console.log('backgroundModels ok')
}
