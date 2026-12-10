import type { CanvasItem } from '../types'

type Versioned = Pick<CanvasItem, 'src' | 'prior' | 'width' | 'height' | 'priorSize'>

/** Keep the picture that was just replaced, oldest first. */
export function pushImageEdit<T extends Versioned>(
  item: T,
  next: string,
  size?: { width: number; height: number },
): T {
  if (next === item.src && !size) return item
  const priorSize =
    size && item.width != null && item.height != null
      ? [...(item.priorSize ?? []), { width: item.width, height: item.height }]
      : item.priorSize
  return {
    ...item,
    src: next,
    prior: next === item.src ? item.prior : [...(item.prior ?? []), item.src],
    ...(priorSize ? { priorSize } : {}),
    ...(size ?? {}),
  }
}

export function undoImageEdit<T extends Versioned>(item: T): T {
  const prior = item.prior
  if (!prior?.length) return item
  const rest = prior.slice(0, -1)
  const sizes = item.priorSize
  const box = sizes?.length ? sizes[sizes.length - 1] : undefined
  const restSizes = sizes && sizes.length > 1 ? sizes.slice(0, -1) : undefined
  return {
    ...item,
    src: prior[prior.length - 1],
    prior: rest.length ? rest : undefined,
    ...(sizes ? { priorSize: restSizes } : {}),
    ...(box ?? {}),
  }
}

export function resetImageEdit<T extends Versioned>(item: T): T {
  const prior = item.prior
  if (!prior?.length) return item
  const box = item.priorSize?.[0]
  return { ...item, src: prior[0], prior: undefined, priorSize: undefined, ...(box ?? {}) }
}

const directArgv = (globalThis as { process?: { argv?: string[] } }).process?.argv
if (directArgv?.[1]?.includes('imageHistory.ts')) {
  const first: Versioned = { src: 'a', width: 10, height: 10 }
  const once = pushImageEdit(first, 'b')
  const twice = pushImageEdit(once, 'c')
  const back = undoImageEdit(twice)
  const cleared = resetImageEdit(twice)
  if (
    once.prior?.join() !== 'a' ||
    twice.prior?.join() !== 'a,b' ||
    back.src !== 'b' ||
    back.prior?.join() !== 'a' ||
    cleared.src !== 'a' ||
    cleared.prior ||
    undoImageEdit(first) !== first ||
    pushImageEdit(once, 'b') !== once
  ) {
    throw new Error('image history')
  }
  const sized: Versioned = { src: 'a', width: 100, height: 200 }
  const cropped = pushImageEdit(sized, 'b', { width: 40, height: 80 })
  const restored = undoImageEdit(cropped)
  if (cropped.width !== 40 || cropped.priorSize?.[0]?.width !== 100 || restored.width !== 100 || restored.src !== 'a') {
    throw new Error('crop history')
  }
  console.log('imageHistory ok')
}
