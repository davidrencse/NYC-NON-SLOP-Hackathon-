// Santai AI: the hosted model broker, or the author's own Anthropic key, picked in the
// deployment panel ("App AI model"). The swarm uses this when no Gemini key is configured.
// Server-only: the broker token and any provider key never reach the browser.
import Anthropic from '@anthropic-ai/sdk'

const BROKER = process.env.SANTAI_AI_BASE_URL
const TOKEN = process.env.SANTAI_AI_TOKEN // identifies this app; not a provider key
const broker = new Anthropic({ baseURL: BROKER, apiKey: TOKEN ?? 'unset' })
// A real provider id, billed to the author when they switch to their own key.
const OWN_KEY_MODEL = 'claude-haiku-5-5'
const OWN_KEY_LABEL = 'Claude Haiku 5.5'

export class AiUnavailable extends Error {}
export type Turn = { role: 'user' | 'assistant'; content: string }
export interface Completion { text: string; inputTokens?: number; outputTokens?: number; stopReason?: string | null }

/** True when the hosted broker is wired into this process (preview or deployment). */
export const santaiConfigured = () => Boolean(BROKER && TOKEN)

let path: { provider: 'santai' | 'own_key'; at: number } = { provider: 'santai', at: 0 }
async function currentProvider() {
  if (Date.now() - path.at < 5_000) return path.provider
  try {
    const res = await fetch(`${BROKER}/provider`, { headers: { 'x-api-key': TOKEN ?? '' } })
    if (res.ok) path = { provider: ((await res.json()) as { provider: 'santai' | 'own_key' }).provider, at: Date.now() }
  } catch { /* keep the last answer */ }
  return path.provider
}

export async function complete(system: string, messages: Turn[], opts: { maxTokens?: number; signal?: AbortSignal; think?: boolean } = {}): Promise<Completion> {
  // The broker caps max_tokens at 2048, and extended thinking spends that same budget:
  // structured answers (the swarm's JSON) turn it off so the whole budget goes to the reply.
  const max_tokens = Math.min(2048, opts.maxTokens ?? 1024)
  const thinking = opts.think ? undefined : ({ type: 'disabled' } as const)
  let msg: Anthropic.Message
  if ((await currentProvider()) === 'own_key') {
    const key = process.env.ANTHROPIC_API_KEY
    // Never fall back to the broker here: that would bill the owner for a path they switched off.
    if (!key) throw new AiUnavailable("The app is set to your own API key, but ANTHROPIC_API_KEY isn't set (in the preview it also needs the secret's 'Use in the preview too' switch).")
    msg = await new Anthropic({ apiKey: key }).messages.create({ model: OWN_KEY_MODEL, max_tokens, system, messages, ...(thinking ? { thinking } : {}) }, { signal: opts.signal })
  } else {
    msg = await broker.messages.create({ model: 'anthropic-claude-bedrock-haiku5.5', max_tokens, system, messages, ...(thinking ? { thinking } : {}) }, { signal: opts.signal })
  }
  return {
    text: msg.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
    inputTokens: msg.usage?.input_tokens,
    outputTokens: msg.usage?.output_tokens,
    stopReason: msg.stop_reason,
  }
}

export type ModelName = { label: string; identity: string | null }
// The model the app runs on right now, or null if unknown. Own key never asks /model:
// that route applies Santai AI's off switch and budgets, which don't govern the author's key.
export async function currentModelName(): Promise<ModelName | null> {
  if ((await currentProvider()) === 'own_key') return { label: OWN_KEY_LABEL, identity: null }
  try {
    const res = await fetch(`${BROKER}/model`, { headers: { 'x-api-key': TOKEN ?? '' } })
    if (res.ok) {
      const { label, identity } = (await res.json()) as ModelName
      return { label, identity }
    }
  } catch { /* unknown */ }
  return null
}

/** 401/402/403 from the broker, or a missing own key: the author's to fix, never retried. */
export function aiRefused(err: unknown): boolean {
  return err instanceof AiUnavailable || (err instanceof Anthropic.APIError && (err.status === 401 || err.status === 402 || err.status === 403))
}
