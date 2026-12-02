// Left panel at system scale: the chassis swarm at work (architect, parallel builders,
// integrator, fit inspector, critic, repairs) next to the existing assembly list.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Check, Circle, CircleX, Loader2, Play, RotateCcw, Sparkles, Square, Workflow } from 'lucide-react'
import { startSwarm, stopSwarm, type SwarmAgent, type SwarmRun } from '@/ai/swarm'
import type { AgentRole } from '@/ai/swarmTypes'
import { hasProceduralBody } from '@/data/system'
import { setStudio, useStudio } from '@/state/studio'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { SystemLibrary } from '@/components/SystemPanels'
import { cn } from '@/lib/utils'

const ease = [0.16, 1, 0.3, 1] as const

/** Briefs with no hand-built body, so each one is designed by the swarm. */
const SWARM_EXAMPLES = [
  'A smart bird feeder that photographs visiting birds',
  'A hydroponic tower garden with a water pump and grow lights',
  'An automatic cocktail mixer with four bottle pumps and a touch button',
  'A desktop air quality monitor with a CO2 sensor and an e-paper display',
]

const ENGINE: Record<string, string> = { gemini: 'Gemini', santai: 'Santai AI', offline: 'Offline' }
const ROLE_ORDER: AgentRole[] = ['architect', 'builder', 'integrator', 'inspector', 'critic']

export function SystemSidebar() {
  const tab = useStudio((s) => s.sidebarTab)
  return (
    <aside className="flex w-72 shrink-0 flex-col border-r border-border max-lg:hidden" aria-label="Swarm and assembly">
      <Tabs value={tab} onValueChange={(v) => setStudio({ sidebarTab: v as 'swarm' | 'assembly' })} className="border-b border-border px-3 py-2">
        <TabsList className="grid w-full grid-cols-2">
          <TabsTrigger value="swarm"><Workflow className="mr-1.5 size-3.5" /> Swarm</TabsTrigger>
          <TabsTrigger value="assembly">Assembly</TabsTrigger>
        </TabsList>
      </Tabs>
      {tab === 'swarm' ? <SwarmPanel /> : <SystemLibrary embedded />}
    </aside>
  )
}

function useElapsed(run: SwarmRun | null) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (run?.status !== 'running') return
    const id = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(id)
  }, [run?.status])
  if (!run) return 0
  return run.ms ?? Math.max(0, now - run.startedAt)
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`

export function SwarmPanel() {
  const run = useStudio((s) => s.swarm)
  const brief = useStudio((s) => s.brief)
  const elapsed = useElapsed(run)
  if (!run) return <SwarmIntro brief={brief} />

  const builders = run.agents.filter((a) => a.role === 'builder')
  const done = builders.filter((a) => a.status === 'done' || a.status === 'failed').length
  const order = new Map(run.plan?.subassemblies.map((s, i) => [`build:${s.id}`, i]) ?? [])
  const sorted = [...run.agents].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  const solids = Object.values(run.parts).reduce((n, p) => n + p.length, 0)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-border px-3 py-3">
        <div className="flex items-center justify-between gap-2">
          <span className="label-mono">Chassis swarm</span>
          <span className="label-mono truncate !text-[9.5px]" title={run.model ?? undefined}>
            {run.engine ? `${ENGINE[run.engine]}${run.model ? ` · ${run.model}` : ''}` : 'Connecting…'}
          </span>
        </div>
        <div>
          <div className="truncate text-sm font-semibold tracking-tight">{run.plan?.name ?? 'Planning…'}</div>
          <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-muted-foreground">{run.plan?.summary || run.prompt}</p>
        </div>
        <div className="grid grid-cols-3 gap-px overflow-hidden rounded-md border border-border bg-border text-[11px]">
          {[
            ['Agents', builders.length ? `${done}/${builders.length} built` : '—'],
            ['Solids', String(solids)],
            ['Time', secs(elapsed)],
          ].map(([k, v]) => (
            <div key={k} className="bg-card px-2 py-1.5">
              <div className="label-mono !text-[9px]">{k}</div>
              <div className="tabular mt-0.5 truncate">{v}</div>
            </div>
          ))}
        </div>
        {run.note && <p className="text-[11px] text-muted-foreground">{run.note}</p>}
      </div>

      <ol className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 py-2" aria-label="Agents" aria-live="polite">
        <AnimatePresence initial={false}>
          {sorted.map((a) => (
            <motion.li key={a.id} layout="position" initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.3, ease }}>
              <AgentRow agent={a} index={order.get(a.id)} />
            </motion.li>
          ))}
        </AnimatePresence>
        {run.status === 'running' && !run.agents.length && (
          <li className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Starting the swarm…</li>
        )}
      </ol>

      <SwarmVerdict run={run} />

      <div className="flex gap-1.5 border-t border-border p-3">
        {run.status === 'running' ? (
          <Button size="sm" variant="secondary" className="flex-1" onClick={stopSwarm}><Square className="size-3" /> Stop</Button>
        ) : (
          <>
            <Button size="sm" className="flex-1" onClick={() => void startSwarm(run.prompt)}><RotateCcw className="size-3.5" /> Run again</Button>
            <Button size="sm" variant="secondary" onClick={() => void startSwarm(run.prompt, { engine: 'offline' })} title="Deterministic agents, no AI model">Offline</Button>
          </>
        )}
      </div>
    </div>
  )
}

function StatusIcon({ agent }: { agent: SwarmAgent }) {
  if (agent.status === 'running') return <Loader2 className="size-3.5 animate-spin text-foreground" aria-label="Working" />
  if (agent.status === 'done') return <Check className="size-3.5 text-foreground" aria-label="Done" />
  if (agent.status === 'failed') return <AlertTriangle className="size-3.5 text-amber-300" aria-label={agent.fallback ? 'Fell back' : 'Failed'} />
  return <Circle className="size-3 text-faint" aria-label="Queued" />
}

function AgentRow({ agent, index }: { agent: SwarmAgent; index?: number }) {
  const hover = useStudio((s) => s.swarmHover)
  const group = agent.role === 'builder' ? agent.id.slice('build:'.length) : null
  const tag = agent.role === 'builder' && index !== undefined ? String(index + 1).padStart(2, '0') : agent.role === 'architect' ? 'AR' : agent.role === 'integrator' ? 'IN' : agent.role === 'inspector' ? 'FI' : 'CR'
  const meta = [agent.ms ? secs(agent.ms) : null, agent.tokens ? `${agent.tokens.toLocaleString()} tok` : null, agent.role === 'integrator' || agent.role === 'inspector' ? 'deterministic' : null].filter(Boolean).join(' · ')
  return (
    <div
      onMouseEnter={() => group && setStudio({ swarmHover: group })}
      onMouseLeave={() => group && setStudio({ swarmHover: null })}
      className={cn('flex gap-2.5 rounded-md px-2 py-1.5 transition-colors', group && 'cursor-default hover:bg-accent/60', group && hover === group && 'bg-accent')}
    >
      <span className={cn('mt-0.5 h-4 shrink-0 rounded-[1px] px-1 font-mono text-[9.5px] font-bold leading-4', agent.status === 'running' ? 'bg-foreground text-background' : 'bg-secondary text-muted-foreground')}>{tag}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{agent.name}</span>
          {agent.round > 0 && agent.role === 'builder' && <span className="label-mono shrink-0 !text-[9px]">R{agent.round}</span>}
          <span className="ml-auto shrink-0"><StatusIcon agent={agent} /></span>
        </div>
        {agent.message && <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted-foreground">{agent.message}</p>}
        {meta && <p className="mt-0.5 font-mono text-[10px] text-faint">{meta}</p>}
      </div>
    </div>
  )
}

function SwarmVerdict({ run }: { run: SwarmRun }) {
  const i = run.inspection
  if (!i && !run.error) return null
  const repaired = run.firstScore !== null && i && i.round > 0 && run.firstScore !== i.score
  return (
    <div className="space-y-2 border-t border-border px-3 py-3">
      {i && (
        <>
          <div className="flex items-baseline justify-between">
            <span className="label-mono">Fit score</span>
            <span className="font-mono text-sm tabular">
              {repaired && <span className="text-muted-foreground">{run.firstScore} → </span>}{i.score}<span className="text-muted-foreground">/100</span>
            </span>
          </div>
          <div className="h-1 overflow-hidden rounded-full bg-secondary">
            <motion.div className="h-full bg-foreground" initial={{ width: 0 }} animate={{ width: `${i.score}%` }} transition={{ duration: 0.7, ease }} />
          </div>
          {i.findings.length > 0 && (
            <ul className="max-h-24 space-y-1 overflow-y-auto">
              {i.findings.map((f, k) => (
                <li key={k} className="flex gap-1.5 text-[11px] leading-snug" onMouseEnter={() => f.group && setStudio({ swarmHover: f.group })} onMouseLeave={() => setStudio({ swarmHover: null })}>
                  {f.severity === 'error' ? <CircleX className="mt-px size-3 shrink-0 text-red-300" /> : <AlertTriangle className="mt-px size-3 shrink-0 text-amber-300" />}
                  <span className="text-muted-foreground"><span className="text-foreground">{f.group}</span> {f.message}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {run.critique && (
        <p className="text-[11px] leading-snug text-muted-foreground">
          <span className="text-foreground">Critic {run.critique.score}/100 · {run.critique.verdict}.</span> {run.critique.notes}
        </p>
      )}
      {run.error && <p role="alert" className="text-[11px] leading-snug text-red-300">{run.error}</p>}
    </div>
  )
}

function SwarmIntro({ brief }: { brief: string | null }) {
  const steps: [string, string][] = [
    ['AR', 'Architect splits the product into subassemblies, each with its own envelope'],
    ['01', 'Builders model every subassembly at the same time from solids'],
    ['IN', 'Integrator joins any piece that stopped short of its neighbour'],
    ['FI', 'Fit inspector checks joints, envelopes and PCB clearance'],
    ['CR', 'Critic reviews the whole model; builders repair what it flags'],
  ]
  const procedural = brief && hasProceduralBody(brief)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3">
      <div className="label-mono">Chassis swarm</div>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">A swarm of agents designs the chassis and 3D body for any product you describe, around its PCB and devices.</p>
      <ol className="mt-3 space-y-2">
        {steps.map(([tag, text]) => (
          <li key={tag} className="flex gap-2.5 text-[11.5px] leading-snug">
            <span className="mt-px h-4 shrink-0 rounded-[1px] bg-secondary px-1 font-mono text-[9.5px] font-bold leading-4 text-muted-foreground">{tag}</span>
            <span className="text-muted-foreground">{text}</span>
          </li>
        ))}
      </ol>
      {procedural ? (
        <div className="mt-4 rounded-md border border-border p-2.5">
          <p className="text-[11.5px] leading-snug text-muted-foreground">This product has a hand-built body. The swarm can design one instead.</p>
          <Button size="sm" className="mt-2 w-full" onClick={() => void startSwarm(brief)}><Play className="size-3" /> Design with the swarm</Button>
        </div>
      ) : (
        <>
          <div className="label-mono mt-5">Try a brief</div>
          <div className="mt-2 space-y-1">
            {SWARM_EXAMPLES.map((b) => (
              <button
                key={b}
                onClick={() => setStudio({ pendingPrompt: b })}
                className="flex w-full items-start gap-2 rounded-md border border-border px-2.5 py-2 text-left text-[11.5px] leading-snug text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
              >
                <Sparkles className="mt-0.5 size-3 shrink-0" /> {b}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/** Compact status for narrow screens, where the side panel is hidden. */
export function SwarmChip() {
  const run = useStudio((s) => s.swarm)
  if (!run) return null
  const builders = run.agents.filter((a) => a.role === 'builder')
  const done = builders.filter((a) => a.status === 'done' || a.status === 'failed').length
  const label = run.status === 'running'
    ? run.plan ? `Swarm · ${done}/${builders.length} pieces built` : 'Swarm · architect planning'
    : run.status === 'done' ? `Swarm · ${run.plan?.name ?? 'model'} · fit ${run.inspection?.score ?? '—'}/100` : `Swarm · ${run.error ?? 'failed'}`
  return (
    <div className="absolute bottom-20 left-4 z-10 flex max-w-[calc(100%-32px)] items-center gap-2 rounded-lg border border-border bg-background/85 px-3 py-2 font-mono text-[11px] backdrop-blur-md lg:hidden" role="status">
      {run.status === 'running' ? <Loader2 className="size-3.5 shrink-0 animate-spin" /> : run.status === 'done' ? <Check className="size-3.5 shrink-0" /> : <AlertTriangle className="size-3.5 shrink-0 text-amber-300" />}
      <span className="truncate">{label}</span>
    </div>
  )
}
