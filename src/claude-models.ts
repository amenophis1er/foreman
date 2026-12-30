import os from 'node:os';
import { query, type ModelInfo, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ANTHROPIC_MODELS, type CatalogModel } from './anthropic-models.js';
import { queryEnv, type AgentEnv } from './provider.js';

/**
 * The Claude models Claude Code offers, asked of Claude Code.
 *
 * `opus` is whichever Opus the installed Claude Code points it at, so only
 * Claude Code can say that it is Opus 5.6. It answers from its start-up, before
 * any message: no model is called and nothing is spent.
 */
export interface ClaudeModel extends CatalogModel {
  /** An earlier version, kept by its exact id. The aliases are the current ones. */
  older?: true;
}

const TTL_MS = 60 * 60_000;
const RETRY_MS = 60_000;
/** How long a list waits for the first answer before showing the names it knows. */
const WAIT_MS = 3_000;
const LIMIT_MS = 15_000;

/** Claude Code's rows as Foreman's: the family's cost and note, the exact version in the name. */
export function catalogOf(rows: Array<Pick<ModelInfo, 'value' | 'resolvedModel' | 'displayName' | 'description'>>): ClaudeModel[] {
  const out: ClaudeModel[] = [];
  for (const known of ANTHROPIC_MODELS) {
    const row = rows.find((r) => r.value === known.id);
    if (row) out.push({ ...known, label: row.displayName || known.label, model: row.resolvedModel ?? known.model });
  }
  for (const row of rows) {
    // Only exact ids: "default" is one of the rows above under another name.
    if (!/^claude-/i.test(row.value) || out.some((m) => m.id === row.value)) continue;
    const family = ANTHROPIC_MODELS.find((m) => row.value.toLowerCase().includes(m.id));
    out.push({
      id: row.value, label: row.displayName || row.value, model: row.resolvedModel ?? row.value,
      cost: family?.cost ?? 2, note: 'An earlier version.', older: true,
    });
  }
  return out;
}

async function ask(env: AgentEnv): Promise<ClaudeModel[]> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), LIMIT_MS);
  async function* silent(): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }));
  }
  try {
    const q = query({
      prompt: silent(),
      options: {
        ...queryEnv(env), cwd: os.tmpdir(), abortController: stop, persistSession: false,
        tools: [], allowedTools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [],
        settings: { disableClaudeAiConnectors: true },
      },
    });
    const late = new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(new Error('Claude Code did not answer')), { once: true }));
    return catalogOf(await Promise.race([q.supportedModels(), late]));
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

interface Known { at: number; models: ClaudeModel[] | null; failedAt: number; asking: Promise<void> | null }
/** By executable: an older Claude Code points `opus` at an older Opus. '' is the bundled one. */
const known = new Map<string, Known>();

/**
 * The Claude models one Claude Code offers. Remembered for an hour and read
 * again behind the answer; where it cannot say, the families without a version.
 */
export async function claudeModels(env: () => Promise<AgentEnv>, executable = '', now = Date.now(), load = ask): Promise<ClaudeModel[]> {
  const k = known.get(executable) ?? { at: 0, models: null, failedAt: 0, asking: null };
  known.set(executable, k);
  if (now - k.at > TTL_MS && !k.asking && now - k.failedAt > RETRY_MS) {
    k.asking = env().then(load)
      .then((models) => { if (models.length) { k.models = models; k.at = Date.now(); } else k.failedAt = Date.now(); })
      .catch(() => { k.failedAt = Date.now(); })
      .finally(() => { k.asking = null; });
  }
  if (!k.models && k.asking) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([k.asking, new Promise((resolve) => { timer = setTimeout(resolve, WAIT_MS); })]);
    clearTimeout(timer);
  }
  return k.models ?? ANTHROPIC_MODELS;
}
