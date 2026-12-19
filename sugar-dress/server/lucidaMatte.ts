import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PYTHON = path.join(homedir(), '.local/share/sugar-dress-mflux/venv/bin/python')
const SCRIPT = fileURLToPath(new URL('./lucida_matte.py', import.meta.url))

export type MatteEngine = 'lucida' | 'birefnet' | 'birefnet-hr'

type Job = { src: string; out: string; x: number; y: number; w: number; h: number; engine: MatteEngine }
type Result = { ok: boolean; error?: string }

let child: ChildProcessWithoutNullStreams | null = null
let ready = false
let buffer = ''
let stderr = ''
let current: { resolve: (result: Result) => void; reject: (err: Error) => void } | null = null
const queue: Array<Job & { resolve: (result: Result) => void; reject: (err: Error) => void }> = []
const JOB_TIMEOUT_MS = 5 * 60 * 1000
let jobTimer: ReturnType<typeof setTimeout> | null = null

function clearJobTimer() {
  if (jobTimer) {
    clearTimeout(jobTimer)
    jobTimer = null
  }
}

function failAll(err: Error) {
  clearJobTimer()
  const pending = current
  current = null
  const dead = child
  child = null
  pending?.reject(err)
  for (const job of queue.splice(0)) job.reject(err)
  if (dead && dead.exitCode == null && !dead.killed) dead.kill('SIGTERM')
}

function takeLine(line: string) {
  if (!line.startsWith('LUCIDA ')) return
  clearJobTimer()
  const pending = current
  current = null
  try {
    const result = JSON.parse(line.slice(7)) as Result
    if (!result.ok) pending?.reject(new Error(result.error || 'Lucida 失敗'))
    else pending?.resolve(result)
  } catch (err) {
    pending?.reject(err instanceof Error ? err : new Error(String(err)))
  }
  pump()
}

function pump() {
  if (!ready || current || queue.length === 0 || !child) return
  const { resolve, reject, ...job } = queue.shift()!
  current = { resolve, reject }
  clearJobTimer()
  jobTimer = setTimeout(() => failAll(new Error('Lucida timed out')), JOB_TIMEOUT_MS)
  child.stdin.write(`${JSON.stringify(job)}\n`)
}

function ensure() {
  if (child && child.exitCode == null && !child.killed) return
  ready = false
  child = spawn(PYTHON, [SCRIPT, '--serve'], {
    cwd: path.dirname(SCRIPT),
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  buffer = ''
  stderr = ''
  child.on('spawn', () => {
    ready = true
    pump()
  })
  child.stdout.on('data', (buf: Buffer) => {
    buffer += buf.toString()
    let nl = buffer.indexOf('\n')
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      nl = buffer.indexOf('\n')
      if (line) takeLine(line)
    }
  })
  child.stderr.on('data', (buf: Buffer) => {
    stderr = (stderr + buf.toString()).slice(-1500)
  })
  child.stdin.on('error', (err) => {
    failAll(err instanceof Error ? err : new Error(String(err)))
  })
  child.on('error', (err) => failAll(err instanceof Error ? err : new Error(String(err))))
  child.on('exit', (code) => {
    ready = false
    if (current || queue.length > 0) {
      const line = stderr
        .split('\n')
        .map((part) => part.trim())
        .filter(Boolean)
        .at(-1)
      failAll(new Error(line || (code ? 'Lucida 中斷' : 'Lucida 已結束')))
    } else child = null
  })
}

function ask(job: Job): Promise<Result> {
  ensure()
  return new Promise((resolve, reject) => {
    queue.push({ ...job, resolve, reject })
    pump()
  })
}

export async function extractLucida(
  src: string,
  crop: { x: number; y: number; w: number; h: number },
  engine: MatteEngine = 'lucida',
): Promise<string> {
  if (!existsSync(PYTHON) || !existsSync(SCRIPT)) throw new Error('Lucida 還沒裝好')
  const match = /^data:([^;]+);base64,(.+)$/s.exec(src)
  if (!match) throw new Error('圖片格式不對')
  const dir = await mkdtemp(path.join(tmpdir(), 'lucida-'))
  const srcFile = path.join(dir, 'src.bin')
  const outFile = path.join(dir, 'out.png')
  try {
    await writeFile(srcFile, Buffer.from(match[2], 'base64'))
    await ask({ src: srcFile, out: outFile, ...crop, engine })
    if (!existsSync(outFile)) throw new Error('Lucida 沒寫出圖片')
    const buf = await readFile(outFile)
    return `data:image/png;base64,${buf.toString('base64')}`
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
