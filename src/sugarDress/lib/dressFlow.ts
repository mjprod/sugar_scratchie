import type { BikiniKind } from './dressEdit'

/** One Dress menu action. Same choices as image menu > Auto Bikini. */
export type DressFlowStep = {
  action: 'auto_bikini'
  kind: BikiniKind
  count: 1 | 3 | 5
  color?: string
}

/** Shared by the Dress Flow panel and scripts/dress-flow.py. `models`, `image`, `image_mode` and `api` are CLI-only. */
export type DressFlow = { steps: DressFlowStep[] }

export const FLOW_COLORS = ['red', 'dark blue', 'green', 'white', 'leopard-print', 'pink', 'purple', 'black', 'yellow'] as const

const COUNTS = [1, 3, 5] as const

export const EXAMPLE_FLOW = `{
  "steps": [
    { "action": "auto_bikini", "kind": "bikini", "count": 5 }
  ]
}`

export function parseDressFlow(data: unknown): { ok: true; flow: DressFlow } | { ok: false; error: string } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'The flow must be a JSON object' }
  const raw = (data as { steps?: unknown }).steps
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: '"steps" must be a non-empty list' }
  const steps: DressFlowStep[] = []
  for (const [i, item] of raw.entries()) {
    const where = `step ${i + 1}`
    if (!item || typeof item !== 'object') return { ok: false, error: `${where} must be an object` }
    const step = item as Record<string, unknown>
    if (step.action !== 'auto_bikini') return { ok: false, error: `${where}: action must be auto_bikini` }
    const kind = step.kind ?? 'bikini'
    if (kind !== 'bikini' && kind !== 'lingerie') return { ok: false, error: `${where}: kind must be bikini or lingerie` }
    const count = step.count ?? 5
    if (!COUNTS.includes(count as 1 | 3 | 5)) return { ok: false, error: `${where}: count must be 1, 3, or 5` }
    const color = typeof step.color === 'string' ? step.color.trim().toLowerCase() : step.color == null ? '' : null
    if (color === null) return { ok: false, error: `${where}: color must be text` }
    if (color && count !== 1) return { ok: false, error: `${where}: color only works with count 1` }
    if (color && !(FLOW_COLORS as readonly string[]).includes(color)) {
      return { ok: false, error: `${where}: color must be one of ${FLOW_COLORS.join(', ')}` }
    }
    steps.push({ action: 'auto_bikini', kind, count: count as 1 | 3 | 5, ...(color ? { color } : {}) })
  }
  return { ok: true, flow: { steps } }
}

export function flowLookCount(flow: DressFlow): number {
  return flow.steps.reduce((sum, step) => sum + step.count, 0)
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('dressFlow')
if (isDirectRun) {
  const good = parseDressFlow(JSON.parse(EXAMPLE_FLOW))
  const colored = parseDressFlow({ steps: [{ action: 'auto_bikini', count: 1, color: 'Red' }] })
  if (
    !good.ok ||
    flowLookCount(good.flow) !== 5 ||
    !colored.ok ||
    colored.flow.steps[0].color !== 'red' ||
    parseDressFlow({ steps: [{ action: 'auto_bikini', count: 4 }] }).ok ||
    parseDressFlow({ steps: [{ action: 'auto_bikini', count: 3, color: 'red' }] }).ok ||
    parseDressFlow({ steps: [{ action: 'auto_bikini', count: 1, color: 'teal' }] }).ok ||
    parseDressFlow({ steps: [{ action: 'cosplay', count: 1 }] }).ok ||
    parseDressFlow({ steps: [] }).ok ||
    parseDressFlow([]).ok
  ) {
    throw new Error('dressFlow parse check failed')
  }
  console.log('dressFlow ok')
}
