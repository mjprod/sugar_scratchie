import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'

const PYTHON = path.join(homedir(), '.local/share/mxj-flux3-klein/venv/bin/python')
const SCRIPT = fileURLToPath(new URL('./color_match.py', import.meta.url))

function pythonBin(): string {
  return process.env.FLUX3_KLEIN_PYTHON?.trim() || PYTHON
}

const COLOR_MATCH_TIMEOUT_MS = 120_000

function childEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'FLUX3_KLEIN_PYTHON', 'PYTHONPATH']
  const env: NodeJS.ProcessEnv = {}
  for (const key of keep) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

function run(bin: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error('color-matcher timed out'))
    }, COLOR_MATCH_TIMEOUT_MS)
    let errTail = ''
    child.stderr.on('data', (buf: Buffer) => {
      errTail = (errTail + buf.toString()).slice(-2000)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error(String(err)))
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`color-matcher 結束（${code ?? 'signal'}）${errTail ? `\n${errTail.trim()}` : ''}`))
    })
  })
}

function writeDataUri(file: string, src: string): Promise<void> {
  const m = /^data:([^;]+);base64,(.+)$/s.exec(src)
  if (!m) return Promise.reject(new Error('色澤參考圖格式不對'))
  return writeFile(file, Buffer.from(m[2], 'base64'))
}

/** Recolour `generated` toward `reference`. The picture's shapes stay. */
export async function matchColorMatcher(generated: string, reference: string): Promise<string> {
  const python = pythonBin()
  if (!existsSync(python) || !existsSync(SCRIPT)) throw new Error('color-matcher 還沒裝好')
  const dir = await mkdtemp(path.join(tmpdir(), 'color-match-'))
  const srcFile = path.join(dir, 'src.bin')
  const refFile = path.join(dir, 'ref.bin')
  const outFile = path.join(dir, 'out.png')
  try {
    await writeDataUri(srcFile, generated)
    await writeDataUri(refFile, reference)
    await run(python, [SCRIPT, srcFile, refFile, outFile], dir)
    if (!existsSync(outFile)) throw new Error('色澤對應沒寫出圖片')
    const buf = await readFile(outFile)
    return `data:image/png;base64,${buf.toString('base64')}`
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
