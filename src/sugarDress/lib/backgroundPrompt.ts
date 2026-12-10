/** One empty place per cosplay theme. The look is shared. No costume is described. */
const SCENES: Record<string, string> = {
  police:
    'A city police station at blue hour after rain. A patrol car with red and blue emergency lights is parked in the center of a wet street. Yellow tape crosses the foreground. A second car and the downtown skyline sit farther back. The lights reflect on the asphalt, and a ruby light glows by the station door.',
  nurse:
    'A modern hospital ward at sunset. One bed and its monitor sit in the center, framed by sheer white curtains. Cool daylight and pink practical lights reflect across the polished floor. The city skyline shows through the windows.',
  teacher:
    'A sunlit classroom. Rows of wooden desks lead to a green chalkboard and a wooden desk in the center. A red desk lamp, books, and a globe sit on the desk. Golden light comes through tall windows. Plants and bookshelves line the walls, and the nearest desks are softly blurred.',
  gym:
    'An empty high-rise weight room at sunset, with no athlete and no trainer. A steel rack stands in the center in front of floor-to-ceiling windows and a city skyline. Kettlebells, a red exercise ball, and a rolled red mat sit nearby. Warm sun and a line of pink light reflect on the polished floor. Blurred plants frame the edges.',
  college:
    'A university lecture hall at golden hour. Tiered wooden seats face a central desk and a wide chalkboard. Tall windows pour in warm sun. A ruby lamp sits on the desk, and the nearest seats are softly blurred.',
  flight:
    'An airplane cabin at sunset. The aisle runs to a burgundy curtain in the center. Dark leather seats line both sides, warm cabin lights glow overhead, and orange clouds fill the windows.',
  fire:
    'A fire station yard at dusk. Fire engines and a burning industrial doorway sit in the center. A ladder streams water onto the fire. Wet pavement mirrors the red lights and the flames. A red hydrant and a hose cross the foreground. The ladder is empty.',
  cow:
    'A wooden western saloon at sunset. Swinging doors sit in the center under a longhorn skull. Ruby lanterns, barrels, and a saddled horse stand along the porch. Mountains and a windmill are behind the building. The dirt is wet. A saddle and a wagon wheel softly frame the foreground.',
  greek:
    'An ancient Greek temple court at sunset. A marble statue with a spear and shield stands in the center between columns. A burgundy cloth hangs from one column, and a lit brazier sits to the side. A distant temple rests on a hill. Olive branches frame the edges.',
  egyptian:
    'An Egyptian temple court at sunset. A camel with a burgundy saddle stands in the center. Pyramids and a sphinx sit behind it. A burgundy canopy and hanging lanterns frame the left side. Warm sandstone fills the court.',
  maid:
    'An empty grand house drawing room at golden hour, with no maid, no housekeeper, and no guest. A settee and a marble fireplace sit in the center. Tall windows, polished wood, heavy curtains, and one ruby cushion. The nearest chair is softly blurred.',
  cheer:
    'A school gymnasium at sunset. The court center and the bleachers sit in the middle. Polished wood reflects warm overhead lights and the light from high windows. A ruby banner hangs above the court.',
}

const EMPTY =
  'Empty location with nobody in it. No person, face, body, hands, crowd, or human silhouette, including in mirrors, glass, posters, and screens.'

const LOOK = `Ultra-photorealistic cinematic environment photograph, with the colour and finish of a high-budget feature film still. Vertical 9:16 portrait frame, not a wide landscape. The main object of the place sits in the center and stays large enough to read in the vertical frame. Softly blurred foreground objects frame the left and right edges. Eye-level camera, about 28–35mm, far enough to show the sky or ceiling and the ground.

Late-afternoon sun or blue hour. Warm amber light against cool slate shadows. Ruby, crimson, or emergency-red practical lights belong to the place and reflect on wet ground or a polished floor. Rich colour, deep shadows, sharp midground detail, and a gently softened background.

Real wood, stone, metal, glass, fabric, and water. Art-directed and unoccupied. Not a cartoon, illustration, or plastic render.

${EMPTY} Animals or statues only when the scene names them. No watermark, logo overlay, or caption.

OUTPUT: 9:16 portrait cinematic environmental photograph. ${EMPTY}`

export function themeBackgroundPrompt(themeId: string): string {
  const scene = SCENES[themeId]
  if (!scene) return ''
  return `${EMPTY}\n\nSCENE: ${scene}\n\n${LOOK}`
}

const directArgv = (globalThis as { process?: { argv?: string[] } }).process?.argv
if (directArgv?.[1]?.includes('backgroundPrompt.ts')) {
  const ids = ['police', 'nurse', 'teacher', 'gym', 'college', 'flight', 'fire', 'cow', 'greek', 'egyptian', 'maid', 'cheer']
  const police = themeBackgroundPrompt('police')
  const cow = themeBackgroundPrompt('cow')
  if (
    ids.some((id) => {
      const prompt = themeBackgroundPrompt(id)
      return (
        !prompt.startsWith('Empty location') ||
        !prompt.includes('No person, face, body') ||
        !prompt.includes('9:16 portrait') ||
        prompt.includes('16:9') ||
        prompt.includes('main subject') ||
        prompt.includes('Lived-in')
      )
    }) ||
    !police.includes('patrol car') ||
    !cow.includes('saloon') ||
    !themeBackgroundPrompt('gym').includes('no athlete') ||
    !themeBackgroundPrompt('maid').includes('no maid') ||
    police === cow ||
    themeBackgroundPrompt('') !== '' ||
    themeBackgroundPrompt('unknown') !== ''
  ) {
    throw new Error('background prompt')
  }
  console.log('backgroundPrompt ok')
}
