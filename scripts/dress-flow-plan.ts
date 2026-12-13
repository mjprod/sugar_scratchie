/**
 * Flow planner for scripts/dress-flow.py. Bundled with esbuild, run under Node.
 *
 *   plan <flow.json>                      check the flow, print steps and image counts
 *   variants <flow.json> <stepId> <inputs> print one batch of requests per input
 *
 * Exit 2 with the reason on stderr when the flow is invalid.
 */
import { readFileSync } from 'node:fs'
import { GROUND_EMPTY, GROUND_SCENE, pickVariants } from '../src/sugarDress/lib/dressActions.ts'
import {
  coupleSource,
  parseDressFlow,
  perInputCount,
  planCounts,
  stepLabel,
  stepSignature,
  type SaveCoupleStep,
} from '../src/sugarDress/lib/dressFlow.ts'

function stop(message: string): never {
  process.stderr.write(`${message}\n`)
  process.exit(2)
}

const [mode, file, stepId, inputsArg] = process.argv.slice(2)
let data: unknown
try {
  data = JSON.parse(readFileSync(file ?? '', 'utf8'))
} catch (err) {
  stop(`could not read the flow: ${err instanceof Error ? err.message : err}`)
}
const parsed = parseDressFlow(data)
if (!parsed.ok) stop(parsed.error)
const { steps } = parsed.flow

if (mode === 'plan') {
  const counts = planCounts(steps)
  process.stdout.write(
    JSON.stringify({
      steps: steps.map((step) => ({
        ...step,
        label: stepLabel(step),
        signature: stepSignature(step),
        ...counts.steps[step.id],
      })),
      total: counts.total,
      ground: { scene: GROUND_SCENE, empty: GROUND_EMPTY },
    }),
  )
} else if (mode === 'variants') {
  const step = steps.find((item) => item.id === stepId)
  if (!step) stop(`unknown step ${stepId}`)
  const inputs = Number(inputsArg)
  if (!Number.isInteger(inputs) || inputs < 0) stop('inputs must be a whole number')
  const batches = Array.from({ length: inputs }, () => pickVariants(step, perInputCount(step)))
  process.stdout.write(JSON.stringify({ batches }))
} else if (mode === 'coupleSource') {
  const step = steps.find((item) => item.id === stepId)
  if (!step || step.action !== 'save_couple') stop(`step ${stepId} is not save_couple`)
  process.stdout.write(JSON.stringify({ source: coupleSource(steps, step as SaveCoupleStep) }))
} else {
  stop('mode must be plan, variants, or coupleSource')
}
