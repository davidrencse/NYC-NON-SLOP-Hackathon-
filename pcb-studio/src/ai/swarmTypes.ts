// Shared by the chassis swarm server (server/swarm.ts) and the studio. Millimetres, y up.

export type Vec3 = [number, number, number]
export type SwarmShape = 'box' | 'cyl' | 'ring' | 'sphere'
export type SwarmMaterial = 'metal' | 'plastic' | 'rubber' | 'carbon' | 'clear'

/** One primitive solid, in world coordinates, owned by the subassembly `group`. */
export interface SwarmPart {
  label?: string
  group: string
  shape: SwarmShape
  size: Vec3
  pos: Vec3
  rot?: Vec3
  mat: SwarmMaterial
  spin?: boolean
}

export interface Box { min: Vec3; max: Vec3 }

/** What the body must carry: the custom PCB (with its parts) and the catalog devices. */
export interface SwarmLayout {
  pcb: Box
  devices: (Box & { label: string })[]
}

/** A piece of the product handed to one builder agent, with the box it must stay inside. */
export interface Subassembly {
  id: string
  name: string
  brief: string
  center: Vec3
  size: Vec3
}

export interface SwarmPlan {
  name: string
  summary: string
  style: string
  envelope: Vec3
  subassemblies: Subassembly[]
}

export type FindingKind = 'empty' | 'escaped' | 'floating' | 'detached' | 'pcb' | 'device'
export interface Finding {
  group: string | null
  kind: FindingKind
  severity: 'error' | 'warn'
  message: string
}

/** Deterministic fit check of the assembled parts. */
export interface Inspection {
  round: number
  score: number
  parts: number
  findings: Finding[]
  bounds: Box | null
}

export interface Critique {
  verdict: 'pass' | 'revise'
  score: number
  notes: string
  fixes: { group: string; instruction: string }[]
}

export type SwarmEngine = 'gemini' | 'santai' | 'offline'
export type AgentRole = 'architect' | 'builder' | 'integrator' | 'inspector' | 'critic'
export type AgentStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped'

export type SwarmEvent =
  | { type: 'start'; engine: SwarmEngine; model: string | null; note?: string }
  | {
      type: 'agent'; id: string; role: AgentRole; name: string; status: AgentStatus
      round?: number; message?: string; ms?: number; tokens?: number; parts?: number; fallback?: boolean
    }
  | { type: 'plan'; plan: SwarmPlan }
  | { type: 'parts'; group: string; round: number; parts: SwarmPart[] }
  | { type: 'inspection'; inspection: Inspection }
  | { type: 'critique'; critique: Critique }
  | { type: 'model'; plan: SwarmPlan; parts: SwarmPart[]; inspection: Inspection; critique: Critique | null; ms: number }
  | { type: 'error'; message: string }
