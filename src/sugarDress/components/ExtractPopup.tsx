import { dressFetch } from '../lib/dressApi'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { X } from '@phosphor-icons/react'
import { clampFrame, clampFree, cropImage, flattenOnWhite, frameForAspect, loadImage } from '../lib/extractFrame'
import { resizeFree, resizeLocked, type Box, type Corner } from '../lib/resizeItem'
import { wornClothingPhoto } from '../lib/dressEdit'
import { ADD_POOLS, addOutfit } from '../lib/cosplayPool'

export type ExtractEngine = 'modnet' | 'birefnet' | 'birefnet-hr' | 'lucida'

async function clothingWithoutWearer(src: string): Promise<string> {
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
      body: JSON.stringify({ src }),
    })
    if (!res.ok) return src
    const data = (await res.json()) as { src?: string }
    return data.src ? flattenOnWhite(data.src) : src
  } catch {
    return src
  }
}

type Props = {
  src: string
  busy: boolean
  error?: string | null
  /** `crop` picks a 9:16 window. `trim` is a free crop of the picture. Extract still cuts the person out. */
  purpose?: 'extract' | 'crop' | 'trim'
  onCancel: () => void
  onFullSize?: () => void
  onFlatLay?: (src: string) => void
  onExtract: (crop: { x: number; y: number; w: number; h: number; method: ExtractEngine }) => void
}

export function CardResizeHandle({ cardRef }: { cardRef: RefObject<HTMLDivElement | null> }) {
  const drag = useRef<{ x: number; y: number; w: number; h: number; id: number } | null>(null)
  useEffect(() => {
    const move = (e: PointerEvent) => {
      const current = drag.current
      const card = cardRef.current
      if (!current || !card || current.id !== e.pointerId) return
      card.style.width = `${Math.max(520, current.w + e.clientX - current.x)}px`
      card.style.height = `${Math.max(640, current.h + e.clientY - current.y)}px`
    }
    const up = (e: PointerEvent) => {
      if (drag.current?.id === e.pointerId) drag.current = null
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [cardRef])
  return (
    <button
      type="button"
      className="extract-resize"
      aria-label="Resize window"
      onPointerDown={(e) => {
        const card = cardRef.current
        if (!card || e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = {
          x: e.clientX,
          y: e.clientY,
          w: card.clientWidth,
          h: card.clientHeight,
          id: e.pointerId,
        }
      }}
      onPointerUp={(e) => {
        if (drag.current?.id === e.pointerId) drag.current = null
      }}
      onLostPointerCapture={() => {
        drag.current = null
      }}
    />
  )
}

export function ExtractPopup({ src, busy, error, purpose = 'extract', onCancel, onFullSize, onFlatLay, onExtract }: Props) {
  const stageRef = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const cancelRef = useRef(onCancel)
  cancelRef.current = onCancel
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [frame, setFrame] = useState<Box | null>(null)
  const [view, setView] = useState({ scale: 1, ox: 0, oy: 0 })
  const [pool, setPool] = useState<null | 'list' | { id: string; label: string }>(null)
  const [poolBusy, setPoolBusy] = useState(false)
  const [poolError, setPoolError] = useState<string | null>(null)
  const [engine, setEngine] = useState<ExtractEngine>('modnet')
  const dragRef = useRef<{
    kind: 'move' | Corner
    pointerId: number
    startX: number
    startY: number
    box: Box
  } | null>(null)
  const naturalRef = useRef(natural)
  naturalRef.current = natural
  const scaleRef = useRef(view.scale)
  scaleRef.current = view.scale
  const purposeRef = useRef(purpose)
  purposeRef.current = purpose

  const measure = () => {
    const img = imgRef.current
    const stage = stageRef.current
    if (!img || !stage || !img.naturalWidth) return
    const scale = Math.min(stage.clientWidth / img.naturalWidth, stage.clientHeight / img.naturalHeight)
    const dw = img.naturalWidth * scale
    const dh = img.naturalHeight * scale
    setView({
      scale,
      ox: (stage.clientWidth - dw) / 2,
      oy: (stage.clientHeight - dh) / 2,
    })
    setNatural({ w: img.naturalWidth, h: img.naturalHeight })
  }

  useEffect(() => {
    measure()
    const stage = stageRef.current
    const observer = stage ? new ResizeObserver(() => measure()) : null
    if (stage) observer?.observe(stage)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [src])

  useEffect(() => {
    if (!natural) return
    if (purpose === 'extract') {
      setFrame({ x: 0, y: 0, width: natural.w, height: natural.h })
      return
    }
    if (purpose === 'trim') {
      const mx = natural.w * 0.08
      const my = natural.h * 0.08
      setFrame({ x: mx, y: my, width: natural.w - mx * 2, height: natural.h - my * 2 })
      return
    }
    setFrame(frameForAspect(natural.w, natural.h, 9, 16))
  }, [natural, purpose])

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (busy) return
      const node = e.target
      if (!(node instanceof Node) || cardRef.current?.contains(node)) return
      // Backdrop only. Dock controls outside the popup still receive the click.
      if (popRef.current?.contains(node)) {
        e.preventDefault()
        e.stopPropagation()
      }
      cancelRef.current()
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [busy])

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== e.pointerId) return
      const size = naturalRef.current
      // A move with the button up means the release was missed. Stop.
      if (!size || (e.buttons & 1) === 0) {
        dragRef.current = null
        return
      }
      const scale = scaleRef.current || 1
      const dx = (e.clientX - drag.startX) / scale
      const dy = (e.clientY - drag.startY) / scale
      const trimming = purposeRef.current === 'trim'
      const next =
        drag.kind === 'move'
          ? { ...drag.box, x: drag.box.x + dx, y: drag.box.y + dy }
          : trimming
            ? resizeFree(drag.box, drag.kind, dx, dy)
            : resizeLocked(drag.box, drag.kind, dx, dy)
      setFrame(trimming ? clampFree(next, size.w, size.h) : clampFrame(next, size.w, size.h))
    }
    const onUp = (e: PointerEvent) => {
      if (dragRef.current?.pointerId !== e.pointerId) return
      dragRef.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])

  return (
    <div ref={popRef} className="extract-pop" onPointerDown={(e) => e.stopPropagation()}>
      <div className="extract-card" ref={cardRef}>
        <header>
          <div className="extract-head">
            <h2>{purpose === 'trim' ? 'Crop' : purpose === 'crop' ? 'Crop 9:16' : 'Extract person'}</h2>
            <button
              type="button"
              className="extract-close"
              title="Close"
              aria-label="Close"
              disabled={busy}
              onClick={onCancel}
            >
              <X size={14} weight="bold" />
            </button>
          </div>
          <p>
            {purpose === 'trim'
              ? 'Drag the frame over the area to keep. Drag a corner to change its shape.'
              : purpose === 'crop'
                ? 'Drag the 9:16 frame over the area to keep. Drag the bottom-right corner to resize this window. The photo scales with it. Anything outside the frame stays off the canvas and is not sent to generate.'
                : 'The whole picture is extracted and the background is removed.'}
          </p>
        </header>
        <div ref={stageRef} className="extract-stage">
          <img
            ref={imgRef}
            src={src}
            alt="Original"
            draggable={false}
            onLoad={measure}
            style={
              natural
                ? {
                    position: 'absolute',
                    left: view.ox,
                    top: view.oy,
                    width: natural.w * view.scale,
                    height: natural.h * view.scale,
                  }
                : undefined
            }
          />
          {frame && purpose !== 'extract' && (
            <div
              className="extract-frame"
              style={{
                left: view.ox + frame.x * view.scale,
                top: view.oy + frame.y * view.scale,
                width: frame.width * view.scale,
                height: frame.height * view.scale,
              }}
              onPointerDown={(e) => {
                if (e.button !== 0) return
                e.preventDefault()
                e.stopPropagation()
                e.currentTarget.setPointerCapture(e.pointerId)
                dragRef.current = {
                  kind: 'move',
                  pointerId: e.pointerId,
                  startX: e.clientX,
                  startY: e.clientY,
                  box: frame,
                }
              }}
            >
              {(['nw', 'ne', 'se', 'sw'] as const).map((corner) => (
                <button
                  key={corner}
                  type="button"
                  className={`resize-handle corner-${corner}`}
                  aria-label="Resize frame"
                  onPointerDown={(e) => {
                    if (e.button !== 0) return
                    e.preventDefault()
                    e.stopPropagation()
                    e.currentTarget.setPointerCapture(e.pointerId)
                    dragRef.current = {
                      kind: corner,
                      pointerId: e.pointerId,
                      startX: e.clientX,
                      startY: e.clientY,
                      box: frame,
                    }
                  }}
                  onPointerUp={(e) => {
                    if (dragRef.current?.pointerId === e.pointerId) dragRef.current = null
                  }}
                />
              ))}
            </div>
          )}
        </div>
        {error && <p className="prompt-error">{error}</p>}
        <div className="extract-actions">
          {purpose === 'extract' && (
            <div className="extract-engine" role="group" aria-label="Extract engine">
              <button
                type="button"
                className={engine === 'modnet' ? 'seg-chip active' : 'seg-chip'}
                disabled={busy}
                onClick={() => setEngine('modnet')}
              >
                Original
              </button>
              <button
                type="button"
                className={engine === 'birefnet' ? 'seg-chip active' : 'seg-chip'}
                disabled={busy}
                title="BiRefNet FP16 MLX"
                onClick={() => setEngine('birefnet')}
              >
                BiRefNet FP16
              </button>
              <button
                type="button"
                className={engine === 'birefnet-hr' ? 'seg-chip active' : 'seg-chip'}
                disabled={busy}
                title="BiRefNet HR Matting"
                onClick={() => setEngine('birefnet-hr')}
              >
                BiRefNet HR
              </button>
              <button
                type="button"
                className={engine === 'lucida' ? 'seg-chip active' : 'seg-chip'}
                disabled={busy}
                title="Lucida FP16 MLX"
                onClick={() => setEngine('lucida')}
              >
                Lucida FP16
              </button>
            </div>
          )}
          {purpose === 'crop' && (
            <div className="extract-add-wrap">
              <button
                type="button"
                className="extract-add-cosplay"
                aria-expanded={pool != null}
                disabled={busy || poolBusy}
                onClick={() => {
                  setPoolError(null)
                  setPool((open) => (open ? null : 'list'))
                }}
              >
                Add to Cosplay
              </button>
              {pool === 'list' && (
                <div className="colour-menu image-ops is-scroll extract-add-menu" role="menu" aria-label="Cosplay themes">
                  {onFlatLay && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={poolBusy}
                      onClick={() => {
                        const box = frame
                        setPool(null)
                        void (box
                          ? cropImage(src, { x: box.x, y: box.y, w: box.width, h: box.height })
                          : Promise.resolve(src)
                        ).then((image) => {
                          onFlatLay(image)
                          onCancel()
                        })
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
                      disabled={poolBusy}
                      onClick={() => {
                        setPoolError(null)
                        setPool({ id: theme.id, label: theme.label })
                      }}
                    >
                      {theme.label}
                    </button>
                  ))}
                </div>
              )}
              {pool && pool !== 'list' && (
                <div className="colour-menu pool-confirm extract-add-menu" role="dialog" aria-label="Add outfit">
                  <p>Would You Like to Add this Outfit to {pool.label} Pool.</p>
                  <div className="pool-confirm-actions">
                    <button
                      type="button"
                      disabled={poolBusy}
                      onClick={() => {
                        const themeId = pool.id
                        setPoolBusy(true)
                        setPoolError(null)
                        const box = frame
                        void (box
                          ? cropImage(src, {
                              x: box.x,
                              y: box.y,
                              w: box.width,
                              h: box.height,
                            })
                          : Promise.resolve(src)
                        )
                          .then((cropped) => clothingWithoutWearer(cropped))
                          .then((clothes) => addOutfit(themeId, clothes))
                          .then(() => {
                            setPool(null)
                            onCancel()
                          })
                          .catch((err: unknown) => {
                            setPoolError(err instanceof Error ? err.message : 'Could not add this outfit')
                          })
                          .finally(() => setPoolBusy(false))
                      }}
                    >
                      {poolBusy ? 'Adding…' : 'Confirm'}
                    </button>
                    <button
                      type="button"
                      disabled={poolBusy}
                      onClick={() => {
                        setPool('list')
                        setPoolError(null)
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                  {poolError && <p className="colour-menu-error">{poolError}</p>}
                </div>
              )}
            </div>
          )}
          <button type="button" className="seg-chip" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          {purpose === 'crop' && onFullSize && (
            <button type="button" className="extract-add-cosplay extract-full" disabled={busy} onClick={onFullSize}>
              Full size
            </button>
          )}
          <button
            type="button"
            className="prompt-submit"
            disabled={busy || !frame}
            onClick={() => {
              if (!frame) return
              onExtract({
                x: frame.x,
                y: frame.y,
                w: frame.width,
                h: frame.height,
                method: purpose === 'extract' ? engine : 'modnet',
              })
            }}
          >
            {busy ? 'Running…' : purpose === 'trim' ? 'Crop' : purpose === 'crop' ? 'Use this crop' : 'Run'}
          </button>
        </div>
        <CardResizeHandle cardRef={cardRef} />
      </div>
    </div>
  )
}

/** One 9:16 crop dialog. Await it before the photo is stored or placed. */
export function useCrop916(onFlatLay?: (src: string) => void) {
  const [src, setSrc] = useState<string | null>(null)
  const pending = useRef<((value: string | null) => void) | null>(null)

  const ask = useCallback((next: string) => {
    return new Promise<string | null>((resolve) => {
      pending.current?.(null)
      pending.current = resolve
      setSrc(next)
    })
  }, [])

  const finish = useCallback(
    async (frame: { x: number; y: number; w: number; h: number } | 'full' | null) => {
      const current = src
      const resolve = pending.current
      pending.current = null
      setSrc(null)
      if (!resolve) return
      if (!current || frame == null) {
        resolve(null)
        return
      }
      if (frame === 'full') {
        resolve(current)
        return
      }
      try {
        resolve(await cropImage(current, frame))
      } catch {
        resolve(null)
      }
    },
    [src],
  )

  const popup = src ? (
    <ExtractPopup
      purpose="crop"
      src={src}
      busy={false}
      onCancel={() => void finish(null)}
      onFullSize={() => void finish('full')}
      onFlatLay={onFlatLay}
      onExtract={(crop) => void finish(crop)}
    />
  ) : null

  return { ask, popup }
}
