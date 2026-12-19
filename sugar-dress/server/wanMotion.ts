import type { IncomingMessage, ServerResponse } from 'node:http'
import { falHostedUrl, falQueuedVideo } from './klingMotion.ts'
import { trimToWholeSeconds } from './extractLastFrame.ts'
import { alignMotionToReference, alignSpeedToReference, matchFpsToReference, mp4Facts, scaleTo720p } from './matchFps.ts'
import { saveGeneratedVideo } from './saveGenerated.ts'

export const KLING_V4_REF_MODEL = 'kling/v4/reference-to-video'
export const H3_REF_MODEL = 'minimax/h3-max/reference-to-video'
export const SEEDANCE_MODEL = 'bytedance/seedance-2.5/us/reference-to-video'
export const SEEDANCE_FAST_I2V = 'bytedance/seedance-2.0/fast/image-to-video'
export const FLUX_EDIT_MODEL = 'blackforestlabs/flux-3/edit-video'
export const KLING_V4_EDIT_MODEL = 'kling/v4/video-to-video/edit'
export const KLING_V4_FLASH_MODEL = 'kling/v4/flash/video-to-video'
export const LUMA_RAY_MODEL = 'luma/agent/ray/v3.2/video-to-video'
export const WAN_EDIT_MODEL = 'bytedance/seedance-2-5-global'
export const DUO_I2V_MODEL = 'minimax/h3-max-turbo/image-to-video'
export const DUO_REF_MODEL = 'minimax/h3-max-turbo/reference-to-video'

export function klingV4Duration(seconds: number): number {
  return Math.min(30, Math.max(3, Math.round(seconds)))
}

export function klingV4ClipError(clip: { duration: number }): string | null {
  if (clip.duration < 3 || clip.duration > 30) {
    return 'Kling v4 needs a motion video between 3 and 30 seconds.'
  }
  return null
}

const KEEP =
  'keeps the same skin color, the same clothes, the same face, and the same hands. Do not redraw the face. Do not change the skin color, the clothes, or the hands.'

export function klingV4RefBody(imageUrl: string, videoUrl: string, duration: number) {
  return {
    prompt: `@Image1 ${KEEP} The motion follows @Video1.`,
    image_urls: [imageUrl],
    video_urls: [videoUrl],
    duration,
    resolution: '720p' as const,
    aspect_ratio: '9:16' as const,
  }
}

/** H3 Max reference-to-video has 480P, 768P, and 1080P. 768P is the step nearest 720p. */
export function h3RefDuration(seconds: number): number {
  return Math.min(15, Math.max(2, Math.round(seconds)))
}

export function h3RefClipError(clip: { duration: number }, name = 'H3 Max'): string | null {
  if (clip.duration < 2 || clip.duration > 15) {
    return `${name} needs a motion video between 2 and 15 seconds.`
  }
  return null
}

export function h3RefBody(imageUrl: string, videoUrl: string, duration: number) {
  return {
    prompt: `Image 1 ${KEEP} The motion follows Video 1.`,
    prompt_expansion_mode: 'disabled',
    reference_image_urls: [imageUrl],
    reference_video_urls: [videoUrl],
    duration,
    resolution: '768P' as const,
    aspect_ratio: '9:16' as const,
  }
}

export function seedanceDuration(seconds: number): string {
  return String(Math.min(30, Math.max(4, Math.round(seconds))))
}

export function seedanceClipError(clip: { duration: number; fps: number }): string | null {
  if (clip.duration < 1.8 || clip.duration > 30.2) {
    return 'Seedance needs a motion video between 1.8 and 30.2 seconds.'
  }
  if (clip.fps < 23.5 || clip.fps > 60.5) {
    return 'Seedance needs a motion video between 24 and 60 fps.'
  }
  return null
}

export function duoImageBody(imageUrl: string, prompt: string) {
  return {
    prompt: `${prompt.trim()} The person keeps the same face, the same skin color, the same clothes, and the same hands. The camera stays still.`,
    image_url: imageUrl,
    duration: 5,
    resolution: '768P' as const,
    prompt_expansion_mode: 'disabled',
  }
}

export function duoRefBody(imageUrl: string, videoUrl: string, prompt: string) {
  return {
    prompt: `${prompt.trim()} Image 1 keeps the same skin color, the same clothes, the same face, and the same hands. The motion follows Video 1. The camera stays still.`,
    prompt_expansion_mode: 'disabled',
    reference_image_urls: [imageUrl],
    reference_video_urls: [videoUrl],
    duration: 5,
    resolution: '768P' as const,
    aspect_ratio: '9:16' as const,
  }
}

export function seedanceFastImageBody(
  imageUrl: string,
  prompt: string,
  duration: number,
  aspect: '9:16' | '16:9',
  endImageUrl?: string,
) {
  return {
    prompt: prompt.trim(),
    image_url: imageUrl,
    ...(endImageUrl ? { end_image_url: endImageUrl } : {}),
    resolution: '720p' as const,
    duration: String(Math.min(15, Math.max(4, Math.round(duration)))),
    aspect_ratio: aspect,
    generate_audio: false as const,
  }
}

export function fluxEditBody(videoUrl: string, prompt: string) {
  return {
    prompt: prompt.trim(),
    video_url: videoUrl,
  }
}

export function fluxEditClipError(clip: { duration: number }, bytes: number): string | null {
  if (!(clip.duration < 15)) return 'Flux 3 edits a video under 15 seconds.'
  if (bytes >= 50 * 1024 * 1024) return 'Flux 3 edits a video under 50 MB.'
  return null
}

export function klingEditBody(videoUrl: string, prompt: string, resolution: '720p' | '1080p') {
  return {
    prompt: `@Video1 is the source. ${prompt.trim()}`,
    video_url: videoUrl,
    resolution,
  }
}

export function klingEditClipError(clip: { duration: number; fps: number }, flash = false): string | null {
  const max = flash ? 20 : 30
  if (clip.duration < 3 || clip.duration > max) {
    return `Kling ${flash ? 'Flash ' : ''}needs a video between 3 and ${max} seconds.`
  }
  if (clip.fps < 23.9 || clip.fps > 60.05) return 'Kling needs a video between 24 and 60 fps.'
  return null
}

export function lumaDuration(seconds: number): '5s' | '10s' {
  return seconds > 5 ? '10s' : '5s'
}

export function lumaEditBody(videoUrl: string, prompt: string, duration: '5s' | '10s') {
  return {
    prompt: prompt.trim().slice(0, 6000),
    video_url: videoUrl,
    resolution: '720p' as const,
    duration,
  }
}

export function wanClipError(clip: { duration: number }, bytes: number): string | null {
  if (clip.duration < 4 || clip.duration > 30) return 'Seedance 2.5 Spicy needs a video between 4 and 30 seconds.'
  if (bytes >= 200 * 1024 * 1024) return 'Seedance 2.5 Spicy needs a video under 200 MB.'
  return null
}

const WAN_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'] as const
export type WanRatio = (typeof WAN_RATIOS)[number]

/** Whole seconds the reference already is. -1 cannot be billed. */
export function wanDuration(seconds: number): number {
  return Math.min(30, Math.max(4, Math.round(seconds)))
}

/** Closest billed ratio. adaptive is only legal on the edit path, and that path cannot be billed. */
export function wanRatio(width: number, height: number): WanRatio {
  const aspect = width > 0 && height > 0 ? width / height : 9 / 16
  let best: WanRatio = '9:16'
  let score = Infinity
  for (const name of WAN_RATIOS) {
    const [w, h] = name.split(':').map(Number)
    const delta = Math.abs(Math.log(aspect / (w / h)))
    if (delta < score) {
      score = delta
      best = name
    }
  }
  return best
}

/** Vega marks an instruction to change the clip as video editing, then requires duration -1, which icreat cannot bill. */
const WAN_EDIT_SENTENCE =
  /edit|in place|replace|change only|only the clothes|only the costume|remove the|original outfit|keep the|first frame|last frame|first image|do not |must not|does not|no change|no props|its hem|source video|old outfit|old clothes|showing through|new garment|match the reference|camera behavior|reference video|cover the chest|bare chest|bare stomach|not cropped|collarbone|stay under|the person is wearing/i

const WAN_COSTUME_SENTENCE =
  /costume:|no hat|no gloves|no belt|neckline closes|top of this costume|collar is closed|stay covered|thigh-high|micro-mini|badge|epaulette|apron|necktie|neon/i

function wanPrompt(prompt: string): string {
  const sentences = prompt
    .split(/\n+|(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean)
  const kept = sentences.filter(
    (sentence) => !WAN_EDIT_SENTENCE.test(sentence) && WAN_COSTUME_SENTENCE.test(sentence),
  )
  const body = (kept.length ? kept : sentences.filter((sentence) => !WAN_EDIT_SENTENCE.test(sentence)))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  return body || prompt.replace(/\s+/g, ' ').trim()
}

/** Concrete duration and ratio are what icreat can price. The posted text must not read as an in-place edit. */
export function wanEditBody(videoUrl: string, prompt: string, duration: number, ratio: WanRatio) {
  return {
    content: [
      { type: 'text' as const, text: wanPrompt(prompt) },
      {
        type: 'video_url' as const,
        video_url: { url: videoUrl },
        role: 'reference_video' as const,
        need_review: true,
      },
    ],
    generate_audio: false,
    ratio,
    resolution: '720p' as const,
    duration,
    watermark: false,
  }
}

function icreatRecord(data: unknown): Record<string, unknown> | null {
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null
}

/** icreat sometimes wraps the task under `data` and sometimes returns it at the top. */
function icreatTask(data: unknown): Record<string, unknown> | null {
  const row = icreatRecord(data)
  const nested = icreatRecord(row?.data)
  return nested ?? row
}

export function icreatTaskId(data: unknown): string | null {
  const task = icreatTask(data)
  const id = task?.task_id ?? task?.taskId
  return typeof id === 'string' && id ? id : null
}

export function icreatVideoUrl(data: unknown): string | null {
  const list = icreatTask(data)?.result
  if (!Array.isArray(list)) return null
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const video = item as { type?: unknown; download_url?: unknown; url?: unknown }
    if (video.type && video.type !== 'Video') continue
    if (typeof video.download_url === 'string' && video.download_url) return video.download_url
    if (typeof video.url === 'string' && video.url) return video.url
  }
  return null
}

export function seedanceBody(imageUrl: string, videoUrl: string, duration: string) {
  return {
    prompt:
      '@Image1 is only the clothes. Put those clothes on the person in @Video1. Copy the pieces, color, pattern, neckline, sleeves, length, and hardware from @Image1. Do not copy the person, face, body, pose, or background from @Image1. Keep the person, face, hair, skin color, body, and motion in @Video1. Remove the original outfit so it does not show through.',
    task: 'editing' as const,
    image_urls: [imageUrl],
    video_urls: [videoUrl],
    resolution: '720p' as const,
    duration,
    aspect_ratio: 'auto' as const,
    generate_audio: false,
  }
}

async function hostedPair(key: string, imageUrl: string, videoUrl: string) {
  const imageHosted = await falHostedUrl(
    key,
    imageUrl,
    imageUrl.includes('image/png') ? 'person.png' : 'person.jpg',
  )
  const videoHosted = await falHostedUrl(key, videoUrl, 'motion.mp4')
  return { imageHosted, videoHosted }
}

export async function klingV4Ref(key: string, imageUrl: string, videoUrl: string): Promise<string> {
  const duration = klingV4Duration((await mp4Facts(videoBytes(videoUrl))).duration)
  const { imageHosted, videoHosted } = await hostedPair(key, imageUrl, videoUrl)
  return falQueuedVideo(
    key,
    KLING_V4_REF_MODEL,
    klingV4RefBody(imageHosted, videoHosted, duration),
    'Kling v4',
  )
}

export async function h3Ref(key: string, imageUrl: string, videoUrl: string): Promise<string> {
  const duration = h3RefDuration((await mp4Facts(videoBytes(videoUrl))).duration)
  const { imageHosted, videoHosted } = await hostedPair(key, imageUrl, videoUrl)
  return falQueuedVideo(key, H3_REF_MODEL, h3RefBody(imageHosted, videoHosted, duration), 'H3 Max')
}

export async function h3TurboRef(key: string, imageUrl: string, videoUrl: string): Promise<string> {
  const duration = h3RefDuration((await mp4Facts(videoBytes(videoUrl))).duration)
  const { imageHosted, videoHosted } = await hostedPair(key, imageUrl, videoUrl)
  return falQueuedVideo(key, DUO_REF_MODEL, h3RefBody(imageHosted, videoHosted, duration), 'H3 Turbo')
}

export async function seedanceMotion(key: string, imageUrl: string, videoUrl: string): Promise<string> {
  const duration = seedanceDuration((await mp4Facts(videoBytes(videoUrl))).duration)
  const { imageHosted, videoHosted } = await hostedPair(key, imageUrl, videoUrl)
  return falQueuedVideo(key, SEEDANCE_MODEL, seedanceBody(imageHosted, videoHosted, duration), 'Seedance')
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(payload))
}

async function readBody(req: IncomingMessage): Promise<{
  image?: string
  video?: string
  first?: string
  second?: string
  prompt?: string
  engine?: string
  aspect_ratio?: string
}> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    image?: string
    video?: string
    first?: string
    second?: string
    prompt?: string
    engine?: string
    aspect_ratio?: string
  }
}

function videoBytes(uri: string): Buffer {
  const match = /^data:[^;,]+;base64,([\s\S]*)$/.exec(uri)
  if (!match) throw new Error('A photo and a motion video are required')
  return Buffer.from(match[1], 'base64')
}

async function handleFollow(
  req: IncomingMessage,
  res: ServerResponse,
  falKey: string,
  run: (key: string, image: string, video: string) => Promise<string>,
  mode: string,
  failLabel: string,
  clipError?: (clip: { duration: number; fps: number }) => string | null,
  fit: 'hold' | 'speed' = 'hold',
) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    if (!falKey) {
      sendJson(res, 500, {
        error: 'Missing FAL_KEY_STANDARD. Add it to sugar-dress/.env and restart.',
      })
      return
    }
    const body = await readBody(req)
    const image = body.image?.trim() ?? ''
    const video = body.video?.trim() ?? ''
    if (!image || !video) {
      sendJson(res, 400, { error: 'A photo and a motion video are required' })
      return
    }
    const reference = videoBytes(video)
    if (clipError) {
      const problem = clipError(await mp4Facts(reference))
      if (problem) {
        sendJson(res, 400, { error: problem })
        return
      }
    }
    const url = await run(falKey, image, video)
    const downloaded = await fetch(url)
    if (!downloaded.ok) throw new Error(`Failed to download the ${failLabel} video`)
    let bytes = Buffer.from(await downloaded.arrayBuffer())
    if (fit === 'speed') bytes = await alignSpeedToReference(bytes, reference)
    const matched = await alignMotionToReference(
      await matchFpsToReference(bytes, reference, 'hold'),
      reference,
    )
    await saveGeneratedVideo(matched, { mode })
    sendJson(res, 200, {
      src: `data:video/mp4;base64,${matched.toString('base64')}`,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : `${failLabel} failed`
    console.error(`${failLabel}: ${message}`)
    sendJson(res, 502, { error: message })
  }
}

export function handleKlingV4Ref(req: IncomingMessage, res: ServerResponse, falKey: string) {
  return handleFollow(req, res, falKey, klingV4Ref, 'kling-v4-ref', 'Kling v4', klingV4ClipError)
}

export function handleH3Ref(req: IncomingMessage, res: ServerResponse, falKey: string) {
  return handleFollow(req, res, falKey, h3Ref, 'h3-ref', 'H3 Max', h3RefClipError, 'speed')
}

export function handleH3TurboRef(req: IncomingMessage, res: ServerResponse, falKey: string) {
  return handleFollow(
    req,
    res,
    falKey,
    h3TurboRef,
    'h3-turbo-ref',
    'H3 Turbo',
    (clip) => h3RefClipError(clip, 'H3 Max Turbo'),
    'speed',
  )
}

export function handleSeedance(req: IncomingMessage, res: ServerResponse, falKey: string) {
  return handleFollow(req, res, falKey, seedanceMotion, 'seedance', 'Seedance', seedanceClipError)
}

async function icreatQueuedVideo(key: string, model: string, body: unknown): Promise<string> {
  const start = await fetch(`https://api.icreat.ai/v1/task/submit/${model}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const started = (await start.json().catch(() => null)) as unknown
  const taskId = icreatTaskId(started)
  if (!start.ok || !taskId) throw new Error(icreatMessage(started, start.status))
  const deadline = Date.now() + 20 * 60 * 1000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const poll = await fetch('https://api.icreat.ai/v1/task/result', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ task_id: taskId }),
    })
    const data = icreatTask(await poll.json().catch(() => null))
    if (!poll.ok) throw new Error(icreatMessage(data, poll.status))
    if (data?.status === 'SUCCEEDED') {
      const url = icreatVideoUrl(data)
      if (!url) throw new Error('Seedance 2.5 Spicy returned no video')
      return url
    }
    if (
      data?.status === 'FAILED' ||
      data?.status === 'CANCELLED' ||
      data?.status === 'CANCELED' ||
      data?.status === 'EXPIRED'
    ) {
      throw new Error(icreatMessage(data, poll.status))
    }
  }
  throw new Error('Seedance 2.5 Spicy timed out')
}

function icreatText(value: unknown): string {
  if (typeof value === 'string') return value && value !== 'Success!' ? value : ''
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const row = value as { message?: unknown; msg?: unknown }
  if (typeof row.message === 'string' && row.message && row.message !== 'Success!') return row.message
  if (typeof row.msg === 'string' && row.msg) return row.msg
  return ''
}

function icreatMessage(data: unknown, status: number): string {
  const row = icreatTask(data)
  if (!row) return `Seedance 2.5 Spicy failed (${status})`
  const detail =
    icreatText(row.error_message) || icreatText(row.error) || icreatText(row.reason) || icreatText(row.message)
  const code = typeof row.error_code === 'string' ? row.error_code : ''
  if (detail && code && !detail.includes(code)) return `${detail} (${code})`
  if (detail) return detail
  if (code) return code
  return `Seedance 2.5 Spicy failed (${status})`
}

export async function handleFluxEdit(
  req: IncomingMessage,
  res: ServerResponse,
  falKey: string,
  icreatKey = '',
) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    if (!falKey) {
      sendJson(res, 500, {
        error: 'Missing FAL_KEY_STANDARD. Add it to sugar-dress/.env and restart.',
      })
      return
    }
    const body = await readBody(req)
    const video = body.video?.trim() ?? ''
    const prompt = body.prompt?.trim() ?? ''
    const engine =
      body.engine === 'kling' || body.engine === 'flash' || body.engine === 'ray' || body.engine === 'seedance'
        ? body.engine
        : 'flux'
    if (!video || !prompt) {
      sendJson(res, 400, { error: 'A video and a prompt are required' })
      return
    }
    if (engine === 'seedance' && !icreatKey) {
      sendJson(res, 500, { error: 'Missing ICREAT_API_KEY. Add it to sugar-dress/.env and restart.' })
      return
    }
    const reference = videoBytes(video)
    const facts = await mp4Facts(reference)
    const problem =
      engine === 'kling' || engine === 'flash'
        ? klingEditClipError(facts, engine === 'flash')
        : engine === 'flux'
          ? fluxEditClipError(facts, reference.length)
          : engine === 'seedance'
            ? wanClipError(facts, reference.length)
            : null
    if (problem) {
      sendJson(res, 400, { error: problem })
      return
    }
    const upload =
      engine === 'seedance'
        ? `data:video/mp4;base64,${(await scaleTo720p(reference, true)).toString('base64')}`
        : video
    const hosted = await falHostedUrl(falKey, upload, 'clip.mp4')
    const job =
      engine === 'kling'
        ? { model: KLING_V4_EDIT_MODEL, body: klingEditBody(hosted, prompt, '720p'), label: 'Kling v4', mode: 'kling-edit' }
        : engine === 'flash'
          ? { model: KLING_V4_FLASH_MODEL, body: klingEditBody(hosted, prompt, '720p'), label: 'Kling Flash', mode: 'kling-flash' }
          : engine === 'ray'
            ? {
                model: LUMA_RAY_MODEL,
                body: lumaEditBody(hosted, prompt, lumaDuration(facts.duration)),
                label: 'Luma Ray',
                mode: 'luma-ray',
              }
            : engine === 'seedance'
              ? {
                  model: WAN_EDIT_MODEL,
                  body: wanEditBody(hosted, prompt, wanDuration(facts.duration), wanRatio(facts.width, facts.height)),
                  label: 'Seedance 2.5 Spicy',
                  mode: 'seedance-spicy',
                }
              : { model: FLUX_EDIT_MODEL, body: fluxEditBody(hosted, prompt), label: 'Flux 3', mode: 'flux-edit' }
    const url =
      engine === 'seedance'
        ? await icreatQueuedVideo(icreatKey, job.model, job.body)
        : await falQueuedVideo(falKey, job.model, job.body, job.label)
    const downloaded = await fetch(url)
    if (!downloaded.ok) throw new Error(`Failed to download the ${job.label} video`)
    const matched = await matchFpsToReference(Buffer.from(await downloaded.arrayBuffer()), reference, 'hold')
    await saveGeneratedVideo(matched, { mode: job.mode })
    sendJson(res, 200, { src: `data:video/mp4;base64,${matched.toString('base64')}` })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Video edit failed'
    console.error(`Video edit: ${message}`)
    sendJson(res, 502, { error: message })
  }
}

async function downloadMp4(url: string): Promise<Buffer> {
  const downloaded = await fetch(url)
  if (!downloaded.ok) throw new Error('Failed to download the duo video')
  return Buffer.from(await downloaded.arrayBuffer())
}

export async function handleDuoMotion(req: IncomingMessage, res: ServerResponse, falKey: string) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    if (!falKey) {
      sendJson(res, 500, {
        error: 'Missing FAL_KEY_STANDARD. Add it to sugar-dress/.env and restart.',
      })
      return
    }
    const body = await readBody(req)
    const first = body.first?.trim() ?? ''
    const second = body.second?.trim() ?? ''
    const prompt = body.prompt?.trim() ?? ''
    if (!first || !second) {
      sendJson(res, 400, { error: 'Two photos are required' })
      return
    }
    if (!prompt) {
      sendJson(res, 400, { error: 'A motion prompt is required' })
      return
    }
    const firstHosted = await falHostedUrl(falKey, first, first.includes('image/png') ? 'one.png' : 'one.jpg')
    const firstUrl = await falQueuedVideo(falKey, DUO_I2V_MODEL, duoImageBody(firstHosted, prompt), 'Duo motion')
    const firstCut = await trimToWholeSeconds(await downloadMp4(firstUrl), 6)
    const motionHosted = await falHostedUrl(
      falKey,
      `data:video/mp4;base64,${firstCut.toString('base64')}`,
      'motion.mp4',
    )
    const secondHosted = await falHostedUrl(
      falKey,
      second,
      second.includes('image/png') ? 'two.png' : 'two.jpg',
    )
    const secondUrl = await falQueuedVideo(
      falKey,
      DUO_REF_MODEL,
      duoRefBody(secondHosted, motionHosted, prompt),
      'Duo motion',
    )
    const secondMatched = await alignMotionToReference(
      await matchFpsToReference(await downloadMp4(secondUrl), firstCut, 'hold'),
      firstCut,
    )
    await saveGeneratedVideo(firstCut, { mode: 'duo-motion' })
    await saveGeneratedVideo(secondMatched, { mode: 'duo-motion' })
    sendJson(res, 200, {
      first: `data:video/mp4;base64,${firstCut.toString('base64')}`,
      second: `data:video/mp4;base64,${secondMatched.toString('base64')}`,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Duo motion failed'
    console.error(`Duo motion: ${message}`)
    sendJson(res, 502, { error: message })
  }
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('wanMotion')
if (isDirectRun) {
  const kling = klingV4RefBody('img', 'vid', klingV4Duration(6.04))
  const h3 = h3RefBody('img', 'vid', h3RefDuration(6.04))
  if (
    kling.resolution !== '720p' ||
    kling.duration !== 6 ||
    kling.aspect_ratio !== '9:16' ||
    kling.image_urls[0] !== 'img' ||
    kling.video_urls[0] !== 'vid' ||
    !kling.prompt.includes('skin color') ||
    !kling.prompt.includes('clothes') ||
    !kling.prompt.includes('face') ||
    !kling.prompt.includes('hands') ||
    !kling.prompt.includes('@Video1') ||
    klingV4Duration(2.2) !== 3 ||
    klingV4ClipError({ duration: 6 }) !== null ||
    klingV4ClipError({ duration: 2 }) === null ||
    KLING_V4_REF_MODEL !== 'kling/v4/reference-to-video' ||
    h3.resolution !== '768P' ||
    h3.duration !== 6 ||
    h3.aspect_ratio !== '9:16' ||
    h3.prompt_expansion_mode !== 'disabled' ||
    h3.reference_image_urls[0] !== 'img' ||
    h3.reference_video_urls[0] !== 'vid' ||
    !h3.prompt.includes('skin color') ||
    !h3.prompt.includes('hands') ||
    !h3.prompt.includes('Video 1') ||
    h3RefDuration(1.2) !== 2 ||
    h3RefDuration(16) !== 15 ||
    h3RefClipError({ duration: 6 }) !== null ||
    h3RefClipError({ duration: 1 }) === null ||
    H3_REF_MODEL !== 'minimax/h3-max/reference-to-video'
  ) {
    throw new Error('follow motion')
  }
  const seedance = seedanceBody('img', 'vid', seedanceDuration(6.04))
  if (
    seedance.resolution !== '720p' ||
    seedance.duration !== '6' ||
    seedance.aspect_ratio !== 'auto' ||
    seedance.generate_audio !== false ||
    seedance.task !== 'editing' ||
    seedance.image_urls[0] !== 'img' ||
    seedance.video_urls[0] !== 'vid' ||
    !seedance.prompt.includes('@Image1 is only the clothes') ||
    !seedance.prompt.includes('@Video1') ||
    seedance.prompt.includes('the same clothes') ||
    seedanceDuration(3.2) !== '4' ||
    seedanceDuration(30.4) !== '30' ||
    seedanceClipError({ duration: 6, fps: 24 }) !== null ||
    seedanceClipError({ duration: 1, fps: 24 }) === null ||
    seedanceClipError({ duration: 6, fps: 16 }) === null ||
    SEEDANCE_MODEL !== 'bytedance/seedance-2.5/us/reference-to-video'
  ) {
    throw new Error('follow motion')
  }
  const fast = seedanceFastImageBody('img', 'wave', 6, '9:16', 'img')
  const open = seedanceFastImageBody('img', 'wave', 3, '16:9')
  if (
    fast.prompt !== 'wave' ||
    fast.image_url !== 'img' ||
    fast.end_image_url !== 'img' ||
    fast.resolution !== '720p' ||
    fast.duration !== '6' ||
    fast.aspect_ratio !== '9:16' ||
    fast.generate_audio !== false ||
    open.duration !== '4' ||
    open.aspect_ratio !== '16:9' ||
    'end_image_url' in open ||
    SEEDANCE_FAST_I2V !== 'bytedance/seedance-2.0/fast/image-to-video'
  ) {
    throw new Error('seedance fast')
  }
  const duoLead = duoImageBody('img', 'a slow turn')
  const duoFollow = duoRefBody('img', 'vid', 'a slow turn')
  if (
    duoLead.duration !== 5 ||
    duoLead.resolution !== '768P' ||
    duoLead.prompt_expansion_mode !== 'disabled' ||
    duoLead.image_url !== 'img' ||
    !duoLead.prompt.startsWith('a slow turn') ||
    duoFollow.duration !== 5 ||
    duoFollow.resolution !== '768P' ||
    duoFollow.aspect_ratio !== '9:16' ||
    duoFollow.reference_image_urls[0] !== 'img' ||
    duoFollow.reference_video_urls[0] !== 'vid' ||
    !duoFollow.prompt.startsWith('a slow turn') ||
    !duoFollow.prompt.includes('Video 1') ||
    DUO_I2V_MODEL !== 'minimax/h3-max-turbo/image-to-video' ||
    DUO_REF_MODEL !== 'minimax/h3-max-turbo/reference-to-video'
  ) {
    throw new Error('duo motion')
  }
  const flux = fluxEditBody('vid', '  change the dress  ')
  if (
    flux.prompt !== 'change the dress' ||
    flux.video_url !== 'vid' ||
    'image_url' in flux ||
    fluxEditClipError({ duration: 6 }, 1000) !== null ||
    fluxEditClipError({ duration: 15 }, 1000) === null ||
    fluxEditClipError({ duration: 6 }, 50 * 1024 * 1024) === null ||
    FLUX_EDIT_MODEL !== 'blackforestlabs/flux-3/edit-video'
  ) {
    throw new Error('flux edit')
  }
  const klingEdit = klingEditBody('vid', 'change the dress', '1080p')
  const flash = klingEditBody('vid', 'change the dress', '720p')
  const ray = lumaEditBody('vid', 'change the dress', lumaDuration(6))
  if (
    klingEdit.video_url !== 'vid' ||
    klingEdit.resolution !== '1080p' ||
    !klingEdit.prompt.startsWith('@Video1 is the source.') ||
    flash.resolution !== '720p' ||
    ray.video_url !== 'vid' ||
    ray.resolution !== '720p' ||
    ray.duration !== '10s' ||
    lumaDuration(4) !== '5s' ||
    klingEditClipError({ duration: 6, fps: 24 }) !== null ||
    klingEditClipError({ duration: 2, fps: 24 }) === null ||
    klingEditClipError({ duration: 25, fps: 24 }, true) === null ||
    KLING_V4_EDIT_MODEL !== 'kling/v4/video-to-video/edit' ||
    KLING_V4_FLASH_MODEL !== 'kling/v4/flash/video-to-video' ||
    LUMA_RAY_MODEL !== 'luma/agent/ray/v3.2/video-to-video'
  ) {
    throw new Error('video edit models')
  }
  const wan = wanEditBody(
    'vid',
    [
      'Cover the chest and the stomach with the top.',
      'Edit this video in place. Replace only the clothes.',
      'Remove the original outfit completely.',
      'Only the clothes change.',
      'Keep the original motion and the original timing.',
      'The first frame and the last frame stay the same moment as the source video.',
      'Do not change the face.',
      'a navy police costume with a micro-mini skirt.',
    ].join(' '),
    wanDuration(5.2),
    wanRatio(720, 1280),
  )
  const posted = wan.content[0].text
  if (
    !posted.includes('a navy police costume with a micro-mini skirt.') ||
    posted.includes('Cover the chest') ||
    posted.includes('The person is wearing') ||
    /edit|in place|replace|remove the|only the clothes|keep the|first frame|last frame|first image|do not |source video|cover the chest|match the reference|camera behavior|reference video/i.test(
      posted,
    ) ||
    wan.content[1].role !== 'reference_video' ||
    wan.content[1].video_url.url !== 'vid' ||
    wan.content[1].need_review !== true ||
    wan.generate_audio !== false ||
    wan.ratio !== '9:16' ||
    wanRatio(1280, 720) !== '16:9' ||
    wan.resolution !== '720p' ||
    wan.duration !== 5 ||
    wanDuration(3.2) !== 4 ||
    wanDuration(30.4) !== 30 ||
    wan.watermark !== false ||
    wanClipError({ duration: 6 }, 1000) !== null ||
    wanClipError({ duration: 3.2 }, 1000) === null ||
    wanClipError({ duration: 31 }, 1000) === null ||
    wanClipError({ duration: 6 }, 200 * 1024 * 1024) === null ||
    WAN_EDIT_MODEL !== 'bytedance/seedance-2-5-global' ||
    icreatTaskId({ message: 'Success!', data: { task_id: 'task-1' } }) !== 'task-1' ||
    icreatTaskId({ task_id: 'task-2' }) !== 'task-2' ||
    icreatVideoUrl({
      data: { result: [{ type: 'Video', url: 'https://example.invalid/a.mp4', download_url: 'https://example.invalid/b.mp4' }] },
    }) !== 'https://example.invalid/b.mp4' ||
    icreatMessage(
      { status: 'FAILED', error_code: 'ref_video_invalid', error_message: 'failed to probe reference media [0]', result: [] },
      200,
    ) !== 'failed to probe reference media [0] (ref_video_invalid)'
  ) {
    throw new Error('wan edit')
  }
  console.log('wanMotion ok')
}
