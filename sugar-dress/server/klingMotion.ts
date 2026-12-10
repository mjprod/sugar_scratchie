import type { IncomingMessage, ServerResponse } from 'node:http'
import { saveGeneratedVideo } from './saveGenerated.ts'

const POLL_MS = 2000
// Wan Motion ran past 8 minutes and the request was dropped while Fal was still working.
const MAX_WAIT_MS = 20 * 60 * 1000

export type MotionTier = 'standard' | 'pro'

type MotionBody = { image?: string; video?: string; tier?: string }

export function klingMotionModel(tier: MotionTier): string {
  return tier === 'pro'
    ? 'fal-ai/kling-video/v3/pro/motion-control'
    : 'fal-ai/kling-video/v3/standard/motion-control'
}

export function motionTier(value: string | undefined): MotionTier {
  return value === 'pro' ? 'pro' : 'standard'
}

const FACE_LOCK =
  '@Element1 keeps the same face and the same skin color as the reference image. Same eyes, nose, mouth, and jaw. Do not redraw the face. Do not change the skin tone.'

export function dataUriBytes(uri: string): { mime: string; bytes: Buffer } | null {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(uri)
  if (!match?.[2]) return null
  return {
    mime: match[1] || 'application/octet-stream',
    bytes: Buffer.from(match[3], 'base64'),
  }
}

export async function falHostedUrl(key: string, source: string, fileName: string): Promise<string> {
  if (/^https?:\/\//i.test(source)) return source
  const file = dataUriBytes(source)
  if (!file) throw new Error('Match motion needs the photo and the video as files')
  const init = await fetch('https://rest.alpha.fal.ai/storage/upload/initiate', {
    method: 'POST',
    headers: {
      Authorization: `Key ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file_name: fileName, content_type: file.mime }),
  })
  const info = (await readJson(init)) as { upload_url?: string; file_url?: string }
  if (!init.ok || !info.upload_url || !info.file_url) {
    throw new Error(falMessage(info, init.status))
  }
  const put = await fetch(info.upload_url, {
    method: 'PUT',
    headers: { 'Content-Type': file.mime },
    body: new Uint8Array(file.bytes),
  })
  if (!put.ok) throw new Error('Failed to upload media')
  return info.file_url
}

export function klingMotionBody(imageUrl: string, videoUrl: string) {
  return {
    image_url: imageUrl,
    video_url: videoUrl,
    character_orientation: 'video' as const,
    keep_original_sound: true,
    prompt: FACE_LOCK,
    elements: [
      {
        frontal_image_url: imageUrl,
        reference_image_urls: [imageUrl],
      },
    ],
  }
}

/** Queue status. Unknown values keep waiting until the deadline. */
export function falQueuePhase(status: string | undefined): 'wait' | 'done' | 'fail' {
  if (status === 'COMPLETED') return 'done'
  if (status === 'FAILED' || status === 'ERROR') return 'fail'
  return 'wait'
}

function falMessage(data: unknown, status: number, label = 'Kling motion'): string {
  if (!data || typeof data !== 'object') return `${label} failed (${status})`
  const row = data as { error?: unknown; message?: string; detail?: unknown }
  if (typeof row.error === 'string' && row.error) return row.error
  if (typeof row.message === 'string' && row.message) return row.message
  if (typeof row.detail === 'string' && row.detail) return row.detail
  if (Array.isArray(row.detail)) {
    const msg = row.detail
      .map((item) =>
        item && typeof item === 'object' && 'msg' in item
          ? String((item as { msg: unknown }).msg)
          : '',
      )
      .filter(Boolean)
    const unique = [...new Set(msg)].join('; ')
    if (unique) return unique
  }
  return `${label} failed (${status})`
}

export async function falQueuedVideo(
  key: string,
  model: string,
  body: unknown,
  label: string,
): Promise<string> {
  const start = await fetch(`https://queue.fal.run/${model}`, {
    method: 'POST',
    headers: {
      Authorization: `Key ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const started = (await readJson(start)) as {
    status_url?: string
    response_url?: string
  }
  if (!start.ok || !started.status_url || !started.response_url) {
    throw new Error(falMessage(started, start.status, label))
  }
  const deadline = Date.now() + MAX_WAIT_MS
  let pollFailures = 0
  while (Date.now() < deadline) {
    const poll = await fetch(started.status_url, {
      headers: { Authorization: `Key ${key}` },
    })
    const row = (await readJson(poll)) as { status?: string }
    if (!poll.ok) {
      pollFailures += 1
      if (pollFailures >= 5) throw new Error(falMessage(row, poll.status, label))
      await sleep(POLL_MS)
      continue
    }
    pollFailures = 0
    const phase = falQueuePhase(row.status)
    if (phase === 'fail') throw new Error(falMessage(row, 502, label))
    if (phase === 'done') {
      const done = await fetch(started.response_url, {
        headers: { Authorization: `Key ${key}` },
      })
      const result = (await readJson(done)) as { video?: { url?: string } }
      if (!done.ok) throw new Error(falMessage(result, done.status, label))
      const url = result.video?.url
      if (!url) throw new Error(`${label} returned no video`)
      return url
    }
    await sleep(POLL_MS)
  }
  throw new Error(`${label} timed out`)
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text()
  if (!text) return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { message: text.slice(0, 300) }
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

export async function klingMotion(
  key: string,
  imageUrl: string,
  videoUrl: string,
  tier: MotionTier = 'standard',
): Promise<string> {
  const imageHosted = await falHostedUrl(
    key,
    imageUrl,
    imageUrl.includes('image/png') ? 'person.png' : 'person.jpg',
  )
  const videoHosted = await falHostedUrl(key, videoUrl, 'motion.mp4')
  return falQueuedVideo(
    key,
    klingMotionModel(tier),
    klingMotionBody(imageHosted, videoHosted),
    'Kling motion',
  )
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(payload))
}

async function readBody(req: IncomingMessage): Promise<MotionBody> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as MotionBody
}

export async function handleMatchMotion(
  req: IncomingMessage,
  res: ServerResponse,
  falKeys: { standard: string; pro: string },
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
    const body = await readBody(req)
    const tier = motionTier(body.tier)
    const falKey = tier === 'pro' ? falKeys.pro : falKeys.standard
    if (!falKey) {
      sendJson(res, 500, {
        error: `Missing ${tier === 'pro' ? 'FAL_KEY_PRO' : 'FAL_KEY_STANDARD'}. Add it to sugar-dress/.env and restart.`,
      })
      return
    }
    const image = body.image?.trim() ?? ''
    const video = body.video?.trim() ?? ''
    if (!image || !video) {
      sendJson(res, 400, { error: 'A photo and a motion video are required' })
      return
    }
    const url = await klingMotion(falKey, image, video, tier)
    const downloaded = await fetch(url)
    if (!downloaded.ok) throw new Error('Failed to download the Kling video')
    const buf = Buffer.from(await downloaded.arrayBuffer())
    await saveGeneratedVideo(buf, { mode: 'kling-motion' })
    sendJson(res, 200, {
      src: `data:video/mp4;base64,${buf.toString('base64')}`,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Kling motion failed'
    sendJson(res, 502, { error: message })
  }
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('klingMotion')
if (isDirectRun) {
  const body = klingMotionBody('img', 'vid')
  if (
    body.image_url !== 'img' ||
    body.video_url !== 'vid' ||
    body.character_orientation !== 'video' ||
    !body.keep_original_sound ||
    !body.prompt.includes('same face') ||
    !body.prompt.includes('same skin color') ||
    !body.prompt.includes('@Element1') ||
    body.elements[0]?.frontal_image_url !== 'img' ||
    body.elements[0]?.reference_image_urls[0] !== 'img' ||
    falQueuePhase('IN_PROGRESS') !== 'wait' ||
    falQueuePhase('COMPLETED') !== 'done' ||
    falQueuePhase('FAILED') !== 'fail' ||
    falQueuePhase(undefined) !== 'wait' ||
    motionTier('pro') !== 'pro' ||
    motionTier('nope') !== 'standard' ||
    klingMotionModel('pro') !== 'fal-ai/kling-video/v3/pro/motion-control' ||
    klingMotionModel('standard') !== 'fal-ai/kling-video/v3/standard/motion-control' ||
    dataUriBytes('data:video/mp4;base64,AA==')?.mime !== 'video/mp4' ||
    dataUriBytes('data:video/mp4;base64,AA==')?.bytes.length !== 1 ||
    dataUriBytes('https://example.com/a.mp4') !== null
  ) {
    throw new Error('kling motion')
  }
  console.log('klingMotion ok')
}
