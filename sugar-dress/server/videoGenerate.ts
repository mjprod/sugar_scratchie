import { spawn } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { minimaxGenerateVideo } from './minimaxApi.ts'
import { seedanceGenerateVideo } from './seedanceApi.ts'
import { extractFirstFrame, extractLastFrame, trimHoldTail, trimToWholeSeconds } from './extractLastFrame.ts'
import { matchFpsToReference, mp4Facts, scaleTo720p } from './matchFps.ts'
import {
  isOpenAIVideoProvider,
  openaiVideoModelId,
  parseGenProvider,
  requireKey,
  type ProviderKeys,
} from './genProvider.ts'
import { falHostedUrl, falQueuedVideo } from './klingMotion.ts'
import { SEEDANCE_FAST_I2V, seedanceFastImageBody } from './wanMotion.ts'
import { higgsfieldGenerateVideo } from './higgsfieldApi.ts'
import { openaiGenerateVideo } from './openaiMediaApi.ts'
import { saveGeneratedImage, saveGeneratedVideo } from './saveGenerated.ts'
import { clothesEditPrompt } from '../../src/sugarDress/lib/dressEdit.ts'

type VideoBody = {
  prompt?: string
  aspect_ratio?: string
  duration?: number
  resolution?: string
  provider?: string
  /** First-frame / image-to-video source */
  image?: string
  start_image?: string
  /** Pins the last frame. Make Motion sends the same photo as the first frame. */
  last_image?: string
  /** Drop a trailing freeze and take the next shot's start from the cut. */
  trim_hold?: boolean
}

type StartResponse = {
  request_id?: string
  error?: { message?: string } | string
}

type PollResponse = {
  status?: 'pending' | 'done' | 'failed' | 'expired'
  video?: { url?: string; duration?: number }
  error?: { message?: string } | string
  model?: string
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(payload))
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  if (!chunks.length) return {} as T
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T
}

function errMsg(data: { error?: { message?: string } | string }, status: number) {
  if (typeof data.error === 'string') return data.error
  return data.error?.message || `xAI video error (${status})`
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

export function grokVideoRequest(input: {
  prompt: string
  duration: number
  aspect: string
  resolution: string
  startImage?: string
  lastImage?: string
}) {
  const pinned = Boolean(input.lastImage)
  const prompt = pinned
    ? input.prompt.trim()
    : input.startImage
      ? `${input.prompt.trim()}\n\nAnimate continuously from the provided first frame; keep subject identity and composition.`
      : input.prompt.trim()
  const payload: Record<string, unknown> = {
    model: 'grok-imagine-video-1.5',
    prompt,
    duration: input.duration,
    aspect_ratio: input.aspect,
    resolution: pinned ? '720p' : input.resolution,
  }
  if (input.startImage) payload.image = { url: input.startImage }
  if (input.lastImage) payload.last_frame = { url: input.lastImage }
  return payload
}

export const GROK_COSPLAY_MODELS = [
  'grok-imagine-video',
  'grok-imagine-video-1.5',
  'grok-imagine-video-1.5-lite',
] as const

export type GrokCosplayModel = (typeof GROK_COSPLAY_MODELS)[number]

const CLOTHES_SPAN = { short: 4, full: 6, long: 8 } as const
const CLOTHES_WIDTH = { narrow: 1.1, fit: 1.35, wide: 1.6 } as const

export function clothesFit(
  span: unknown,
  width: unknown,
): { span: number; width: number } | undefined {
  if (typeof span !== 'string' || typeof width !== 'string') return undefined
  if (!(span in CLOTHES_SPAN) || !(width in CLOTHES_WIDTH)) return undefined
  return {
    span: CLOTHES_SPAN[span as keyof typeof CLOTHES_SPAN],
    width: CLOTHES_WIDTH[width as keyof typeof CLOTHES_WIDTH],
  }
}

export function grokCosplayModel(value: unknown): GrokCosplayModel {
  return GROK_COSPLAY_MODELS.includes(value as GrokCosplayModel)
    ? (value as GrokCosplayModel)
    : 'grok-imagine-video'
}

export function grokVideoEditRequest(prompt: string, videoUrl: string) {
  return {
    model: 'grok-imagine-video' as const,
    prompt,
    video: { url: videoUrl },
  }
}

export function grokCosplayGenerateRequest(input: {
  model: 'grok-imagine-video-1.5' | 'grok-imagine-video-1.5-lite'
  prompt: string
  duration: number
  aspect: string
  image: string
}) {
  return {
    model: input.model,
    prompt: input.prompt,
    duration: Math.min(15, Math.max(1, Math.round(input.duration))),
    aspect_ratio: input.aspect === '16:9' ? '16:9' : '9:16',
    resolution: '720p' as const,
    image: { url: input.image },
  }
}

/** The video-edit API cannot see a photo. Read the garment, then name it in the prompt. */
const GARMENT_READ =
  'List only the clothes in this photo, as facts a video edit can copy. Name every garment piece. For each piece name the color and where that color sits, the pattern, the fabric, the neckline, the collar, the sleeves, the length, the hem, and how it closes: buttons and where they sit, or a zipper. Name visible trim, logos, pockets, belts, and seams. Do not describe the wearer, the chest, the face, the body, the pose, or the background. Do not suggest a different cut. Leave out anything that is not visible.'

export async function describeGarment(apiKey: string, imageUrl: string): Promise<string> {
  const res = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'grok-4.7',
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } },
            {
              type: 'text',
              text: GARMENT_READ,
            },
          ],
        },
      ],
    }),
  })
  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[]
    error?: { message?: string }
  }
  if (!res.ok) throw new Error(data.error?.message || 'Could not read the clothes photo')
  const text = data.choices?.[0]?.message?.content?.trim() ?? ''
  if (!text) throw new Error('Could not read the clothes photo')
  return text.slice(0, 1400)
}

const POLL_MS = 1000
const MAX_WAIT_MS = 8 * 60 * 1000

async function pollVideo(
  apiKey: string,
  requestId: string,
): Promise<{ url: string; duration?: number }> {
  const deadline = Date.now() + MAX_WAIT_MS
  while (Date.now() < deadline) {
    const poll = await fetch(`https://api.x.ai/v1/videos/${requestId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    const data = (await poll.json()) as PollResponse
    if (!poll.ok) {
      throw Object.assign(new Error(errMsg(data, poll.status)), {
        status: poll.status,
      })
    }
    if (data.status === 'done') {
      const url = data.video?.url
      if (!url) throw new Error('No video URL returned')
      return { url, duration: data.video?.duration }
    }
    if (data.status === 'failed' || data.status === 'expired') {
      throw new Error(errMsg(data, 502) || `Video generation ${data.status}`)
    }
    await sleep(POLL_MS)
  }
  throw new Error('Video generation timed out')
}

async function downloadVideoBuffer(url: string): Promise<Buffer> {
  const videoRes = await fetch(url)
  if (!videoRes.ok) throw new Error('Failed to download generated video')
  return Buffer.from(await videoRes.arrayBuffer())
}

export async function handleGenerateVideo(
  req: IncomingMessage,
  res: ServerResponse,
  keys: ProviderKeys,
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
    const body = await readJsonBody<VideoBody>(req)
    const prompt = body.prompt?.trim()
    if (!prompt) {
      sendJson(res, 400, { error: 'Prompt is required' })
      return
    }

    const seedanceFast = body.provider === 'seedance-fast'
    const provider = parseGenProvider(body.provider)
    if (seedanceFast) {
      if (!keys.falStandard) {
        sendJson(res, 500, {
          error: 'Missing FAL_KEY_STANDARD. Add it to sugar-dress/.env and restart.',
        })
        return
      }
    } else {
      const missing = requireKey(provider, keys)
      if (missing) {
        sendJson(res, 500, { error: missing })
        return
      }
    }

    const duration = Math.min(15, Math.max(1, Number(body.duration) || 5))
    const resolution = (['480p', '720p', '1080p'] as const).includes(
      body.resolution as '480p',
    )
      ? body.resolution!
      : '720p'
    const aspect =
      body.aspect_ratio && body.aspect_ratio !== 'auto'
        ? body.aspect_ratio
        : '16:9'

    const startImage =
      body.start_image?.trim() || body.image?.trim() || ''
    const lastImage = body.last_image?.trim() || ''

    let videoUrl: string
    let resultDuration = duration
    let model = 'grok-imagine-video-1.5'
    let snapWhole = false

    if (seedanceFast) {
      if (!startImage) {
        sendJson(res, 400, { error: 'A photo is required' })
        return
      }
      const aspectFast = aspect === '9:16' ? '9:16' : '16:9'
      const hosted = await falHostedUrl(
        keys.falStandard,
        startImage,
        startImage.includes('image/png') ? 'person.png' : 'person.jpg',
      )
      const end =
        lastImage && lastImage !== startImage
          ? await falHostedUrl(
              keys.falStandard,
              lastImage,
              lastImage.includes('image/png') ? 'end.png' : 'end.jpg',
            )
          : lastImage
            ? hosted
            : undefined
      const shot = seedanceFastImageBody(hosted, prompt, duration, aspectFast, end)
      videoUrl = await falQueuedVideo(keys.falStandard, SEEDANCE_FAST_I2V, shot, 'Seedance')
      resultDuration = Number(shot.duration)
      model = SEEDANCE_FAST_I2V
    } else if (provider === 'seedance' || provider === 'seedance-2') {
      const out = await seedanceGenerateVideo(keys, {
        prompt,
        aspect_ratio: aspect,
        duration,
        resolution,
        startImage: startImage || undefined,
        model:
          provider === 'seedance-2'
            ? keys.arkVideoModel2
            : keys.arkVideoModel,
      })
      videoUrl = out.url
      resultDuration = out.duration
      model = out.model
    } else if (provider === 'minimax') {
      const out = await minimaxGenerateVideo(keys, {
        prompt,
        aspect_ratio: aspect,
        duration,
        startImage: startImage || undefined,
      })
      videoUrl = out.url
      resultDuration = out.duration
      model = out.model
    } else if (isOpenAIVideoProvider(provider)) {
      const oaModel = openaiVideoModelId(provider, Boolean(startImage), keys)
      if (!oaModel) {
        sendJson(res, 400, { error: `Unknown OpenAI video provider: ${provider}` })
        return
      }
      const out = await openaiGenerateVideo(keys, {
        model: oaModel,
        prompt,
        duration,
        aspect_ratio: aspect,
        resolution,
        startImage: startImage || undefined,
      })
      videoUrl = out.url
      resultDuration = out.duration ?? duration
      model = out.model
    } else if (provider === 'higgsfield') {
      const out = await higgsfieldGenerateVideo(keys, {
        prompt,
        aspect_ratio: aspect,
        duration,
        resolution,
        startImage: startImage || undefined,
      })
      videoUrl = out.url
      resultDuration = out.duration
      model = out.model
    } else {
      const payload = grokVideoRequest({
        prompt,
        duration,
        aspect,
        resolution,
        startImage: startImage || undefined,
        lastImage: lastImage || undefined,
      })

      const start = await fetch('https://api.x.ai/v1/videos/generations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${keys.xai}`,
        },
        body: JSON.stringify(payload),
      })
      const startData = (await start.json()) as StartResponse
      if (!start.ok || !startData.request_id) {
        sendJson(res, start.status || 502, {
          error: errMsg(startData, start.status),
        })
        return
      }

      const result = await pollVideo(keys.xai, startData.request_id)
      videoUrl = result.url
      resultDuration = result.duration ?? duration
      snapWhole = true
    }

    const downloaded = await downloadVideoBuffer(videoUrl)
    const wholeSeconds = snapWhole || Boolean(lastImage)
    let videoBuffer = wholeSeconds ? await trimToWholeSeconds(downloaded, duration) : downloaded
    if (wholeSeconds) resultDuration = Math.round(duration)
    let trimmedHold = false
    if (body.trim_hold) {
      try {
        const cut = await trimHoldTail(downloaded)
        if (cut) {
          videoBuffer = cut
          trimmedHold = true
        }
      } catch (err) {
        console.error('[trimHoldTail]', err)
      }
    }
    if (resolution === '720p') videoBuffer = await scaleTo720p(videoBuffer)
    const modeLabel = startImage ? 'image-to-video' : 'text-to-video'
    const savedPath = await saveGeneratedVideo(videoBuffer, { mode: modeLabel })

    let lastFrameSrc: string | null = null
    let lastFrameSavedPath: string | null = null
    try {
      const frameBuf = await extractLastFrame(videoBuffer)
      lastFrameSrc = `data:image/png;base64,${frameBuf.toString('base64')}`
      lastFrameSavedPath = await saveGeneratedImage(lastFrameSrc, {
        mode: 'video-last-frame',
        model: 'frame',
      })
    } catch (err) {
      console.error('[extractLastFrame]', err)
    }

    sendJson(res, 200, {
      src: `data:video/mp4;base64,${videoBuffer.toString('base64')}`,
      lastFrame: lastFrameSrc,
      trimmed: trimmedHold,
      duration: resultDuration,
      resolution,
      mode: modeLabel,
      kind: 'video',
      provider: seedanceFast ? 'seedance-fast' : provider,
      model,
      prompt,
      ...(savedPath ? { savedPath } : {}),
      ...(lastFrameSavedPath ? { lastFrameSavedPath } : {}),
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Video generation failed'
    const status =
      err && typeof err === 'object' && 'status' in err
        ? Number((err as { status: number }).status) || 500
        : message.includes('timed out')
          ? 504
          : 500
    sendJson(res, status, { error: message })
  }
}

function videoBytes(uri: string): Buffer {
  const match = /^data:[^;,]+;base64,([\s\S]*)$/.exec(uri)
  if (!match) throw new Error('A video is required')
  return Buffer.from(match[1], 'base64')
}

function runCmd(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk) => out.push(Buffer.from(chunk)))
    child.stderr.on('data', (chunk) => err.push(Buffer.from(chunk)))
    child.on('error', reject)
    child.on('close', (code) =>
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      }),
    )
  })
}

const FACE_PYTHON = join(homedir(), '.local/share/sugar-dress-face/bin/python')
const FIT_COSTUME = fileURLToPath(new URL('./fit_costume.py', import.meta.url))

async function grokCostume(prompt: string, apiKey: string): Promise<Buffer> {
  const res = await fetch('https://api.x.ai/v1/images/generations', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'grok-imagine-image',
      prompt,
      aspect_ratio: '9:16',
      response_format: 'b64_json',
    }),
  })
  const data = (await res.json()) as {
    error?: { message?: string } | string
    data?: Array<{ b64_json?: string; url?: string }>
  }
  if (!res.ok) {
    const message = typeof data.error === 'string' ? data.error : data.error?.message
    throw new Error(message || `Grok costume image failed (${res.status})`)
  }
  const shot = data.data?.[0]
  if (shot?.b64_json) return Buffer.from(shot.b64_json, 'base64')
  if (shot?.url) {
    const got = await fetch(shot.url)
    if (!got.ok) throw new Error('Grok costume download failed')
    return Buffer.from(await got.arrayBuffer())
  }
  throw new Error('No costume image returned')
}

/** One empty costume, scaled to the source person on every frame. The person is not copied. */
async function editCostumeOnly(source: Buffer, prompt: string, apiKey: string): Promise<Buffer> {
  const costume = await grokCostume(prompt, apiKey)
  const dir = await mkdtemp(join(tmpdir(), 'sugar-costume-'))
  try {
    const sourcePath = join(dir, 'source.mp4')
    const srcDir = join(dir, 'src')
    const outDir = join(dir, 'out')
    const outPath = join(dir, 'out.mp4')
    await mkdir(srcDir)
    await mkdir(outDir)
    await writeFile(sourcePath, source)
    await writeFile(join(dir, 'costume.png'), costume)
    const facts = await mp4Facts(source)
    const pulled = await runCmd('ffmpeg', ['-y', '-i', sourcePath, join(srcDir, '%04d.png')])
    if (pulled.code !== 0) throw new Error('Could not read the video frames')
    const fitted = await runCmd(FACE_PYTHON, [FIT_COSTUME, join(dir, 'costume.png'), srcDir, outDir])
    if (fitted.code !== 0 || !fitted.stdout.includes('fit_costume')) {
      throw new Error((fitted.stderr || fitted.stdout).slice(-400) || 'Could not fit the costume')
    }
    const encoded = await runCmd('ffmpeg', [
      '-y',
      '-framerate',
      facts.fps.toFixed(3),
      '-start_number',
      '1',
      '-i',
      join(outDir, '%04d.png'),
      '-i',
      sourcePath,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0?',
      '-frames:v',
      String(facts.frames),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '16',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      outPath,
    ])
    if (encoded.code !== 0) throw new Error('Could not assemble the costume')
    return await readFile(outPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Clothes On and the video prompt. One Grok edit of the original clip. */
async function editSourceVideo(source: Buffer, prompt: string, apiKey: string): Promise<Buffer> {
  const sent = await fetch('https://api.x.ai/v1/videos/edits', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(
      grokVideoEditRequest(prompt, `data:video/mp4;base64,${source.toString('base64')}`),
    ),
  })
  const sentData = (await sent.json()) as StartResponse
  if (!sent.ok || !sentData.request_id) throw new Error(errMsg(sentData, sent.status))
  const result = await pollVideo(apiKey, sentData.request_id)
  const scaled = await scaleTo720p(await downloadVideoBuffer(result.url))
  return matchFpsToReference(scaled, source, 'hold')
}

export async function handleVideoCosplay(
  req: IncomingMessage,
  res: ServerResponse,
  keys: ProviderKeys,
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
    if (!keys.xai) {
      sendJson(res, 500, { error: 'Missing XAI_API_KEY. Add it to sugar-dress/.env and restart.' })
      return
    }
    const body = await readJsonBody<{
      video?: string
      prompt?: string
      image?: string
      model?: string
      aspect_ratio?: string
      span?: string
      width?: string
      costumeOnly?: boolean
    }>(req)
    const video = body.video?.trim() ?? ''
    const prompt = body.prompt?.trim() ?? ''
    const image = body.image?.trim() ?? ''
    const model = grokCosplayModel(body.model)
    if (!video || !prompt) {
      sendJson(res, 400, { error: 'A video and a costume are required' })
      return
    }
    const source = videoBytes(video)
    const facts = await mp4Facts(source)
    const editPrompt = image ? clothesEditPrompt(prompt, await describeGarment(keys.xai, image)) : prompt
    if (model !== 'grok-imagine-video') {
      const frame = await extractFirstFrame(source)
      const shot = grokCosplayGenerateRequest({
        model,
        prompt: editPrompt,
        duration: facts.duration,
        aspect: body.aspect_ratio === '16:9' ? '16:9' : '9:16',
        image: `data:image/png;base64,${frame.toString('base64')}`,
      })
      const start = await fetch('https://api.x.ai/v1/videos/generations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${keys.xai}`,
        },
        body: JSON.stringify(shot),
      })
      const startData = (await start.json()) as StartResponse
      if (!start.ok || !startData.request_id) {
        sendJson(res, start.status || 502, { error: errMsg(startData, start.status) })
        return
      }
      const result = await pollVideo(keys.xai, startData.request_id)
      const cut = await trimToWholeSeconds(await downloadVideoBuffer(result.url), shot.duration)
      await saveGeneratedVideo(cut, { mode: 'video-cosplay' })
      sendJson(res, 200, {
        src: `data:video/mp4;base64,${cut.toString('base64')}`,
        prompt: editPrompt,
      })
      return
    }
    if (facts.duration > 8.7) {
      sendJson(res, 400, { error: 'Grok can edit a video up to 8.7 seconds.' })
      return
    }
    const fitted = await scaleTo720p(source)
    const dressed =
      body.costumeOnly && !image
        ? await editCostumeOnly(fitted, editPrompt, keys.xai)
        : await editSourceVideo(fitted, editPrompt, keys.xai)
    const fittedOut = await scaleTo720p(dressed)
    await saveGeneratedVideo(fittedOut, { mode: 'video-cosplay' })
    sendJson(res, 200, {
      src: `data:video/mp4;base64,${fittedOut.toString('base64')}`,
      prompt: editPrompt,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Video cosplay failed'
    console.error(`Video cosplay: ${message}`)
    sendJson(res, 502, { error: message })
  }
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('videoGenerate')
if (isDirectRun) {
  const pinned = grokVideoRequest({
    prompt: 'wave',
    duration: 6,
    aspect: '9:16',
    resolution: '1080p',
    startImage: 'data:image/png,abc',
    lastImage: 'data:image/png,abc',
  })
  const image = pinned.image as { url?: string }
  const last = pinned.last_frame as { url?: string }
  if (
    pinned.model !== 'grok-imagine-video-1.5' ||
    pinned.prompt !== 'wave' ||
    pinned.resolution !== '720p' ||
    image.url !== last.url ||
    pinned.duration !== 6
  ) {
    throw new Error('pinned frames')
  }
  const edit = grokVideoEditRequest('coat', 'data:video/mp4,abc')
  if (
    edit.model !== 'grok-imagine-video' ||
    edit.prompt !== 'coat' ||
    edit.video.url !== 'data:video/mp4,abc' ||
    'duration' in edit ||
    'reference_images' in edit
  ) {
    throw new Error('video edit')
  }
  if (
    !clothesEditPrompt('base', 'navy coat').includes('navy coat') ||
    !GARMENT_READ.includes('every garment piece') ||
    GARMENT_READ.includes('One or two sentences')
  ) {
    throw new Error('garment prompt')
  }
  const gen = grokCosplayGenerateRequest({
    model: 'grok-imagine-video-1.5',
    prompt: 'coat',
    duration: 6.2,
    aspect: '9:16',
    image: 'data:image/png,abc',
  })
  if (
    gen.model !== 'grok-imagine-video-1.5' ||
    gen.prompt !== 'coat' ||
    gen.duration !== 6 ||
    gen.resolution !== '720p' ||
    gen.aspect_ratio !== '9:16' ||
    gen.image.url !== 'data:image/png,abc' ||
    'video' in gen ||
    grokCosplayModel('grok-imagine-video-1.5-lite') !== 'grok-imagine-video-1.5-lite' ||
    grokCosplayModel('nope') !== 'grok-imagine-video' ||
    clothesFit('long', 'wide')?.span !== 8 ||
    clothesFit('long', 'wide')?.width !== 1.6 ||
    clothesFit('nope', 'fit') !== undefined
  ) {
    throw new Error('cosplay model')
  }
  console.log('videoGenerate ok')
}
