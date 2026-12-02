// Geometry for the chassis swarm: bounds of primitive solids, the deterministic fit
// check every round is scored by, and the offline (no model) architect and builders.
// Pure functions, shared by server/swarm.ts, the studio and the tests.
import type { Box, Finding, Inspection, Subassembly, SwarmLayout, SwarmPart, SwarmPlan, Vec3 } from './swarmTypes.ts'

const DEG = Math.PI / 180
const TOUCH_MM = 2

/** World-space bounding box of a solid, rotation included (Euler XYZ in degrees, as three.js). */
export function partBounds(p: Pick<SwarmPart, 'shape' | 'size' | 'pos' | 'rot'>): Box {
  const [a, b] = p.size
  const half: Vec3 = p.shape === 'box' ? [p.size[0] / 2, p.size[1] / 2, p.size[2] / 2]
    : p.shape === 'cyl' ? [a, b / 2, a]
      : p.shape === 'ring' ? [a + b, a + b, b]
        : [a, a, a]
  let h = half
  if (p.rot?.some((v) => v % 360 !== 0)) {
    const [x, y, z] = p.rot.map((v) => v * DEG)
    const ca = Math.cos(x), sa = Math.sin(x), cb = Math.cos(y), sb = Math.sin(y), cc = Math.cos(z), sc = Math.sin(z)
    const m = [
      [cb * cc, -cb * sc, sb],
      [ca * sc + sa * cc * sb, ca * cc - sa * sc * sb, -sa * cb],
      [sa * sc - ca * cc * sb, sa * cc + ca * sc * sb, ca * cb],
    ]
    h = m.map((r) => Math.abs(r[0]) * half[0] + Math.abs(r[1]) * half[1] + Math.abs(r[2]) * half[2]) as Vec3
  }
  return {
    min: [p.pos[0] - h[0], p.pos[1] - h[1], p.pos[2] - h[2]],
    max: [p.pos[0] + h[0], p.pos[1] + h[1], p.pos[2] + h[2]],
  }
}

export const boxOf = (center: Vec3, size: Vec3): Box => ({
  min: [center[0] - size[0] / 2, center[1] - size[1] / 2, center[2] - size[2] / 2],
  max: [center[0] + size[0] / 2, center[1] + size[1] / 2, center[2] + size[2] / 2],
})

export function unionBox(boxes: Box[]): Box | null {
  if (!boxes.length) return null
  const out: Box = { min: [...boxes[0].min], max: [...boxes[0].max] }
  for (const b of boxes) for (let i = 0; i < 3; i++) {
    out.min[i] = Math.min(out.min[i], b.min[i])
    out.max[i] = Math.max(out.max[i], b.max[i])
  }
  return out
}

const touches = (a: Box, b: Box, tol = TOUCH_MM) =>
  [0, 1, 2].every((i) => a.min[i] <= b.max[i] + tol && b.min[i] <= a.max[i] + tol)

/** Smallest per-axis overlap; negative when the boxes are apart. */
const overlapDepth = (a: Box, b: Box) =>
  Math.min(...[0, 1, 2].map((i) => Math.min(a.max[i], b.max[i]) - Math.max(a.min[i], b.min[i])))

/** Per-axis gap between two boxes (0 where they overlap on that axis). */
const gaps = (a: Box, b: Box) => [0, 1, 2].map((i) => Math.max(0, a.min[i] - b.max[i], b.min[i] - a.max[i]))

const inside = (a: Box, b: Box) => [0, 1, 2].every((i) => a.min[i] >= b.min[i] && a.max[i] <= b.max[i])

// Collision checks only trust bounds of square-on solids; a tilted solid's box overstates it.
const squareOn = (p: SwarmPart) => !p.rot || p.rot.every((v) => Math.abs(v / 90 - Math.round(v / 90)) < 0.02)

/**
 * Fit check of the assembled body: every subassembly delivered solids, stays near its
 * envelope, connects to the PCB/devices through touching solids, and no opaque solid
 * runs through the PCB or a catalog device.
 */
export function inspect(plan: SwarmPlan, parts: SwarmPart[], layout: SwarmLayout, round: number): Inspection {
  const bounds = parts.map(partBounds)
  // The PCB stands on standoffs from y = 0, so a base under it connects to it.
  const core: Box = { min: [layout.pcb.min[0], Math.min(0, layout.pcb.min[1]), layout.pcb.min[2]], max: layout.pcb.max }
  const n = parts.length
  const parent = Array.from({ length: n + 1 }, (_, i) => i)
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  const join = (a: number, b: number) => { parent[find(a)] = find(b) }
  for (let i = 0; i < n; i++) {
    if (touches(bounds[i], core) || layout.devices.some((d) => touches(bounds[i], d))) join(i, n)
    for (let j = i + 1; j < n; j++) if (touches(bounds[i], bounds[j])) join(i, j)
  }
  const findings: Finding[] = []
  for (const sa of plan.subassemblies) {
    const idx = parts.map((p, i) => (p.group === sa.id ? i : -1)).filter((i) => i >= 0)
    if (!idx.length) {
      findings.push({ group: sa.id, kind: 'empty', severity: 'error', message: 'No usable solids were delivered.' })
      continue
    }
    const linked = idx.filter((i) => find(i) === find(n))
    // Say where the nearest attached solid is, so a repair knows which way to move.
    const nearest = (from: number[]) => {
      let best: { gap: number[]; label: string } | null = null
      const anchors = parts
        .map((p, j) => ({ j, b: bounds[j], label: `${p.label ?? p.shape} (${p.group})` }))
        .filter((a) => find(a.j) === find(n) && parts[a.j].group !== sa.id)
      anchors.push({ j: -1, b: core, label: 'the PCB standoffs' })
      for (const i of from) for (const a of anchors) {
        const g = gaps(bounds[i], a.b)
        if (!best || Math.hypot(...g) < Math.hypot(...best.gap)) best = { gap: g, label: a.label }
      }
      if (!best) return ''
      const axes = best.gap.map((g, k) => (g > 0.5 ? `${Math.round(g)} mm in ${'xyz'[k]}` : '')).filter(Boolean).join(', ')
      return ` Nearest attached solid: ${best.label}${axes ? `, ${axes}` : ''}.`
    }
    if (!linked.length) findings.push({ group: sa.id, kind: 'detached', severity: 'error', message: `Does not touch the rest of the product.${nearest(idx)}` })
    else if (linked.length < idx.length) {
      const loose = idx.filter((i) => find(i) !== find(n))
      const names = loose.slice(0, 3).map((i) => parts[i].label ?? parts[i].shape).join(', ')
      findings.push({ group: sa.id, kind: 'floating', severity: 'warn', message: `${loose.length} solid${loose.length > 1 ? 's float' : ' floats'} free of the assembly (${names}).` })
    }
    const env = boxOf(sa.center, sa.size)
    const slack = sa.size.map((s) => Math.max(12, s * 0.15))
    const roomy: Box = { min: env.min.map((v, i) => v - slack[i]) as Vec3, max: env.max.map((v, i) => v + slack[i]) as Vec3 }
    const out = idx.filter((i) => !inside(bounds[i], roomy))
    if (out.length) {
      const names = out.slice(0, 3).map((i) => parts[i].label ?? parts[i].shape).join(', ')
      findings.push({ group: sa.id, kind: 'escaped', severity: out.length > idx.length / 2 ? 'error' : 'warn', message: `${out.length} of ${idx.length} solids extend past its envelope (${names}).` })
    }
    const solid = idx.filter((i) => parts[i].mat !== 'clear' && squareOn(parts[i]))
    if (solid.some((i) => overlapDepth(bounds[i], layout.pcb) > 2)) {
      findings.push({ group: sa.id, kind: 'pcb', severity: 'error', message: 'An opaque solid runs through the PCB.' })
    }
    const hit = layout.devices.find((d) => solid.some((i) => overlapDepth(bounds[i], d) > 3))
    if (hit) findings.push({ group: sa.id, kind: 'device', severity: 'warn', message: `Overlaps the ${hit.label}.` })
  }
  const errors = findings.filter((f) => f.severity === 'error').length
  const score = Math.max(0, 100 - errors * 15 - (findings.length - errors) * 5)
  return { round, score, parts: n, findings, bounds: unionBox(bounds) }
}

/** A move the integrator made: every solid in `parts` (indices) shifted by `delta`. */
export interface Join { groups: string[]; labels: string[]; delta: Vec3 }

const MAX_JOIN_MM = 80

/**
 * Integrator: pull every loose cluster of solids onto the nearest attached solid (or the
 * PCB standoffs / a device), smallest gap first, so builder pieces that stopped short of
 * their neighbours join up. Clusters further than 80 mm away are left for a repair.
 */
export function integrate(parts: SwarmPart[], layout: SwarmLayout): { parts: SwarmPart[]; joins: Join[] } {
  const out = parts.map((p) => ({ ...p, pos: [...p.pos] as Vec3 }))
  const core: Box = { min: [layout.pcb.min[0], Math.min(0, layout.pcb.min[1]), layout.pcb.min[2]], max: layout.pcb.max }
  const fixed = [core, ...layout.devices]
  const joins: Join[] = []
  for (let pass = 0; pass < 16; pass++) {
    const bounds = out.map(partBounds)
    const n = out.length
    const parent = Array.from({ length: n + 1 }, (_, i) => i)
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
    for (let i = 0; i < n; i++) {
      if (fixed.some((f) => touches(bounds[i], f))) parent[find(i)] = find(n)
      for (let j = i + 1; j < n; j++) if (touches(bounds[i], bounds[j])) parent[find(i)] = find(j)
    }
    const root = find(n)
    const clusters = new Map<number, number[]>()
    for (let i = 0; i < n; i++) if (find(i) !== root) clusters.set(find(i), [...(clusters.get(find(i)) ?? []), i])
    if (!clusters.size) break
    const anchors = [...fixed, ...bounds.filter((_, j) => find(j) === root)]
    let best: { members: number[]; delta: Vec3; dist: number } | null = null
    for (const members of clusters.values()) {
      for (const i of members) for (const a of anchors) {
        const b = bounds[i]
        // Signed move that brings b into contact with a, overlapping by 0.5 mm.
        const delta = [0, 1, 2].map((k) => (b.min[k] > a.max[k] ? a.max[k] - b.min[k] - 0.5 : a.min[k] > b.max[k] ? a.min[k] - b.max[k] + 0.5 : 0)) as Vec3
        const dist = Math.hypot(...delta)
        if (!best || dist < best.dist) best = { members, delta, dist }
      }
    }
    if (!best || best.dist > MAX_JOIN_MM) break
    for (const i of best.members) for (let k = 0; k < 3; k++) out[i].pos[k] = Math.round((out[i].pos[k] + best.delta[k]) * 10) / 10
    joins.push({
      groups: [...new Set(best.members.map((i) => out[i].group))],
      labels: best.members.slice(0, 3).map((i) => out[i].label ?? out[i].shape),
      delta: best.delta.map((v) => Math.round(v * 10) / 10) as Vec3,
    })
  }
  return { parts: out, joins }
}

// ---------------------------------------------------------------- offline swarm

const round1 = (v: number) => Math.round(v * 10) / 10
const v3 = (x: number, y: number, z: number): Vec3 => [round1(x), round1(y), round1(z)]

/** "Build a smart bird feeder that…" → "Smart bird feeder". */
export function productName(prompt: string): string {
  const core = prompt
    .replace(/^\s*(please\s+)?(build|design|make|create|generate|model|draw)\s+(me\s+)?(an?|the)?\s*/i, '')
    .split(/\s+(?:with|that|which|for|using|to|so|and)\s+|[,.;:!?]/i)[0]
    .trim().split(/\s+/).slice(0, 5).join(' ')
  return core ? core[0].toUpperCase() + core.slice(1) : 'Custom product'
}

const EXTRAS: { id: string; name: string; re: RegExp; brief: string }[] = [
  { id: 'display-bezel', name: 'Display bezel', re: /\b(display|screen|oled|e-?paper|e-?ink|monitor|readout|lcd)\b/i, brief: 'Framed window on the front face for the display, with two buttons below it.' },
  { id: 'spout', name: 'Spout and tray', re: /\b(pump|water|spray|dispens\w*|feeder|pour|nozzle|plant|garden|hydro\w*|drink|cocktail|soap|irrigat\w*|seed)\b/i, brief: 'Delivery tube rising from the body and turning out over a catch tray at the front.' },
  { id: 'cooling', name: 'Cooling fan', re: /\b(fan|cool\w*|air|heat\w*|vent\w*|purif\w*|blow\w*|exhaust)\b/i, brief: 'Round fan grille with a spinning rotor on the right side wall.' },
  { id: 'mast', name: 'Sensor mast', re: /\b(arm|crane|tower|mast|pole|antenna|periscope|camera|tripod|mount|weather|wind|solar)\b/i, brief: 'Upright pole at the back with a pivot joint and a sensor head on top.' },
  { id: 'handle', name: 'Carry handle', re: /\b(portable|handheld|carry|tool|travel|lunch|case|bag|field)\b/i, brief: 'Two posts on the lid joined by a rubber grip.' },
  { id: 'wheels', name: 'Wheels', re: /\b(wheels?|cart|trolley|mobile|rolling|caster)\b/i, brief: 'Four rubber wheels on metal hubs and two axles under the base.' },
]

/** Deterministic architect: a base, walls and a lid around the electronics, plus features the brief names. */
export function offlinePlan(prompt: string, layout: SwarmLayout): SwarmPlan {
  const all = [layout.pcb, ...layout.devices]
  const reachX = Math.max(...all.flatMap((b) => [Math.abs(b.min[0]), Math.abs(b.max[0])]))
  const reachZ = Math.max(...all.flatMap((b) => [Math.abs(b.min[2]), Math.abs(b.max[2])]))
  const W = Math.max(90, Math.ceil(reachX * 2 + 24))
  const D = Math.max(80, Math.ceil(reachZ * 2 + 24))
  const H = Math.max(48, Math.ceil(Math.max(...all.map((b) => b.max[1])) + 14))
  const floor = Math.min(0, ...layout.devices.map((d) => d.min[1])) - 10
  const subs: Subassembly[] = [
    { id: 'base', name: 'Base', brief: 'Plinth under the electronics with four rubber feet.', center: v3(0, floor + 5, 0), size: v3(W + 12, 10, D + 12) },
    { id: 'shell', name: 'Shell', brief: 'Four side walls with corner posts and vent slots, open at the top over the PCB.', center: v3(0, (floor + 10 + H) / 2, 0), size: v3(W, H - floor - 10, D) },
    { id: 'lid', name: 'Lid', brief: 'Clear lid in a metal frame with a hinge at the back.', center: v3(0, H + 3, 0), size: v3(W, 6, D) },
  ]
  const boxes: Record<string, [Vec3, Vec3]> = {
    'display-bezel': [v3(0, (floor + 10 + H) / 2, D / 2 + 4), v3(W * 0.7, (H - floor - 10) * 0.6, 8)],
    spout: [v3(0, (floor + H) / 2 + 20, D / 2 + 30), v3(60, H - floor + 40, 60)],
    cooling: [v3(W / 2 + 6, (floor + 10 + H) / 2, 0), v3(12, Math.min(90, (H - floor) * 0.8), Math.min(90, D * 0.8))],
    mast: [v3(0, H + 83, -D / 2 + 18), v3(40, 160, 40)],
    handle: [v3(0, H + 27, 0), v3(Math.min(140, W * 0.6), 48, 22)],
    wheels: [v3(0, floor + 4, 0), v3(W + 44, 52, D * 0.86)],
  }
  for (const e of EXTRAS) {
    if (subs.length >= 6 || !e.re.test(prompt)) continue
    const [center, size] = boxes[e.id]
    subs.push({ id: e.id, name: e.name, brief: e.brief, center, size })
  }
  return {
    name: productName(prompt),
    summary: 'Enclosure built around the PCB and catalog devices, with the features the brief names.',
    style: 'Dark plastic shell, metal hardware, clear lid',
    envelope: v3(W + 12, H - floor + 6, D + 12),
    subassemblies: subs,
  }
}

type Kind = 'base' | 'shell' | 'lid' | 'handle' | 'wheels' | 'mast' | 'spout' | 'cooling' | 'bezel' | 'generic'
const KINDS: [RegExp, Kind][] = [
  [/base|plinth|foot|feet|floor|pedestal/i, 'base'],
  [/shell|wall|body|housing|enclosure|case|frame|chassis/i, 'shell'],
  [/lid|cover|top|canopy|roof/i, 'lid'],
  [/handle|grip/i, 'handle'],
  [/wheel|track|caster/i, 'wheels'],
  [/mast|arm|pole|boom|stand|tower|antenna/i, 'mast'],
  [/spout|nozzle|tube|pump|tank|tray/i, 'spout'],
  [/fan|vent|grille|cool/i, 'cooling'],
  [/bezel|display|screen|panel|window/i, 'bezel'],
]

/** Deterministic builder for one subassembly. Also stands in when a builder agent fails. */
export function offlineBuild(sa: Subassembly): SwarmPart[] {
  const kind = KINDS.find(([re]) => re.test(`${sa.id} ${sa.name}`))?.[1] ?? 'generic'
  const [cx, cy, cz] = sa.center
  const [W, H, D] = sa.size
  const x0 = cx - W / 2, x1 = cx + W / 2, y0 = cy - H / 2, y1 = cy + H / 2, z0 = cz - D / 2, z1 = cz + D / 2
  const g = sa.id
  const out: SwarmPart[] = []
  const add = (p: Omit<SwarmPart, 'group'>) => out.push({ group: g, ...p, size: p.size.map(round1) as Vec3, pos: p.pos.map(round1) as Vec3 })
  const corners = (inset: number) => [[-1, -1], [-1, 1], [1, -1], [1, 1]].map(([sx, sz]) => [cx + sx * (W / 2 - inset), cz + sz * (D / 2 - inset)])
  switch (kind) {
    case 'base':
      add({ label: 'Plinth', shape: 'box', size: [W, H * 0.7, D], pos: [cx, y1 - H * 0.35, cz], mat: 'plastic' })
      for (const [x, z] of corners(Math.min(W, D) * 0.12)) add({ label: 'Foot', shape: 'cyl', size: [Math.min(8, W / 10), H * 0.3, 0], pos: [x, y0 + H * 0.15, z], mat: 'rubber' })
      break
    case 'shell': {
      const t = 2.4
      add({ label: 'Front wall', shape: 'box', size: [W, H, t], pos: [cx, cy, z1 - t / 2], mat: 'plastic' })
      add({ label: 'Back wall', shape: 'box', size: [W, H, t], pos: [cx, cy, z0 + t / 2], mat: 'plastic' })
      add({ label: 'Left wall', shape: 'box', size: [t, H, D - 2 * t], pos: [x0 + t / 2, cy, cz], mat: 'plastic' })
      add({ label: 'Right wall', shape: 'box', size: [t, H, D - 2 * t], pos: [x1 - t / 2, cy, cz], mat: 'plastic' })
      for (const [x, z] of corners(5)) add({ label: 'Corner post', shape: 'cyl', size: [3, H, 0], pos: [x, cy, z], mat: 'metal' })
      for (let i = 0; i < 4; i++) add({ label: 'Vent slot', shape: 'box', size: [0.8, H * 0.35, 4], pos: [x0 - 0.2, cy, cz - D * 0.24 + i * D * 0.16], mat: 'rubber' })
      break
    }
    case 'lid':
      add({ label: 'Clear panel', shape: 'box', size: [W - 4, 2, D - 4], pos: [cx, y0 + 1, cz], mat: 'clear' })
      add({ label: 'Frame front', shape: 'box', size: [W, 3, 4], pos: [cx, y0 + 1.5, z1 - 2], mat: 'metal' })
      add({ label: 'Frame back', shape: 'box', size: [W, 3, 4], pos: [cx, y0 + 1.5, z0 + 2], mat: 'metal' })
      add({ label: 'Frame left', shape: 'box', size: [4, 3, D - 8], pos: [x0 + 2, y0 + 1.5, cz], mat: 'metal' })
      add({ label: 'Frame right', shape: 'box', size: [4, 3, D - 8], pos: [x1 - 2, y0 + 1.5, cz], mat: 'metal' })
      for (const sx of [-1, 1]) add({ label: 'Hinge', shape: 'cyl', size: [2.4, 14, 0], pos: [cx + sx * W * 0.3, y0 + 4, z0 + 2], rot: [0, 0, 90], mat: 'metal' })
      break
    case 'handle':
      for (const sx of [-1, 1]) add({ label: 'Handle post', shape: 'box', size: [10, H - 8, 10], pos: [cx + sx * (W / 2 - 5), y0 + (H - 8) / 2, cz], mat: 'metal' })
      add({ label: 'Grip', shape: 'cyl', size: [Math.min(8, D / 2.5), W, 0], pos: [cx, y1 - 7, cz], rot: [0, 0, 90], mat: 'rubber' })
      break
    case 'wheels': {
      const r = Math.min(H / 2, 26)
      for (const [x, z] of corners(0)) {
        const sx = Math.sign(x - cx)
        add({ label: 'Wheel', shape: 'cyl', size: [r, 12, 0], pos: [cx + sx * (W / 2 - 6), y0 + r, z - Math.sign(z - cz) * r], rot: [0, 0, 90], mat: 'rubber', spin: true })
        add({ label: 'Hub', shape: 'cyl', size: [r * 0.45, 13, 0], pos: [cx + sx * (W / 2 - 6), y0 + r, z - Math.sign(z - cz) * r], rot: [0, 0, 90], mat: 'metal' })
      }
      for (const sz of [-1, 1]) add({ label: 'Axle', shape: 'cyl', size: [3, W - 12, 0], pos: [cx, y0 + r, cz + sz * (D / 2 - r)], rot: [0, 0, 90], mat: 'metal' })
      break
    }
    case 'mast':
      add({ label: 'Pole', shape: 'cyl', size: [Math.min(6, W / 5), H * 0.78, 0], pos: [cx, y0 + H * 0.39, cz], mat: 'metal' })
      add({ label: 'Pivot', shape: 'sphere', size: [Math.min(9, W / 3), 0, 0], pos: [cx, y0 + H * 0.8, cz], mat: 'metal' })
      add({ label: 'Sensor head', shape: 'box', size: [W * 0.9, H * 0.14, D * 0.9], pos: [cx, y1 - H * 0.08, cz], mat: 'plastic' })
      add({ label: 'Lens', shape: 'cyl', size: [Math.min(6, W / 5), 3, 0], pos: [cx, y1 - H * 0.08, cz + D * 0.45], rot: [90, 0, 0], mat: 'clear' })
      break
    case 'spout': {
      const tube = Math.min(5, W / 10)
      add({ label: 'Catch tray', shape: 'box', size: [W, 6, D * 0.9], pos: [cx, y0 + 3, cz + D * 0.05], mat: 'metal' })
      add({ label: 'Riser', shape: 'cyl', size: [tube, H * 0.8, 0], pos: [cx, y0 + 6 + H * 0.4, z0 + tube + 1], mat: 'metal' })
      add({ label: 'Outlet arm', shape: 'cyl', size: [tube, D * 0.6, 0], pos: [cx, y0 + 6 + H * 0.8, z0 + tube + D * 0.3], rot: [90, 0, 0], mat: 'metal' })
      add({ label: 'Nozzle', shape: 'cyl', size: [tube * 1.4, 10, 0], pos: [cx, y0 + H * 0.8, z0 + tube + D * 0.6], mat: 'plastic' })
      break
    }
    case 'cooling': {
      const r = Math.min(H, D) / 2 - 4
      add({ label: 'Fan shroud', shape: 'ring', size: [r, 3, 0], pos: [cx, cy, cz], rot: [0, 90, 0], mat: 'plastic' })
      add({ label: 'Rotor', shape: 'cyl', size: [r - 4, 2, 0], pos: [cx, cy, cz], rot: [0, 0, 90], mat: 'carbon', spin: true })
      add({ label: 'Hub', shape: 'cyl', size: [r * 0.25, W, 0], pos: [cx, cy, cz], rot: [0, 0, 90], mat: 'metal' })
      for (const s of [-1, 1]) add({ label: 'Grille bar', shape: 'box', size: [2, 2, r * 2], pos: [x1 - 1, cy + s * r * 0.4, cz], mat: 'metal' })
      break
    }
    case 'bezel':
      add({ label: 'Bezel', shape: 'box', size: [W, H, D * 0.5], pos: [cx, cy, cz - D * 0.25], mat: 'plastic' })
      add({ label: 'Window', shape: 'box', size: [W * 0.8, H * 0.55, 1], pos: [cx, cy + H * 0.12, cz + 0.5], mat: 'clear' })
      for (const sx of [-1, 1]) add({ label: 'Button', shape: 'cyl', size: [Math.min(4, W / 12), D * 0.5, 0], pos: [cx + sx * W * 0.2, cy - H * 0.32, cz + D * 0.25], rot: [90, 0, 0], mat: 'rubber' })
      break
    default:
      add({ label: sa.name, shape: 'box', size: [W * 0.9, H * 0.9, D * 0.9], pos: [cx, cy, cz], mat: 'plastic' })
      for (const [x, z] of corners(Math.min(W, D) * 0.08)) add({ label: 'Post', shape: 'cyl', size: [Math.min(3, W / 10), H, 0], pos: [x, cy, z], mat: 'metal' })
  }
  return out
}
