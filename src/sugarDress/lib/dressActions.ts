import {
  autoBikiniPrompt,
  COSPLAY_PACKAGE,
  cosplayPrompt,
  dressEditPrompt,
  lookInColor,
  pickBikiniPoses,
  pickNeonColors,
  promptDressPrompt,
} from './dressEdit'
import { pickBikiniLooks, pickThemeLooks } from './cosplayPool'
import { themeLabel, type DressFlowStep } from './dressFlow'

/** Appended to Cosplay, POSING and Prompt Dress, chosen by whether the input photo is see-through. */
export const GROUND_SCENE = 'Keep the background exactly as in the first image. Do not replace the room.'
export const GROUND_EMPTY = 'The white around the person is empty. Do not add a background.'

/** Second image for POSING. */
export const POSE_IMAGE = '/pose-default.png'

const PICK_ATTEMPTS = 20

export type GallerySave = { prompt: string; kind?: 'bikini' | 'cosplay'; theme?: string }

/** One generate-image call, before the input photo is attached. Same for the canvas menu, the Flow panel and the CLI. */
export type DressVariant = {
  prompt: string
  flags: Record<string, boolean | number>
  /** Saved outfit photo, sent as the second image. */
  reference?: string
  /** Send POSE_IMAGE as the second image. */
  pose?: boolean
  /** Append GROUND_SCENE or GROUND_EMPTY to the prompt. */
  ground: boolean
  save: GallerySave
  /** Short text for logs. */
  note: string
}

/** Saved outfit photos by pool id (bikini, lingerie, or a Cosplay theme). The CLI passes none. */
export type OutfitPool = Record<string, string[]>

/** Pool ids this step reads, so the canvas can load them before picking. */
export function poolIdsFor(step: DressFlowStep): string[] {
  if (step.action === 'auto_bikini') return [step.kind]
  if (step.action === 'cosplay') return step.theme === 'package' ? [...COSPLAY_PACKAGE] : [step.theme]
  return []
}

function bikiniVariants(step: Extract<DressFlowStep, { action: 'auto_bikini' }>, count: number, pool: OutfitPool): DressVariant[] {
  const label = step.kind === 'lingerie' ? 'Lingerie' : 'Bikini'
  const poses = step.pose ? pickBikiniPoses(count) : []
  const out: DressVariant[] = []
  const seen = new Set<string>()
  // The mini rewrite collapses many cuts onto one text, so pick again until the looks differ.
  for (let attempt = 0; attempt < PICK_ATTEMPTS && out.length < count; attempt++) {
    for (const look of pickBikiniLooks(step.kind, count - out.length, pool[step.kind] ?? [])) {
      const costume = count === 1 && step.color && !look.reference ? lookInColor(look.costume, step.color) : look.costume
      const key = look.reference ?? costume
      if (seen.has(key)) continue
      seen.add(key)
      const pose = poses[out.length]
      out.push({
        prompt: autoBikiniPrompt(costume, step.kind, pose),
        flags: { gray: true, eight: true },
        ...(look.reference ? { reference: look.reference } : {}),
        ground: false,
        save: { prompt: label, ...(step.kind === 'bikini' ? { kind: 'bikini' as const } : {}) },
        note: pose ? `${costume} · ${pose}` : costume,
      })
    }
  }
  return out
}

function cosplayVariants(
  step: Extract<DressFlowStep, { action: 'cosplay' }>,
  count: number,
  pool: OutfitPool,
  donePackageThemes: string[] = [],
): DressVariant[] {
  const looks =
    step.theme === 'package'
      ? COSPLAY_PACKAGE.filter((id) => !donePackageThemes.includes(id))
          .flatMap((id) => pickThemeLooks(id, 1, pool[id] ?? []).map((look) => ({ ...look, themeId: id })))
          .slice(0, count)
      : pickThemeLooks(step.theme, count, pool[step.theme] ?? []).map((look) => ({ ...look, themeId: step.theme }))
  const neonColors = step.neon ? pickNeonColors(looks.length) : []
  const label = themeLabel(step.theme)
  return looks.map((look, i) => {
    const themeId = look.themeId
    return {
      prompt: cosplayPrompt(look.costume, neonColors[i]),
      flags: { cosplay: true },
      ...(look.reference ? { reference: look.reference } : {}),
      ground: true,
      save: {
        prompt: `Cosplay · ${step.theme === 'package' ? themeLabel(themeId) : label}`,
        kind: 'cosplay' as const,
        theme: themeId,
      },
      note: look.costume,
    }
  })
}

export function poseVariant(): DressVariant {
  return {
    prompt: dressEditPrompt({ userPrompt: '', apiPrompt: '', clothingIndex: null, poseIndex: 1, lockFace: true }),
    flags: { pose_index: 1 },
    pose: true,
    ground: true,
    save: { prompt: 'Generated' },
    note: 'POSING',
  }
}

export function promptDressVariant(text: string): DressVariant {
  return {
    prompt: promptDressPrompt(text),
    flags: { dress: true },
    ground: true,
    save: { prompt: 'Generated' },
    note: text,
  }
}

/** Looks for one input of this step. `count` is how many images that input makes. */
export function pickVariants(
  step: DressFlowStep,
  count: number,
  pool: OutfitPool = {},
  donePackageThemes: string[] = [],
): DressVariant[] {
  switch (step.action) {
    case 'auto_bikini':
      return bikiniVariants(step, count, pool)
    case 'cosplay':
      return cosplayVariants(step, count, pool, donePackageThemes)
    case 'pose':
      return [poseVariant()]
    case 'prompt_dress':
      return [promptDressVariant(step.text)]
    case 'extract_person':
    case 'extract_clothes':
    case 'save_couple':
      return []
  }
}

/** The /api/generate-image body. `second` is the reference or pose image as a data URI. */
export function variantRequest(
  variant: DressVariant,
  input: { flat: string; second?: string; scene: boolean; imageMode: string; provider: string },
): Record<string, unknown> {
  const ground = input.scene ? GROUND_SCENE : GROUND_EMPTY
  return {
    prompt: variant.ground ? `${variant.prompt}\n${ground}` : variant.prompt,
    images: input.second ? [input.flat, input.second] : [input.flat],
    aspect_ratio: '9:16',
    image_mode: input.imageMode,
    provider: input.provider,
    ...variant.flags,
  }
}
