import { loadImage } from './extractFrame'

/**
 * Sticker stroke from the reference frame: about 13px on a 610px-wide image.
 * Scales with the shorter side so a larger cutout keeps the same proportion.
 */
export function outlineRadius(w: number, h: number): number {
  return Math.max(8, Math.round((Math.min(w, h) * 13) / 610))
}

function solidMask(alpha: Uint8Array): Uint8Array {
  const mask = new Uint8Array(alpha.length)
  for (let i = 0; i < alpha.length; i++) if (alpha[i] >= 128) mask[i] = 1
  return mask
}

/** Two majority passes. Knocks off one-pixel hair spikes so the stroke stays a smooth contour. */
function smoothMask(mask: Uint8Array, w: number, h: number): Uint8Array {
  if (Math.min(w, h) < 32) return mask
  let cur = mask
  for (let pass = 0; pass < 2; pass++) {
    const next = new Uint8Array(w * h)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let n = 0
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy
          if (yy < 0 || yy >= h) continue
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx
            if (xx < 0 || xx >= w) continue
            n += cur[yy * w + xx]
          }
        }
        if (n >= 5) next[y * w + x] = 1
      }
    }
    cur = next
  }
  return cur
}

function diskOffsets(r: number): [number, number][] {
  const disk: [number, number][] = []
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy <= r * r) disk.push([dx, dy])
    }
  }
  return disk
}

/**
 * Solid white sticker ring outside the person. Soft fringe is not drawn back
 * over the stroke, so the band stays the full radius.
 * ponytail: disk stamped from the silhouette edge, not a distance field.
 * Upgrade path is a GPU dilate if a full-frame stamp gets slow.
 */
export type OutlineKind = 'full' | 'sides'

export function paintOutline(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  radius: number,
  kind: OutlineKind = 'full',
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const r = Math.max(1, Math.round(radius))
  const padY = kind === 'sides' ? 0 : r
  const ow = w + r * 2
  const oh = h + padY * 2
  const alpha = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i++) alpha[i] = rgba[i * 4 + 3]
  const body = smoothMask(solidMask(alpha), w, h)
  const disk = diskOffsets(r)

  const ring = new Uint8Array(ow * oh)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      if (!body[i]) continue
      const edge =
        x === 0 ||
        y === 0 ||
        x === w - 1 ||
        y === h - 1 ||
        !body[i - 1] ||
        !body[i + 1] ||
        !body[i - w] ||
        !body[i + w]
      if (!edge) continue
      for (const [dx, dy] of disk) {
        const yy = y + padY + dy
        const xx = x + r + dx
        if (yy < 0 || yy >= oh || xx < 0 || xx >= ow) continue
        ring[yy * ow + xx] = 1
      }
    }
  }
  if (kind === 'sides') {
    for (let y = 0; y < oh; y++) {
      const sy = y - padY
      let min = -1
      let max = -1
      if (sy >= 0 && sy < h) {
        for (let x = 0; x < w; x++) {
          if (!body[sy * w + x]) continue
          const ox = x + r
          if (min < 0) min = ox
          max = ox
        }
      }
      for (let x = 0; x < ow; x++) {
        if (min < 0 || (x >= min && x <= max)) ring[y * ow + x] = 0
      }
    }
  }

  const out = new Uint8ClampedArray(ow * oh * 4)
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < ow; x++) {
      const i = y * ow + x
      const o = i * 4
      const sx = x - r
      const sy = y - padY
      const inside = sx >= 0 && sy >= 0 && sx < w && sy < h
      if (inside && body[sy * w + sx]) {
        const s = (sy * w + sx) * 4
        out[o] = rgba[s]
        out[o + 1] = rgba[s + 1]
        out[o + 2] = rgba[s + 2]
        out[o + 3] = 255
      } else if (ring[i]) {
        out[o] = 255
        out[o + 1] = 255
        out[o + 2] = 255
        out[o + 3] = 255
      }
    }
  }
  return { rgba: out, width: ow, height: oh }
}

export async function outlineCutout(src: string, kind: OutlineKind = 'full'): Promise<string> {
  const img = await loadImage(src)
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth || img.width
  canvas.height = img.naturalHeight || img.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('Outline failed')
  ctx.drawImage(img, 0, 0)
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const painted = paintOutline(data.data, canvas.width, canvas.height, outlineRadius(canvas.width, canvas.height), kind)
  const out = document.createElement('canvas')
  out.width = painted.width
  out.height = painted.height
  const octx = out.getContext('2d')
  if (!octx) throw new Error('Outline failed')
  octx.putImageData(
    new ImageData(painted.rgba as Uint8ClampedArray<ArrayBuffer>, painted.width, painted.height),
    0,
    0,
  )
  return out.toDataURL('image/png')
}

const directArgv = (globalThis as { process?: { argv?: string[] } }).process?.argv
if (directArgv?.[1]?.includes('outlineCutout.ts')) {
  const w = 5
  const h = 5
  const rgba = new Uint8ClampedArray(w * h * 4)
  const center = (2 * w + 2) * 4
  rgba[center + 3] = 255
  const painted = paintOutline(rgba, w, h, 1)
  if (painted.width !== 7 || painted.height !== 7) throw new Error('pad')
  const at = (x: number, y: number) => (y * painted.width + x) * 4
  const mid = at(3, 3)
  if (painted.rgba[mid] !== 0 || painted.rgba[mid + 3] !== 255) throw new Error('person pixel changed')
  const side = at(3, 2)
  if (painted.rgba[side] !== 255 || painted.rgba[side + 1] !== 255 || painted.rgba[side + 3] !== 255) {
    throw new Error('white ring missing')
  }
  const far = at(3, 0)
  if (painted.rgba[far + 3] !== 0) throw new Error('ring too far')
  const corner = at(4, 4)
  if (painted.rgba[corner + 3] !== 0) throw new Error('square corner')

  const bw = 8
  const bh = 3
  const bar = new Uint8ClampedArray(bw * bh * 4)
  for (let y = 0; y < bh; y++) bar[(y * bw) * 4 + 3] = 255
  const band = paintOutline(bar, bw, bh, 4)
  const row = 1 + 4
  const px = (x: number) => {
    const i = (row * band.width + x) * 4
    return [band.rgba[i], band.rgba[i + 3]]
  }
  for (let x = 5; x <= 8; x++) if (px(x)[0] !== 255 || px(x)[1] !== 255) throw new Error(`stroke ${x}`)
  if (px(9)[1] !== 0) throw new Error('stroke too thick')

  const sides = paintOutline(rgba, w, h, 1, 'sides')
  if (sides.width !== 7 || sides.height !== 5) throw new Error('sides pad')
  const sidesAt = (x: number, y: number) => (y * sides.width + x) * 4
  if (sides.rgba[sidesAt(3, 1) + 3] !== 0 || sides.rgba[sidesAt(3, 3) + 3] !== 0) throw new Error('sides kept the top or bottom')
  if (sides.rgba[sidesAt(2, 2)] !== 255 || sides.rgba[sidesAt(2, 2) + 3] !== 255) throw new Error('sides missing the flank')
  if (sides.rgba[sidesAt(4, 2)] !== 255 || sides.rgba[sidesAt(4, 2) + 3] !== 255) throw new Error('sides missing the other flank')
  console.log('outlineCutout ok')
}
