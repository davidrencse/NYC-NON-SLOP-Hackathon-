// Studio side of the chassis swarm (server/swarm.ts): streams the agents' events, keeps
// the run in the studio store and assembles the body in the System view as pieces land.
import { byId } from '@/data/catalog'
import type { Board } from '@/data/board'
import type { Prim, SystemDesign } from '@/data/system'
import { getStudio, requestFit, setStudio } from '@/state/studio'
import { storedGeminiKey } from './generate'
import type {
  AgentRole, AgentStatus, Critique, Inspection, SwarmEngine, SwarmEvent, SwarmLayout, SwarmPart, SwarmPlan,
} from './swarmTypes'

export interface SwarmAgent {
  id: string
  role: AgentRole
  name: string
  status: AgentStatus
  round: number
  message?: string
  ms?: number
  tokens?: number
  parts?: number
  fallback?: boolean
}

export interface SwarmRun {
  id: number
  prompt: string
  status: 'running' | 'done' | 'failed'
  engine: SwarmEngine | null
  model: string | null
  note?: string
  startedAt: number
  ms?: number
  plan: SwarmPlan | null
  agents: SwarmAgent[]
  /** Solids per subassembly id, latest round. */
  parts: Record<string, SwarmPart[]>
  inspection: Inspection | null
  /** Fit score before any repair, to show what the repair round bought. */
  firstScore: number | null
  critique: Critique | null
  tokens: number
  error?: string
}

export const emptyRun = (id: number, prompt: string): SwarmRun => ({
  id, prompt, status: 'running', engine: null, model: null, startedAt: Date.now(), plan: null,
  agents: [], parts: {}, inspection: null, firstScore: null, critique: null, tokens: 0,
})

/** Pure reducer: one streamed event into the run. */
export function applySwarmEvent(run: SwarmRun, e: SwarmEvent): SwarmRun {
  switch (e.type) {
    case 'start':
      return { ...run, engine: e.engine, model: e.model, note: e.note }
    case 'agent': {
      const { type: _type, ...rest } = e
      const next: SwarmAgent = { ...rest, round: e.round ?? 0 }
      const i = run.agents.findIndex((a) => a.id === e.id)
      const agents = i < 0 ? [...run.agents, next] : run.agents.map((a, k) => (k === i ? { ...a, ...next } : a))
      const spent = e.tokens && (e.status === 'done' || e.status === 'failed') ? e.tokens : 0
      return { ...run, agents, tokens: run.tokens + spent }
    }
    case 'plan':
      return { ...run, plan: e.plan }
    case 'parts':
      return { ...run, parts: { ...run.parts, [e.group]: e.parts } }
    case 'inspection':
      return { ...run, inspection: e.inspection, firstScore: run.firstScore ?? e.inspection.score }
    case 'critique':
      return { ...run, critique: e.critique }
    case 'model': {
      const parts: Record<string, SwarmPart[]> = {}
      for (const p of e.parts) (parts[p.group] ??= []).push(p)
      return { ...run, status: 'done', ms: e.ms, plan: e.plan, parts, inspection: e.inspection, critique: e.critique }
    }
    case 'error':
      return { ...run, status: 'failed', error: e.message }
  }
}

/** The run's solids in plan order, as System view primitives. */
export function swarmStructure(run: SwarmRun): Prim[] {
  const order = run.plan?.subassemblies.map((s) => s.id) ?? Object.keys(run.parts)
  return order.flatMap((g) => run.parts[g] ?? []).map((p) => ({
    shape: p.shape, size: p.size, pos: p.pos, rot: p.rot, mat: p.mat, spin: p.spin, group: p.group, label: p.label,
  }))
}

/** What the body must carry: the PCB (with parts on top) and each catalog device's box. */
export function swarmLayout(sys: SystemDesign, board: Pick<Board, 'width' | 'height' | 'thickness'>): SwarmLayout {
  const r = (v: number) => Math.round(v * 10) / 10
  const pcb = {
    min: [r(-board.width / 2), r(sys.pcbHeight), r(-board.height / 2)] as [number, number, number],
    max: [r(board.width / 2), r(sys.pcbHeight + board.thickness + 6), r(board.height / 2)] as [number, number, number],
  }
  const devices = sys.devices.flatMap((d) => {
    const item = byId[d.catalogId]
    if (!item) return []
    const { w, h, thickness: t } = item.dimensions
    const turned = Math.round(d.rot / 90) % 2 !== 0
    const [sx, sz] = turned ? [h, w] : [w, h]
    // A standing device is tipped onto its edge: its depth becomes its height.
    const box = d.stand
      ? { min: [d.x - w / 2, d.y, d.z - t / 2], max: [d.x + w / 2, d.y + h, d.z + t / 2] }
      : { min: [d.x - sx / 2, d.y, d.z - sz / 2], max: [d.x + sx / 2, d.y + t, d.z + sz / 2] }
    return [{ label: d.label, min: box.min.map(r) as [number, number, number], max: box.max.map(r) as [number, number, number] }]
  })
  return { pcb, devices }
}

let active: AbortController | null = null
let seq = 0

export function stopSwarm() {
  active?.abort()
  active = null
}

/**
 * Run the swarm for a brief around the current system's devices and PCB. The body updates
 * as each agent finishes; a newer run, or a new brief, supersedes this one.
 */
export async function startSwarm(prompt: string, opts: { engine?: 'offline' } = {}): Promise<void> {
  stopSwarm()
  const ac = new AbortController()
  active = ac
  const id = ++seq
  const { system: base, board } = getStudio()
  let run = emptyRun(id, prompt)
  const mine = () => getStudio().swarm?.id === id
  setStudio({ swarm: run, swarmHover: null, sidebarTab: 'swarm' })

  const publish = () => {
    if (!mine()) return
    // Once the plan is in, the swarm owns the body: the local enclosure gives way to its pieces.
    const structure = run.plan ? swarmStructure(run) : null
    setStudio((s) => ({ swarm: run, ...(structure ? { system: { ...s.system, form: 'none' as const, structure } } : {}) }))
  }

  try {
    const key = storedGeminiKey().trim()
    const res = await fetch('/api/swarm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson', ...(key ? { 'x-gemini-key': key } : {}) },
      body: JSON.stringify({ prompt, layout: swarmLayout(base, board), engine: opts.engine }),
      signal: ac.signal,
    })
    if (!res.ok || !res.body) {
      let message = `The swarm could not start (${res.status})`
      try { message = ((await res.json()) as { message?: string }).message ?? message } catch { /* not JSON */ }
      throw new Error(message)
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += value
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let e: SwarmEvent
        try { e = JSON.parse(line) as SwarmEvent } catch { continue }
        run = applySwarmEvent(run, e)
        publish()
        if (mine() && (e.type === 'plan' || e.type === 'model')) requestFit()
      }
    }
    if (run.status === 'running') run = { ...run, status: 'failed', error: 'The swarm stopped before it finished.' }
  } catch (err) {
    run = { ...run, status: 'failed', error: ac.signal.aborted ? 'Stopped.' : err instanceof Error ? err.message : String(err) }
  } finally {
    if (active === ac) active = null
  }
  if (!mine()) return
  const built = Object.values(run.parts).some((p) => p.length)
  if (run.status === 'failed' && !built) {
    // Nothing usable arrived: bring back the body the studio showed before the swarm.
    setStudio((s) => ({ swarm: run, system: { ...s.system, form: base.form, structure: base.structure } }))
  } else {
    publish()
  }
}
