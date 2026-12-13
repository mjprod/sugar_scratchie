/**
 * Unit checks for dress flow planner types. Bundled with esbuild and run under Node in CI.
 */
import assert from 'node:assert/strict'
import { COSPLAY_PACKAGE } from '../src/sugarDress/lib/dressEdit.ts'
import {
  chainAbove,
  coupleSource,
  EXAMPLE_FLOW,
  FLOW_PHOTO,
  parseDressFlow,
  planCounts,
  repairFrom,
  serializeFlow,
  type BikiniStep,
  type DressFlow,
  type ExtractPersonStep,
  type SaveCoupleStep,
} from '../src/sugarDress/lib/dressFlow.ts'

function expectInvalid(data: unknown) {
  assert.equal(parseDressFlow(data).ok, false)
}

const example = parseDressFlow(JSON.parse(EXAMPLE_FLOW))
assert.equal(example.ok, true)
const legacy = parseDressFlow({ steps: [{ action: 'auto_bikini', count: 5 }] })
assert.equal(legacy.ok, true)
const colored = parseDressFlow({ steps: [{ action: 'auto_bikini', count: 1, color: 'Red' }] })
assert.equal(colored.ok, true)
const pkg = parseDressFlow({
  steps: [
    { id: 'b', action: 'auto_bikini', count: 3 },
    { id: 'p', action: 'cosplay', theme: 'package', from: 'b' },
  ],
})
assert.equal(pkg.ok, true)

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

assert.equal(oldCouple.ok, true)
assert.equal(oldCouple.flow.steps[3].from, 'k')
assert.equal(
  repairFrom([
    { id: 'b', from: FLOW_PHOTO, action: 'pose' },
    { id: 'k', from: 'b', action: 'extract_clothes' },
    { id: 's', from: 'b', action: 'save_couple' },
  ])[2].from,
  'k',
)
assert.equal(cutChain.ok, true)
assert.equal(planCounts(cutChain.flow.steps).total, 12)
assert.equal((cutChain.flow.steps[4] as SaveCoupleStep).pair_with, 'b')
assert.equal((cutChain.flow.steps[4] as SaveCoupleStep).middle, 'c')
assert.equal((cutChain.flow.steps[2] as ExtractPersonStep).engine, 'birefnet')
assert.equal(parseDressFlow(JSON.parse(serializeFlow(cutChain.flow))).ok, true)
assert.equal(chainAbove(cutChain.flow.steps, 'k').join(), `p,c,b,${FLOW_PHOTO}`)
assert.equal((unpaired[2] as SaveCoupleStep).pair_with, undefined)
assert.equal(
  coupleSource(
    [
      { id: 'b', from: FLOW_PHOTO, action: 'pose', delete_inputs: true },
      { id: 'c', from: 'b', action: 'pose' },
      { id: 'p', from: 'c', action: 'extract_person', delete_inputs: true },
      { id: 'k', from: 'p', action: 'extract_clothes', delete_inputs: true },
    ],
    { id: 's', from: 'k', action: 'save_couple' },
  ),
  'b',
)
assert.equal(
  coupleSource([{ id: 'b', from: FLOW_PHOTO, action: 'pose', delete_inputs: true }], {
    id: 's',
    from: 'b',
    action: 'save_couple',
  }),
  FLOW_PHOTO,
)

expectInvalid({
  steps: [
    { id: 'a', action: 'pose' },
    { id: 'z', action: 'pose' },
    { id: 's', action: 'save_couple', from: 'a', pair_with: 'z' },
  ],
})
expectInvalid({
  steps: [
    { id: 'a', action: 'pose' },
    { id: 's', action: 'save_couple', middle: FLOW_PHOTO },
  ],
})
expectInvalid({ steps: [{ action: 'extract_person', engine: 'magic' }] })
assert.equal(couple.ok, true)
assert.equal(planCounts(couple.flow.steps).total, 3)
assert.equal(planCounts(couple.flow.steps).steps.c?.total, 3)
expectInvalid({ steps: [{ action: 'save_couple' }] })
expectInvalid({
  steps: [
    { id: 'a', action: 'pose' },
    { id: 'c', action: 'save_couple', from: 'a' },
    { id: 'd', action: 'pose', from: 'c' },
  ],
})
assert.equal(
  repairFrom([
    { id: 'a', from: FLOW_PHOTO, action: 'pose' },
    { id: 'c', from: 'a', action: 'save_couple' },
    { id: 'd', from: 'c', action: 'pose' },
  ])[2].from,
  'a',
)

assert.equal(example.ok, true)
assert.equal(counts?.total, 15)
assert.equal(counts?.steps.pose?.inputs, 5)
assert.equal(legacy.ok, true)
assert.equal(legacy.flow.steps[0].id, 'step1')
assert.equal(legacy.flow.steps[0].from, FLOW_PHOTO)
assert.equal(colored.ok, true)
assert.equal((colored.flow.steps[0] as BikiniStep).color, 'red')
assert.equal(pkg.ok, true)
assert.equal(planCounts(pkg.flow.steps).total, 3 + 3 * COSPLAY_PACKAGE.length)
assert.equal(roundTrip?.ok, true)
assert.equal(roundTrip?.flow.steps.length, 3)
assert.equal(repaired[0].from, FLOW_PHOTO)

const withModels = parseDressFlow({ models: ['x'], steps: [{ action: 'pose' }] })
assert.equal(withModels.ok, true)
assert.deepEqual((withModels as { flow: DressFlow }).flow.extra?.models, ['x'])

expectInvalid({ steps: [{ action: 'auto_bikini', count: 4 }] })
expectInvalid({ steps: [{ action: 'auto_bikini', count: 3, color: 'red' }] })
expectInvalid({ steps: [{ action: 'pose', from: 'nope' }] })
expectInvalid({ steps: [{ id: 'a', action: 'pose', from: 'b' }, { id: 'b', action: 'pose' }] })
expectInvalid({ steps: [{ id: 'a', action: 'pose' }, { id: 'a', action: 'pose' }] })
expectInvalid({ steps: [{ action: 'prompt_dress', text: '  ' }] })
expectInvalid({ steps: [{ action: 'cosplay', theme: 'astronaut' }] })
expectInvalid({ steps: [{ id: 'photo', action: 'pose' }] })
expectInvalid({
  steps: [
    { id: 'a', action: 'auto_bikini', count: 5 },
    { id: 'b', action: 'cosplay', theme: 'police', count: 3, from: 'a' },
    { id: 'c', action: 'cosplay', theme: 'nurse', count: 2, from: 'b' },
  ],
})
expectInvalid({ steps: [] })
expectInvalid([])

console.log('dress-flow-lib-check ok')