import { useState } from 'react'
import type { CanvasItem } from '../types'
import {
  CHAIN_PORT_GAP_PX,
  edgeKey,
  portPoint,
  type ChainEdge,
  type Side,
} from '../lib/laneChain'

type Props = {
  items: CanvasItem[]
  edges: ChainEdge[]
  scale: number
  selectedEdgeFromId: string | null
  preview: {
    x1: number
    y1: number
    x2: number
    y2: number
    fromSide: Side
  } | null
  onSelectEdge: (fromId: string, toId: string) => void
  onClothesOn: (fromId: string, toId: string) => void
  onVideoClothesOn: (fromId: string, toId: string, prompt: string | null) => void
  onMergeIn: (fromId: string, toId: string) => void
  onFrameLock: (fromId: string, toId: string) => void
  onLiquify: (fromId: string, toId: string) => void
  onSeedanceMotion: (fromId: string, toId: string) => void
  onMatchColour: (fromId: string, toId: string) => void
  onSaveCouple: (fromId: string, toId: string) => void
  clothesBusy?: boolean
  colourBusy?: boolean
}

function outward(side: Side, x: number, y: number, d: number) {
  switch (side) {
    case 'top':
      return { x, y: y - d }
    case 'right':
      return { x: x + d, y }
    case 'bottom':
      return { x, y: y + d }
    case 'left':
      return { x: x - d, y }
  }
}

/** Keep the handle short enough that a port facing away from the other image does not loop. */
function bend(side: Side, x: number, y: number, tx: number, ty: number, ui: number) {
  const dir = outward(side, 0, 0, 1)
  const ahead = (tx - x) * dir.x + (ty - y) * dir.y
  const dist = Math.hypot(tx - x, ty - y)
  const cap = 72 * ui
  const min = 18 * ui
  let stretch = Math.min(Math.max(dist * 0.35, min), cap)
  if (ahead < stretch) stretch = Math.max(min, ahead * 0.45)
  return outward(side, x, y, stretch)
}

function curveMid(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  fromSide: Side,
  toSide: Side,
  ui: number,
) {
  const c1 = bend(fromSide, x1, y1, x2, y2, ui)
  const c2 = bend(toSide, x2, y2, x1, y1, ui)
  return {
    x: 0.125 * x1 + 0.375 * c1.x + 0.375 * c2.x + 0.125 * x2,
    y: 0.125 * y1 + 0.375 * c1.y + 0.375 * c2.y + 0.125 * y2,
  }
}

function curvePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  fromSide: Side,
  toSide: Side,
  ui: number,
): string {
  const c1 = bend(fromSide, x1, y1, x2, y2, ui)
  const c2 = bend(toSide, x2, y2, x1, y1, ui)
  return `M ${x1} ${y1} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${x2} ${y2}`
}

export function ChainOverlay({
  items,
  edges,
  scale,
  selectedEdgeFromId,
  preview,
  onSelectEdge,
  onClothesOn,
  onVideoClothesOn,
  onMergeIn,
  onFrameLock,
  onLiquify,
  onSeedanceMotion,
  onMatchColour,
  onSaveCouple,
  clothesBusy = false,
  colourBusy = false,
}: Props) {
  const [clothesEdge, setClothesEdge] = useState<string | null>(null)
  const [clothesPrompt, setClothesPrompt] = useState('')
  const [clothesMode, setClothesMode] = useState<'prompt' | 'reference'>('prompt')
  const byId = new Map(items.map((item) => [item.id, item]))
  const gap = CHAIN_PORT_GAP_PX / Math.max(scale, 0.001)

  const ui = 1 / Math.max(scale, 0.001)

  return (
    <>
    <svg className="chain-overlay" aria-hidden>
      <defs>
        <marker
          id="chain-arrow"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 0 L 10 5 L 0 10 z" className="chain-arrow-head" />
        </marker>
        <marker
          id="chain-arrow-selected"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 0 L 10 5 L 0 10 z" className="chain-arrow-head is-selected" />
        </marker>
      </defs>

      {edges.map(({ fromId, toId, fromSide, toSide }) => {
        const from = byId.get(fromId)
        const to = byId.get(toId)
        if (!from || !to) return null
        const a = portPoint(from, fromSide, gap)
        const b = portPoint(to, toSide, gap)
        const d = curvePath(a.x, a.y, b.x, b.y, fromSide, toSide, ui)
        const selected = selectedEdgeFromId === edgeKey(fromId, toId)
        return (
          <g key={`${fromId}-${toId}`}>
            <path
              className="chain-edge-hit"
              d={d}
              strokeWidth={16 * ui}
              onPointerDown={(e) => {
                e.stopPropagation()
                e.preventDefault()
                onSelectEdge(fromId, toId)
              }}
            />
            <path
              className={selected ? 'chain-edge is-selected' : 'chain-edge'}
              d={d}
              strokeWidth={(selected ? 3.5 : 2.5) * ui}
              markerEnd={
                selected ? 'url(#chain-arrow-selected)' : 'url(#chain-arrow)'
              }
            />
          </g>
        )
      })}

      {preview && (
        <path
          className="chain-edge is-preview"
          d={curvePath(
            preview.x1,
            preview.y1,
            preview.x2,
            preview.y2,
            preview.fromSide,
            preview.fromSide === 'left'
              ? 'right'
              : preview.fromSide === 'right'
                ? 'left'
                : preview.fromSide === 'top'
                  ? 'bottom'
                  : 'top',
            ui,
          )}
          markerEnd="url(#chain-arrow)"
        />
      )}
    </svg>
    {edges.map(({ fromId, toId, fromSide, toSide }) => {
      const from = byId.get(fromId)
      const to = byId.get(toId)
      if (!from || !to) return null
      const a = portPoint(from, fromSide, gap)
      const b = portPoint(to, toSide, gap)
      const mid = curveMid(a.x, a.y, b.x, b.y, fromSide, toSide, ui)
      const fromVideo = from.kind === 'video'
      const toVideo = to.kind === 'video'
      const matchMotion = fromVideo !== toVideo
      const mergeButton = (
        <button
          type="button"
          className="chain-match chain-merge"
          title="Shrink the first one onto the second and stack it on top"
          style={{
            left: mid.x,
            top: fromVideo && toVideo ? mid.y - 4 * ui : mid.y - 8 * ui,
            transform: `translate(-50%, -100%) scale(${ui})`,
          }}
          onPointerDown={(e) => {
            e.stopPropagation()
          }}
          onClick={(e) => {
            e.stopPropagation()
            onMergeIn(fromId, toId)
          }}
        >
          Merge In
        </button>
      )
      if (fromVideo && toVideo) {
        return (
          <span key={`actions-${fromId}-${toId}`}>
            {mergeButton}
            <button
              type="button"
              className="chain-match"
              title="Stack the first video on the second. Dragging either frame arrow moves both to that frame."
              style={{
                left: mid.x,
                top: mid.y + 8 * ui,
                transform: `translate(-50%, 0) scale(${ui})`,
              }}
              onPointerDown={(e) => {
                e.stopPropagation()
              }}
              onClick={(e) => {
                e.stopPropagation()
                onFrameLock(fromId, toId)
              }}
            >
              Frame Lock
            </button>
          </span>
        )
      }
      if (matchMotion) {
        return (
          <span key={`actions-${fromId}-${toId}`}>
            {!fromVideo && toVideo && (
              <>
                <button
                  type="button"
                  className="chain-match"
                  title="The image is the clothes. Put those clothes on the person in the video at 720p. Choose a prompt, or use the photo as the only clothes reference."
                  aria-expanded={clothesEdge === `${fromId}-${toId}`}
                  disabled={clothesBusy}
                  style={{
                    left: mid.x,
                    top: mid.y - 52 * ui,
                    transform: `translate(-50%, -100%) scale(${ui})`,
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    const edgeKey = `${fromId}-${toId}`
                    setClothesEdge(clothesEdge === edgeKey ? null : edgeKey)
                  }}
                >
                  Clothes On
                </button>
                {clothesEdge === `${fromId}-${toId}` && (
                  <form
                    className="chain-duo-card"
                    style={{
                      left: mid.x,
                      top: mid.y - 88 * ui,
                      transform: `translate(-50%, -100%) scale(${ui})`,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onSubmit={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      if (clothesBusy) return
                      if (clothesMode === 'prompt') {
                        const text = clothesPrompt.trim()
                        if (!text) return
                        setClothesEdge(null)
                        onVideoClothesOn(fromId, toId, text)
                        return
                      }
                      setClothesEdge(null)
                      onVideoClothesOn(fromId, toId, null)
                    }}
                  >
                    <div className="chain-duo-modes">
                      <button
                        type="button"
                        className="chain-tier"
                        aria-pressed={clothesMode === 'prompt'}
                        disabled={clothesBusy}
                        onClick={(e) => {
                          e.stopPropagation()
                          setClothesMode('prompt')
                        }}
                      >
                        Prompt
                      </button>
                      <button
                        type="button"
                        className="chain-tier"
                        aria-pressed={clothesMode === 'reference'}
                        disabled={clothesBusy}
                        onClick={(e) => {
                          e.stopPropagation()
                          setClothesMode('reference')
                        }}
                      >
                        Reference
                      </button>
                    </div>
                    {clothesMode === 'prompt' && (
                      <textarea
                        aria-label="Clothes prompt"
                        placeholder="Your prompt"
                        value={clothesPrompt}
                        disabled={clothesBusy}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setClothesPrompt(e.target.value)}
                      />
                    )}
                    <button
                      type="submit"
                      className="chain-tier"
                      disabled={clothesBusy || (clothesMode === 'prompt' && !clothesPrompt.trim())}
                    >
                      Confirm
                    </button>
                  </form>
                )}
              </>
            )}
            {mergeButton}
            {!fromVideo && toVideo && (
              <button
                type="button"
                className="chain-match"
                title="Use the clothes in the image. Grok puts those clothes on the person in the video."
                disabled={clothesBusy}
                style={{
                  left: mid.x,
                  top: mid.y + 8 * ui,
                  transform: `translate(-50%, 0) scale(${ui})`,
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  onSeedanceMotion(fromId, toId)
                }}
              >
                Grok Motion
              </button>
            )}
          </span>
        )
      }
      return (
        <span key={`actions-${fromId}-${toId}`}>
          <button
            type="button"
            className="chain-match chain-merge"
            title="Stack image 1 on image 2, then push image 1 while image 2 shows through"
            style={{
              left: mid.x,
              top: mid.y - 36 * ui,
              transform: `translate(-50%, -100%) scale(${ui})`,
            }}
            onPointerDown={(e) => {
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.stopPropagation()
              onLiquify(fromId, toId)
            }}
          >
            Liquify
          </button>
          {mergeButton}
          <button
            type="button"
            className="chain-match"
            title="Put the clothes in the first image onto the person in the second image."
            disabled={clothesBusy}
            style={{
              left: mid.x,
              top: mid.y + 8 * ui,
              transform: `translate(-50%, 0) scale(${ui})`,
            }}
            onPointerDown={(e) => {
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.stopPropagation()
              onClothesOn(fromId, toId)
            }}
          >
            Clothes On
          </button>
          <button
            type="button"
            className="chain-match"
            title="Match the colour of the second image to the first image."
            disabled={colourBusy}
            style={{
              left: mid.x,
              top: mid.y + 40 * ui,
              transform: `translate(-50%, 0) scale(${ui})`,
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              onMatchColour(fromId, toId)
            }}
          >
            Match colour
          </button>
          <button
            type="button"
            className="chain-match"
            title="Save both images to her gallery as one couple: first is the before, second is the after."
            style={{
              left: mid.x,
              top: mid.y + 72 * ui,
              transform: `translate(-50%, 0) scale(${ui})`,
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              onSaveCouple(fromId, toId)
            }}
          >
            Save couple
          </button>
        </span>
      )
    })}
    </>
  )
}
