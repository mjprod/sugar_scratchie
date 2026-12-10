import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

type Probe = { fps: number; frames: number; duration: number; audio: boolean; width: number; height: number }

export function parseFrameRate(rate: string): number {
  const [num, den] = rate.split('/').map(Number)
  if (!Number.isFinite(num) || num <= 0) return 0
  if (!den) return num
  return num / den
}

/** 1080p box for a clip. Null when it is already that size. */
export function target1080(width: number, height: number): { width: number; height: number } | null {
  const portrait = height >= width
  const tw = portrait ? 1080 : 1920
  const th = portrait ? 1920 : 1080
  if (width === tw && height === th) return null
  return { width: tw, height: th   }
}

/** Downscale into a 720p box without changing proportions. Null when the clip already fits. */
export function target720(width: number, height: number): { width: number; height: number } | null {
  if (!(width > 0) || !(height > 0)) return null
  const portrait = height >= width
  const maxW = portrait ? 720 : 1280
  const maxH = portrait ? 1280 : 720
  const scale = Math.min(maxW / width, maxH / height, 1)
  let outW = Math.round(width * scale)
  let outH = Math.round(height * scale)
  outW -= outW % 2
  outH -= outH % 2
  if (outW < 2 || outH < 2 || (outW === width && outH === height)) return null
  return { width: outW, height: outH }
}

/** Exact 720×1280 or 1280×720 when the clip is already close to that shape.
 * Null when it already matches, or the shape is too different to crop into that frame. */
export function cover720(width: number, height: number): { width: number; height: number } | null {
  if (!(width > 0) || !(height > 0)) return null
  const portrait = height >= width
  const tw = portrait ? 720 : 1280
  const th = portrait ? 1280 : 720
  if (width === tw && height === th) return null
  const from = width / height
  const to = tw / th
  if (Math.abs(Math.log(from / to)) > Math.log(1.04)) return null
  return { width: tw, height: th }
}

/** Same fps, same frame count, and the same seconds. One frame of container slack. */
function sameClock(clip: Probe, ref: Probe): boolean {
  if (clip.frames !== ref.frames || !(ref.fps > 0) || Math.abs(clip.fps - ref.fps) > 0.05) return false
  const step = 1.5 / ref.fps
  const target = ref.frames / ref.fps
  return Math.abs(clip.duration - ref.duration) <= step || Math.abs(clip.duration - target) <= step
}

/** Stretch the source so it lands on the reference fps and frame count. */
export function matchFpsPlan(sourceDuration: number, refFps: number, refFrames: number) {
  if (!(sourceDuration > 0) || !(refFps > 0) || !(refFrames > 0)) {
    throw new Error('Cannot read the video frame rate')
  }
  const frames = Math.round(refFrames)
  const targetDuration = frames / refFps
  return {
    fps: refFps,
    frames,
    setpts: targetDuration / sourceDuration,
    targetDuration,
  }
}

function atempoChain(speed: number): string {
  const parts: string[] = []
  let rate = speed
  while (rate > 2) {
    parts.push('atempo=2')
    rate /= 2
  }
  while (rate < 0.5) {
    parts.push('atempo=0.5')
    rate /= 0.5
  }
  parts.push(`atempo=${rate.toFixed(6)}`)
  return parts.join(',')
}

function run(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args)
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk) => out.push(Buffer.from(chunk)))
    child.stderr.on('data', (chunk) => err.push(Buffer.from(chunk)))
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
  })
}

async function probeVideo(path: string): Promise<Probe> {
  const result = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,avg_frame_rate,nb_frames,duration,width,height',
    '-of',
    'json',
    path,
  ])
  if (result.code !== 0) throw new Error('Cannot read the video')
  const data = JSON.parse(result.stdout) as {
    streams?: {
      codec_type?: string
      avg_frame_rate?: string
      nb_frames?: string
      duration?: string
      width?: number
      height?: number
    }[]
  }
  const video = data.streams?.find((stream) => stream.codec_type === 'video')
  if (!video?.avg_frame_rate) throw new Error('Cannot read the video frame rate')
  const fps = parseFrameRate(video.avg_frame_rate)
  const duration = Number(video.duration) || 0
  const counted = Number(video.nb_frames)
  const frames = counted > 0 ? counted : Math.round(duration * fps)
  return {
    fps,
    frames,
    duration: duration || frames / fps,
    audio: Boolean(data.streams?.some((stream) => stream.codec_type === 'audio')),
    width: video.width ?? 0,
    height: video.height ?? 0,
  }
}

export async function matchFpsFile(
  fromPath: string,
  toPath: string,
  outPath: string,
  mode: 'stretch' | 'hold' = 'stretch',
) {
  const source = await probeVideo(fromPath)
  const ref = await probeVideo(toPath)
  const plan = matchFpsPlan(source.duration, ref.fps, ref.frames)
  const pad = Math.max(0, plan.targetDuration - source.duration) + 0.5
  const args = [
    '-y',
    '-i',
    fromPath,
    '-vf',
    mode === 'hold'
      ? `fps=${plan.fps},tpad=stop_mode=clone:stop_duration=${pad.toFixed(3)}`
      : `setpts=${plan.setpts.toFixed(8)}*PTS,fps=${plan.fps}`,
    '-frames:v',
    String(plan.frames),
    ...(mode === 'hold' ? ['-t', (plan.frames / plan.fps).toFixed(6)] : []),
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
  ]
  if (source.audio && mode === 'stretch') {
    args.push('-af', atempoChain(source.duration / plan.targetDuration), '-c:a', 'aac')
  } else if (source.audio) {
    args.push('-c:a', 'aac')
  } else {
    args.push('-an')
  }
  args.push(outPath)
  const encoded = await run('ffmpeg', args)
  if (encoded.code !== 0) throw new Error('Could not match the frame rate')
  return probeVideo(outPath)
}

/** Frames to drop from the start of `generated` so its motion lines up with `reference`.
 * Positive means the generated clip is late. 0 means leave it alone. */
export function motionLagFrames(reference: number[], generated: number[], maxLag = 15): number {
  const score = (off: number) => {
    let n = 0
    let sa = 0
    let sb = 0
    for (let i = 0; i < reference.length; i++) {
      const j = i + off
      if (j < 0 || j >= generated.length) continue
      sa += reference[i]
      sb += generated[j]
      n++
    }
    if (n < 20) return -1
    const ma = sa / n
    const mb = sb / n
    let num = 0
    let da = 0
    let db = 0
    for (let i = 0; i < reference.length; i++) {
      const j = i + off
      if (j < 0 || j >= generated.length) continue
      const x = reference[i] - ma
      const y = generated[j] - mb
      num += x * y
      da += x * x
      db += y * y
    }
    if (da === 0 || db === 0) return 0
    return num / Math.sqrt(da * db)
  }
  const zero = score(0)
  let bestOff = 0
  let best = zero
  for (let off = -maxLag; off <= maxLag; off++) {
    const next = score(off)
    if (next > best) {
      best = next
      bestOff = off
    }
  }
  if (best < 0.45 || best < zero + 0.08) return 0
  return bestOff
}

/** setpts factor that puts `generated` motion onto `reference` speed. 1 means leave it. */
export function motionSpeed(reference: number[], generated: number[], minDelta = 0.06): number {
  const score = (speed: number, off: number) => {
    let n = 0
    let sa = 0
    let sb = 0
    const pairs: [number, number][] = []
    for (let i = 0; i < reference.length; i++) {
      const j = Math.round(i * speed + off)
      if (j < 0 || j >= generated.length) continue
      pairs.push([reference[i], generated[j]])
      sa += reference[i]
      sb += generated[j]
      n++
    }
    if (n < 40) return -1
    const ma = sa / n
    const mb = sb / n
    let num = 0
    let da = 0
    let db = 0
    for (const [x, y] of pairs) {
      const dx = x - ma
      const dy = y - mb
      num += dx * dy
      da += dx * dx
      db += dy * dy
    }
    if (da === 0 || db === 0) return -1
    return num / Math.sqrt(da * db)
  }
  let baseline = -1
  for (let off = -30; off <= 30; off++) baseline = Math.max(baseline, score(1, off))
  let best = baseline
  let speed = 1
  for (let step = 50; step <= 200; step++) {
    const candidate = step / 100
    for (let off = -30; off <= 30; off++) {
      const next = score(candidate, off)
      if (next > best) {
        best = next
        speed = candidate
      }
    }
  }
  if (best < 0.55 || best < baseline + 0.12 || Math.abs(speed - 1) < minDelta) return 1
  return 1 / speed
}

async function grayEnergy(filePath: string): Promise<number[]> {
  const rawPath = `${filePath}.raw`
  const width = 32
  const height = 32
  const dumped = await run('ffmpeg', [
    '-y',
    '-i',
    filePath,
    '-vf',
    `scale=${width}:${height},format=gray`,
    '-f',
    'rawvideo',
    rawPath,
  ])
  if (dumped.code !== 0) return []
  const raw = await readFile(rawPath)
  const px = width * height
  const frames: Buffer[] = []
  for (let i = 0; i + px <= raw.length; i += px) frames.push(raw.subarray(i, i + px))
  const energy: number[] = []
  for (let i = 0; i < frames.length - 1; i++) {
    let sum = 0
    const a = frames[i]
    const b = frames[i + 1]
    for (let p = 0; p < px; p++) sum += Math.abs(a[p] - b[p])
    energy.push(sum / px)
  }
  return energy
}

async function shiftFrames(fromPath: string, outPath: string, lag: number, frames: number, fps: number) {
  const skip = Math.abs(lag)
  const pad = (skip / fps + 0.05).toFixed(3)
  const vf =
    lag > 0
      ? `trim=start_frame=${skip},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${pad}`
      : `tpad=start_mode=clone:start_duration=${pad},trim=end_frame=${frames},setpts=PTS-STARTPTS`
  const encoded = await run('ffmpeg', [
    '-y',
    '-i',
    fromPath,
    '-vf',
    vf,
    '-frames:v',
    String(frames),
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ])
  if (encoded.code !== 0) throw new Error('Could not shift the motion')
}

async function scaleSpeed(fromPath: string, outPath: string, setpts: number, audio: boolean) {
  const args = [
    '-y',
    '-i',
    fromPath,
    '-vf',
    `setpts=${setpts.toFixed(6)}*PTS`,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
  ]
  if (audio) args.push('-af', atempoChain(1 / setpts), '-c:a', 'aac')
  else args.push('-an')
  args.push(outPath)
  const encoded = await run('ffmpeg', args)
  if (encoded.code !== 0) throw new Error('Could not match the motion speed')
}

/** Speed the generated clip up or down when its motion is clearly faster or slower. */
export async function alignSpeedToReference(
  source: Buffer,
  reference: Buffer,
  minDelta = 0.06,
): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-speed-'))
  try {
    const fromPath = join(dir, 'from.mp4')
    const toPath = join(dir, 'to.mp4')
    const outPath = join(dir, 'out.mp4')
    await writeFile(fromPath, source)
    await writeFile(toPath, reference)
    const setpts = motionSpeed(await grayEnergy(toPath), await grayEnergy(fromPath), minDelta)
    if (setpts === 1) return source
    const clip = await probeVideo(fromPath)
    await scaleSpeed(fromPath, outPath, setpts, clip.audio)
    const sped = await probeVideo(outPath)
    if (!(sped.duration > 0)) return source
    return await readFile(outPath)
  } catch {
    return source
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Slide a clip by a fraction of a second when its motion is clearly early or late. */
export async function alignMotionToReference(source: Buffer, reference: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-lag-'))
  try {
    const fromPath = join(dir, 'from.mp4')
    const toPath = join(dir, 'to.mp4')
    const outPath = join(dir, 'out.mp4')
    await writeFile(fromPath, source)
    await writeFile(toPath, reference)
    const lag = motionLagFrames(await grayEnergy(toPath), await grayEnergy(fromPath))
    if (lag === 0) return source
    const clip = await probeVideo(fromPath)
    await shiftFrames(fromPath, outPath, lag, clip.frames, clip.fps)
    const shifted = await probeVideo(outPath)
    if (shifted.frames !== clip.frames) return source
    return await readFile(outPath)
  } catch {
    return source
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function scaleTo720p(source: Buffer, reencode = false): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-720-'))
  try {
    const fromPath = join(dir, 'from.mp4')
    const outPath = join(dir, 'out.mp4')
    await writeFile(fromPath, source)
    const probed = await run('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      fromPath,
    ])
    if (probed.code !== 0) throw new Error('Cannot read the video')
    const data = JSON.parse(probed.stdout) as { streams?: { width?: number; height?: number }[] }
    const width = data.streams?.[0]?.width ?? 0
    const height = data.streams?.[0]?.height ?? 0
    const cover = cover720(width, height)
    const box = cover ?? target720(width, height)
    if (!box && !reencode) return source
    const clip = await probeVideo(fromPath)
    const outW = box?.width ?? width - (width % 2)
    const outH = box?.height ?? height - (height % 2)
    const vf = cover
      ? `scale=${cover.width}:${cover.height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${cover.width}:${cover.height}`
      : `scale=${outW}:${outH}:flags=lanczos`
    const args = [
      '-y',
      '-i',
      fromPath,
      '-vf',
      vf,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    ]
    if (clip.audio) args.push('-c:a', 'aac')
    else args.push('-an')
    args.push(outPath)
    const encoded = await run('ffmpeg', args)
    if (encoded.code !== 0) throw new Error('Could not fit the video to 720p')
    return await readFile(outPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function scaleTo1080(source: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-1080-'))
  try {
    const fromPath = join(dir, 'from.mp4')
    const outPath = join(dir, 'out.mp4')
    await writeFile(fromPath, source)
    const probed = await run('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      fromPath,
    ])
    if (probed.code !== 0) throw new Error('Cannot read the video')
    const data = JSON.parse(probed.stdout) as { streams?: { width?: number; height?: number }[] }
    const width = data.streams?.[0]?.width ?? 0
    const height = data.streams?.[0]?.height ?? 0
    const box = target1080(width, height)
    if (!box) return source
    const clip = await probeVideo(fromPath)
    const args = [
      '-y',
      '-i',
      fromPath,
      '-vf',
      `scale=${box.width}:${box.height}:flags=lanczos`,
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '16',
      '-pix_fmt',
      'yuv420p',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-color_range',
      'tv',
      '-x264-params',
      'colorprim=bt709:transfer=bt709:colormatrix=bt709',
    ]
    if (clip.audio) args.push('-c:a', 'aac')
    else args.push('-an')
    args.push(outPath)
    const encoded = await run('ffmpeg', args)
    if (encoded.code !== 0) throw new Error('Could not fit the video to 1080p')
    return await readFile(outPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Re-time `source` onto `reference` fps, frame count, and duration. Already-matching files are returned as-is.
 * `hold` keeps the original speed and cuts or freezes the tail. `stretch` fits the whole clip. */
export async function matchFpsToReference(
  source: Buffer,
  reference: Buffer,
  mode: 'stretch' | 'hold' = 'stretch',
): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-fit-'))
  try {
    const fromPath = join(dir, 'from.mp4')
    const toPath = join(dir, 'to.mp4')
    const outPath = join(dir, 'out.mp4')
    await writeFile(fromPath, source)
    await writeFile(toPath, reference)
    const from = await probeVideo(fromPath)
    const to = await probeVideo(toPath)
    if (sameClock(from, to)) return source
    const fitted = await matchFpsFile(fromPath, toPath, outPath, mode)
    if (!sameClock(fitted, to)) {
      throw new Error(`Could not match the frame count (${fitted.frames} frames, ${fitted.duration}s)`)
    }
    return await readFile(outPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function mp4Facts(
  file: Buffer,
): Promise<{ duration: number; fps: number; frames: number; width: number; height: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-dur-'))
  try {
    const path = join(dir, 'clip.mp4')
    await writeFile(path, file)
    const probed = await probeVideo(path)
    return {
      duration: probed.duration,
      fps: probed.fps,
      frames: probed.frames,
      width: probed.width,
      height: probed.height,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function mp4Duration(file: Buffer): Promise<number> {
  return (await mp4Facts(file)).duration
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(payload))
}

async function readBody(req: IncomingMessage): Promise<{ from?: string; to?: string }> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as { from?: string; to?: string }
}

function videoBytes(uri: string): Buffer {
  const match = /^data:[^;,]+;base64,([\s\S]*)$/.exec(uri)
  if (!match) throw new Error('Match FPS needs video files')
  return Buffer.from(match[1], 'base64')
}

/** Drop the last second. Frame count comes off the source fps so both locked clips lose the same second. */
export async function trimLastSecond(source: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'sugar-trim-'))
  try {
    const fromPath = join(dir, 'from.mp4')
    const outPath = join(dir, 'out.mp4')
    await writeFile(fromPath, source)
    const clip = await probeVideo(fromPath)
    const drop = Math.round(clip.fps)
    const frames = clip.frames - drop
    if (!(clip.fps > 0) || frames < 1) throw new Error('The video is shorter than one second')
    const args = [
      '-y',
      '-i',
      fromPath,
      '-frames:v',
      String(frames),
      '-map',
      '0:v:0',
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '16',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    ]
    if (clip.audio) args.push('-map', '0:a?', '-c:a', 'aac')
    else args.push('-an')
    args.push(outPath)
    const encoded = await run('ffmpeg', args)
    if (encoded.code !== 0) throw new Error('Could not trim the video')
    return await readFile(outPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function handleTrimTail(req: IncomingMessage, res: ServerResponse) {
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
    const video = (body as { video?: string }).video?.trim() ?? ''
    if (!video) {
      sendJson(res, 400, { error: 'A video is required' })
      return
    }
    const cut = await trimLastSecond(videoBytes(video))
    sendJson(res, 200, { src: `data:video/mp4;base64,${cut.toString('base64')}` })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not trim the video'
    sendJson(res, 500, { error: message })
  }
}

export async function handleMatchFps(req: IncomingMessage, res: ServerResponse) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-'))
  try {
    const body = await readBody(req)
    const from = body.from?.trim() ?? ''
    const to = body.to?.trim() ?? ''
    if (!from || !to) {
      sendJson(res, 400, { error: 'Two videos are required' })
      return
    }
    const fromPath = join(dir, 'from.mp4')
    const toPath = join(dir, 'to.mp4')
    const outPath = join(dir, 'out.mp4')
    await writeFile(fromPath, videoBytes(from))
    await writeFile(toPath, videoBytes(to))
    await matchFpsFile(fromPath, toPath, outPath)
    const buf = await readFile(outPath)
    sendJson(res, 200, { src: `data:video/mp4;base64,${buf.toString('base64')}` })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not match the frame rate'
    sendJson(res, 500, { error: message })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function framePsnr(a: string, aFrame: number, b: string, bFrame: number) {
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-psnr-'))
  try {
    const left = join(dir, 'a.png')
    const right = join(dir, 'b.png')
    const shot = async (src: string, frame: number, out: string) => {
      const result = await run('ffmpeg', [
        '-y',
        '-i',
        src,
        '-vf',
        `select=eq(n\\,${frame})`,
        '-vframes',
        '1',
        out,
      ])
      if (result.code !== 0) throw new Error('frame')
    }
    await shot(a, aFrame, left)
    await shot(b, bFrame, right)
    const scored = await run('ffmpeg', ['-i', left, '-i', right, '-lavfi', 'psnr', '-f', 'null', '-'])
    const match = /average:([0-9.]+|inf)/.exec(scored.stderr)
    if (!match) throw new Error('psnr')
    return match[1] === 'inf' ? 100 : Number(match[1])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const FACE_PYTHON = join(homedir(), '.local/share/sugar-dress-face/bin/python')
const KEEP_CLOTHES = fileURLToPath(new URL('./keep_clothes.py', import.meta.url))

/** Put the source face, skin, and still background back onto a Grok clothes edit. */
export async function keepSourcePlate(
  edited: Buffer,
  source: Buffer,
  fit?: { span: number; width: number },
  keepPerson = false,
): Promise<Buffer> {
  const giveUp = (message: string): never | Buffer => {
    if (keepPerson) throw new Error(message)
    console.error(message)
    return edited
  }
  const dir = await mkdtemp(join(tmpdir(), 'sugar-plate-'))
  try {
    const sourcePath = join(dir, 'source.mp4')
    const editedPath = join(dir, 'edited.mp4')
    const outPath = join(dir, 'out.mp4')
    const srcDir = join(dir, 'src')
    const editDir = join(dir, 'edit')
    const plateDir = join(dir, 'plate')
    await mkdir(srcDir)
    await mkdir(editDir)
    await mkdir(plateDir)
    await writeFile(sourcePath, source)
    await writeFile(editedPath, edited)
    const clip = await probeVideo(sourcePath)
    const pulled = await Promise.all([
      run('ffmpeg', ['-y', '-i', sourcePath, join(srcDir, '%04d.png')]),
      run('ffmpeg', ['-y', '-i', editedPath, join(editDir, '%04d.png')]),
    ])
    if (pulled.some((item) => item.code !== 0)) {
      return giveUp('Video cosplay plate: could not read frames')
    }
    const plated = await run(FACE_PYTHON, [
      KEEP_CLOTHES,
      srcDir,
      editDir,
      plateDir,
      ...(fit ? ['--span', String(fit.span), '--width', String(fit.width)] : []),
    ])
    if (plated.code !== 0 || !plated.stdout.includes('keep_clothes')) {
      return giveUp(`Video cosplay plate: ${(plated.stderr || plated.stdout).slice(-400)}`)
    }
    const frames = (await readdir(plateDir)).filter((name) => name.endsWith('.png')).length
    if (frames < 1) return giveUp('Video cosplay plate: no frames')
    const args = [
      '-y',
      '-framerate',
      clip.fps.toFixed(3),
      '-start_number',
      '1',
      '-i',
      join(plateDir, '%04d.png'),
      '-i',
      sourcePath,
      '-map',
      '0:v:0',
      '-frames:v',
      String(frames),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '16',
      '-pix_fmt',
      'yuv420p',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-color_range',
      'tv',
      '-x264-params',
      'colorprim=bt709:transfer=bt709:colormatrix=bt709',
    ]
    if (clip.audio) args.push('-map', '1:a:0', '-c:a', 'aac', '-t', (frames / clip.fps).toFixed(3))
    args.push(outPath)
    const encoded = await run('ffmpeg', args)
    if (encoded.code !== 0) {
      return giveUp(`Video cosplay plate: ${encoded.stderr.slice(-400)}`)
    }
    return await readFile(outPath)
  } catch (err) {
    if (keepPerson) throw err
    const message = err instanceof Error ? err.message : 'plate failed'
    console.error(`Video cosplay plate: ${message}`)
    return edited
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('matchFps')
if (isDirectRun) {
  const plan = matchFpsPlan(6.033333, 24, 145)
  if (plan.frames !== 145 || Math.abs(plan.fps - 24) > 0.001 || plan.setpts < 0.9 || plan.setpts > 1.1) {
    throw new Error('plan')
  }
  if (Math.abs(parseFrameRate('30000/1001') - 29.97) > 0.01) throw new Error('rate')
  if (target720(720, 1280) !== null || target720(1280, 720) !== null || target720(704, 1280) !== null) {
    throw new Error('720 already')
  }
  const fitted = target720(768, 1344)
  const wide = target720(1920, 1080)
  if (!fitted || fitted.width !== 720 || fitted.height !== 1260) throw new Error('720 portrait')
  if (!wide || wide.width !== 1280 || wide.height !== 720) throw new Error('720 landscape')
  const snapped = cover720(704, 1280)
  if (
    cover720(720, 1280) !== null ||
    cover720(1280, 720) !== null ||
    cover720(480, 480) !== null ||
    !snapped ||
    snapped.width !== 720 ||
    snapped.height !== 1280
  ) {
    throw new Error('cover 720')
  }
  const hd = target1080(720, 1280)
  if (target1080(1080, 1920) !== null || target1080(1920, 1080) !== null) throw new Error('1080 already')
  if (!hd || hd.width !== 1080 || hd.height !== 1920) throw new Error('1080 portrait')
  const refEnergy = Array.from({ length: 40 }, () => 0)
  const lateEnergy = Array.from({ length: 40 }, () => 0)
  refEnergy[8] = 1
  refEnergy[20] = 1
  lateEnergy[14] = 1
  lateEnergy[26] = 1
  if (motionLagFrames(refEnergy, lateEnergy) !== 6) throw new Error('lag')
  if (motionLagFrames(refEnergy, refEnergy) !== 0) throw new Error('lag zero')
  const pace = Array.from({ length: 120 }, (_, i) => Math.sin(i / 7) ** 2)
  const slower = Array.from({ length: 120 }, (_, i) => pace[Math.min(119, Math.round(i / 1.25))])
  const sped = motionSpeed(pace, slower)
  if (Math.abs(sped - 0.8) > 0.03) throw new Error(`speed ${sped}`)
  if (motionSpeed(pace, pace) !== 1) throw new Error('speed one')
  const dir = await mkdtemp(join(tmpdir(), 'sugar-fps-check-'))
  try {
    const narrow = await run('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=gray:s=64x116:d=0.2',
      '-r',
      '24',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(dir, 'narrow.mp4'),
    ])
    if (narrow.code !== 0) throw new Error('narrow')
    await writeFile(join(dir, 'covered.mp4'), await scaleTo720p(await readFile(join(dir, 'narrow.mp4'))))
    const covered = await probeVideo(join(dir, 'covered.mp4'))
    if (covered.width !== 720 || covered.height !== 1280) {
      throw new Error(`cover ${covered.width}x${covered.height}`)
    }
    const made = await run('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=gray:s=64x64:d=1',
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(dir, 'from.mp4'),
    ])
    const ref = await run('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=gray:s=64x64:d=1',
      '-r',
      '24',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(dir, 'to.mp4'),
    ])
    if (made.code !== 0 || ref.code !== 0) throw new Error('sample')
    const out = await matchFpsFile(join(dir, 'from.mp4'), join(dir, 'to.mp4'), join(dir, 'out.mp4'))
    const target = await probeVideo(join(dir, 'to.mp4'))
    if (Math.abs(out.fps - target.fps) > 0.05 || out.frames !== target.frames) {
      throw new Error(`frames ${out.frames} vs ${target.frames} at ${out.fps}`)
    }
    const same = await readFile(join(dir, 'to.mp4'))
    const fitted = await matchFpsToReference(same, same)
    if (!fitted.equals(same)) throw new Error('skip')
    const long = await run('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=s=64x64:r=24:d=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(dir, 'long.mp4'),
    ])
    const short = await run('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=s=64x64:r=24:d=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(dir, 'short.mp4'),
    ])
    if (long.code !== 0 || short.code !== 0) throw new Error('hold sample')
    const heldProbe = await matchFpsFile(
      join(dir, 'long.mp4'),
      join(dir, 'short.mp4'),
      join(dir, 'held.mp4'),
      'hold',
    )
    const shortFacts = await probeVideo(join(dir, 'short.mp4'))
    if (
      heldProbe.frames !== shortFacts.frames ||
      Math.abs(heldProbe.fps - shortFacts.fps) > 0.05 ||
      Math.abs(heldProbe.duration - shortFacts.frames / shortFacts.fps) > 1.5 / shortFacts.fps
    ) {
      throw new Error(
        `hold ${heldProbe.frames} frames ${heldProbe.duration}s vs ${shortFacts.frames} frames ${shortFacts.duration}s`,
      )
    }
    const near = await framePsnr(join(dir, 'held.mp4'), 8, join(dir, 'long.mp4'), 8)
    const far = await framePsnr(join(dir, 'held.mp4'), 8, join(dir, 'long.mp4'), 16)
    if (!(near > far + 5)) throw new Error(`hold shifted ${near} vs ${far}`)
    const longFacts = await probeVideo(join(dir, 'long.mp4'))
    const trimmed = await trimLastSecond(await readFile(join(dir, 'long.mp4')))
    await writeFile(join(dir, 'trimmed.mp4'), trimmed)
    const trimmedFacts = await probeVideo(join(dir, 'trimmed.mp4'))
    if (trimmedFacts.frames !== longFacts.frames - Math.round(longFacts.fps)) {
      throw new Error(`trim ${trimmedFacts.frames} vs ${longFacts.frames}`)
    }
    const tiny = join(dir, 'tiny.mp4')
    const madeTiny = await run('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=gray:s=64x64:r=24',
      '-frames:v',
      '8',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      tiny,
    ])
    if (madeTiny.code !== 0) throw new Error('tiny')
    let shortTrim = false
    try {
      await trimLastSecond(await readFile(tiny))
    } catch {
      shortTrim = true
    }
    if (!shortTrim) throw new Error('trim short')
    const srcPlate = join(dir, 'plate-src.mp4')
    const editPlate = join(dir, 'plate-edit.mp4')
    const gray = await run('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x808080:s=160x240:d=0.2:r=24',
      '-vf',
      'drawbox=x=50:y=20:w=60:h=180:color=0xC89682:t=fill',
      '-frames:v',
      '4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '8',
      srcPlate,
    ])
    const red = await run('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x767676:s=160x240:d=0.2:r=24',
      '-vf',
      'drawbox=x=50:y=20:w=60:h=180:color=0xB41428:t=fill',
      '-frames:v',
      '4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '8',
      editPlate,
    ])
    if (gray.code !== 0 || red.code !== 0) throw new Error('plate fixture')
    const plated = await keepSourcePlate(await readFile(editPlate), await readFile(srcPlate))
    const shot = join(dir, 'plated.png')
    await writeFile(join(dir, 'plated.mp4'), plated)
    const snap = await run('ffmpeg', ['-y', '-i', join(dir, 'plated.mp4'), '-frames:v', '1', shot])
    if (snap.code !== 0) throw new Error('plate snap')
    const plateClip = await probeVideo(join(dir, 'plated.mp4'))
    if (plateClip.frames !== 4) throw new Error(`plate frames ${plateClip.frames}`)
    const check = await run(FACE_PYTHON, [
      '-c',
      `from PIL import Image
import sys
im = Image.open(sys.argv[1]).convert('RGB')
bg = im.getpixel((4, 4))
cloth = im.getpixel((80, 110))
if abs(bg[0] - 128) > 6:
    raise SystemExit(f'bg {bg}')
if cloth[0] < 140 or cloth[1] > 80:
    raise SystemExit(f'cloth {cloth}')
print('plate fixture ok')`,
      shot,
    ])
    if (check.code !== 0) throw new Error(check.stdout + check.stderr)
    console.log('matchFps ok')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
