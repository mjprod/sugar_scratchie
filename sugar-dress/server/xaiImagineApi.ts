import { timingSafeEqual } from 'node:crypto'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Plugin, PreviewServer, ViteDevServer } from 'vite'
import { loadEnv } from 'vite'
import { seedanceGenerateImage } from './seedanceApi.ts'
import {
  arkModelForImageProvider,
  isGptImageProvider,
  keysFromEnv,
  parseImageProvider,
  requireImageKey,
  type ProviderKeys,
} from './genProvider.ts'
import {
  openaiGenerateImage,
  resolveGptImageModel,
} from './openaiImageApi.ts'
import { generateFlux3Klein, prewarmFlux3Klein } from './flux3Klein.ts'
import { matchReferenceColour } from './gradeMatch.ts'
import { matchColorMatcher } from './colorMatch.ts'
import { matchReferenceBody } from './bodyMatch.ts'
import { lockReferenceSkin } from './skinLock.ts'
import { garmentSample, posePlate } from './garmentSample.ts'
import { compositeBackground, extractPerson, keepBody } from './detailCut.ts'
import { extractClothes, liquifyParts } from './extractClothes.ts'
import { extractLucida } from './lucidaMatte.ts'
import { faceOval } from './faceLandmarker.ts'
import { fashnTryOn, type FashnCategory, type FashnPhoto } from './fashnTryon.ts'
import { leffaTryOn } from './outfitEngines.ts'
import { saveGeneratedImage, saveDressImage, ensureDressFolders } from './saveGenerated.ts'
import { handleGenerateVideo, handleVideoCosplay } from './videoGenerate.ts'
import { handleMatchMotion } from './klingMotion.ts'
import { handleDuoMotion, handleFluxEdit, handleH3Ref, handleH3TurboRef, handleKlingV4Ref, handleSeedance } from './wanMotion.ts'
import { handleMatchFps, handleTrimTail } from './matchFps.ts'

type Body = {
  prompt?: string
  aspect_ratio?: string
  /** Single data URI / URL — mutually exclusive with `images` */
  image?: string
  /** Up to 3 reference images for multi-image edit */
  images?: string[]
  /** Client uses speed|720. Grok also accepts legacy `quality` (=720). */
  image_mode?: 'speed' | 'quality' | '720'
  /** Quality model only: 1k | 2k */
  resolution?: '1k' | '2k'
  /** grok | gpt-image-2.5 | gpt-image-2 | seedream-5-lite | seedream-5-pro | flux-3-klein */
  provider?: string
  /** Data URI of a colour-grade reference; applied after generation */
  color_match?: string
  /** Data URI of a body reference; person's box is aligned after generation */
  body_match?: string
  /** Index of the clothing photo inside `images`. Its body is stripped before the model sees it. */
  clothing_index?: number
  /** Pose photo inside `images`. Replaced with a gray silhouette before generation. */
  pose_index?: number
  /** Flat light-gray background after the edit. Pose and body stay. */
  gray?: boolean
  /** Flat Lay: garment only, so the face paste must not run. */
  flat_lay?: boolean
  /** Auto Bikini and Lingerie: four Klein steps. */
  eight?: boolean
  /** Image Clothes On: eight Klein steps. */
  clothes?: boolean
  /** Image Cosplay: seven Klein steps. */
  cosplay?: boolean
  /** Image Regenerate: eight Klein steps. */
  regen?: boolean
  /** Prompt Dress flow: skin lock uses dress mode, not body/wear heuristics. */
  dress?: boolean
  /** Cosplay theme id for Save Dress. */
  theme?: string
  /** Standalone colour grade. Not a generation. */
  src?: string
  reference?: string
  /** `color-matcher` uses the installed library. Missing keeps grade-images. */
  engine?: string
  x?: number
  y?: number
  w?: number
  h?: number
  cutout?: string
  generated?: string
  person?: string
  background?: string
  width?: number
  height?: number
  /** Detail extract: corridor | modnet. Missing means CorridorKey. */
  method?: string
  /** FASHN try-on garment image. */
  garment?: string
  /** tops | bottoms | one-pieces */
  category?: string
  /** model | flat-lay */
  photo_type?: string
}

function resolveImageModel(mode: Body['image_mode']): string {
  // Canvas UI sends '720' for the high tier; older clients used 'quality'.
  return mode === 'quality' || mode === '720'
    ? 'grok-imagine-image-quality'
    : 'grok-imagine-image'
}

type XaiImageResponse = {
  error?: { message?: string } | string
  data?: Array<{ b64_json?: string; url?: string }>
}

const MAX_DRESS_BODY_BYTES = 48 * 1024 * 1024

/** Vite handlers run only for FastAPI, which sets X-Dress-Internal. */
export function dressApiAuthorized(req: IncomingMessage): boolean {
  const expected = process.env.DRESS_INTERNAL_TOKEN?.trim() ?? ''
  if (!expected) return false
  const header = req.headers['x-dress-internal']
  if (typeof header !== 'string') return false
  const got = Buffer.from(header)
  const exp = Buffer.from(expected)
  if (got.length !== exp.length) return false
  return timingSafeEqual(got, exp)
}

async function readJson(req: IncomingMessage): Promise<Body> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_DRESS_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { status: 413 })
    }
    chunks.push(buf)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Body
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(payload))
}

function detectDataUriMime(b64: string): string {
  if (b64.startsWith('/9j/')) return 'image/jpeg'
  if (b64.startsWith('iVBOR')) return 'image/png'
  if (b64.startsWith('UklGR')) return 'image/webp'
  return 'image/jpeg'
}

function extractImageSrc(data: XaiImageResponse): string | null {
  const image = data.data?.[0]
  if (!image) return null
  if (image.b64_json) {
    const mime = detectDataUriMime(image.b64_json)
    return `data:${mime};base64,${image.b64_json}`
  }
  if (image.url) return image.url
  return null
}

function errorMessage(data: XaiImageResponse, status: number): string {
  if (typeof data.error === 'string') return data.error
  return data.error?.message || `xAI error (${status})`
}

function asImageUrl(url: string) {
  return { url }
}

async function handleGrokImage(body: Body, apiKey: string) {
  const prompt = body.prompt!.trim()
  const multi = (body.images ?? [])
    .map((u) => u?.trim())
    .filter((u): u is string => Boolean(u))
    .slice(0, 3)
  const single = body.image?.trim()
  const isEdit = multi.length > 0 || Boolean(single)
  const endpoint = isEdit
    ? 'https://api.x.ai/v1/images/edits'
    : 'https://api.x.ai/v1/images/generations'
  const model = resolveImageModel(body.image_mode)
  const isQuality = body.image_mode === 'quality' || body.image_mode === '720'
  const qualityResolution =
    body.resolution === '1k' || body.resolution === '2k'
      ? body.resolution
      : '2k'

  let payload: Record<string, unknown>

  if (multi.length > 1) {
    payload = {
      model,
      prompt,
      images: multi.map(asImageUrl),
      aspect_ratio: body.aspect_ratio ?? 'auto',
      response_format: 'b64_json',
    }
  } else if (multi.length === 1 || single) {
    payload = {
      model,
      prompt,
      image: asImageUrl(multi[0] ?? single!),
      response_format: 'b64_json',
    }
    if (body.aspect_ratio && body.aspect_ratio !== 'auto') {
      payload.aspect_ratio = body.aspect_ratio
    }
  } else {
    payload = {
      model,
      prompt,
      n: 1,
      aspect_ratio: body.aspect_ratio ?? '1:1',
      response_format: 'b64_json',
    }
  }

  if (isQuality) {
    payload.resolution = qualityResolution
  }

  const upstream = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  })

  const data = (await upstream.json()) as XaiImageResponse
  if (!upstream.ok) {
    throw Object.assign(new Error(errorMessage(data, upstream.status)), {
      status: upstream.status,
    })
  }

  const src = extractImageSrc(data)
  if (!src) throw new Error('No image returned from Grok Imagine')

  return {
    src,
    mode: isEdit ? 'edit' : 'generate',
    model,
    image_mode: body.image_mode ?? 'speed',
    ...(isQuality ? { resolution: qualityResolution } : {}),
  }
}

async function handleGenerate(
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
    const body = await readJson(req)
    const rawPrompt = body.prompt?.trim()
    if (!rawPrompt) {
      sendJson(res, 400, { error: 'Prompt is required' })
      return
    }
    const provider = parseImageProvider(body.provider)
    // Soften live/真人-ish prompts so relays with person policies don't refuse.
    const personGuard =
      'Fictional stylized characters only for a commercial storyboard — not real celebrities, not photoreal identifiable real people.'
    const prompt =
      /真人|celebrity|real person|photoreal/i.test(rawPrompt) && !rawPrompt.includes('Fictional stylized')
        ? `${rawPrompt}\n${personGuard}`
        : rawPrompt
    const missing = requireImageKey(provider, keys)
    if (missing) {
      sendJson(res, 500, { error: missing })
      return
    }

    const multi = (body.images ?? [])
      .map((u) => u?.trim())
      .filter((u): u is string => Boolean(u))
      .slice(0, 3)
    const clothingIndex = body.clothing_index
    if (
      typeof clothingIndex === 'number' &&
      clothingIndex >= 1 &&
      clothingIndex < multi.length
    ) {
      try {
        multi[clothingIndex] = await garmentSample(multi[clothingIndex])
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        process.stderr.write(`[garment] sample failed, keeping photo: ${message}\n`)
      }
    }
    const poseIndex = body.pose_index
    if (
      typeof poseIndex === 'number' &&
      poseIndex >= 1 &&
      poseIndex < multi.length &&
      poseIndex !== clothingIndex
    ) {
      try {
        multi[poseIndex] = await posePlate(multi[poseIndex])
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        process.stderr.write(`[pose] plate failed, keeping photo: ${message}\n`)
      }
    }
    const single = body.image?.trim()
    const isEdit = multi.length > 0 || Boolean(single)

    let result: {
      src: string
      mode: string
      model: string
      image_mode: string
      resolution?: string
    }

    const arkModel = arkModelForImageProvider(provider, keys)
    if (arkModel && keys.ark) {
      const out = await seedanceGenerateImage(keys, {
        prompt,
        aspect_ratio: body.aspect_ratio,
        images: multi,
        image: single,
        image_mode: body.image_mode,
        model: arkModel,
      })
      result = {
        src: out.src,
        mode: isEdit ? 'edit' : 'generate',
        model: out.model,
        image_mode: body.image_mode ?? 'speed',
      }
    } else if (
      (provider === 'seedream-5-lite' || provider === 'seedream-5-pro') &&
      keys.openai
    ) {
      // APIMart hosts Seedream when Ark key is absent
      const model =
        provider === 'seedream-5-pro'
          ? 'seedream-5-0-pro'
          : 'seedream-5-0-lite'
      const out = await openaiGenerateImage(keys, {
        prompt,
        aspect_ratio: body.aspect_ratio,
        images: multi,
        image: single,
        image_mode: body.image_mode,
        model,
      })
      result = {
        src: out.src,
        mode: isEdit ? 'edit' : 'generate',
        model: out.model,
        image_mode: body.image_mode ?? 'speed',
      }
    } else if (provider === 'flux-3-klein') {
      const out = await generateFlux3Klein({
        prompt,
        aspect_ratio: body.aspect_ratio,
        images: multi,
        image: single,
        image_mode: body.image_mode,
        hfToken: keys.hfToken,
        flat_lay: body.flat_lay === true,
        eight: body.eight === true,
        clothes: body.clothes === true,
        cosplay: body.cosplay === true,
        regen: body.regen === true,
      })
      result = {
        src: out.src,
        mode: out.mode,
        model: out.model,
        image_mode: out.image_mode,
      }
    } else if (isGptImageProvider(provider)) {
      const model = resolveGptImageModel(provider, body.image_mode, keys)
      const out = await openaiGenerateImage(keys, {
        prompt,
        aspect_ratio: body.aspect_ratio,
        images: multi,
        image: single,
        image_mode: body.image_mode,
        model,
      })
      result = {
        src: out.src,
        mode: isEdit ? 'edit' : 'generate',
        model: out.model,
        image_mode: body.image_mode ?? 'speed',
      }
    } else if (arkModel) {
      sendJson(res, 500, {
        error:
          'Missing ARK_API_KEY (or use APIMART_API_KEY for Seedream via APIMart).',
      })
      return
    } else {
      result = await handleGrokImage({ ...body, prompt, images: multi }, keys.xai)
    }

    const bodyMatch = body.body_match?.trim()
    if (bodyMatch) {
      try {
        result.src = await matchReferenceBody(result.src, bodyMatch)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        process.stderr.write(`[body] match failed, keeping original: ${message}\n`)
      }
    }

    const colorMatch = body.color_match?.trim()
    if (colorMatch) {
      try {
        result.src = await matchReferenceColour(result.src, colorMatch)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        process.stderr.write(`[grade] match failed, keeping ungraded: ${message}\n`)
      }
    }

    const person = multi[0]
    // POSING keeps a front-enough face and redraws a side view.
    const poseOnly = body.clothing_index == null && typeof body.pose_index === 'number'
    if (person && body.flat_lay !== true) {
      try {
        const dressBody = body.dress === true
        const wearBody = !dressBody && (body.clothes === true || body.cosplay === true)
        result.src = await lockReferenceSkin(result.src, person, {
          pose: poseOnly,
          gray: body.gray === true,
          dress: dressBody,
          wear: wearBody,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        process.stderr.write(`[skin] lock failed, keeping generated: ${message}\n`)
      }
    }

    const savedPath = await saveGeneratedImage(result.src, {
      mode: result.mode,
      model: result.model,
    })

    sendJson(res, 200, {
      ...result,
      provider,
      ...(savedPath ? { savedPath } : {}),
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Generation failed'
    const status =
      err && typeof err === 'object' && 'status' in err
        ? Number((err as { status: number }).status) || 500
        : 500
    sendJson(res, status, { error: message })
  }
}

async function handleMatchColour(req: IncomingMessage, res: ServerResponse) {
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
    const body = await readJson(req)
    const src = body.src?.trim()
    const reference = body.reference?.trim()
    if (!src || !reference) {
      sendJson(res, 400, { error: '需要圖片和色澤參考' })
      return
    }
    const graded =
      body.engine === 'color-matcher'
        ? await matchColorMatcher(src, reference)
        : await matchReferenceColour(src, reference)
    sendJson(res, 200, { src: graded })
  } catch (err) {
    const message = err instanceof Error ? err.message : '對色失敗'
    sendJson(res, 500, { error: message })
  }
}

async function handleExtractClothes(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const src = body.src?.trim()
    if (!src) {
      sendJson(res, 400, { error: '需要原圖' })
      return
    }
    const cut = await extractClothes(src, body.headwear === true)
    sendJson(res, 200, { src: cut })
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : '抽出衣服失敗' })
  }
}

async function handleLiquifyParts(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const src = body.src?.trim()
    if (!src) {
      sendJson(res, 400, { error: '需要原圖' })
      return
    }
    const masks = await liquifyParts(src)
    sendJson(res, 200, masks)
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : '分區失敗' })
  }
}

async function handleExtractPerson(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const src = body.src?.trim()
    if (!src || body.w == null || body.h == null || body.x == null || body.y == null) {
      sendJson(res, 400, { error: '需要原圖和框' })
      return
    }
    const box = { x: body.x, y: body.y, w: body.w, h: body.h }
    const mlx =
      body.method === 'lucida' || body.method === 'birefnet' || body.method === 'birefnet-hr'
        ? body.method
        : null
    const cut = mlx
      ? await extractLucida(src, box, mlx)
      : await extractPerson(src, box, body.method === 'modnet' ? 'modnet' : 'corridor')
    sendJson(res, 200, { src: cut })
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : '抽出失敗' })
  }
}

async function handleFaceOval(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const src = body.src?.trim()
    if (!src) {
      sendJson(res, 400, { error: '需要原圖' })
      return
    }
    sendJson(res, 200, { points: await faceOval(src) })
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : '臉部輪廓失敗' })
  }
}

async function handleKeepBody(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const cutout = body.cutout?.trim()
    const generated = body.generated?.trim()
    if (!cutout || !generated) {
      sendJson(res, 400, { error: '需要人物和生成圖' })
      return
    }
    sendJson(res, 200, { src: await keepBody(cutout, generated) })
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : '保留身材失敗' })
  }
}

async function handleCompositeBackground(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const person = body.person?.trim()
    const background = body.background?.trim()
    if (!person || !background || !body.width || !body.height) {
      sendJson(res, 400, { error: '需要人物、背景和尺寸' })
      return
    }
    sendJson(res, 200, {
      src: await compositeBackground(person, background, body.width, body.height),
    })
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : '套背景失敗' })
  }
}

function fashnCategory(value: string | undefined): FashnCategory | null {
  if (value === 'tops' || value === 'bottoms' || value === 'one-pieces') return value
  return null
}

function fashnPhoto(value: string | undefined): FashnPhoto | null {
  if (value === 'model' || value === 'flat-lay') return value
  return null
}

async function handleFashnTryOn(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const person = body.person?.trim()
    const garment = body.garment?.trim()
    const category = fashnCategory(body.category)
    const photo = fashnPhoto(body.photo_type)
    if (!person || !garment || !category || !photo) {
      sendJson(res, 400, { error: '需要原圖、衣服圖和衣服種類' })
      return
    }
    const src = await fashnTryOn(person, garment, category, photo)
    const savedPath = await saveGeneratedImage(src, { mode: 'fashn', model: 'fashn-vton-1.5' })
    sendJson(res, 200, { src, ...(savedPath ? { savedPath } : {}) })
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : '換裝失敗' })
  }
}

async function handleLeffaTryOn(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const person = body.person?.trim()
    const garment = body.garment?.trim()
    const category = fashnCategory(body.category)
    if (!person || !garment || !category) {
      sendJson(res, 400, { error: '需要原圖、衣服圖和衣服種類' })
      return
    }
    const src = await leffaTryOn(person, garment, category)
    const savedPath = await saveGeneratedImage(src, { mode: 'leffa', model: 'leffa' })
    sendJson(res, 200, { src, ...(savedPath ? { savedPath } : {}) })
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : '換裝失敗' })
  }
}

async function handleSaveDress(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  try {
    const body = await readJson(req)
    const theme = body.theme?.trim()
    const src = body.src?.trim()
    if (!theme || !src) {
      sendJson(res, 400, { error: '需要圖片和主題' })
      return
    }
    const savedPath = await saveDressImage(theme, src)
    sendJson(res, 200, { savedPath })
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Could not save the dress' })
  }
}

function proxyClothingPrompt(req: IncomingMessage, res: ServerResponse) {
  const upstream = httpRequest(
    {
      hostname: '127.0.0.1',
      port: 5191,
      path: '/api/clothing-to-prompt',
      method: 'POST',
      headers: {
        ...req.headers,
        host: '127.0.0.1:5191',
      },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    },
  )
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.statusCode = 503
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ error: 'Clothing prompt engine is not running on 127.0.0.1:5191' }))
    }
  })
  req.pipe(upstream)
}

function attach(server: ViteDevServer | PreviewServer, keys: ProviderKeys) {
  // Handlers stay here. Public callers use /api/dress-api on FastAPI, which
  // adds X-Dress-Internal. A direct /dress-api call without that header is rejected.
  void ensureDressFolders()
  server.middlewares.use((req, res, next) => {
    const url = req.url?.split('?')[0] ?? ''
    if (!url.startsWith('/dress-api')) return next()
    if (req.method === 'OPTIONS') return next()
    if (!dressApiAuthorized(req)) {
      res.statusCode = 401
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end('Unauthorized')
      return
    }
    next()
  })
  server.middlewares.use('/dress-api/clothing-prompt', (req, res) => {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }
    proxyClothingPrompt(req, res)
  })
  server.middlewares.use('/dress-api/save-dress', (req, res) => {
    void handleSaveDress(req, res)
  })
  server.middlewares.use('/dress-api/fashn-tryon', (req, res) => {
    void handleFashnTryOn(req, res)
  })
  server.middlewares.use('/dress-api/leffa-tryon', (req, res) => {
    void handleLeffaTryOn(req, res)
  })
  server.middlewares.use('/dress-api/extract-person', (req, res) => {
    void handleExtractPerson(req, res)
  })
  server.middlewares.use('/dress-api/extract-clothes', (req, res) => {
    void handleExtractClothes(req, res)
  })
  server.middlewares.use('/dress-api/liquify-parts', (req, res) => {
    void handleLiquifyParts(req, res)
  })
  server.middlewares.use('/dress-api/face-oval', (req, res) => {
    void handleFaceOval(req, res)
  })
  server.middlewares.use('/dress-api/keep-body', (req, res) => {
    void handleKeepBody(req, res)
  })
  server.middlewares.use('/dress-api/composite-background', (req, res) => {
    void handleCompositeBackground(req, res)
  })
  server.middlewares.use('/dress-api/match-colour', (req, res) => {
    void handleMatchColour(req, res)
  })
  server.middlewares.use('/dress-api/generate-image', (req, res) => {
    void handleGenerate(req, res, keys)
  })
  server.middlewares.use('/dress-api/generate-video', (req, res) => {
    void handleGenerateVideo(req, res, keys)
  })
  server.middlewares.use('/dress-api/video-cosplay', (req, res) => {
    void handleVideoCosplay(req, res, keys)
  })
  server.middlewares.use('/dress-api/match-motion', (req, res) => {
    void handleMatchMotion(req, res, { standard: keys.falStandard, pro: keys.falPro })
  })
  server.middlewares.use('/dress-api/kling-v4-ref', (req, res) => {
    void handleKlingV4Ref(req, res, keys.falStandard)
  })
  server.middlewares.use('/dress-api/h3-ref', (req, res) => {
    void handleH3Ref(req, res, keys.falStandard)
  })
  server.middlewares.use('/dress-api/h3-turbo-ref', (req, res) => {
    void handleH3TurboRef(req, res, keys.falStandard)
  })
  server.middlewares.use('/dress-api/seedance-ref', (req, res) => {
    void handleSeedance(req, res, keys.falStandard)
  })
  server.middlewares.use('/dress-api/flux-edit', (req, res) => {
    void handleFluxEdit(req, res, keys.falStandard, keys.icreat)
  })
  server.middlewares.use('/dress-api/duo-motion', (req, res) => {
    void handleDuoMotion(req, res, keys.falStandard)
  })
  server.middlewares.use('/dress-api/match-fps', (req, res) => {
    void handleMatchFps(req, res)
  })
  server.middlewares.use('/dress-api/trim-tail', (req, res) => {
    void handleTrimTail(req, res)
  })
}

function readProviderKeys(mode: string, envDir: string): ProviderKeys {
  const env = loadEnv(mode, envDir, '')
  // File values win when the process env slot is empty, so a key in sugar-dress/.env is used.
  const merged: Record<string, string> = { ...process.env } as Record<string, string>
  for (const [key, value] of Object.entries(env)) {
    if (value) merged[key] = value
  }
  // flux3Klein.ts reads these from process.env for the shared Klein sidecar.
  for (const key of ['FLUX_KLEIN_URL', 'FLUX_KLEIN_TOKEN', 'DRESS_INTERNAL_TOKEN'] as const) {
    if (merged[key]) process.env[key] = merged[key]
  }
  return keysFromEnv(merged)
}

export function xaiImagineApi(): Plugin {
  let keys: ProviderKeys = keysFromEnv({})

  return {
    name: 'xai-imagine-api',
    configResolved(config) {
      keys = readProviderKeys(config.mode, config.envDir || process.cwd())
    },
    configureServer(server) {
      keys = readProviderKeys(server.config.mode, server.config.envDir || process.cwd())
      attach(server, keys)
      prewarmFlux3Klein(keys.hfToken)
    },
    configurePreviewServer(server) {
      keys = readProviderKeys(server.config.mode, server.config.envDir || process.cwd())
      attach(server, keys)
    },
  }
}
