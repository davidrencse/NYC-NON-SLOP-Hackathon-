import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { AgentTimeout, normalizePlan, parseLooseJson, runSwarm, swarmHandler, type AgentCall, type AgentRequest } from '../server/swarm.ts'
import { inspect, integrate, offlinePlan, partBounds, productName } from '../src/ai/swarmGeometry.ts'
import type { SwarmEvent, SwarmLayout, SwarmPart, SwarmPlan } from '../src/ai/swarmTypes.ts'

const layout: SwarmLayout = {
  pcb: { min: [-30, 12, -24], max: [30, 20, 24] },
  devices: [{ label: 'Status display', min: [20, 6, 40], max: [50, 10, 60] }],
}

const plan: SwarmPlan = {
  name: 'Test rig', summary: 'A box.', style: 'plastic', envelope: [160, 80, 160],
  subassemblies: [
    { id: 'base', name: 'Base', brief: 'Plinth', center: [0, -5, 0], size: [160, 10, 160] },
    { id: 'walls', name: 'Walls', brief: 'Walls', center: [0, 30, 0], size: [150, 60, 150] },
    { id: 'mast', name: 'Mast', brief: 'Pole', center: [0, 100, -60], size: [20, 80, 20] },
  ],
}

const base: SwarmPart = { group: 'base', shape: 'box', size: [160, 10, 160], pos: [0, -5, 0], mat: 'plastic' }
const wall: SwarmPart = { group: 'walls', shape: 'box', size: [150, 60, 3], pos: [0, 30, -70], mat: 'plastic' }

function collect() {
  const events: SwarmEvent[] = []
  return { events, emit: (e: SwarmEvent) => { events.push(e) } }
}

test('rotated solids report rotated bounds', () => {
  const b = partBounds({ shape: 'cyl', size: [5, 40, 0], pos: [0, 0, 0], rot: [0, 0, 90] })
  assert.ok(Math.abs(b.max[0] - 20) < 1e-9 && Math.abs(b.max[1] - 5) < 1e-9)
})

test('the fit inspector flags detached pieces and solids through the PCB', () => {
  const floating: SwarmPart = { group: 'mast', shape: 'cyl', size: [4, 60, 0], pos: [0, 120, -60], mat: 'metal' }
  const throughPcb: SwarmPart = { group: 'walls', shape: 'box', size: [20, 20, 20], pos: [0, 16, 0], mat: 'plastic' }
  const i = inspect(plan, [base, wall, throughPcb, floating], layout, 0)
  const kinds = i.findings.map((f) => `${f.group}:${f.kind}`)
  assert.ok(kinds.includes('mast:detached'), kinds.join())
  assert.ok(kinds.includes('walls:pcb'), kinds.join())
  assert.match(i.findings.find((f) => f.kind === 'detached')!.message, /Nearest attached solid/)
  assert.ok(i.score < 100)
})

test('the integrator closes small gaps and leaves far ones for a repair', () => {
  const near: SwarmPart = { group: 'mast', shape: 'box', size: [10, 40, 10], pos: [0, 90, -60], mat: 'metal' } // 30 mm above the wall
  const far: SwarmPart = { group: 'mast', shape: 'box', size: [10, 10, 10], pos: [400, 400, 400], mat: 'metal' }
  const { parts, joins } = integrate([base, wall, near, far], layout)
  assert.equal(joins.length, 1)
  assert.equal(inspect(plan, parts.slice(0, 3), layout, 0).findings.filter((f) => f.kind === 'detached').length, 0)
  assert.deepEqual(parts[3].pos, far.pos)
})

test('model replies are parsed despite fences, prose, trailing commas and arithmetic', () => {
  assert.deepEqual(parseLooseJson('Here you go:\n```json\n{"parts":[{"size":[120/2, 4, 160],"pos":[-60+1.2, -2, 0],},]}\n```'), { parts: [{ size: [60, 4, 160], pos: [-58.8, -2, 0] }] })
  assert.throws(() => parseLooseJson('no json here'))
})

test('plans with fewer than two usable subassemblies are rejected', () => {
  assert.equal(normalizePlan({ subassemblies: [{ id: 'a', name: 'A', brief: '', center: [0, 0, 0], size: [1, 1, 1] }] }, 'X'), null)
  const ok = normalizePlan({ name: 'Rig', subassemblies: [
    { id: 'Base Plate', name: 'Base', brief: 'b', center: [0, 0, 0], size: [10, 10, 10] },
    { id: 'base plate', name: 'Again', brief: 'b', center: [0, 10, 0], size: [10, 10, 10] },
  ] }, 'X')
  assert.deepEqual(ok?.subassemblies.map((s) => s.id), ['base-plate', 'base-plate-b'])
})

test('the offline swarm builds a connected body around the electronics', async () => {
  const { events, emit } = collect()
  await runSwarm({ prompt: 'A portable plant waterer with a pump, a camera mast and a display', layout }, { engine: 'offline', model: null, emit, signal: new AbortController().signal })
  const model = events.at(-1)
  assert.equal(events[0].type, 'start')
  assert.equal(model?.type, 'model')
  if (model?.type !== 'model') return
  assert.equal(model.inspection.findings.filter((f) => f.severity === 'error').length, 0, JSON.stringify(model.inspection.findings))
  assert.ok(model.plan.subassemblies.length >= 5)
  assert.ok(new Set(model.parts.map((p) => p.group)).size === model.plan.subassemblies.length)
  assert.equal(offlinePlan('A box', layout).name, 'A box')
  assert.equal(productName('Build a smart bird feeder that photographs birds'), 'Smart bird feeder')
})

test('agents run in parallel, a broken builder falls back, and the critic drives a repair', async () => {
  const calls: AgentRequest[] = []
  let concurrent = 0
  let peak = 0
  const call: AgentCall = async (o) => {
    calls.push(o)
    concurrent++
    peak = Math.max(peak, concurrent)
    await new Promise((r) => setTimeout(r, 20))
    concurrent--
    if (o.system.includes('lead architect')) return { data: { name: 'Rig', summary: 's', style: 'x', envelope: [160, 140, 160], subassemblies: plan.subassemblies }, tokens: 10 }
    if (o.system.includes('design critic')) return { data: { verdict: 'revise', score: 60, notes: 'Walls too thin.', fixes: [{ group: 'walls', instruction: 'Thicken the walls to 4 mm.' }] }, tokens: 10 }
    if (o.prompt.includes('YOUR SUBASSEMBLY: mast')) return { data: { parts: [{ shape: 'pyramid' }] } } // unusable
    if (o.prompt.includes('YOUR SUBASSEMBLY: base')) return { data: { parts: [{ label: 'plinth', ...base }] } }
    return { data: { parts: [{ label: 'wall', ...wall }] }, tokens: 5 }
  }
  const { events, emit } = collect()
  await runSwarm({ prompt: 'A test rig', layout }, { engine: 'santai', model: 'test', call, emit, signal: new AbortController().signal })
  assert.ok(peak >= 3, `builders should overlap (peak ${peak})`)
  const mast = events.filter((e) => e.type === 'agent' && e.id === 'build:mast' && e.status === 'failed')
  assert.equal(mast.length, 1)
  const repair = calls.find((c) => c.prompt.includes('Thicken the walls to 4 mm.'))
  assert.ok(repair, 'the critic fix reaches the walls builder')
  assert.match(repair.prompt, /Your previous attempt/)
  const model = events.at(-1)
  assert.equal(model?.type, 'model')
  if (model?.type === 'model') assert.ok(model.parts.some((p) => p.group === 'mast'), 'stand-in solids replace the broken builder')
})

test('a stalled model service trips the breaker: later agents fall back at once', async () => {
  let calls = 0
  const call: AgentCall = async () => { calls++; throw new AgentTimeout('no answer') }
  const { events, emit } = collect()
  await runSwarm({ prompt: 'A plant waterer with a pump', layout }, { engine: 'santai', model: 'test', call, emit, signal: new AbortController().signal })
  assert.equal(calls, 1, 'only the architect waits on the stalled service')
  const model = events.at(-1)
  assert.equal(model?.type, 'model')
  if (model?.type === 'model') assert.equal(model.inspection.findings.filter((f) => f.severity === 'error').length, 0)
  const failed = events.filter((e) => e.type === 'agent' && e.status === 'failed')
  assert.ok(failed.every((e) => e.type === 'agent' && /did not answer/.test(e.message ?? '')))
})

test('POST /api/swarm streams an offline run to the end', async () => {
  const handler = swarmHandler(() => ({}), () => {})
  const req = Readable.from([Buffer.from(JSON.stringify({ prompt: 'An automatic cat feeder', layout, engine: 'offline' }))]) as IncomingMessage
  req.method = 'POST'
  req.headers = {}
  let body = ''
  const res = {
    statusCode: 0, writableEnded: false, destroyed: false,
    setHeader() {}, flushHeaders() {}, on() { return this },
    write(chunk: string) { body += chunk; return true },
    end(chunk?: string) { if (chunk) body += chunk; this.writableEnded = true },
  } as unknown as ServerResponse
  await handler(req, res)
  const events = body.trim().split('\n').map((l) => JSON.parse(l) as SwarmEvent)
  assert.equal(res.statusCode, 200)
  assert.equal(events[0].type, 'start')
  assert.equal(events.at(-1)?.type, 'model')
})
