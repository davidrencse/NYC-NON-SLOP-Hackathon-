// POST /api/swarm: a swarm of agents designs the chassis and 3D body for any product.
//
//   architect ─┬─ builder (one per subassembly, all in parallel) ─┐
//              ├─ builder                                         ├─ inspector → critic → repair builders → inspector
//              └─ builder                                         ┘
//
// The architect splits the product into subassemblies with bounding boxes; builder agents
// model their piece from primitive solids at the same time; a deterministic inspector
// checks fit (connected, inside envelopes, clear of the PCB and devices); a critic agent
// reviews the assembly and names fixes; the affected builders revise once. Every step
// streams to the studio as NDJSON, so the model assembles on screen as agents finish.
//
// Engines: Gemini when a key is configured (the rest of FORGE uses it), otherwise Santai AI
// (server/ai.ts), otherwise a deterministic offline swarm that is labelled as such.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { callGemini, MODELS, resolveApiKey } from './gemini.ts'
import { aiRefused, complete, currentModelName, santaiConfigured } from './ai.ts'
import { cleanPart } from './chassis.ts'
import { readJson, sendJson } from './http.ts'
import { inspect, integrate, offlineBuild, offlinePlan, partBounds } from '../src/ai/swarmGeometry.ts'
import type {
  Box, Critique, Inspection, Subassembly, SwarmEngine, SwarmEvent, SwarmLayout, SwarmPart, SwarmPlan, Vec3,
} from '../src/ai/swarmTypes.ts'

const MAX_SUBASSEMBLIES = 6
const MAX_PARTS_PER_AGENT = 18
// Agents normally answer in 2 to 8 s; a call this slow means the model service has stalled.
const AGENT_TIMEOUT_MS = 40_000
const SWARM_DEADLINE_MS = 180_000
const MAX_CONCURRENT = 2
const REPAIR_ROUNDS = 2

// ---------------------------------------------------------------- agent prompts

const FRAME = `Units are millimetres. y is up. World coordinates throughout.
The custom PCB lies flat, centred at x = 0, z = 0, on standoffs rising from y = 0. Keep the PCB box and the column under it down to y = 0 free of solids: house it in a hollow (walls around it, a floor at or below y = 0). Listed catalog devices already have their own meshes at the given boxes: never model them, build around and under them.`

const SOLIDS = `Shapes:
- box: size = [width x, height y, depth z]
- cyl: size = [radius, height, 0], axis along y before rotation
- ring: size = [ring radius, tube radius, 0], torus in the x-y plane (facing z) before rotation; tube radius < ring radius
- sphere: size = [radius, 0, 0]
rot = [x, y, z] degrees (optional). mat is one of metal, plastic, rubber, carbon, clear. spin = true only for parts that rotate in use (rotors, wheels, fans).
Write every number as a plain literal, never arithmetic.`

const ARCHITECT = `You are the lead architect of a hardware design swarm. You split a physical product into subassemblies that separate builder agents will model in parallel from primitive solids.
${FRAME}
The product must carry or enclose the PCB and devices, keep the PCB visible (open top or a clear cover), and rest on the ground below everything.
Return:
- name: short product name
- summary: one sentence on its form and use
- style: materials and visual language in a few words
- envelope: overall [width x, height y, depth z]
- subassemblies: 3 to 6 recognisable pieces of the product (for example base, shell, lid, handle, legs, wheels, arm, nozzle, rotor). Each has id (lowercase-kebab), name, brief (at most 30 words: what to model, its recognisable features, which neighbour it attaches to and where), center [x, y, z] and size [w, h, d] of its bounding box. Neighbouring boxes must touch or overlap where the pieces join. Together the boxes fill the envelope.`

const BUILDER = `You are a builder agent in a hardware design swarm. You model ONE subassembly of a product from primitive solids while other agents build the other subassemblies at the same time. Stay inside your bounding box so the pieces fit together.
${FRAME}
${SOLIDS}
Use 4 to ${MAX_PARTS_PER_AGENT - 2} solids with short labels. Every solid must touch another solid (nothing floats) and the piece must reach the neighbours named in the brief. Never cover the PCB with an opaque solid; use 'clear' for covers over it.`

const CRITIC = `You are the design critic of a hardware design swarm. Several builder agents modelled one product from primitive solids. Review the assembly from the geometry report (bounding boxes in mm) and the automatic fit-check findings.
Judge: does it read as the requested product, do the subassemblies join up, are the proportions believable, are the PCB and devices housed sensibly.
Return verdict "pass" or "revise", score 0 to 100, notes (one or two sentences), and at most 3 fixes. Each fix targets one subassembly id with one concrete instruction (at most 40 words) using positions and sizes in mm.`

const vec3Schema = { type: 'ARRAY', items: { type: 'NUMBER' }, minItems: 3, maxItems: 3 }
const PLAN_SCHEMA = {
  type: 'OBJECT',
  properties: {
    name: { type: 'STRING' },
    summary: { type: 'STRING' },
    style: { type: 'STRING' },
    envelope: vec3Schema,
    subassemblies: {
      type: 'ARRAY',
      maxItems: MAX_SUBASSEMBLIES,
      items: {
        type: 'OBJECT',
        properties: { id: { type: 'STRING' }, name: { type: 'STRING' }, brief: { type: 'STRING' }, center: vec3Schema, size: vec3Schema },
        required: ['id', 'name', 'brief', 'center', 'size'],
      },
    },
  },
  required: ['name', 'subassemblies'],
}
const PARTS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    parts: {
      type: 'ARRAY',
      maxItems: MAX_PARTS_PER_AGENT,
      items: {
        type: 'OBJECT',
        properties: {
          label: { type: 'STRING' },
          shape: { type: 'STRING', enum: ['box', 'cyl', 'ring', 'sphere'] },
          size: vec3Schema, pos: vec3Schema, rot: vec3Schema,
          mat: { type: 'STRING', enum: ['metal', 'plastic', 'rubber', 'carbon', 'clear'] },
          spin: { type: 'BOOLEAN' },
        },
        required: ['shape', 'size', 'pos', 'mat'],
      },
    },
  },
  required: ['parts'],
}
const CRITIQUE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    verdict: { type: 'STRING', enum: ['pass', 'revise'] },
    score: { type: 'NUMBER' },
    notes: { type: 'STRING' },
    fixes: {
      type: 'ARRAY',
      maxItems: 3,
      items: { type: 'OBJECT', properties: { group: { type: 'STRING' }, instruction: { type: 'STRING' } }, required: ['group', 'instruction'] },
    },
  },
  required: ['verdict', 'score', 'fixes'],
}

// Models without schema-constrained output (Santai AI) get the shape as an example instead.
const SHAPE_HINT = {
  plan: '{"name":"…","summary":"…","style":"…","envelope":[w,h,d],"subassemblies":[{"id":"base","name":"Base","brief":"…","center":[x,y,z],"size":[w,h,d]}]}',
  parts: '{"parts":[{"label":"left wall","shape":"box","size":[2,80,120],"pos":[-60,40,0],"rot":[0,0,0],"mat":"plastic"}]}',
  critique: '{"verdict":"revise","score":72,"notes":"…","fixes":[{"group":"base","instruction":"…"}]}',
}

// ---------------------------------------------------------------- engine calls

export interface AgentRequest { system: string; prompt: string; schema: Record<string, unknown>; shape: string; maxTokens: number; signal: AbortSignal }
export interface AgentReply { data: unknown; tokens?: number }
export type AgentCall = (o: AgentRequest) => Promise<AgentReply>

/** Value of a plain arithmetic expression such as "-60 + 2.4/2"; NaN for anything else. Never eval. */
export function arithmetic(src: string): number {
  const tokens = src.match(/\d*\.?\d+(?:e[-+]?\d+)?|[-+*/()]/gi) ?? []
  if (tokens.join('') !== src.replace(/\s+/g, '')) return NaN
  let i = 0
  const atom = (): number => {
    const t = tokens[i++]
    if (t === '-') return -atom()
    if (t === '+') return atom()
    if (t === '(') { const v = sum(); return tokens[i++] === ')' ? v : NaN }
    return t !== undefined && /\d/.test(t) ? Number(t) : NaN
  }
  const product = (): number => {
    let v = atom()
    while (tokens[i] === '*' || tokens[i] === '/') v = tokens[i++] === '*' ? v * atom() : v / atom()
    return v
  }
  const sum = (): number => {
    let v = product()
    while (tokens[i] === '+' || tokens[i] === '-') v = tokens[i++] === '+' ? v + product() : v - product()
    return v
  }
  const v = sum()
  return i === tokens.length && Number.isFinite(v) ? v : NaN
}

/**
 * First JSON object in a model reply, tolerating code fences, surrounding prose, trailing
 * commas and arithmetic inside number arrays ("[-60+1.2, 40, 0]").
 */
export function parseLooseJson(text: string): unknown {
  const body = text.replace(/```(?:json)?/gi, '')
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('reply contained no JSON object')
  const json = body.slice(start, end + 1)
  try {
    return JSON.parse(json)
  } catch (first) {
    const repaired = json
      .replace(/,\s*([\]}])/g, '$1')
      .replace(/(?<=[[,:]\s*)([-+(\d.][\d.\s+\-*/()e]*?)(?=\s*[,\]}])/gi, (m) => {
        if (/^-?\d*\.?\d+(?:e[-+]?\d+)?$/i.test(m.trim())) return m
        const v = arithmetic(m)
        return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : m
      })
    try { return JSON.parse(repaired) } catch { throw first }
  }
}

/** The model service gave no answer in time. The swarm stops asking it for the rest of the run. */
export class AgentTimeout extends Error {}

export function geminiCall(apiKey: string, model: string): AgentCall {
  return async (o) => {
    let tokens: number | undefined
    try {
      const data = await callGemini(apiKey, {
        model, system: o.system, prompt: o.prompt, schema: o.schema, temperature: 0.4,
        signal: o.signal, timeoutMs: AGENT_TIMEOUT_MS, maxAttempts: 2,
      }, (u) => { tokens = (u.promptTokens ?? 0) + (u.outputTokens ?? 0) })
      return { data, tokens }
    } catch (e) {
      if (!o.signal.aborted && /timed out/.test((e as Error).message)) throw new AgentTimeout('Gemini did not answer in time')
      throw e
    }
  }
}

export function santaiCall(): AgentCall {
  return async (o) => {
    const system = `${o.system}\n\nReply with one JSON object only: no prose, no code fences. Shape:\n${o.shape}`
    let lastError: unknown
    // One retry for a reply that is not JSON (cut off or chatty); refusals are never retried.
    for (let attempt = 0; attempt < 2; attempt++) {
      const timeout = AbortSignal.timeout(AGENT_TIMEOUT_MS)
      let reply: Awaited<ReturnType<typeof complete>>
      try {
        reply = await complete(system, [{ role: 'user', content: o.prompt }], { maxTokens: o.maxTokens, signal: AbortSignal.any([o.signal, timeout]) })
      } catch (e) {
        if (!o.signal.aborted && timeout.aborted) throw new AgentTimeout('Santai AI did not answer in time')
        throw e
      }
      try {
        return { data: parseLooseJson(reply.text), tokens: (reply.inputTokens ?? 0) + (reply.outputTokens ?? 0) }
      } catch (e) {
        lastError = reply.stopReason === 'max_tokens' ? new Error('reply ran out of tokens') : e
      }
    }
    throw lastError instanceof Error ? lastError : new Error('invalid reply')
  }
}

// ---------------------------------------------------------------- normalising answers

const num = (v: unknown, lo: number, hi: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null
const vec = (v: unknown, lo: number, hi: number): Vec3 | null => {
  if (!Array.isArray(v) || v.length < 3) return null
  const out = v.slice(0, 3).map((n) => num(n, lo, hi))
  return out.some((n) => n === null) ? null : (out as Vec3)
}
const text = (v: unknown, max: number, fallback = '') => (typeof v === 'string' ? v.trim().slice(0, max) : fallback)

/** Validated plan, or null if the architect's answer is unusable. */
export function normalizePlan(raw: unknown, fallbackName: string): SwarmPlan | null {
  const r = raw as Record<string, unknown> | null
  const list = Array.isArray(r?.subassemblies) ? (r.subassemblies as Record<string, unknown>[]) : []
  const seen = new Set<string>()
  const subassemblies: Subassembly[] = []
  for (const s of list) {
    const center = vec(s?.center, -600, 600)
    const size = vec(s?.size, 2, 900)
    let id = text(s?.id, 32).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    if (!center || !size || !id) continue
    while (seen.has(id)) id += '-b'
    seen.add(id)
    subassemblies.push({ id, name: text(s?.name, 40, id), brief: text(s?.brief, 400), center, size })
    if (subassemblies.length === MAX_SUBASSEMBLIES) break
  }
  if (subassemblies.length < 2) return null
  return {
    name: text(r?.name, 60, fallbackName) || fallbackName,
    summary: text(r?.summary, 240),
    style: text(r?.style, 120),
    envelope: vec(r?.envelope, 10, 1200) ?? [0, 0, 0],
    subassemblies,
  }
}

export function normalizeParts(raw: unknown, group: string): SwarmPart[] {
  const list = Array.isArray((raw as { parts?: unknown })?.parts) ? (raw as { parts: unknown[] }).parts : []
  const parts: SwarmPart[] = []
  for (const p of list.slice(0, MAX_PARTS_PER_AGENT) as Record<string, unknown>[]) {
    const part = cleanPart(p)
    if (!part) continue
    const label = text(p?.label, 40)
    parts.push({ ...part, group, ...(label ? { label } : {}) })
  }
  return parts
}

export function normalizeCritique(raw: unknown, groups: Set<string>): Critique | null {
  const r = raw as Record<string, unknown> | null
  if (!r || (r.verdict !== 'pass' && r.verdict !== 'revise')) return null
  const fixes = (Array.isArray(r.fixes) ? (r.fixes as Record<string, unknown>[]) : [])
    .map((f) => ({ group: text(f?.group, 32).toLowerCase(), instruction: text(f?.instruction, 300) }))
    .filter((f) => groups.has(f.group) && f.instruction)
    .slice(0, 3)
  return { verdict: r.verdict, score: Math.round(num(r.score, 0, 100) ?? 0), notes: text(r.notes, 400), fixes }
}

export function normalizeLayout(raw: unknown): SwarmLayout {
  const r = raw as Record<string, unknown> | null
  const box = (b: unknown): Box | null => {
    const min = vec((b as Box | null)?.min, -800, 800)
    const max = vec((b as Box | null)?.max, -800, 800)
    return min && max && min.every((v, i) => v <= max[i]) ? { min, max } : null
  }
  const pcb = box(r?.pcb) ?? { min: [-30, 12, -24], max: [30, 20, 24] }
  const devices = (Array.isArray(r?.devices) ? (r.devices as Record<string, unknown>[]) : [])
    .slice(0, 24)
    .flatMap((d) => {
      const b = box(d)
      return b ? [{ ...b, label: text(d?.label, 40, 'device') }] : []
    })
  return { pcb, devices }
}

// ---------------------------------------------------------------- prompts

const r0 = (v: number) => Math.round(v)
const fmtBox = (b: Box) => `x ${r0(b.min[0])}..${r0(b.max[0])}, y ${r0(b.min[1])}..${r0(b.max[1])}, z ${r0(b.min[2])}..${r0(b.max[2])}`
const saBox = (s: Subassembly): Box => ({
  min: [s.center[0] - s.size[0] / 2, s.center[1] - s.size[1] / 2, s.center[2] - s.size[2] / 2],
  max: [s.center[0] + s.size[0] / 2, s.center[1] + s.size[1] / 2, s.center[2] + s.size[2] / 2],
})

function layoutText(layout: SwarmLayout) {
  const lines = [`PCB with its components: ${fmtBox(layout.pcb)}`]
  if (layout.devices.length) {
    lines.push('Catalog devices (already modelled):')
    for (const d of layout.devices) lines.push(`- ${d.label}: ${fmtBox(d)}`)
  }
  return lines.join('\n')
}

function planText(plan: SwarmPlan) {
  return [
    `Product: ${plan.name}. ${plan.summary}`,
    plan.style && `Style: ${plan.style}`,
    `Envelope: ${plan.envelope.map(r0).join(' × ')} mm`,
    'Subassemblies:',
    ...plan.subassemblies.map((s) => `- ${s.id} (${s.name}): ${fmtBox(saBox(s))}`),
  ].filter(Boolean).join('\n')
}

const compactParts = (parts: SwarmPart[]) =>
  JSON.stringify({ parts: parts.map((p) => ({ label: p.label, shape: p.shape, size: p.size, pos: p.pos, rot: p.rot, mat: p.mat, spin: p.spin })) })

function geometryReport(plan: SwarmPlan, parts: SwarmPart[], inspection: Inspection) {
  const lines: string[] = []
  for (const s of plan.subassemblies) {
    const own = parts.filter((p) => p.group === s.id)
    lines.push(`${s.id} (${s.name}), envelope ${fmtBox(saBox(s))}, ${own.length} solids:`)
    for (const p of own.slice(0, 16)) lines.push(`  - ${p.label ?? p.shape} [${p.shape}, ${p.mat}] ${fmtBox(partBounds(p))}`)
  }
  lines.push(inspection.findings.length ? 'Fit-check findings:' : 'Fit-check findings: none')
  for (const f of inspection.findings) lines.push(`- [${f.severity}] ${f.group ?? 'model'}: ${f.message}`)
  if (inspection.bounds) lines.push(`Overall bounds: ${fmtBox(inspection.bounds)}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------- the swarm

export interface SwarmDeps {
  engine: SwarmEngine
  model: string | null
  /** Model call for every agent; unused by the offline engine. */
  call?: AgentCall
  emit: (e: SwarmEvent) => void
  signal: AbortSignal
  log?: (m: string) => void
}

export async function runSwarm(req: { prompt: string; layout: SwarmLayout }, deps: SwarmDeps): Promise<void> {
  const { emit, signal, engine } = deps
  const started = Date.now()
  const offline = engine === 'offline' || !deps.call
  const call = deps.call
  emit({ type: 'start', engine, model: deps.model, ...(offline ? { note: 'Offline swarm: deterministic agents, no AI model.' } : {}) })

  // Circuit breaker: once the model service stalls, every later agent falls back at once
  // instead of each waiting out its own timeout.
  let stalled = false
  const STALLED = 'The AI service did not answer'
  /** Runs one agent call, reporting its time and tokens. */
  const ask = async (kind: keyof typeof SHAPE_HINT, system: string, prompt: string, schema: Record<string, unknown>, maxTokens: number) => {
    if (stalled) throw new AgentTimeout(STALLED)
    const t0 = Date.now()
    try {
      const reply = await call!({ system, prompt, schema, shape: SHAPE_HINT[kind], maxTokens, signal })
      return { ...reply, ms: Date.now() - t0 }
    } catch (e) {
      if (e instanceof AgentTimeout) stalled = true
      throw e
    }
  }
  const why = (e: unknown, unusable: string) => (e instanceof AgentTimeout ? STALLED : unusable)

  // 1 · Architect
  const fallbackPlan = offlinePlan(req.prompt, req.layout)
  emit({ type: 'agent', id: 'architect', role: 'architect', name: 'Architect', status: 'running', message: 'Splitting the product into subassemblies' })
  let plan = fallbackPlan
  if (offline) {
    emit({ type: 'agent', id: 'architect', role: 'architect', name: 'Architect', status: 'done', ms: 0, message: `${plan.subassemblies.length} subassemblies from the layout and brief` })
  } else {
    const t0 = Date.now()
    try {
      const reply = await ask('plan', ARCHITECT, `Product brief:\n${req.prompt}\n\n${layoutText(req.layout)}`, PLAN_SCHEMA, 2048)
      const p = normalizePlan(reply.data, fallbackPlan.name)
      if (!p) throw new Error('plan had fewer than two usable subassemblies')
      plan = p
      emit({ type: 'agent', id: 'architect', role: 'architect', name: 'Architect', status: 'done', ms: reply.ms, tokens: reply.tokens, message: `${plan.subassemblies.length} subassemblies · ${plan.envelope.map(r0).join('×')} mm` })
    } catch (e) {
      if (signal.aborted || aiRefused(e)) throw e
      deps.log?.(`swarm architect failed (${(e as Error).message}); using the layout plan`)
      emit({ type: 'agent', id: 'architect', role: 'architect', name: 'Architect', status: 'failed', ms: Date.now() - t0, fallback: true, message: `${why(e, 'Answer unusable')}; continuing with a plan built from the layout` })
    }
  }
  emit({ type: 'plan', plan })
  const groups = new Set(plan.subassemblies.map((s) => s.id))
  const partsBy = new Map<string, SwarmPart[]>()
  const allParts = () => plan.subassemblies.flatMap((s) => partsBy.get(s.id) ?? [])

  // 2 · Builders, all at once
  const build = async (sa: Subassembly, round: number, issues: string[] = []) => {
    const id = `build:${sa.id}`
    const name = sa.name
    emit({ type: 'agent', id, role: 'builder', name, status: 'running', round, message: round ? `Revising: ${issues[0] ?? 'fit'}` : sa.brief })
    const t0 = Date.now()
    if (offline) {
      const parts = round ? partsBy.get(sa.id) ?? offlineBuild(sa) : offlineBuild(sa)
      partsBy.set(sa.id, parts)
      emit({ type: 'parts', group: sa.id, round, parts })
      emit({ type: 'agent', id, role: 'builder', name, status: 'done', round, ms: Date.now() - t0, parts: parts.length, message: `${parts.length} solids` })
      return
    }
    const neighbours = plan.subassemblies.filter((s) => s.id !== sa.id).map((s) => `- ${s.id} (${s.name}): ${fmtBox(saBox(s))}`).join('\n')
    const prompt = [
      `Product brief: ${req.prompt}`,
      planText(plan),
      `\nYOUR SUBASSEMBLY: ${sa.id} (${sa.name})\nBrief: ${sa.brief}\nBounding box: ${fmtBox(saBox(sa))} (center ${sa.center.map(r0).join(', ')}; size ${sa.size.map(r0).join(' × ')})`,
      `Neighbours being built by other agents:\n${neighbours}`,
      layoutText(req.layout),
      round && partsBy.get(sa.id)?.length ? `\nYour previous attempt:\n${compactParts(partsBy.get(sa.id)!)}` : '',
      issues.length ? `\nFix these issues and return the complete revised subassembly:\n${issues.map((i) => `- ${i}`).join('\n')}` : '',
    ].filter(Boolean).join('\n')
    try {
      const reply = await ask('parts', BUILDER, prompt, PARTS_SCHEMA, 2048)
      const parts = normalizeParts(reply.data, sa.id)
      if (!parts.length) throw new Error('no usable solids')
      partsBy.set(sa.id, parts)
      emit({ type: 'parts', group: sa.id, round, parts })
      emit({ type: 'agent', id, role: 'builder', name, status: 'done', round, ms: reply.ms, tokens: reply.tokens, parts: parts.length, message: `${parts.length} solids` })
    } catch (e) {
      if (signal.aborted || aiRefused(e)) throw e
      deps.log?.(`swarm builder ${sa.id} failed (${(e as Error).message})`)
      // Keep a revision's previous parts; a first attempt gets deterministic stand-in geometry.
      const kept = partsBy.get(sa.id)
      const parts = kept?.length ? kept : offlineBuild(sa)
      partsBy.set(sa.id, parts)
      emit({ type: 'parts', group: sa.id, round, parts })
      emit({ type: 'agent', id, role: 'builder', name, status: 'failed', round, ms: Date.now() - t0, parts: parts.length, fallback: true, message: kept?.length ? `${why(e, 'Revision failed')}; kept the previous solids` : `${why(e, 'Answer unusable')}; placed stand-in solids` })
    }
  }
  for (const sa of plan.subassemblies) emit({ type: 'agent', id: `build:${sa.id}`, role: 'builder', name: sa.name, status: 'queued', round: 0 })
  await Promise.all(plan.subassemblies.map((sa) => build(sa, 0)))
  join(0)

  /** Integrator (deterministic): pull loose pieces onto the assembly, then publish the moved groups. */
  function join(round: number) {
    emit({ type: 'agent', id: 'integrator', role: 'integrator', name: 'Integrator', status: 'running', round, message: 'Joining the pieces' })
    const { parts, joins } = integrate(allParts(), req.layout)
    const moved = new Set(joins.flatMap((j) => j.groups))
    for (const id of moved) {
      const own = parts.filter((p) => p.group === id)
      partsBy.set(id, own)
      emit({ type: 'parts', group: id, round, parts: own })
    }
    const far = (j: (typeof joins)[number]) => `${j.groups.join(' + ')} ${Math.round(Math.hypot(...j.delta))} mm`
    emit({
      type: 'agent', id: 'integrator', role: 'integrator', name: 'Integrator', status: 'done', round, ms: 0,
      message: joins.length ? `Closed ${joins.length} gap${joins.length > 1 ? 's' : ''}: ${joins.slice(0, 3).map(far).join(', ')}` : 'Every piece already joins up',
    })
  }

  // 3 · Inspector (deterministic) and critic
  emit({ type: 'agent', id: 'inspector', role: 'inspector', name: 'Fit inspector', status: 'running', round: 0, message: 'Checking joints, envelopes and clearances' })
  let inspection = inspect(plan, allParts(), req.layout, 0)
  emit({ type: 'inspection', inspection })
  emit({ type: 'agent', id: 'inspector', role: 'inspector', name: 'Fit inspector', status: 'done', round: 0, ms: 0, message: inspectionSummary(inspection) })

  let critique: Critique | null = null
  emit({ type: 'agent', id: 'critic', role: 'critic', name: 'Critic', status: 'running', message: 'Reviewing the assembly' })
  if (offline) {
    critique = {
      verdict: inspection.findings.some((f) => f.severity === 'error') ? 'revise' : 'pass',
      score: inspection.score, notes: 'Offline review: the fit check decides.', fixes: [],
    }
    emit({ type: 'critique', critique })
    emit({ type: 'agent', id: 'critic', role: 'critic', name: 'Critic', status: 'done', ms: 0, message: `${critique.verdict === 'pass' ? 'Pass' : 'Revise'} · ${critique.score}/100` })
  } else {
    try {
      const reply = await ask('critique', CRITIC, `Product brief: ${req.prompt}\n${planText(plan)}\n${layoutText(req.layout)}\n\n${geometryReport(plan, allParts(), inspection)}`, CRITIQUE_SCHEMA, 2048)
      critique = normalizeCritique(reply.data, groups)
      if (!critique) throw new Error('unusable review')
      emit({ type: 'critique', critique })
      emit({ type: 'agent', id: 'critic', role: 'critic', name: 'Critic', status: 'done', ms: reply.ms, tokens: reply.tokens, message: `${critique.verdict === 'pass' ? 'Pass' : 'Revise'} · ${critique.score}/100${critique.fixes.length ? ` · ${critique.fixes.length} fix${critique.fixes.length > 1 ? 'es' : ''}` : ''}` })
    } catch (e) {
      if (signal.aborted || aiRefused(e)) throw e
      deps.log?.(`swarm critic failed (${(e as Error).message})`)
      emit({ type: 'agent', id: 'critic', role: 'critic', name: 'Critic', status: 'failed', message: stalled ? `${STALLED}; review skipped` : 'Review unavailable; repairing fit-check errors only' })
    }
  }

  // 4 · Repair: round 1 takes the critic's fixes plus every fit-check error; round 2 only
  // fit-check errors, which catches a fix that pulled a neighbour loose.
  for (let round = 1; round <= REPAIR_ROUNDS && !offline && !stalled; round++) {
    const issues = new Map<string, string[]>()
    for (const f of inspection.findings) if (f.severity === 'error' && f.group) issues.set(f.group, [...(issues.get(f.group) ?? []), f.message])
    if (round === 1 && critique?.verdict === 'revise') for (const f of critique.fixes) issues.set(f.group, [...(issues.get(f.group) ?? []), f.instruction])
    const targets = plan.subassemblies.filter((s) => issues.has(s.id))
    if (!targets.length) break
    await Promise.all(targets.map((sa) => build(sa, round, issues.get(sa.id))))
    join(round)
    emit({ type: 'agent', id: 'inspector', role: 'inspector', name: 'Fit inspector', status: 'running', round, message: 'Re-checking after repairs' })
    inspection = inspect(plan, allParts(), req.layout, round)
    emit({ type: 'inspection', inspection })
    emit({ type: 'agent', id: 'inspector', role: 'inspector', name: 'Fit inspector', status: 'done', round, ms: 0, message: inspectionSummary(inspection) })
  }

  emit({ type: 'model', plan, parts: allParts(), inspection, critique, ms: Date.now() - started })
}

function inspectionSummary(i: Inspection) {
  const errors = i.findings.filter((f) => f.severity === 'error').length
  const warns = i.findings.length - errors
  if (!i.findings.length) return `${i.parts} solids · all joints and clearances pass`
  return `${i.parts} solids · ${errors} error${errors === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}`
}

// ---------------------------------------------------------------- HTTP

export function swarmHandler(env: () => Record<string, string | undefined>, log: (m: string) => void) {
  let inFlight = 0
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      return sendJson(res, 405, { type: 'error', message: 'Use POST' })
    }
    let body: Record<string, unknown>
    try {
      body = (await readJson(req)) as Record<string, unknown>
    } catch (e) {
      return sendJson(res, 400, { type: 'error', message: (e as Error).message })
    }
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : ''
    if (!prompt || prompt.length > 2000) return sendJson(res, 400, { type: 'error', message: 'prompt must be a non-empty string up to 2000 characters' })
    if (inFlight >= MAX_CONCURRENT) return sendJson(res, 429, { type: 'error', message: 'Two swarms are already running. Try again when one finishes.' })
    const layout = normalizeLayout(body.layout)

    // A key entered in the studio wins over the server's own; it is used for this request only.
    const config = env()
    const sent = req.headers['x-gemini-key']
    const geminiKey = (typeof sent === 'string' && /^[\w-]{20,200}$/.test(sent) ? sent : '') || resolveApiKey(config)
    let engine: SwarmEngine = 'offline'
    let model: string | null = null
    let call: AgentCall | undefined
    if (body.engine !== 'offline' && geminiKey) {
      engine = 'gemini'
      model = config.GEMINI_SWARM_MODEL || config.GEMINI_CHASSIS_MODEL || MODELS.carbon
      call = geminiCall(geminiKey, model)
    } else if (body.engine !== 'offline' && santaiConfigured()) {
      engine = 'santai'
      model = (await currentModelName())?.label ?? null
      call = santaiCall()
    }

    inFlight++
    const ac = new AbortController()
    res.on('close', () => { if (!res.writableEnded) ac.abort() })
    const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(SWARM_DEADLINE_MS)])
    res.statusCode = 200
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8')
    res.setHeader('cache-control', 'no-cache, no-transform')
    res.setHeader('x-accel-buffering', 'no')
    res.flushHeaders?.()
    const send = (e: SwarmEvent) => { if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(e)}\n`) }
    const started = Date.now()
    try {
      await runSwarm({ prompt, layout }, { engine, model, call, emit: send, signal, log })
      log(`swarm (${engine}${model ? ` · ${model}` : ''}) finished in ${Date.now() - started} ms`)
    } catch (e) {
      let message = (e as Error).message || 'swarm failed'
      if (aiRefused(e)) {
        // Written for the author (switched off, budget, missing key); the studio gets a plain line.
        log(`swarm: AI refused (${message})`)
        message = "The AI swarm isn't available right now. Run the offline swarm, or add a Gemini key in setup."
      } else if (ac.signal.aborted) message = 'aborted'
      else if (signal.aborted) message = 'The swarm ran out of time.'
      else log(`swarm failed: ${message}`)
      send({ type: 'error', message })
    } finally {
      inFlight--
      res.end()
    }
  }
}
