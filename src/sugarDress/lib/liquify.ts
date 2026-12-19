/** Backward displacement: output pixel (x, y) reads the source at (x + dx, y + dy). */

const WORK_CAP = 960

export function workSize(width: number, height: number): { w: number; h: number } {
  const long = Math.max(width, height)
  if (long <= WORK_CAP) return { w: Math.max(1, width), h: Math.max(1, height) }
  const scale = WORK_CAP / long
  return { w: Math.max(1, Math.round(width * scale)), h: Math.max(1, Math.round(height * scale)) }
}

function smooth(t: number) {
  return t * t * (3 - 2 * t)
}

/** Drag moves pixels with the brush. Locked pixels stay put. `dx`/`dy` are in the same pixels as the grid. */
export function pushDisplacement(
  disp: Float32Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
  radius: number,
  strength: number,
  protect?: Uint8Array,
) {
  if (radius < 1 || (dx === 0 && dy === 0) || strength === 0) return
  const cap = Math.min(w, h) * 0.45
  const x0 = Math.max(0, Math.floor(cx - radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const id = y * w + x
      if (protect?.[id]) continue
      const dist = Math.hypot(x - cx, y - cy)
      if (dist > radius) continue
      const weight = smooth(1 - dist / radius) * strength
      const i = id * 2
      let ox = disp[i] - dx * weight
      let oy = disp[i + 1] - dy * weight
      const mag = Math.hypot(ox, oy)
      if (mag > cap) {
        ox *= cap / mag
        oy *= cap / mag
      }
      disp[i] = ox
      disp[i + 1] = oy
    }
  }
}

/** Grow a lock by a few pixels so the seam itself cannot slide. */
export function pinMask(mask: Uint8Array, w: number, h: number, radius = 2) {
  const out = new Uint8Array(mask)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue
      for (let dy = -radius; dy <= radius; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= h) continue
        const row = yy * w
        for (let dx = -radius; dx <= radius; dx++) {
          const xx = x + dx
          if (xx < 0 || xx >= w) continue
          out[row + xx] = 1
        }
      }
    }
  }
  return out
}

export type PenPoint = { x: number; y: number }

/** Smooth a freehand stroke into a curve. */
export function curvePoints(points: PenPoint[], spacing = 3): PenPoint[] {
  if (points.length < 2) return points.slice()
  const src = points.length < 4 ? [points[0], ...points, points[points.length - 1]] : points
  const out: PenPoint[] = []
  const n = src.length
  for (let i = 0; i < n - 1; i++) {
    const p0 = src[Math.max(0, i - 1)]
    const p1 = src[i]
    const p2 = src[i + 1]
    const p3 = src[Math.min(n - 1, i + 2)]
    const steps = Math.max(1, Math.round(Math.hypot(p2.x - p1.x, p2.y - p1.y) / spacing))
    for (let s = 0; s < steps; s++) {
      const t = s / steps
      const t2 = t * t
      const t3 = t2 * t
      out.push({
        x: 0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
        y: 0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
      })
    }
  }
  out.push(src[n - 1])
  return out
}

function stampLock(mask: Uint8Array, w: number, h: number, x: number, y: number, radius: number, value: number) {
  const r = Math.max(1, radius)
  const x0 = Math.max(0, Math.floor(x - r))
  const y0 = Math.max(0, Math.floor(y - r))
  const x1 = Math.min(w - 1, Math.ceil(x + r))
  const y1 = Math.min(h - 1, Math.ceil(y + r))
  const r2 = r * r
  for (let yy = y0; yy <= y1; yy++) {
    const row = yy * w
    for (let xx = x0; xx <= x1; xx++) {
      const dx = xx - x
      const dy = yy - y
      if (dx * dx + dy * dy <= r2) mask[row + xx] = value
    }
  }
}

function fillLock(mask: Uint8Array, w: number, h: number, points: PenPoint[], value: number) {
  if (points.length < 3) return
  let minY = h
  let maxY = 0
  for (const p of points) {
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  const y0 = Math.max(0, Math.floor(minY))
  const y1 = Math.min(h - 1, Math.ceil(maxY))
  for (let y = y0; y <= y1; y++) {
    const hits: number[] = []
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[j]
      const b = points[i]
      if ((a.y > y) === (b.y > y)) continue
      hits.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x))
    }
    hits.sort((p, q) => p - q)
    for (let k = 0; k + 1 < hits.length; k += 2) {
      const left = Math.max(0, Math.ceil(hits[k]))
      const right = Math.min(w - 1, Math.floor(hits[k + 1]))
      const row = y * w
      for (let x = left; x <= right; x++) mask[row + x] = value
    }
  }
}

/** Paint a curved pen stroke. A closed line also fills the inside. */
export function paintLock(
  mask: Uint8Array,
  w: number,
  h: number,
  points: PenPoint[],
  radius: number,
  close: boolean,
  value = 1,
) {
  const curve = curvePoints(points, 3)
  if (close) fillLock(mask, w, h, curve, value)
  for (const p of curve) stampLock(mask, w, h, p.x, p.y, radius, value)
  if (points.length === 1) stampLock(mask, w, h, points[0].x, points[0].y, radius, value)
}

/** Locked parts, the pen, and the background stay. Unlocked clothes stay free, including where an arm mask overlaps them. */
export function protectMask(
  w: number,
  h: number,
  parts: { name: string; data: Uint8Array }[],
  locked: ReadonlySet<string>,
  extra?: Uint8Array,
  open?: Uint8Array,
) {
  const protect = new Uint8Array(w * h)
  const clothes = parts.find((part) => part.name === 'upper_clothes')
  if (parts.length) {
    protect.fill(1)
    for (const part of parts) {
      if (locked.has(part.name)) continue
      for (let i = 0; i < part.data.length; i++) if (part.data[i]) protect[i] = 0
    }
    for (const part of parts) {
      if (!locked.has(part.name)) continue
      for (let i = 0; i < part.data.length; i++) {
        if (!part.data[i]) continue
        if (part.name !== 'upper_clothes' && clothes && !locked.has('upper_clothes') && clothes.data[i]) continue
        protect[i] = 1
      }
    }
  }
  let out = parts.length ? pinMask(protect, w, h, 2) : protect
  if (clothes && !locked.has('upper_clothes')) {
    for (let i = 0; i < clothes.data.length; i++) if (clothes.data[i] && !protect[i]) out[i] = 0
  }
  if (open) for (let i = 0; i < open.length; i++) if (open[i]) out[i] = 0
  if (extra) {
    for (let i = 0; i < extra.length; i++) if (extra[i]) out[i] = 1
    out = pinMask(out, w, h, 2)
    if (open) for (let i = 0; i < open.length; i++) if (open[i] && !extra[i]) out[i] = 0
  }
  return out
}

function blocked(protect: Uint8Array, w: number, h: number, x: number, y: number) {
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(x)))
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(y)))
  const x1 = Math.max(0, Math.min(w - 1, Math.ceil(x)))
  const y1 = Math.max(0, Math.min(h - 1, Math.ceil(y)))
  return !!(protect[y0 * w + x0] || protect[y0 * w + x1] || protect[y1 * w + x0] || protect[y1 * w + x1])
}

export function sampleBilinear(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  x: number,
  y: number,
): [number, number, number, number] {
  if (x < 0) x = 0
  else if (x > w - 1) x = w - 1
  if (y < 0) y = 0
  else if (y > h - 1) y = h - 1
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(w - 1, x0 + 1)
  const y1 = Math.min(h - 1, y0 + 1)
  const tx = x - x0
  const ty = y - y0
  const i00 = (y0 * w + x0) * 4
  const i10 = (y0 * w + x1) * 4
  const i01 = (y1 * w + x0) * 4
  const i11 = (y1 * w + x1) * 4
  const out = [0, 0, 0, 0] as [number, number, number, number]
  for (let c = 0; c < 4; c++) {
    const top = src[i00 + c] * (1 - tx) + src[i10 + c] * tx
    const bot = src[i01 + c] * (1 - tx) + src[i11 + c] * tx
    out[c] = top * (1 - ty) + bot * ty
  }
  return out
}

function sampleDisp(disp: Float32Array, w: number, h: number, x: number, y: number): [number, number] {
  if (x < 0) x = 0
  else if (x > w - 1) x = w - 1
  if (y < 0) y = 0
  else if (y > h - 1) y = h - 1
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(w - 1, x0 + 1)
  const y1 = Math.min(h - 1, y0 + 1)
  const tx = x - x0
  const ty = y - y0
  const i00 = (y0 * w + x0) * 2
  const i10 = (y0 * w + x1) * 2
  const i01 = (y1 * w + x0) * 2
  const i11 = (y1 * w + x1) * 2
  const topX = disp[i00] * (1 - tx) + disp[i10] * tx
  const botX = disp[i01] * (1 - tx) + disp[i11] * tx
  const topY = disp[i00 + 1] * (1 - tx) + disp[i10 + 1] * tx
  const botY = disp[i01 + 1] * (1 - tx) + disp[i11 + 1] * tx
  return [topX * (1 - ty) + botX * ty, topY * (1 - ty) + botY * ty]
}

/** Paint `dest` from `src` using a same-size displacement grid. */
export function paintWarp(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  disp: Float32Array,
  dest: Uint8ClampedArray,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  protect?: Uint8Array,
) {
  const left = Math.max(0, x0)
  const top = Math.max(0, y0)
  const right = Math.min(w - 1, x1)
  const bottom = Math.min(h - 1, y1)
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      const id = y * w + x
      const i = id * 4
      if (protect?.[id]) {
        dest[i] = src[i]
        dest[i + 1] = src[i + 1]
        dest[i + 2] = src[i + 2]
        dest[i + 3] = src[i + 3]
        continue
      }
      const di = id * 2
      const sx = x + disp[di]
      const sy = y + disp[di + 1]
      if (protect && blocked(protect, w, h, sx, sy)) {
        dest[i] = src[i]
        dest[i + 1] = src[i + 1]
        dest[i + 2] = src[i + 2]
        dest[i + 3] = src[i + 3]
        continue
      }
      const color = sampleBilinear(src, w, h, sx, sy)
      dest[i] = color[0]
      dest[i + 1] = color[1]
      dest[i + 2] = color[2]
      dest[i + 3] = color[3]
    }
  }
}

/** Paint a full-size photo from a coarser displacement grid. Offsets scale with the photo. */
export function paintWarpScaled(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  disp: Float32Array,
  dw: number,
  dh: number,
  dest: Uint8ClampedArray,
  protect?: Uint8Array,
) {
  const sx = sw / dw
  const sy = sh / dh
  for (let y = 0; y < sh; y++) {
    const gy = (y + 0.5) / sy - 0.5
    const py = Math.max(0, Math.min(dh - 1, Math.round(gy)))
    for (let x = 0; x < sw; x++) {
      const gx = (x + 0.5) / sx - 0.5
      const px = Math.max(0, Math.min(dw - 1, Math.round(gx)))
      const i = (y * sw + x) * 4
      if (protect?.[py * dw + px]) {
        dest[i] = src[i]
        dest[i + 1] = src[i + 1]
        dest[i + 2] = src[i + 2]
        dest[i + 3] = src[i + 3]
        continue
      }
      const offset = sampleDisp(disp, dw, dh, gx, gy)
      const sampleX = x + offset[0] * sx
      const sampleY = y + offset[1] * sy
      const qx = Math.max(0, Math.min(dw - 1, Math.round(sampleX / sx)))
      const qy = Math.max(0, Math.min(dh - 1, Math.round(sampleY / sy)))
      if (protect?.[qy * dw + qx]) {
        dest[i] = src[i]
        dest[i + 1] = src[i + 1]
        dest[i + 2] = src[i + 2]
        dest[i + 3] = src[i + 3]
        continue
      }
      const color = sampleBilinear(src, sw, sh, sampleX, sampleY)
      dest[i] = color[0]
      dest[i + 1] = color[1]
      dest[i + 2] = color[2]
      dest[i + 3] = color[3]
    }
  }
}

const BINS = 24

function skinTone(r: number, g: number, b: number) {
  return r > 95 && g > 40 && b > 20 && r > g && r > b && r - g > 15 && r - b > 15
}

function edgeColor(data: Uint8ClampedArray, w: number, h: number) {
  let r = 0
  let g = 0
  let b = 0
  let n = 0
  const take = (x: number, y: number) => {
    const i = (y * w + x) * 4
    r += data[i]
    g += data[i + 1]
    b += data[i + 2]
    n++
  }
  for (let x = 0; x < w; x += 3) {
    take(x, 0)
    take(x, h - 1)
  }
  for (let y = 0; y < h; y += 3) {
    take(0, y)
    take(w - 1, y)
  }
  return { r: r / n, g: g / n, b: b / n }
}

function foreground(data: Uint8ClampedArray, w: number, h: number) {
  const bg = edgeColor(data, w, h)
  const mask = new Uint8Array(w * h)
  const skin = new Uint8Array(w * h)
  let minX = w
  let minY = h
  let maxX = 0
  let maxY = 0
  let count = 0
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const dr = data[i] - bg.r
      const dg = data[i + 1] - bg.g
      const db = data[i + 2] - bg.b
      if (dr * dr + dg * dg + db * db < 52 * 52) continue
      const id = y * w + x
      mask[id] = 1
      count++
      if (skinTone(data[i], data[i + 1], data[i + 2])) skin[id] = 1
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }
  return { mask, skin, minX, minY, maxX, maxY, count }
}

function rowSpan(mask: Uint8Array, w: number, y: number, x0: number, x1: number) {
  let left = -1
  let right = -1
  for (let x = x0; x <= x1; x++) {
    if (!mask[y * w + x]) continue
    if (left < 0) left = x
    right = x
  }
  return left < 0 ? 0 : right - left
}

function chestWindow(person: ReturnType<typeof foreground>, w: number, h: number) {
  const bh = person.maxY - person.minY + 1
  const bw = person.maxX - person.minX + 1
  let neckY = person.minY + bh * 0.22
  let faceY = person.minY
  let faceW = 0
  const faceEnd = Math.min(h - 1, Math.round(person.minY + bh * 0.3))
  for (let y = person.minY; y <= faceEnd; y++) {
    const span = rowSpan(person.skin, w, y, person.minX, person.maxX)
    if (span > faceW) {
      faceW = span
      faceY = y
    }
  }
  let neckW = Infinity
  const neckEnd = Math.min(h - 1, Math.round(faceY + bh * 0.16))
  for (let y = faceY; y <= neckEnd; y++) {
    const span = rowSpan(person.skin, w, y, person.minX, person.maxX)
    if (span > bw * 0.04 && span < neckW) {
      neckW = span
      neckY = y
    }
  }
  return {
    y0: Math.max(0, Math.round(neckY + bh * 0.02)),
    y1: Math.min(h - 1, Math.round(neckY + bh * 0.26)),
    x0: person.minX,
    x1: person.maxX,
  }
}

function cupMask(person: ReturnType<typeof foreground>, w: number, h: number, win: { y0: number; y1: number; x0: number; x1: number }) {
  const mask = new Uint8Array(w * h)
  let fabric = 0
  let body = 0
  for (let y = win.y0; y <= win.y1; y++) {
    for (let x = win.x0; x <= win.x1; x++) {
      const id = y * w + x
      if (!person.mask[id]) continue
      body++
      if (!person.skin[id]) {
        mask[id] = 1
        fabric++
      }
    }
  }
  if (fabric > body * 0.08) return mask
  const fallback = new Uint8Array(w * h)
  for (let y = win.y0; y <= win.y1; y++) {
    for (let x = win.x0; x <= win.x1; x++) {
      const id = y * w + x
      if (person.mask[id]) fallback[id] = 1
    }
  }
  return fallback
}

function sideCenter(mask: Uint8Array, w: number, x0: number, x1: number) {
  let n = 0
  let sx = 0
  let sy = 0
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue
    const x = i % w
    if (x < x0 || x > x1) continue
    n++
    sx += x
    sy += (i / w) | 0
  }
  if (n < 20) return null
  return { n, cx: sx / n, cy: sy / n }
}

function radiiOf(mask: Uint8Array, w: number, cx: number, cy: number, x0: number, x1: number) {
  const bins = new Float32Array(BINS)
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue
    const x = i % w
    if (x < x0 || x > x1) continue
    const y = (i / w) | 0
    const dx = x - cx
    const dy = y - cy
    const bin = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (Math.PI * 2)) * BINS) % BINS
    const radius = Math.hypot(dx, dy)
    if (radius > bins[bin]) bins[bin] = radius
  }
  for (let i = 0; i < BINS; i++) {
    if (bins[i] > 0) continue
    let prev = bins[(i + BINS - 1) % BINS]
    let next = bins[(i + 1) % BINS]
    if (!prev) prev = next
    if (!next) next = prev
    bins[i] = (prev + next) / 2
  }
  const smoothBins = new Float32Array(BINS)
  for (let i = 0; i < BINS; i++) {
    smoothBins[i] = bins[(i + BINS - 1) % BINS] * 0.25 + bins[i] * 0.5 + bins[(i + 1) % BINS] * 0.25
  }
  return smoothBins
}

/**
 * Push the top photo's chest onto the lower photo's chest outline.
 * Returns a backward displacement the size of the work image, or null when the chest cannot be read.
 * ponytail: radial scale of each cup. A turned pose or a print that hides the cup misses. Upgrade path is a chest segmenter.
 */
export function matchChestDisp(top: Uint8ClampedArray, bottom: Uint8ClampedArray, w: number, h: number): Float32Array | null {
  if (top.length !== w * h * 4 || bottom.length !== w * h * 4) return null
  const lower = foreground(bottom, w, h)
  if (lower.count < w * h * 0.04) return null
  const win = chestWindow(lower, w, h)
  const lowerCup = cupMask(lower, w, h, win)
  const upper = foreground(top, w, h)
  const upperCup = cupMask(upper, w, h, win)
  let n = 0
  let sx = 0
  for (let i = 0; i < lowerCup.length; i++) {
    if (!lowerCup[i]) continue
    n++
    sx += i % w
  }
  if (n < 40) return null
  const mid = sx / n
  const disp = new Float32Array(w * h * 2)
  const weight = new Float32Array(w * h)
  const cap = Math.min(w, h) * 0.18
  for (const side of [0, 1]) {
    const lowerSide = new Uint8Array(w * h)
    const upperSide = new Uint8Array(w * h)
    for (let i = 0; i < lowerCup.length; i++) {
      const x = i % w
      const onSide = side === 0 ? x < mid : x >= mid
      if (!onSide) continue
      if (lowerCup[i]) lowerSide[i] = 1
      if (upperCup[i]) upperSide[i] = 1
    }
    const xLo = side === 0 ? win.x0 : Math.ceil(mid)
    const xHi = side === 1 ? win.x1 : Math.floor(mid)
    const center = sideCenter(lowerSide, w, xLo, xHi)
    if (!center) return null
    const target = radiiOf(lowerSide, w, center.cx, center.cy, xLo, xHi)
    const source = radiiOf(upperSide, w, center.cx, center.cy, xLo, xHi)
    let rim = 0
    for (let i = 0; i < BINS; i++) rim = Math.max(rim, target[i], source[i])
    if (rim < 4) return null
    const reach = rim * 1.35
    const x0 = Math.max(0, Math.floor(center.cx - reach))
    const y0 = Math.max(0, Math.floor(center.cy - reach))
    const x1 = Math.min(w - 1, Math.ceil(center.cx + reach))
    const y1 = Math.min(h - 1, Math.ceil(center.cy + reach))
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - center.cx
        const dy = y - center.cy
        const radius = Math.hypot(dx, dy)
        if (radius < 1 || radius > reach) continue
        const bin = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (Math.PI * 2)) * BINS) % BINS
        const srcR = source[bin]
        const dstR = target[bin]
        if (srcR < 3 || dstR < 3) continue
        const scale = Math.min(1.45, Math.max(0.72, dstR / srcR))
        const edge = Math.max(srcR, dstR)
        let fade = 1
        if (radius > edge) {
          const t = (radius - edge) / Math.max(1, reach - edge)
          if (t >= 1) continue
          fade = smooth(1 - t)
        }
        const pull = fade * (1 - radius / reach)
        const id = y * w + x
        if (pull < weight[id]) continue
        weight[id] = pull
        const sampleR = radius / scale
        let ox = ((dx / radius) * sampleR - dx) * fade
        let oy = ((dy / radius) * sampleR - dy) * fade
        const mag = Math.hypot(ox, oy)
        if (mag > cap) {
          ox *= cap / mag
          oy *= cap / mag
        }
        disp[id * 2] = ox
        disp[id * 2 + 1] = oy
      }
    }
  }
  return disp
}

/** Soft circle. `feather` 0 is a hard edge, 1 fades from the center. `sign` 1 erases, -1 restores. */
export function stampCoverage(
  mask: Float32Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  radius: number,
  feather: number,
  sign: number,
) {
  if (radius < 1 || sign === 0) return
  const soft = Math.min(1, Math.max(0, feather))
  const inner = radius * (1 - soft)
  const span = Math.max(0.001, radius - inner)
  const x0 = Math.max(0, Math.floor(cx - radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  for (let y = y0; y <= y1; y++) {
    const row = y * w
    for (let x = x0; x <= x1; x++) {
      const dist = Math.hypot(x - cx, y - cy)
      if (dist > radius) continue
      const weight = dist <= inner ? 1 : 1 - smooth((dist - inner) / span)
      const id = row + x
      const next = mask[id] + sign * weight
      mask[id] = next < 0 ? 0 : next > 1 ? 1 : next
    }
  }
}

/** Paint a soft circle onto `layer` (r, g, b, coverage). `color` null rubs that paint off. `cover` scales how hard a color lands, so a spread can build up instead of painting solid. */
export function stampInk(
  layer: Float32Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  radius: number,
  feather: number,
  color: { r: number; g: number; b: number } | null,
  cover = 1,
) {
  if (radius < 1) return
  const soft = Math.min(1, Math.max(0, feather))
  const inner = radius * (1 - soft)
  const span = Math.max(0.001, radius - inner)
  const gain = cover < 0 ? 0 : cover > 1 ? 1 : cover
  const x0 = Math.max(0, Math.floor(cx - radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const x1 = Math.min(w - 1, Math.ceil(cx + radius))
  const y1 = Math.min(h - 1, Math.ceil(cy + radius))
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dist = Math.hypot(x - cx, y - cy)
      if (dist > radius) continue
      const falloff = dist <= inner ? 1 : 1 - smooth((dist - inner) / span)
      const i = (y * w + x) * 4
      if (!color) {
        const weight = falloff
        const next = layer[i + 3] * (1 - weight)
        if (next < 0.001) {
          layer[i] = 0
          layer[i + 1] = 0
          layer[i + 2] = 0
          layer[i + 3] = 0
        } else layer[i + 3] = next
        continue
      }
      const weight = falloff * gain
      if (weight <= 0) continue
      const oa = layer[i + 3]
      const na = weight + oa * (1 - weight)
      layer[i] = (color.r * weight + layer[i] * oa * (1 - weight)) / na
      layer[i + 1] = (color.g * weight + layer[i + 1] * oa * (1 - weight)) / na
      layer[i + 2] = (color.b * weight + layer[i + 2] * oa * (1 - weight)) / na
      layer[i + 3] = na
    }
  }
}

/** Rub colors open, or drag them from (x0, y0) to (x1, y1). The brush mixes what it picks up into the pixels it crosses. */
export function smudgeBrush(
  photo: Uint8ClampedArray,
  layer: Float32Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  feather: number,
  strength: number,
) {
  if (radius < 1 || !Number.isFinite(x0 + y0 + x1 + y1)) return
  const dx = x1 - x0
  const dy = y1 - y0
  const knead = Math.hypot(dx, dy) < 0.5
  const reach = knead ? Math.max(1, radius * 0.45) : 0
  const gain = strength < 0 ? 0 : strength > 1 ? 1 : strength
  if (gain <= 0) return
  const soft = feather < 0 ? 0 : feather > 1 ? 1 : feather
  const inner = radius * (1 - soft)
  const span = Math.max(0.001, radius - inner)
  const pad = Math.ceil(radius + reach + Math.abs(dx) + Math.abs(dy)) + 1
  const left = Math.max(0, Math.floor(Math.min(x0, x1) - pad))
  const top = Math.max(0, Math.floor(Math.min(y0, y1) - pad))
  const right = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + pad))
  const bottom = Math.min(h - 1, Math.ceil(Math.max(y0, y1) + pad))
  if (right < left || bottom < top) return
  const bw = right - left + 1
  const bh = bottom - top + 1
  const snap = new Uint8ClampedArray(bw * bh * 4)
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      const i = (y * w + x) * 4
      const pa = photo[i + 3] / 255
      const sa = layer[i + 3]
      let r = photo[i]
      let g = photo[i + 1]
      let b = photo[i + 2]
      if (sa > 0) {
        const na = sa + pa * (1 - sa)
        const inv = pa * (1 - sa)
        if (na > 0) {
          r = (layer[i] * sa + r * inv) / na
          g = (layer[i + 1] * sa + g * inv) / na
          b = (layer[i + 2] * sa + b * inv) / na
        }
      }
      const o = ((y - top) * bw + (x - left)) * 4
      snap[o] = r
      snap[o + 1] = g
      snap[o + 2] = b
    }
  }
  const sample = (x: number, y: number) => {
    const cx = Math.min(right, Math.max(left, x))
    const cy = Math.min(bottom, Math.max(top, y))
    const ix = Math.floor(cx)
    const iy = Math.floor(cy)
    const nx = Math.min(right, ix + 1)
    const ny = Math.min(bottom, iy + 1)
    const tx = cx - ix
    const ty = cy - iy
    const at = (px: number, py: number, channel: number) => snap[((py - top) * bw + (px - left)) * 4 + channel]
    const mix = (channel: number) =>
      at(ix, iy, channel) * (1 - tx) * (1 - ty) +
      at(nx, iy, channel) * tx * (1 - ty) +
      at(ix, ny, channel) * (1 - tx) * ty +
      at(nx, ny, channel) * tx * ty
    return [mix(0), mix(1), mix(2)]
  }
  const bx0 = Math.max(0, Math.floor(x1 - radius))
  const by0 = Math.max(0, Math.floor(y1 - radius))
  const bx1 = Math.min(w - 1, Math.ceil(x1 + radius))
  const by1 = Math.min(h - 1, Math.ceil(y1 + radius))
  for (let y = by0; y <= by1; y++) {
    for (let x = bx0; x <= bx1; x++) {
      const dist = Math.hypot(x - x1, y - y1)
      if (dist > radius) continue
      const falloff = dist <= inner ? 1 : 1 - smooth((dist - inner) / span)
      const weight = falloff * gain
      if (weight <= 0) continue
      const here = sample(x, y)
      const from = knead
        ? average([
            sample(x + reach, y),
            sample(x - reach, y),
            sample(x, y + reach),
            sample(x, y - reach),
          ])
        : sample(x - dx, y - dy)
      const keep = 1 - weight
      const i = (y * w + x) * 4
      layer[i] = here[0] * keep + from[0] * weight
      layer[i + 1] = here[1] * keep + from[1] * weight
      layer[i + 2] = here[2] * keep + from[2] * weight
      layer[i + 3] = 1
    }
  }
}

function average(colors: number[][]) {
  const out = [0, 0, 0]
  for (const color of colors) {
    out[0] += color[0]
    out[1] += color[1]
    out[2] += color[2]
  }
  out[0] /= colors.length
  out[1] /= colors.length
  out[2] /= colors.length
  return out
}

/** Draw painted pixels over `pixels`. `ink` is the working grid; the photo may be larger. */
export function applyInk(
  pixels: Uint8ClampedArray,
  w: number,
  h: number,
  ink: Float32Array,
  mw: number,
  mh: number,
) {
  const sx = mw / w
  const sy = mh / h
  const premul = (px: number, py: number, channel: number) => {
    const i = (py * mw + px) * 4
    const a = ink[i + 3]
    return channel === 3 ? a : ink[i + channel] * a
  }
  for (let y = 0; y < h; y++) {
    const my = Math.min(mh - 1, (y + 0.5) * sy)
    const y0 = Math.max(0, Math.min(mh - 1, Math.floor(my)))
    const y1 = Math.min(mh - 1, y0 + 1)
    const ty = my - y0
    for (let x = 0; x < w; x++) {
      const mx = Math.min(mw - 1, (x + 0.5) * sx)
      const x0 = Math.max(0, Math.min(mw - 1, Math.floor(mx)))
      const x1 = Math.min(mw - 1, x0 + 1)
      const tx = mx - x0
      const mix = (channel: number) =>
        premul(x0, y0, channel) * (1 - tx) * (1 - ty) +
        premul(x1, y0, channel) * tx * (1 - ty) +
        premul(x0, y1, channel) * (1 - tx) * ty +
        premul(x1, y1, channel) * tx * ty
      const a = mix(3)
      if (a <= 0) continue
      const i = (y * w + x) * 4
      const photoA = pixels[i + 3] / 255
      const na = a + photoA * (1 - a)
      const inv = photoA * (1 - a)
      pixels[i] = Math.round((mix(0) + pixels[i] * inv) / na)
      pixels[i + 1] = Math.round((mix(1) + pixels[i + 1] * inv) / na)
      pixels[i + 2] = Math.round((mix(2) + pixels[i + 2] * inv) / na)
      pixels[i + 3] = Math.round(na * 255)
    }
  }
}

/** Bilinear coverage. Coordinates are in mask pixels. */
export function sampleMask(mask: Float32Array, w: number, h: number, x: number, y: number) {
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(x)))
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(y)))
  const x1 = Math.min(w - 1, x0 + 1)
  const y1 = Math.min(h - 1, y0 + 1)
  const tx = x <= x0 ? 0 : x >= x1 ? 1 : x - x0
  const ty = y <= y0 ? 0 : y >= y1 ? 1 : y - y0
  return (
    mask[y0 * w + x0] * (1 - tx) * (1 - ty) +
    mask[y0 * w + x1] * tx * (1 - ty) +
    mask[y1 * w + x0] * (1 - tx) * ty +
    mask[y1 * w + x1] * tx * ty
  )
}

/** Hide erased source pixels. With `disp`, a shifted pixel can cover the erased spot. */
export function applyErase(
  pixels: Uint8ClampedArray,
  w: number,
  h: number,
  mask: Float32Array,
  mw: number,
  mh: number,
  disp?: Float32Array,
) {
  const scaleX = w / mw
  const scaleY = h / mh
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let hx = Math.min(mw - 1, (x + 0.5) * (mw / w))
      let hy = Math.min(mh - 1, (y + 0.5) * (mh / h))
      if (disp) {
        const gx = (x + 0.5) / scaleX - 0.5
        const gy = (y + 0.5) / scaleY - 0.5
        const offset = sampleDisp(disp, mw, mh, gx, gy)
        hx = x / scaleX + offset[0]
        hy = y / scaleY + offset[1]
      }
      const hole = sampleMask(mask, mw, mh, hx, hy)
      if (hole <= 0) continue
      const i = (y * w + x) * 4 + 3
      pixels[i] = Math.round(pixels[i] * (1 - hole))
    }
  }
}

const argv = (globalThis as { process?: { argv?: string[] } }).process?.argv
if (argv?.[1]?.includes('liquify')) {
  const sized = workSize(1000, 2000)
  if (sized.w !== 480 || sized.h !== 960) throw new Error(`work size ${sized.w} ${sized.h}`)
  const w = 21
  const h = 21
  const disp = new Float32Array(w * h * 2)
  pushDisplacement(disp, w, h, 10, 10, 4, 0, 5, 1)
  const center = disp[(10 * w + 10) * 2]
  if (center > -3.9) throw new Error(`center did not follow ${center}`)
  if (disp[(10 * w + 16) * 2] !== 0) throw new Error('outside the brush moved')
  const mid = disp[(10 * w + 12) * 2]
  if (!(mid < -0.4 && mid > center)) throw new Error(`falloff ${mid}`)
  const huge = new Float32Array(w * h * 2)
  pushDisplacement(huge, w, h, 10, 10, 1000, 0, 4, 1)
  if (Math.abs(huge[(10 * w + 10) * 2]) > Math.min(w, h) * 0.45 + 0.01) throw new Error('push was not capped')
  const src = new Uint8ClampedArray(5 * 5 * 4)
  src[(2 * 5 + 2) * 4] = 255
  src[(2 * 5 + 2) * 4 + 3] = 255
  const shift = new Float32Array(5 * 5 * 2)
  shift[(2 * 5 + 3) * 2] = -1
  const dest = new Uint8ClampedArray(src.length)
  paintWarp(src, 5, 5, shift, dest, 0, 0, 4, 4)
  if (dest[(2 * 5 + 3) * 4] !== 255) throw new Error('pixel did not move right')
  const scaled = new Uint8ClampedArray(src.length)
  paintWarpScaled(src, 5, 5, shift, 5, 5, scaled)
  if (scaled[(2 * 5 + 3) * 4] !== dest[(2 * 5 + 3) * 4]) throw new Error('scaled warp drifted')

  const cover = new Float32Array(11 * 11)
  stampCoverage(cover, 11, 11, 5, 5, 3, 0, 1)
  if (cover[5 * 11 + 5] !== 1) throw new Error('erase center missed')
  if (cover[5 * 11 + 9] !== 0) throw new Error('hard erase leaked')
  const soft = new Float32Array(11 * 11)
  stampCoverage(soft, 11, 11, 5, 5, 4, 1, 1)
  const edge = soft[6 * 11 + 8]
  if (!(edge > 0 && edge < 1)) throw new Error(`feather edge missed ${edge}`)
  stampCoverage(cover, 11, 11, 5, 5, 3, 0, -1)
  if (cover[5 * 11 + 5] !== 0) throw new Error('restore missed the erased pixel')
  const erased = new Uint8ClampedArray(8)
  erased[3] = 255
  erased[7] = 255
  applyErase(erased, 2, 1, new Float32Array([1, 1]), 2, 1)
  if (erased[3] !== 0 || erased[7] !== 0) throw new Error('erase alpha missed')
  const keptPixel = new Uint8ClampedArray(8)
  keptPixel[3] = 255
  applyErase(keptPixel, 2, 1, new Float32Array([0, 0]), 2, 1)
  if (keptPixel[3] !== 255) throw new Error('restore alpha was cleared')
  const covered = new Uint8ClampedArray(5 * 4)
  covered[1 * 4 + 3] = 255
  covered[2 * 4 + 3] = 255
  const slide = new Float32Array(5 * 2)
  slide[2 * 2] = -1
  const holeAt = new Float32Array(5)
  holeAt[2] = 1
  applyErase(covered, 5, 1, holeAt, 5, 1, slide)
  if (covered[2 * 4 + 3] !== 255) throw new Error('liquify did not cover the erased spot')
  if (covered[1 * 4 + 3] !== 255) throw new Error('the covering pixel was erased')

  const ink = new Float32Array(11 * 11 * 4)
  stampInk(ink, 11, 11, 5, 5, 2, 0, { r: 10, g: 20, b: 30 })
  const inkCenter = (5 * 11 + 5) * 4
  if (ink[inkCenter] !== 10 || ink[inkCenter + 3] !== 1) throw new Error('paint center missed')
  if (ink[(5 * 11 + 8) * 4 + 3] !== 0) throw new Error('hard paint leaked')
  const softInk = new Float32Array(11 * 11 * 4)
  stampInk(softInk, 11, 11, 5, 5, 4, 1, { r: 255, g: 0, b: 0 })
  const inkEdge = softInk[(6 * 11 + 8) * 4 + 3]
  if (!(inkEdge > 0 && inkEdge < 1)) throw new Error(`paint feather missed ${inkEdge}`)
  stampInk(ink, 11, 11, 5, 5, 2, 0, null)
  if (ink[inkCenter + 3] !== 0) throw new Error('paint wipe missed')
  const painted = new Uint8ClampedArray([1, 2, 3, 0])
  applyInk(painted, 1, 1, new Float32Array([9, 8, 7, 1]), 1, 1)
  if (painted[0] !== 9 || painted[3] !== 255) throw new Error('paint apply missed')
  const bare = new Uint8ClampedArray([4, 5, 6, 255])
  applyInk(bare, 1, 1, new Float32Array([9, 8, 7, 0]), 1, 1)
  if (bare[0] !== 4 || bare[3] !== 255) throw new Error('empty paint changed the photo')
  const over = new Uint8ClampedArray([255, 255, 255, 255])
  applyInk(over, 1, 1, new Float32Array([255, 0, 0, 0.5]), 1, 1)
  if (over[0] !== 255 || over[1] !== 128 || over[2] !== 128) throw new Error(`paint blend ${over[0]} ${over[1]} ${over[2]}`)
  const spread = new Float32Array(11 * 11 * 4)
  stampInk(spread, 11, 11, 5, 5, 2, 0, { r: 0, g: 0, b: 255 }, 0.5)
  const spreadCenter = (5 * 11 + 5) * 4
  if (spread[spreadCenter + 2] !== 255 || Math.abs(spread[spreadCenter + 3] - 0.5) > 1e-6) {
    throw new Error('spread center missed')
  }
  if (spread[(5 * 11 + 8) * 4 + 3] !== 0) throw new Error('spread leaked')
  stampInk(spread, 11, 11, 5, 5, 2, 0, { r: 0, g: 0, b: 255 }, 0.5)
  if (Math.abs(spread[spreadCenter + 3] - 0.75) > 1e-6) throw new Error('spread did not build')
  const row = new Uint8ClampedArray(12 * 4)
  for (let i = 0; i < 12; i++) {
    row[i * 4] = 255
    row[i * 4 + 1] = 255
    row[i * 4 + 2] = 255
    row[i * 4 + 3] = 255
  }
  row[1 * 4] = 255
  row[1 * 4 + 1] = 0
  row[1 * 4 + 2] = 0
  const dragged = new Float32Array(12 * 4)
  smudgeBrush(row, dragged, 12, 1, 1, 0, 5, 0, 2, 0, 1)
  if (dragged[5 * 4] < 250 || dragged[5 * 4 + 1] > 5 || dragged[5 * 4 + 3] !== 1) throw new Error('color was not dragged')
  if (dragged[8 * 4 + 3] !== 0) throw new Error('drag reached outside the brush')
  const seam = new Uint8ClampedArray(9 * 4)
  for (let i = 0; i < 9; i++) {
    const red = i < 4
    seam[i * 4] = 255
    seam[i * 4 + 1] = red ? 0 : 255
    seam[i * 4 + 2] = red ? 0 : 255
    seam[i * 4 + 3] = 255
  }
  const rubbed = new Float32Array(9 * 4)
  smudgeBrush(seam, rubbed, 9, 1, 4, 0, 4, 0, 3, 0, 1)
  if (rubbed[5 * 4 + 1] >= 250) throw new Error('color was not rubbed open')

  const pw = 80
  const ph = 120
  const paint = (radius: number) => {
    const pix = new Uint8ClampedArray(pw * ph * 4)
    const dot = (x: number, y: number, r: number, g: number, b: number, rad: number) => {
      for (let yy = Math.max(0, y - rad); yy <= Math.min(ph - 1, y + rad); yy++) {
        for (let xx = Math.max(0, x - rad); xx <= Math.min(pw - 1, x + rad); xx++) {
          if ((xx - x) ** 2 + (yy - y) ** 2 > rad * rad) continue
          const i = (yy * pw + xx) * 4
          pix[i] = r
          pix[i + 1] = g
          pix[i + 2] = b
          pix[i + 3] = 255
        }
      }
    }
    dot(40, 18, 210, 160, 140, 12)
    dot(40, 34, 210, 160, 140, 4)
    for (let y = 40; y < 110; y++) {
      for (let x = 24; x < 56; x++) {
        const i = (y * pw + x) * 4
        pix[i] = 210
        pix[i + 1] = 160
        pix[i + 2] = 140
        pix[i + 3] = 255
      }
    }
    dot(26, 50, 190, 30, 70, radius)
    dot(54, 50, 190, 30, 70, radius)
    return pix
  }
  const matched = matchChestDisp(paint(7), paint(12), pw, ph)
  if (!matched) throw new Error('chest match missed')
  const at = (50 * pw + 66) * 2
  if (matched[at] > -2) throw new Error(`chest edge was not pushed out ${matched[at]}`)
  if (matched[0] !== 0) throw new Error('corner was warped')
  const guard = new Uint8Array(w * h)
  guard[10 * w + 10] = 1
  const held = pinMask(guard, w, h, 1)
  if (!held[10 * w + 9] || !held[9 * w + 10]) throw new Error('pin missed the boundary')
  const locked = new Float32Array(w * h * 2)
  pushDisplacement(locked, w, h, 10, 10, 4, 0, 5, 1, held)
  if (locked[(10 * w + 10) * 2] !== 0 || locked[(10 * w + 9) * 2] !== 0) throw new Error('locked pixel moved')
  if (locked[(10 * w + 6) * 2] === 0) throw new Error('open pixel stayed')
  const plate = new Uint8ClampedArray(w * h * 4)
  plate[(10 * w + 10) * 4] = 40
  plate[(10 * w + 10) * 4 + 3] = 255
  plate[(10 * w + 6) * 4] = 200
  plate[(10 * w + 6) * 4 + 3] = 255
  const kept = new Uint8ClampedArray(plate.length)
  paintWarp(plate, w, h, locked, kept, 0, 0, w - 1, h - 1, held)
  if (kept[(10 * w + 10) * 4] !== 40) throw new Error('locked pixel was rewritten')
  const box = new Uint8Array(50 * 50)
  paintLock(box, 50, 50, [
    { x: 10, y: 10 },
    { x: 40, y: 12 },
    { x: 38, y: 40 },
    { x: 12, y: 38 },
    { x: 11, y: 14 },
  ], 2, true)
  if (!box[25 * 50 + 25]) throw new Error('pen missed the inside')
  if (box[2 * 50 + 2]) throw new Error('pen filled outside the curve')
  const arm = new Uint8Array(4)
  const cloth = new Uint8Array(4)
  arm[0] = 1
  arm[1] = 1
  cloth[0] = 1
  const split = protectMask(2, 2, [
    { name: 'left_arm', data: arm },
    { name: 'upper_clothes', data: cloth },
  ], new Set(['left_arm']))
  if (split[0] !== 0) throw new Error('clothes under the arm stayed locked')
  if (split[1] !== 1) throw new Error('arm was not locked')
  const hole = new Uint8Array(4)
  hole[1] = 1
  const opened = protectMask(2, 2, [
    { name: 'left_arm', data: arm },
    { name: 'upper_clothes', data: cloth },
  ], new Set(['left_arm']), undefined, hole)
  if (opened[1] !== 0) throw new Error('erase pen left the arm locked')
  console.log('liquify ok')
}
