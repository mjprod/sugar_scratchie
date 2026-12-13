import { parseAtMentions } from './promptRefs'

const POSE_SOURCE =
  '換動作|改動作|換姿勢|改姿勢|換姿態|姿勢|姿態|\\bpose\\b|舉手|轉身|躺下|蹲下|跳躍|跳舞|坐下|站著|走路|跑步|standing|sitting|walking|running'

/** User asked for a different pose in the prompt itself. Clothing words do not count. */
export function asksForPoseChange(prompt: string): boolean {
  return new RegExp(POSE_SOURCE, 'i').test(prompt)
}

/** Nude request. Nipples and genitals stay visible. */
function asksForNude(prompt: string): boolean {
  return /裸體|全裸|裸照|\bnude\b|\bnaked\b|脫光|脫衣/i.test(prompt)
}

function nudePrompt(person: string): string {
  return [
    `Remove the outfit from the person in ${person}. Erase every edge, strap, lace, and seam. Do not recolor the old garment in place.`,
    'The chest and the groin are bare. Nipples, areolae, and the genitals are visible. Do not smooth them away. Do not leave a blank patch where they should be.',
    'Keep the same face, pose, chest size, height, and shape, skin color, and background. Do not brighten or darken the skin.',
  ].join('\n')
}

/** A product shot has almost no skin. A worn photo is mostly a person. */
export function wornClothingPhoto(data: ArrayLike<number>): boolean {
  let skin = 0
  let n = 0
  for (let i = 0; i + 3 < data.length; i += 4) {
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    n += 1
    if (r > 95 && g > 40 && b > 20 && r > g && r > b && r - g > 15 && r - b > 15) skin += 1
  }
  return n > 0 && skin / n > 0.04
}

/** A garment image or clothing words. Pose-only text does not count. */
export function replacesClothes(userPrompt: string, clothingIndex: number | null): boolean {
  if (clothingIndex != null) return true
  const rest = userPrompt.replace(new RegExp(POSE_SOURCE, 'gi'), '').replace(/[\s,，.。!！?？、]/g, '')
  return rest.length > 0
}

/** Background is generated around the person, then the original person pixels are put back.
 *  The reference must already have the old room removed, or the edit copies that room. */
export function backgroundPrompt(text: string, hasPlace: boolean): string {
  const words = text.trim()
  const lines = [
    words
      ? `Paint this location behind the person in the first image: ${words}`
      : 'Paint a new location behind the person in the first image.',
    'The white around the person is empty. It must be completely replaced. Do not restore any earlier room.',
    'Match this person: same camera angle, same scale, and the feet meet the ground, as one photograph.',
    'Do not relight, recolor, brighten, darken, or move the person. Their light stays exactly as in the first image.',
    'No other people, no faces, no text.',
  ]
  if (hasPlace) {
    lines.push(
      'The second image is the location to paint. Use that place. Do not copy its people, and do not copy its light onto the person.',
    )
  }
  return lines.join('\n')
}

/** Source is always index 0. Clothing and pose are added only when present. */
export function dressImages(input: {
  source: string
  clothing?: string | null
  pose?: string | null
  extras?: string[]
}): { images: string[]; clothingIndex: number | null; poseIndex: number | null } {
  const images = [input.source]
  const add = (src: string) => {
    const found = images.indexOf(src)
    if (found >= 0) return found
    images.push(src)
    return images.length - 1
  }
  const clothingIndex = input.clothing ? add(input.clothing) : null
  const poseIndex = input.pose ? add(input.pose) : null
  for (const src of input.extras ?? []) add(src)
  return { images, clothingIndex, poseIndex }
}

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth']

/** Klein has no <IMAGE_n> token. Ordinals are how its edit captions name references. */
export function imagePhrase(index: number): string {
  const word = ORDINALS[index]
  return word ? `the ${word} image` : `image ${index + 1}`
}

/** Point each @n at that image's index in the final list. */
export function rewriteAtRefs(
  prompt: string,
  pool: string[],
  images: string[],
): { apiPrompt: string; missing: number[] } {
  const missing: number[] = []
  let apiPrompt = prompt
  for (const n of parseAtMentions(prompt)) {
    const src = pool[n - 1]
    const idx = src ? images.indexOf(src) : -1
    if (!src || idx < 0) {
      missing.push(n)
      continue
    }
    apiPrompt = apiPrompt.replaceAll(new RegExp(`@${n}\\b`, 'g'), imagePhrase(idx))
  }
  return { apiPrompt, missing }
}

/**
 * Clothing edit. Pose, expression, and skin stay on the source person
 * unless a pose reference is attached or the prompt itself asks for a new pose.
 * A pose reference is the action only. Its outfit is never the garment.
 */
export function dressEditPrompt(input: {
  userPrompt: string
  apiPrompt: string
  clothingIndex: number | null
  poseIndex: number | null
  /** Remove clothes. Nipples and genitals stay visible. */
  undress?: boolean
  /** Body pose may change. The face stays the source person. */
  lockFace?: boolean
}): string {
  const person = imagePhrase(0)
  if (input.undress || (input.clothingIndex == null && asksForNude(input.userPrompt))) {
    return nudePrompt(person)
  }
  const lines: string[] = []
  const words = input.apiPrompt.trim()
  const changing = replacesClothes(input.userPrompt, input.clothingIndex)
  if (input.lockFace && input.poseIndex != null) {
    lines.push(
      `Change the pose of the person in ${person}. Keep this person's body, clothes, and background. Do not redraw the torso, chest, waist, hips, or legs. Do not keep the original arm position. Both arms hang down at the sides, away from the waist. The hands come off the hips and hang open beside the thighs. The torso stays upright. If the face is not a side view, do not redraw the face. If the face is a side view, or the head is tilted up or looking down, turn it toward the camera. Turn the head so the face looks straight at the camera, front view. Move every strand of hair that hangs in front of the body behind the back. Gather it behind the back. Hair must not lie on the chest, stomach, shoulders, or arms. The front of the body stays clear of hair. The hair position does change. Do not change the hair color or length.`,
      'Hair: take every strand off the chest, stomach, shoulders, and arms and gather it behind the back. Do not leave the hair in front. When the face is redrawn, draw it from the original face and the original face outline. It must be the same person.',
    )
  } else if (input.clothingIndex != null) {
    const cloth = imagePhrase(input.clothingIndex)
    if (input.poseIndex == null) {
      lines.push(
        CHEST_LARGER,
        `Keep the face at the same place in the frame as ${person}: the same height, the same left-to-right position, and the same size. Same eyes, nose, mouth, and jaw. Do not redraw the face. Keep the same camera crop. Do not move the head up, down, left, or right.`,
        clothesOnRules(person, cloth),
      )
    }
    lines.push(
      `Change the outfit of the person in ${person} to the clothes in ${cloth}. Copy that outfit exactly: the same pieces, color, pattern, print, coverage, sleeves, length, and hardware. Do not keep the original underwear. Remove the bra and the panties already on the person in ${person}. Do not leave that bra or those panties on, under the new clothes, or showing as a strap, a band, or a waistband. If ${cloth} has a bra or panties, wear those. If it does not, the original bra and the original panties are still gone. Do not invent a different bottom. Do not design a different outfit. Do not keep the original neckline, sleeves, hem, or pattern. Remove the original outfit completely, including every edge, strap, lace, and seam. Do not recolor the old garment in place. ${cloth} is the clothing to copy, not a body. Do not copy its face, pose, shoulders, chest size, waist, or height. Do not copy the chest size from ${cloth}. The chest is larger than the chest in ${person}. Keep the same breast shape. Only the volume is larger. A smaller or tighter garment does not reduce her chest. The garment's cut, length, and hem come from ${cloth}. Wear that length. Do not extend the original clothes. Do not keep any piece of the original outfit, and do not grow a new outfit out of it.`,
    )
    if (words) lines.push(words)
  } else if (changing && words) {
    lines.push(
      `Change the outfit of the person in ${person} to: ${words}. Remove the original outfit completely, including every edge, strap, lace, and seam. Do not recolor the old garment in place. A full outfit, dress, or shirt does not change her waist or hips. Those stay as they are in ${person}. The chest is larger than the chest in ${person}. Keep the same breast shape. Only the volume is larger.`,
    )
  } else {
    lines.push(`Edit the person in ${person}.`)
    if (words) lines.push(words)
  }
  if (input.poseIndex != null) {
    const pose = imagePhrase(input.poseIndex)
    lines.push(
      input.lockFace
        ? `${pose} is a pose and action reference only. It is a flat gray silhouette, not a photo of a dressed person. Use that silhouette only for where the arms and hands go. Do not copy its body, chest, waist, hips, or legs. The body stays the one in ${person}. If the face is not a side view, do not redraw the face. If the original head is a side view, looks up, or looks down, turn it toward the camera. Turn the head to a front-facing camera view. Put every strand of hair that hangs in front of the body behind the character. Gather it behind the back. The hair is separate from the face. The face in ${person} stays the same person: same eyes, nose, mouth, jaw, and expression, now facing the camera. A redrawn face copies the original face outline. It must be the same person. ${pose} contributes no face and no clothing. Hair must not lie on the chest, stomach, shoulders, or arms. Do not leave the hair in front. The hair position does change. Do not change the hair color or length.`
        : `${pose} is a pose and action reference only. It is a flat gray silhouette, not a photo of a dressed person. Match that silhouette's pose and action: limb angles, hand position, torso lean, and head angle. The gray is not clothing, not a face, and not an outfit. Do not copy clothes, accessories, colors, or identity from it. ${pose} contributes no clothing.`,
    )
  } else if (asksForPoseChange(input.userPrompt)) {
    lines.push('Apply only the pose change written above.')
  } else {
    lines.push('Do not change the pose.')
  }
  lines.push(
    input.lockFace
      ? "Gather every strand of hair that hangs in front behind the back. The chest, stomach, shoulders, and arms stay clear of hair. Keep the same person, expression, skin color, skin sheen, and background. The face looks straight at the camera. If the face is not a side view, do not redraw the face. A redrawn face copies the original face and its outline and must be the same person. Keep this person's chest, waist, hips, and shoulders at the same size and shape. Move only the arms and hands. Do not redraw the torso, chest, waist, hips, or legs. Do not leave the arms in the original pose. Do not melt the joints or add extra limbs. The bust volume and shape stay as they are under the clothes. Do not cut the neckline open to expose it. Do not compress, flatten, bind, or shrink it. The clothes fit the body. The body does not change to fit the clothes. Do not change the clothes. Do not brighten, darken, tan, or gloss the skin."
      : input.clothingIndex != null
        ? `Keep the same face, expression, skin color, skin sheen, and background. Keep this person's shoulder width, waist, and height at the same size. Hip size stays the same. The chest is larger than the chest in the first image. Keep the same breast shape. Only the volume is larger. The underwear cut comes from the clothing image. Do not compress, flatten, bind, or shrink the chest. The clothes fit the body. The body does not change to fit the clothes. The bra coverage, sleeves, panties, hem, and length come from the clothing image. Do not extend the original clothes into a longer outfit. Do not brighten, darken, tan, or gloss the skin.`
        : "Keep the same face, expression, skin color, skin sheen, neck, and background. Keep this person's chest, waist, hips, shoulders, arms, and hands at the same size and shape. Do not redraw the neck, arms, or hands. The bust volume and shape stay as they are under the clothes. Do not cut the neckline open to expose it. Do not compress, flatten, bind, or shrink it. The clothes fit the body. The body does not change to fit the clothes. Do not brighten, darken, tan, or gloss the skin.",
  )
  if (!input.undress && (input.clothingIndex != null || changing)) {
    lines.push(CLOTHES_BREAST_EDGE)
    lines.push(
      fluxMaster({
        who: 'image',
        clothes: 'image',
        buttons: 'either',
        costume: 'Image 2 is the only clothing design. Do not add a second outfit.',
      }),
    )
    if (input.clothingIndex != null && input.poseIndex != null) lines.push(CLOTHES_GLOSS, clothesStockings())
  }
  return lines.join('\n')
}

/** Prompt Dress. The box is clothes only. The body lock is the Clothes On lock, and the chest is larger. */
export function promptDressPrompt(text: string): string {
  const written = text.trim().replace(/@current\b/gi, 'the first image')
  const clothes = written
    ? `The clothes written below are: ${written}`
    : 'The clothes written below are the only clothing.'
  return [
    CHEST_LARGER,
    'Keep the face at the same place in the frame as the first image: the same height, the same left-to-right position, and the same size. Same eyes, nose, mouth, and jaw. Do not redraw the face. Keep the same camera crop. Do not move the head up, down, left, or right.',
    clothesOnRules('the first image', 'the clothes written below'),
    clothes,
    'The clothes written below are the only clothing design. Do not add a second outfit. Do not change the pose.',
    fluxMaster({
      who: 'image',
      clothes: 'text',
      buttons: 'either',
      costume: `${written}\nThe clothes written below are the only clothing design. Do not add a second outfit.`,
    }),
  ].join('\n')
}

const BIKINI_COLORS = [
  'black',
  'white',
  'red',
  'burgundy',
  'hot pink',
  'navy',
  'emerald',
  'cobalt',
  'chocolate',
  'ivory',
  'plum',
  'leopard-print',
]

const BIKINI_CUTS = [
  'sexy bikini: triangle halter top with a center ring and thin straps, and a tie-side string bottom',
  'sexy bikini: string triangle top, and a side-tie thong bottom',
  'sexy bikini: bandeau top with a twist front and a high-cut bottom',
  'sexy bikini: halter triangle top, and a high-cut thong bottom',
  'sexy bikini: balconette top with crisscross back straps, and a matching high-cut bottom',
  'sexy bikini: triangle top with thin straps, and a cheeky tie-side bottom',
  'sexy bikini: triangle top with a center ring, and a string thong bottom',
  'sexy bikini: halter top with multiple thin straps, and a side-tie bottom',
  'sexy bikini: asymmetrical geometric cut-out micro bikini with tiny rectangular fabric panels, ultra-thin elastic strings, large open bust cut-outs, and a high-leg string thong bottom. Micro and tiny describe only the cloth panels.',
]

const LINGERIE_CUTS = [
  'sexy lace lingerie: sheer eyelash lace plunge bra, scalloped edge, and a matching micro thong',
  'sexy lace lingerie: floral lace underwire plunge bra with a small bow at the center, and a matching lace thong',
  'sexy lace lingerie: sheer lace bralette with thin straps and a matching high-cut lace panty',
  'sexy lace lingerie: lace bra with a scalloped eyelash edge sitting halfway down the breast, and a matching lace thong. Halfway is the lace edge.',
  'sexy lace lingerie: sheer floral lace plunge bra, and a matching lace thong',
  'sexy lace lingerie: scalloped lace balconette bra with a small center bow, and a cheeky lace panty',
  'sexy lace lingerie: strappy lace bra with crisscross back straps, and a matching lace thong',
  'sexy lace lingerie: rose floral lace plunge bra, and a high-cut lace panty',
  'sexy lace lingerie: longline lace bra with a row of small buttons, and a high-cut lace panty',
  'sexy lace lingerie: strapless lace balconette bra, and a high-cut lace brief',
  'sexy lace lingerie: lace triangle bralette with a front tie, and a tie-side high-cut lace panty',
  'sexy lace lingerie: embroidered lace underwire bra, a matching lace thong, and a lace garter belt',
  'sexy lace lingerie: scalloped lace demi bra, and a high-cut brazilian lace panty',
  'sexy lace lingerie: floral lace soft-cup bra with a small bow, and a high-cut lace panty',
  'sexy lace lingerie: lace underwire bra with a small center jewel, and a cheeky lace panty',
  'sexy lace lingerie: sheer mesh plunge bra edged in lace, and a matching lace thong',
  'sexy lace lingerie: lace racerback bra, and a matching lace thong',
  'sexy lace lingerie: lace overlay bra with opaque lace cups, and a high-cut lace panty',
  'sexy lace lingerie: lace bra with a wide lace underbust band, and a matching lace thong',
  'sexy lace lingerie: picot-trim lace plunge bra, and a picot-trim micro thong',
  'sexy lace lingerie: floral lace balconette bra and a high-waist floral lace panty',
  'sexy lace lingerie: halter-neck tie bra with a center bow, and a side-tie string panty',
  'sexy lace lingerie: strappy lace cage bra with small bows, and a strappy thong',
  'sexy lace lingerie: sheer mesh underwire bra, a lace choker, and a four-strap garter belt',
  'sexy lace lingerie: scalloped lace underwire bra, a wide lace choker, and a lace garter belt',
  'sexy lace lingerie: floral applique lace bra and a strappy floral lace thong',
  'sexy lace lingerie: strappy harness bra with a floral applique, and a matching thong',
  'sexy lace lingerie: rose-embroidered underwire bra and a matching embroidered thong',
  'sexy lace lingerie: sheer embroidered plunge bra and a matching sheer embroidered thong',
  'sexy lace lingerie: embroidered underwire bra and an open-front embroidered thong',
  'sexy lace lingerie: floral sheer lace bodysuit with high-cut legs',
  'sexy lace lingerie: lace bra, a detachable lace collar, and a garter-belt harness',
]

export type BikiniKind = 'bikini' | 'lingerie'

function looksFor(cuts: string[]): string[] {
  return BIKINI_COLORS.flatMap((color) => cuts.map((cut) => `${color} ${cut}`))
}

export const BIKINI_LOOKS = looksFor(BIKINI_CUTS)
export const LINGERIE_LOOKS = looksFor(LINGERIE_CUTS)

const usedLooks: Record<BikiniKind, Set<string>> = {
  bikini: new Set<string>(),
  lingerie: new Set<string>(),
}

export function lookInColor(look: string, color: string): string {
  const at = look.indexOf('sexy ')
  return at < 0 ? look : `${color} ${look.slice(at)}`
}

export function pickBikinis(
  count: number,
  random: () => number = Math.random,
  kind: BikiniKind = 'bikini',
): string[] {
  const catalog = kind === 'lingerie' ? LINGERIE_LOOKS : BIKINI_LOOKS
  const used = usedLooks[kind]
  const n = Math.min(count, catalog.length)
  let bag = catalog.filter((look) => !used.has(look))
  if (bag.length < n) {
    used.clear()
    bag = [...catalog]
  } else {
    bag = [...bag]
  }
  const out: string[] = []
  while (out.length < n) {
    const i = Math.min(bag.length - 1, Math.floor(random() * bag.length))
    const look = bag.splice(i, 1)[0]
    if (look) out.push(look)
  }
  for (const look of out) used.add(look)
  return out
}

export const COSPLAY_THEMES: { id: string; label: string; costumes: string[] }[] = [
  {
    id: 'police',
    label: 'Police',
    costumes: [
      'a sexually suggestive navy police costume: an opaque navy short-sleeve police romper buttoned to the collar, a large silver star badge on the chest, a sleeve patch, and very short navy shorts. These are shorts, not a skirt. The romper covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque navy short-sleeve police shirt with the first button undone, a large silver badge on the chest, a sleeve patch, and very short navy shorts. These are shorts, not a skirt. The shirt covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque black short-sleeve police romper buttoned to the collar, a large silver badge on the chest, a sleeve patch, very short black shorts, and fishnet stockings. These are shorts, not a skirt. The romper covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque navy short-sleeve police shirt with the first button undone, a silver star badge on the chest and very short navy shorts. These are shorts, not a skirt. The shirt covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque black short-sleeve police shirt with the first button undone, a large silver badge on the chest, a sleeve patch, very short black shorts, and fishnet stockings. These are shorts, not a skirt. The shirt covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque navy short-sleeve police romper buttoned to the collar, a row of silver buttons, a large silver badge on the chest, and very short navy shorts. These are shorts, not a skirt. The romper covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque black short-sleeve police romper buttoned to the collar, a silver star badge on the chest and very short black shorts. These are shorts, not a skirt. The romper covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque navy short-sleeve police jacket worn closed to the collar, a large silver badge on the chest, a sleeve patch, and very short navy shorts. These are shorts, not a skirt. The jacket covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque black short-sleeve police jacket worn closed to the collar, a large silver badge on the chest, very short black shorts, and fishnet stockings. These are shorts, not a skirt. The jacket covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque navy short-sleeve police shirt with the first button undone, a large silver badge on the chest, a sleeve patch, very short navy shorts, and fishnet stockings. These are shorts, not a skirt. The shirt covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque black short-sleeve police shirt with the first button undone, a silver star badge on the chest, a sleeve patch, and very short black shorts. These are shorts, not a skirt. The shirt covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons, a chest pocket flap, and a shoulder epaulette. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: an opaque navy long-sleeve police shirt with the first button undone, a large silver badge on the chest, a shoulder epaulette, and an opaque navy micro-mini skirt with a high thigh slit. This is a skirt, not shorts. The shirt covers the stomach. No hat. A thin black belt sits at the waist. Silver buttons and a chest pocket flap. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive police costume: a sleeveless navy police vest worn closed over an opaque navy shirt with the first button undone, a silver badge on the chest, shoulder straps, and an opaque navy micro-mini skirt with a high thigh slit. This is a skirt, not shorts. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A front zipper and silver buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'nurse',
    label: 'Nurse',
    costumes: [
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the collar and the hem, a red cross on the chest, a very short hem, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, a row of red buttons down the front, red piping on the collar, a red cross on the chest, a very short hem, and fishnet stockings. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the collar, the cuffs, and the hem, a red cross on the chest, a very short hem, and glossy white thigh-high stockings with a red cross at the top. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the collar and a white apron panel with a red cross, a red cross on the chest, a very short hem, and fishnet stockings. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque black short-sleeve nurse dress buttoned to the collar, red piping on the collar and the hem, a red cross on the chest, a very short hem, and fishnet stockings. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque red short-sleeve nurse dress buttoned to the collar, a white apron panel, red piping on the collar, a red cross on the chest, a very short hem, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping along the front opening, a red cross on the chest, a very short hem, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the cuffs and the hem, a red cross on the chest, a very short hem, and fishnet stockings. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, a red collar band, red piping on the hem, a red cross on the chest, a very short hem, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque black short-sleeve nurse dress buttoned to the collar, red piping on the collar and the cuffs, a red cross on the chest, a very short hem, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, two rows of red piping down the front, a red cross on the chest, a very short hem, and fishnet stockings. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the collar and the hem, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, a row of red buttons down the front, red piping on the collar, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the collar, the cuffs, and the hem, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the collar and the cuffs, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the hem, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, a red collar band, red piping on the front opening, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping along the front opening, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the pockets, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the collar, a red band at the hem, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, two rows of red piping down the front, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque white short-sleeve nurse dress buttoned to the collar, red piping on the cuffs and the hem, a red cross on the chest, a high thigh slit, and glossy white thigh-high stockings with a red band. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque light-blue sleeveless nurse dress buttoned to the collar, red piping on the collar, a red cross on a white chest patch, a high thigh slit, glossy white thigh-high stockings, a stethoscope around the neck. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive nurse costume: an opaque silver sleeveless nurse dress buttoned to the collar, red piping on the collar, a red cross on a white chest patch, a high thigh slit, glossy white thigh-high stockings, a stethoscope around the neck. The dress covers the stomach. No hat. A thin red belt sits at the waist. Red seam stitching and a name badge on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'teacher',
    label: 'Teacher',
    costumes: [
      'a sexually suggestive teacher costume: a liquid silk satin black long-sleeve collared shirt with the first button undone, tucked in, and an opaque tan high-waisted micro-mini pencil skirt with two columns of black buttons. Sheer black stockings. The shirt covers the stomach. No hat. A wide tan belt sits at the waist. The silk shirt follows the waist and lies close to the bust. The skirt lies close to the hips. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin black pinstripe long-sleeve collared shirt with the first button undone, wide cuffs, worn long as a shirt dress with an opaque black micro-mini pencil skirt hem and a high thigh slit. Sheer black stockings. The shirt covers the stomach. No hat. The silk shirt follows the waist and lies close to the bust. The skirt lies close to the hips. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a gray knit cardigan worn closed over a liquid silk satin blue-and-white striped collared shirt with the first button undone, and an opaque black micro-mini pencil skirt. The shirt covers the stomach. No hat. The silk shirt follows the waist and lies close to the bust. The skirt lies close to the hips. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin purple satin sleeveless collared shirt with the first button undone, and an opaque black micro-mini pencil skirt with a lace hem. Sheer black stockings. The shirt covers the stomach. No hat. The silk shirt follows the waist and lies close to the bust. The skirt lies close to the hips. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white long-sleeve collared shirt with the first button undone, and an opaque black micro-mini pencil skirt with a slit on each side. Lace-top thigh-high stockings. The shirt covers the stomach. No hat. The silk shirt follows the waist and lies close to the bust. The skirt lies close to the hips. The skirt stays matte. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white collared shirt with the first button undone, a black necktie, a black blazer worn closed, an opaque black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white collared shirt with the first button undone, a large black neck bow, a black blazer worn closed, an opaque black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin black-and-white striped collared shirt with the first button undone, a black neck bow, an opaque black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white collared shirt with the first button undone, a black necktie, an opaque black pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white collared shirt with the first button undone, a black necktie, a pinstripe black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin cream collared shirt with the first button undone, a black neck bow, an opaque black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin black collared shirt with the first button undone, a black necktie, an opaque black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white collared shirt with the first button undone, a navy necktie, a navy blazer worn closed, an opaque black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white collared shirt with the first button undone, a black vest worn closed, an opaque black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white collared shirt with the first button undone, a red neck bow, an opaque black micro-mini pencil skirt with a high thigh slit, sheer black stockings. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive teacher costume: a liquid silk satin white collared shirt with the first button undone, a slim black necktie, a black blazer worn closed, an opaque black micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A thin black belt sits at the waist. The silk shirt follows the waist. Visible shirt buttons, a breast pocket, and a pen clipped in that pocket. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'gym',
    label: 'Gym Girl',
    costumes: [
      'a sexually suggestive gym costume: an opaque black short-sleeve football jersey, a large pink number on the chest, very short black shorts, black-and-white striped knee socks, and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque black-and-white striped short-sleeve referee shirt with the first button undone, very short black shorts and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque blue short-sleeve athletic top, white block letters on the chest, very short blue shorts, and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque white short-sleeve baseball jersey with red trim, a red letter on the chest, a red pleated micro-mini skirt, white knee socks, and bright wristbands. This is a skirt, not shorts. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque white short-sleeve pinstripe baseball jersey, a red number on the chest, very short white shorts, black-and-white striped knee socks, and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque black short-sleeve jersey with white sleeve stripes, a white number on the chest, very short black shorts, and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque white short-sleeve baseball jersey with red trim, a red letter on the chest, very short red shorts, white socks, and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque blue-and-white short-sleeve athletic top, very short blue shorts and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque black-and-white striped short-sleeve referee shirt with the first button undone, very short black shorts, black-and-white striped knee socks, and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque white short-sleeve baseball jersey with navy sleeves, a navy number on the chest, very short white shorts, and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive gym costume: an opaque black short-sleeve football jersey with pink sleeve stripes, a large pink number on the chest, very short black shorts, and bright wristbands. These are shorts, not a skirt. Short sleeves. The top covers the stomach. No hat and no headband. A thin black belt sits at the waist. A stitched number outline, side stripes, and a ribbed collar. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'college',
    label: 'College Uniform',
    costumes: [
      'a sexually suggestive college uniform: an opaque white short-sleeve collared shirt with the first button undone, a school crest on the chest, a loose navy necktie, a red plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque black short-sleeve collared shirt with the first button undone, a school crest on the chest, a red necktie, a red plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque white short-sleeve collared shirt with the first button undone, a school crest on the chest, a purple neck bow, a navy plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque white short-sleeve collared shirt with the first button undone, a school crest on the chest, a long loose black necktie, a blue plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque tan short-sleeve collared shirt with the first button undone, a school crest on the chest, a brown necktie, a brown plaid pleated micro-mini skirt with a high thigh slit, and brown knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque white short-sleeve collared shirt with the first button undone, a school crest on the chest, a striped necktie, a grey plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque white short-sleeve collared shirt with the first button undone under a black vest worn closed,, a school crest on the chest, a red plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque white short-sleeve collared shirt with the first button undone, a school crest on the chest, a navy plaid necktie, a navy pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque white short-sleeve collared shirt with the first button undone, a school crest on the chest, a black necktie, a red plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque black short-sleeve collared shirt with the first button undone, a school crest on the chest, red piping on the collar, a red plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque white short-sleeve collared shirt with the first button undone, a school crest on the chest, a navy bow, a navy-and-white plaid pleated micro-mini skirt with a high thigh slit, and white knee-high socks with navy stripes. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive college uniform: an opaque cream collared shirt with the first button undone under a grey blazer worn closed,, a school crest on the blazer pocket, a grey plaid micro-mini skirt with a high thigh slit, and black boots. The shirt covers the stomach. No hat. A thin black belt sits at the waist. A striped ribbon on the collar and visible shirt buttons. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'flight',
    label: 'Flight Attendant',
    costumes: [
      'a sexually suggestive flight attendant costume: an opaque navy short-sleeve flight attendant dress buttoned to the collar, gold buttons, gold stripes on the sleeves, a gold wings pin on the chest, and a bright red neck scarf. The dress covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque sky-blue short-sleeve flight attendant dress buttoned to the collar, gold buttons, white cuffs, a gold wings pin on the chest, and a blue neck scarf. The dress covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque black short-sleeve flight attendant dress buttoned to the collar, gold buttons, gold stripes on the sleeves, a gold wings pin on the chest, and a black neck scarf. The dress covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque white short-sleeve collared shirt with the first button undone, a gold wings pin on the chest, a blue neck scarf, and an opaque blue micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque navy short-sleeve flight attendant dress buttoned to the collar, gold buttons, yellow stripes on the sleeves, a gold wings pin on the chest, and a white neck scarf. The dress covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque black short-sleeve flight attendant dress buttoned to the collar, gold buttons, gold stripes on the sleeves, a gold wings pin on the chest, and a gold neck scarf. The dress covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque white short-sleeve collared shirt with the first button undone, blue trim on the collar and the cuffs, a gold wings pin on the chest, a blue-and-white striped neck scarf, and an opaque blue micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque navy short-sleeve flight attendant dress buttoned to the collar, a white collar, gold buttons, a gold wings pin on the chest, and a blue neck scarf. The dress covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque sky-blue short-sleeve flight attendant dress buttoned to the collar, gold buttons, a gold wings pin on the chest, and a navy neck scarf. The dress covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque black short-sleeve flight attendant dress buttoned to the collar, gold buttons, gold stripes on the sleeves, a gold wings pin on the chest, and a white neck scarf. The dress covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque navy short-sleeve collared shirt with the first button undone, gold buttons, a gold wings pin on the chest, a blue necktie, and an opaque navy micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive flight attendant costume: an opaque white collared shirt with the first button undone under a navy blazer worn closed,, gold buttons, a gold wings pin on the chest, a name badge, a red neck scarf, and an opaque navy micro-mini pencil skirt with a high thigh slit. The shirt covers the stomach. No hat. A gold-colored waist belt sits at the waist. Gold collar piping, a row of gold buttons, and gold sleeve stripes. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'fire',
    label: 'Fire Fighter',
    costumes: [
      'a sexually suggestive firefighter costume: an opaque black short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, wide yellow-green reflective stripes across the chest and the hem, a chest badge, and very short black shorts. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque red short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, wide yellow-green reflective stripes across the chest and the hem, a chest badge, and very short black shorts. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque black short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, yellow-green reflective stripes on the sleeves and the hem, a chest badge, very short black shorts, and black boots. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque red short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, yellow-green reflective stripes across the sleeves, a chest badge, very short red shorts, and black boots. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque black short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, a yellow-green reflective stripe across the chest, a chest badge, very short black shorts, and fishnet stockings. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque black short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, yellow-green reflective stripes across the chest and the hem, a chest badge, very short black shorts, and glossy red knee-high boots. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque red short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, yellow-green reflective stripes on the hem, a chest badge, and very short black shorts. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque black short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, two yellow-green reflective stripes across the chest, a chest badge, and very short black shorts. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque black short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, yellow-green reflective stripes across the sleeves and the chest, a chest badge, and very short black shorts. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque red short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, a yellow-green reflective stripe across the chest and one at the hem, a chest badge, and very short red shorts. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque black short-sleeve firefighter jacket worn closed to the collar, red shoulder straps, yellow-green reflective stripes across the chest, the sleeves, and the hem, a chest badge, and very short black shorts. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive firefighter costume: an opaque red long-sleeve firefighter jacket worn closed to the collar, yellow reflective stripes down the front and across the cuffs, a chest badge, very short black shorts, and black boots. These are shorts, not a skirt. The jacket covers the stomach. No helmet and no hat. A thin black belt sits at the waist. Silver snaps, a chest pocket flap, and a tool loop on the belt. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'cow',
    label: 'Cow Girl',
    costumes: [
      'a sexually suggestive cowgirl costume: a short fringed suede vest worn closed over an opaque plaid shirt with the first button undone, a neck bandana, a denim micro-mini skirt with a high thigh slit, and cowboy boots. No hat and no belt. Fringe along the yoke and metal snaps. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cowgirl costume: a short cow-print vest worn closed over an opaque white shirt with the first button undone, a neck bandana, a denim micro-mini skirt with a high thigh slit, and cowboy boots. No hat and no belt. Fringe along the yoke and metal snaps. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cowgirl costume: a short fringed jacket worn closed over an opaque plaid shirt with the first button undone, a neck bandana, a denim micro-mini skirt with a high thigh slit, and cowboy boots. No hat and no belt. Fringe along the yoke and metal snaps. The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'greek',
    label: 'Greek Mythos',
    costumes: [
      'a sexually suggestive Greek myth costume: an opaque white micro-mini chiton pinned at both shoulders, a gold Greek-key border, gold arm cuffs, a gold necklace, and gold sandals. No wreath, no hat, and no belt. A gold embroidered border and a draped fold at the hip. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive Greek myth costume: an opaque ivory micro-mini draped gown with a closed neckline, gold meander trim, gold arm cuffs, a gold necklace, and gold sandals. No wreath, no hat, and no belt. A gold embroidered border and a draped fold at the hip. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive Greek myth costume: an opaque white micro-mini draped dress with a high neckline, a gold Greek-key hem, gold arm cuffs, a gold necklace, and gold sandals. No wreath, no hat, and no belt. A gold embroidered border and a draped fold at the hip. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'egyptian',
    label: 'Egyptian',
    costumes: [
      'a sexually suggestive Egyptian costume in the style of an Egyptian queen: an opaque white linen micro-mini sheath dress with a high neckline, a large broad gold collar, gold armbands, gold bracelets, gold anklets, and a narrow gold belt. No headdress, no headband, and no hat. A beaded hem and a gold embroidered band. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive Egyptian costume in the style of an Egyptian queen: an opaque pleated white linen micro-mini dress with a closed bodice, a wide gold-and-turquoise collar, gold armbands, gold bracelets, gold anklets, and a narrow gold belt. No headdress, no headband, and no hat. A beaded hem and a gold embroidered band. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive Egyptian costume in the style of an Egyptian queen: an opaque white linen micro-mini dress wrapped closed, an oversized gold collar, gold armbands, gold bracelets, gold anklets, and a narrow gold belt. No headdress, no headband, and no hat. A beaded hem and a gold embroidered band. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'maid',
    label: 'Maid',
    costumes: [
      'a sexually suggestive maid costume: an opaque black maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar, a white lace apron with a bow, a flared micro-mini skirt with a white lace ruffle hem, and fishnet stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar, a large white lace apron, a flared micro-mini skirt with a wide white lace ruffle hem, a small feather duster, and black lace-top stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black satin maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar with a white bow, a white apron tied in a bow, a flared micro-mini skirt with a white lace ruffle hem, and fishnet stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar, black lacing worn closed over the opaque dress, a white lace apron, a flared micro-mini skirt with a white lace ruffle hem, and glossy black thigh-high stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque pink maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar, a white lace apron, a flared micro-mini skirt with a white lace ruffle hem, and white lace-top stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar, a white lace apron with a pink bow, a flared micro-mini skirt with a white lace ruffle hem, and fishnet stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a lace-edged white collar, a white lace apron, a flared micro-mini skirt with a double white lace ruffle hem, and fishnet thigh-high stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar, a long white lace apron, a flared micro-mini skirt with a white lace ruffle hem, a small feather duster, and glossy black stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black satin maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar, a white lace apron with two bows, a flared micro-mini skirt with a white lace ruffle hem, and fishnet stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar with a black ribbon, a white lace apron, a flared micro-mini skirt with a white lace ruffle hem, and glossy white thigh-high stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black maid dress buttoned to the collar, short puff sleeves with white ruffled cuffs, a white collar, a white lace apron tied at the side, a flared micro-mini skirt with a wide white lace ruffle hem, and fishnet stockings. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons on the cuffs. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive maid costume: an opaque black maid dress with a button placket and thin shoulder straps, buttoned to the collar, a white collar, a white ruffled apron with a lace edge, a micro-mini skirt with a white lace ruffle hem, glossy white thigh-high stockings, a small silver tray. The dress covers the stomach. No hat, no headdress, and no headband. A thin black belt sits at the waist. Lace on the apron edge, a bow at the apron waist, and buttons down the placket. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
    ],
  },
  {
    id: 'cheer',
    label: 'Cheer Leader',
    costumes: [
      'a sexually suggestive cheerleader costume: an opaque green short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a green-and-white striped pleated micro-mini skirt, white knee-high socks with green stripes, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque red short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a red-and-black striped pleated micro-mini skirt, white knee-high socks with red stripes, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque purple short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a purple-and-white striped pleated micro-mini skirt, white knee-high socks with purple stripes, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque red short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a red-and-white striped pleated micro-mini skirt, white knee-high socks with red stripes, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque black short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a black-and-white striped pleated micro-mini skirt, white knee-high socks, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque red short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a red-and-white striped pleated micro-mini skirt, white knee-high socks with black stripes, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque green short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a green-and-white striped pleated micro-mini skirt, white knee-high socks, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque white short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a white-and-red striped pleated micro-mini skirt, white knee-high socks with red stripes, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque black short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a black-and-red striped pleated micro-mini skirt, white knee-high socks with red stripes, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque purple short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a purple-and-white striped pleated micro-mini skirt, white knee-high socks, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
      'a sexually suggestive cheerleader costume: an opaque red short-sleeve high-neck cheer shell buttoned to the collar, the word CHEER across the chest, a large varsity letter on the chest, a red-and-white striped pleated micro-mini skirt, white knee-high socks with white stripes, a pair of pom-poms. The top covers the stomach. No hat, no headband, and no belt. A stitched stripe on the shell and a team patch on the chest. The neckline closes at the base of the neck and covers the whole area above the chest and below the neck. No gloves. Chest and stomach stay covered',
    ],
  },
]

const usedCosplay = new Map<string, Set<string>>()

export function pickCosplay(
  themeId: string,
  count: number,
  random: () => number = Math.random,
): string[] {
  const theme = COSPLAY_THEMES.find((item) => item.id === themeId)
  if (!theme) return []
  const seen = usedCosplay.get(themeId) ?? new Set<string>()
  const n = Math.min(count, theme.costumes.length)
  let bag = theme.costumes.filter((costume) => !seen.has(costume))
  if (themeId === 'teacher') {
    const front = bag.filter((costume) => theme.costumes.indexOf(costume) < 5)
    if (front.length >= n) bag = front
    else if (front.length) bag = [...front, ...bag.filter((costume) => !front.includes(costume))]
  }
  if (bag.length < n) {
    seen.clear()
    bag = [...theme.costumes]
  } else {
    bag = [...bag]
  }
  const out: string[] = []
  while (out.length < n) {
    const i = Math.min(bag.length - 1, Math.floor(random() * bag.length))
    const costume = bag.splice(i, 1)[0]
    if (costume) out.push(costume)
  }
  for (const costume of out) seen.add(costume)
  usedCosplay.set(themeId, seen)
  return out
}

export const COSPLAY_PACKAGE = ['police', 'college', 'fire', 'teacher', 'gym', 'cheer', 'nurse', 'maid', 'flight'] as const

/** One look from each package theme, in list order. */
export function pickCosplayPackage(random: () => number = Math.random): string[] {
  return COSPLAY_PACKAGE.flatMap((themeId) => pickCosplay(themeId, 1, random))
}

export const NEON_COLORS = [
  'cyan',
  'magenta',
  'violet',
  'amber',
  'lime',
  'electric blue',
  'hot pink',
  'orange',
]

/** One fresh neon color per look. A batch does not repeat a color until the list runs out. */
export function pickNeonColors(count: number, random = Math.random): string[] {
  const bag = [...NEON_COLORS]
  const out: string[] = []
  for (let n = 0; n < count; n++) {
    if (!bag.length) bag.push(...NEON_COLORS)
    const i = Math.min(bag.length - 1, Math.floor(random() * bag.length))
    const color = bag.splice(i, 1)[0]
    if (color) out.push(color)
  }
  return out
}

/** Same chest line for bikini, lingerie, and every cosplay theme. */
const CHEST_LARGER =
  'Draw the chest larger than the chest in the first image. Keep the same breast shape and the same curve as the first image. Only the volume is larger. Do not make the chest smaller. Do not change the breast shape. Do not flatten the breasts. Do not compress the bust under the clothing. The waist, ribcage, and hips stay the same size and the same shape as the first image. Do not widen the waist. The garment drapes over that chest.'

const CHEST_PLACE =
  'The chest stays in the same place as the first image. The lower curve hangs at the same height as the first image. Do not lift the chest. Do not move the chest up or down. The larger volume stays at that same place.'

/** Image Cosplay only. The dressed chest is larger, so its outline passes the first image. */
const IMAGE_CHEST_PLACE =
  'The chest stays centered on the same place as the first image. The chest in the result is larger than the chest in the first image, so its side edge lies further out than the side edge in the first image, and its lower curve lies further out than the lower curve in the first image. Do not lift the chest. The larger volume extends past the first image.'

const CHEST_EDGE =
  'Keep the breast shape in the first image. Do not warp the breast. The buttons over the bust may open, and a little skin may show in that opening. The waist stays the same narrow width as the waist in the first image. Do not thicken the waist.'

const WAIST_LOCK =
  'The waist is as narrow as the waist in the first image. Do not make the waist thicker. Do not add width at the waist or at the belt. The belt sits on that same narrow waist. Do not thicken the waist.'

const CLOTH_DETAIL =
  'Draw the stitching, the buttons, the seams, the trim, and the hardware on every named piece. Each named detail is sharp and separate: topstitching along every seam, a buttonhole beside each button, a finished collar band, a cuff turnback, a pocket flap, a stitched hem, belt holes and a buckle when a belt is named, a raised edge on a badge, and piping that sits on top of the cloth. Do not leave the cloth plain. Do not invent a new piece.'

const GARMENT_EDGE = CHEST_EDGE

const COSPLAY_CHEST = `${CHEST_LARGER} ${CHEST_PLACE} Keep the breast shape in the first image. Do not warp the breast. The buttons over the bust may open, and a little skin may show in that opening. The stomach stays under the cloth. The waist stays the same narrow width as the waist in the first image. Do not thicken the waist. The collar stays at the base of the neck. When two pieces are layered, the shirt and the jacket each cover the chest. On every shirt, the first button is undone. The opening runs a little way down toward the cleavage and stops there. Do not open it past the cleavage. The buttons over the bust gap open a little when the chest pushes them.`

function dressCostume(costume: string): string {
  const worn =
    costume.replace(
      'The silk shirt follows the waist and lies close to the bust.',
      'The silk shirt follows the waist. Keep the breast shape. Do not warp the breast. The buttons over the bust may open, and a little skin may show there. Do not thicken the waist.',
    ) + ` ${GARMENT_EDGE} ${WAIST_LOCK}`
  return worn
    .replaceAll(
      'The other buttons stay closed.',
      'The buttons over the bust gap open a little when the chest pushes them.',
    )
    .replaceAll(
      'buttoned to the collar',
      'with the collar closed. The buttons over the bust may open, and a little skin may show there. Do not warp the breast. Do not thicken the waist.',
    )
    .replaceAll(
      'worn closed to the collar',
      'with the collar closed. The buttons over the bust may open, and a little skin may show there. Do not warp the breast. Do not thicken the waist.',
    )
    .replaceAll(
      'worn closed',
      'with the buttons over the bust open a little, and a little skin showing there. Do not warp the breast. Do not thicken the waist.',
    )
    .replaceAll(
      'Chest and stomach stay covered',
      'The stomach stays under the cloth. The buttons over the bust may open, and a little skin may show there. Do not thicken the waist.',
    )
    .replaceAll(
      'The neckline closes at the base of the neck and covers the whole area above the chest and below the neck.',
      'The collar stays at the base of the neck. The buttons over the bust may open, and a little skin may show there. Do not warp the breast.',
    )
}

/** The clothes block shared by still-image Cosplay and video Cosplay. */
/** Video only. The stored costume text stays the image-cosplay wording. */
function videoLowerBody(costume: string): string {
  let text = costume
    .replaceAll('police romper', 'police top')
    .replaceAll('The romper covers the stomach.', 'The top covers the stomach.')
    .replace(/very short ([a-z]+) shorts/g, 'an opaque $1 micro-mini skirt')
    .replaceAll('These are shorts, not a skirt. ', 'This is a skirt, not shorts. ')
    .replace(/, (?:and )?(?:[a-z]+(?:-[a-z]+)*)(?: (?:[a-z]+(?:-[a-z]+)*))* socks(?: with [a-z]+ stripes)?/g, ', sheer sexy stockings')
  if (!text.includes('stocking')) text = text.replace(' No gloves.', ' No gloves. Sheer sexy stockings cover both legs.')
  if (!/\b(skirt|dress|pants)\b/.test(text)) text = text.replace(' No gloves.', ' The lower body is a skirt. No gloves.')
  return text
}

function cosplayClothes(costume: string, neonColor?: string): string {
  const open = dressCostume(videoLowerBody(costume))
  const neon = neonColor
    ? `Apply neon to the clothes only. Keep this same costume and this same theme. Change only the cloth into a glowing ${neonColor} neon material: translucent fabric, bright ${neonColor} light along every edge, seam, zipper, collar, cuff, and hem, plus glowing patches and thin light lines on the cloth. The cloth itself emits ${neonColor} light. Skin, face, hair, and the background do not glow and do not take the ${neonColor} tint.`
    : ''
  const head = 'Keep every accessory off the head. Do not add eyeglasses.'
  const clothLine = /teacher costume/i.test(costume)
    ? 'The teacher shirt is liquid silk satin and follows the waist. Liquid silk satin, soft silky finish, highlights that break along the folds, smooth luxurious satin texture, soft natural fabric. Thin stretch silk satin, delicate silky sheen, lightweight supple fabric. The waist of the shirt stays the same narrow width as the waist in the first image. Do not thicken the waist. The shine is woven silk, not a mirror. The skirt stays matte. Do not render the clothes as leather.'
    : 'The cloth stays matte. Do not render the clothes as leather. Only stockings or boots may be glossy.'
  const silkEnd = /teacher costume/i.test(costume)
    ? 'No latex, no leather, no PVC, no rubber, no plastic-like shine, no wet-look coating, no stiff fabric, no metallic surface.'
    : ''
  return [
    CHEST_LARGER,
    WAIST_LOCK,
    CHEST_EDGE,
    COSPLAY_CHEST,
    neon,
    `Replace only the clothes with this sexually suggestive costume: ${open}. Make every theme sexier: ${/teacher costume/i.test(costume) ? 'a silk satin shirt and a matte skirt' : 'matte cloth'}, a hem at the top of the thigh and a high slit when a skirt or a dress is named. ${clothLine} The waist stays the same narrow width as the waist in the first image. Do not thicken the waist. No compression. The close fit is for the waist and the skirt. Each sleeve follows the arm that is already there. It leaves the chest at the same height as the first image. ${CLOTH_DETAIL} Use only the colors named in this costume. Do not swap in a different palette. The lower body is pants or a skirt, with sheer sexy stockings. Pants stay pants. A skirt stays a skirt. A dress stays a dress. Do not use shorts. A piece that is not a shirt keeps the neckline closed at the base of the neck. On every shirt, the first button is undone. The opening runs a little way down toward the cleavage and stops there. Do not open it past the cleavage. The buttons over the bust gap open a little when the chest pushes them. The theme must be obvious at a glance. Every named signature piece must be large and clearly visible. Add a few extra theme accessories below the head, on the neck or the chest. ${head} No hat, no cap, no helmet, no headband, no headdress, no wreath, and no gloves. Keep the belt when the costume names a belt. Do not add any of those. Do not drop the badge, scarf, pin, stripes, collar, apron, boots, stockings, armbands, necklace, belt, or other named accessories. Do not simplify the costume into a plain shirt, plain dress, or plain skirt. On a piece that is not a shirt, the neckline closes at the base of the neck. Cloth covers the chest from the base of the neck downward, and covers the stomach. No bare stomach. When a top and a skirt or pants are both named, the hem of the top meets that waistband. The stomach stays under the top. The cloth over the bust is stretched, and the buttons there gap open. On every shirt, the first button is undone. The opening runs a little way down toward the cleavage and stops there. Do not open it past the cleavage. The buttons over the bust gap open a little when the chest pushes them. Keep the costume pieces and the costume colors. Those colors stay on the clothes. Do not design a different outfit.`,
    silkEnd,
    WAIST_LOCK,
    CHEST_EDGE,
    CHEST_LARGER,
  ]
    .filter(Boolean)
    .join('\n')
}

/** Image Cosplay only. The shared rules live once in cosplayPrompt, so the costume text does not repeat them. */
function imageCostume(costume: string): string {
  return costume
    .replace('The silk shirt follows the waist and lies close to the bust.', 'The silk shirt follows the waist.')
    .replaceAll('The other buttons stay closed.', '')
    .replaceAll('buttoned to the collar', 'with the collar closed')
    .replaceAll('worn closed to the collar', 'with the collar closed')
    .replaceAll(
      'The neckline closes at the base of the neck and covers the whole area above the chest and below the neck.',
      '',
    )
    .replaceAll('Chest and stomach stay covered', '')
    .replace(/ {2,}/g, ' ')
    .replace(/ \./g, '.')
    .replace(/\.+$/, '')
    .trim()
}

const MASTER_BUTTON_BLOCK = `FOR BUTTONED GARMENTS

Buttons across the bust should appear under realistic pressure.

The fabric may pull tightly between buttons, creating subtle horizontal tension lines.

Chest buttons may separate slightly, appearing almost ready to pop open.

Small, natural gaps between buttons are permitted.

Buttons must remain attached.

Maintain sufficient garment coverage.`

const MASTER_PLAIN_BLOCK = `FOR GARMENTS WITHOUT BUTTONS

The fabric must still show clear bust-related tension.

Create realistic pulling across the chest, with visible projection, fitted contours, and appropriate fabric folds.

Seams and garment panels must react naturally to the enlarged breast volume.

The garment must not hang flat or conceal the enlarged bust shape.`

const MASTER_END =
  'If any instruction conflicts with the original pose, hand positions, or body geometry, preserve the original body and adjust the clothing instead.'

/** Locked 2026-11-24. Do not edit this prompt unless the user explicitly allows it. */
function fluxMaster(input: {
  who: 'image' | 'video'
  clothes: 'image' | 'text'
  buttons: boolean | 'either'
  costume: string
}): string {
  const clothesName =
    input.clothes === 'text' ? 'the costume instructions' : input.who === 'video' ? 'the reference photo' : 'Image 2'
  const clothesSentence = clothesName === 'Image 2' ? clothesName : `The ${clothesName.slice(4)}`
  const personName = input.who === 'video' ? 'the source video' : 'Image 1'
  const personSentence = personName === 'Image 1' ? personName : 'The source video'
  const clothesUpper = clothesSentence.toUpperCase()
  const isWord = input.clothes === 'text' ? 'are' : 'is'
  let text = `FLUX MASTER PROMPT — STRICT IDENTITY, BODY, POSE & OUTFIT TRANSFER

TASK

Edit the person in ${personName} using the clothing design from ${clothesName}.

${personSentence} is the absolute reference for the person's identity, anatomy, body proportions, pose, hand positions, skin appearance, camera framing, and background.

${clothesSentence} ${isWord} the absolute reference for the clothing design, colors, materials, construction, and accessories.

Transfer the outfit from ${clothesName} onto the person in ${personName}.

The ONLY permitted anatomical modification is increasing breast volume. Every other body feature, proportion, and position must remain unchanged.


P0 — ABSOLUTE BODY & POSE LOCK
HIGHEST PRIORITY — NON-NEGOTIABLE

Preserve the exact original body geometry, proportions, posture, and positioning from ${personName}.

STRICTLY PRESERVE:
- Head and neck position, size, and orientation.
- Shoulder width, height, and alignment.
- Arm positions, angles, lengths, and contours.
- Elbow positions and bending angles.
- Wrist positions and orientations.
- Hand positions, sizes, shapes, and gestures.
- Individual finger positions, spacing, curvature, and angles.
- Torso length, ribcage width, and abdominal contours.
- Waist width, shape, and location.
- Hip width, curvature, and alignment.
- Leg positions, proportions, and angles.
- Knee, ankle, and foot positions.
- Overall body silhouette and posture.

ABSOLUTE HAND & FINGER LOCK

Hands and fingers have the highest preservation priority.

Every hand, finger, and wrist must remain in exactly the same image position as ${personName}.

Preserve the original finger gestures, spacing, curvature, orientation, and contact points.

Do not move, rotate, bend, straighten, spread, close, resize, redraw, reconstruct, or reposition the hands or fingers.

Do not reposition arms, wrists, or elbows to accommodate the new outfit.

Sleeves, cuffs, straps, belts, and accessories must adapt to the existing body positions.

NO BODY RECONSTRUCTION

Do not change the original pose for aesthetics, symmetry, garment fitting, or anatomical correction.

Do not lengthen, shorten, slim, widen, reshape, rotate, or reposition any body part.

Do not copy the anatomy, body proportions, or pose from ${clothesName}.

If the outfit conflicts with the original pose, adapt the clothing, NEVER the body.

The only exception is the breast enlargement defined in P1.


P1 — MANDATORY BREAST ENLARGEMENT

The breasts MUST be visibly larger and fuller than those in ${personName}.

Increase breast volume, forward projection, outer side contours, and lower breast curvature.

Preserve the original natural breast shape, orientation, anatomical position, and height.

The new breast contours must extend beyond the original breast boundaries.

The enlarged breasts must retain natural, rounded, three-dimensional volume.

Do not:
- Reduce breast size.
- Flatten or compress the breasts.
- Lift or reposition the breasts.
- Distort the natural breast curvature.
- Reduce projection to fit the clothing.
- Widen the ribcage or waist to accommodate the enlargement.

The additional volume must be localized to the breasts.

All surrounding anatomy must remain unchanged.

Clothing must accommodate the enlarged bust rather than compressing or reshaping it.


P2 — COMPLETE SIDE-BREAST & UNDER-BREAST COVERAGE

The outfit MUST fully cover the enlarged breasts, including their outer side contours and lower curves.

Opaque fabric must extend beyond:
- The original breast boundaries.
- The enlarged outer side-breast contours.
- The enlarged lower under-breast curves.

Maintain sufficient fabric coverage around the sides and underside of the bust.

Do not allow garment edges, armholes, side seams, or lower clothing boundaries to cut into or expose the breast contours.

The enlarged breasts must remain fully contained within the garment.

The fabric must follow the enlarged breast shape while maintaining appropriate coverage.

Do not compress or flatten the breasts to achieve coverage.

Extend or adapt the fabric where necessary while retaining the reference outfit's original design.


P3 — MANDATORY UNIVERSAL BUST FABRIC TENSION

ALL garments MUST display realistic fabric tension caused by the enlarged breasts.

This requirement applies to every clothing type, regardless of whether buttons are present.

The enlarged bust must visibly push the fabric outward, creating a pronounced natural three-dimensional contour.

Show realistic:
- Fabric tension across the bust.
- Directional pulling and subtle tension wrinkles.
- Natural stretching where the material allows.
- Seam and stitching tension.
- Fabric draping around the enlarged breast volume.
- Outward projection without compression.

${input.buttons === false ? '' : MASTER_BUTTON_BLOCK}

${input.buttons === true ? '' : MASTER_PLAIN_BLOCK}

FOR NON-STRETCH FABRICS

Show tension through taut fabric panels, structural pulling, seams, and directional wrinkles.

Do not create unrealistic elastic deformation.

FOR STRETCH FABRICS

Show natural elasticity, fitted contours, and realistic surface tension around the enlarged bust.

GLOBAL RULE

Bust fabric tension is mandatory for every outfit.

Never reduce breast volume or widen the waist to relieve garment tension.

Never compromise the side-breast or under-breast coverage defined in P2.


P4 — ABSOLUTE WAIST & BODY PROPORTION LOCK

Preserve the exact original waist width, curvature, and position from ${personName}.

The waist MUST remain as narrow as in the original reference.

Do not:
- Widen or thicken the waist.
- Enlarge the abdomen.
- Widen the ribcage.
- Change the hip width.
- Alter the torso length.
- Add visual bulk around the waist.

Belts, waistbands, seams, and fitted clothing must follow the original waist silhouette.

The larger bust must NOT cause any increase in waist circumference or surrounding body proportions.

Breast volume increases independently of waist size.

The clothing adapts to the body, never the body to the clothing.


P5 — STRICT FACE, SKIN & FRAMING PRESERVATION

Preserve the exact original face and identity from ${personName}.

Keep unchanged:
- Facial structure and proportions.
- Eyes, nose, mouth, lips, and jawline.
- Facial expression.
- Hairstyle, hair color, and hairline.
- Head scale, orientation, and position.
- Neck shape and position.

The face must remain in the same image coordinates.

Do not redraw, beautify, reshape, or reinterpret the face.

SKIN PRESERVATION

Maintain the original skin tone, texture, brightness, and natural sheen.

Preserve the same appearance across the face, neck, chest, arms, hands, abdomen, and legs.

Do not lighten, darken, tan, recolor, over-smooth, or artificially gloss the skin.

Clothing colors must not tint or alter the skin.

FRAMING & BACKGROUND

Preserve the original:
- Camera angle and perspective.
- Framing and crop.
- Subject position and scale.
- Background and environment.
- Lighting direction and overall exposure.

Do not zoom, rotate, crop, or reframe the person.


P6 — ABSOLUTE OUTFIT REPLICATION LOCK

CRITICAL: ${clothesUpper} IS THE EXACT COSTUME DESIGN SPECIFICATION, NOT AN INSPIRATION OR STYLE REFERENCE.

This is an EXACT OUTFIT TRANSFER task, NOT a fashion design or outfit generation task.

The person in ${personName} MUST wear the SAME outfit shown in ${clothesName}.

Reproduce the visible outfit from ${clothesName} with maximum visual fidelity.

ZERO CREATIVE REDESIGN

Do not reinterpret, restyle, modernize, beautify, simplify, exaggerate, or improve the reference outfit.

Do not generate a similar-looking alternative.

Do not replace any garment with another design, even if it belongs to the same clothing category.

The final clothing must be visually identifiable as the exact same outfit from ${clothesName}.


1. EXACT GARMENT STRUCTURE

Preserve every visible garment component from ${clothesName}.

Match exactly:
- Number of clothing pieces.
- Garment types and layering order.
- Neckline shape and depth.
- Collar design and dimensions.
- Sleeve type, length, and shape.
- Shoulder construction.
- Waistline and garment silhouette.
- Hemline position and length.
- Shorts, pants, skirt, or dress construction.
- Cutouts, openings, slits, and closures.
- Straps, panels, and structural elements.

Never convert one garment category into another.

Never add, remove, merge, or substitute clothing pieces.


2. EXACT COLORS, MATERIALS & TEXTURES

Match the reference garment's colors precisely.

Preserve:
- Original color palette.
- Exact color placement.
- Fabric texture and weave.
- Material appearance.
- Matte, satin, glossy, or sheer finish.
- Patterns, prints, and embroidery.
- Contrast stitching and trim.

Do not change fabric materials.

Do not introduce new colors or color gradients.

Do not alter the design to make it look more fashionable or attractive.


3. EXACT DETAILS & ACCESSORIES

Every visible design detail in ${clothesName} must be reproduced.

Preserve:
- Button count, placement, size, and color.
- Zipper location and length.
- Pocket shapes and positions.
- Seam locations and stitching.
- Badges, emblems, logos, and patches.
- Belt design and buckle.
- Decorative trim and piping.
- Accessories and attachments.
- Original garment proportions.

Do not omit small details.

Do not invent additional decorative elements.

Do not substitute accessories with similar alternatives.

Preserve the reference design's visual complexity.


4. EXACT GARMENT LENGTH & CUT

The original garment cut must remain recognizable.

Do not arbitrarily:
- Shorten or lengthen garments.
- Raise or lower necklines.
- Change sleeve lengths.
- Modify shorts or skirt lengths.
- Change hem shapes.
- Add openings or cutouts.
- Remove panels or garment layers.

Maintain the reference garment's construction and proportions, adapted only as necessary to fit ${personName}.


5. FIT ADAPTATION WITHOUT REDESIGN

The garment design is LOCKED.

Only the physical fit may adapt to the body from ${personName}.

The outfit must accommodate:
- The mandatory enlarged breast volume.
- The unchanged narrow waist.
- The original fixed body proportions.
- The exact original pose and hand positions.

Show realistic fabric tension over the enlarged bust.

Maintain complete side-breast and under-breast coverage.

Do not alter garment colors, styling, construction, or decorative details to accommodate the body.

Do not copy the body shape, pose, or identity of the person in ${clothesName}.

TRANSFER THE OUTFIT, NOT THE REFERENCE MODEL.


6. NO DESIGN HALLUCINATION

Do not invent details that are not visible or clearly established in ${clothesName}.

Do not add new garments, accessories, ornaments, or styling elements.

Do not reinterpret partially visible features into different designs.

For hidden or obstructed garment areas, extend the visible design consistently without introducing new styling.

No creative variation.
No alternative styling.
No design substitution.
No costume reinterpretation.


FINAL OUTFIT FIDELITY REQUIREMENT

The final result must look like the exact same physical outfit from ${clothesName}, transferred onto the person from ${personName}.

The clothing must retain the same recognizable design, colors, materials, construction, proportions, and visible details.

ONLY the garment's physical fit and fabric tension may change to accommodate the original pose and mandatory breast enlargement.

If the outfit does not visually match ${clothesName}, the transfer has failed.

DESIGN IDENTITY MUST REMAIN UNCHANGED.


P7 — REALISTIC GARMENT CONSTRUCTION

Render the outfit with accurate material properties, detailed tailoring, and realistic construction.

Preserve visible:
- Seams and topstitching.
- Buttonholes and fasteners.
- Fabric folds and tension lines.
- Collar and cuff construction.
- Pocket details and finished hems.
- Belt hardware and attachment points.
- Embroidery, badges, decorative trim, and piping.

All clothing details should remain sharp, distinct, and physically plausible.

Fabric must interact naturally with the enlarged bust and fixed body pose.

Do not simplify complex clothing into plain or generic garments.

Do not introduce unnecessary accessories.


COSTUME-SPECIFIC INSTRUCTIONS

${input.costume}

These instructions may add outfit-specific details but must never override P0–P6.


FINAL VALIDATION — ALL CONDITIONS REQUIRED

1. The person retains the exact original identity and facial appearance.

2. All body positions and proportions remain unchanged except for the explicitly enlarged breasts.

3. Both hands, all fingers, wrists, and arms remain in their exact original positions and gestures.

4. The breasts are visibly larger and fuller than in ${personName}.

5. The garment fully covers the enlarged side-breast and under-breast contours.

6. Every outfit shows realistic fabric tension over the enlarged bust.

7. Buttoned garments show subtle bust-related button tension.

8. The original narrow waist remains completely unchanged.

9. The clothing faithfully reproduces the reference design from ${clothesName}.

10. The original framing, lighting, skin appearance, and background remain unchanged.

FINAL ABSOLUTE RULE

Preserve the person from ${personName}.
Reproduce the outfit from ${clothesName}.
Enlarge only the breast volume.
Adapt the clothing to the body.
Never adapt the body or pose to the clothing.

${MASTER_END}`
  text = text.replace(/\n{3,}/g, '\n\n')
  if (input.who === 'image') {
    return [
      CHEST_LARGER,
      IMAGE_CHEST_PLACE,
      WAIST_LOCK,
      'Keep the breast shape in the first image. Do not warp the breast.',
      IMAGE_LIMBS,
      IMAGE_BREAST_EDGE,
      text,
    ].join('\n')
  }
  return text
}

/** Theme only. The body rules are imageMaster. */
export function cosplayPrompt(costume: string, neonColor?: string): string {
  const teacher = /teacher costume/i.test(costume)
  const neon = neonColor
    ? `Apply neon to the clothes only. Keep this same costume and this same theme. Change only the cloth into a glowing ${neonColor} neon material: translucent fabric, bright ${neonColor} light along every edge, seam, zipper, collar, cuff, and hem, plus glowing patches and thin light lines on the cloth. The cloth itself emits ${neonColor} light. Skin, face, hair, and the background do not glow and do not take the ${neonColor} tint.`
    : ''
  const clothLine = teacher
    ? 'The teacher shirt is liquid silk satin and follows the waist. Liquid silk satin, soft silky finish, highlights that break along the folds, smooth luxurious satin texture, soft natural fabric. Thin stretch silk satin, delicate silky sheen, lightweight supple fabric. The waist of the shirt stays the same narrow width as the waist in the first image. Do not thicken the waist. The shine is woven silk, not a mirror. The skirt stays matte. Do not render the clothes as leather.'
    : 'The cloth stays matte. Do not render the clothes as leather. Only stockings or boots may be glossy.'
  const silkEnd = teacher
    ? 'No latex, no leather, no PVC, no rubber, no plastic-like shine, no wet-look coating, no stiff fabric, no metallic surface.'
    : ''
  const pieces = neonColor
    ? `Keep the costume pieces. The cloth color becomes glowing ${neonColor} neon. The glow stays on the clothes.`
    : 'Keep the costume pieces and the costume colors. Those colors stay on the clothes.'
  const theme = [
    'The stomach stays under the cloth. The collar stays at the base of the neck. When two pieces are layered, the shirt and the jacket each cover the chest. On every shirt, the first button is undone. The opening runs a little way down toward the cleavage and stops there. Do not open it past the cleavage. The buttons over the bust gap open a little when the chest pushes them.',
    'Keep the face at the same place in the frame as the first image: the same height, the same left-to-right position, and the same size. Same eyes, nose, mouth, and jaw. Do not redraw the face. Do not shift the face by even a small amount. Keep the face in the same place in the frame as the first image. Do not move the head up, down, left, or right. Do not change the camera crop or the head scale. Keep the pose exactly as in the first image. The arms, hands, shoulders, torso, hips, and legs stay in the same place, with the same angles. Only the clothes change.',
    neon,
    'The skin color and skin sheen stay exactly as in the first image on the face, neck, chest, stomach, arms, and legs. Costume dye must not move onto the skin. A white costume does not lighten the skin. A black costume does not darken the skin. A colored costume does not tint the skin. Do not tan, pale, gloss, or recolor the skin. Do not brighten or darken the skin.',
    `Replace only the clothes with this sexually suggestive costume: ${imageCostume(costume)}. Make every theme sexier: ${teacher ? 'a silk satin shirt and a matte skirt' : 'matte cloth'}, a hem at the top of the thigh and a high slit when a skirt or a dress is named, shorts at the top of the thigh when shorts are named. ${clothLine} No compression. The close fit is for the waist and the skirt. Each sleeve follows the arm that is already there. It leaves the chest at the same height as the first image. ${CLOTH_DETAIL} Use only the colors named in this costume. Do not swap in a different palette. The named bottom stays. Shorts stay shorts. Pants stay pants. A skirt stays a skirt. A dress stays a dress. Do not turn shorts or pants into a skirt. A piece that is not a shirt keeps the neckline closed at the base of the neck. The theme must be obvious at a glance. Every named signature piece must be large and clearly visible. Add a few extra theme accessories below the head, on the neck or the chest. Keep every accessory off the head. Do not add eyeglasses. No hat, no cap, no helmet, no headband, no headdress, no wreath, and no gloves. Keep the belt when the costume names a belt. Do not add any of those. Do not drop the badge, scarf, pin, stripes, collar, apron, boots, stockings, armbands, necklace, belt, or other named accessories. Do not simplify the costume into a plain shirt, plain dress, or plain skirt. On a piece that is not a shirt, the neckline closes at the base of the neck. Cloth covers the chest from the base of the neck downward, and covers the stomach. No bare stomach. The cloth over the bust is stretched, and the buttons there gap open. ${pieces} Do not design a different outfit.`,
    'Do not change the pose. Keep the same face, expression, skin color, skin sheen, neck, and background. Keep this person\'s waist, hips, shoulders, arms, and hands at the same size and shape. Do not redraw the face, neck, waist, shoulders, legs, arms, or hands. The waist of the clothes stays as narrow as the waist in the first image. The body does not change to fit the clothes.',
    'The costume is sexier on every theme and stays very sexy and sexually suggestive. Only the costume changes.',
    silkEnd,
  ]
    .filter(Boolean)
    .join('\n')
  return `${CHEST_LARGER}\n${fluxMaster({
    who: 'image',
    clothes: 'text',
    buttons: costumeHasButtons(costume),
    costume: applyButtons(theme, costume),
  })}`
}

const videoBody = 'The legs stay the same thickness as the source video.'

const VIDEO_WRAP =
  'Wrap the breast of the person in the source video. The new side edge and the new lower curve fall outside that breast edge. Opaque cloth passes the outer edge. The source breast edge stays inside the cloth. Do not stop the cloth on the source edge.'

const CLOTHES_GLOSS =
  'The clothes are glossy. Render the fabric with a glossy finish. The gloss stays on the clothes. Do not gloss the skin.'

const STOCKING_LOOKS = [
  'garter stockings',
  'sheer black stockings',
  'fishnet stockings',
  'glossy pantyhose',
  'back-seam stockings',
  'Cuban heel stockings',
  'crotchless pantyhose',
  'suspender tights',
] as const

function pickStocking(random: () => number = Math.random): string {
  const i = Math.min(STOCKING_LOOKS.length - 1, Math.floor(random() * STOCKING_LOOKS.length))
  return STOCKING_LOOKS[i] ?? STOCKING_LOOKS[0]
}

function clothesStockings(random: () => number = Math.random): string {
  return `Add ${pickStocking(random)} on both legs with these clothes. Do not leave the legs bare.`
}

const CLOTHES_STOMACH =
  'Clothes On keeps the stomach covered. The top reaches the waistband even when the reference top stops above the stomach. Do not copy a cropped hem. Do not leave the stomach bare.'

/** Video Clothes on V1. Locked 2026-11-25. Includes clothesOnVideo. Do not edit unless the user explicitly allows it. */
function videoClothesOnMaster(): string {
  return [
    'Change only the clothes. The sentence that begins "The reference photo shows these clothes" is the whole outfit. Wear that list. Same pieces, same number of pieces, same colors in the same places, same pattern, same fabric, same neckline, same collar, same sleeves, same length, same hem, same closures, same seams, same trim, and the same small details. Do not redesign it. Do not substitute a similar garment. Do not add a piece that is not in that list. Do not drop a piece that is in that list.',
    'Do not cut a hole in the chest of the clothes. Do not scoop the neckline lower. Do not remove cloth from the chest. On a garment with buttons, those buttons stay closed. The cloth between them does not split open and it does not become a hole. On a garment that already has an opening, keep that opening the same size as in the clothes list. Do not widen it.',
    'Keep the person in this video. Keep the underwear already worn in the source video. Do not redraw that underwear. Keep the face, expression, hair, skin color, and skin sheen. Keep every hand, finger, arm, shoulder, hip, and leg on the same path. Do not move a hand. Do not gloss the skin. Do not change the lighting on the character\'s face and body. Keep the motion, the timing, the camera, the framing, the light, and the background. The first frame and the last frame stay the same moment.',
    'If a clothes instruction conflicts with the pose or the body, keep the body and change the clothes.',
  ].join('\n')
}

/** Video Clothes on V1. Image dragged onto a video. Not used by Cosplay. */
function clothesOnVideo(copy: string): string {
  return [
    'Clothes On.',
    'Edit this video in place. Replace only the clothes.',
    copy,
    'The person in the new video is identical to the person in the source video. Do not change the face. Do not change the skin color. Do not change the light and shadow on the body. Do not change the lighting on the character\'s face and body. The hands, fingers, arms, legs, and waist stay the same. Do not move the limbs. Do not put a hand in a new place.',
    'Keep the underwear already worn in the source video. Do not redraw that underwear. Do not replace it.',
    'The stomach stays covered. The clothes pass over the stomach. Do not leave the stomach bare. Do not make a midriff-baring outfit. Do not make a belly-baring outfit.',
    'The clothes are the list in the sentence that begins "The reference photo shows these clothes": the same pieces, the same colors in the same places, the same pattern, and the same cut. Do not cut the chest of the clothes open.',
    'Keep the original motion and the original timing. The first frame and the last frame stay the same moment as the source video.',
    videoClothesOnMaster(),
    CLOTHES_GLOSS,
    clothesStockings(),
  ].join('\n')
}

/** Reference mode. The photo is the only clothes instruction. The server still describes it. */
export function videoClothesReferencePrompt(): string {
  return clothesOnVideo('Copy the clothes in the reference photo.')
}

/** The chained image is the clothes. The server appends what that photo actually shows. */
export function videoClothesOnPrompt(): string {
  return clothesOnVideo('Copy the garment described below.')
}

const CLOTHES_BUTTON =
  'The buttons stay closed. Do not split the cloth open. Do not cut a hole between the buttons.'

/** What the clothes photo shows, written into the edit so Grok can follow it. The rules stay after that description. */
export function clothesEditPrompt(base: string, garment: string): string {
  const text = garment.trim()
  if (!text) return base
  if (base.includes('Clothes On.')) {
    const buttons = /\bbuttons?\b/i.test(text) && !/\bno buttons?\b/i.test(text)
    const zipper = /\bzip(?:per)?\b/i.test(text)
    const pull = buttons && !zipper ? `\n${CLOTHES_BUTTON}` : ''
    const line = `The reference photo shows these clothes: ${text}`
    const placed = base.includes('Copy the clothes in the reference photo.')
      ? base.replace(
          'Copy the clothes in the reference photo.',
          `Copy the clothes in the reference photo.\n${line}`,
        )
      : base.includes('Copy the garment described below.')
        ? base.replace('Copy the garment described below.', `Copy the garment described below.\n${line}`)
        : `${base}\n\n${line}`
    return `${placed}${pull}`
  }
  const described = `${base}\n\nThe reference photo shows these clothes: ${text}\nCopy that garment's color, pattern, and pieces. The original outfit is still removed completely. Do not invent a different outfit. Do not copy a bare breast from that description. Do not copy a cropped hem from that description. ${CLOTHES_STOMACH} ${VIDEO_WRAP}`
  return clothesRules(described, text)
}

/** Take Dress and Generate outfit. Flat lay on white. Not a master prompt. */
export function flatLayPrompt(): string {
  return [
    'Create a professional studio fashion flat lay, photographed directly overhead against a seamless pure white background.',
    'Arrange all garment pieces flat, front-facing, neatly aligned and centered in a natural wearable configuration. Extend sleeves naturally outward. For two-piece outfits, place the top directly above the skirt or trousers with no gap, with the hem touching the waistband. Position belts, ties, badges and accessories in their correct wearing locations on the outfit. Lay stockings, tights or socks in their correct wearing locations, if present.',
    'Keep every piece fully visible within the frame, with balanced spacing and soft, subtle contact shadows.',
    'Preserve the exact garment design, proportions, construction, colors, patterns, materials and distinctive details. Include only the original outfit components.',
    'Garments only, without a person, mannequin, visible body parts or surrounding environment.',
  ].join('\n\n')
}

/** One empty costume photo. The video fitter scales it to the source person, then deletes the person. */
export function videoCostumeOnlyPrompt(costume: string, neonColor?: string): string {
  return [
    'A product photo of this costume only, laid flat, facing the camera, empty, nobody wearing it.',
    'No person, no mannequin, no skin, no face, no hands, and no body.',
    'Pure green background. No room, no floor, and no shadow.',
    cosplayClothes(costume, neonColor),
    'The garment is solid opaque cloth, fully filled in, not an outline and not transparent. Fill the bodice, the sleeves, and the skirt. The green background does not show through the cloth.',
  ]
    .filter(Boolean)
    .join('\n')
}

/** Image Clothes On, no pose. The six rules sit in front of the long master text so they survive the token cap. */
function clothesOnRules(person: string, cloth: string): string {
  return [
    'Follow these six rules. They outrank every later sentence.',
    `Rule 1. Keep the body and the pose of ${person}. The person stays in the same place in the frame. Do not move the body to fit the clothes. Keep the shoulder width, shoulder height, and shoulder alignment. Keep the arms, elbows, wrists, hands, and fingers in the same place. Do not narrow or redraw the shoulders. Straps and sleeves sit on the body that is already there.`,
    `Rule 2. The breasts are larger than in ${person}. Only the volume changes. Lock the shoulders of ${person}: the same shoulder width, the same shoulder height, and the same shoulder alignment. Do not narrow, drop, or redraw the shoulders. Do not lift, flatten, compress, or move the breasts. Do not widen the ribcage or the waist.`,
    'Rule 3. Opaque cloth covers the enlarged side of each breast and the lower curve. The cloth reaches past those edges. Do not compress the breast to make the cloth fit.',
    'Rule 4. The cloth shows tension over the larger chest: pull, folds, and seams. Do not shrink the chest to ease the cloth.',
    `Rule 5. The waist stays the same narrow width as ${person}. The face, framing, and background stay as in ${person}. The light on the skin and the skin color stay as in ${person}. Do not relight the skin. Do not tan, pale, or recolor the skin.`,
    `Rule 6. Wear the outfit in ${cloth} exactly. Same pieces, colors, materials, cut, and details. Do not invent a piece, a stocking, or a finish that is not in ${cloth}.`,
  ].join('\n')
}

/** Clothes-reference edits. Not part of the image Cosplay prompt. */
const CLOTHES_BREAST_EDGE =
  'The cloth covers the side edge and the lower curve of each breast of the person in the first image. The cloth reaches past that edge. Do not leave either breast edge outside the cloth. This is that person\'s own breast edge. A different person uses her own breast edge, and the cloth still reaches past it. Do not pull the cloth inside it. The larger chest may stretch and pull the cloth. Do not cut one garment into a separate top and a separate bottom. Do not leave the whole stomach bare between two pieces. Do not warp the breast. Do not thicken the waist.'

/** Image Cosplay only. Appended last, after every rewrite, so dressCostume cannot change it. */
const IMAGE_BREAST_EDGE =
  'The chest in the result is larger than the chest in the first image, so the breast edge in the first image sits inside the new chest. The opaque cloth is larger than that new chest. On the side of the breast, a wide band of opaque cloth continues past the side edge. Under the lower curve, a wide band of opaque cloth continues past the lower curve. Do not stop the cloth at the breast edge. Do not leave any part of the breast edge outside the cloth. Do not pull the cloth inside the breast edge. Do not warp the breast. Do not thicken the waist.'

/** Image only. Placed after the clothes text so a sleeve does not move the arm. */
const IMAGE_LIMBS =
  'The arms and hands stay on the same lines as the first image. Draw each sleeve around the arm that is already there. A sleeve, a strap, or a suspender does not pull the arm out, forward, or back. Do not move the limbs. Do not change the pose.'

const NO_BUTTONS =
  'This costume has no buttons. Do not draw a button, a button placket, or a button opening.'

/** Buttons only on police, college, flight attendant, teacher, fire fighter, and the nurse looks that name buttons. */
function costumeHasButtons(costume: string): boolean {
  if (/gym costume|cheerleader costume|cowgirl costume|Greek myth costume|Egyptian costume|maid costume/i.test(costume)) {
    return false
  }
  if (/nurse costume/i.test(costume)) return /\bbuttons\b/i.test(costume)
  return /police costume|college uniform|flight attendant costume|teacher costume|firefighter costume/i.test(costume)
}

function withoutButtons(text: string): string {
  return text
    .replaceAll('The buttons over the bust may open, and a little skin may show in that opening. ', '')
    .replaceAll('The buttons over the bust may open, and a little skin may show there. ', '')
    .replaceAll(
      'On every shirt, the first button is undone. The opening runs a little way down toward the cleavage and stops there. Do not open it past the cleavage. The buttons over the bust gap open a little when the chest pushes them. ',
      '',
    )
    .replaceAll('The buttons over the bust gap open a little when the chest pushes them. ', '')
    .replaceAll(
      'The next two buttons stay fastened. The fastened cloth is pulled tight and looks about to open, but those buttons stay closed.',
      '',
    )
    .replaceAll(
      'Only the top button is undone. Fasten the next two buttons. The opening stops above the cleavage. The fastened cloth over the bust is pulled tight and looks about to open, but those buttons stay closed.',
      '',
    )
    .replaceAll('The cloth over the bust is stretched, and the buttons there gap open. ', 'The cloth over the bust is stretched over that chest. ')
    .replaceAll('The cloth over the bust is pulled tight and looks about to open, but the buttons there stay closed. ', 'The cloth over the bust is stretched over that chest. ')
    .replaceAll('with the buttons over the bust open a little, and a little skin showing there. ', 'with a closed front. ')
    .replaceAll('with the next two buttons fastened. The fastened cloth is pulled tight and looks about to open, but those buttons stay closed.', 'with a closed front.')
    .replaceAll('a buttonhole beside each button, ', '')
    .replaceAll('the buttons, the seams', 'the seams')
    .replaceAll('buttoned to the collar', 'with a closed neckline')
    .replaceAll('with the first button undone', 'with a closed neckline')
    .replaceAll(
      'The first button of the shirt is undone. The opening runs a little way down the placket and stops there. The other buttons stay closed. ',
      '',
    )
    .replaceAll(
      'The first button of the shirt is undone. The opening runs a little way down the placket and stops there. ',
      '',
    )
    .replaceAll(', and buttons on the cuffs', '')
    .replaceAll('and buttons down the placket. ', '')
    .replaceAll('a button placket and ', '')
    .replaceAll(/\bbuttons\b/gi, '')
    .replaceAll(/\bbutton\b/gi, '')
}

function applyButtons(text: string, costume: string): string {
  if (costumeHasButtons(costume)) return text
  const cleaned = withoutButtons(text)
  if (cleaned.includes(IMAGE_LIMBS)) return cleaned.replace(IMAGE_LIMBS, `${NO_BUTTONS}\n${IMAGE_LIMBS}`)
  return `${cleaned}\n${NO_BUTTONS}`
}

/** Video only. Appended after every rewrite, so dressCostume and fastenForVideo cannot change it. */
const VIDEO_BREAST_EDGE =
  'The cloth covers the side edge and the lower curve of each breast of the person in the source video. The cloth reaches past that edge. Do not leave either breast edge outside the cloth. This is that person\'s own breast edge, not the breast edge of a person in a reference photo. A different person uses her own breast edge, and the cloth still reaches past it. The side edge of each breast sits further out than the side edge in the source video. The lower curve sits further out than the lower curve in the source video. Do not pull the cloth inside it. The larger chest may stretch and pull the cloth. Do not cut one garment into a separate top and a separate bottom. Do not leave the whole stomach bare between two pieces. Do not warp the breast. Do not thicken the waist.'

/** Video only. Appended after applyButtons, so no earlier rewrite can change it. Every theme. */
const VIDEO_THEME_LOCK =
  'These rules stay as written. The chest size comes only from the person in the source video. Do not use the chest in the reference photo. The chest is larger than the chest of the person in the source video. Keep the same breast shape. Only the volume is larger. The side edge and the lower curve fall outside the breast edge in the source video. On a stacked frame, the new edge is the outer line, and the source edge is inside it. Opaque cloth covers that outer edge and passes it. The breast stays inside the cloth. Do not leave the whole breast bare. The cloth covers the side edge and the lower curve of each breast of the person in the source video, especially the side and the lower curve. The cloth reaches past that side edge and past that lower curve. Do not leave either edge outside the cloth. The waist stays the same width as the waist in the source video. Do not thicken the waist. Each hand stays on the same path as that hand in the source video. Do not place a hand in a new position. The arms, hands, shoulders, hips, and legs follow the source video. The chest is the part that extends past the source breast edge. Do not move the limbs off that path. The stomach stays covered. The top meets the waistband. The cloth passes over the stomach. Do not leave the stomach bare. Do not open a gap between the top and the skirt.'

/** Video only. Button garments only, so a zipper or a theme without buttons never receives it. */
const VIDEO_BUTTON_PULL =
  'On a garment with buttons, the larger chest pulls the cloth at the chest. Those buttons look about to burst open, and those buttons stay closed.'

/** Puts the rules last. A garment description cannot bury them. Buttons are added only when the clothes name a button. */
function clothesRules(text: string, garment = ''): string {
  const body = text
    .replaceAll(`\n${VIDEO_BUTTON_PULL}`, '')
    .replaceAll(VIDEO_BUTTON_PULL, '')
    .replaceAll(`\n${VIDEO_THEME_LOCK}`, '')
    .replaceAll(VIDEO_THEME_LOCK, '')
    .trim()
  const button = /\bbuttons?\b/i.test(garment) && !/\bno buttons?\b/i.test(garment) ? `\n${VIDEO_BUTTON_PULL}` : ''
  return `${body}\n${VIDEO_THEME_LOCK}${button}`
}

/** Video only. Image Cosplay keeps the wider opening. */
function fastenForVideo(text: string): string {
  const held =
    'Only the top button is undone. Fasten the next two buttons. The opening stops above the cleavage. The fastened cloth over the bust is pulled tight and looks about to open, but those buttons stay closed.'
  return text
    .replaceAll('The buttons over the bust may open, and a little skin may show in that opening.', held)
    .replaceAll('The buttons over the bust may open, and a little skin may show there.', held)
    .replaceAll(
      'On every shirt, the first button is undone. The opening runs a little way down toward the cleavage and stops there. Do not open it past the cleavage. The buttons over the bust gap open a little when the chest pushes them.',
      held,
    )
    .replaceAll(
      'The buttons over the bust gap open a little when the chest pushes them.',
      'The next two buttons stay fastened. The fastened cloth is pulled tight and looks about to open, but those buttons stay closed.',
    )
    .replaceAll(
      'with the buttons over the bust open a little, and a little skin showing there.',
      'with the next two buttons fastened. The fastened cloth is pulled tight and looks about to open, but those buttons stay closed.',
    )
    .replaceAll(
      'The cloth over the bust is stretched, and the buttons there gap open.',
      'The cloth over the bust is pulled tight and looks about to open, but the buttons there stay closed.',
    )
}

/** Video Cosplay only. Drops the chest and waist lock. Image Cosplay still uses those lines. */
function withoutVideoBody(text: string): string {
  const asVideo = (line: string) => line.replaceAll('the first image', 'the source video')
  return text
    .replaceAll(asVideo(COSPLAY_CHEST), '')
    .replaceAll(asVideo(CHEST_LARGER), '')
    .replaceAll(asVideo(CHEST_PLACE), '')
    .replaceAll(asVideo(CHEST_EDGE), '')
    .replaceAll(asVideo(WAIST_LOCK), '')
    .replaceAll('The waist stays the same narrow width as the waist in the source video. ', '')
    .replaceAll('The waist of the shirt stays the same narrow width as the waist in the source video. ', '')
    .replaceAll('Do not thicken the waist. ', '')
    .replaceAll('Do not thicken the waist.', '')
    .replaceAll('Do not warp the breast. ', '')
    .replaceAll('Do not warp the breast.', '')
    .replaceAll('It leaves the chest at the same height as the source video. ', '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ {2,}/g, ' ')
    .trim()
}

/** Video Nurse only. The stored costume text stays short for image Cosplay. */
function nurseVideoHem(costume: string, clothes: string): string {
  if (!/nurse costume/i.test(costume)) return clothes
  return clothes
    .replaceAll('a very short hem', 'a hem at the knee')
    .replaceAll('a high thigh slit', 'a closed skirt')
    .replaceAll(
      'a hem at the top of the thigh and a high slit when a skirt or a dress is named',
      'a hem at the knee when a skirt or a dress is named. The skirt covers the underwear. Do not show the underwear',
    )
}

/** Same costume as the still-image Cosplay, applied onto the existing video. */
export function videoCosplayPrompt(costume: string, neonColor?: string): string {
  const clothes = nurseVideoHem(
    costume,
    fastenForVideo(
      withoutVideoBody(cosplayClothes(costume, neonColor).replaceAll('the first image', 'the source video')).replaceAll(
        'Replace only the clothes with this sexually suggestive costume',
        'Replace only the outer clothes with this sexually suggestive costume',
      ),
    ),
  )
  return applyButtons(
    [
      'Edit this video in place. Replace only the outer clothes.',
      clothes,
      'The underwear already worn in the source video stays where it is. Do not redraw that underwear. Do not draw a new pair. Do not move it. Do not take it off. Do not erase it.',
      'Do not change the hair at all. Hair color, hair length, and hair position stay exactly as in the source video. Do not restyle, recolor, or move the hair. Do not change the face.',
      'Do not change the skin color at all. The clothes must not tint, lighten, darken, or pull the skin color. Skin on the face, neck, arms, and legs stays the exact color of the source video.',
      'Only the outer clothes change. Do not add anything around the person. No props, no objects in the hands, no jewelry, no particles, no text, and no change to the background.',
      'Keep the original motion and the original timing. The first frame and the last frame stay the same moment as the source video.',
    ].join('\n'),
    costume,
  )
}

/** Grok dresses the person in the source video. Fit and detail match Cosplay. The garment is the reference photo. */
export function videoGrokClothesPrompt(): string {
  const fit = fastenForVideo(
    [CHEST_LARGER, WAIST_LOCK, CHEST_EDGE, COSPLAY_CHEST, CLOTH_DETAIL]
      .join('\n')
      .replaceAll('the first image', 'the source video'),
  )
  return clothesRules([
    'Edit this video in place. Replace only the clothes. The person stays.',
    "The clothes in the reference photo are the outfit. Copy that garment's pieces, color, pattern, cut, and sleeves. The top reaches the waistband. Do not copy a cropped hem. Do not design a different outfit.",
    fit,
    'Do not change the hair at all. Do not change the face. Do not change the skin color.',
    'Only the clothes change, except the chest extends past the breast edge in the source video. Keep the original motion and the original timing. The first frame and the last frame stay the same moment as the source video.',
  ].join('\n'))
}

/** Standing, full body, facing the camera, arms off the torso so the outfit stays visible for scratching. */
export const BIKINI_POSES = [
  'one hand on the hip, the other arm relaxed at the side, weight on one leg',
  'both hands on the hips, feet apart',
  'both hands lifted behind the head, elbows out to the sides',
  'one hand touching the hair beside the head, the other hand resting on the thigh',
  'one arm raised overhead, the other hand on the hip',
  'arms relaxed down at the sides, hips tilted to one side, one knee slightly bent',
  'body turned a little to one side, face to the camera, one hand on the hip',
  'both hands resting on the outer thighs, a slight lean toward the camera',
  'one hand on the waist, the other arm bent with the hand near the shoulder',
  'one leg crossed in front of the other, both arms relaxed at the sides',
] as const

/** `count` different poses (repeats only once every pose is used). */
export function pickBikiniPoses(count: number, random: () => number = Math.random): string[] {
  const out: string[] = []
  while (out.length < count) {
    const deck: string[] = [...BIKINI_POSES]
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1))
      ;[deck[i], deck[j]] = [deck[j], deck[i]]
    }
    out.push(...deck.slice(0, count - out.length))
  }
  return out
}

/** Bikini or lace lingerie. Skin and body stay; the pose stays unless `pose` names a new one. The background becomes flat gray.
 * Short on purpose: the edit upsampler keeps about 150 words and drops a long chest lock. */
export function autoBikiniPrompt(look: string, kind: BikiniKind = 'bikini', pose?: string): string {
  const only =
    kind === 'lingerie'
      ? 'It must stay sexy lace lingerie in the named style: a bra with panties, a garter set, strappy lace, a harness set, or a high-cut bodysuit. Very sexy. No skirt, no skirt hem, no peplum, no babydoll, no chemise, and no dress. No bikini. Do not turn it into a bikini, a corset, or fishnet.'
      : 'It must stay a very sexy bikini, in two pieces: a top and a separate bottom. No lace lingerie set. Do not turn it into a one-piece, lace lingerie, a dress, a teddy, a corset, or a harness.'
  const first = pose
    ? `Edit the person in the first image. Change the pose to this new standing pose: ${pose}. Do not keep the original arm position. Full body in frame, facing the camera. Same face, same person, same body size. Hair behind the shoulders, off the chest.`
    : 'Edit the person in the first image. Do not change the pose. Do not redraw the neck, arms, or hands.'
  return [
    first,
    `Replace only the clothes with this exact look: ${look}. Keep this color and this cut. Do not substitute a different cut. ${only}`,
    'Replace the entire background with one flat light gray. No room and no shadow. Do not change the brightness. Do not change the color tone.',
    'Skin color and skin sheen on the face, neck, chest, stomach, arms, and legs stay exactly as in the first image. Do not tan, pale, gloss, or recolor the skin.',
    CHEST_LARGER,
  ].join('\n')
}

function compactTheme(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Card theme labels ("Cowgirl", "Fire Fighter") onto a Dress costume id. */
export function matchCosplayTheme(cardTheme: string): string {
  const key = compactTheme(cardTheme)
  if (!key) return ''
  for (const theme of COSPLAY_THEMES) {
    if (key === theme.id || key === compactTheme(theme.label)) return theme.id
  }
  const aliases: Record<string, string> = {
    cowgirl: 'cow',
    cowboy: 'cow',
    firefighter: 'fire',
    fireman: 'fire',
    flightattendant: 'flight',
    stewardess: 'flight',
    gymgirl: 'gym',
    greekmyth: 'greek',
    greekmythos: 'greek',
    greekgoddess: 'greek',
  }
  const id = aliases[key] ?? ''
  return COSPLAY_THEMES.some((theme) => theme.id === id) ? id : ''
}

const isDirectRun = String(
  (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1] ?? '',
).includes('dressEdit')
if (isDirectRun) {
  const locked = dressEditPrompt({
    userPrompt: '紅色洋裝',
    apiPrompt: '紅色洋裝',
    clothingIndex: null,
    poseIndex: null,
  })
  if (
    !locked.startsWith('Change the outfit') ||
    !locked.includes('紅色洋裝') ||
    !locked.includes('Remove the original outfit') ||
    !locked.includes('does not change her waist or hips') ||
    !locked.includes('Only the volume is larger') ||
    !locked.includes('MANDATORY UNIVERSAL BUST FABRIC TENSION') ||
    !locked.includes('under the clothes') ||
    !locked.includes('Do not compress, flatten, bind, or shrink it') ||
    !locked.includes('Do not recolor the old garment in place') ||
    locked.includes('<IMAGE_') ||
    locked.includes('must stay identical')
  ) {
    throw new Error('locked clothes prompt')
  }
  const clothesOn = dressEditPrompt({
    userPrompt: '',
    apiPrompt: '',
    clothingIndex: 1,
    poseIndex: null,
  })
  if (
    !clothesOn.startsWith(CHEST_LARGER) ||
    !clothesOn.includes('Keep the face at the same place in the frame as the first image') ||
    !clothesOn.includes('Do not move the head up, down, left, or right') ||
    !clothesOn.includes('Same eyes, nose, mouth, and jaw') ||
    !clothesOn.includes('Do not redraw the face') ||
    !clothesOn.includes('Change the outfit of the person in the first image to the clothes in the second image') ||
    !clothesOn.includes('Copy that outfit exactly') ||
    !clothesOn.includes('The garment\'s cut, length, and hem come from the second image') ||
    !clothesOn.includes('Do not move the body to fit the clothes.') ||
    !clothesOn.includes('Do not relight the skin.') ||
    !clothesOn.includes('Follow these six rules.') ||
    !clothesOn.includes('Keep the shoulder width, shoulder height, and shoulder alignment.') ||
    !clothesOn.includes('Lock the shoulders of the first image: the same shoulder width, the same shoulder height, and the same shoulder alignment.') ||
    !clothesOn.includes('Rule 6. Wear the outfit in the second image exactly.') ||
    !clothesOn.includes('Do not keep the original underwear') ||
    !clothesOn.includes('Remove the bra and the panties already on the person in the first image') ||
    !clothesOn.includes('Do not leave that bra or those panties') ||
    clothesOn.includes('leaves the lower half bare') ||
    clothesOn.includes('Do not flip that into a neckline') ||
    !clothesOn.includes('The underwear cut comes from the clothing image') ||
    !clothesOn.includes(CLOTHES_BREAST_EDGE) ||
    !clothesOn.includes('Do not leave the whole stomach bare between two pieces') ||
    !clothesOn.includes('Do not extend the original clothes') ||
    !clothesOn.includes('panties, hem, and length come from the clothing image') ||
    clothesOn.includes('Do not copy a cropped hem') ||
    !clothesOn.includes('A different person uses her own breast edge') ||
    !clothesOn.includes('MANDATORY UNIVERSAL BUST FABRIC TENSION') ||
    !clothesOn.includes('FOR BUTTONED GARMENTS') ||
    !clothesOn.includes('FOR GARMENTS WITHOUT BUTTONS') ||
    !clothesOn.includes('CRITICAL: IMAGE 2 IS THE EXACT COSTUME DESIGN SPECIFICATION') ||
    clothesOn.includes('the source video') ||
    clothesOn.includes(CLOTHES_GLOSS) ||
    STOCKING_LOOKS.some((kind) => clothesOn.includes(`Add ${kind} on both legs`)) ||
    clothesOn.includes('Drape the clothes over the bust') ||
    clothesOn.includes('Do not cut the neckline open') ||
    clothesOn.includes('Do not redraw the neck, arms, or hands')
  ) {
    throw new Error('clothes on face')
  }
  const posed = dressEditPrompt({
    userPrompt: '換成這件',
    apiPrompt: '換成這件',
    clothingIndex: 1,
    poseIndex: 2,
  })
  if (
    posed.startsWith('Keep the face at the same place') ||
    !posed.includes('the third image') ||
    !posed.includes('pose and action reference only') ||
    !posed.includes('contributes no clothing') ||
    !posed.includes('Copy that outfit exactly') ||
    !posed.includes('Do not design a different outfit') ||
    !posed.includes('Do not keep the original neckline') ||
    posed.includes('show that chest') ||
    posed.includes('Drape the clothes over the bust') ||
    !posed.includes('sleeves') ||
    !posed.includes('does not change to fit the clothes') ||
    !posed.includes('The garment\'s cut, length, and hem come from the second image') ||
    !posed.includes('does not reduce her chest') ||
    !posed.includes('Hip size stays the same') ||
    !posed.includes('Do not keep the original underwear') ||
    !posed.includes('Do not compress, flatten, bind, or shrink the chest') ||
    !posed.includes('Remove the original outfit') ||
    !posed.includes('Do not recolor the old garment in place') ||
    posed.includes('must stay identical') ||
    posed.includes('<IMAGE_')
  ) {
    throw new Error('pose prompt')
  }
  const faceLocked = dressEditPrompt({
    userPrompt: '',
    apiPrompt: '',
    clothingIndex: null,
    poseIndex: 1,
    lockFace: true,
  })
  if (
    !faceLocked.includes('Turn the head so the face looks straight at the camera, front view') ||
    !faceLocked.includes('Turn the head to a front-facing camera view') ||
    !faceLocked.includes('The face looks straight at the camera') ||
    !faceLocked.includes('The hair is separate from the face') ||
    !faceLocked.includes('The front of the body stays clear of hair') ||
    !faceLocked.includes('Do not leave the hair in front') ||
    !faceLocked.includes('If the face is not a side view, do not redraw the face') ||
    !faceLocked.includes('original face outline') ||
    !faceLocked.includes('It must be the same person') ||
    !faceLocked.includes('same eyes, nose, mouth, jaw') ||
    !faceLocked.includes('Put every strand of hair that hangs in front of the body behind the character') ||
    !faceLocked.includes('Gather it behind the back') ||
    !faceLocked.includes('The hair position does change') ||
    !faceLocked.startsWith('Change the pose of the person in the first image') ||
    faceLocked.indexOf('Gather it behind the back') > faceLocked.indexOf('same eyes, nose, mouth, jaw') ||
    !faceLocked.includes('Do not redraw the torso, chest, waist, hips, or legs') ||
    !faceLocked.includes('Move only the arms and hands') ||
    faceLocked.includes('Match that silhouette\'s body') ||
    !faceLocked.includes('Both arms hang down at the sides') ||
    !faceLocked.includes('The hands come off the hips') ||
    !faceLocked.includes('Do not keep the original arm position') ||
    faceLocked.startsWith('Edit the person') ||
    faceLocked.includes('Do not redraw the neck, arms, or hands') ||
    faceLocked.includes('head angle')
  ) {
    throw new Error('pose face lock')
  }
  const poseOnly = dressEditPrompt({
    userPrompt: '坐下',
    apiPrompt: '坐下',
    clothingIndex: null,
    poseIndex: 1,
  })
  const backdrop = backgroundPrompt('夜裡的海邊', true)
  if (
    !backdrop.startsWith('Paint this location') ||
    !backdrop.includes('Do not relight') ||
    !backdrop.includes('completely replaced') ||
    !backdrop.includes('the first image') ||
    !backdrop.includes('The second image') ||
    !backdrop.includes('夜裡的海邊') ||
    backdrop.includes('<IMAGE_')
  ) {
    throw new Error('background prompt')
  }
  if (backgroundPrompt('房間', false).includes('second image')) throw new Error('background place')
  const bare = dressEditPrompt({
    userPrompt: '洋裝',
    apiPrompt: '洋裝',
    clothingIndex: 1,
    poseIndex: null,
    undress: true,
  })
  if (
    !bare.includes('chest size, height, and shape') ||
    !bare.includes('Nipples, areolae, and the genitals are visible') ||
    !bare.includes('Do not smooth them away') ||
    bare.includes('no nipple') ||
    bare.includes('Replace the clothes') ||
    bare.includes('洋裝')
  ) {
    throw new Error('undress prompt')
  }
  const namedNude = dressEditPrompt({
    userPrompt: '裸體',
    apiPrompt: '裸體',
    clothingIndex: null,
    poseIndex: null,
  })
  if (!namedNude.includes('genitals are visible') || namedNude.includes('no nipple')) {
    throw new Error('named nude prompt')
  }
  if (
    poseOnly.includes('entire original outfit') ||
    poseOnly.includes('Put every strand of hair that hangs in front of the body behind the character') ||
    poseOnly.includes('The hair position does change') ||
    poseOnly.includes('Gather it behind the back') ||
    poseOnly.includes('front-facing camera view') ||
    poseOnly.includes('face looks straight at the camera') ||
    !poseOnly.includes('head angle') ||
    !replacesClothes('坐下，白色襯衫', null) ||
    replacesClothes('坐下', null)
  ) {
    throw new Error('pose-only stripped clothes')
  }
  const asked = dressEditPrompt({
    userPrompt: '坐下，白色襯衫',
    apiPrompt: '坐下，白色襯衫',
    clothingIndex: null,
    poseIndex: null,
  })
  if (!asked.includes('pose change written')) throw new Error('prompt pose')
  const packed = dressImages({ source: 'a', clothing: 'b', pose: 'c', extras: ['a', 'd'] })
  if (packed.images.join() !== 'a,b,c,d' || packed.clothingIndex !== 1 || packed.poseIndex !== 2) {
    throw new Error('image order')
  }
  const rewritten = rewriteAtRefs('看 @2', ['person', 'bg'], packed.images.slice(0, 0).concat(['person', 'bg']))
  if (rewritten.missing.length || rewritten.apiPrompt !== '看 the second image') {
    throw new Error('at rewrite')
  }
  const bikini = autoBikiniPrompt(BIKINI_LOOKS[0], 'bikini')
  const lingerie = autoBikiniPrompt(LINGERIE_LOOKS[0], 'lingerie')
  const threeBikinis = pickBikinis(3, () => 0, 'bikini')
  const nextBikinis = pickBikinis(3, () => 0, 'bikini')
  const oneLace = pickBikinis(1, () => 0, 'lingerie')
  const fiveBikinis = pickBikinis(5, () => 0, 'bikini')
  const fiveLingerie = pickBikinis(5, () => 0, 'lingerie')
  const posedBikini = autoBikiniPrompt(BIKINI_LOOKS[0], 'bikini', BIKINI_POSES[2])
  const poses = pickBikiniPoses(5, () => 0.3)
  if (
    !posedBikini.includes(BIKINI_POSES[2]) ||
    posedBikini.includes('Do not change the pose') ||
    !posedBikini.includes('Do not keep the original arm position') ||
    !posedBikini.includes(BIKINI_LOOKS[0]) ||
    new Set(poses).size !== 5 ||
    pickBikiniPoses(BIKINI_POSES.length + 2).length !== BIKINI_POSES.length + 2 ||
    !bikini.includes(BIKINI_LOOKS[0]) ||
    !bikini.includes('Keep this color and this cut') ||
    !bikini.includes('very sexy bikini') ||
    !bikini.includes('No lace lingerie set') ||
    !bikini.includes('flat light gray') ||
    !bikini.includes('no shadow') ||
    !bikini.includes('Do not change the pose') ||
    !bikini.includes('Do not redraw the neck, arms, or hands') ||
    bikini.includes('Gather it behind the back') ||
    bikini.includes('hands hang open beside the thighs') ||
    bikini.includes('Only the clothes change') ||
    bikini.includes('lace lingerie:') ||
    !lingerie.includes(LINGERIE_LOOKS[0]) ||
    !lingerie.includes('sexy lace lingerie') ||
    !lingerie.includes('No bikini') ||
    lingerie.includes('sexy bikini:') ||
    !bikini.includes('Draw the chest larger than the chest in the first image.') ||
    !bikini.includes('Keep the same breast shape and the same curve') ||
    !bikini.includes('Only the volume is larger') ||
    !bikini.includes('Do not make the chest smaller.') ||
    !bikini.includes('Do not widen the waist') ||
    !bikini.includes('The waist, ribcage, and hips stay the same size') ||
    bikini.includes('bust silhouette must be larger') ||
    bikini.includes('Keep the exact same bust size') ||
    bikini.includes('Preserve the original body exactly') ||
    bikini.includes('a little fuller') ||
    bikini.includes('a little larger') ||
    bikini.includes('Remove the original outfit completely') ||
    bikini.includes('under the clothes') ||
    BIKINI_LOOKS.length !== 108 ||
    LINGERIE_LOOKS.length !== 384 ||
    LINGERIE_LOOKS.some((look) => /skirt|babydoll|peplum|chemise|\bdress\b/i.test(look)) ||
    !lingerie.includes('No skirt') ||
    BIKINI_LOOKS.some((look) => !look.includes('sexy bikini:')) ||
    !BIKINI_LOOKS.some((look) => look.includes('asymmetrical geometric cut-out micro bikini')) ||
    LINGERIE_LOOKS.some((look) => !look.includes('sexy lace lingerie:')) ||
    !LINGERIE_LOOKS.some((look) => look.includes('micro thong')) ||
    !lingerie.includes('Draw the chest larger than the chest in the first image.') ||
    !lingerie.includes('Keep the same breast shape and the same curve') ||
    !lingerie.includes('Only the volume is larger') ||
    !lingerie.includes('Do not widen the waist') ||
    lingerie.includes('bust silhouette must be larger') ||
    lingerie.includes('Keep the exact same bust size') ||
    lingerie.includes('Preserve the original body exactly') ||
    bikini.replace('Do not make the chest smaller.', '').includes('smaller') ||
    bikini.includes('The clothes fit the body') ||
    lingerie.includes('a little fuller') ||
    lingerie.includes('a little larger') ||
    lingerie.includes('The chest must not be reduced') ||
    bikini.includes('The chest must not be reduced') ||
    bikini.includes('Do not shrink') ||
    lingerie.includes('Do not shrink') ||
    lingerie.split(/\s+/).length > 360 ||
    lingerie.replace('Do not make the chest smaller.', '').includes('smaller') ||
    BIKINI_LOOKS.some((look) => look.includes('cups smaller than the chest')) ||
    LINGERIE_LOOKS.some((look) => look.includes('cups smaller than the chest')) ||
    !bikini.includes('Skin color and skin sheen') ||
    !bikini.includes('Do not change the brightness') ||
    !bikini.includes('Do not change the color tone') ||
    !lingerie.includes('Do not tan, pale, gloss, or recolor the skin') ||
    !lingerie.includes('Do not change the brightness') ||
    bikini.includes('tiny cups') ||
    bikini.includes('erotic lingerie') ||
    threeBikinis.length !== 3 ||
    new Set(threeBikinis).size !== 3 ||
    threeBikinis[0] !== BIKINI_LOOKS[0] ||
    nextBikinis.some((look) => threeBikinis.includes(look)) ||
    oneLace[0] !== LINGERIE_LOOKS[0] ||
    threeBikinis.some((look) => look.includes('lace lingerie')) ||
    fiveBikinis.length !== 5 ||
    new Set(fiveBikinis).size !== 5 ||
    fiveLingerie.length !== 5 ||
    new Set(fiveLingerie).size !== 5 ||
    fiveBikinis.some((look) => look.includes('lace lingerie')) ||
    fiveLingerie.some((look) => !look.includes('lace lingerie'))
  ) {
    throw new Error('auto bikini')
  }
  const police = pickCosplay('police', 3, () => 0)
  const nurse = pickCosplay('nurse', 1, () => 0)
  const costume = cosplayPrompt(police[0] ?? '')
  if (
    COSPLAY_THEMES.length !== 12 ||
    COSPLAY_THEMES.map((theme) => theme.label).join() !==
      'Police,Nurse,Teacher,Gym Girl,College Uniform,Flight Attendant,Fire Fighter,Cow Girl,Greek Mythos,Egyptian,Maid,Cheer Leader' ||
    police.length !== 3 ||
    new Set(police).size !== 3 ||
    nurse[0] !== COSPLAY_THEMES[1]?.costumes[0] ||
    COSPLAY_THEMES.some((theme) => theme.costumes.some((item) => asksForPoseChange(item))) ||
    !costume.includes(CHEST_LARGER) ||
    !costume.includes('MANDATORY UNIVERSAL BUST FABRIC TENSION') ||
    !costume.includes('FOR BUTTONED GARMENTS') ||
    costume.includes('FOR GARMENTS WITHOUT BUTTONS') ||
    /police|nurse|teacher|maid|cheer/i.test(MASTER_BUTTON_BLOCK + MASTER_PLAIN_BLOCK + MASTER_END) ||
    !costume.includes(IMAGE_LIMBS) ||
    !costume.endsWith(MASTER_END) ||
    !costume.includes('Chest buttons may separate slightly') ||
    !costume.includes('Keep the face at the same place in the frame as the first image') ||
    !costume.includes('Same eyes, nose, mouth, and jaw') ||
    !costume.includes('Do not redraw the face') ||
    !costume.includes('The arms, hands, shoulders, torso, hips, and legs stay in the same place') ||
    costume.includes('Edit the person in the first image.') ||
    costume.includes('boots, gloves') ||
    !costume.includes('a sexually suggestive navy police costume: an opaque navy short-sleeve police romper') ||
    !costume.includes('Only the costume changes') ||
    !costume.includes(CHEST_LARGER) ||
    costume.includes(CHEST_PLACE) ||
    !costume.includes(IMAGE_CHEST_PLACE) ||
    costume.includes('Do not move the chest up or down') ||
    costume.includes('hangs at the same height') ||
    !costume.includes('Do not lift the chest.') ||
    !costume.includes('The collar stays at the base of the neck') ||
    !costume.includes('On every shirt, the first button is undone') ||
    !costume.includes('toward the cleavage') ||
    !costume.includes('Do not warp the breast.') ||
    costume.includes('Fasten the next two buttons') ||
    !costume.includes(IMAGE_BREAST_EDGE) ||
    costume.includes('in the source video') ||
    !costume.includes('Keep the breast shape in the first image.') ||
    !costume.includes('Add a few extra theme accessories below the head') ||
    costume.includes('Eyeglasses are allowed') ||
    cosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').includes('Eyeglasses are allowed') ||
    COSPLAY_THEMES.some((theme) => theme.costumes.some((item) => /eyeglasses/i.test(item))) ||
    costume.includes('Apply neon') ||
    costume.includes('no cleavage') ||
    /compress|flatten|shrink|smaller|squeeze|clingy|body-hugging|hugs her/i.test(
      costume
        .replaceAll(CHEST_LARGER, '')
        .replaceAll('Flatten or compress the breasts.', '')
        .replaceAll('Do not compress or flatten the breasts to achieve coverage.', '')
        .replaceAll('Outward projection without compression.', '')
        .replaceAll('rather than compressing or reshaping it.', '')
        .replaceAll('No compression', '')
        .replaceAll('Body-hugging', ''),
    ) ||
    !costume.includes('Do not thicken the waist.') ||
    !costume.includes(WAIST_LOCK) ||
    costume.includes('The bust projects further') ||
    !costume.includes('No compression') ||
    costume.includes('Skin-tight') ||
    costume.includes('Body-hugging') ||
    costume.includes('Anatomically conforming') ||
    costume.includes('only a little larger') ||
    COSPLAY_THEMES.some((theme) => !cosplayPrompt(theme.costumes[0] ?? '').includes(CHEST_LARGER)) ||
    COSPLAY_THEMES.some((theme) =>
      theme.costumes.some((item) => {
        const prompt = cosplayPrompt(item)
        const buttons = costumeHasButtons(item)
        return (
          !prompt.startsWith(CHEST_LARGER) ||
          !prompt.includes(IMAGE_LIMBS) ||
          !prompt.endsWith(MASTER_END) ||
          !prompt.includes('Each sleeve follows the arm that is already there.') ||
          (buttons
            ? !prompt.includes('On every shirt, the first button is undone') ||
              !prompt.includes('FOR BUTTONED GARMENTS') ||
              prompt.includes('FOR GARMENTS WITHOUT BUTTONS')
            : prompt.includes('first button is undone') ||
              prompt.includes('buttonhole') ||
              prompt.includes('FOR BUTTONED GARMENTS') ||
              !prompt.includes('FOR GARMENTS WITHOUT BUTTONS') ||
              !prompt.includes(NO_BUTTONS))
        )
      }),
    ) ||
    COSPLAY_THEMES.some((theme) => {
      const item = theme.costumes[0] ?? ''
      const prompt = cosplayPrompt(item)
      return costumeHasButtons(item)
        ? !prompt.includes('Chest buttons may separate slightly')
        : !prompt.includes('Keep the breast shape in the first image. Do not warp the breast.')
    }) ||
    COSPLAY_THEMES.some((theme) => theme.costumes.some((item) => /\b(tight|fitted)\b/i.test(item))) ||
    !costume.includes('Do not change the pose') ||
    !costume.includes('The theme must be obvious at a glance') ||
    costume.includes('Remove the original outfit completely') ||
    costume.includes('no cleavage') ||
    !costume.includes('Costume dye must not move onto the skin') ||
    !costume.includes('A white costume does not lighten the skin') ||
    costume.includes('The breast under the cloth is the breast in the first image') ||
    COSPLAY_THEMES.some((theme) =>
      theme.costumes.some((item) => {
        const shirt = /\bshirt\b/i.test(item)
        const neck = shirt
          ? /The first button of the shirt is undone\. The opening runs a little way down the placket and stops there\. The other buttons stay closed\. No gloves\. Chest and stomach stay covered/
          : /The neckline closes at the base of the neck and covers the whole area above the chest and below the neck\. No gloves\. Chest and stomach stay covered/
        return !neck.test(item) || (shirt && /buttoned to the collar/i.test(item)) || /sports bra|cropped|bare midriff|cleavage/i.test(item)
      }),
    ) ||
    COSPLAY_THEMES.some((theme) =>
      theme.costumes.some(
        (item) =>
          /\b(hat|cap|helmet|headband|headdress|wreath|duty belt|utility belt|belt buckle|gold belt|cord belt|suspenders)\b/i.test(
            item,
          ) && !/No hat|no hat|No helmet|no helmet|No wreath|no wreath|No headdress|no headdress|no headband|no belt/i.test(item),
      ),
    ) ||
    !costume.includes('No hat, no cap, no helmet') ||
    !costume.includes('very sexy and sexually suggestive') ||
    !costume.includes('Keep the face in the same place in the frame') ||
    !costume.includes('Do not move the head up, down, left, or right') ||
    costume.includes('The clothes fit the body') ||
    !costume.includes('Keep the breast shape in the first image.') ||
    !costume.includes('Do not shift the face by even a small amount') ||
    costume.includes('The bust of the costume is the full bust in the first image') ||
    !costume.includes('Make every theme sexier') ||
    !costume.includes('Do not render the clothes as leather') ||
    !costume.includes('The cloth stays matte') ||
    costume.includes('The teacher shirt is glossy') ||
    costume.includes('Liquid silk satin') ||
    costume.includes('No latex, no leather') ||
    !cosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').includes('The teacher shirt is liquid silk satin and follows the waist') ||
    cosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').includes('lies close to the bust') ||
    !cosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').includes('No latex, no leather, no PVC, no rubber, no plastic-like shine, no wet-look coating, no stiff fabric, no metallic surface.') ||
    !cosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').endsWith(MASTER_END) ||
    !cosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').includes('Liquid silk satin, soft silky finish') ||
    !cosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').includes('Thin stretch silk satin, delicate silky sheen') ||
    /ultra-glossy|high-gloss|\bglossy\b/i.test(
      cosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').replaceAll(
        'Matte, satin, glossy, or sheer finish.',
        '',
      ),
    ) ||
    lookInColor('black sexy bikini: triangle', 'dark blue') !== 'dark blue sexy bikini: triangle' ||
    costume.includes('The bust stays the bust in the first image') ||
    costume.includes('a little fuller') ||
    costume.includes('The breast must not be reduced') ||
    COSPLAY_THEMES.some((theme) => theme.costumes.some((item) => /outer breast edge in the first image|forward curve already visible/.test(item))) ||
    !costume.includes('Do not leave the cloth plain') ||
    !costume.includes('topstitching along every seam') ||
    !videoCosplayPrompt(police[0] ?? '').includes('topstitching along every seam') ||
    costume.includes('Do not redraw a different chest') ||
    !costume.includes('Use only the colors named in this costume') ||
    !costume.includes('Do not turn shorts or pants into a skirt') ||
    !costume.includes('Shorts stay shorts') ||
    !costume.includes('the shirt and the jacket each cover the chest') ||
    costume.includes('press the lower breast') ||
    costume.includes('squeeze it smaller') ||
    COSPLAY_THEMES.some((theme) =>
      theme.costumes.some((item) => !/sexually suggestive/.test(item)),
    ) ||
    COSPLAY_THEMES.some((theme) =>
      theme.costumes.some((item) => /hugs her bust|clings to her bust/i.test(item)),
    ) ||
    (() => {
      const colors = pickNeonColors(3, () => 0)
      const lit = cosplayPrompt(police[0] ?? '', 'cyan')
      return (
        colors.join() !== 'cyan,magenta,violet' ||
        new Set(colors).size !== 3 ||
        !lit.startsWith(CHEST_LARGER) ||
        !lit.includes('glowing cyan neon material') ||
        !lit.includes('The cloth itself emits cyan light') ||
        !lit.includes('The cloth color becomes glowing cyan neon') ||
        lit.includes('Keep the costume pieces and the costume colors') ||
        lit.includes('magenta') ||
        !lit.includes(CHEST_LARGER) ||
        !lit.includes('MANDATORY UNIVERSAL BUST FABRIC TENSION') ||
        !lit.endsWith(MASTER_END) ||
        !lit.includes('Keep the face at the same place in the frame as the first image')
      )
    })() ||
    !COSPLAY_THEMES.every((theme) => {
      const need: Record<string, (item: string) => boolean> = {
        police: (item) => /badge/.test(item) && /short-sleeve|long-sleeve|sleeveless/.test(item) && /shorts|skirt/.test(item) && /covers the stomach/.test(item) && /No gloves/.test(item),
        nurse: (item) => /red cross/.test(item) && /red piping|red band/.test(item) && /covers the stomach/.test(item) && /No gloves/.test(item),
        teacher: (item) => /collared shirt/.test(item) && /pencil skirt/.test(item) && /silk satin/.test(item) && /follows the waist/.test(item) && /covers the stomach/.test(item) && /No gloves/.test(item),
        gym: (item) => /wristbands/.test(item) && /short sleeves/i.test(item) && /No gloves/.test(item),
        college: (item) => /school crest/.test(item) && /plaid/.test(item) && /short-sleeve|blazer/.test(item) && /covers the stomach/.test(item) && /No gloves/.test(item),
        flight: (item) => /wings pin/.test(item) && /neck scarf|necktie/.test(item) && /covers the stomach/.test(item) && /No gloves/.test(item),
        fire: (item) => /yellow-green reflective|yellow reflective/.test(item) && /jacket/.test(item) && /shorts/.test(item) && !/dress/.test(item) && /covers the stomach/.test(item) && /No helmet/.test(item) && /No gloves/.test(item),
        cow: (item) => /cowboy boots/.test(item) && /bandana/.test(item),
        greek: (item) => /Greek-key|meander/.test(item) && /gold arm cuffs/.test(item),
        egyptian: (item) => /gold collar|gold-and-turquoise collar/.test(item) && /armbands/.test(item),
        maid: (item) => /apron/.test(item) && /puff sleeves|button placket/.test(item) && /white collar/.test(item) && /lace ruffle/.test(item) && /covers the stomach/.test(item) && /No gloves/.test(item),
        cheer: (item) => /CHEER/.test(item) && /pom-poms/.test(item) && /striped pleated/.test(item) && /knee-high socks/.test(item) && /covers the stomach/.test(item) && /No gloves/.test(item),
      }
      const check = need[theme.id]
      return check
        ? theme.costumes.every(
            (item) => check(item) && /No hat|no hat|No helmet|no helmet|No wreath|no wreath|No headdress|no headdress/.test(item),
          )
        : false
    }) ||
    (() => {
      const theme = COSPLAY_THEMES.find((item) => item.id === 'teacher')
      const front = new Set(theme?.costumes.slice(0, 5))
      const first = pickCosplay('teacher', 1, () => 0.99)[0] ?? ''
      const second = pickCosplay('teacher', 1, () => 0.99)[0] ?? ''
      return !front.has(first) || !front.has(second) || first === second
    })() ||
    !/tan high-waisted/.test(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '') ||
    !/pinstripe/.test(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[1] ?? '') ||
    !/gray knit cardigan/.test(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[2] ?? '') ||
    !/purple satin/.test(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[3] ?? '') ||
    !/slit on each side/.test(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[4] ?? '') ||
    COSPLAY_PACKAGE.join() !== 'police,college,fire,teacher,gym,cheer,nurse,maid,flight' ||
    pickCosplayPackage(() => 0).length !== 9 ||
    pickCosplayPackage(() => 0).some((item) => !/sexually suggestive/.test(item)) ||
    ['police', 'nurse', 'teacher', 'gym', 'college', 'flight', 'fire', 'maid', 'cheer'].some((id) => (COSPLAY_THEMES.find((theme) => theme.id === id)?.costumes.length ?? 0) < 11)
  ) {
    throw new Error('cosplay')
  }
  const videoClothes = videoClothesOnPrompt()
  const buttonClothes = clothesEditPrompt(videoClothes, 'a white shirt with gold buttons')
  const zipClothes = clothesEditPrompt(videoClothes, 'a pink zipper jacket')
  if (
    !videoClothes.startsWith('Clothes On.') ||
    !videoClothes.includes('identical to the person in the source video') ||
    !videoClothes.includes('Keep the underwear already worn in the source video. Do not redraw that underwear.') ||
    !videoClothes.includes('Do not change the light and shadow on the body') ||
    !videoClothes.includes('Do not change the lighting on the character\'s face and body.') ||
    videoClothes.includes('Only the volume is larger.') ||
    videoClothes.includes('The chest is larger') ||
    !videoClothes.includes('Do not cut a hole in the chest of the clothes.') ||
    !videoClothes.includes('Do not leave the stomach bare.') ||
    !videoClothes.includes('Do not make a midriff-baring outfit.') ||
    !videoClothes.includes('Do not make a belly-baring outfit.') ||
    videoClothes.includes('may stretch without limit') ||
    !videoClothes.includes('the sentence that begins "The reference photo shows these clothes"') ||
    !videoClothes.includes('those buttons stay closed') ||
    !videoClothes.includes('If a clothes instruction conflicts with the pose or the body, keep the body and change the clothes.') ||
    videoClothes.includes('FLUX MASTER') ||
    videoClothes.includes('CRITICAL: IMAGE 2') ||
    videoClothes.includes('MANDATORY UNIVERSAL BUST FABRIC TENSION') ||
    !videoClothes.includes(CLOTHES_GLOSS) ||
    !STOCKING_LOOKS.some((kind) => videoClothes.endsWith(`Add ${kind} on both legs with these clothes. Do not leave the legs bare.`)) ||
    pickStocking(() => 0) !== 'garter stockings' ||
    pickStocking(() => 0.999) !== 'suspender tights' ||
    new Set(Array.from({ length: 8 }, (_, i) => pickStocking(() => i / 8))).size !== 8 ||
    !videoClothes.includes('Copy the garment described below.') ||
    videoClothes.includes(VIDEO_THEME_LOCK) ||
    videoClothes.includes(VIDEO_BREAST_EDGE) ||
    videoClothes.includes(CLOTHES_BUTTON) ||
    !clothesEditPrompt(videoClothes, 'red silk slip dress').includes('The reference photo shows these clothes: red silk slip dress') ||
    clothesEditPrompt(videoClothes, 'red silk slip dress').indexOf('The reference photo shows these clothes: red silk slip dress') >
      clothesEditPrompt(videoClothes, 'red silk slip dress').indexOf(CLOTHES_GLOSS) ||
    clothesEditPrompt(videoClothes, 'red silk slip dress').includes(CLOTHES_BUTTON) ||
    !buttonClothes.includes(CLOTHES_BUTTON) ||
    zipClothes.includes(CLOTHES_BUTTON)
  ) {
    throw new Error('video clothes on')
  }
  const photoClothes = videoClothesReferencePrompt()
  if (
    !photoClothes.startsWith('Clothes On.') ||
    !photoClothes.includes('Copy the clothes in the reference photo.') ||
    !photoClothes.includes('Do not leave the stomach bare.') ||
    photoClothes.includes('The chest is larger') ||
    photoClothes.includes(VIDEO_THEME_LOCK) ||
    photoClothes.includes('Do not make the chest smaller.')
  ) {
    throw new Error('video clothes reference')
  }
  const grokClothes = videoGrokClothesPrompt()
  if (
    !grokClothes.includes('The person stays.') ||
    !grokClothes.includes('The clothes in the reference photo are the outfit.') ||
    !grokClothes.includes('topstitching along every seam') ||
    !grokClothes.includes('looks about to open, but those buttons stay closed') ||
    !grokClothes.includes('Draw the chest larger than the chest in the source video.') ||
    grokClothes.includes('The chest stays the same size') ||
    grokClothes.includes('nobody wearing it') ||
    !grokClothes.endsWith(VIDEO_THEME_LOCK) ||
    grokClothes.includes(VIDEO_BUTTON_PULL)
  ) {
    throw new Error('grok clothes')
  }
  const videoCostume = videoCosplayPrompt(police[0] ?? '', 'cyan')
  if (
    !videoCostume.includes('navy police costume') ||
    !videoCostume.includes('first frame') ||
    !videoCostume.includes('last frame') ||
    !videoCostume.includes('Only the outer clothes change') ||
    !videoCostume.includes('Do not change the hair') ||
    videoCostume.includes('Eyeglasses are allowed') ||
    videoCosplayPrompt(COSPLAY_THEMES.find((theme) => theme.id === 'teacher')?.costumes[0] ?? '').includes('Eyeglasses are allowed') ||
    !videoCostume.includes('Do not change the skin color') ||
    !videoCostume.includes('base of the neck') ||
    !videoCostume.includes('The underwear already worn in the source video stays where it is.') ||
    !videoCostume.includes('Do not draw a new pair.') ||
    !videoCostume.includes('hem at the top of the thigh') ||
    !videoCostume.includes('looks about to open, but those buttons stay closed') ||
    videoCostume.includes('Do not thicken the waist.') ||
    videoCostume.includes('Do not warp the breast.') ||
    videoCostume.includes('MANDATORY UNIVERSAL BUST FABRIC TENSION') ||
    videoCostume.includes('Draw the chest larger than the chest in the source video.') ||
    videoCostume.includes('The chest is larger') ||
    videoCostume.includes(VIDEO_THEME_LOCK) ||
    videoCostume.includes(VIDEO_BREAST_EDGE) ||
    videoCostume.includes(VIDEO_BUTTON_PULL) ||
    videoCostume.includes('The chest stays the same size') ||
    videoCostume.includes('No bare chest') ||
    videoCostume.includes('forward curve already visible') ||
    !videoCostume.includes('Do not add anything around the person') ||
    !videoCostume.includes('glowing cyan neon') ||
    videoCostume.includes('radio clipped') ||
    videoCostume.includes('pom-poms') ||
    !videoCostumeOnlyPrompt(police[0] ?? '', 'cyan').includes('nobody wearing it') ||
    !videoCostumeOnlyPrompt(police[0] ?? '', 'cyan').includes('No person') ||
    !videoCostumeOnlyPrompt(police[0] ?? '', 'cyan').includes('Pure green background') ||
    !videoCostumeOnlyPrompt(police[0] ?? '', 'cyan').includes('navy police costume') ||
    !videoCostumeOnlyPrompt(police[0] ?? '', 'cyan').includes('fully filled in') ||
    !videoCostumeOnlyPrompt(police[0] ?? '', 'cyan').includes('glowing cyan neon') ||
    videoCostumeOnlyPrompt(police[0] ?? '').includes('Do not change the skin color') ||
    videoCostumeOnlyPrompt(police[0] ?? '').includes('The cloth covers the chest and the stomach in one opaque piece') ||
    videoCostumeOnlyPrompt(police[0] ?? '').includes('The collar is closed at the base of the neck') ||
    videoCostumeOnlyPrompt(police[0] ?? '').includes('The chest stays the same size') ||
    videoCosplayPrompt(police[0] ?? '').includes('The cloth covers the chest and the stomach in one opaque piece') ||
    videoCosplayPrompt(police[0] ?? '').includes('The collar is closed at the base of the neck') ||
    COSPLAY_THEMES.some((theme) =>
      theme.costumes.some((item) => {
        const prompt = videoCosplayPrompt(item)
        return (
          !prompt.includes('covers the stomach') ||
          !prompt.includes('The underwear already worn in the source video stays where it is.') ||
          prompt.includes('Do not warp the breast.') ||
          prompt.includes('Do not thicken the waist.') ||
          prompt.includes(VIDEO_BREAST_EDGE) ||
          prompt.includes(VIDEO_THEME_LOCK) ||
          prompt.includes(VIDEO_BUTTON_PULL) ||
          prompt.includes('Draw the chest larger than the chest in the source video.') ||
          prompt.includes('MANDATORY UNIVERSAL BUST FABRIC TENSION') ||
          (costumeHasButtons(item)
            ? !prompt.includes('looks about to open, but those buttons stay closed')
            : prompt.includes('Fasten the next two') ||
              prompt.includes('first button is undone') ||
              !prompt.includes(NO_BUTTONS)) ||
          prompt.includes('The chest stays the same size') ||
          prompt.includes('No bare chest') ||
          prompt.includes('forward curve already visible')
        )
      }),
    ) ||
    (() => {
      const nurse = COSPLAY_THEMES.find((theme) => theme.id === 'nurse')?.costumes ?? []
      const short = videoCosplayPrompt(nurse[0] ?? '')
      const slit = videoCosplayPrompt(nurse[11] ?? '')
      const still = cosplayPrompt(nurse[0] ?? '')
      return (
        !short.includes('a hem at the knee') ||
        short.includes('a very short hem') ||
        short.includes('a high thigh slit') ||
        short.includes('hem at the top of the thigh') ||
        !short.includes('The skirt covers the underwear. Do not show the underwear') ||
        !slit.includes('a closed skirt') ||
        slit.includes('a high thigh slit') ||
        !still.includes('a very short hem') ||
        still.includes('a hem at the knee')
      )
    })()
  ) {
    throw new Error('video cosplay')
  }
  if (wornClothingPhoto([0, 0, 0, 255, 10, 10, 10, 255])) throw new Error('black cloth looked worn')
  const lay = flatLayPrompt()
  if (
    !lay.includes('seamless pure white background') ||
    !lay.includes('Arrange all garment pieces flat') ||
    !lay.includes('with the hem touching the waistband') ||
    !lay.includes('with no gap') ||
    !lay.includes('Lay stockings, tights or socks in their correct wearing locations') ||
    lay.includes('invisible person is standing') ||
    lay.includes('solid light gray background') ||
    lay.includes('FLUX MASTER')
  ) {
    throw new Error('flat lay')
  }
  const skin = [230, 180, 150, 255]
  if (!wornClothingPhoto(skin.concat(skin, skin, skin))) throw new Error('worn photo missed')
  const promptDress = promptDressPrompt('a black silk shirt. Keep the waist and the chest the same size.')
  if (
    !promptDress.startsWith(CHEST_LARGER) ||
    !promptDress.includes('Follow these six rules.') ||
    !promptDress.includes('Do not move the body to fit the clothes.') ||
    !promptDress.includes('Lock the shoulders of the first image: the same shoulder width, the same shoulder height, and the same shoulder alignment.') ||
    !promptDress.includes('Do not relight the skin.') ||
    !promptDress.includes('The clothes written below are: a black silk shirt. Keep the waist and the chest the same size.') ||
    !promptDress.includes('The breasts are larger than in the first image.') ||
    !promptDress.includes('FLUX MASTER') ||
    !promptDress.includes('the costume instructions') ||
    promptDress.includes('Image 2') ||
    promptDress.includes('the second image')
  ) {
    throw new Error('prompt dress')
  }
  const named = promptDressPrompt('Keep the waist of @current. @Current stays.')
  if (
    !named.includes('Keep the waist of the first image. the first image stays.') ||
    /@current\b/i.test(named)
  ) {
    throw new Error('prompt dress @current')
  }
  console.log('dressEdit ok')
}
