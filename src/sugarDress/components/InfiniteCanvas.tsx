import { readMainPictureRequest } from '../../shared/currentModel'
import { dressFetch } from '../lib/dressApi'
import { GalleryPanel } from './GalleryPanel'
import { FlowPanel, type FlowStepStatus } from './FlowPanel'
import {
  coupleSource,
  FLOW_PHOTO,
  perInputCount,
  planCounts,
  stepLabel,
  type DressFlow,
  type DressFlowStep,
  type ExtractClothesStep,
  type ExtractPersonStep,
} from '../lib/dressFlow'
import {
  pickVariants,
  poolIdsFor,
  POSE_IMAGE,
  poseVariant,
  promptDressVariant,
  variantRequest,
  type DressVariant,
  type OutfitPool,
} from '../lib/dressActions'
import {
  notifyGalleryChanged,
  saveGalleryCouple,
  saveGalleryImage,
  type DressModel,
  type GalleryImage,
} from '../lib/modelGallery'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  DEFAULT_CAMERA,
  cameraTransform,
  distance,
  midpoint,
  panBy,
  screenToWorld,
  zoomAt,
  zoomByFactor,
  type Camera,
  type Point,
} from '../lib/camera'
import type { CanvasItem, GenMeta, InteractionMode } from '../types'

function itemBlobSrcs(item: CanvasItem): string[] {
  const srcs = [item.src, ...(item.prior ?? [])]
  if (item.genMeta?.startSrc) srcs.push(item.genMeta.startSrc)
  if (item.genMeta?.refs) srcs.push(...item.genMeta.refs)
  return srcs
}

function revokeItemBlobs(item: CanvasItem, kept: CanvasItem[]) {
  const live = new Set<string>()
  for (const other of kept) {
    for (const src of itemBlobSrcs(other)) live.add(src)
  }
  for (const src of itemBlobSrcs(item)) {
    if (src.startsWith('blob:') && !live.has(src)) URL.revokeObjectURL(src)
  }
}
import { GenQueue, type GenTicket } from '../lib/genQueue'
import { toDataUri } from '../lib/imageData'
import type { ImageMode, PromptSubmitPayload } from '../lib/promptRefs'
import {
  clearOutgoing,
  edgeKey,
  parseEdgeKey,
  computeChainOrder,
  disconnectNodes,
  isLinked,
  linkChain,
  listChainEdges,
  nearestSide,
  portPoint,
  removeFromChain,
  CHAIN_PORT_GAP_PX,
  type ChainMap,
  type Side,
} from '../lib/laneChain'
import {
  buildExportPlan,
  exportImages,
  type ExportScope,
} from '../lib/exportImages'
import { LIBRARY_ADD_EVENT, noteLibraryLanded, readLibraryDrag } from './AssetPanel'
import { CanvasChrome } from './CanvasChrome'
import { CanvasImage } from './CanvasImage'
import { ChainOverlay } from './ChainOverlay'
import { Liquify } from './Liquify'
import { COSPLAY_THEMES, dressEditPrompt, flatLayPrompt, pickCosplay, pickNeonColors, videoClothesOnPrompt, videoClothesReferencePrompt, videoCosplayPrompt, videoGrokClothesPrompt, wornClothingPhoto } from '../lib/dressEdit'
import { addOutfit, outfitsFor } from '../lib/cosplayPool'
import { flattenOnWhite, isOpaque, loadImage } from '../lib/extractFrame'
import { useCrop916 } from './ExtractPopup'
import { RegenerateDialog } from './RegenerateDialog'
import {
  appendImageAssets,
  loadAssets,
  saveAssets,
  type Asset,
} from '../lib/assets'
import { loadCanvasSession, saveCanvasSession } from '../lib/canvasSession'
import { pushImageEdit, resetImageEdit, undoImageEdit } from '../lib/imageHistory'
import { buildRegenPrompt, promptFromCaption, rememberVideoPrompt } from '../lib/regenPrompt'
import {
  NO_ONSCREEN_TEXT,
  VIDEO_AUDIO_DEFAULT,
  imageProviderLabel,
  loadGenProvider,
  loadImageProvider,
  providerLabel,
  saveGenProvider,
  saveImageProvider,
  type GenProvider,
  type ImageProvider,
} from '../lib/genProvider'

function useGenProviderState(): [GenProvider, (provider: GenProvider) => void] {
  const [provider, setProvider] = useState<GenProvider>(() => loadGenProvider())
  useEffect(() => {
    saveGenProvider(provider)
  }, [provider])
  return [provider, setProvider]
}

function useImageProviderState(): [ImageProvider, (provider: ImageProvider) => void] {
  const [provider, setProvider] = useState<ImageProvider>(() => loadImageProvider())
  useEffect(() => {
    saveImageProvider(provider)
  }, [provider])
  return [provider, setProvider]
}

const GRID_BASE = 40
const ZOOM_STEP = 1.15
/** Flow results: one column per step, one row per result, in world pixels. */
const FLOW_COLUMN_GAP = 80
const FLOW_ROW_GAP = 40
/** A run goes back for missing images (failures, short look picks) until a pass makes nothing new. */
const FLOW_MAX_PASSES = 4
const FLOW_RETRY_DELAY_MS = 800

/** `parent` is the input this image was made from, the "before" of a Save couple step. */
type FlowResult = { src: string; itemId: string | null; parent?: { src: string; itemId: string | null } }

/** What a Flow run has made so far, so Resume only makes the missing images. */
type FlowRun = {
  modelId: string
  photos: FlowResult[]
  /** Results per step id, in canvas order. */
  results: Map<string, FlowResult[]>
  /** Images made per `${stepId}|${input item id}`. */
  made: Map<string, number>
  /** Failures per step id in the latest run or resume. */
  failed: Map<string, number>
  /** Latest failure message per step id, kept until the next run or resume. */
  errors?: Map<string, string>
  /** Settings each step last ran with (stepSignature), so an edited step runs again on Resume. */
  signatures?: Map<string, string>
  /** Input images removed after a step finished. They still count as made. */
  discarded: Set<string>
  columns: Map<string, { x: number; width: number; rowHeight: number }>
  nextColumnX: number
  top: number
}

/** What a step makes depends on everything but delete_inputs. */
function stepSignature(step: DressFlowStep): string {
  const { delete_inputs: _deleteInputs, ...rest } = step
  return JSON.stringify(rest)
}

/** Steps whose results were made with other settings or from another input step, or from such a step. */
function staleFlowSteps(run: FlowRun, flow: DressFlow): Set<string> {
  const stale = new Set<string>()
  for (const step of flow.steps) {
    const ran = run.signatures?.get(step.id)
    const inputs = step.from === FLOW_PHOTO ? run.photos : (run.results.get(step.from) ?? [])
    const otherInput = (run.results.get(step.id) ?? []).some((row) => {
      const source = step.action === 'save_couple' ? row : row.parent
      return source != null && !inputs.some((input) => sameFlowImage(input, source))
    })
    if ((ran != null && ran !== stepSignature(step)) || otherInput || stale.has(step.from)) stale.add(step.id)
  }
  return stale
}

const sameFlowImage = (row: FlowResult, ref: { src: string; itemId: string | null }) =>
  ref.itemId ? row.itemId === ref.itemId : row.src === ref.src

/** The row of step `stepId` (or the photo) that `row` was made from, following parents up the chain. */
function flowAncestor(run: FlowRun, row: FlowResult, stepId: string): FlowResult | undefined {
  const target = stepId === FLOW_PHOTO ? run.photos : (run.results.get(stepId) ?? [])
  const everyRow = [...run.photos, ...[...run.results.values()].flat()]
  let at: FlowResult | undefined = row
  for (let hop = 0; at?.parent && hop < 32; hop++) {
    const parent: { src: string; itemId: string | null } = at.parent
    const hit = target.find((item) => sameFlowImage(item, parent))
    if (hit) return hit
    at = everyRow.find((item) => sameFlowImage(item, parent))
  }
  return undefined
}

/** Canvas id of the first image a Save couple step pairs `row` with. */
function coupleFirstId(run: FlowRun, flow: DressFlow, step: DressFlowStep, row: FlowResult): string | null | undefined {
  if (step.action !== 'save_couple') return undefined
  return (flowAncestor(run, row, coupleSource(flow.steps, step)) ?? row.parent)?.itemId
}

/** Runs an Extract person / Extract clothes flow step on one image. Returns the cutout. */
async function extractFlowImage(step: ExtractPersonStep | ExtractClothesStep, src: string, signal: AbortSignal) {
  const data = await toDataUri(src)
  const body =
    step.action === 'extract_clothes'
      ? { src: data }
      : await loadImage(data).then((img) => ({
          src: data,
          x: 0,
          y: 0,
          w: img.naturalWidth,
          h: img.naturalHeight,
          method: step.engine ?? 'modnet',
        }))
  const res = await dressFetch(step.action === 'extract_clothes' ? '/extract-clothes' : '/extract-person', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const out = (await res.json()) as { src?: string; error?: string }
  if (!res.ok || !out.src) throw new Error(out.error || `${stepLabel(step)} failed`)
  return out.src
}

/** Layout size on the infinite canvas (world units ≈ CSS px at scale 1).
 * Keep this high enough that camera zoom doesn't upscale a tiny raster —
 * browsers paint `<img>` at layout size, then CSS `transform` scales that bitmap. */
function fitCanvasSize(w: number, h: number) {
  const maxEdge = 1400
  const ratio = Math.min(maxEdge / w, maxEdge / h, 1)
  return {
    width: Math.round(w * ratio),
    height: Math.round(h * ratio),
  }
}

function loadImageSize(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () =>
      resolve(fitCanvasSize(img.naturalWidth, img.naturalHeight))
    img.onerror = () => reject(new Error('Failed to load image'))
    img.src = src
  })
}

function isVideoFile(file: File): boolean {
  return file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(file.name)
}

function seekToZero(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= 1 && video.currentTime < 0.001) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      video.removeEventListener('seeked', finish)
      video.removeEventListener('loadedmetadata', arm)
      resolve()
    }
    const arm = () => {
      try {
        video.currentTime = 0
      } catch {
        finish()
      }
    }
    const timer = window.setTimeout(finish, 500)
    video.addEventListener('seeked', finish)
    if (video.readyState >= 1) arm()
    else video.addEventListener('loadedmetadata', arm)
  })
}

function playStackedVideosFromStart(fromId: string, toId: string) {
  const videos = [fromId, toId]
    .map((id) => document.querySelector(`[data-item-id="${CSS.escape(id)}"] video`))
    .filter((video): video is HTMLVideoElement => video instanceof HTMLVideoElement)
  for (const video of videos) video.pause()
  void Promise.all(videos.map(seekToZero)).then(() => {
    for (const video of videos) void video.play()
  })
}

function loadVideoSize(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    video.preload = 'metadata'
    video.muted = true
    video.playsInline = true
    video.onloadedmetadata = () => {
      const w = video.videoWidth || 1280
      const h = video.videoHeight || 720
      resolve(fitCanvasSize(w, h))
    }
    video.onerror = () => reject(new Error('Failed to load video'))
    video.src = src
  })
}

function genFetch(input: RequestInfo | URL, init?: RequestInit) {
  if (typeof input === 'string' && input.startsWith('/api/')) {
    return dressFetch(input.slice('/api'.length), init)
  }
  return fetch(input, init)
}

function jobStopped(err?: unknown, signal?: AbortSignal) {
  return signal?.aborted === true || (err instanceof Error && err.name === 'AbortError')
}

function flowGenerationFatal(status: number, message: string): Error {
  const err = new Error(message)
  ;(err as Error & { flowFatal?: boolean }).flowFatal = true
  ;(err as Error & { flowStatus?: number }).flowStatus = status
  return err
}

function isFlowFatalError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { flowFatal?: boolean }).flowFatal)
}

async function generateImage(body: Record<string, unknown>, signal: AbortSignal, failure: string): Promise<string> {
  const res = await genFetch('/api/generate-image', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const generated = (await res.json()) as { src?: string; error?: string; detail?: string }
  if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429 || res.status >= 500) {
    const detail = generated.error || generated.detail || failure
    throw flowGenerationFatal(res.status, detail)
  }
  if (!res.ok || !generated.src) throw new Error(generated.error || generated.detail || failure)
  return generated.src
}

/** Saved outfit photos the step can pick from, read from the browser outfit pool. */
async function loadPool(step: DressFlowStep): Promise<OutfitPool> {
  const ids = poolIdsFor(step)
  return Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await outfitsFor(id)] as const)))
}

/** Drop a wearer from a worn photo. A product shot is kept whole, so the collar and badges stay. */
async function clothingWithoutWearer(src: string, headwear = false): Promise<string> {
  const img = await loadImage(src)
  const sample = document.createElement('canvas')
  sample.width = 48
  sample.height = Math.max(1, Math.round((48 * img.height) / img.width))
  const ctx = sample.getContext('2d', { willReadFrequently: true })
  if (!ctx) return src
  ctx.drawImage(img, 0, 0, sample.width, sample.height)
  if (!wornClothingPhoto(ctx.getImageData(0, 0, sample.width, sample.height).data)) return src
  try {
    const res = await dressFetch('/extract-clothes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(headwear ? { src, headwear: true } : { src }),
    })
    if (!res.ok) return src
    const data = (await res.json()) as { src?: string }
    return data.src ? flattenOnWhite(data.src) : src
  } catch {
    return src
  }
}

function savedGalleryGroup(item: Pick<CanvasItem, 'galleryKind' | 'galleryTheme'>) {
  if (item.galleryKind !== 'bikini' && item.galleryKind !== 'cosplay') return undefined
  return { kind: item.galleryKind, theme: item.galleryTheme || '' }
}

export function InfiniteCanvas({
  model,
  modelLabel,
  onSwitchModel,
}: {
  model: DressModel
  modelLabel: string
  onSwitchModel: () => void
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const cameraRef = useRef<Camera>({ ...DEFAULT_CAMERA })
  const [scaleUi, setScaleUi] = useState(DEFAULT_CAMERA.scale)
  const [mode, setMode] = useState<InteractionMode>('select')
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [isPanning, setIsPanning] = useState(false)
  const [isDragOver, setIsDragOver] = useState(false)
  const [items, setItems] = useState<CanvasItem[]>([])
  const [galleryOpen, setGalleryOpen] = useState(false)
  const [flowOpen, setFlowOpen] = useState(false)
  const [flowProgress, setFlowProgress] = useState('')
  const [flowRunning, setFlowRunning] = useState(false)
  /** Bumped after each Flow image so the step statuses re-render. */
  const [flowTick, setFlowTick] = useState(0)
  const flowRunRef = useRef<FlowRun | null>(null)
  const [galleryNote, setGalleryNote] = useState('')
  const modelIdRef = useRef(model.id)
  modelIdRef.current = model.id
  const [assets, setAssets] = useState<Asset[]>([])
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [selectedEdgeFromId, setSelectedEdgeFromId] = useState<string | null>(
    null,
  )
  const [marquee, setMarquee] = useState<{
    x1: number
    y1: number
    x2: number
    y2: number
  } | null>(null)
  const [chainMap, setChainMap] = useState<ChainMap>({})
  const chainRef = useRef(chainMap)
  chainRef.current = chainMap
  const [jobReady, setJobReady] = useState(false)
  const jobReadyRef = useRef(false)
  const [frameLocks, setFrameLocks] = useState<Record<string, string>>({})
  const [liquifyPair, setLiquifyPair] = useState<{ fromId: string; toId: string } | null>(null)
  const [chainPreview, setChainPreview] = useState<{
    x1: number
    y1: number
    x2: number
    y2: number
    fromSide: Side
  } | null>(null)
  const [chainHoverId, setChainHoverId] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [generatingKind, setGeneratingKind] = useState<
    'image' | 'video' | 'make' | 'fps' | 'vcosplay' | 'prompt' | 'seedance' | 'background' | null
  >(null)
  const [backgroundNote, setBackgroundNote] = useState('Generating background…')
  const [makeNote, setMakeNote] = useState('Making motion with Grok Imagine 1.5…')
  const [cosplayNote, setCosplayNote] = useState('Dressing the video with Grok at 720p…')
  const [promptNote, setPromptNote] = useState('Editing this video with Grok at 720p…')
  const [generateError, setGenerateError] = useState<string | null>(null)
  const genQueue = useRef<GenQueue | null>(null)
  if (!genQueue.current) genQueue.current = new GenQueue()
  const [queue, setQueue] = useState<GenTicket[]>([])
  const [stopAt, setStopAt] = useState<{ id: string; top: number; left: number } | null>(null)
  genQueue.current.onChange = () => setQueue(genQueue.current?.tickets() ?? [])
  const enqueue = (label: string, run: (signal: AbortSignal) => Promise<void>) =>
    genQueue.current!.push(label, run)
  useEffect(() => {
    if (!stopAt) return
    if (!queue.some((job) => job.id === stopAt.id)) {
      setStopAt(null)
      return
    }
    const close = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Element && target.closest('.gen-queue, .gen-cube-pop')) return
      setStopAt(null)
    }
    window.addEventListener('pointerdown', close, true)
    return () => window.removeEventListener('pointerdown', close, true)
  }, [stopAt, queue])
  useEffect(() => {
    if (!generateError) return
    const timer = window.setTimeout(() => setGenerateError(null), 8000)
    return () => window.clearTimeout(timer)
  }, [generateError])
  const [exportBusy, setExportBusy] = useState(false)
  const [exportMessage, setExportMessage] = useState<string | null>(null)
  /** Item id whose regenerate dialog is open */
  const [regenId, setRegenId] = useState<string | null>(null)
  const [videoProvider] = useGenProviderState()
  const videoProviderRef = useRef(videoProvider)
  videoProviderRef.current = videoProvider
  const [imageProvider, setImageProvider] = useImageProviderState()
  const imageProviderRef = useRef(imageProvider)
  imageProviderRef.current = imageProvider
  const [imageMode, setImageMode] = useState<ImageMode>('720')
  const imageModeRef = useRef(imageMode)
  imageModeRef.current = imageMode
  const chainDrag = useRef<{ fromId: string; fromSide: Side } | null>(null)
  const chainListeners = useRef<{
    move: (e: PointerEvent) => void
    up: (e: PointerEvent) => void
  } | null>(null)
  const dragOrigins = useRef<Record<string, { x: number; y: number }>>({})
  const marqueeSession = useRef<{
    pointerId: number
    startX: number
    startY: number
    additive: boolean
  } | null>(null)
  const marqueeRef = useRef(marquee)
  marqueeRef.current = marquee
  const selectedIdsRef = useRef(selectedIds)
  selectedIdsRef.current = selectedIds
  const selectedEdgeRef = useRef(selectedEdgeFromId)
  selectedEdgeRef.current = selectedEdgeFromId
  const itemsRef = useRef(items)
  itemsRef.current = items

  const panSession = useRef<{
    pointerId: number
    lastX: number
    lastY: number
  } | null>(null)

  const pinchSession = useRef<{
    pointers: Map<number, Point>
    lastDistance: number
    lastMidpoint: Point
  } | null>(null)

  const zCounter = useRef(1)
  const quotaWarned = useRef(false)
  const persistRef = useRef<() => Promise<void>>(async () => {})
  persistRef.current = () => {
    if (!jobReadyRef.current) return Promise.resolve()
    return saveCanvasSession(modelIdRef.current, {
      items: itemsRef.current,
      chain: chainRef.current,
      camera: cameraRef.current,
      flow: flowRunRef.current,
    }).catch((err: unknown) => {
      const quota = err instanceof DOMException && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED')
      if (!quota || quotaWarned.current) return
      quotaWarned.current = true
      setGenerateError('This job is too large to keep in the browser. A refresh would lose the newest pictures.')
    })
  }

  useEffect(() => {
    let cancel = false
    jobReadyRef.current = false
    setJobReady(false)
    void loadCanvasSession(model.id)
      .then((session) => {
        if (cancel || !session) return
        if (!session.items.length && !session.flow) return
        setItems(session.items)
        setChainMap(session.chain)
        flowRunRef.current = session.flow
        cameraRef.current = session.camera
        setScaleUi(session.camera.scale)
        zCounter.current = session.items.reduce((max, item) => Math.max(max, item.zIndex), 1)
      })
      .catch(() => undefined)
      .finally(() => {
        if (cancel) return
        jobReadyRef.current = true
        setJobReady(true)
      })
    return () => {
      cancel = true
    }
  }, [model.id])

  useEffect(() => {
    if (!jobReady) return
    const timer = window.setTimeout(() => {
      void persistRef.current()
    }, 400)
    return () => window.clearTimeout(timer)
  }, [jobReady, items, chainMap, flowTick])

  useEffect(() => {
    if (!jobReady) return
    const flush = () => {
      void persistRef.current()
    }
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [jobReady])

  useEffect(() => {
    void loadAssets().then(setAssets)
  }, [])

  const updateAssets = useCallback((next: Asset[]) => {
    setAssets(next)
    void saveAssets(next).catch((err) =>
      console.error('Asset save failed', err),
    )
  }, [])

  useEffect(() => {
    const onLibraryAdd = (e: Event) => {
      const srcs = (e as CustomEvent<{ srcs?: string[] }>).detail?.srcs
      if (!srcs?.length) return
      setAssets((prev) => {
        const next = appendImageAssets(prev, srcs)
        if (next !== prev) {
          void saveAssets(next).catch((err) =>
            console.error('Asset save failed', err),
          )
        }
        return next
      })
    }
    window.addEventListener(LIBRARY_ADD_EVENT, onLibraryAdd)
    return () => window.removeEventListener(LIBRARY_ADD_EVENT, onLibraryAdd)
  }, [])

  const applyCamera = useCallback((next: Camera) => {
    const prevScale = cameraRef.current.scale
    cameraRef.current = next
    const world = worldRef.current
    const grid = gridRef.current
    if (world) {
      world.style.transform = cameraTransform(next)
    }
    if (grid) {
      const size = GRID_BASE * next.scale
      grid.style.backgroundSize = `${size}px ${size}px`
      grid.style.backgroundPosition = `${next.x}px ${next.y}px`
    }
    // Only re-render chrome when zoom changes — pan updates the DOM directly
    if (prevScale !== next.scale) {
      setScaleUi(next.scale)
    }
  }, [])

  const getViewportPoint = useCallback(
    (clientX: number, clientY: number): Point => {
      const el = viewportRef.current!
      const rect = el.getBoundingClientRect()
      return {
        x: clientX - rect.left + el.scrollLeft,
        y: clientY - rect.top + el.scrollTop,
      }
    },
    [],
  )

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const absorb = () => {
      const x = el.scrollLeft
      const y = el.scrollTop
      if (!x && !y) return
      el.scrollLeft = 0
      el.scrollTop = 0
      applyCamera(panBy(cameraRef.current, { x: -x, y: -y }))
    }
    absorb()
    el.addEventListener('scroll', absorb)
    return () => el.removeEventListener('scroll', absorb)
  }, [applyCamera])

  const getViewportCenter = useCallback((): Point => {
    const el = viewportRef.current
    if (!el) return { x: 0, y: 0 }
    return { x: el.clientWidth / 2, y: el.clientHeight / 2 }
  }, [])

  const getScale = useCallback(() => cameraRef.current.scale, [])

  const zoomToward = useCallback(
    (anchor: Point, factor: number) => {
      applyCamera(zoomByFactor(cameraRef.current, anchor, factor))
    },
    [applyCamera],
  )

  const resetView = useCallback(() => {
    applyCamera({ ...DEFAULT_CAMERA })
  }, [applyCamera])

  const flatLayRef = useRef<(src: string) => Promise<void>>(async () => {})
  const { ask: askCrop, popup: cropPopup } = useCrop916((src) => flatLayRef.current(src))

  const rememberStill = useCallback((
    src: string,
    prompt?: string,
    meta?: { kind?: 'bikini' | 'cosplay'; theme?: string },
  ) => {
    const id = modelIdRef.current
    if (!id) return
    void (async () => {
      try {
        const data = src.startsWith('data:') ? src : await toDataUri(src)
        const saved = await saveGalleryImage(id, data, prompt ?? '', {
          kind: meta?.kind,
          theme: meta?.theme,
        })
        notifyGalleryChanged(id)
        const place =
          saved.kind === 'bikini'
            ? 'bikini gallery'
            : saved.kind === 'cosplay'
              ? 'cosplay gallery'
              : 'gallery'
        setGalleryNote(saved.created ? `Saved to her ${place}` : `Already in her ${place}`)
      } catch {
        setGalleryNote('Could not save that still to her gallery')
      }
    })()
  }, [])

  /** Save two stills as one couple. `item` (when still on the canvas) supplies prompt and gallery group. */
  const saveCoupleStills = useCallback(
    async (
      first: { src: string; item?: CanvasItem },
      second: { src: string; item?: CanvasItem },
      third?: { src: string; item?: CanvasItem },
    ) => {
      const id = modelIdRef.current
      if (!id) throw new Error('No girl selected')
      const still = async ({ src, item }: { src: string; item?: CanvasItem }) => ({
        src: src.startsWith('data:') ? src : await toDataUri(src),
        prompt: item ? (item.genMeta?.mediaKind === 'image' ? item.genMeta.prompt : item.caption || '') : '',
        ...(item ? savedGalleryGroup(item) : undefined),
      })
      const saved = await saveGalleryCouple(
        id,
        await still(first),
        await still(second),
        third ? await still(third) : undefined,
      )
      notifyGalleryChanged(id)
      return saved
    },
    [],
  )

  const saveCouple = useCallback((first: CanvasItem, second: CanvasItem) => {
    if (first.kind === 'video' || second.kind === 'video') return
    void (async () => {
      try {
        const saved = await saveCoupleStills({ src: first.src, item: first }, { src: second.src, item: second })
        setGalleryNote(saved.created ? 'Saved the couple to her gallery' : 'That couple is already in her gallery')
      } catch (err) {
        setGalleryNote(`Could not save the couple: ${err instanceof Error ? err.message : err}`)
      }
    })()
  }, [saveCoupleStills])

  const addMediaFromSrc = useCallback(
    async (
      src: string,
      placement:
        | { kind: 'screen'; screen: Point }
        | { kind: 'world'; x: number; y: number },
      mediaKind: 'image' | 'video' = 'image',
      extra?: Partial<Pick<CanvasItem, 'caption' | 'genMeta' | 'opacity' | 'cutout' | 'galleryKind' | 'galleryTheme'>>,
      save?: { prompt?: string; kind?: 'bikini' | 'cosplay'; theme?: string },
    ): Promise<CanvasItem> => {
      const size =
        mediaKind === 'video'
          ? await loadVideoSize(src)
          : await loadImageSize(src)
      let x: number
      let y: number
      if (placement.kind === 'screen') {
        const world = screenToWorld(placement.screen, cameraRef.current)
        x = world.x - size.width / 2
        y = world.y - size.height / 2
      } else {
        x = placement.x
        y = placement.y
      }
      zCounter.current += 1
      const item: CanvasItem = {
        id: crypto.randomUUID(),
        src,
        kind: mediaKind,
        x,
        y,
        width: size.width,
        height: size.height,
        zIndex: zCounter.current,
        ...extra,
        ...(save?.kind ? { galleryKind: save.kind, galleryTheme: save.theme ?? '' } : {}),
      }
      setItems((prev) => [...prev, item])
      setSelectedIds([item.id])
      setSelectedEdgeFromId(null)
      if (mediaKind === 'image' && (save || extra?.genMeta?.mediaKind === 'image')) {
        rememberStill(
          src,
          save?.prompt ?? (extra?.genMeta?.mediaKind === 'image' ? extra.genMeta.prompt : undefined),
          save?.kind ? { kind: save.kind, theme: save.theme } : savedGalleryGroup(item),
        )
      }
      return item
    },
    [rememberStill],
  )

  const addImagesAtScreen = useCallback(
    async (files: FileList | File[], screen: Point) => {
      const list = Array.from(files).filter(
        (f) => f.type.startsWith('image/') || isVideoFile(f),
      )
      if (!list.length) return
      let placed = 0
      for (const file of list) {
        const at = { x: screen.x + placed * 28, y: screen.y + placed * 28 }
        if (isVideoFile(file)) {
          const src = URL.createObjectURL(file)
          try {
            await addMediaFromSrc(src, { kind: 'screen', screen: at }, 'video')
            placed += 1
          } catch {
            URL.revokeObjectURL(src)
          }
          continue
        }
        const blob = URL.createObjectURL(file)
        try {
          const raw = await toDataUri(blob)
          const cropped = await askCrop(raw)
          if (!cropped) continue
          await addMediaFromSrc(cropped, { kind: 'screen', screen: at })
          placed += 1
        } catch {
          /* unreadable file */
        } finally {
          URL.revokeObjectURL(blob)
        }
      }
    },
    [addMediaFromSrc, askCrop],
  )

  const generateFromPrompt = useCallback(
    (payload: PromptSubmitPayload) => enqueue('Generate', async (signal) => {
      setGenerating(true)
      setGeneratingKind(payload.mediaKind === 'video' ? 'video' : 'image')
      setGenerateError(null)
      try {
        const selectedSingle =
          selectedIds.length === 1
            ? items.find((item) => item.id === selectedIds[0]) ?? null
            : null
        const selectedImage =
          selectedSingle?.kind === 'video' ? null : selectedSingle

        let images = payload.images
        let prompt = payload.prompt

        if (images.length) {
          images = await Promise.all(images.map((src) => toDataUri(src)))
        } else if (selectedImage && payload.mediaKind === 'image') {
          images = [await toDataUri(selectedImage.src)]
        } else if (selectedImage && payload.mediaKind === 'video') {
          images = [await toDataUri(selectedImage.src)]
        }

        if (payload.mediaKind === 'video') {
          const startFrame = payload.startFrame
            ? await toDataUri(payload.startFrame)
            : images[0] ?? null

          const res = await genFetch('/api/generate-video', {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt,
              aspect_ratio: payload.aspectRatio,
              duration: payload.duration ?? 5,
              resolution: payload.resolution ?? '720p',
              provider: videoProviderRef.current,
              ...(startFrame ? { start_image: startFrame } : {}),
            }),
          })
          const data = (await res.json()) as {
            src?: string
            lastFrame?: string | null
            error?: string
            prompt?: string
          }
          if (!res.ok || !data.src) {
            throw new Error(data.error || 'Video generation failed')
          }
          const keptPrompt = data.prompt?.trim() || prompt
          rememberVideoPrompt(data.src, keptPrompt)
          const videoItem = await addMediaFromSrc(
            data.src,
            {
              kind: 'screen',
              screen: getViewportCenter(),
            },
            'video',
            {
              caption: `Video | ${keptPrompt}`,
              genMeta: {
                mediaKind: 'video',
                prompt: keptPrompt,
                startSrc: startFrame ?? undefined,
                aspect: payload.aspectRatio,
                duration: payload.duration ?? 5,
                resolution: payload.resolution ?? '720p',
              },
            },
          )
          // Place last-frame still to the right of the video
          if (data.lastFrame) {
            await addMediaFromSrc(
              data.lastFrame,
              {
                kind: 'world',
                x: videoItem.x + videoItem.width + 48,
                y: videoItem.y,
              },
              'image',
            )
          }
          return
        }

        const imageMode = imageModeRef.current
        const colorMatch = payload.colorMatch
          ? await toDataUri(payload.colorMatch)
          : undefined
        const bodyMatch = payload.bodyMatch
          ? await toDataUri(payload.bodyMatch)
          : undefined
        const clothAt = payload.clothingIndex
        if (clothAt != null && images[clothAt]) {
          images = images.slice()
          images[clothAt] = await clothingWithoutWearer(images[clothAt])
        }
        const sourceRefs = images.slice()
        const res = await genFetch('/api/generate-image', {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            images.length
              ? {
                  prompt,
                  images,
                  aspect_ratio: payload.aspectRatio,
                  image_mode: imageMode,
                  provider: imageProviderRef.current,
                  ...(colorMatch ? { color_match: colorMatch } : {}),
                  ...(bodyMatch ? { body_match: bodyMatch } : {}),
                  ...(payload.clothingIndex != null
                    ? { clothing_index: payload.clothingIndex, clothes: payload.poseIndex == null }
                    : {}),
                  ...(payload.poseIndex != null ? { pose_index: payload.poseIndex } : {}),
                }
              : {
                  prompt,
                  aspect_ratio: payload.aspectRatio,
                  image_mode: imageMode,
                  provider: imageProviderRef.current,
                  ...(colorMatch ? { color_match: colorMatch } : {}),
                  ...(bodyMatch ? { body_match: bodyMatch } : {}),
                  ...(payload.clothingIndex != null
                    ? { clothing_index: payload.clothingIndex, clothes: payload.poseIndex == null }
                    : {}),
                  ...(payload.poseIndex != null ? { pose_index: payload.poseIndex } : {}),
                },
          ),
        })
        const data = (await res.json()) as { src?: string; error?: string }
        if (!res.ok || !data.src) {
          throw new Error(data.error || 'Generation failed')
        }
        const placed = data.src

        const imageGenMeta = {
          genMeta: {
            mediaKind: 'image' as const,
            prompt,
            refs: sourceRefs.length ? sourceRefs : undefined,
            aspect: payload.aspectRatio,
            imageMode,
          },
        }
        if (selectedImage && payload.images.length === 0) {
          await addMediaFromSrc(
            placed,
            {
              kind: 'world',
              x: selectedImage.x + 36,
              y: selectedImage.y + 36,
            },
            'image',
            imageGenMeta,
          )
        } else {
          await addMediaFromSrc(
            placed,
            {
              kind: 'screen',
              screen: getViewportCenter(),
            },
            'image',
            imageGenMeta,
          )
        }
      } catch (err) {
        if (jobStopped(err, signal)) return
        setGenerateError(err instanceof Error ? err.message : 'Generation failed')
      } finally {
        setGenerating(false)
      }
    }),
    [addMediaFromSrc, getViewportCenter, items, selectedIds],
  )

  const handleWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      e.preventDefault()
      const anchor = getViewportPoint(e.clientX, e.clientY)

      // Pinch-zoom on trackpads reports ctrlKey; ⌘/Ctrl+wheel also zoom
      const isZoom = e.ctrlKey || e.metaKey
      if (isZoom) {
        const intensity = e.deltaMode === 1 ? 0.05 : 0.0022
        const factor = Math.exp(-e.deltaY * intensity)
        zoomToward(anchor, factor)
        return
      }

      applyCamera(
        panBy(cameraRef.current, {
          x: -e.deltaX,
          y: -e.deltaY,
        }),
      )
    },
    [applyCamera, getViewportPoint, zoomToward],
  )

  const panModeActive = mode === 'pan' || spaceHeld

  const beginPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return
    e.currentTarget.setPointerCapture(e.pointerId)
    panSession.current = {
      pointerId: e.pointerId,
      lastX: e.clientX,
      lastY: e.clientY,
    }
    setIsPanning(true)
  }

  const clearSelection = useCallback(() => {
    setSelectedIds([])
    setSelectedEdgeFromId(null)
  }, [])

  const beginMarquee = (
    e: ReactPointerEvent<HTMLDivElement>,
    additive: boolean,
  ) => {
    const pt = getViewportPoint(e.clientX, e.clientY)
    e.currentTarget.setPointerCapture(e.pointerId)
    marqueeSession.current = {
      pointerId: e.pointerId,
      startX: pt.x,
      startY: pt.y,
      additive,
    }
    setMarquee({ x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y })
    setSelectedEdgeFromId(null)
    if (!additive) setSelectedIds([])
  }

  const onViewportPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') {
      const pt = getViewportPoint(e.clientX, e.clientY)
      if (!pinchSession.current) {
        pinchSession.current = {
          pointers: new Map(),
          lastDistance: 0,
          lastMidpoint: pt,
        }
      }
      pinchSession.current.pointers.set(e.pointerId, pt)
      e.currentTarget.setPointerCapture(e.pointerId)

      if (pinchSession.current.pointers.size === 2) {
        const pts = [...pinchSession.current.pointers.values()]
        pinchSession.current.lastDistance = distance(pts[0], pts[1])
        pinchSession.current.lastMidpoint = midpoint(pts[0], pts[1])
        panSession.current = null
        marqueeSession.current = null
        setMarquee(null)
        setIsPanning(true)
      } else if (pinchSession.current.pointers.size === 1 && panModeActive) {
        beginPan(e)
      } else if (!panModeActive) {
        beginMarquee(e, false)
      }
      return
    }

    if (e.button === 1 || panModeActive) {
      e.preventDefault()
      beginPan(e)
      return
    }

    if (e.button === 0) {
      beginMarquee(e, e.shiftKey || e.metaKey || e.ctrlKey)
    }
  }

  const onViewportPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pinch = pinchSession.current
    if (pinch?.pointers.has(e.pointerId)) {
      pinch.pointers.set(e.pointerId, getViewportPoint(e.clientX, e.clientY))

      if (pinch.pointers.size >= 2) {
        const pts = [...pinch.pointers.values()]
        const mid = midpoint(pts[0], pts[1])
        const dist = distance(pts[0], pts[1])

        const panDelta = {
          x: mid.x - pinch.lastMidpoint.x,
          y: mid.y - pinch.lastMidpoint.y,
        }
        let cam = panBy(cameraRef.current, panDelta)

        if (pinch.lastDistance > 0) {
          const factor = dist / pinch.lastDistance
          cam = zoomAt(cam, mid, cam.scale * factor)
        }

        pinch.lastDistance = dist
        pinch.lastMidpoint = mid
        applyCamera(cam)
        return
      }
    }

    const box = marqueeSession.current
    if (box && box.pointerId === e.pointerId) {
      const pt = getViewportPoint(e.clientX, e.clientY)
      setMarquee({
        x1: box.startX,
        y1: box.startY,
        x2: pt.x,
        y2: pt.y,
      })
      return
    }

    const pan = panSession.current
    if (!pan || pan.pointerId !== e.pointerId) return
    const dx = e.clientX - pan.lastX
    const dy = e.clientY - pan.lastY
    pan.lastX = e.clientX
    pan.lastY = e.clientY
    applyCamera(panBy(cameraRef.current, { x: dx, y: dy }))
  }

  const finishMarquee = useCallback(() => {
    const session = marqueeSession.current
    const rect = marqueeRef.current
    marqueeSession.current = null
    setMarquee(null)
    if (!session || !rect) return

    const w = Math.abs(rect.x2 - rect.x1)
    const h = Math.abs(rect.y2 - rect.y1)
    if (w < 4 && h < 4) {
      if (!session.additive) clearSelection()
      return
    }

    const cam = cameraRef.current
    const left = Math.min(rect.x1, rect.x2)
    const right = Math.max(rect.x1, rect.x2)
    const top = Math.min(rect.y1, rect.y2)
    const bottom = Math.max(rect.y1, rect.y2)
    const tl = screenToWorld({ x: left, y: top }, cam)
    const br = screenToWorld({ x: right, y: bottom }, cam)
    const wx1 = Math.min(tl.x, br.x)
    const wx2 = Math.max(tl.x, br.x)
    const wy1 = Math.min(tl.y, br.y)
    const wy2 = Math.max(tl.y, br.y)

    const hit = itemsRef.current
      .filter(
        (item) =>
          item.x < wx2 &&
          item.x + item.width > wx1 &&
          item.y < wy2 &&
          item.y + item.height > wy1,
      )
      .map((item) => item.id)

    setSelectedEdgeFromId(null)
    setSelectedIds((prev) => {
      if (!session.additive) return hit
      const set = new Set(prev)
      hit.forEach((id) => set.add(id))
      return [...set]
    })
  }, [clearSelection])

  const endPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (marqueeSession.current?.pointerId === e.pointerId) {
      finishMarquee()
    }

    const pinch = pinchSession.current
    if (pinch?.pointers.has(e.pointerId)) {
      pinch.pointers.delete(e.pointerId)
      if (pinch.pointers.size < 2) {
        pinch.lastDistance = 0
        if (pinch.pointers.size === 0) {
          pinchSession.current = null
          setIsPanning(false)
        } else {
          const remaining = [...pinch.pointers.values()][0]
          pinch.lastMidpoint = remaining
        }
      }
    }

    if (panSession.current?.pointerId === e.pointerId) {
      panSession.current = null
      if (!pinchSession.current || pinchSession.current.pointers.size < 2) {
        setIsPanning(false)
      }
    }

    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
  }

  const onDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setIsDragOver(false)
    const screen = getViewportPoint(e.clientX, e.clientY)
    const dragged = readLibraryDrag()
    if (dragged) {
      noteLibraryLanded()
      if (dragged.kind === 'video') {
        await addMediaFromSrc(dragged.src, { kind: 'screen', screen }, dragged.kind)
        return
      }
      try {
        const cropped = await askCrop(await toDataUri(dragged.src))
        if (cropped) await addMediaFromSrc(cropped, { kind: 'screen', screen })
      } catch {
        setGenerateError('This image is not on the canvas')
      }
      return
    }
    await addImagesAtScreen(e.dataTransfer.files, screen)
  }

  const onItemMove = useCallback((_id: string, dx: number, dy: number) => {
    const origins = dragOrigins.current
    if (!Object.keys(origins).length) return
    setItems((prev) =>
      prev.map((item) => {
        const origin = origins[item.id]
        if (!origin) return item
        return { ...item, x: origin.x + dx, y: origin.y + dy }
      }),
    )
  }, [])

  const onItemDragEnd = useCallback(() => {
    dragOrigins.current = {}
  }, [])

  const onItemDragStart = useCallback((id: string) => {
    const selected = selectedIdsRef.current
    const moving = selected.includes(id) ? selected : [id]
    const origins: Record<string, { x: number; y: number }> = {}
    for (const item of itemsRef.current) {
      if (moving.includes(item.id)) {
        origins[item.id] = { x: item.x, y: item.y }
      }
    }
    dragOrigins.current = origins
  }, [])

  const onItemSelect = useCallback(
    (id: string, opts?: { additive?: boolean }) => {
      setSelectedEdgeFromId(null)
      setSelectedIds((prev) => {
        let next: string[]
        if (opts?.additive) {
          next = prev.includes(id)
            ? prev.filter((x) => x !== id)
            : [...prev, id]
        } else if (prev.includes(id)) {
          next = prev
        } else {
          next = [id]
        }
        selectedIdsRef.current = next
        return next
      })
      setItems((prev) => {
        const maxZ = prev.reduce((m, it) => Math.max(m, it.zIndex), 0)
        return prev.map((item) =>
          item.id === id ? { ...item, zIndex: maxZ + 1 } : item,
        )
      })
      zCounter.current += 1
    },
    [],
  )

  const onItemOpacity = useCallback((id: string, opacity: number) => {
    const next = Math.min(1, Math.max(0, opacity))
    setItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, opacity: next } : item)),
    )
  }, [])

  /** `bridgeMade` keeps sources linked to what the removed images made (flow steps that delete their inputs),
   * and keeps their blob URLs alive since a later Save couple step can still read them. */
  const deleteCanvasItems = useCallback((ids: string[], bridgeMade = false) => {
    const drop = new Set(ids)
    if (!drop.size) return
    setItems((prev) => {
      const removed = prev.filter((item) => drop.has(item.id))
      const kept = prev.filter((item) => !drop.has(item.id))
      if (!bridgeMade) for (const item of removed) revokeItemBlobs(item, kept)
      return kept
    })
    setChainMap((prev) => {
      let next = prev
      for (const id of drop) next = removeFromChain(next, id, bridgeMade)
      return next
    })
    setSelectedIds((current) => current.filter((id) => !drop.has(id)))
    setSelectedEdgeFromId((edge) => {
      if (!edge) return edge
      const parsed = parseEdgeKey(edge)
      if (!parsed) return drop.has(edge) ? null : edge
      return drop.has(parsed.fromId) || drop.has(parsed.toId) ? null : edge
    })
  }, [])

  const onItemDelete = useCallback((id: string) => {
    deleteCanvasItems([id])
  }, [deleteCanvasItems])

  const onSelectEdge = useCallback((fromId: string, toId: string) => {
    setSelectedIds([])
    setSelectedEdgeFromId(edgeKey(fromId, toId))
  }, [])

  const hitTestItem = useCallback(
    (clientX: number, clientY: number, excludeId?: string) => {
      const cam = cameraRef.current
      const world = screenToWorld(getViewportPoint(clientX, clientY), cam)
      // Include port halo so dropping on / near connection dots still hits.
      const pad =
        CHAIN_PORT_GAP_PX / Math.max(cam.scale, 0.001) +
        28 / Math.max(cam.scale, 0.001)

      const sorted = [...itemsRef.current].sort((a, b) => b.zIndex - a.zIndex)
      for (const item of sorted) {
        if (item.id === excludeId) continue
        if (
          world.x >= item.x - pad &&
          world.x <= item.x + item.width + pad &&
          world.y >= item.y - pad &&
          world.y <= item.y + item.height + pad
        ) {
          return item
        }
      }
      return null
    },
    [getViewportPoint],
  )

  const stopChainListeners = useCallback(() => {
    const listeners = chainListeners.current
    if (!listeners) return
    window.removeEventListener('pointermove', listeners.move)
    window.removeEventListener('pointerup', listeners.up)
    window.removeEventListener('pointercancel', listeners.up)
    chainListeners.current = null
  }, [])

  const onChainDragStart = useCallback(
    (id: string, side: Side, clientX: number, clientY: number) => {
      const item = itemsRef.current.find((it) => it.id === id)
      if (!item) return

      stopChainListeners()
      chainDrag.current = { fromId: id, fromSide: side }

      const updatePreview = (x: number, y: number) => {
        const session = chainDrag.current
        if (!session) return
        const from = itemsRef.current.find((it) => it.id === session.fromId)
        if (!from) return
        const gap = CHAIN_PORT_GAP_PX / Math.max(cameraRef.current.scale, 0.001)
        const origin = portPoint(from, session.fromSide, gap)
        const cursor = screenToWorld(
          getViewportPoint(x, y),
          cameraRef.current,
        )
        setChainPreview({
          x1: origin.x,
          y1: origin.y,
          x2: cursor.x,
          y2: cursor.y,
          fromSide: session.fromSide,
        })
        const hit = hitTestItem(x, y, session.fromId)
        setChainHoverId(hit?.id ?? null)
      }

      updatePreview(clientX, clientY)

      const onMove = (e: PointerEvent) => {
        e.preventDefault()
        updatePreview(e.clientX, e.clientY)
      }

      const onUp = (e: PointerEvent) => {
        stopChainListeners()
        const session = chainDrag.current
        chainDrag.current = null
        setChainPreview(null)
        setChainHoverId(null)
        if (!session) return

        // Only link on a valid hit — never clear existing edges on a miss
        // (that made failed drags look like the line “disappeared”).
        const hit = hitTestItem(e.clientX, e.clientY, session.fromId)
        if (!hit) return

        const gap = CHAIN_PORT_GAP_PX / Math.max(cameraRef.current.scale, 0.001)
        const cursor = screenToWorld(
          getViewportPoint(e.clientX, e.clientY),
          cameraRef.current,
        )
        const toSide = nearestSide(hit, cursor, gap)
        setChainMap((prev) =>
          linkChain(prev, session.fromId, hit.id, session.fromSide, toSide),
        )
        setSelectedIds([hit.id])
        selectedIdsRef.current = [hit.id]
        setSelectedEdgeFromId(null)
      }

      chainListeners.current = { move: onMove, up: onUp }
      window.addEventListener('pointermove', onMove, { passive: false })
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [getViewportPoint, hitTestItem, stopChainListeners],
  )

  useEffect(() => () => stopChainListeners(), [stopChainListeners])

  const onItemDisconnect = useCallback((id: string) => {
    setChainMap((prev) => disconnectNodes(prev, [id]))
    setSelectedEdgeFromId(null)
  }, [])

  const onDisconnectSelection = useCallback(() => {
    const ids = selectedIdsRef.current
    if (!ids.length) return
    setChainMap((prev) => disconnectNodes(prev, ids))
    setSelectedEdgeFromId(null)
  }, [])

  const chainOrder = computeChainOrder(
    chainMap,
    items.map((item) => item.id),
  )
  const chainEdges = listChainEdges(
    chainMap,
    items.map((item) => item.id),
  )

  const handleExport = useCallback(
    async (scope: ExportScope, upscale: boolean) => {
      setExportBusy(true)
      setExportMessage(null)
      try {
        // Snapshot selection at click time (refs stay fresh across async gaps).
        const ids = [...selectedIdsRef.current]
        let target = items
        if (scope === 'single') {
          if (ids.length !== 1) {
            throw new Error('Select exactly one image for single export')
          }
          target = items.filter((item) => item.id === ids[0])
        } else if (scope === 'selected') {
          if (!ids.length) {
            throw new Error('Select at least one image')
          }
          const idSet = new Set(ids)
          target = items.filter((item) => idSet.has(item.id))
        }

        if (!target.length) {
          throw new Error('No images to export')
        }

        const exportable = target.filter((item) => item.kind !== 'video')
        if (!exportable.length) {
          throw new Error('Selected items are videos — PNG export supports images only')
        }
        const plan = buildExportPlan(exportable, chainOrder)
        const result = await exportImages({ plan, upscale })
        setExportMessage(
          result.mode === 'folder'
            ? `Exported ${result.written} file${result.written === 1 ? '' : 's'} to folder${upscale ? ' (2×)' : ''}`
            : result.written === 1
              ? `Downloaded 1 file${upscale ? ' (2×)' : ''}`
              : `Downloaded zip with ${result.written} files${upscale ? ' (2×)' : ''}`,
        )
      } catch (err) {
        if (
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'ExportCancelledError')
        ) {
          setExportMessage(null)
        } else {
          setExportMessage(
            err instanceof Error ? err.message : 'Export failed',
          )
        }
      } finally {
        setExportBusy(false)
      }
    },
    [chainOrder, items],
  )

  /**
   * Re-run generation for an existing generated item in place: same spot,
   * new prompt/script (and optional change note), replacing src + caption.
   */
  const regenerateItem = useCallback(
    (
      id: string,
      edits: {
        prompt: string
        script?: string
        note?: string
        provider?: ImageProvider | GenProvider
      },
    ) => {
      const item = itemsRef.current.find((it) => it.id === id)
      if (!item) throw new Error('This item has no generation settings and cannot be regenerated')
      const meta: GenMeta | null =
        item.genMeta ??
        (() => {
          const prompt = promptFromCaption(item.caption)
          if (!prompt) return null
          return {
            mediaKind: (item.kind === 'video' ? 'video' : 'image') as
              | 'image'
              | 'video',
            prompt,
          }
        })()
      if (!meta) throw new Error('This item has no generation settings and cannot be regenerated')

      return enqueue('Regenerate', async (signal) => {
      setGenerating(true)
      setGenerateError(null)
      try {
        const basePrompt = edits.prompt.trim() || meta.prompt
        const withNote = buildRegenPrompt(meta.prompt, {
          prompt: edits.prompt,
          note: edits.note,
        })

        let newSrc: string
        if (meta.mediaKind === 'video') {
          const prompt = [
            edits.script
              ? `${withNote}\n\nSpoken line: "${edits.script}"`
              : withNote,
            NO_ONSCREEN_TEXT,
            VIDEO_AUDIO_DEFAULT,
          ].join('\n\n')
          const res = await genFetch('/api/generate-video', {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt,
              aspect_ratio: meta.aspect ?? '16:9',
              duration: meta.duration ?? 5,
              resolution: meta.resolution ?? '720p',
              provider: edits.provider ?? videoProviderRef.current,
              ...(meta.startSrc
                ? { start_image: await toDataUri(meta.startSrc) }
                : {}),
            }),
          })
          const data = (await res.json()) as { src?: string; error?: string }
          if (!res.ok || !data.src) {
            throw new Error(data.error || 'Video regenerate failed')
          }
          newSrc = data.src
        } else {
          const sourceRefs = meta.refs ?? []
          const prompt = withNote
          const images = sourceRefs
          const res = await genFetch('/api/generate-image', {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt,
              ...(images.length ? { images } : {}),
              aspect_ratio: '9:16',
              image_mode: imageModeRef.current,
              provider: imageProviderRef.current,
              regen: true,
            }),
          })
          const data = (await res.json()) as { src?: string; error?: string }
          if (!res.ok || !data.src) {
            throw new Error(data.error || 'Image regenerate failed')
          }
          newSrc = data.src
          rememberStill(newSrc, basePrompt, savedGalleryGroup(item))
        }

        const size =
          meta.mediaKind === 'video'
            ? await loadVideoSize(newSrc)
            : await loadImageSize(newSrc)

        const captionParts = [
          meta.mediaKind === 'video' ? `Video | ${basePrompt}` : null,
          edits.script ? `Voiceover | ${edits.script}` : null,
        ].filter(Boolean)

        setItems((prev) =>
          prev.map((it) =>
            it.id === id
              ? {
                  ...it,
                  src: newSrc,
                  width: size.width,
                  height: size.height,
                  caption: captionParts.length
                    ? captionParts.join('\n')
                    : it.caption,
                  genMeta: {
                    ...meta,
                    prompt: basePrompt,
                    script: edits.script || undefined,
                    ...(meta.mediaKind === 'image'
                      ? { imageMode: imageModeRef.current }
                      : {}),
                  },
                }
              : it,
          ),
        )
        setSelectedIds([id])
      } catch (err) {
        if (jobStopped(err, signal)) return
        setGenerateError(
          err instanceof Error ? err.message : 'Regeneration failed',
        )
        throw err
      } finally {
        setGenerating(false)
      }
      })
    },
    [],
  )

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable

      if (e.code === 'Space' && !e.repeat && !typing) {
        e.preventDefault()
        setSpaceHeld(true)
      }
      if (typing || target?.closest('dialog')) return

      if (e.key === 'Delete' || e.key === 'Backspace') {
        const edgeId = selectedEdgeRef.current
        if (edgeId) {
          e.preventDefault()
          const parsed = parseEdgeKey(edgeId)
          if (parsed) {
            setChainMap((prev) => clearOutgoing(prev, parsed.fromId, parsed.toId))
          }
          setSelectedEdgeFromId(null)
          return
        }
        const ids = selectedIdsRef.current
        if (ids.length) {
          e.preventDefault()
          const idSet = new Set(ids)
          setItems((prev) => {
            const gone = prev.filter((item) => idSet.has(item.id))
            const kept = prev.filter((item) => !idSet.has(item.id))
            for (const item of gone) revokeItemBlobs(item, kept)
            return kept
          })
          setChainMap((prev) => {
            let next = prev
            for (const id of ids) next = removeFromChain(next, id)
            return next
          })
          setSelectedIds([])
          return
        }
      }

      if (e.key === 'v' || e.key === 'V') setMode('select')
      if (e.key === 'h' || e.key === 'H') setMode('pan')
      if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault()
        zoomToward(getViewportCenter(), ZOOM_STEP)
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '-') {
        e.preventDefault()
        zoomToward(getViewportCenter(), 1 / ZOOM_STEP)
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '0') {
        e.preventDefault()
        resetView()
      }
      if (e.key === 'Escape') {
        clearSelection()
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceHeld(false)
    }
    window.addEventListener('keydown', onKeyDown, { passive: false })
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [clearSelection, getViewportCenter, resetView, zoomToward])

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable) return
      const files: File[] = []
      for (const item of e.clipboardData?.items ?? []) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (!file) continue
        if (file.type.startsWith('image/') || file.type.startsWith('video/') || isVideoFile(file)) files.push(file)
      }
      if (!files.length) return
      e.preventDefault()
      void addImagesAtScreen(files, getViewportCenter())
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [addImagesAtScreen, getViewportCenter])

  useEffect(() => {
    const prevent = (e: WheelEvent) => {
      if (e.ctrlKey) e.preventDefault()
    }
    document.addEventListener('wheel', prevent, { passive: false })
    return () => document.removeEventListener('wheel', prevent)
  }, [])

  useLayoutEffect(() => {
    // Re-assert camera on the DOM after React commits — avoid the JSX
    // `style={{ transform: DEFAULT }}` reset that wiped zoom/pan on re-render.
    const world = worldRef.current
    const grid = gridRef.current
    const cam = cameraRef.current
    if (world) world.style.transform = cameraTransform(cam)
    if (grid) {
      const size = GRID_BASE * cam.scale
      grid.style.backgroundSize = `${size}px ${size}px`
      grid.style.backgroundPosition = `${cam.x}px ${cam.y}px`
    }
  })

  const regenTarget = (() => {
    if (!regenId) return null
    const item = items.find((i) => i.id === regenId)
    if (!item) return null
    if (item.genMeta) return item
    const prompt = promptFromCaption(item.caption)
    if (!prompt) return null
    return {
      ...item,
      genMeta: {
        mediaKind: (item.kind === 'video' ? 'video' : 'image') as
          | 'image'
          | 'video',
        prompt,
      },
    }
  })()
  const selectedStill =
    selectedIds.length === 1
      ? items.find((item) => item.id === selectedIds[0] && item.kind !== 'video') ?? null
      : null

  const selectedImages = items.filter((item) => selectedIds.includes(item.id) && item.kind !== 'video')
  const mainPicture = model.mainPictureUrl?.trim() || ''
  /** The flow runs on every selected image, or on her main picture when none is selected. */
  const flowPhotos: { src: string; item: CanvasItem | null }[] = selectedImages.length
    ? selectedImages.map((item) => ({ src: item.src, item }))
    : mainPicture
      ? [{ src: mainPicture, item: items.find((item) => item.kind === 'image' && item.src === mainPicture) ?? null }]
      : []
  const flowSourceLabel = selectedImages.length > 1
    ? `${selectedImages.length} selected images`
    : selectedImages.length
      ? 'the selected photo'
      : mainPicture
        ? 'her main picture'
        : ''

  /** Images the last run still owes for this flow, or null when there is nothing to resume. */
  const flowLeft = (flow: DressFlow): number | null => {
    const run = flowRunRef.current
    if (!run || run.modelId !== model.id) return null
    const counts = planCounts(flow.steps, run.photos.filter(flowKept).length)
    const stale = staleFlowSteps(run, flow)
    let left = 0
    for (const step of flow.steps) {
      const have = stale.has(step.id) ? 0 : (run.results.get(step.id) ?? []).filter(flowKept).length
      left += Math.max(0, (counts.steps[step.id]?.total ?? 0) - have)
    }
    return left
  }

  /** Per step: images on the canvas, images planned, and failures in the latest run. */
  const flowStepStatus = (flow: DressFlow): Record<string, FlowStepStatus> | null => {
    const run = flowRunRef.current
    if (!run || run.modelId !== model.id) return null
    const counts = planCounts(flow.steps, run.photos.filter(flowKept).length)
    const stale = staleFlowSteps(run, flow)
    return Object.fromEntries(
      flow.steps.map((step) => [
        step.id,
        stale.has(step.id)
          ? { made: 0, total: counts.steps[step.id]?.total ?? 0, failed: 0 }
          : {
              made: (run.results.get(step.id) ?? []).filter(flowKept).length,
              total: counts.steps[step.id]?.total ?? 0,
              failed: run.failed.get(step.id) ?? 0,
              ...(run.errors?.get(step.id) ? { error: run.errors.get(step.id) } : {}),
            },
      ]),
    )
  }

  const flowAlive = (result: FlowResult) =>
    !result.itemId || itemsRef.current.some((item) => item.id === result.itemId)

  /** Still on the canvas, or removed on purpose after the step that used it finished. */
  const flowKept = (result: FlowResult) =>
    Boolean(result.itemId && flowRunRef.current?.discarded?.has(result.itemId)) || flowAlive(result)

  const flowInputs = (step: DressFlowStep) => {
    const run = flowRunRef.current
    if (!run) return []
    return step.from === FLOW_PHOTO ? run.photos : (run.results.get(step.from) ?? [])
  }

  /** Canvas images this finished step used, when no later unfinished step still needs them. */
  const deletableFlowInputs = (flow: DressFlow, step: DressFlowStep): string[] =>
    flowRunning ? [] : finishedFlowInputs(flow, step)

  const finishedFlowInputs = (flow: DressFlow, step: DressFlowStep): string[] => {
    const run = flowRunRef.current
    if (!run || run.modelId !== model.id || step.action === 'save_couple') return []
    if (!run.discarded) run.discarded = new Set()
    const index = flow.steps.findIndex((item) => item.id === step.id)
    if (index < 0) return []
    const counts = planCounts(flow.steps, run.photos.filter(flowKept).length)
    const stepDone = (item: DressFlowStep) => {
      const total = counts.steps[item.id]?.total ?? 0
      const made = (run.results.get(item.id) ?? []).filter(flowKept).length
      return total > 0 && made >= total
    }
    if (!stepDone(step)) return []
    const ids: string[] = []
    const seen = new Set<string>()
    for (const input of flowInputs(step)) {
      const id = input.itemId
      if (!id || seen.has(id) || run.discarded.has(id)) continue
      if (!itemsRef.current.some((item) => item.id === id)) continue
      const stillNeeded = flow.steps.slice(index + 1).some((later) => {
        if (stepDone(later)) return false
        if (later.action === 'save_couple' && coupleSource(flow.steps, later) === step.from) return true
        return flowInputs(later).some((row) => row.itemId === id || coupleFirstId(run, flow, later, row) === id)
      })
      if (stillNeeded) continue
      seen.add(id)
      ids.push(id)
    }
    return ids
  }

  const deleteFlowInputs = (flow: DressFlow, step: DressFlowStep) => {
    const run = flowRunRef.current
    const ids = deletableFlowInputs(flow, step)
    if (!run || !ids.length) return
    for (const id of ids) run.discarded.add(id)
    deleteCanvasItems(ids, true)
    setFlowTick((tick) => tick + 1)
  }

  /** Steps marked delete_inputs drop their inputs as soon as they (and any later step using them) are done. */
  const autoDeleteFlowInputs = (flow: DressFlow) => {
    const run = flowRunRef.current
    if (!run) return
    const ids = new Set<string>()
    for (const step of flow.steps) {
      if (!step.delete_inputs) continue
      for (const id of finishedFlowInputs(flow, step)) ids.add(id)
    }
    if (!ids.size) return
    for (const id of ids) run.discarded.add(id)
    deleteCanvasItems([...ids], true)
    setFlowTick((tick) => tick + 1)
  }

  const runChainFlow = (flow: DressFlow, resume = false) => {
    let run = resume ? flowRunRef.current : null
    if (!run || run.modelId !== model.id) {
      if (!flowPhotos.length) return
      const placed = flowPhotos.flatMap((photo) => (photo.item ? [photo.item] : []))
      const center = screenToWorld(getViewportCenter(), cameraRef.current)
      run = {
        modelId: model.id,
        photos: flowPhotos.map((photo) => ({ src: photo.src, itemId: photo.item?.id ?? null })),
        results: new Map(),
        made: new Map(),
        failed: new Map(),
        discarded: new Set(),
        columns: new Map(),
        nextColumnX: placed.length
          ? Math.max(...placed.map((item) => item.x + item.width)) + FLOW_COLUMN_GAP
          : center.x,
        top: placed.length ? Math.min(...placed.map((item) => item.y)) : center.y,
      }
    }
    const state = run
    for (const id of staleFlowSteps(state, flow)) {
      state.results.delete(id)
      state.columns.delete(id)
      for (const key of [...state.made.keys()]) if (key.startsWith(`${id}|`)) state.made.delete(key)
    }
    state.signatures = new Map(flow.steps.map((step) => [step.id, stepSignature(step)]))
    state.failed.clear()
    state.errors = new Map()
    const noteFailure = (stepId: string, count: number, message: string) => {
      state.failed.set(stepId, (state.failed.get(stepId) ?? 0) + count)
      state.errors?.set(stepId, message)
      setFlowTick((tick) => tick + 1)
      setGenerateError(message)
    }
    flowRunRef.current = state
    setFlowTick((tick) => tick + 1)
    const total = flowLeft(flow) ?? 0
    setFlowRunning(true)
    void enqueue('Flow', async (signal) => {
      let done = 0
      let failed = 0
      let couples = 0
      setGenerating(true)
      setGenerateError(null)
      try {
        let fatalFlowError: Error | null = null
        for (let pass = 0; pass < FLOW_MAX_PASSES; pass++) {
          if (pass > 0) await new Promise((resolve) => window.setTimeout(resolve, FLOW_RETRY_DELAY_MS))
          const before = done + couples
          const passTotal = flowLeft(flow) ?? 0
          if (!passTotal) break
          let passCount = 0
          for (const [index, step] of flow.steps.entries()) {
            const made = state.results.get(step.id) ?? []
            state.results.set(step.id, made)
            const inputs = (step.from === FLOW_PHOTO ? state.photos : (state.results.get(step.from) ?? [])).filter(flowAlive)
            if (step.action === 'save_couple') {
              for (const [row, input] of inputs.entries()) {
                const key = `${step.id}|${input.itemId ?? FLOW_PHOTO}`
                if ((state.made.get(key) ?? 0) > 0) continue
                if (signal.aborted) return
                setFlowProgress(`Step ${index + 1}/${flow.steps.length} Save couple, ${row + 1} of ${inputs.length}`)
                try {
                  const find = (id: string | null) => (id ? itemsRef.current.find((item) => item.id === id) : undefined)
                  const linkedFrom = Object.entries(chainRef.current).find(([, links]) =>
                    links.some((link) => link.toId === input.itemId && link.kind === 'made'),
                  )?.[0]
                  const linkedItem = find(linkedFrom ?? null)
                  const parent =
                    flowAncestor(state, input, coupleSource(flow.steps, step)) ??
                    (step.pair_with
                      ? undefined
                      : (input.parent ?? (linkedItem ? { src: linkedItem.src, itemId: linkedItem.id } : undefined)))
                  if (!parent) throw new Error('This image has no "before" picture to pair with')
                  const middle = step.middle ? flowAncestor(state, input, step.middle) : undefined
                  if (step.middle && !middle) throw new Error('This image has no middle picture to save with')
                  const last = { src: input.src, item: find(input.itemId) }
                  await (middle
                    ? saveCoupleStills(
                        { src: parent.src, item: find(parent.itemId) },
                        { src: middle.src, item: find(middle.itemId) },
                        last,
                      )
                    : saveCoupleStills({ src: parent.src, item: find(parent.itemId) }, last))
                  made.push({ src: input.src, itemId: input.itemId })
                  state.made.set(key, 1)
                  couples += 1
                  setFlowTick((tick) => tick + 1)
                } catch (err) {
                  if (jobStopped(err, signal)) return
                  failed += 1
                  noteFailure(step.id, 1, `Save couple failed: ${err instanceof Error ? err.message : err}`)
                }
              }
              autoDeleteFlowInputs(flow)
              continue
            }
            let column = state.columns.get(step.id)
            if (!column) {
              column = { x: state.nextColumnX, width: 0, rowHeight: 0 }
              state.columns.set(step.id, column)
            }
            const pool = await loadPool(step)
            for (const input of inputs) {
              const key = `${step.id}|${input.itemId ?? FLOW_PHOTO}`
              const need = perInputCount(step) - (state.made.get(key) ?? 0)
              if (need <= 0) continue
              const progress = () => {
                passCount += 1
                setFlowProgress(
                  pass === 0
                    ? `Step ${index + 1}/${flow.steps.length} ${stepLabel(step)}, ${done + failed + 1} of ${total} images`
                    : `Retrying missing images: step ${index + 1}/${flow.steps.length} ${stepLabel(step)}, ${passCount} of ${passTotal}`,
                )
              }
              const place = async (src: string, extra?: { cutout: true }, save?: DressVariant['save']) => {
                const rowY = state.top + made.length * (column.rowHeight + FLOW_ROW_GAP)
                const item = await addMediaFromSrc(src, { kind: 'world', x: column.x, y: rowY }, 'image', extra, save)
                if (!itemsRef.current.some((row) => row.id === item.id)) itemsRef.current = [...itemsRef.current, item]
                column.width = Math.max(column.width, item.width)
                column.rowHeight = Math.max(column.rowHeight, item.height)
                state.nextColumnX = Math.max(state.nextColumnX, column.x + column.width + FLOW_COLUMN_GAP)
                const fromId = input.itemId
                if (fromId) setChainMap((prev) => linkChain(prev, fromId, item.id, 'right', 'left', 'made'))
                made.push({ src, itemId: item.id, parent: { src: input.src, itemId: input.itemId } })
                state.made.set(key, (state.made.get(key) ?? 0) + 1)
                done += 1
                setFlowTick((tick) => tick + 1)
              }
              const lost = (err: unknown) => {
                if (isFlowFatalError(err)) {
                  fatalFlowError = err instanceof Error ? err : new Error(String(err))
                  return
                }
                failed += 1
                noteFailure(step.id, 1, err instanceof Error ? err.message : `${stepLabel(step)} failed`)
              }
              if (step.action === 'extract_person' || step.action === 'extract_clothes') {
                if (signal.aborted) return
                progress()
                try {
                  await place(await extractFlowImage(step, input.src, signal), { cutout: true })
                } catch (err) {
                  if (jobStopped(err, signal)) return
                  if (isFlowFatalError(err)) {
                    fatalFlowError = err instanceof Error ? err : new Error(String(err))
                    break
                  }
                  lost(err)
                }
                if (fatalFlowError) break
                continue
              }
              let flat: string
              let scene: boolean
              let second: string | undefined
              try {
                flat = await flattenOnWhite(await toDataUri(input.src))
                scene = await isOpaque(input.src)
                second = step.action === 'pose' ? await toDataUri(POSE_IMAGE) : undefined
              } catch (err) {
                if (jobStopped(err, signal)) return
                failed += need
                noteFailure(step.id, need, `Could not read an input image: ${err instanceof Error ? err.message : err}`)
                continue
              }
              const donePackageThemes =
                step.action === 'cosplay' && step.theme === 'package'
                  ? made
                      .filter((row) => row.parent && sameFlowImage(row.parent, input))
                      .map((row) => itemsRef.current.find((item) => item.id === row.itemId)?.galleryTheme ?? '')
                      .filter((theme) => theme.length > 0)
                  : []
              for (const look of pickVariants(step, need, pool, donePackageThemes)) {
                if (signal.aborted) return
                progress()
                try {
                  const src = await generateImage(
                    variantRequest(look, {
                      flat,
                      second: look.reference ? await toDataUri(look.reference) : second,
                      scene,
                      imageMode: imageModeRef.current,
                      provider: imageProviderRef.current,
                    }),
                    signal,
                    `${stepLabel(step)} failed`,
                  )
                  await place(src, undefined, look.save)
                } catch (err) {
                  if (jobStopped(err, signal)) return
                  if (isFlowFatalError(err)) {
                    fatalFlowError = err instanceof Error ? err : new Error(String(err))
                    break
                  }
                  lost(err)
                }
                if (fatalFlowError) break
              }
              if (fatalFlowError) break
            }
            autoDeleteFlowInputs(flow)
            if (fatalFlowError) break
          }
          if (fatalFlowError) break
          if (done + couples === before) break
        }
        if (fatalFlowError) setGenerateError(fatalFlowError.message)
      } finally {
        autoDeleteFlowInputs(flow)
        setGenerating(false)
        setFlowRunning(false)
        const left = flowLeft(flow) ?? 0
        const resumeNote = left
          ? signal.aborted
            ? ` ${left} left: press Resume to make only those.`
            : ` ${left} still missing after retrying (see the error above). Press Resume to try again.`
          : ''
        const coupleNote = couples ? `, ${couples} couple${couples === 1 ? '' : 's'} saved` : ''
        setFlowProgress(
          signal.aborted
            ? `Stopped after ${done} image${done === 1 ? '' : 's'}${coupleNote}.${resumeNote}`
            : `Done: ${done} made${coupleNote}${failed ? `, ${failed} failed` : ''}.${resumeNote}`,
        )
      }
    }).catch((err) => {
      setFlowRunning(false)
      if (!jobStopped(err)) setGenerateError(`Flow stopped: ${err instanceof Error ? err.message : err}`)
    })
  }

  const saveSelectedStill = () => {
    if (!selectedStill) return
    const prompt =
      selectedStill.genMeta?.mediaKind === 'image'
        ? selectedStill.genMeta.prompt
        : selectedStill.caption || 'Saved from canvas'
    rememberStill(selectedStill.src, prompt, savedGalleryGroup(selectedStill))
  }

  const placeGalleryStill = async (image: GalleryImage) => {
    const placed = await addMediaFromSrc(image.url, { kind: 'screen', screen: getViewportCenter() })
    if (image.kind === 'bikini' || image.kind === 'cosplay') {
      setItems((prev) =>
        prev.map((item) =>
          item.id === placed.id
            ? { ...item, galleryKind: image.kind, galleryTheme: image.theme }
            : item,
        ),
      )
    }
  }

  const generatedItems = items
    .filter((i) => i.genMeta || promptFromCaption(i.caption))
    .map((i) => ({ id: i.id, src: i.src, kind: i.kind ?? ('image' as const) }))

  const onPickGenerated = useCallback((id: string) => {
    const item = itemsRef.current.find((i) => i.id === id)
    if (!item) return
    setSelectedIds([id])
    setSelectedEdgeFromId(null)
  }, [])

  const placeLiquifyCopy = (sourceId: string, src: string) => {
    const id = crypto.randomUUID()
    setItems((prev) => {
      const source = prev.find((item) => item.id === sourceId)
      if (!source) return prev
      zCounter.current += 1
      return [
        ...prev,
        {
          id,
          ...pushImageEdit(
            { src: source.src, prior: source.prior, width: source.width, height: source.height },
            src,
          ),
          kind: 'image' as const,
          x: source.x + source.width + 28,
          y: source.y,
          width: source.width,
          height: source.height,
          zIndex: zCounter.current,
        },
      ]
    })
    setSelectedIds([id])
    setSelectedEdgeFromId(null)
  }

  const placeAtCenter = async (
    src: string,
    save?: { prompt?: string; kind?: 'bikini' | 'cosplay'; theme?: string },
  ) => {
    return addMediaFromSrc(
      src,
      { kind: 'screen', screen: getViewportCenter() },
      'image',
      undefined,
      save ?? { prompt: 'Generated' },
    )
  }

  const sentMainPictureFor = useRef('')
  useEffect(() => {
    if (!readMainPictureRequest()) return
    const src = model.mainPictureUrl?.trim()
    if (!src) return
    const key = `${model.id}:${src}`
    if (sentMainPictureFor.current === key) return
    if (itemsRef.current.some((item) => item.src === src)) {
      sentMainPictureFor.current = key
      return
    }
    sentMainPictureFor.current = key
    void addMediaFromSrc(src, { kind: 'screen', screen: getViewportCenter() }).catch(() => {
      if (sentMainPictureFor.current === key) sentMainPictureFor.current = ''
    })
  }, [model.id, model.mainPictureUrl, addMediaFromSrc, getViewportCenter])

  /** Wipe the canvas and the flow run, then put her main picture back in the middle. */
  const restartCanvas = () => {
    if (flowRunning) return
    deleteCanvasItems(itemsRef.current.map((item) => item.id))
    itemsRef.current = []
    flowRunRef.current = null
    setFlowProgress('')
    setGenerateError(null)
    setFlowTick((tick) => tick + 1)
    resetView()
    const src = model.mainPictureUrl?.trim()
    if (!src) return
    sentMainPictureFor.current = `${model.id}:${src}`
    void addMediaFromSrc(src, { kind: 'screen', screen: getViewportCenter() }).catch((err) => {
      setGenerateError(`Could not bring back her main picture: ${err instanceof Error ? err.message : err}`)
    })
  }

  const runBackground = (prompt: string, seed?: number) => {
    if (!prompt.trim()) return
    void enqueue('Background', async (signal) => {
      setGenerating(true)
      setGeneratingKind('background')
      setBackgroundNote('Generating background with FLUX…')
      setGenerateError(null)
      try {
        const res = await genFetch('/api/generate-image', {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt,
            aspect_ratio: '9:16',
            image_mode: imageModeRef.current,
            provider: imageProviderRef.current,
            ...(seed != null ? { seed } : {}),
          }),
        })
        const generated = (await res.json()) as { src?: string; error?: string }
        if (!res.ok || !generated.src) throw new Error(generated.error || 'Background failed')
        await placeAtCenter(generated.src)
      } catch (err) {
        if (jobStopped(err, signal)) return
        const message = err instanceof Error ? err.message : 'Background failed'
        setGenerateError(message)
        throw err
      } finally {
        setGenerating(false)
        setGeneratingKind(null)
      }
    })
  }

  const runAutoBikini = async (personSrc: string, count: 1 | 3 | 5, kind: 'bikini' | 'lingerie' = 'bikini', color?: string) =>
    enqueue(kind === 'lingerie' ? `Lingerie ${count}` : `Bikini ${count}`, async (signal) => {
    const step: DressFlowStep = { id: 'menu', from: FLOW_PHOTO, action: 'auto_bikini', kind, count, ...(color ? { color } : {}) }
    const looks = pickVariants(step, count, await loadPool(step))
    if (!looks[0]) return
    setGenerating(true)
    setGenerateError(null)
    try {
      const flat = await flattenOnWhite(await toDataUri(personSrc))
      for (let i = 0; i < looks.length; i++) {
        const look = looks[i]
        const src = await generateImage(
          variantRequest(look, {
            flat,
            second: look.reference ? await toDataUri(look.reference) : undefined,
            scene: false,
            imageMode: imageModeRef.current,
            provider: imageProviderRef.current,
          }),
          signal,
          'Auto bikini failed',
        )
        const center = getViewportCenter()
        await addMediaFromSrc(
          src,
          {
            kind: 'screen',
            screen: { x: center.x + i * 36, y: center.y + i * 28 },
          },
          'image',
          undefined,
          look.save,
        )
      }
    } catch (err) {
      if (jobStopped(err, signal)) return
      const message = err instanceof Error ? err.message : 'Auto bikini failed'
      setGenerateError(message)
      throw err
    } finally {
      setGenerating(false)
    }
    })

  const runCosplay = async (personSrc: string, themeId: string, count: 1 | 2 | 3, neon = false) =>
    enqueue(themeId === 'package' ? 'Package' : (COSPLAY_THEMES.find((theme) => theme.id === themeId)?.label ?? 'Cosplay'), async (signal) => {
    const step: DressFlowStep = { id: 'menu', from: FLOW_PHOTO, action: 'cosplay', theme: themeId, count, ...(neon ? { neon } : {}) }
    const looks = pickVariants(step, perInputCount(step), await loadPool(step))
    if (!looks[0]) return
    setGenerating(true)
    setGeneratingKind('image')
    setGenerateError(null)
    try {
      const flat = await flattenOnWhite(await toDataUri(personSrc))
      const scene = await isOpaque(personSrc)
      for (let i = 0; i < looks.length; i++) {
        const look = looks[i]
        const src = await generateImage(
          variantRequest(look, {
            flat,
            second: look.reference ? await toDataUri(look.reference) : undefined,
            scene,
            imageMode: imageModeRef.current,
            provider: imageProviderRef.current,
          }),
          signal,
          'Cosplay failed',
        )
        const center = getViewportCenter()
        await addMediaFromSrc(
          src,
          {
            kind: 'screen',
            screen: { x: center.x + i * 36, y: center.y + i * 28 },
          },
          'image',
          undefined,
          look.save,
        )
      }
    } catch (err) {
      if (jobStopped(err, signal)) return
      const message = err instanceof Error ? err.message : 'Cosplay failed'
      setGenerateError(message)
      throw err
    } finally {
      setGenerating(false)
    }
    })

  const runFlatLay = async (src: string, outfit?: string) =>
    enqueue('Flat lay', async (signal) => {
      setGenerating(true)
      setGenerateError(null)
      try {
        const garment = await clothingWithoutWearer(await toDataUri(src), true)
        const written = outfit?.trim()
        const res = await genFetch('/api/generate-image', {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: written ? `${flatLayPrompt()}\n\nOutfit details: ${written}` : flatLayPrompt(),
            images: [garment],
            aspect_ratio: '9:16',
            image_mode: imageModeRef.current,
            provider: imageProviderRef.current,
            flat_lay: true,
          }),
        })
        const generated = (await res.json()) as { src?: string; error?: string }
        if (!res.ok || !generated.src) throw new Error(generated.error || 'Flat lay failed')
        await placeAtCenter(generated.src)
      } catch (err) {
        if (jobStopped(err, signal)) return
        const message = err instanceof Error ? err.message : 'Flat lay failed'
        setGenerateError(message)
        throw err
      } finally {
        setGenerating(false)
      }
    })

  flatLayRef.current = runFlatLay

  const runDress = async (cutout: string, clothing: string | null, text: string, bare = false) =>
    enqueue(clothing ? 'Clothes' : 'Prompt Dress', async (signal) => {
    setGenerating(true)
    setGenerateError(null)
    try {
      const flat = await flattenOnWhite(cutout)
      const clothingUri = clothing && !bare ? await clothingWithoutWearer(await toDataUri(clothing)) : null
      const scene = await isOpaque(cutout)
      const failure = bare ? 'Undress failed' : clothingUri ? 'Clothes on failed' : 'Prompt Dress failed'
      const options = { flat, scene, imageMode: imageModeRef.current, provider: imageProviderRef.current }
      const body = clothingUri
        ? variantRequest(
            {
              prompt: dressEditPrompt({
                userPrompt: text,
                apiPrompt: text,
                clothingIndex: 1,
                poseIndex: null,
                undress: bare,
              }),
              flags: { clothing_index: 1, clothes: true },
              ground: true,
              save: { prompt: 'Generated' },
              note: text,
            },
            { ...options, second: clothingUri },
          )
        : variantRequest(promptDressVariant(text), options)
      await placeAtCenter(await generateImage(body, signal, failure))
    } catch (err) {
      if (jobStopped(err, signal)) return
      const message = err instanceof Error ? err.message : bare ? 'Undress failed' : 'Clothes on failed'
      setGenerateError(message)
      throw err
    } finally {
      setGenerating(false)
    }
    })

  const runPose = async (personSrc: string) => enqueue('Posing', async (signal) => {
    setGenerating(true)
    setGenerateError(null)
    try {
      const body = variantRequest(poseVariant(), {
        flat: await flattenOnWhite(personSrc),
        second: await toDataUri(POSE_IMAGE),
        scene: await isOpaque(personSrc),
        imageMode: imageModeRef.current,
        provider: imageProviderRef.current,
      })
      await placeAtCenter(await generateImage(body, signal, 'Pose failed'))
    } catch (err) {
      if (jobStopped(err, signal)) return
      const message = err instanceof Error ? err.message : 'Pose failed'
      setGenerateError(message)
      throw err
    } finally {
      setGenerating(false)
    }
    })

  const cursorClass = isPanning
    ? 'cursor-grabbing'
    : panModeActive
      ? 'cursor-grab'
      : 'cursor-default'

  return (
    <div className="canvas-app">
      <div
        ref={viewportRef}
        className={`canvas-viewport ${cursorClass} ${isDragOver ? 'is-drop-target' : ''}`}
        onWheel={handleWheel}
        onPointerDown={onViewportPointerDown}
        onPointerMove={onViewportPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onDragEnter={(e) => {
          e.preventDefault()
          setIsDragOver(true)
        }}
        onDragOver={(e) => {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setIsDragOver(true)
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={onDrop}
      >
        <div ref={gridRef} className="canvas-grid" aria-hidden />
        <div ref={worldRef} className="canvas-world">
          {items.map((item) => {
            const selected = selectedIds.includes(item.id)
            const linked = isLinked(chainMap, item.id)
            return (
              <CanvasImage
                key={item.id}
                item={item}
                selected={selected}
                showHandles={
                  (selectedIds.length === 1 && selectedIds[0] === item.id) || linked
                }
                showDisconnect={selected && linked}
                showRegenerate={
                  selectedIds.length === 1 &&
                  selectedIds[0] === item.id &&
                  Boolean(item.genMeta || promptFromCaption(item.caption))
                }
                chainOrder={chainOrder[item.id]}
                chainTarget={chainHoverId === item.id}
                onSelect={onItemSelect}
                onDragStart={onItemDragStart}
                onDragEnd={onItemDragEnd}
                onMove={onItemMove}
                onResize={(id, box) => {
                  setItems((prev) =>
                    prev.map((item) => (item.id === id ? { ...item, ...box } : item)),
                  )
                }}
                onDelete={onItemDelete}
                onRestore={(id, mode) => {
                  setItems((prev) =>
                    prev.map((item) =>
                      item.id === id ? (mode === 'reset' ? resetImageEdit(item) : undoImageEdit(item)) : item,
                    ),
                  )
                }}
                onOpacity={onItemOpacity}
                onPlaceCutout={async (src, opacity) => {
                  await addMediaFromSrc(
                    src,
                    { kind: 'screen', screen: getViewportCenter() },
                    'image',
                    { cutout: true, ...(opacity == null ? {} : { opacity }) },
                  )
                }}
                onMatchColour={async (id, reference) => {
                  const target = items.find((item) => item.id === id)
                  if (!target) throw new Error('Image not found')
                  const src = await toDataUri(target.src)
                  const ref = await toDataUri(reference)
                  const res = await dressFetch('/match-colour', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ src, reference: ref }),
                  })
                  const data = (await res.json()) as { src?: string; error?: string }
                  if (!res.ok || !data.src) throw new Error(data.error || 'Colour match failed')
                  const graded = data.src
                  setItems((prev) =>
                    prev.map((item) => (item.id === id ? pushImageEdit(item, graded) : item)),
                  )
                }}
                srcFor={(id) => items.find((item) => item.id === id)?.src ?? null}
                onDisconnect={onItemDisconnect}
                onRegenerate={setRegenId}
                framePartnerId={frameLocks[item.id] ?? null}
                onUnlockFrame={(id) => {
                  setFrameLocks((prev) => {
                    const other = prev[id]
                    if (!other) return prev
                    const next = { ...prev }
                    delete next[id]
                    if (next[other] === id) delete next[other]
                    return next
                  })
                }}
                onReplaceVideo={(id, src) => {
                  setItems((prev) => prev.map((item) => (item.id === id ? { ...item, src } : item)))
                }}
                onChainDragStart={onChainDragStart}
                onDressImage={runDress}
                onPoseImage={runPose}
                onAutoBikini={runAutoBikini}
                onCosplay={runCosplay}
                onFlatLay={runFlatLay}
                onAddOutfit={async (src, themeId) => {
                  const data = await toDataUri(src)
                  const clothes = await clothingWithoutWearer(data)
                  await addOutfit(themeId, clothes)
                }}
                onVideoCosplay={(src, themeId, count, neon = false, model = 'grok-imagine-video') => enqueue(`Video ${COSPLAY_THEMES.find((theme) => theme.id === themeId)?.label ?? 'Cosplay'}`, async (signal) => {
                  const video = items.find((item) => item.src === src && item.kind === 'video')
                  const costumes = pickCosplay(themeId, count)
                  if (!video || !costumes[0]) return
                  const neonColors = neon ? pickNeonColors(count) : []
                  const spicy = model === 'seedance'
                  setGenerating(true)
                  setGeneratingKind('vcosplay')
                  setCosplayNote(
                    model === 'seedance'
                      ? 'Dressing the video with Seedance 2.5 Spicy…'
                      : model === 'grok-imagine-video-1.5'
                        ? 'Making a new clip with Grok 1.5…'
                        : model === 'grok-imagine-video-1.5-lite'
                          ? 'Making a new clip with Grok 1.5 Lite…'
                          : 'Dressing the person in the original video…',
                  )
                  setGenerateError(null)
                  try {
                    const clip = await toDataUri(src)
                    const aspect = video.height >= video.width ? '9:16' : '16:9'
                    for (let i = 0; i < costumes.length; i++) {
                      const prompt = videoCosplayPrompt(costumes[i], neonColors[i])
                      const res = await genFetch(spicy ? '/api/flux-edit' : '/api/video-cosplay', {
                        method: 'POST',
                        signal,
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(
                          spicy
                            ? { video: clip, prompt, engine: model, aspect_ratio: aspect }
                            : {
                                video: clip,
                                prompt,
                                model,
                                aspect_ratio: aspect,
                              },
                        ),
                      })
                      const data = (await res.json()) as { src?: string; error?: string; prompt?: string }
                      if (!res.ok || !data.src) throw new Error(data.error || 'Video cosplay failed')
                      const keptPrompt = data.prompt?.trim() || prompt
                      rememberVideoPrompt(data.src, keptPrompt)
                      const themeLabel = COSPLAY_THEMES.find((item) => item.id === themeId)?.label ?? 'Cosplay'
                      const placed = await addMediaFromSrc(
                        data.src,
                        { kind: 'world', x: video.x + (video.width + 48) * (i + 1), y: video.y },
                        'video',
                        {
                          caption: `Video | ${themeLabel}`,
                          genMeta: {
                            mediaKind: 'video',
                            prompt: keptPrompt,
                            aspect: video.height >= video.width ? '9:16' : '16:9',
                            resolution: '720p',
                          },
                        },
                      )
                      setItems((prev) =>
                        prev.map((item) =>
                          item.id === placed.id ? { ...item, width: video.width, height: video.height } : item,
                        ),
                      )
                    }
                  } catch (err) {
                    if (jobStopped(err, signal)) return
                    const message = err instanceof Error ? err.message : 'Video cosplay failed'
                    setGenerateError(message)
                    throw err instanceof Error ? err : new Error(message)
                  } finally {
                    setGenerating(false)
                  }
                })}
                onVideoPrompt={(src, prompt, engine) => enqueue('Video prompt', async (signal) => {
                  const video = items.find((item) => item.src === src && item.kind === 'video')
                  const text = prompt.trim()
                  if (!video || !text) return
                  setPromptNote(
                    engine === 'flux'
                      ? 'Editing this video with Flux 3…'
                      : 'Editing this video with Grok at 720p…',
                  )
                  setGenerating(true)
                  setGeneratingKind('prompt')
                  setGenerateError(null)
                  try {
                    const res = await genFetch(engine === 'flux' ? '/api/flux-edit' : '/api/video-cosplay', {
                      method: 'POST',
                      signal,
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ video: await toDataUri(src), prompt: text }),
                    })
                    const data = (await res.json()) as { src?: string; error?: string; prompt?: string }
                    if (!res.ok || !data.src) throw new Error(data.error || 'Prompt failed')
                    const keptPrompt = data.prompt?.trim() || text
                    rememberVideoPrompt(data.src, keptPrompt)
                    const placed = await addMediaFromSrc(
                      data.src,
                      { kind: 'world', x: video.x + video.width + 48, y: video.y },
                      'video',
                      {
                        caption: `Video | ${keptPrompt}`,
                        genMeta: {
                          mediaKind: 'video',
                          prompt: keptPrompt,
                          aspect: video.height >= video.width ? '9:16' : '16:9',
                          resolution: '720p',
                        },
                      },
                    )
                    setItems((prev) =>
                      prev.map((item) =>
                        item.id === placed.id ? { ...item, width: video.width, height: video.height } : item,
                      ),
                    )
                  } catch (err) {
                    if (jobStopped(err, signal)) return
                    const message = err instanceof Error ? err.message : 'Prompt failed'
                    setGenerateError(message)
                    throw err instanceof Error ? err : new Error(message)
                  } finally {
                    setGenerating(false)
                  }
                })}
                onMakeMotion={(id, prompt, duration, engine) => enqueue('Motion', async (signal) => {
                  const photo = items.find((item) => item.id === id)
                  if (!photo || photo.kind === 'video') return
                  setMakeNote(
                    engine === 'seedance'
                      ? 'Making motion with Seedance 2.0 Fast…'
                      : 'Making motion with Grok Imagine 1.5…',
                  )
                  setGenerating(true)
                  setGeneratingKind('make')
                  setGenerateError(null)
                  try {
                    const frame = await toDataUri(photo.src)
                    const aspect = photo.height >= photo.width ? '9:16' : '16:9'
                    const res = await genFetch('/api/generate-video', {
                      method: 'POST',
                      signal,
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        prompt,
                        aspect_ratio: aspect,
                        duration,
                        resolution: '720p',
                        provider: engine === 'seedance' ? 'seedance-fast' : 'grok',
                        start_image: frame,
                      }),
                    })
                    const data = (await res.json()) as { src?: string; error?: string; prompt?: string }
                    if (!res.ok || !data.src) throw new Error(data.error || 'Motion failed')
                    const keptPrompt = data.prompt?.trim() || prompt
                    rememberVideoPrompt(data.src, keptPrompt)
                    await addMediaFromSrc(
                      data.src,
                      { kind: 'world', x: photo.x + photo.width + 48, y: photo.y },
                      'video',
                      {
                        caption: `Video | ${keptPrompt}`,
                        genMeta: {
                          mediaKind: 'video',
                          prompt: keptPrompt,
                          aspect,
                          duration,
                          resolution: '720p',
                        },
                      },
                    )
                  } catch (err) {
                    if (jobStopped(err, signal)) return
                    const message = err instanceof Error ? err.message : 'Motion failed'
                    setGenerateError(message)
                    throw err instanceof Error ? err : new Error(message)
                  } finally {
                    setGenerating(false)
                  }
                })}
                onReplaceImage={placeLiquifyCopy}
                onEditImage={(id, src, size) => {
                  setItems((prev) => prev.map((item) => (item.id === id ? pushImageEdit(item, src, size) : item)))
                }}
                getScale={getScale}
              />
            )
          })}
          <ChainOverlay
            items={items}
            edges={chainEdges}
            scale={scaleUi}
            selectedEdgeFromId={selectedEdgeFromId}
            preview={chainPreview}
            onSelectEdge={onSelectEdge}
            clothesBusy={false}
            colourBusy={generating}
            onSaveCouple={(fromId, toId) => {
              const from = items.find((item) => item.id === fromId)
              const to = items.find((item) => item.id === toId)
              if (from && to) saveCouple(from, to)
            }}
            onMatchColour={(fromId, toId) => {
              const from = items.find((item) => item.id === fromId)
              const to = items.find((item) => item.id === toId)
              if (!from || !to || from.kind === 'video' || to.kind === 'video') return
              void enqueue('Match colour', async (signal) => {
                setGenerating(true)
                setGenerateError(null)
                try {
                  const res = await genFetch('/api/match-colour', {
                    method: 'POST',
                    signal,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      src: await toDataUri(to.src),
                      reference: await toDataUri(from.src),
                      engine: 'color-matcher',
                    }),
                  })
                  const data = (await res.json()) as { src?: string; error?: string }
                  if (!res.ok || !data.src) throw new Error(data.error || 'Colour match failed')
                  setItems((prev) =>
                    prev.map((item) => (item.id === toId && data.src ? pushImageEdit(item, data.src) : item)),
                  )
                } catch (err) {
                  if (jobStopped(err, signal)) return
                  setGenerateError(err instanceof Error ? err.message : 'Colour match failed')
                  throw err
                } finally {
                  setGenerating(false)
                }
              })
            }}
            onVideoClothesOn={(fromId, toId, note) => {
              const clothes = items.find((item) => item.id === fromId)
              const video = items.find((item) => item.id === toId)
              const typed = note?.trim() ?? ''
              if (!clothes || !video || clothes.kind === 'video' || video.kind !== 'video') return
              if (note !== null && !typed) return
              void enqueue('Clothes on', async (signal) => {
                setGenerating(true)
                setGeneratingKind('vcosplay')
                setGenerateError(null)
                try {
                const prompt =
                  note === null
                    ? videoClothesReferencePrompt()
                    : `${typed}\n\nThe instruction above is the main one. Follow it first.\n${videoClothesOnPrompt()}`
                const clothing = await clothingWithoutWearer(await toDataUri(clothes.src))
                const res = await genFetch('/api/video-cosplay', {
                  method: 'POST',
                  signal,
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    video: await toDataUri(video.src),
                    image: clothing,
                    prompt,
                  }),
                })
                const data = (await res.json()) as { src?: string; error?: string; prompt?: string }
                if (!res.ok || !data.src) throw new Error(data.error || 'Clothes on failed')
                const keptPrompt = data.prompt?.trim() || prompt
                rememberVideoPrompt(data.src, keptPrompt)
                const placed = await addMediaFromSrc(
                  data.src,
                  { kind: 'world', x: video.x + video.width + 48, y: video.y },
                  'video',
                  {
                    caption: `Video | ${keptPrompt}`,
                    genMeta: {
                      mediaKind: 'video',
                      prompt: keptPrompt,
                      aspect: video.height >= video.width ? '9:16' : '16:9',
                      resolution: '720p',
                    },
                  },
                )
                setItems((prev) =>
                  prev.map((item) =>
                    item.id === placed.id ? { ...item, width: video.width, height: video.height } : item,
                  ),
                )
                } catch (err) {
                  if (jobStopped(err, signal)) return
                  setGenerateError(err instanceof Error ? err.message : 'Clothes on failed')
                  throw err
                } finally {
                  setGenerating(false)
                }
              })
            }}
            onClothesOn={(fromId, toId) => {
              const from = items.find((item) => item.id === fromId)
              const to = items.find((item) => item.id === toId)
              if (!from || !to || from.kind === 'video' || to.kind === 'video') return
              void runDress(to.src, from.src, '')
                .then(() => {
                  setChainMap((prev) => clearOutgoing(prev, fromId))
                  setSelectedEdgeFromId((cur) => {
                    if (!cur) return cur
                    const parsed = parseEdgeKey(cur)
                    if (!parsed) return cur === fromId ? null : cur
                    return parsed.fromId === fromId || parsed.toId === fromId ? null : cur
                  })
                })
                .catch(() => {})
            }}
            onSeedanceMotion={(fromId, toId) => {
              const clothes = items.find((item) => item.id === fromId)
              const video = items.find((item) => item.id === toId)
              if (!clothes || !video || clothes.kind === 'video' || video.kind !== 'video') return
              void enqueue('Grok', async (signal) => {
                setGenerating(true)
                setGeneratingKind('seedance')
                setGenerateError(null)
                try {
                const clothing = await clothingWithoutWearer(await toDataUri(clothes.src))
                const prompt = videoGrokClothesPrompt()
                const res = await genFetch('/api/video-cosplay', {
                  method: 'POST',
                  signal,
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    image: clothing,
                    video: await toDataUri(video.src),
                    prompt,
                  }),
                })
                const data = (await res.json()) as { src?: string; error?: string; prompt?: string }
                if (!res.ok || !data.src) throw new Error(data.error || 'Grok motion failed')
                const keptPrompt = data.prompt?.trim() || prompt
                rememberVideoPrompt(data.src, keptPrompt)
                const placed = await addMediaFromSrc(
                  data.src,
                  { kind: 'world', x: video.x + video.width + 48, y: video.y },
                  'video',
                  {
                    caption: 'Video | Grok Motion',
                    genMeta: {
                      mediaKind: 'video',
                      prompt: keptPrompt,
                      aspect: video.height >= video.width ? '9:16' : '16:9',
                      resolution: '720p',
                    },
                  },
                )
                setItems((prev) =>
                  prev.map((item) =>
                    item.id === placed.id ? { ...item, width: video.width, height: video.height } : item,
                  ),
                )
                } catch (err) {
                  if (jobStopped(err, signal)) return
                  setGenerateError(err instanceof Error ? err.message : 'Grok motion failed')
                  throw err
                } finally {
                  setGenerating(false)
                }
              })
            }}
            onLiquify={(fromId, toId) => {
              const from = items.find((item) => item.id === fromId)
              const to = items.find((item) => item.id === toId)
              if (!from || !to || from.kind === 'video' || to.kind === 'video') return
              setLiquifyPair({ fromId, toId })
            }}
            onMergeIn={(fromId, toId) => {
              const fromNow = items.find((item) => item.id === fromId)
              const toNow = items.find((item) => item.id === toId)
              const syncVideos = fromNow?.kind === 'video' && toNow?.kind === 'video'
              setItems((prev) => {
                const from = prev.find((item) => item.id === fromId)
                const to = prev.find((item) => item.id === toId)
                if (!from || !to) return prev
                zCounter.current = Math.max(zCounter.current, to.zIndex) + 1
                const z = zCounter.current
                return prev.map((item) =>
                  item.id === fromId
                    ? {
                        ...item,
                        width: to.width,
                        height: to.height,
                        x: to.x,
                        y: to.y,
                        zIndex: z,
                      }
                    : item,
                )
              })
              if (syncVideos) playStackedVideosFromStart(fromId, toId)
              setChainMap((prev) => clearOutgoing(prev, fromId))
              setSelectedEdgeFromId((cur) => {
                    if (!cur) return cur
                    const parsed = parseEdgeKey(cur)
                    if (!parsed) return cur === fromId ? null : cur
                    return parsed.fromId === fromId || parsed.toId === fromId ? null : cur
                  })
            }}
            onFrameLock={(fromId, toId) => {
              const fromNow = items.find((item) => item.id === fromId)
              const toNow = items.find((item) => item.id === toId)
              if (!fromNow || !toNow || fromNow.kind !== 'video' || toNow.kind !== 'video') return
              setItems((prev) => {
                const from = prev.find((item) => item.id === fromId)
                const to = prev.find((item) => item.id === toId)
                if (!from || !to) return prev
                zCounter.current = Math.max(zCounter.current, to.zIndex) + 1
                const z = zCounter.current
                return prev.map((item) =>
                  item.id === fromId
                    ? { ...item, width: to.width, height: to.height, x: to.x, y: to.y, zIndex: z }
                    : item,
                )
              })
              setFrameLocks((prev) => {
                const next = { ...prev }
                const drop = (id: string) => {
                  const other = next[id]
                  if (!other) return
                  delete next[id]
                  if (next[other] === id) delete next[other]
                }
                drop(fromId)
                drop(toId)
                next[fromId] = toId
                next[toId] = fromId
                return next
              })
              playStackedVideosFromStart(fromId, toId)
              setChainMap((prev) => clearOutgoing(prev, fromId))
              setSelectedEdgeFromId((cur) => {
                    if (!cur) return cur
                    const parsed = parseEdgeKey(cur)
                    if (!parsed) return cur === fromId ? null : cur
                    return parsed.fromId === fromId || parsed.toId === fromId ? null : cur
                  })
            }}
          />
        </div>

        {queue.length > 0 && (
          <div
            className="gen-queue"
            aria-label={`${queue.filter((job) => job.status === 'processing').length} processing, ${queue.filter((job) => job.status === 'pending').length} pending`}
          >
            {queue.map((job) => {
              const status = job.status === 'processing' ? 'Processing' : 'Pending'
              return (
                <button
                  key={job.id}
                  type="button"
                  className={job.status === 'processing' ? 'gen-cube is-processing' : 'gen-cube is-pending'}
                  title={`${job.label} · ${status}`}
                  aria-label={`${job.label}, ${status}`}
                  aria-haspopup="menu"
                  aria-expanded={stopAt?.id === job.id}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    const rect = e.currentTarget.getBoundingClientRect()
                    setStopAt((cur) =>
                      cur?.id === job.id
                        ? null
                        : { id: job.id, top: rect.bottom + 6, left: rect.left + rect.width / 2 },
                    )
                  }}
                />
              )
            })}
          </div>
        )}

        {stopAt &&
          queue.some((job) => job.id === stopAt.id) &&
          createPortal(
            <div
              className="gen-cube-pop"
              role="menu"
              aria-label="Stop generation"
              style={{ top: stopAt.top, left: stopAt.left }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation()
                  genQueue.current?.cancel(stopAt.id)
                  setStopAt(null)
                }}
              >
                Stop
              </button>
            </div>,
            document.getElementById('sugar-dress-root') ?? document.body,
          )}

        {generateError && (
          <button type="button" className="gen-overlay is-error" role="alert" onClick={() => setGenerateError(null)}>
            {generateError}
          </button>
        )}

        {generating && (
          <div className="gen-overlay" aria-live="polite">
            <span className="gen-pulse" />
            {generatingKind === 'make'
              ? makeNote
              : generatingKind === 'fps'
                ? 'Matching frame rate…'
              : generatingKind === 'seedance'
                ? 'Putting the photo’s clothes on the person with Grok…'
              : generatingKind === 'vcosplay'
                ? cosplayNote
              : generatingKind === 'prompt'
                ? promptNote
              : generatingKind === 'video'
                ? `Generating video with ${providerLabel(videoProvider)}…`
              : generatingKind === 'background'
                ? backgroundNote
                : `Generating with ${imageProviderLabel(imageProvider)} · ${imageMode === '720' ? '720' : 'Speed'}…`}
          </div>
        )}

        {isDragOver && <div className="drop-veil" aria-hidden />}

        {marquee && (
          <div
            className="marquee-rect"
            style={{
              left: Math.min(marquee.x1, marquee.x2),
              top: Math.min(marquee.y1, marquee.y2),
              width: Math.abs(marquee.x2 - marquee.x1),
              height: Math.abs(marquee.y2 - marquee.y1),
            }}
          />
        )}

        {selectedIds.length > 1 &&
          selectedIds.some((id) => isLinked(chainMap, id)) && (
            <div className="selection-actions" role="toolbar" aria-label="Selection">
              <button
                type="button"
                className="selection-action-btn"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={onDisconnectSelection}
              >
                Disconnect
              </button>
            </div>
          )}
      </div>

      <CanvasChrome
        mode={mode}
        scale={scaleUi}
        itemCount={items.length}
        selectedCount={selectedIds.length}
        exportBusy={exportBusy}
        exportMessage={exportMessage}
        onModeChange={setMode}
        onZoomIn={() => zoomToward(getViewportCenter(), ZOOM_STEP)}
        onZoomOut={() => zoomToward(getViewportCenter(), 1 / ZOOM_STEP)}
        onResetView={resetView}
        onExport={handleExport}
        assets={assets}
        onAssetsChange={updateAssets}
        generated={generatedItems}
        onPickGenerated={onPickGenerated}
        imageMode={imageMode}
        onImageModeChange={setImageMode}
        imageProvider={imageProvider}
        onImageProviderChange={setImageProvider}
        genBusy={generating}
        onBackground={runBackground}
        modelId={model.id}
        modelLabel={modelLabel}
        modelAvatar={model.avatar}
        onSwitchModel={onSwitchModel}
        galleryOpen={galleryOpen}
        onToggleGallery={() => {
          setFlowOpen(false)
          setGalleryOpen((open) => !open)
        }}
        flowOpen={flowOpen}
        onToggleFlow={() => {
          setGalleryOpen(false)
          setFlowOpen((open) => !open)
        }}
      />

      {flowOpen ? (
        <FlowPanel
          modelLabel={modelLabel}
          sourceLabel={flowSourceLabel}
          photoCount={flowPhotos.length}
          progress={flowProgress}
          running={flowRunning}
          resumeLeft={flowLeft}
          stepStatus={flowStepStatus}
          deletableInputs={deletableFlowInputs}
          onDeleteInputs={deleteFlowInputs}
          onRun={(flow) => runChainFlow(flow)}
          onResume={(flow) => runChainFlow(flow, true)}
          canRestart={items.length > 0 || Boolean(flowRunRef.current)}
          hasMainPicture={Boolean(mainPicture)}
          onRestart={restartCanvas}
          onClose={() => setFlowOpen(false)}
        />
      ) : null}

      {galleryOpen ? (
        <GalleryPanel
          modelId={model.id}
          modelLabel={modelLabel}
          canSave={Boolean(selectedStill)}
          note={galleryNote}
          onSaveSelected={saveSelectedStill}
          onPlace={(image) => void placeGalleryStill(image)}
          onClose={() => setGalleryOpen(false)}
        />
      ) : null}

      {liquifyPair &&
        (() => {
          const from = items.find((item) => item.id === liquifyPair.fromId)
          const to = items.find((item) => item.id === liquifyPair.toId)
          if (!from || !to) return null
          return createPortal(
            <Liquify
              src={from.src}
              under={to.src}
              onCancel={() => setLiquifyPair(null)}
              onApply={(next) => {
                placeLiquifyCopy(from.id, next)
                setLiquifyPair(null)
              }}
            />,
            document.getElementById('sugar-dress-root') ?? document.body,
          )
        })()}

      {regenTarget && (
        <RegenerateDialog
          key={regenTarget.id}
          item={regenTarget}
          busy={generating}
          imageProvider={imageProvider}
          videoProvider={videoProvider}
          onClose={() => setRegenId(null)}
          onSubmit={(edits) => {
            void regenerateItem(regenTarget.id, edits)
              .then(() => setRegenId(null))
              .catch(() => undefined)
          }}
        />
      )}

      {cropPopup}

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v"
        multiple
        className="sr-only"
        onChange={async (e) => {
          if (!e.target.files?.length) return
          await addImagesAtScreen(e.target.files, getViewportCenter())
          e.target.value = ''
        }}
      />
    </div>
  )
}
