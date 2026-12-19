import { dressFetch } from '../lib/dressApi'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ArrowsClockwise, DotsThreeVertical, LinkBreak, Lock, Palette, Scissors, UserFocus, X } from '@phosphor-icons/react'
import type { CanvasItem } from '../types'
import { ADD_REF_EVENT, OPEN_LIBRARY_EVENT } from './AssetPanel'
import { ExtractPopup, type ExtractEngine } from './ExtractPopup'
import { COSPLAY_THEMES } from '../lib/dressEdit'
import { ADD_POOLS } from '../lib/cosplayPool'
import { MentionPopup, useAssetMentions } from './assetMention'

const VIDEO_COSPLAY_MODELS = [
  ['grok-imagine-video', 'Video'],
  ['grok-imagine-video-1.5', '1.5'],
  ['grok-imagine-video-1.5-lite', 'Lite'],
  ['seedance', 'Seedance 2.5 Spicy'],
] as const

/** Bump when frame capture changes so the running loop is replaced. */
const FRAME_GRAB = 2

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length
}

type VideoCosplayModel = (typeof VIDEO_COSPLAY_MODELS)[number][0]
import { Liquify } from './Liquify'
import { toDataUri } from '../lib/imageData'
import { outlineCutout, type OutlineKind } from '../lib/outlineCutout'
import { getPrimaryRef } from '../lib/promptRefs'
import { CHAIN_PORT_GAP_PX, SIDES, type Side } from '../lib/laneChain'
import { VIDEO_DURATIONS, type VideoDuration } from '../lib/promptRefs'
import { downloadImagePng } from '../lib/exportImages'
import { videoPromptFor } from '../lib/regenPrompt'
import { resizeLocked, type Box, type Corner } from '../lib/resizeItem'
import { cropImage, loadImage } from '../lib/extractFrame'
import { boomerangTime, notifyPlayback, notifyTrim, pauseVideo, playVideo, syncLockedTime, tailKeep, videoDuration } from '../lib/frameLock'

type Props = {
  item: CanvasItem
  selected: boolean
  showHandles: boolean
  showDisconnect: boolean
  showRegenerate?: boolean
  chainOrder?: number
  chainTarget?: boolean
  onSelect: (id: string, opts?: { additive?: boolean }) => void
  onDragStart: (id: string) => void
  onDragEnd: () => void
  onMove: (id: string, dx: number, dy: number) => void
  onResize: (id: string, box: Box) => void
  onDelete: (id: string) => void
  onRestore: (id: string, mode: 'undo' | 'reset') => void
  onOpacity: (id: string, opacity: number) => void
  onMatchColour: (id: string, reference: string) => Promise<void>
  onPlaceCutout: (src: string, opacity?: number) => Promise<void>
  srcFor: (id: string) => string | null
  onDisconnect: (id: string) => void
  onRegenerate?: (id: string) => void
  onDressImage?: (src: string, clothing: string | null, prompt: string) => Promise<void>
  onPoseImage?: (src: string) => Promise<void>
  onAutoBikini?: (src: string, count: 1 | 3 | 5, kind: 'bikini' | 'lingerie', color?: string) => Promise<void>
  onCosplay?: (src: string, themeId: string, count: 1 | 2 | 3, neon?: boolean) => Promise<void>
  onAddOutfit?: (src: string, themeId: string) => Promise<void>
  onFlatLay?: (src: string, outfit?: string) => Promise<void>
  onVideoCosplay?: (
    src: string,
    themeId: string,
    count: 1 | 2 | 3,
    neon?: boolean,
    model?: VideoCosplayModel,
  ) => Promise<void>
  onVideoPrompt?: (src: string, prompt: string, engine: 'grok' | 'flux') => Promise<void>
  onMakeMotion?: (
    id: string,
    prompt: string,
    duration: VideoDuration,
    engine: 'grok' | 'seedance',
  ) => Promise<void>
  onReplaceImage: (id: string, src: string) => void
  onEditImage: (id: string, src: string, size: { width: number; height: number }) => void
  onChainDragStart: (
    id: string,
    side: Side,
    clientX: number,
    clientY: number,
  ) => void
  getScale: () => number
  framePartnerId?: string | null
  onUnlockFrame?: (id: string) => void
  onReplaceVideo?: (id: string, src: string) => void
}

function FrameRuler({
  partnerId,
  videoRef,
  fpsRef,
  reverseClock,
  reverseTime,
  uiScale,
  onDrag,
  onScrub,
}: {
  partnerId: string | null
  videoRef: RefObject<HTMLVideoElement | null>
  fpsRef: RefObject<number>
  reverseClock: RefObject<boolean>
  reverseTime: RefObject<number>
  uiScale: number
  onDrag: (dragging: boolean) => void
  onScrub?: () => void
}) {
  const barRef = useRef<HTMLDivElement>(null)
  const [frame, setFrame] = useState(0)
  const [count, setCount] = useState(0)
  const [span, setSpan] = useState(0)
  const shown = useRef({ frame: -1, count: -1 })

  const seek = (clientX: number) => {
    const bar = barRef.current
    const video = videoRef.current
    const fps = fpsRef.current ?? 24
    if (!bar || !video || !(video.duration > 0) || !(fps > 0)) return
    const rect = bar.getBoundingClientRect()
    const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0
    const nextCount = Math.max(1, Math.round(video.duration * fps))
    const next = Math.min(nextCount - 1, Math.max(0, Math.round(ratio * video.duration * fps)))
    const time = Math.min(video.duration, next / fps)
    if (!video.paused) video.pause()
    video.currentTime = time
    if (partnerId) syncLockedTime(partnerId, time)
    shown.current = { frame: next, count: nextCount }
    setFrame(next)
    setCount(nextCount)
    setSpan(video.duration * fps)
  }

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    let raf = 0
    const tick = () => {
      const fps = fpsRef.current ?? 24
      const dur = video.duration
      if (dur > 0 && fps > 0) {
        const nextCount = Math.max(1, Math.round(dur * fps))
        const clock = reverseClock.current ? reverseTime.current : video.currentTime
        const next = Math.min(nextCount - 1, Math.max(0, Math.round(clock * fps)))
        if (shown.current.frame !== next || shown.current.count !== nextCount) {
          shown.current = { frame: next, count: nextCount }
          setFrame(next)
          setCount(nextCount)
          setSpan(dur * fps)
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [fpsRef, reverseClock, reverseTime, videoRef])

  const ticks = useMemo(() => {
    if (count < 2 || !(span > 0)) return null
    // ponytail: past 480 frames, draw every nth tick. The arrow still tracks every frame.
    const step = Math.max(1, Math.ceil(count / 480))
    const lines = []
    for (let i = 0; i < count; i += step) {
      lines.push(<line key={i} x1={i} x2={i} y1="0" y2="10" />)
    }
    return (
      <svg viewBox={`0 0 ${span} 10`} preserveAspectRatio="none" aria-hidden="true">
        {lines}
      </svg>
    )
  }, [count, span])

  const at = span > 0 ? (frame / span) * 100 : 0

  return (
    <div className="frame-ruler" ref={barRef}>
      {ticks}
      <div
        className="frame-ruler-head"
        style={{ left: `${at}%`, ['--ui' as string]: uiScale }}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.stopPropagation()
          e.preventDefault()
          const pointerId = e.pointerId
          e.currentTarget.setPointerCapture(pointerId)
          onDrag(true)
          onScrub?.()
          const video = videoRef.current
          if (video && !video.paused) video.pause()
          if (partnerId) pauseVideo(partnerId)
          seek(e.clientX)
          const move = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return
            seek(ev.clientX)
          }
          const up = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return
            window.removeEventListener('pointermove', move)
            window.removeEventListener('pointerup', up)
            window.removeEventListener('pointercancel', up)
            onDrag(false)
          }
          window.addEventListener('pointermove', move)
          window.addEventListener('pointerup', up)
          window.addEventListener('pointercancel', up)
        }}
      >
        <span className="frame-ruler-num">{frame}</span>
        <span className="frame-ruler-arrow" />
      </div>
    </div>
  )
}

function handleStyle(side: Side, gap: number, uiScale: number) {
  const mid = '50%'
  switch (side) {
    case 'top':
      return {
        left: mid,
        top: -gap,
        transform: `translate(-50%, -50%) scale(${uiScale})`,
      }
    case 'right':
      return {
        left: `calc(100% + ${gap}px)`,
        top: mid,
        transform: `translate(-50%, -50%) scale(${uiScale})`,
      }
    case 'bottom':
      return {
        left: mid,
        top: `calc(100% + ${gap}px)`,
        transform: `translate(-50%, -50%) scale(${uiScale})`,
      }
    case 'left':
      return {
        left: -gap,
        top: mid,
        transform: `translate(-50%, -50%) scale(${uiScale})`,
      }
  }
}

export function CanvasImage({
  item,
  selected,
  showHandles,
  showDisconnect,
  showRegenerate,
  chainOrder,
  chainTarget,
  onSelect,
  onDragStart,
  onDragEnd,
  onMove,
  onResize,
  onDelete,
  onRestore,
  onOpacity,
  onMatchColour,
  onPlaceCutout,
  srcFor,
  onDisconnect,
  onRegenerate,
  onDressImage,
  onPoseImage,
  onAutoBikini,
  onCosplay,
  onAddOutfit,
  onFlatLay,
  onVideoCosplay,
  onVideoPrompt,
  onMakeMotion,
  onReplaceImage,
  onEditImage,
  onChainDragStart,
  getScale,
  framePartnerId = null,
  onUnlockFrame,
  onReplaceVideo,
}: Props) {
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
  } | null>(null)
  const dragEndRef = useRef<((ev: PointerEvent) => void) | null>(null)
  const resizeRef = useRef<{
    pointerId: number
    corner: Corner
    startX: number
    startY: number
    box: Box
  } | null>(null)
  const colourFileRef = useRef<HTMLInputElement>(null)
  const [colourOpen, setColourOpen] = useState(false)
  const [colourMode, setColourMode] = useState<'menu' | 'point' | 'file'>('menu')
  const [pointedId, setPointedId] = useState<string | null>(null)
  const [fileSrc, setFileSrc] = useState<string | null>(null)
  const [colourBusy, setColourBusy] = useState(false)
  const [colourError, setColourError] = useState<string | null>(null)
  const [cutOpen, setCutOpen] = useState(false)
  const [cropOpen, setCropOpen] = useState(false)
  const [cutBusy, setCutBusy] = useState(false)
  const [cutError, setCutError] = useState<string | null>(null)
  const [clothesBusy, setClothesBusy] = useState(false)
  const [outlineBusy, setOutlineBusy] = useState(false)
  const [imageMenu, setImageMenu] = useState<'root' | 'dress' | 'bikini' | 'cosplay' | 'prompt' | 'outline' | null>(null)
  const [promptBusy, setPromptBusy] = useState(false)
  const [promptText, setPromptText] = useState('')
  const [line, setLine] = useState('')
  const dressRef = useRef<HTMLTextAreaElement>(null)
  const dressManual = useRef<number | null>(null)
  const dressMentions = useAssetMentions({
    items: [{ id: item.id, name: 'current', thumb: item.src }],
    value: line,
    setValue: setLine,
    textareaRef: dressRef,
  })
  useLayoutEffect(() => {
    const el = dressRef.current
    if (!el) return
    if (dressManual.current != null) {
      el.style.height = `${dressManual.current}px`
      return
    }
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [line, imageMenu])
  const [actBusy, setActBusy] = useState(false)
  const [bikiniBusy, setBikiniBusy] = useState(false)
  const [bikiniCount, setBikiniCount] = useState<1 | 3 | 5>(1)
  const [bikiniKind, setBikiniKind] = useState<'bikini' | 'lingerie'>('bikini')
  const [bikiniColor, setBikiniColor] = useState('red')
  const [cosplayTheme, setCosplayTheme] = useState<string | null>(null)
  const [neonOn, setNeonOn] = useState(false)
  const [videoGrok, setVideoGrok] = useState<VideoCosplayModel>('grok-imagine-video')
  const [motionOpen, setMotionOpen] = useState(false)
  const [motionEngine, setMotionEngine] = useState<'grok' | 'seedance'>('grok')
  const [motionSeconds, setMotionSeconds] = useState<VideoDuration>(6)
  const [motionPrompt, setMotionPrompt] = useState('')
  const [motionBusy, setMotionBusy] = useState(false)
  const [saveBusy, setSaveBusy] = useState(false)
  const [saveMenu, setSaveMenu] = useState<null | 'choice' | 'themes'>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [motionError, setMotionError] = useState<string | null>(null)
  const [promptOpen, setPromptOpen] = useState(false)
  const [promptCopied, setPromptCopied] = useState(false)
  const [liquifyOpen, setLiquifyOpen] = useState(false)
  const [cosplayBusy, setCosplayBusy] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [addTheme, setAddTheme] = useState<{ id: string; label: string } | null>(null)
  const [addBusy, setAddBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const [editPrompt, setEditPrompt] = useState('')
  const [editEngine, setEditEngine] = useState<'grok' | 'flux'>('grok')
  const [editBusy, setEditBusy] = useState(false)
  const [actError, setActError] = useState<string | null>(null)
  const opsAt = useRef(0)
  const videoRef = useRef<HTMLVideoElement>(null)
  const reverseCanvasRef = useRef<HTMLCanvasElement>(null)
  const framesRef = useRef<ImageBitmap[]>([])
  const fpsRef = useRef(24)
  const reverseRef = useRef(false)
  const reverseRaf = useRef(0)
  const shownTime = useRef(0)
  const clockRef = useRef(false)
  const finishGo = useRef<(() => void) | null>(null)
  const partnerRef = useRef(framePartnerId)
  partnerRef.current = framePartnerId
  const trimGuard = useRef(false)
  const cutRef = useRef<(notify: boolean) => void>(() => {})
  const [trimBusy, setTrimBusy] = useState(false)
  const [trimError, setTrimError] = useState<string | null>(null)
  const [videoHover, setVideoHover] = useState(false)
  const [frameDrag, setFrameDrag] = useState(false)
  const [reversing, setReversing] = useState(false)
  const drawIndex = (index: number) => {
    shownTime.current = index / (fpsRef.current || 24)
    const canvas = reverseCanvasRef.current
    const frames = framesRef.current
    if (!canvas) return
    let bmp = frames[index]
    if (!bmp) {
      for (let i = index; i >= 0; i--) {
        if (frames[i]) {
          bmp = frames[i]
          break
        }
      }
    }
    if (!bmp) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
      canvas.width = bmp.width
      canvas.height = bmp.height
    }
    ctx.drawImage(bmp, 0, 0)
  }
  const showCover = () => {
    const video = videoRef.current
    const canvas = reverseCanvasRef.current
    if (!video || !canvas) return
    const fps = fpsRef.current || 24
    const index = Math.max(0, Math.round(video.currentTime * fps))
    const frames = framesRef.current
    if (frames[index] || frames[index - 1] || frames[index - 2]) drawIndex(index)
    else {
      const ctx = canvas.getContext('2d')
      if (ctx && video.videoWidth) {
        const w = 480
        const h = Math.max(1, Math.round((w * video.videoHeight) / video.videoWidth))
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w
          canvas.height = h
        }
        ctx.drawImage(video, 0, 0, w, h)
      }
      shownTime.current = video.currentTime
    }
    canvas.style.display = 'block'
    video.style.opacity = '0'
  }
  const stopReverse = () => {
    const video = videoRef.current
    if (finishGo.current && video) video.removeEventListener('seeked', finishGo.current)
    finishGo.current = null
    const was = reverseRef.current || clockRef.current
    reverseRef.current = false
    clockRef.current = false
    if (reverseRaf.current) cancelAnimationFrame(reverseRaf.current)
    reverseRaf.current = 0
    if (was && video) video.currentTime = Math.min(video.duration || shownTime.current, Math.max(0, shownTime.current))
    setReversing(false)
  }
  const finishReverse = (tellPartner: boolean) => {
    const video = videoRef.current
    if (finishGo.current && video) video.removeEventListener('seeked', finishGo.current)
    finishGo.current = null
    const was = reverseRef.current
    reverseRef.current = false
    if (reverseRaf.current) cancelAnimationFrame(reverseRaf.current)
    reverseRaf.current = 0
    if (!was) {
      clockRef.current = false
      setReversing(false)
      return
    }
    shownTime.current = 0
    clockRef.current = true
    if (tellPartner && partnerRef.current) notifyPlayback(partnerRef.current, 'forward')
    const go = () => {
      if (video) video.removeEventListener('seeked', go)
      if (finishGo.current !== go) return
      finishGo.current = null
      let tries = 4
      const reveal = (_now: number, meta: VideoFrameCallbackMetadata) => {
        if (!video || reverseRef.current) return
        if (meta.mediaTime > 0.12 && tries > 0) {
          tries -= 1
          video.requestVideoFrameCallback(reveal)
          return
        }
        clockRef.current = false
        setReversing(false)
      }
      void video?.play().catch(() => {})
      if (video?.requestVideoFrameCallback) video.requestVideoFrameCallback(reveal)
      else {
        clockRef.current = false
        setReversing(false)
      }
    }
    finishGo.current = go
    if (!video || video.currentTime < 0.04) go()
    else {
      video.addEventListener('seeked', go)
      video.currentTime = 0
    }
  }
  const followReverse = () => {
    const video = videoRef.current
    if (!video) return
    reverseRef.current = true
    clockRef.current = true
    showCover()
    if (!video.paused) video.pause()
    setReversing(true)
  }
  const startReverse = () => {
    const video = videoRef.current
    if (!video || reverseRef.current) return
    reverseRef.current = true
    clockRef.current = true
    showCover()
    if (!video.paused) video.pause()
    setReversing(true)
    const partnerId = partnerRef.current
    if (partnerId) notifyPlayback(partnerId, 'reverse')
    const origin = performance.now()
    const startAt = video.currentTime
    const rate = video.playbackRate || 1
    let shown = -1
    const tick = (now: number) => {
      const node = videoRef.current
      if (!node || !reverseRef.current) return
      const time = boomerangTime(startAt, ((now - origin) / 1000) * rate)
      shownTime.current = time
      const index = Math.max(0, Math.round(time * (fpsRef.current || 24)))
      if (index !== shown) {
        shown = index
        drawIndex(index)
        const partner = partnerRef.current
        if (partner) notifyPlayback(partner, index)
      }
      if (time <= 0) {
        finishReverse(true)
        return
      }
      reverseRaf.current = requestAnimationFrame(tick)
    }
    reverseRaf.current = requestAnimationFrame(tick)
  }
  const reverseApi = useRef({
    start: startReverse,
    stop: stopReverse,
    follow: followReverse,
    show: drawIndex,
    finish: finishReverse,
  })
  reverseApi.current.start = startReverse
  reverseApi.current.stop = stopReverse
  reverseApi.current.follow = followReverse
  reverseApi.current.show = drawIndex
  reverseApi.current.finish = finishReverse

  const cutTail = (notify: boolean) => {
    if (trimGuard.current || item.kind !== 'video') return
    const mine = videoRef.current?.duration ?? 0
    const partnerDur = framePartnerId ? videoDuration(framePartnerId) : 0
    const keep = tailKeep(mine)
    const partnerKeep = framePartnerId ? tailKeep(partnerDur) : null
    if (keep == null && partnerKeep == null) {
      setTrimError('Cannot go under 5 seconds')
      return
    }
    setTrimError(null)
    stopReverse()
    if (keep == null) {
      if (partnerKeep == null) setTrimError('Cannot go under 5 seconds')
      return
    }
    if (notify && framePartnerId) {
      notifyPlayback(framePartnerId, 'pause')
      notifyTrim(framePartnerId)
    }
    trimGuard.current = true
    setTrimBusy(true)
    void toDataUri(item.src)
      .then(async (video) => {
        const res = await dressFetch('/trim-tail', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ video }),
        })
        const data = (await res.json()) as { src?: string; error?: string }
        if (!res.ok || !data.src) throw new Error(data.error || 'Could not trim the video')
        onReplaceVideo?.(item.id, data.src)
      })
      .catch((err: unknown) => {
        setTrimError(err instanceof Error ? err.message : 'Could not trim the video')
      })
      .finally(() => {
        trimGuard.current = false
        setTrimBusy(false)
      })
  }
  cutRef.current = cutTail

  useEffect(() => {
    const video = videoRef.current
    if (!video || item.kind !== 'video') return
    const frames = framesRef.current
    for (const frame of frames) frame?.close()
    frames.length = 0
    const scratch = new OffscreenCanvas(1, 1)
    let last = -1
    const samples: number[] = []
    let stop = false
    const grab = (_now: number, meta: VideoFrameCallbackMetadata) => {
      if (stop) return
      if (last >= 0 && samples.length < 6) {
        const dt = meta.mediaTime - last
        if (dt > 0.008 && dt < 0.1) samples.push(1 / dt)
        if (samples.length >= 6) {
          samples.sort((a, b) => a - b)
          const fps = Math.round(samples[Math.floor(samples.length / 2)] ?? 24)
          if (fps >= 8 && fps <= 120) fpsRef.current = fps
        }
      }
      last = meta.mediaTime
      const cachePlayback =
        reverseRef.current || framePartnerId != null || showHandles
      if (cachePlayback && video.videoWidth > 0 && samples.length >= 6) {
        const fps = fpsRef.current || 24
        const index = Math.max(0, Math.round(meta.mediaTime * fps))
        const cached = frames.filter(Boolean).length
        if (!frames[index] && cached < 120) {
          const w = 240
          const h = Math.max(1, Math.round((w * video.videoHeight) / video.videoWidth))
          try {
            if (scratch.width !== w || scratch.height !== h) {
              scratch.width = w
              scratch.height = h
            }
            const ctx = scratch.getContext('2d', { alpha: false })
            if (ctx) {
              ctx.drawImage(video, 0, 0, w, h)
              frames[index] = scratch.transferToImageBitmap()
            }
          } catch {
            // A missed frame is replayed from the previous one.
          }
        }
      }
      video.requestVideoFrameCallback(grab)
    }
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(grab)
    return () => {
      stop = true
      for (const frame of frames) frame?.close()
      frames.length = 0
    }
  }, [framePartnerId, item.id, item.kind, item.src, showHandles, FRAME_GRAB])

  useEffect(() => {
    const video = videoRef.current
    if (!video || item.kind !== 'video') return
    const onMsg = (event: Event) => {
      const action = (event as CustomEvent<'pause' | 'reverse' | 'forward' | number>).detail
      if (action === 'pause') reverseApi.current.stop()
      else if (action === 'reverse') {
        const partner = partnerRef.current
        if (!partner || item.id < partner) reverseApi.current.start()
        else reverseApi.current.follow()
      } else if (action === 'forward') reverseApi.current.finish(false)
      else reverseApi.current.show(action)
    }
    video.addEventListener('sugar-playback', onMsg)
    const onTrim = () => cutRef.current(false)
    video.addEventListener('sugar-trim', onTrim)
    return () => {
      video.removeEventListener('sugar-playback', onMsg)
      video.removeEventListener('sugar-trim', onTrim)
      reverseApi.current.stop()
    }
  }, [framePartnerId, item.id, item.kind, item.src])

  useEffect(() => {
    if (showHandles) return
    setColourOpen(false)
    setCutOpen(false)
    setImageMenu(null)
    setCosplayTheme(null)
    setNeonOn(false)
    setMotionOpen(false)
    setPromptOpen(false)
    setEditOpen(false)
  }, [showHandles])

  useEffect(() => {
    if (!imageMenu) return
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null
      if (t?.closest?.('[data-image-menu], .asset-panel')) return
      if (t?.closest?.(`[data-item-id="${item.id}"]`)) return
      setImageMenu(null)
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [imageMenu, item.id])

  useEffect(() => {
    if (!colourOpen || colourMode !== 'point') return
    const onDown = (e: PointerEvent) => {
      const el = (e.target as Element | null)?.closest?.('[data-item-id]')
      const id = el?.getAttribute('data-item-id')
      if (!id || id === item.id) return
      e.preventDefault()
      e.stopPropagation()
      setPointedId(id)
      setColourError(null)
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [colourOpen, colourMode, item.id])

  useEffect(() => {
    if (!colourOpen) return
    const onAdd = (e: Event) => {
      const detail = (e as CustomEvent<{ src?: string; purpose?: string }>).detail
      if (detail?.purpose !== 'color' || !detail.src) return
      setFileSrc(detail.src)
      setColourMode('file')
      setColourError(null)
    }
    window.addEventListener(ADD_REF_EVENT, onAdd)
    return () => window.removeEventListener(ADD_REF_EVENT, onAdd)
  }, [colourOpen])

  const runColour = async (reference: string) => {
    setColourBusy(true)
    setColourError(null)
    try {
      await onMatchColour(item.id, reference)
      setColourOpen(false)
      setColourMode('menu')
      setPointedId(null)
      setFileSrc(null)
    } catch (err) {
      setColourError(err instanceof Error ? err.message : 'Colour match failed')
    } finally {
      setColourBusy(false)
    }
  }

  const runClothes = async () => {
    setClothesBusy(true)
    setActError(null)
    try {
      const src = await toDataUri(item.src)
      const res = await dressFetch('/extract-clothes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ src }),
      })
      const data = (await res.json()) as { src?: string; error?: string }
      if (!res.ok || !data.src) throw new Error(data.error || 'Extract clothes failed')
      await onPlaceCutout(data.src)
      setImageMenu(null)
    } catch (err) {
      setActError(err instanceof Error ? err.message : 'Extract clothes failed')
    } finally {
      setClothesBusy(false)
    }
  }

  const runOutline = async (kind: OutlineKind) => {
    setOutlineBusy(true)
    setActError(null)
    try {
      const src = await toDataUri(item.src)
      await onPlaceCutout(await outlineCutout(src, kind))
      setImageMenu(null)
    } catch (err) {
      setActError(err instanceof Error ? err.message : 'Outline failed')
    } finally {
      setOutlineBusy(false)
    }
  }

  const runCrop = async (crop: { x: number; y: number; w: number; h: number }) => {
    setCutBusy(true)
    setCutError(null)
    try {
      const src = await toDataUri(item.src)
      const next = await cropImage(src, crop, 'image/png')
      const img = await loadImage(src)
      const scale = item.width / Math.max(1, img.naturalWidth || img.width)
      onEditImage(item.id, next, {
        width: Math.max(48, crop.w * scale),
        height: Math.max(48, crop.h * scale),
      })
      setCropOpen(false)
    } catch (err) {
      setCutError(err instanceof Error ? err.message : 'Crop failed')
    } finally {
      setCutBusy(false)
    }
  }

  const runCut = async (crop: { x: number; y: number; w: number; h: number; method: ExtractEngine }) => {
    setCutBusy(true)
    setCutError(null)
    try {
      const src = await toDataUri(item.src)
      const res = await dressFetch('/extract-person', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ src, x: crop.x, y: crop.y, w: crop.w, h: crop.h, method: crop.method }),
      })
      const data = (await res.json()) as { src?: string; error?: string }
      if (!res.ok || !data.src) throw new Error(data.error || 'Extract failed')
      await onPlaceCutout(data.src)
      setCutOpen(false)
    } catch (err) {
      setCutError(err instanceof Error ? err.message : 'Extract failed')
    } finally {
      setCutBusy(false)
    }
  }

  const runPromptGenerate = async (fresh = false) => {
    setImageMenu('prompt')
    setPromptBusy(true)
    setPromptText('')
    setActError(null)
    try {
      const src = await toDataUri(item.src)
      const blob = await (await fetch(src)).blob()
      const body = new FormData()
      body.append('file', blob, 'clothes.png')
      body.append('detail', 'high')
      if (fresh) body.append('fresh', '1')
      const res = await dressFetch('/clothing-prompt', { method: 'POST', body })
      const text = await res.text()
      let data: { prompt?: string; error?: string; detail?: string }
      try {
        data = text ? (JSON.parse(text) as { prompt?: string; error?: string; detail?: string }) : {}
      } catch {
        throw new Error(text.slice(0, 200) || 'Prompt generate failed')
      }
      if (!res.ok || !data.prompt) {
        const message = typeof data.detail === 'string' ? data.detail : data.error
        throw new Error(message || 'Prompt generate failed')
      }
      setPromptText(data.prompt)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Prompt generate failed'
      setActError(message)
    } finally {
      setPromptBusy(false)
    }
  }

  const runPose = () => {
    if (!onPoseImage || actBusy) return
    setActError(null)
    setActBusy(true)
    void onPoseImage(item.src)
      .catch((err: unknown) => {
        setActError(err instanceof Error ? err.message : 'Pose failed')
      })
      .finally(() => setActBusy(false))
  }

  const runAutoBikini = () => {
    if (!onAutoBikini || bikiniBusy) return
    setActError(null)
    setBikiniBusy(true)
    void onAutoBikini(item.src, bikiniCount, bikiniKind, bikiniCount === 1 ? bikiniColor : undefined)
      .catch((err: unknown) => {
        setActError(err instanceof Error ? err.message : 'Auto bikini failed')
      })
      .finally(() => setBikiniBusy(false))
  }

  const runCosplay = (count: 1 | 2 | 3) => {
    const run = item.kind === 'video' ? onVideoCosplay : onCosplay
    if (!run || !cosplayTheme || cosplayBusy) return
    setActError(null)
    setCosplayBusy(true)
    const job =
      item.kind === 'video'
        ? onVideoCosplay!(item.src, cosplayTheme, count, neonOn, videoGrok)
        : onCosplay!(item.src, cosplayTheme, count, neonOn)
    void job
      .catch((err: unknown) => {
        setActError(err instanceof Error ? err.message : 'Cosplay failed')
      })
      .finally(() => setCosplayBusy(false))
  }

  const runPackage = () => {
    if (!onCosplay || item.kind === 'video' || cosplayBusy) return
    setActError(null)
    setCosplayBusy(true)
    void onCosplay(item.src, 'package', 1, false)
      .catch((err: unknown) => {
        setActError(err instanceof Error ? err.message : 'Cosplay failed')
      })
      .finally(() => setCosplayBusy(false))
  }

  const runDress = async () => {
    const text = line.trim()
    if (!text || !onDressImage || actBusy) return
    setActError(null)
    setActBusy(true)
    try {
      await onDressImage(item.src, null, text)
    } catch (err) {
      setActError(err instanceof Error ? err.message : 'Failed')
    } finally {
      setActBusy(false)
    }
  }

  const scale = getScale()
  const uiScale = 1 / scale
  const gap = CHAIN_PORT_GAP_PX / Math.max(scale, 0.001)

  return (
    <div
      className={[
        'canvas-item absolute touch-none select-none',
        selected ? 'is-selected' : '',
        chainTarget ? 'is-chain-target' : '',
        chainOrder ? 'in-chain' : '',
        item.cutout ? 'is-cutout' : '',
      ].join(' ')}
      data-item-id={item.id}
      onPointerEnter={() => {
        if (item.kind === 'video') setVideoHover(true)
      }}
      onPointerLeave={() => setVideoHover(false)}
      style={{
        left: item.x,
        top: item.y,
        width: item.width,
        height: item.height,
        zIndex: item.zIndex,
        background: item.cutout || (item.opacity ?? 1) < 1 ? 'transparent' : undefined,
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.stopPropagation()
        const node = e.currentTarget
        const pointerId = e.pointerId
        const end = (ev: PointerEvent) => {
          if (ev.pointerId !== pointerId || dragEndRef.current !== end) return
          const moved = Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY)
          dragEndRef.current = null
          window.removeEventListener('pointerup', end, true)
          window.removeEventListener('pointercancel', end, true)
          dragRef.current = null
          node.classList.remove('is-dragging')
          onDragEnd()
          try {
            node.releasePointerCapture(pointerId)
          } catch {
            /* already released */
          }
          if (item.kind !== 'video' || ev.type !== 'pointerup' || moved > 5) return
          if (ev.shiftKey || ev.metaKey || ev.ctrlKey) return
          const hit = ev.target
          if (hit instanceof Element && hit.closest('button, a, input, .frame-ruler, .item-caption')) return
          const rect = node.getBoundingClientRect()
          const bar = 44 * (rect.height / Math.max(item.height, 1))
          if (selected && ev.clientY > rect.bottom - bar) return
          const video = videoRef.current
          if (!video) return
          if (!video.paused || reverseRef.current || clockRef.current) {
            stopReverse()
            video.pause()
            if (framePartnerId) {
              notifyPlayback(framePartnerId, 'pause')
              pauseVideo(framePartnerId)
            }
          } else void video.play().catch(() => {})
        }
        const prevEnd = dragEndRef.current
        const prevDrag = dragRef.current
        if (prevEnd && prevDrag) {
          prevEnd(new PointerEvent('pointercancel', { pointerId: prevDrag.pointerId }))
        }
        dragEndRef.current = end
        window.addEventListener('pointerup', end, true)
        window.addEventListener('pointercancel', end, true)
        onSelect(item.id, { additive: e.shiftKey || e.metaKey || e.ctrlKey })
        onDragStart(item.id)
        node.classList.add('is-dragging')
        node.setPointerCapture(pointerId)
        dragRef.current = { pointerId, startX: e.clientX, startY: e.clientY }
      }}
      onDoubleClick={(e) => {
        if (item.kind === 'video') return
        if (e.shiftKey || e.metaKey || e.ctrlKey) return
        const hit = e.target
        if (hit instanceof Element && hit.closest('button, a, input, textarea, .frame-ruler, .item-caption')) return
        e.preventDefault()
        e.stopPropagation()
        setCropOpen(true)
      }}
      onPointerMove={(e) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== e.pointerId) return
        if ((e.buttons & 1) === 0) {
          dragEndRef.current?.(e.nativeEvent)
          return
        }
        e.stopPropagation()
        const s = getScale()
        const dx = (e.clientX - drag.startX) / s
        const dy = (e.clientY - drag.startY) / s
        onMove(item.id, dx, dy)
      }}
      onPointerUp={(e) => {
        dragEndRef.current?.(e.nativeEvent)
      }}
      onPointerCancel={(e) => {
        dragEndRef.current?.(e.nativeEvent)
      }}
    >
      {item.kind === 'video' ? (
        <>
        <video
          key={item.src}
          ref={videoRef}
          src={item.src}
          className="h-full w-full object-cover"
          muted
          playsInline
          autoPlay
          controls={selected}
          draggable={false}
          style={{ opacity: reversing ? 0 : (item.opacity ?? 1), position: 'relative', zIndex: 1 }}
          onPlay={() => {
            const video = videoRef.current
            if (reverseRef.current || !framePartnerId || !video) return
            playVideo(framePartnerId, video.currentTime)
          }}
          onPause={() => {
            if (reverseRef.current || !framePartnerId) return
            const video = videoRef.current
            if (video && video.currentTime >= video.duration - 0.05) return
            pauseVideo(framePartnerId)
          }}
          onEnded={() => {
            if (framePartnerId && item.id > framePartnerId) notifyPlayback(framePartnerId, 'reverse')
            else startReverse()
          }}
        />
        <canvas
          ref={reverseCanvasRef}
          className="pointer-events-none absolute inset-0 h-full w-full object-cover"
          style={{ display: reversing ? 'block' : 'none', opacity: item.opacity ?? 1, zIndex: 2 }}
        />
        </>
      ) : (
        <img
          src={item.src}
          alt=""
          draggable={false}
          className="h-full w-full object-cover"
          style={{ opacity: item.opacity ?? 1 }}
        />
      )}

      {item.kind === 'video' && framePartnerId && (
        <div className="frame-lock-tools" style={{ transform: `scale(${uiScale})` }}>
          <button
            type="button"
            className="frame-unlock"
            title="Unlock frames"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              onUnlockFrame?.(item.id)
            }}
          >
            <Lock size={18} weight="bold" />
          </button>
          <button
            type="button"
            className="frame-unlock"
            title={trimError ?? 'Cut one second from a video that stays at least 5 seconds'}
            aria-label="Cut one second from a video that stays at least 5 seconds"
            disabled={trimBusy}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              cutRef.current(true)
            }}
          >
            <Scissors size={18} weight="bold" />
          </button>
          {trimError && <span className="frame-trim-error">{trimError}</span>}
        </div>
      )}

      {item.kind === 'video' && (videoHover || frameDrag) && (
        <FrameRuler
          partnerId={framePartnerId}
          videoRef={videoRef}
          fpsRef={fpsRef}
          reverseClock={clockRef}
          reverseTime={shownTime}
          uiScale={uiScale}
          onDrag={setFrameDrag}
          onScrub={() => {
            stopReverse()
            if (framePartnerId) notifyPlayback(framePartnerId, 'pause')
          }}
        />
      )}

      {item.caption && (
        <div className="item-caption" title={item.caption}>
          {item.caption}
        </div>
      )}

      {showHandles && item.kind !== 'video' && onMakeMotion && (
        <div className="make-motion-wrap is-bottom" style={{ transform: `scale(${uiScale})` }}>
          <button
            type="button"
            className="make-motion"
            aria-expanded={motionOpen}
            disabled={motionBusy}
            onPointerDown={(e) => {
              e.stopPropagation()
              e.preventDefault()
            }}
            onClick={(e) => {
              e.stopPropagation()
              setImageMenu(null)
              setColourOpen(false)
              setMotionError(null)
              setMotionOpen((open) => !open)
            }}
          >
            Make Motion
          </button>
          {motionOpen && (
            <div className="colour-menu image-ops make-motion-card" data-image-menu>
              <div className="outfit-picks" role="group" aria-label="Motion model">
                {(['grok', 'seedance'] as const).map((engine) => (
                  <button
                    key={engine}
                    type="button"
                    className={motionEngine === engine ? 'seg-chip active' : 'seg-chip'}
                    aria-pressed={motionEngine === engine}
                    disabled={motionBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setMotionEngine(engine)
                    }}
                  >
                    {engine === 'grok' ? 'Grok' : 'Seedance'}
                  </button>
                ))}
              </div>
              <div className="outfit-picks" role="group" aria-label="Seconds">
                {VIDEO_DURATIONS.map((seconds) => (
                  <button
                    key={seconds}
                    type="button"
                    className={motionSeconds === seconds ? 'seg-chip active' : 'seg-chip'}
                    disabled={motionBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setMotionSeconds(seconds)
                    }}
                  >
                    {seconds}s
                  </button>
                ))}
              </div>
              <textarea
                aria-label="Motion prompt"
                placeholder="Describe the motion"
                value={motionPrompt}
                disabled={motionBusy}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setMotionPrompt(e.target.value)}
              />
              <button
                type="button"
                disabled={motionBusy || !motionPrompt.trim()}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  const text = motionPrompt.trim()
                  if (!text || motionBusy) return
                  setMotionError(null)
                  setMotionBusy(true)
                  void onMakeMotion(item.id, text, motionSeconds, motionEngine)
                    .catch((err: unknown) => {
                      setMotionError(err instanceof Error ? err.message : 'Motion failed')
                    })
                    .finally(() => setMotionBusy(false))
                }}
              >
                {motionBusy ? 'Making…' : 'Confirm'}
              </button>
              {motionError && <p className="colour-menu-error">{motionError}</p>}
            </div>
          )}
        </div>
      )}

      {showHandles && item.kind !== 'video' && (
        <div
          className="make-motion-wrap is-bottom is-end"
          style={{ transform: `scale(${uiScale})` }}
        >
          <button
            type="button"
            className="make-motion"
            aria-expanded={saveMenu != null}
            disabled={saveBusy}
            onPointerDown={(e) => {
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.stopPropagation()
              setSaveError(null)
              setSaveMenu((open) => (open ? null : 'choice'))
            }}
          >
            {saveBusy ? 'Saving…' : 'Save Image'}
          </button>
          {saveMenu && (
            <div className="colour-menu image-ops is-scroll make-motion-card" role="menu" aria-label="Save image">
              {saveMenu === 'choice' && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={saveBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setSaveBusy(true)
                      setSaveError(null)
                      const stamp = new Date()
                      const pad = (n: number) => String(n).padStart(2, '0')
                      const name = `sugar-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.png`
                      void downloadImagePng(item.src, name)
                        .then(() => setSaveMenu(null))
                        .catch((err: unknown) => {
                          setSaveError(err instanceof Error ? err.message : 'Could not save this image')
                        })
                        .finally(() => setSaveBusy(false))
                    }}
                  >
                    Save Here
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={saveBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setSaveError(null)
                      setSaveMenu('themes')
                    }}
                  >
                    Save Dress
                  </button>
                </>
              )}
              {saveMenu === 'themes' &&
                COSPLAY_THEMES.map((theme) => (
                  <button
                    key={theme.id}
                    type="button"
                    role="menuitem"
                    disabled={saveBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setSaveBusy(true)
                      setSaveError(null)
                      void toDataUri(item.src)
                        .then((src) =>
                          dressFetch('/save-dress', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ theme: theme.id, src }),
                          }),
                        )
                        .then(async (res) => {
                          const data = (await res.json()) as { error?: string }
                          if (!res.ok) throw new Error(data.error || 'Could not save this dress')
                          setSaveMenu(null)
                        })
                        .catch((err: unknown) => {
                          setSaveError(err instanceof Error ? err.message : 'Could not save this dress')
                        })
                        .finally(() => setSaveBusy(false))
                    }}
                  >
                    {theme.label}
                  </button>
                ))}
              {saveError && <p className="colour-menu-error">{saveError}</p>}
            </div>
          )}
        </div>
      )}

      {showHandles && item.kind === 'video' && (
        <div className="make-motion-wrap" style={{ transform: `scale(${uiScale})` }}>
          <button
            type="button"
            className="make-motion"
            aria-expanded={promptOpen}
            onPointerDown={(e) => {
              e.stopPropagation()
              e.preventDefault()
            }}
            onClick={(e) => {
              e.stopPropagation()
              setPromptCopied(false)
              setPromptOpen((open) => !open)
            }}
          >
            Check Prompt
          </button>
          <button
            type="button"
            className="make-motion"
            aria-expanded={imageMenu === 'cosplay'}
            disabled={cosplayBusy || !onVideoCosplay}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              setPromptOpen(false)
              setCosplayTheme(null)
              setImageMenu((open) => (open === 'cosplay' ? null : 'cosplay'))
            }}
          >
            Cosplay
          </button>
          <button
            type="button"
            className="make-motion"
            aria-expanded={editOpen}
            disabled={editBusy || cosplayBusy || !onVideoPrompt}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              setPromptOpen(false)
              setImageMenu(null)
              setEditOpen((open) => !open)
            }}
          >
            {editBusy ? 'Prompt…' : 'Prompt'}
          </button>
          {editOpen && (
            <div className="colour-menu image-ops make-motion-card" data-image-menu>
              <div className="outfit-picks" role="group" aria-label="Video edit model">
                {(['grok', 'flux'] as const).map((engine) => (
                  <button
                    key={engine}
                    type="button"
                    className={editEngine === engine ? 'seg-chip active' : 'seg-chip'}
                    aria-pressed={editEngine === engine}
                    disabled={editBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setEditEngine(engine)
                    }}
                  >
                    {engine === 'grok' ? 'Grok' : 'Flux 3'}
                  </button>
                ))}
              </div>
              <textarea
                aria-label="Video prompt"
                placeholder="Edit this video"
                value={editPrompt}
                disabled={editBusy}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setEditPrompt(e.target.value)}
              />
              <button
                type="button"
                disabled={editBusy || !editPrompt.trim() || !onVideoPrompt}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  const text = editPrompt.trim()
                  if (!text || !onVideoPrompt || editBusy) return
                  setEditBusy(true)
                  void onVideoPrompt(item.src, text, editEngine)
                    .catch((err: unknown) => {
                      setActError(err instanceof Error ? err.message : 'Prompt failed')
                    })
                    .finally(() => setEditBusy(false))
                }}
              >
                {editBusy ? 'Editing…' : 'Confirm'}
              </button>
            </div>
          )}
          {imageMenu === 'cosplay' && (
            <div className="colour-menu image-ops" data-image-menu>
              <div className="outfit-picks" role="group" aria-label="Video cosplay model">
                {VIDEO_COSPLAY_MODELS.map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={videoGrok === id ? 'seg-chip active' : 'seg-chip'}
                    aria-pressed={videoGrok === id}
                    disabled={cosplayBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setVideoGrok(id)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {!cosplayTheme ? (
                <>
                  {COSPLAY_THEMES.map((theme) => (
                    <button
                      key={theme.id}
                      type="button"
                      disabled={cosplayBusy}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation()
                        setCosplayTheme(theme.id)
                      }}
                    >
                      {theme.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={cosplayBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setImageMenu(null)
                    }}
                  >
                    Back
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    aria-pressed={neonOn}
                    disabled={cosplayBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setNeonOn((on) => !on)
                    }}
                  >
                    Apply Neon
                  </button>
                  <div className="outfit-picks" role="group" aria-label="Looks">
                    {([1, 2, 3] as const).map((count) => (
                      <button
                        key={count}
                        type="button"
                        disabled={cosplayBusy}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation()
                          runCosplay(count)
                        }}
                      >
                        {cosplayBusy ? '…' : count}
                      </button>
                    ))}
                  </div>
                  {actError && <p className="colour-menu-error">{actError}</p>}
                  <button
                    type="button"
                    disabled={cosplayBusy}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      setCosplayTheme(null)
                    }}
                  >
                    Back
                  </button>
                </>
              )}
            </div>
          )}
          {promptOpen && (
            <div className="colour-menu image-ops make-motion-card" data-image-menu>
              <textarea
                aria-label="Video prompt"
                readOnly
                value={videoPromptFor(item)}
                placeholder="No prompt was saved for this video."
              />
              <button
                type="button"
                disabled={!videoPromptFor(item)}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  const text = videoPromptFor(item)
                  if (!text) return
                  void navigator.clipboard.writeText(text).then(() => {
                    setPromptCopied(true)
                  })
                }}
              >
                {promptCopied ? 'Copied' : 'Copy'}
              </button>
            </div>
          )}
        </div>
      )}

      {showHandles && item.kind !== 'video' && onAddOutfit && (
        <div className="item-add-wrap" style={{ transform: `scale(${uiScale})` }}>
          <button
            type="button"
            className="item-add"
            aria-expanded={addOpen}
            onPointerDown={(e) => {
              e.stopPropagation()
              e.preventDefault()
            }}
            onClick={(e) => {
              e.stopPropagation()
              setImageMenu(null)
              setColourOpen(false)
              setAddError(null)
              setAddTheme(null)
              setAddOpen((open) => !open)
            }}
          >
            Add
          </button>
          {addOpen && !addTheme && (
            <div className="colour-menu image-ops is-scroll" role="menu" aria-label="Outfit pools">
              {onFlatLay && (
                <button
                  type="button"
                  role="menuitem"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    setAddOpen(false)
                    void onFlatLay(item.src)
                  }}
                >
                  Take Dress
                </button>
              )}
              {ADD_POOLS.map((theme) => (
                <button
                  key={theme.id}
                  type="button"
                  role="menuitem"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    setAddError(null)
                    setAddTheme({ id: theme.id, label: theme.label })
                  }}
                >
                  {theme.label}
                </button>
              ))}
            </div>
          )}
          {addOpen && addTheme && (
            <div className="colour-menu pool-confirm" role="dialog" aria-label="Add outfit">
              <p>Would You Like to Add this Outfit to {addTheme.label} Pool.</p>
              <div className="pool-confirm-actions">
                <button
                  type="button"
                  disabled={addBusy}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    const themeId = addTheme.id
                    setAddBusy(true)
                    setAddError(null)
                    void onAddOutfit(item.src, themeId)
                      .then(() => {
                        setAddTheme(null)
                        setAddOpen(false)
                      })
                      .catch((err: unknown) => {
                        setAddError(err instanceof Error ? err.message : 'Could not add this outfit')
                      })
                      .finally(() => setAddBusy(false))
                  }}
                >
                  {addBusy ? 'Adding…' : 'Confirm'}
                </button>
                <button
                  type="button"
                  disabled={addBusy}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    setAddTheme(null)
                    setAddError(null)
                  }}
                >
                  Cancel
                </button>
              </div>
              {addError && <p className="colour-menu-error">{addError}</p>}
            </div>
          )}
        </div>
      )}

      {chainOrder != null && (
        <div
          className="chain-order-wrap"
          style={{ transform: `scale(${uiScale})` }}
        >
          <span className="chain-order">{chainOrder}</span>
        </div>
      )}

      {(showHandles || showDisconnect || showRegenerate) && (
        <div
          className="item-actions-wrap"
          style={{ transform: `scale(${uiScale})` }}
        >
          {showHandles && item.kind !== 'video' && !!item.prior?.length && (
            <div className="item-history">
              <button
                type="button"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  onRestore(item.id, 'undo')
                }}
              >
                Undo
              </button>
              <button
                type="button"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  onRestore(item.id, 'reset')
                }}
              >
                Reset
              </button>
            </div>
          )}
          {/* Stack: delete (top) → regenerate (under X) → unlink */}
          {showHandles && item.kind !== 'video' && imageMenu && (
            <div
              className={
                imageMenu === 'prompt'
                  ? 'colour-menu image-ops is-scroll is-prompt'
                  : imageMenu === 'cosplay'
                    ? 'colour-menu image-ops is-scroll'
                    : 'colour-menu image-ops'
              }
              data-image-menu
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              {imageMenu === 'root' && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setImageMenu(null)
                      setCutError(null)
                      setCutOpen(true)
                    }}
                  >
                    Extract person
                  </button>
                  {item.cutout && (
                    <button type="button" disabled={clothesBusy} onClick={() => void runClothes()}>
                      {clothesBusy ? 'Extracting…' : 'Extract clothes'}
                    </button>
                  )}
                  {item.cutout && (
                    <button type="button" disabled={outlineBusy} onClick={() => setImageMenu('outline')}>
                      Outline
                    </button>
                  )}
                  <button type="button" onClick={() => setImageMenu('dress')}>
                    Prompt Dress
                  </button>
                  <button type="button" disabled={actBusy || bikiniBusy || cosplayBusy || !onPoseImage} onClick={runPose}>
                    {actBusy ? 'Posing…' : 'POSING'}
                  </button>
                  <button type="button" disabled={actBusy || bikiniBusy || cosplayBusy || !onAutoBikini} onClick={() => setImageMenu('bikini')}>
                    Auto Bikini
                  </button>
                  <button
                    type="button"
                    disabled={actBusy || bikiniBusy || cosplayBusy || !onCosplay}
                    onClick={() => setImageMenu('cosplay')}
                  >
                    Cosplay
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setImageMenu(null)
                      setLiquifyOpen(true)
                    }}
                  >
                    Liquify
                  </button>
                  <button type="button" disabled={promptBusy} onClick={() => void runPromptGenerate()}>
                    {promptBusy ? 'Writing…' : 'Prompt generate'}
                  </button>
                </>
              )}
              {imageMenu === 'prompt' && (
                <>
                  <pre className="prompt-out">{promptBusy ? 'Writing…' : promptText}</pre>
                  <p className="prompt-count">{wordCount(promptText)} words</p>
                  <button type="button" disabled={promptBusy} onClick={() => void runPromptGenerate(true)}>
                    {promptBusy ? 'Writing…' : 'Regenerate Prompt'}
                  </button>
                  <button
                    type="button"
                    disabled={promptBusy || !promptText || !onFlatLay}
                    onClick={() => {
                      if (!promptText || !onFlatLay) return
                      setImageMenu(null)
                      void onFlatLay(item.src, promptText)
                    }}
                  >
                    Generate outfit
                  </button>
                  <button
                    type="button"
                    disabled={promptBusy || !promptText}
                    onClick={() => {
                      if (!promptText) return
                      void navigator.clipboard.writeText(promptText)
                    }}
                  >
                    Copy
                  </button>
                  <button type="button" disabled={promptBusy} onClick={() => setImageMenu('root')}>
                    Back
                  </button>
                </>
              )}
              {imageMenu === 'bikini' && (
                <>
                  <div className="outfit-picks" role="group" aria-label="Outfit">
                    <button
                      type="button"
                      className={bikiniKind === 'bikini' ? 'seg-chip active' : 'seg-chip'}
                      aria-pressed={bikiniKind === 'bikini'}
                      disabled={bikiniBusy}
                      onClick={() => setBikiniKind('bikini')}
                    >
                      Bikini
                    </button>
                    <button
                      type="button"
                      className={bikiniKind === 'lingerie' ? 'seg-chip active' : 'seg-chip'}
                      aria-pressed={bikiniKind === 'lingerie'}
                      disabled={bikiniBusy}
                      onClick={() => setBikiniKind('lingerie')}
                    >
                      Lingerie
                    </button>
                  </div>
                  <div className="outfit-picks" role="group" aria-label="Looks">
                    <button
                      type="button"
                      className={bikiniCount === 1 ? 'seg-chip active' : 'seg-chip'}
                      disabled={bikiniBusy}
                      onClick={() => setBikiniCount(1)}
                    >
                      1
                    </button>
                    <button
                      type="button"
                      className={bikiniCount === 3 ? 'seg-chip active' : 'seg-chip'}
                      disabled={bikiniBusy}
                      onClick={() => setBikiniCount(3)}
                    >
                      3
                    </button>
                    <button
                      type="button"
                      className={bikiniCount === 5 ? 'seg-chip active' : 'seg-chip'}
                      disabled={bikiniBusy}
                      onClick={() => setBikiniCount(5)}
                    >
                      5
                    </button>
                  </div>
                  {bikiniCount === 1 && (
                    <div className="outfit-picks" role="group" aria-label="Color">
                      {(
                        [
                          ['red', 'Red'],
                          ['dark blue', 'Dark Blue'],
                          ['green', 'Green'],
                          ['white', 'White'],
                          ['leopard-print', 'Leopard'],
                          ['pink', 'Pink'],
                          ['purple', 'Purple'],
                          ['black', 'Black'],
                          ['yellow', 'Yellow'],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          className={bikiniColor === id ? 'seg-chip active' : 'seg-chip'}
                          aria-pressed={bikiniColor === id}
                          disabled={bikiniBusy}
                          onClick={() => setBikiniColor(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                  <button type="button" disabled={bikiniBusy} onClick={runAutoBikini}>
                    {bikiniBusy ? 'Changing…' : bikiniKind === 'lingerie' ? 'Lingerie' : 'Auto Bikini'}
                  </button>
                  <button type="button" disabled={bikiniBusy} onClick={() => setImageMenu('root')}>
                    Back
                  </button>
                </>
              )}
              {imageMenu === 'cosplay' && !cosplayTheme && (
                <>
                  <button type="button" disabled={cosplayBusy || !onCosplay} onClick={runPackage}>
                    {cosplayBusy ? 'Changing…' : 'Package'}
                  </button>
                  {COSPLAY_THEMES.map((theme) => (
                    <button
                      key={theme.id}
                      type="button"
                      disabled={cosplayBusy}
                      onClick={() => setCosplayTheme(theme.id)}
                    >
                      {theme.label}
                    </button>
                  ))}
                  <button type="button" disabled={cosplayBusy} onClick={() => setImageMenu('root')}>
                    Back
                  </button>
                </>
              )}
              {imageMenu === 'cosplay' && cosplayTheme && (
                <>
                  <button
                    type="button"
                    aria-pressed={neonOn}
                    disabled={cosplayBusy}
                    onClick={() => setNeonOn((on) => !on)}
                  >
                    Apply Neon
                  </button>
                  <div className="outfit-picks" role="group" aria-label="Looks">
                    {([1, 2, 3] as const).map((count) => (
                      <button
                        key={count}
                        type="button"
                        className="seg-chip"
                        disabled={cosplayBusy}
                        onClick={() => runCosplay(count)}
                      >
                        {cosplayBusy ? '…' : count}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    disabled={cosplayBusy}
                    onClick={() => setCosplayTheme(null)}
                  >
                    Back
                  </button>
                </>
              )}
              {imageMenu === 'outline' && (
                <>
                  <button type="button" disabled={outlineBusy} onClick={() => void runOutline('full')}>
                    {outlineBusy ? 'Outlining…' : 'Full Body'}
                  </button>
                  <button type="button" disabled={outlineBusy} onClick={() => void runOutline('sides')}>
                    {outlineBusy ? 'Outlining…' : 'For dress'}
                  </button>
                  <button type="button" disabled={outlineBusy} onClick={() => setImageMenu('root')}>
                    Back
                  </button>
                </>
              )}
              {imageMenu === 'dress' && (
                <>
                  <div className="prompt-compose">
                    <MentionPopup mentions={dressMentions} />
                    <textarea
                      ref={dressRef}
                      aria-label="Clothes"
                      placeholder="The clothes only. @current is this photo. For example: a black silk shirt."
                      value={line}
                      disabled={actBusy}
                      onChange={(e) => {
                        setLine(e.target.value)
                        dressMentions.sync(e.target.value, e.target.selectionStart)
                      }}
                      onSelect={(e) => {
                        const el = e.currentTarget
                        dressMentions.sync(el.value, el.selectionStart)
                      }}
                      onKeyDown={(e) => {
                        dressMentions.onKeyDown(e)
                      }}
                      onPointerDown={(e) => {
                        e.currentTarget.dataset.dragH = String(e.currentTarget.offsetHeight)
                      }}
                      onPointerUp={(e) => {
                        const el = e.currentTarget
                        const before = Number(el.dataset.dragH)
                        if (before && Math.abs(el.offsetHeight - before) > 2) dressManual.current = el.offsetHeight
                      }}
                      onBlur={dressMentions.close}
                    />
                  </div>
                  <p className="prompt-count">{wordCount(line)} words</p>
                  <button
                    type="button"
                    disabled={actBusy || !line.trim()}
                    onClick={() => void runDress()}
                  >
                    {actBusy ? 'Working…' : 'Prompt Dress'}
                  </button>
                  <button type="button" disabled={actBusy} onClick={() => setImageMenu('root')}>
                    Back
                  </button>
                </>
              )}
              {actError && <p className="colour-menu-error">{actError}</p>}
            </div>
          )}
          {showHandles && item.kind !== 'video' && colourOpen && (
                <div
                  className="colour-menu"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                >
                  {colourMode === 'menu' && (
                    <>
                      <button
                        type="button"
                        disabled={colourBusy}
                        onClick={() => {
                          setPointedId(null)
                          setColourMode('point')
                        }}
                      >
                        Point at a canvas image
                      </button>
                      <button
                        type="button"
                        disabled={colourBusy}
                        onClick={() => {
                          setFileSrc(null)
                          setColourMode('file')
                        }}
                      >
                        Add a reference
                      </button>
                      <button
                        type="button"
                        disabled={colourBusy}
                        onClick={() => {
                          const ref = getPrimaryRef() || item.genMeta?.refs?.[0]
                          if (!ref) {
                            setColourError('No @1. Upload the original photo first.')
                            return
                          }
                          void runColour(ref)
                        }}
                      >
                        Match colour to @1
                      </button>
                    </>
                  )}
                  {colourMode === 'point' && (
                    <>
                      <p>{pointedId ? 'Another image is selected' : 'Click another image'}</p>
                      <button
                        type="button"
                        disabled={colourBusy || !pointedId}
                        onClick={() => {
                          const ref = pointedId ? srcFor(pointedId) : null
                          if (!ref) {
                            setColourError('That image was not found')
                            return
                          }
                          void runColour(ref)
                        }}
                      >
                        Match colour
                      </button>
                      <button type="button" onClick={() => setColourMode('menu')}>
                        Back
                      </button>
                    </>
                  )}
                  {colourMode === 'file' && (
                    <>
                      {fileSrc && <img src={fileSrc} alt="" />}
                      <button
                        type="button"
                        disabled={colourBusy}
                        onClick={() => {
                          window.dispatchEvent(
                            new CustomEvent(OPEN_LIBRARY_EVENT, {
                              detail: { purpose: 'color' },
                            }),
                          )
                        }}
                      >
                        From library
                      </button>
                      <button
                        type="button"
                        disabled={colourBusy}
                        onClick={() => colourFileRef.current?.click()}
                      >
                        Upload image
                      </button>
                      <button
                        type="button"
                        disabled={colourBusy || !fileSrc}
                        onClick={() => {
                          if (fileSrc) void runColour(fileSrc)
                        }}
                      >
                        Match colour
                      </button>
                      <button type="button" onClick={() => setColourMode('menu')}>
                        Back
                      </button>
                      <input
                        ref={colourFileRef}
                        type="file"
                        accept="image/*"
                        hidden
                        onChange={(e) => {
                          const file = e.target.files?.[0]
                          e.target.value = ''
                          if (!file) return
                          const reader = new FileReader()
                          reader.onload = () => {
                            if (typeof reader.result === 'string') {
                              setFileSrc(reader.result)
                              setColourError(null)
                            }
                          }
                          reader.onerror = () => setColourError('Could not read the reference')
                          reader.readAsDataURL(file)
                        }}
                      />
                    </>
                  )}
                  {colourBusy && <p>Matching colour…</p>}
                  {colourError && <p className="colour-menu-error">{colourError}</p>}
                </div>
          )}
          {showHandles && (
            <div className="item-opacity-row">
              <label className="item-opacity">
                <span>{Math.round((item.opacity ?? 1) * 100)}</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round((item.opacity ?? 1) * 100)}
                  aria-label="Opacity"
                  title="Opacity"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => {
                    e.stopPropagation()
                    onOpacity(item.id, Number(e.target.value) / 100)
                  }}
                />
              </label>
              {item.kind !== 'video' && (
                <button
                  type="button"
                  className="item-cut"
                  title="Extract person again"
                  aria-label="Extract person again"
                  disabled={cutBusy}
                  onPointerDown={(e) => {
                    e.stopPropagation()
                    e.preventDefault()
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    setColourOpen(false)
                    setCutError(null)
                    setCutOpen(true)
                  }}
                >
                  <UserFocus size={14} weight="bold" />
                </button>
              )}
              {item.kind !== 'video' && (
                <button
                  type="button"
                  className="item-ops"
                  title="Image actions"
                  aria-label="Image actions"
                  aria-expanded={imageMenu != null}
                  onPointerDown={(e) => {
                    e.stopPropagation()
                    const now = performance.now()
                    if (now - opsAt.current < 400) return
                    opsAt.current = now
                    setColourOpen(false)
                    setAddOpen(false)
                    setImageMenu((open) => (open ? null : 'root'))
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    const now = performance.now()
                    if (now - opsAt.current < 400) return
                    opsAt.current = now
                    setColourOpen(false)
                    setAddOpen(false)
                    setImageMenu((open) => (open ? null : 'root'))
                  }}
                >
                  <DotsThreeVertical size={14} weight="bold" />
                </button>
              )}
              {item.kind !== 'video' && (
                <button
                  type="button"
                  className="item-colour"
                  title="Matching colour"
                  aria-label="Matching colour"
                  aria-expanded={colourOpen}
                  disabled={colourBusy}
                  onPointerDown={(e) => {
                    e.stopPropagation()
                    e.preventDefault()
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    setColourError(null)
                    setImageMenu(null)
                    setColourOpen((open) => !open)
                    setColourMode('menu')
                  }}
                >
                  <Palette size={14} weight="bold" />
                </button>
              )}
              <button
                type="button"
                className="item-delete"
                title="Delete"
                aria-label="Delete image"
                onPointerDown={(e) => {
                  e.stopPropagation()
                  e.preventDefault()
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  onDelete(item.id)
                }}
              >
                <X size={14} weight="bold" />
              </button>
            </div>
          )}
          {showRegenerate && onRegenerate && (
            <button
              type="button"
              className="item-regen"
              title="Regenerate"
              aria-label="Regenerate"
              onPointerDown={(e) => {
                e.stopPropagation()
                e.preventDefault()
              }}
              onClick={(e) => {
                e.stopPropagation()
                onRegenerate(item.id)
              }}
            >
              <ArrowsClockwise size={14} weight="bold" />
            </button>
          )}
          {showDisconnect && (
            <button
              type="button"
              className="item-unlink"
              title="Disconnect"
              aria-label="Disconnect links"
              onPointerDown={(e) => {
                e.stopPropagation()
                e.preventDefault()
              }}
              onClick={(e) => {
                e.stopPropagation()
                onDisconnect(item.id)
              }}
            >
              <LinkBreak size={14} weight="bold" />
            </button>
          )}
        </div>
      )}

      {showHandles &&
        (['nw', 'ne', 'se', 'sw'] as const).map((corner) => (
          <button
            key={corner}
            type="button"
            className={`resize-handle corner-${corner}`}
            style={{ transform: `translate(-50%, -50%) scale(${uiScale})` }}
            title="Scale evenly"
            aria-label="Resize"
            onPointerDown={(e) => {
              if (e.button !== 0) return
              e.stopPropagation()
              e.preventDefault()
              dragRef.current = null
              try {
                e.currentTarget.setPointerCapture(e.pointerId)
              } catch {
                /* pointer already gone */
              }
              resizeRef.current = {
                pointerId: e.pointerId,
                corner,
                startX: e.clientX,
                startY: e.clientY,
                box: {
                  x: item.x,
                  y: item.y,
                  width: item.width,
                  height: item.height,
                },
              }
            }}
            onPointerMove={(e) => {
              const resize = resizeRef.current
              if (!resize || resize.pointerId !== e.pointerId) return
              e.stopPropagation()
              const s = getScale()
              onResize(
                item.id,
                resizeLocked(
                  resize.box,
                  resize.corner,
                  (e.clientX - resize.startX) / s,
                  (e.clientY - resize.startY) / s,
                ),
              )
            }}
            onPointerUp={(e) => {
              if (resizeRef.current?.pointerId !== e.pointerId) return
              resizeRef.current = null
            }}
          />
        ))}

      {showHandles &&
        SIDES.map((side) => (
          <button
            key={side}
            type="button"
            className={`chain-handle side-${side}`}
            style={handleStyle(side, gap, uiScale)}
            title={`Drag from ${side} to the next image`}
            aria-label={`Link from ${side}`}
            onPointerDown={(e) => {
              if (e.button !== 0) return
              e.stopPropagation()
              e.preventDefault()
              dragRef.current = null
              onSelect(item.id)
              onChainDragStart(item.id, side, e.clientX, e.clientY)
            }}
          />
        ))}
      {liquifyOpen &&
        createPortal(
          <Liquify
            src={item.src}
            onCancel={() => setLiquifyOpen(false)}
            onApply={(next) => {
              onReplaceImage(item.id, next)
              setLiquifyOpen(false)
            }}
          />,
          document.getElementById('sugar-dress-root') ?? document.body,
        )}
      {cropOpen &&
        createPortal(
          <ExtractPopup
            src={item.src}
            purpose="trim"
            busy={cutBusy}
            error={cutError}
            onCancel={() => {
              if (cutBusy) return
              setCropOpen(false)
            }}
            onExtract={(crop) => void runCrop(crop)}
          />,
          document.getElementById('sugar-dress-root') ?? document.body,
        )}
      {cutOpen &&
        createPortal(
          <ExtractPopup
            src={item.src}
            busy={cutBusy}
            error={cutError}
            onCancel={() => {
              if (cutBusy) return
              setCutOpen(false)
            }}
            onExtract={(crop) => void runCut(crop)}
          />,
          document.getElementById('sugar-dress-root') ?? document.body,
        )}
    </div>
  )
}
