/**
 * Checks a Dress flow file and prints the Auto Bikini prompts for each step, as JSON.
 * Bundled with esbuild by scripts/dress-flow.py. Arg: <flow.json>
 * Exit 2 with the reason on stderr when the flow is invalid.
 */
import { readFileSync } from 'node:fs'
import { autoBikiniPrompt, lookInColor } from '../src/sugarDress/lib/dressEdit.ts'
import { pickBikiniLooks } from '../src/sugarDress/lib/cosplayPool.ts'
import { parseDressFlow } from '../src/sugarDress/lib/dressFlow.ts'

const PICK_ATTEMPTS = 20

let data: unknown
try {
  data = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8'))
} catch (err) {
  process.stderr.write(`could not read the flow: ${err instanceof Error ? err.message : err}\n`)
  process.exit(2)
}
const parsed = parseDressFlow(data)
if (!parsed.ok) {
  process.stderr.write(`${parsed.error}\n`)
  process.exit(2)
}

const steps = parsed.flow.steps.map((step) => {
  // The mini rewrite collapses many cuts onto one text, so pick again until the prompts differ.
  const costumes: string[] = []
  for (let attempt = 0; attempt < PICK_ATTEMPTS && costumes.length < step.count; attempt++) {
    for (const look of pickBikiniLooks(step.kind, step.count - costumes.length, [])) {
      const costume = step.color ? lookInColor(look.costume, step.color) : look.costume
      if (!costumes.includes(costume)) costumes.push(costume)
    }
  }
  return {
    ...step,
    looks: costumes.map((costume) => ({ costume, prompt: autoBikiniPrompt(costume, step.kind) })),
  }
})
process.stdout.write(JSON.stringify({ steps }))
