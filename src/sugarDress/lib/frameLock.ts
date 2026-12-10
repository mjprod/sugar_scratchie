export function lockedFrame(frame: number, count: number) {
  if (count < 1) return 0
  return Math.min(count - 1, Math.max(0, Math.round(frame)))
}

function videoOf(id: string) {
  const video = document.querySelector(`[data-item-id="${CSS.escape(id)}"] video`)
  return video instanceof HTMLVideoElement ? video : null
}

export function pauseVideo(id: string) {
  const video = videoOf(id)
  if (!video || video.paused) return
  video.pause()
}

/** Snap the partner only after it is visibly behind or ahead. */
export function lockedPlayTime(leader: number, partner: number, duration: number) {
  if (!(duration > 0)) return null
  const next = Math.min(duration, Math.max(0, leader))
  return Math.abs(partner - next) > 0.08 ? next : null
}

export function playVideo(id: string, time: number) {
  const video = videoOf(id)
  if (!video || !video.paused) return
  const next = lockedPlayTime(time, video.currentTime, video.duration)
  if (next != null) video.currentTime = next
  void video.play().catch(() => {})
}

/** Step backward one tick. 0 means the reverse pass is finished. */
export function boomerangTime(current: number, delta: number) {
  if (!(delta > 0)) return Math.max(0, current)
  return Math.max(0, current - delta)
}

/** How far to step once both pictures are ready. 0 waits for the next frame. */
export function reverseStep(elapsed: number, frame: number) {
  if (!(frame > 0) || elapsed < frame) return 0
  return frame
}

export function notifyPlayback(id: string, action: 'pause' | 'reverse' | 'forward' | number) {
  videoOf(id)?.dispatchEvent(new CustomEvent('sugar-playback', { detail: action }))
}

/** Length after a one-second tail cut. Null when the cut would end under 5 seconds. */
export function tailKeep(duration: number, floor = 5, cut = 1) {
  const next = duration - cut
  if (!(next >= floor - 0.04)) return null
  return next
}

export function videoDuration(id: string) {
  const video = videoOf(id)
  return video?.duration ?? 0
}

export function notifyTrim(id: string) {
  videoOf(id)?.dispatchEvent(new CustomEvent('sugar-trim'))
}

/** Same timestamp on the partner, so both pictures move at the same speed. */
export function syncLockedTime(partnerId: string, time: number) {
  const video = videoOf(partnerId)
  if (!video || !(video.duration > 0)) return
  if (!video.paused) video.pause()
  video.currentTime = Math.min(video.duration, Math.max(0, time))
}

const entry = (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? ''
if (entry && entry.endsWith('frameLock.ts')) {
  if (lockedFrame(5, 3) !== 2 || lockedFrame(-4, 10) !== 0 || lockedFrame(1.2, 8) !== 1) {
    throw new Error('frameLock')
  }
  if (lockedPlayTime(1, 1.02, 5) !== null || lockedPlayTime(1, 1.2, 5) !== 1 || lockedPlayTime(6, 0, 5) !== 5) {
    throw new Error('frameLock play')
  }
  if (boomerangTime(1, 0.25) !== 0.75 || boomerangTime(0.1, 0.5) !== 0) throw new Error('boomerang')
  if (reverseStep(0.01, 1 / 24) !== 0 || reverseStep(0.05, 1 / 24) !== 1 / 24) throw new Error('reverse step')
  if (tailKeep(6) !== 5 || tailKeep(7) !== 6 || tailKeep(5) !== null || tailKeep(5.5) !== null) {
    throw new Error('trim tail')
  }
  console.log('frameLock ok')
}
