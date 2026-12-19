import { useEffect, useRef, useState } from 'react'
import { X } from '@phosphor-icons/react'
import { applyErase, applyInk, curvePoints, paintLock, paintWarp, paintWarpScaled, pinMask, pushDisplacement, sampleMask, smudgeBrush, stampCoverage, stampInk, workSize } from '../lib/liquify'
import { CardResizeHandle } from './ExtractPopup'

type Props = {
  /** Image 1. This is the photo the brush pushes. */
  src: string
  /** Image 2. Shown underneath so its shape stays visible while image 1 is pushed. */
  under?: string
  onCancel: () => void
  onApply: (src: string) => void
}

type Dab = { x: number; y: number; dx: number; dy: number; radius: number; strength: number }
type EraseDab = { x: number; y: number; radius: number; feather: number; sign: number }
type InkDab = { x: number; y: number; radius: number; feather: number; r: number; g: number; b: number; wipe: boolean }
type SpreadDab = { x0: number; y0: number; x1: number; y1: number; radius: number; feather: number; strength: number }
type Tool = 'push' | 'pen' | 'erase' | 'restore' | 'paint' | 'unpaint' | 'spread'
type Rgb = { r: number; g: number; b: number }

function brushRadius(tool: Tool, size: number, width: number, height: number) {
  if (tool === 'pen') return Math.max(4, size * Math.min(width, height) * 0.12)
  if (tool === 'erase' || tool === 'restore' || tool === 'paint' || tool === 'unpaint' || tool === 'spread') return Math.max(1, size * width)
  return Math.max(8, size * width)
}

function hexRgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16)
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 }
}

export function Liquify({ src, under, onCancel, onApply }: Props) {
  const stageRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const brushRef = useRef<HTMLDivElement>(null)
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null)
  const srcRef = useRef<Uint8ClampedArray | null>(null)
  const backRef = useRef<Uint8ClampedArray | null>(null)
  const viewRef = useRef<ImageData | null>(null)
  const dispRef = useRef<Float32Array | null>(null)
  const imageRef = useRef<ImageData | null>(null)
  const fullRef = useRef<{ w: number; h: number; img: HTMLImageElement } | null>(null)
  const strokesRef = useRef<Dab[][]>([])
  const eraseRef = useRef<Float32Array | null>(null)
  const eraseStrokesRef = useRef<EraseDab[][]>([])
  const inkRef = useRef<Float32Array | null>(null)
  const inkStrokesRef = useRef<InkDab[][]>([])
  const spreadRef = useRef<Float32Array | null>(null)
  const spreadStrokesRef = useRef<SpreadDab[][]>([])
  const histRef = useRef<Array<'warp' | 'erase' | 'restore' | 'ink' | 'spread'>>([])
  const protectRef = useRef<Uint8Array | undefined>(undefined)
  const penRef = useRef<Uint8Array | null>(null)
  const penPointsRef = useRef<{ x: number; y: number }[] | null>(null)
  const toolRef = useRef<Tool>('push')
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const boxRef = useRef({ ox: 0, oy: 0, dw: 0, dh: 0 })
  const zoomRef = useRef(1)
  const panRef = useRef({ x: 0, y: 0 })
  const dabRef = useRef<Dab[] | null>(null)
  const eraseDabRef = useRef<EraseDab[] | null>(null)
  const inkDabRef = useRef<InkDab[] | null>(null)
  const spreadDabRef = useRef<SpreadDab[] | null>(null)
  const spreadColorRef = useRef<Rgb | null>(null)
  const colorRef = useRef<Rgb | null>(null)
  const pickTicket = useRef(0)
  const lastRef = useRef<{ x: number; y: number } | null>(null)
  const sizeRef = useRef(0.14)
  const strengthRef = useRef(0.85)
  const opacityRef = useRef(0.5)
  const featherRef = useRef(0.35)
  const presentRef = useRef<(x0: number, y0: number, x1: number, y1: number) => void>(() => {})
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [steps, setSteps] = useState(0)
  const [applying, setApplying] = useState(false)
  const [size, setSize] = useState(0.14)
  const [strength, setStrength] = useState(0.85)
  const [opacity, setOpacity] = useState(0.5)
  const [box, setBox] = useState({ ox: 0, oy: 0, dw: 0, dh: 0 })
  const [autoNote, setAutoNote] = useState<string | null>(null)
  const [tool, setTool] = useState<Tool>('push')
  const [penOn, setPenOn] = useState(false)
  const [feather, setFeather] = useState(0.35)
  const [paintColor, setPaintColor] = useState<string | null>(null)
  toolRef.current = tool
  sizeRef.current = size
  strengthRef.current = strength
  opacityRef.current = opacity
  featherRef.current = feather

  presentRef.current = (x0, y0, x1, y1) => {
    const canvas = canvasRef.current
    const ctx = ctxRef.current
    const image = imageRef.current
    const back = backRef.current
    const view = viewRef.current
    if (!canvas || !ctx || !image) return
    const left = Math.max(0, x0)
    const top = Math.max(0, y0)
    const right = Math.min(canvas.width - 1, x1)
    const bottom = Math.min(canvas.height - 1, y1)
    if (right < left || bottom < top) return
    if (!view) {
      ctx.putImageData(image, 0, 0, left, top, right - left + 1, bottom - top + 1)
      return
    }
    const fade = opacityRef.current
    const w = canvas.width
    const h = canvas.height
    const erase = eraseRef.current
    const ink = inkRef.current
    const disp = dispRef.current
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const i = (y * w + x) * 4
        const mat = erase?.[y * w + x] ?? 0
        const di = (y * w + x) * 2
        const sourceHole = erase
          ? sampleMask(erase, w, h, x + (disp?.[di] ?? 0), y + (disp?.[di + 1] ?? 0))
          : 0
        const topA = (image.data[i + 3] / 255) * (back ? fade : 1) * (1 - sourceHole)
        let r = back ? back[i] : 0
        let g = back ? back[i + 1] : 0
        let b = back ? back[i + 2] : 0
        let a = back ? 255 : 0
        if (mat > 0) {
          const keep = 1 - mat
          r = r * keep + 255 * mat
          g = g * keep + 75 * mat
          b = b * keep + 110 * mat
          a = back ? 255 : Math.round(a * keep + 255 * mat)
        }
        if (topA > 0) {
          const baseA = a / 255
          const na = topA + baseA * (1 - topA)
          const inv = baseA * (1 - topA)
          r = (image.data[i] * topA + r * inv) / na
          g = (image.data[i + 1] * topA + g * inv) / na
          b = (image.data[i + 2] * topA + b * inv) / na
          a = Math.round(na * 255)
        }
        const smear = spreadRef.current
        const smearA = smear?.[i + 3] ?? 0
        if (smearA > 0) {
          const photoA = a / 255
          const na = smearA + photoA * (1 - smearA)
          const inv = photoA * (1 - smearA)
          r = (smear![i] * smearA + r * inv) / na
          g = (smear![i + 1] * smearA + g * inv) / na
          b = (smear![i + 2] * smearA + b * inv) / na
          a = Math.round(na * 255)
        }
        const paintA = ink?.[i + 3] ?? 0
        if (paintA > 0) {
          const photoA = a / 255
          const na = paintA + photoA * (1 - paintA)
          const inv = photoA * (1 - paintA)
          r = (ink![i] * paintA + r * inv) / na
          g = (ink![i + 1] * paintA + g * inv) / na
          b = (ink![i + 2] * paintA + b * inv) / na
          a = Math.round(na * 255)
        }
        view.data[i] = r
        view.data[i + 1] = g
        view.data[i + 2] = b
        view.data[i + 3] = a
      }
    }
    ctx.putImageData(view, 0, 0, left, top, right - left + 1, bottom - top + 1)
  }

  const layout = () => {
    const stage = stageRef.current
    const canvas = canvasRef.current
    if (!stage || !canvas?.width) return
    const fit = Math.min(stage.clientWidth / canvas.width, stage.clientHeight / canvas.height)
    const dw = canvas.width * fit * zoomRef.current
    const dh = canvas.height * fit * zoomRef.current
    const next = {
      ox: (stage.clientWidth - canvas.width * fit) / 2 + panRef.current.x,
      oy: (stage.clientHeight - canvas.height * fit) / 2 + panRef.current.y,
      dw,
      dh,
    }
    boxRef.current = next
    setBox(next)
  }

  useEffect(() => {
    let dead = false
    const load = (url: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image()
        img.onload = () => resolve(img)
        img.onerror = () => reject(new Error('Could not read the image'))
        img.src = url
      })
    void Promise.all([load(src), under ? load(under) : Promise.resolve(null)])
      .then(([top, back]) => {
      if (dead) return
      const frame = back ?? top
      const size = workSize(frame.naturalWidth, frame.naturalHeight)
      const canvas = canvasRef.current
      if (!canvas) return
      canvas.width = size.w
      canvas.height = size.h
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return
      ctx.drawImage(top, 0, 0, size.w, size.h)
      const image = ctx.getImageData(0, 0, size.w, size.h)
      srcRef.current = new Uint8ClampedArray(image.data)
      dispRef.current = new Float32Array(size.w * size.h * 2)
      imageRef.current = image
      ctxRef.current = ctx
      fullRef.current = { w: frame.naturalWidth, h: frame.naturalHeight, img: top }
      viewRef.current = ctx.createImageData(size.w, size.h)
      eraseRef.current = new Float32Array(size.w * size.h)
      eraseStrokesRef.current = []
      inkRef.current = new Float32Array(size.w * size.h * 4)
      inkStrokesRef.current = []
      spreadRef.current = new Float32Array(size.w * size.h * 4)
      spreadStrokesRef.current = []
      histRef.current = []
      if (back) {
        ctx.drawImage(back, 0, 0, size.w, size.h)
        backRef.current = new Uint8ClampedArray(ctx.getImageData(0, 0, size.w, size.h).data)
      } else {
        backRef.current = null
        ctx.putImageData(image, 0, 0)
      }
      strokesRef.current = []
      protectRef.current = undefined
      penRef.current = null
      penPointsRef.current = null
      toolRef.current = 'push'
      setPenOn(false)
      setTool('push')
      zoomRef.current = 1
      panRef.current = { x: 0, y: 0 }
      setSteps(0)
      setAutoNote(null)
      setReady(true)
      layout()
      if (back) presentRef.current(0, 0, size.w - 1, size.h - 1)
      })
      .catch((err: unknown) => {
        if (dead) return
        setLoadError(err instanceof Error ? err.message : 'Could not read the image')
      })
    const stage = stageRef.current
    const onWheel = (event: WheelEvent) => {
      const canvas = canvasRef.current
      const node = stageRef.current
      if (!canvas?.width || !node) return
      event.preventDefault()
      const rect = node.getBoundingClientRect()
      const px = event.clientX - rect.left
      const py = event.clientY - rect.top
      const fit = Math.min(node.clientWidth / canvas.width, node.clientHeight / canvas.height)
      const prev = zoomRef.current
      const next = Math.min(5, Math.max(1, prev * (event.deltaY < 0 ? 1.12 : 1 / 1.12)))
      const frame = boxRef.current
      if (frame.dw < 1) return
      const u = (px - frame.ox) / frame.dw
      const v = (py - frame.oy) / frame.dh
      zoomRef.current = next
      if (next === 1) panRef.current = { x: 0, y: 0 }
      else {
        const dw = canvas.width * fit * next
        const dh = canvas.height * fit * next
        const baseX = (node.clientWidth - canvas.width * fit) / 2
        const baseY = (node.clientHeight - canvas.height * fit) / 2
        panRef.current = { x: px - u * dw - baseX, y: py - v * dh - baseY }
      }
      layout()
    }
    stage?.addEventListener('wheel', onWheel, { passive: false })
    const observer = stage ? new ResizeObserver(() => layout()) : null
    if (stage) observer?.observe(stage)
    window.addEventListener('resize', layout)
    return () => {
      dead = true
      observer?.disconnect()
      stage?.removeEventListener('wheel', onWheel)
      window.removeEventListener('resize', layout)
    }
  }, [src, under])

  const paintAll = (show = true) => {
    const canvas = canvasRef.current
    const pixels = srcRef.current
    const disp = dispRef.current
    const image = imageRef.current
    if (!canvas || !pixels || !disp || !image) return
    paintWarp(pixels, canvas.width, canvas.height, disp, image.data, 0, 0, canvas.width - 1, canvas.height - 1, protectRef.current)
    if (show) presentRef.current(0, 0, canvas.width - 1, canvas.height - 1)
  }

  const replay = (strokes: Dab[][], show = true) => {
    const canvas = canvasRef.current
    if (!canvas || !dispRef.current) return
    dispRef.current = new Float32Array(canvas.width * canvas.height * 2)
    for (const stroke of strokes) {
      for (const dab of stroke) {
        pushDisplacement(dispRef.current, canvas.width, canvas.height, dab.x, dab.y, dab.dx, dab.dy, dab.radius, dab.strength, protectRef.current)
      }
    }
    paintAll(show)
  }

  const showSpread = () => {
    const canvas = canvasRef.current
    if (!canvas) return
    presentRef.current(0, 0, canvas.width - 1, canvas.height - 1)
  }

  const drawOverlay = () => {
    const canvas = canvasRef.current
    const overlay = overlayRef.current
    if (!canvas || !overlay) return
    overlay.width = canvas.width
    overlay.height = canvas.height
    const ctx = overlay.getContext('2d')
    if (!ctx) return
    const image = ctx.createImageData(canvas.width, canvas.height)
    const pen = penRef.current
    if (pen) {
      for (let i = 0; i < pen.length; i++) {
        if (!pen[i]) continue
        const p = i * 4
        image.data[p] = 255
        image.data[p + 1] = 70
        image.data[p + 2] = 170
        image.data[p + 3] = 130
      }
    }
    ctx.putImageData(image, 0, 0)
    const live = penPointsRef.current
    if (!live || live.length < 2) return
    const curve = curvePoints(live, 3)
    ctx.beginPath()
    ctx.moveTo(curve[0].x, curve[0].y)
    for (const point of curve) ctx.lineTo(point.x, point.y)
    const start = curve[0]
    const end = curve[curve.length - 1]
    const radius = Math.max(4, sizeRef.current * Math.min(canvas.width, canvas.height) * 0.12)
    const closed = live.length > 6 && Math.hypot(end.x - start.x, end.y - start.y) < Math.max(28, radius * 2)
    if (closed) ctx.closePath()
    ctx.lineWidth = radius * 2
    ctx.strokeStyle = 'rgba(255, 70, 170, 0.95)'
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.stroke()
    if (closed) {
      ctx.fillStyle = 'rgba(255, 70, 170, 0.28)'
      ctx.fill()
    }
  }

  const applyPen = () => {
    const canvas = canvasRef.current
    const pen = penRef.current
    const has = pen?.some((value) => value === 1)
    protectRef.current = canvas && pen && has ? pinMask(pen, canvas.width, canvas.height, 2) : undefined
    drawOverlay()
    replay(strokesRef.current)
  }

  const ensurePen = () => {
    const canvas = canvasRef.current
    if (!canvas) return null
    if (!penRef.current || penRef.current.length !== canvas.width * canvas.height) {
      penRef.current = new Uint8Array(canvas.width * canvas.height)
    }
    return penRef.current
  }

  const hideBrush = () => {
    const brush = brushRef.current
    if (brush) brush.style.display = 'none'
  }

  const showBrush = (clientX: number, clientY: number) => {
    const stage = stageRef.current
    const canvas = canvasRef.current
    const brush = brushRef.current
    const frame = boxRef.current
    if (!stage || !canvas || !brush || frame.dw < 1) return
    const rect = stage.getBoundingClientRect()
    const workRadius = brushRadius(toolRef.current, sizeRef.current, canvas.width, canvas.height)
    const radius = workRadius * (frame.dw / canvas.width)
    brush.style.display = 'block'
    brush.style.left = `${clientX - rect.left}px`
    brush.style.top = `${clientY - rect.top}px`
    brush.style.width = `${radius * 2}px`
    brush.style.height = `${radius * 2}px`
    const held = toolRef.current === 'spread' ? spreadColorRef.current : null
    brush.style.borderColor =
      toolRef.current === 'paint' && paintColor
        ? paintColor
        : held
          ? `rgb(${held.r} ${held.g} ${held.b})`
          : ''
  }

  const workPoint = (e: React.PointerEvent) => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return null
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    }
  }

  const rebuildErase = () => {
    const canvas = canvasRef.current
    if (!canvas) return
    const mask = new Float32Array(canvas.width * canvas.height)
    for (const stroke of eraseStrokesRef.current) {
      for (const dab of stroke) {
        stampCoverage(mask, canvas.width, canvas.height, dab.x, dab.y, dab.radius, dab.feather, dab.sign)
      }
    }
    eraseRef.current = mask
  }

  const rebuildInk = () => {
    const canvas = canvasRef.current
    if (!canvas) return
    const layer = new Float32Array(canvas.width * canvas.height * 4)
    for (const stroke of inkStrokesRef.current) {
      for (const dab of stroke) {
        stampInk(
          layer,
          canvas.width,
          canvas.height,
          dab.x,
          dab.y,
          dab.radius,
          dab.feather,
          dab.wipe ? null : { r: dab.r, g: dab.g, b: dab.b },
        )
      }
    }
    inkRef.current = layer
  }

  const rebuildSpread = () => {
    const canvas = canvasRef.current
    const photo = imageRef.current
    if (!canvas || !photo) return
    const layer = new Float32Array(canvas.width * canvas.height * 4)
    for (const stroke of spreadStrokesRef.current) {
      for (const dab of stroke) {
        smudgeBrush(photo.data, layer, canvas.width, canvas.height, dab.x0, dab.y0, dab.x1, dab.y1, dab.radius, dab.feather, dab.strength)
      }
    }
    spreadRef.current = layer
  }

  const sampleAt = (x: number, y: number): Rgb | null => {
    const canvas = canvasRef.current
    const image = imageRef.current
    if (!canvas || !image) return null
    const w = canvas.width
    const h = canvas.height
    const px = Math.max(0, Math.min(w - 1, Math.round(x)))
    const py = Math.max(0, Math.min(h - 1, Math.round(y)))
    const i = (py * w + px) * 4
    const back = backRef.current
    const erase = eraseRef.current
    const disp = dispRef.current
    const mat = erase?.[py * w + px] ?? 0
    const di = (py * w + px) * 2
    const sourceHole = erase
      ? sampleMask(erase, w, h, px + (disp?.[di] ?? 0), py + (disp?.[di + 1] ?? 0))
      : 0
    const topA = (image.data[i + 3] / 255) * (back ? opacityRef.current : 1) * (1 - sourceHole)
    let r = back ? back[i] : 0
    let g = back ? back[i + 1] : 0
    let b = back ? back[i + 2] : 0
    let a = back ? 1 : 0
    if (mat > 0) {
      const keep = 1 - mat
      r = r * keep + 255 * mat
      g = g * keep + 75 * mat
      b = b * keep + 110 * mat
      a = back ? 1 : a * keep + mat
    }
    if (topA > 0) {
      const na = topA + a * (1 - topA)
      const inv = a * (1 - topA)
      r = (image.data[i] * topA + r * inv) / na
      g = (image.data[i + 1] * topA + g * inv) / na
      b = (image.data[i + 2] * topA + b * inv) / na
      a = na
    }
    const over = (layer: Float32Array | null) => {
      if (!layer) return
      const pa = layer[i + 3]
      if (pa <= 0) return
      const na = pa + a * (1 - pa)
      const inv = a * (1 - pa)
      r = (layer[i] * pa + r * inv) / na
      g = (layer[i + 1] * pa + g * inv) / na
      b = (layer[i + 2] * pa + b * inv) / na
      a = na
    }
    over(spreadRef.current)
    over(inkRef.current)
    if (a < 0.04) return null
    return { r, g, b }
  }

  const paintErase = (point: { x: number; y: number }) => {
    const canvas = canvasRef.current
    const mask = eraseRef.current
    const stroke = eraseDabRef.current
    const last = lastRef.current
    if (!canvas || !mask || !stroke || !last) return
    const radius = brushRadius(toolRef.current, sizeRef.current, canvas.width, canvas.height)
    const dab = {
      x: point.x,
      y: point.y,
      radius,
      feather: featherRef.current,
      sign: toolRef.current === 'restore' ? -1 : 1,
    }
    stroke.push(dab)
    stampCoverage(mask, canvas.width, canvas.height, dab.x, dab.y, dab.radius, dab.feather, dab.sign)
    const pad = Math.ceil(radius) + 2
    presentRef.current(
      Math.max(0, Math.floor(Math.min(last.x, point.x) - pad)),
      Math.max(0, Math.floor(Math.min(last.y, point.y) - pad)),
      Math.min(canvas.width - 1, Math.ceil(Math.max(last.x, point.x) + pad)),
      Math.min(canvas.height - 1, Math.ceil(Math.max(last.y, point.y) + pad)),
    )
    lastRef.current = point
  }

  const paintColorDab = (point: { x: number; y: number }) => {
    const canvas = canvasRef.current
    const layer = inkRef.current
    const stroke = inkDabRef.current
    const last = lastRef.current
    const wipe = toolRef.current === 'unpaint'
    const color = colorRef.current
    if (!canvas || !layer || !stroke || !last || (!wipe && !color)) return
    const radius = brushRadius(wipe ? 'unpaint' : 'paint', sizeRef.current, canvas.width, canvas.height)
    const dab: InkDab = {
      x: point.x,
      y: point.y,
      radius,
      feather: featherRef.current,
      r: color?.r ?? 0,
      g: color?.g ?? 0,
      b: color?.b ?? 0,
      wipe,
    }
    stroke.push(dab)
    stampInk(layer, canvas.width, canvas.height, dab.x, dab.y, dab.radius, dab.feather, wipe ? null : color)
    const pad = Math.ceil(radius) + 2
    presentRef.current(
      Math.max(0, Math.floor(Math.min(last.x, point.x) - pad)),
      Math.max(0, Math.floor(Math.min(last.y, point.y) - pad)),
      Math.min(canvas.width - 1, Math.ceil(Math.max(last.x, point.x) + pad)),
      Math.min(canvas.height - 1, Math.ceil(Math.max(last.y, point.y) + pad)),
    )
    lastRef.current = point
  }

  const paintSpread = (point: { x: number; y: number }) => {
    const canvas = canvasRef.current
    const layer = spreadRef.current
    const stroke = spreadDabRef.current
    const last = lastRef.current
    const photo = imageRef.current
    if (!canvas || !layer || !stroke || !last || !photo) return
    const radius = brushRadius('spread', sizeRef.current, canvas.width, canvas.height)
    const dx = point.x - last.x
    const dy = point.y - last.y
    const dist = Math.hypot(dx, dy)
    const step = Math.max(1, radius * 0.35)
    const n = Math.max(1, Math.round(dist / step) || 1)
    let x0 = last.x
    let y0 = last.y
    let minX = x0
    let minY = y0
    let maxX = point.x
    let maxY = point.y
    for (let i = 1; i <= n; i++) {
      const x1 = last.x + (dx * i) / n
      const y1 = last.y + (dy * i) / n
      const dab: SpreadDab = {
        x0,
        y0,
        x1,
        y1,
        radius,
        feather: featherRef.current,
        strength: strengthRef.current,
      }
      stroke.push(dab)
      smudgeBrush(photo.data, layer, canvas.width, canvas.height, x0, y0, x1, y1, radius, dab.feather, dab.strength)
      minX = Math.min(minX, x0, x1)
      minY = Math.min(minY, y0, y1)
      maxX = Math.max(maxX, x0, x1)
      maxY = Math.max(maxY, y0, y1)
      x0 = x1
      y0 = y1
    }
    const grabbed = sampleAt(x0, y0)
    if (grabbed) spreadColorRef.current = grabbed
    const pad = Math.ceil(radius) + 2
    presentRef.current(
      Math.max(0, Math.floor(minX - pad)),
      Math.max(0, Math.floor(minY - pad)),
      Math.min(canvas.width - 1, Math.ceil(maxX + pad)),
      Math.min(canvas.height - 1, Math.ceil(maxY + pad)),
    )
    lastRef.current = point
  }

  const pickColor = async () => {
    const Dropper = (window as unknown as { EyeDropper?: new () => { open: () => Promise<{ sRGBHex: string }> } }).EyeDropper
    if (!Dropper) {
      setAutoNote('This browser cannot sample a color from the desktop.')
      return
    }
    const ticket = ++pickTicket.current
    try {
      const { sRGBHex } = await new Dropper().open()
      if (ticket !== pickTicket.current) return
      colorRef.current = hexRgb(sRGBHex)
      setPaintColor(sRGBHex)
      setTool('paint')
      setAutoNote(null)
    } catch (err) {
      const name = err instanceof Error ? err.name : ''
      if (name && name !== 'AbortError') setAutoNote('This browser blocked the screen color picker.')
    }
  }

  return (
    <div className="extract-pop" onPointerDown={(e) => e.stopPropagation()}>
      <div className="extract-card" role="dialog" aria-label="Liquify" ref={cardRef}>
        <header>
          <div className="extract-head">
            <h2>Liquify</h2>
            <button type="button" className="extract-close" disabled={applying} onClick={onCancel} aria-label="Close">
              <X size={14} />
            </button>
          </div>
          <p>
            {under
              ? 'Image 1 is on top of image 2. Drag to push it. Lock Pen keeps a curve still. Eraser lays pink underneath, and Liquify covers that pink. Restore paints it back. Spread rubs a color open and drags that color along the stroke. Paint samples a screen color, then draws it. Paint Eraser rubs that color off. Drag the bottom-right corner to resize.'
              : 'Drag to push the photo. Lock Pen draws a curve. Eraser lays pink underneath, and Liquify covers that pink. Restore paints it back. Spread rubs a color open and drags that color along the stroke. Paint samples a screen color, then draws it. Paint Eraser rubs that color off. Scroll to zoom. Drag the bottom-right corner to resize.'}
          </p>
        </header>
        {loadError ? (
          <p className="extract-error" role="alert">
            {loadError}
          </p>
        ) : null}
        <div
          ref={stageRef}
          className="extract-stage"
          onPointerLeave={hideBrush}
        >
          <div
            className="liquify-view"
            style={
              box.dw
                ? { left: box.ox, top: box.oy, width: box.dw, height: box.dh }
                : undefined
            }
          >
          <canvas
            ref={canvasRef}
            className="liquify-canvas"
            role="img"
            aria-label="Liquify photo"
            onPointerDown={(e) => {
              if (e.button !== 0 || applying || !ready) return
              e.preventDefault()
              const point = workPoint(e)
              if (!point) return
              e.currentTarget.setPointerCapture(e.pointerId)
              const mode = toolRef.current
              if (mode === 'spread') {
                lastRef.current = point
                spreadDabRef.current = []
                paintSpread(point)
                showBrush(e.clientX, e.clientY)
                return
              }
              if (mode === 'paint' || mode === 'unpaint') {
                lastRef.current = point
                inkDabRef.current = []
                paintColorDab(point)
                showBrush(e.clientX, e.clientY)
                return
              }
              if (mode === 'erase' || mode === 'restore') {
                lastRef.current = point
                eraseDabRef.current = []
                paintErase(point)
                showBrush(e.clientX, e.clientY)
                return
              }
              if (mode !== 'push') {
                penPointsRef.current = [point]
                drawOverlay()
                showBrush(e.clientX, e.clientY)
                return
              }
              lastRef.current = point
              dabRef.current = []
              showBrush(e.clientX, e.clientY)
            }}
            onPointerMove={(e) => {
              showBrush(e.clientX, e.clientY)
              const mode = toolRef.current
              if (mode === 'paint' || mode === 'unpaint' || mode === 'erase' || mode === 'restore' || mode === 'spread') {
                const stroke =
                  mode === 'spread' ? spreadDabRef.current : mode === 'paint' || mode === 'unpaint' ? inkDabRef.current : eraseDabRef.current
                const last = lastRef.current
                const canvas = canvasRef.current
                if (!stroke || !last || !canvas) return
                const point = workPoint(e)
                if (!point) return
                const radius = brushRadius(mode, sizeRef.current, canvas.width, canvas.height)
                const gap = Math.max(0.35, radius * 0.3)
                if ((point.x - last.x) ** 2 + (point.y - last.y) ** 2 < gap * gap) return
                if (mode === 'spread') paintSpread(point)
                else if (mode === 'paint' || mode === 'unpaint') paintColorDab(point)
                else paintErase(point)
                return
              }
              if (mode !== 'push') {
                const pts = penPointsRef.current
                if (!pts) return
                const point = workPoint(e)
                if (!point) return
                const last = pts[pts.length - 1]
                if ((point.x - last.x) ** 2 + (point.y - last.y) ** 2 < 4) return
                pts.push(point)
                drawOverlay()
                return
              }
              const stroke = dabRef.current
              const last = lastRef.current
              const canvas = canvasRef.current
              const pixels = srcRef.current
              const disp = dispRef.current
              const image = imageRef.current
              const ctx = ctxRef.current
              if (!stroke || !last || !canvas || !pixels || !disp || !image || !ctx) return
              const point = workPoint(e)
              if (!point) return
              const dx = point.x - last.x
              const dy = point.y - last.y
              if (dx * dx + dy * dy < 0.4) return
              const radius = brushRadius('push', sizeRef.current, canvas.width, canvas.height)
              const dab = { x: point.x, y: point.y, dx, dy, radius, strength: strengthRef.current }
              stroke.push(dab)
              pushDisplacement(disp, canvas.width, canvas.height, dab.x, dab.y, dab.dx, dab.dy, dab.radius, dab.strength, protectRef.current)
              const pad = Math.ceil(radius) + 2
              const x0 = Math.max(0, Math.floor(Math.min(last.x, point.x) - pad))
              const y0 = Math.max(0, Math.floor(Math.min(last.y, point.y) - pad))
              const x1 = Math.min(canvas.width - 1, Math.ceil(Math.max(last.x, point.x) + pad))
              const y1 = Math.min(canvas.height - 1, Math.ceil(Math.max(last.y, point.y) + pad))
              paintWarp(pixels, canvas.width, canvas.height, disp, image.data, x0, y0, x1, y1, protectRef.current)
              presentRef.current(x0, y0, x1, y1)
              lastRef.current = point
            }}
            onPointerUp={() => {
              const mode = toolRef.current
              if (mode === 'spread') {
                const stroke = spreadDabRef.current
                spreadDabRef.current = null
                lastRef.current = null
                if (!stroke?.length) return
                spreadStrokesRef.current.push(stroke)
                histRef.current.push('spread')
                setSteps(histRef.current.length)
                return
              }
              if (mode === 'paint' || mode === 'unpaint') {
                const stroke = inkDabRef.current
                inkDabRef.current = null
                lastRef.current = null
                if (!stroke?.length) return
                inkStrokesRef.current.push(stroke)
                histRef.current.push('ink')
                setSteps(histRef.current.length)
                return
              }
              if (mode === 'erase' || mode === 'restore') {
                const stroke = eraseDabRef.current
                eraseDabRef.current = null
                lastRef.current = null
                if (!stroke?.length) return
                eraseStrokesRef.current.push(stroke)
                histRef.current.push(stroke[0].sign > 0 ? 'erase' : 'restore')
                setSteps(histRef.current.length)
                return
              }
              if (mode !== 'push') {
                const pts = penPointsRef.current
                penPointsRef.current = null
                const canvas = canvasRef.current
                if (!pts?.length || !canvas) {
                  drawOverlay()
                  return
                }
                const radius = Math.max(4, sizeRef.current * Math.min(canvas.width, canvas.height) * 0.12)
                const close = pts.length > 6 && Math.hypot(pts[pts.length - 1].x - pts[0].x, pts[pts.length - 1].y - pts[0].y) < Math.max(28, radius * 2)
                const pen = ensurePen()
                if (!pen) return
                paintLock(pen, canvas.width, canvas.height, pts, radius, close, 1)
                setPenOn(pen.some((value) => value === 1))
                setAutoNote(close ? 'Inside the curve is locked.' : 'The curve is locked. Close the line to fill the inside.')
                applyPen()
                return
              }
              const stroke = dabRef.current
              dabRef.current = null
              lastRef.current = null
              if (!stroke?.length) return
              strokesRef.current.push(stroke)
              histRef.current.push('warp')
              setSteps(histRef.current.length)
            }}
          />
          <canvas ref={overlayRef} className="liquify-overlay" />
          </div>
          <div ref={brushRef} className={`liquify-brush${tool === 'erase' ? ' erase' : ''}${tool === 'restore' ? ' restore' : ''}${tool === 'paint' ? ' paint' : ''}${tool === 'unpaint' ? ' unpaint' : ''}${tool === 'spread' ? ' spread' : ''}`} />
        </div>
        <div className="liquify-tools">
          <button
            type="button"
            className={tool === 'pen' ? 'seg-chip active' : 'seg-chip'}
            aria-pressed={tool === 'pen'}
            disabled={!ready || applying}
            onClick={() => setTool(tool === 'pen' ? 'push' : 'pen')}
          >
            Lock Pen
          </button>
          <button
            type="button"
            className="seg-chip"
            disabled={!penOn || applying}
            onClick={() => {
              const canvas = canvasRef.current
              if (canvas) penRef.current = new Uint8Array(canvas.width * canvas.height)
              setPenOn(false)
              setAutoNote('Pen lock cleared.')
              applyPen()
            }}
          >
            Clear Pen
          </button>
          <button
            type="button"
            className={tool === 'erase' ? 'seg-chip active' : 'seg-chip'}
            aria-pressed={tool === 'erase'}
            disabled={!ready || applying}
            onClick={() => setTool(tool === 'erase' ? 'push' : 'erase')}
          >
            Eraser
          </button>
          <button
            type="button"
            className={tool === 'restore' ? 'seg-chip active' : 'seg-chip'}
            aria-pressed={tool === 'restore'}
            disabled={!ready || applying}
            onClick={() => setTool(tool === 'restore' ? 'push' : 'restore')}
          >
            Restore
          </button>
          <button
            type="button"
            className={tool === 'paint' ? 'seg-chip active' : 'seg-chip'}
            aria-pressed={tool === 'paint'}
            disabled={!ready || applying}
            onClick={() => {
              if (tool === 'paint') {
                pickTicket.current += 1
                setTool('push')
                return
              }
              void pickColor()
            }}
          >
            Paint
            {paintColor && <span className="liquify-swatch" style={{ background: paintColor }} />}
          </button>
          <button
            type="button"
            className={tool === 'unpaint' ? 'seg-chip active' : 'seg-chip'}
            aria-pressed={tool === 'unpaint'}
            disabled={!ready || applying}
            onClick={() => setTool(tool === 'unpaint' ? 'push' : 'unpaint')}
          >
            Paint Eraser
          </button>
          <button
            type="button"
            className={tool === 'spread' ? 'seg-chip active' : 'seg-chip'}
            aria-pressed={tool === 'spread'}
            disabled={!ready || applying}
            onClick={() => setTool(tool === 'spread' ? 'push' : 'spread')}
          >
            Spread
          </button>
        </div>
        <div className="liquify-tools">
          <label>
            Size
            <input
              type="range"
              min={0.002}
              max={0.28}
              step={0.002}
              value={size}
              aria-label="Brush size"
              disabled={applying}
              onChange={(e) => setSize(Number(e.target.value))}
            />
          </label>
          {under && (
            <label>
              Image 1
              <input
                type="range"
                min={0.05}
                max={1}
                step={0.05}
                value={opacity}
                aria-label="Image 1 opacity"
                disabled={applying}
                onChange={(e) => {
                  const next = Number(e.target.value)
                  opacityRef.current = next
                  setOpacity(next)
                  const canvas = canvasRef.current
                  if (canvas) presentRef.current(0, 0, canvas.width - 1, canvas.height - 1)
                }}
              />
            </label>
          )}
          {(tool === 'erase' || tool === 'restore' || tool === 'paint' || tool === 'unpaint' || tool === 'spread') && (
            <label>
              Feather
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={feather}
                aria-label="Edge feather"
                disabled={applying}
                onChange={(e) => setFeather(Number(e.target.value))}
              />
            </label>
          )}
          <label>
            Strength
            <input
              type="range"
              min={0.25}
              max={1}
              step={0.05}
              value={strength}
              aria-label="Brush strength"
              disabled={applying}
              onChange={(e) => setStrength(Number(e.target.value))}
            />
          </label>
        </div>
        {autoNote && (
          <p className="liquify-note" role="status">
            {autoNote}
          </p>
        )}
        <div className="extract-actions">
          <button
            type="button"
            className="seg-chip"
            disabled={applying || steps === 0}
            onClick={() => {
              const kind = histRef.current.pop()
              if (!kind) return
              if (kind === 'warp') strokesRef.current.pop()
              else if (kind === 'ink') inkStrokesRef.current.pop()
              else if (kind === 'spread') spreadStrokesRef.current.pop()
              else eraseStrokesRef.current.pop()
              setSteps(histRef.current.length)
              rebuildErase()
              rebuildInk()
              replay(strokesRef.current, false)
              rebuildSpread()
              showSpread()
            }}
          >
            Undo
          </button>
          <button
            type="button"
            className="seg-chip"
            disabled={applying || steps === 0}
            onClick={() => {
              strokesRef.current = []
              eraseStrokesRef.current = []
              inkStrokesRef.current = []
              spreadStrokesRef.current = []
              histRef.current = []
              setSteps(0)
              setAutoNote(null)
              rebuildErase()
              rebuildInk()
              replay([], false)
              rebuildSpread()
              showSpread()
            }}
          >
            Reset
          </button>
          <button type="button" className="seg-chip" disabled={applying} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="prompt-submit"
            disabled={!ready || applying || steps === 0}
            onClick={() => {
              const full = fullRef.current
              const disp = dispRef.current
              const canvas = canvasRef.current
              if (!full || !disp || !canvas) return
              setApplying(true)
              window.setTimeout(() => {
                const out = document.createElement('canvas')
                out.width = full.w
                out.height = full.h
                const ctx = out.getContext('2d', { willReadFrequently: true })
                if (!ctx) {
                  setApplying(false)
                  return
                }
                ctx.drawImage(full.img, 0, 0, full.w, full.h)
                const image = ctx.getImageData(0, 0, full.w, full.h)
                const dest = new Uint8ClampedArray(image.data.length)
                paintWarpScaled(image.data, full.w, full.h, disp, canvas.width, canvas.height, dest, protectRef.current)
                const holes = eraseRef.current
                if (holes) applyErase(dest, full.w, full.h, holes, canvas.width, canvas.height, disp)
                const spread = spreadRef.current
                if (spread) applyInk(dest, full.w, full.h, spread, canvas.width, canvas.height)
                const ink = inkRef.current
                if (ink) applyInk(dest, full.w, full.h, ink, canvas.width, canvas.height)
                image.data.set(dest)
                ctx.putImageData(image, 0, 0)
                onApply(out.toDataURL('image/png'))
              }, 20)
            }}
          >
            {applying ? 'Applying…' : 'Apply'}
          </button>
        </div>
        <CardResizeHandle cardRef={cardRef} />
      </div>
    </div>
  )
}
