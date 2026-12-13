import { COSPLAY_PACKAGE, COSPLAY_THEMES, type BikiniKind } from './dressEdit'

/** Most images one run may make, across every step and every input. */
export const MAX_FLOW_IMAGES = 40

/** `from` value for the photo the flow starts on. */
export const FLOW_PHOTO = 'photo'

export const FLOW_COLORS = ['red', 'dark blue', 'green', 'white', 'leopard-print', 'pink', 'purple', 'black', 'yellow'] as const

export const BIKINI_COUNTS = [1, 3, 5] as const
export const COSPLAY_COUNTS = [1, 2, 3] as const

export type FlowAction =
  | 'auto_bikini'
  | 'cosplay'
  | 'pose'
  | 'prompt_dress'
  | 'extract_person'
  | 'extract_clothes'
  | 'save_couple'

export const FLOW_ACTIONS: { id: FlowAction; label: string }[] = [
  { id: 'auto_bikini', label: 'Auto Bikini' },
  { id: 'cosplay', label: 'Cosplay' },
  { id: 'pose', label: 'POSING' },
  { id: 'prompt_dress', label: 'Prompt Dress' },
  { id: 'extract_person', label: 'Extract person' },
  { id: 'extract_clothes', label: 'Extract clothes' },
  { id: 'save_couple', label: 'Save couple' },
]

/** Background removal engines of Extract person (the first is the popup's "Original"). */
export const EXTRACT_ENGINES = [
  { id: 'modnet', label: 'Original' },
  { id: 'birefnet', label: 'BiRefNet FP16' },
  { id: 'birefnet-hr', label: 'BiRefNet HR' },
  { id: 'lucida', label: 'Lucida FP16' },
] as const
export type ExtractEngineId = (typeof EXTRACT_ENGINES)[number]['id']

type StepBase = {
  id: string
  /** FLOW_PHOTO, or the id of an earlier step. The step runs once on every result of that step. */
  from: string
  /** Remove this step's input images from the canvas once the step has made all its images. */
  delete_inputs?: boolean
}

/** `pose`: each image also gets a different new pose, so no separate POSING step is needed. */
export type BikiniStep = StepBase & { action: 'auto_bikini'; kind: BikiniKind; count: 1 | 3 | 5; color?: string; pose?: boolean }
export type CosplayStep = StepBase & { action: 'cosplay'; theme: string; count: 1 | 2 | 3; neon?: boolean }
export type PoseStep = StepBase & { action: 'pose' }
export type PromptDressStep = StepBase & { action: 'prompt_dress'; text: string }
/** No generation: cuts the person out of each input (background removed). */
export type ExtractPersonStep = StepBase & { action: 'extract_person'; engine?: ExtractEngineId }
/** No generation: keeps only the clothes of each input. */
export type ExtractClothesStep = StepBase & { action: 'extract_clothes' }
/** Makes no image. Saves each result of the image step right above it (always its `from`) with the image
 * it came from, as one gallery couple. `pair_with` names an earlier step in the chain (or the photo) to
 * take the first image from instead. `middle` names a step in the chain whose image goes between the two,
 * e.g. the dressed girl before her clothes were cut out. */
export type SaveCoupleStep = StepBase & { action: 'save_couple'; pair_with?: string; middle?: string }

export type DressFlowStep =
  | BikiniStep
  | CosplayStep
  | PoseStep
  | PromptDressStep
  | ExtractPersonStep
  | ExtractClothesStep
  | SaveCoupleStep

/** Step (or FLOW_PHOTO) whose image a Save couple step pairs each result with: `pair_with`, else the
 * nearest step up the chain whose results stay on the canvas (inputs of delete_inputs steps are skipped). */
export function coupleSource(steps: DressFlowStep[], step: SaveCoupleStep): string {
  if (step.pair_with) return step.pair_with
  const chain = chainAbove(steps, step.from)
  let consumer = steps.find((item) => item.id === step.from)
  for (const id of chain) {
    if (!consumer?.delete_inputs) return id
    consumer = steps.find((item) => item.id === id)
  }
  return chain[0] ?? FLOW_PHOTO
}

/** Steps whose results are an ancestor chain of `id`, nearest first (ends with FLOW_PHOTO). */
export function chainAbove(steps: DressFlowStep[], id: string): string[] {
  const out: string[] = []
  let at = id
  while (at !== FLOW_PHOTO) {
    const step = steps.find((item) => item.id === at)
    if (!step) break
    out.push(step.from)
    at = step.from
  }
  return out
}

/** Steps that make new images, so a later step can use their results. */
export function makesImages(step: DressFlowStep): boolean {
  return step.action !== 'save_couple'
}

/** Settings fingerprint for resume (everything but delete_inputs). */
export function stepSignature(step: DressFlowStep): string {
  const { delete_inputs: _deleteInputs, ...rest } = step
  return JSON.stringify(rest)
}

/** Shared by the Dress Flow panel and scripts/dress-flow.py. `extra` keeps CLI-only keys (models, image, image_mode, api). */
export type DressFlow = { steps: DressFlowStep[]; extra?: Record<string, unknown> }

export type FlowCounts = {
  steps: Record<string, { inputs: number; perInput: number; total: number }>
  total: number
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

export const EXAMPLE_FLOW = `{
  "steps": [
    { "id": "bikini", "action": "auto_bikini", "kind": "bikini", "count": 5 },
    { "id": "police", "action": "cosplay", "theme": "police", "count": 1, "from": "bikini" },
    { "id": "pose", "action": "pose", "from": "police" }
  ]
}`

/** Images one input makes on this step. Package makes one look per package theme. */
export function perInputCount(step: DressFlowStep): number {
  if (step.action === 'auto_bikini') return step.count
  if (step.action === 'cosplay') return step.theme === 'package' ? COSPLAY_PACKAGE.length : step.count
  return 1
}

/** `photos` is how many images the flow starts from (several selected on the canvas). */
export function planCounts(steps: DressFlowStep[], photos = 1): FlowCounts {
  const out: FlowCounts = { steps: {}, total: 0 }
  for (const step of steps) {
    const inputs = step.from === FLOW_PHOTO ? photos : (out.steps[step.from]?.total ?? 0)
    const perInput = perInputCount(step)
    out.steps[step.id] = { inputs, perInput, total: inputs * perInput }
    if (makesImages(step)) out.total += inputs * perInput
  }
  return out
}

export function themeLabel(themeId: string): string {
  if (themeId === 'package') return 'Package'
  return COSPLAY_THEMES.find((theme) => theme.id === themeId)?.label ?? themeId
}

export function stepLabel(step: DressFlowStep): string {
  switch (step.action) {
    case 'auto_bikini':
      return `${step.kind === 'lingerie' ? 'Lingerie' : 'Auto Bikini'} x${step.count}${step.color ? ` ${step.color}` : ''}${step.pose ? ' + pose' : ''}`
    case 'cosplay':
      return `Cosplay ${themeLabel(step.theme)}${step.theme === 'package' ? '' : ` x${step.count}`}${step.neon ? ' neon' : ''}`
    case 'pose':
      return 'POSING'
    case 'prompt_dress':
      return `Prompt Dress: ${step.text.length > 28 ? `${step.text.slice(0, 28)}…` : step.text}`
    case 'extract_person':
      return step.engine && step.engine !== 'modnet'
        ? `Extract person (${EXTRACT_ENGINES.find((item) => item.id === step.engine)?.label ?? step.engine})`
        : 'Extract person'
    case 'extract_clothes':
      return 'Extract clothes'
    case 'save_couple':
      return step.pair_with ? `Save couple with ${step.pair_with === FLOW_PHOTO ? 'photo' : step.pair_with}` : 'Save couple'
  }
}

export function defaultStep(action: FlowAction, id: string, from: string): DressFlowStep {
  switch (action) {
    case 'auto_bikini':
      return { id, from, action, kind: 'bikini', count: 5, pose: true }
    case 'cosplay':
      return { id, from, action, theme: COSPLAY_THEMES[0]?.id ?? 'police', count: 1 }
    case 'pose':
      return { id, from, action }
    case 'prompt_dress':
      return { id, from, action, text: '' }
    case 'extract_person':
    case 'extract_clothes':
    case 'save_couple':
      return { id, from, action }
  }
}

type Parsed = { ok: true; flow: DressFlow } | { ok: false; error: string }

function parseStep(
  raw: unknown,
  index: number,
  seen: Set<string>,
  couples: Set<string>,
  earlier: DressFlowStep[],
): DressFlowStep | string {
  const where = `step ${index + 1}`
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return `${where} must be an object`
  const step = raw as Record<string, unknown>
  const id = step.id ?? `step${index + 1}`
  if (typeof id !== 'string' || !ID_PATTERN.test(id) || id === FLOW_PHOTO) {
    return `${where}: id must be 1-32 letters, numbers, - or _ (and not "${FLOW_PHOTO}")`
  }
  if (seen.has(id)) return `${where}: id "${id}" is used twice`
  const from = step.from ?? FLOW_PHOTO
  if (step.action !== 'save_couple') {
    if (typeof from !== 'string' || (from !== FLOW_PHOTO && !seen.has(from))) {
      return `${where}: from must be "${FLOW_PHOTO}" or the id of an earlier step`
    }
    if (couples.has(from)) return `${where}: a Save couple step makes no images, so nothing can use it as input`
  }
  if (step.delete_inputs != null && typeof step.delete_inputs !== 'boolean') {
    return `${where}: delete_inputs must be true or false`
  }
  const base = {
    id,
    from: typeof from === 'string' ? from : FLOW_PHOTO,
    ...(step.delete_inputs ? { delete_inputs: true } : {}),
  }

  switch (step.action) {
    case 'auto_bikini': {
      const kind = step.kind ?? 'bikini'
      if (kind !== 'bikini' && kind !== 'lingerie') return `${where}: kind must be bikini or lingerie`
      const count = step.count ?? 5
      if (!BIKINI_COUNTS.includes(count as 1 | 3 | 5)) return `${where}: count must be 1, 3, or 5`
      const color = typeof step.color === 'string' ? step.color.trim().toLowerCase() : step.color == null ? '' : null
      if (color === null) return `${where}: color must be text`
      if (color && count !== 1) return `${where}: color only works with count 1`
      if (color && !(FLOW_COLORS as readonly string[]).includes(color)) {
        return `${where}: color must be one of ${FLOW_COLORS.join(', ')}`
      }
      if (step.pose != null && typeof step.pose !== 'boolean') return `${where}: pose must be true or false`
      return {
        ...base,
        action: 'auto_bikini',
        kind,
        count: count as 1 | 3 | 5,
        ...(color ? { color } : {}),
        ...(step.pose ? { pose: true } : {}),
      }
    }
    case 'cosplay': {
      const theme = step.theme
      if (typeof theme !== 'string' || (theme !== 'package' && !COSPLAY_THEMES.some((item) => item.id === theme))) {
        return `${where}: theme must be package or one of ${COSPLAY_THEMES.map((item) => item.id).join(', ')}`
      }
      const count = step.count ?? 1
      if (!COSPLAY_COUNTS.includes(count as 1 | 2 | 3)) return `${where}: count must be 1, 2, or 3`
      if (step.neon != null && typeof step.neon !== 'boolean') return `${where}: neon must be true or false`
      return { ...base, action: 'cosplay', theme, count: count as 1 | 2 | 3, ...(step.neon ? { neon: true } : {}) }
    }
    case 'pose':
      return { ...base, action: 'pose' }
    case 'prompt_dress': {
      const text = typeof step.text === 'string' ? step.text.trim() : ''
      if (!text) return `${where}: Prompt Dress needs text`
      return { ...base, action: 'prompt_dress', text }
    }
    case 'extract_person': {
      const engine = step.engine ?? 'modnet'
      if (!EXTRACT_ENGINES.some((item) => item.id === engine)) {
        return `${where}: engine must be one of ${EXTRACT_ENGINES.map((item) => item.id).join(', ')}`
      }
      return { ...base, action: 'extract_person', ...(engine !== 'modnet' ? { engine: engine as ExtractEngineId } : {}) }
    }
    case 'extract_clothes':
      return { ...base, action: 'extract_clothes' }
    case 'save_couple': {
      const above = [...earlier].reverse().find(makesImages)?.id
      if (!above) return `${where}: Save couple needs an image step above it`
      const pairWith = step.pair_with
      if (pairWith != null && (typeof pairWith !== 'string' || !chainAbove(earlier, above).includes(pairWith))) {
        return `${where}: pair_with must be "${FLOW_PHOTO}" or a step that "${above}" was made from`
      }
      const middle = step.middle
      if (
        middle != null &&
        (typeof middle !== 'string' || middle === FLOW_PHOTO || !chainAbove(earlier, above).includes(middle))
      ) {
        return `${where}: middle must be a step that "${above}" was made from`
      }
      return {
        ...base,
        from: above,
        action: 'save_couple',
        ...(pairWith ? { pair_with: pairWith } : {}),
        ...(middle ? { middle } : {}),
      }
    }
    default:
      return `${where}: action must be one of ${FLOW_ACTIONS.map((item) => item.id).join(', ')}`
  }
}

export function parseDressFlow(data: unknown): Parsed {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'The flow must be a JSON object' }
  const { steps: raw, ...extra } = data as { steps?: unknown } & Record<string, unknown>
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: '"steps" must be a non-empty list' }
  const steps: DressFlowStep[] = []
  const seen = new Set<string>()
  const couples = new Set<string>()
  for (const [i, item] of raw.entries()) {
    const step = parseStep(item, i, seen, couples, steps)
    if (typeof step === 'string') return { ok: false, error: step }
    seen.add(step.id)
    if (!makesImages(step)) couples.add(step.id)
    steps.push(step)
  }
  const total = planCounts(steps).total
  if (total > MAX_FLOW_IMAGES) {
    return { ok: false, error: `This flow makes ${total} images. The limit is ${MAX_FLOW_IMAGES}.` }
  }
  return { ok: true, flow: { steps, ...(Object.keys(extra).length ? { extra } : {}) } }
}

export function parseDressFlowText(text: string): Parsed {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Not valid JSON' }
  }
  return parseDressFlow(data)
}

export function serializeFlow(flow: DressFlow): string {
  const steps = flow.steps.map((step) => {
    const { id, from, ...rest } = step
    return from === FLOW_PHOTO ? { id, ...rest } : { id, ...rest, from }
  })
  return JSON.stringify({ ...flow.extra, steps }, null, 2)
}

/** After a move or a removal, point any broken `from` at the step above it (or the photo). */
export function repairFrom(steps: DressFlowStep[]): DressFlowStep[] {
  const seen = new Set<string>()
  const out: DressFlowStep[] = []
  let lastMaker = ''
  for (const step of steps) {
    const ok =
      step.action === 'save_couple' ? step.from === lastMaker : step.from === FLOW_PHOTO || seen.has(step.from)
    let fixed = ok ? step : { ...step, from: lastMaker || FLOW_PHOTO }
    if (fixed.action === 'save_couple' && fixed.pair_with && !chainAbove(out, fixed.from).includes(fixed.pair_with)) {
      const { pair_with: _pairWith, ...rest } = fixed
      fixed = rest
    }
    if (fixed.action === 'save_couple' && fixed.middle && !chainAbove(out, fixed.from).includes(fixed.middle)) {
      const { middle: _middle, ...rest } = fixed
      fixed = rest
    }
    if (makesImages(step)) {
      seen.add(step.id)
      lastMaker = step.id
    }
    out.push(fixed)
  }
  return out
}

export function nextStepId(steps: DressFlowStep[]): string {
  const used = new Set(steps.map((step) => step.id))
  let n = steps.length + 1
  while (used.has(`step${n}`)) n++
  return `step${n}`
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('dressFlow')
if (isDirectRun) {
  const bad = (data: unknown) => !parseDressFlow(data).ok
  const example = parseDressFlow(JSON.parse(EXAMPLE_FLOW))
  const legacy = parseDressFlow({ steps: [{ action: 'auto_bikini', count: 5 }] })
  const colored = parseDressFlow({ steps: [{ action: 'auto_bikini', count: 1, color: 'Red' }] })
  const pkg = parseDressFlow({
    steps: [
      { id: 'b', action: 'auto_bikini', count: 3 },
      { id: 'p', action: 'cosplay', theme: 'package', from: 'b' },
    ],
  })
  const counts = example.ok ? planCounts(example.flow.steps) : null
  const roundTrip = example.ok ? parseDressFlow(JSON.parse(serializeFlow(example.flow))) : null
  const repaired = repairFrom([
    { id: 'b', from: 'a', action: 'pose' },
    { id: 'a', from: FLOW_PHOTO, action: 'pose' },
  ])
  const couple = parseDressFlow({
    steps: [
      { id: 'a', action: 'auto_bikini', count: 3 },
      { id: 'c', action: 'save_couple', from: 'a' },
    ],
  })
  const cutChain = parseDressFlow({
    steps: [
      { id: 'b', action: 'auto_bikini', count: 3, pose: true },
      { id: 'c', action: 'cosplay', theme: 'police', from: 'b' },
      { id: 'p', action: 'extract_person', engine: 'birefnet', from: 'c' },
      { id: 'k', action: 'extract_clothes', from: 'p' },
      { id: 's', action: 'save_couple', from: 'k', pair_with: 'b', middle: 'c' },
    ],
  })
  const unpaired = repairFrom([
    { id: 'b', from: FLOW_PHOTO, action: 'pose' },
    { id: 'k', from: 'b', action: 'extract_clothes' },
    { id: 's', from: 'k', action: 'save_couple', pair_with: 'gone' },
  ])
  const oldCouple = parseDressFlow({
    steps: [
      { id: 'b', action: 'auto_bikini', count: 3 },
      { id: 'c', action: 'cosplay', theme: 'police', from: 'b' },
      { id: 'k', action: 'extract_clothes', from: 'c' },
      { id: 's', action: 'save_couple', from: 'c' },
    ],
  })
  if (
    !oldCouple.ok ||
    oldCouple.flow.steps[3].from !== 'k' ||
    repairFrom([
      { id: 'b', from: FLOW_PHOTO, action: 'pose' },
      { id: 'k', from: 'b', action: 'extract_clothes' },
      { id: 's', from: 'b', action: 'save_couple' },
    ])[2].from !== 'k' ||
    !cutChain.ok ||
    planCounts(cutChain.flow.steps).total !== 12 ||
    (cutChain.flow.steps[4] as SaveCoupleStep).pair_with !== 'b' ||
    (cutChain.flow.steps[4] as SaveCoupleStep).middle !== 'c' ||
    (cutChain.flow.steps[2] as ExtractPersonStep).engine !== 'birefnet' ||
    !parseDressFlow(JSON.parse(serializeFlow(cutChain.flow))).ok ||
    chainAbove(cutChain.flow.steps, 'k').join() !== `p,c,b,${FLOW_PHOTO}` ||
    (unpaired[2] as SaveCoupleStep).pair_with !== undefined ||
    coupleSource(
      [
        { id: 'b', from: FLOW_PHOTO, action: 'pose', delete_inputs: true },
        { id: 'c', from: 'b', action: 'pose' },
        { id: 'p', from: 'c', action: 'extract_person', delete_inputs: true },
        { id: 'k', from: 'p', action: 'extract_clothes', delete_inputs: true },
      ],
      { id: 's', from: 'k', action: 'save_couple' },
    ) !== 'b' ||
    coupleSource([{ id: 'b', from: FLOW_PHOTO, action: 'pose', delete_inputs: true }], {
      id: 's',
      from: 'b',
      action: 'save_couple',
    }) !== FLOW_PHOTO ||
    bad({
      steps: [
        { id: 'a', action: 'pose' },
        { id: 'z', action: 'pose' },
        { id: 's', action: 'save_couple', from: 'a', pair_with: 'z' },
      ],
    }) === false ||
    bad({
      steps: [
        { id: 'a', action: 'pose' },
        { id: 's', action: 'save_couple', middle: FLOW_PHOTO },
      ],
    }) === false ||
    bad({ steps: [{ action: 'extract_person', engine: 'magic' }] }) === false ||
    !couple.ok ||
    planCounts(couple.flow.steps).total !== 3 ||
    planCounts(couple.flow.steps).steps.c?.total !== 3 ||
    bad({ steps: [{ action: 'save_couple' }] }) === false ||
    bad({
      steps: [
        { id: 'a', action: 'pose' },
        { id: 'c', action: 'save_couple', from: 'a' },
        { id: 'd', action: 'pose', from: 'c' },
      ],
    }) === false ||
    repairFrom([
      { id: 'a', from: FLOW_PHOTO, action: 'pose' },
      { id: 'c', from: 'a', action: 'save_couple' },
      { id: 'd', from: 'c', action: 'pose' },
    ])[2].from !== 'a' ||
    !example.ok ||
    counts?.total !== 15 ||
    counts.steps.pose?.inputs !== 5 ||
    !legacy.ok ||
    legacy.flow.steps[0].id !== 'step1' ||
    legacy.flow.steps[0].from !== FLOW_PHOTO ||
    !colored.ok ||
    (colored.flow.steps[0] as BikiniStep).color !== 'red' ||
    !pkg.ok ||
    planCounts(pkg.flow.steps).total !== 3 + 3 * COSPLAY_PACKAGE.length ||
    !roundTrip?.ok ||
    roundTrip.flow.steps.length !== 3 ||
    repaired[0].from !== FLOW_PHOTO ||
    !parseDressFlow({ models: ['x'], steps: [{ action: 'pose' }] }).ok ||
    (parseDressFlow({ models: ['x'], steps: [{ action: 'pose' }] }) as { flow: DressFlow }).flow.extra?.models === undefined ||
    bad({ steps: [{ action: 'auto_bikini', count: 4 }] }) === false ||
    bad({ steps: [{ action: 'auto_bikini', count: 3, color: 'red' }] }) === false ||
    bad({ steps: [{ action: 'pose', from: 'nope' }] }) === false ||
    bad({ steps: [{ id: 'a', action: 'pose', from: 'b' }, { id: 'b', action: 'pose' }] }) === false ||
    bad({ steps: [{ id: 'a', action: 'pose' }, { id: 'a', action: 'pose' }] }) === false ||
    bad({ steps: [{ action: 'prompt_dress', text: '  ' }] }) === false ||
    bad({ steps: [{ action: 'cosplay', theme: 'astronaut' }] }) === false ||
    bad({ steps: [{ id: 'photo', action: 'pose' }] }) === false ||
    bad({
      steps: [
        { id: 'a', action: 'auto_bikini', count: 5 },
        { id: 'b', action: 'cosplay', theme: 'police', count: 3, from: 'a' },
        { id: 'c', action: 'cosplay', theme: 'nurse', count: 2, from: 'b' },
      ],
    }) === false ||
    bad({ steps: [] }) === false ||
    bad([]) === false
  ) {
    throw new Error('dressFlow check failed')
  }
  console.log('dressFlow ok')
}
