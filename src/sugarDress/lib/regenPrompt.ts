/** Combine stored prompt with optional user change notes for regeneration. */
export function buildRegenPrompt(
  metaPrompt: string,
  edits: { prompt?: string; note?: string },
): string {
  const note = edits.note?.trim()
  const basePrompt = (edits.prompt ?? '').trim() || metaPrompt
  return note ? `${basePrompt}\n\nChange: ${note}` : basePrompt
}

/** Recover prompt from storyboard-style captions when genMeta is missing. */
export function promptFromCaption(caption?: string): string | null {
  if (!caption) return null
  const m = caption.match(/^(?:畫面|視頻|Video)\s*[|｜](.+)$/m)
  const prompt = m?.[1]?.trim()
  return prompt || null
}

const VIDEO_PROMPT_KEY = 'sugar-dress-video-prompts'

function videoKey(src: string): string {
  const sample = `${src.length}:${src.slice(0, 64)}:${src.slice(-64)}`
  let hash = 5381
  for (let i = 0; i < sample.length; i++) hash = ((hash << 5) + hash + sample.charCodeAt(i)) | 0
  return String(hash)
}

/** Keep the prompt next to the video bytes, so Check Prompt still works if genMeta was missed. */
export function rememberVideoPrompt(src: string, prompt: string) {
  const text = prompt.trim()
  if (!text || !src) return
  try {
    const all = JSON.parse(localStorage.getItem(VIDEO_PROMPT_KEY) || '{}') as Record<string, string>
    all[videoKey(src)] = text
    const keys = Object.keys(all)
    while (keys.length > 40) {
      const oldest = keys.shift()
      if (oldest) delete all[oldest]
    }
    localStorage.setItem(VIDEO_PROMPT_KEY, JSON.stringify(all))
  } catch {
    /* private mode */
  }
}

export function videoPromptFor(item: {
  src: string
  caption?: string
  genMeta?: { prompt?: string }
}): string {
  const stored = item.genMeta?.prompt?.trim() || promptFromCaption(item.caption) || ''
  if (stored) return stored
  try {
    const all = JSON.parse(localStorage.getItem(VIDEO_PROMPT_KEY) || '{}') as Record<string, string>
    return all[videoKey(item.src)] || ''
  } catch {
    return ''
  }
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('regenPrompt')
if (isDirectRun) {
  if (videoPromptFor({ src: 'clip', genMeta: { prompt: 'wave once' } }) !== 'wave once') {
    throw new Error('stored prompt')
  }
  if (videoPromptFor({ src: 'clip', caption: 'Video | turn around' }) !== 'turn around') {
    throw new Error('caption prompt')
  }
  console.log('regenPrompt ok')
}
