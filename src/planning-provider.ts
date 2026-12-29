import type { ProviderRef } from './types.js';
import type { ForemanEvent } from './types.js';

export interface PlanningModel { id: string; providerId?: string }

/** A role override travels with its model. Without one, respect the project's
 * provider and replace stale models from another provider after a switch. */
export function planningChoice(own: ProviderRef, requested: string | undefined, role: string | undefined,
  models: PlanningModel[], fallback: string): { provider: ProviderRef; model: string } {
  let provider = own;
  if (role === 'codex-local') provider = { kind: 'codex', id: role };
  else if (role === 'anthropic' && own.kind !== 'claude-code' && own.kind !== 'anthropic-api') provider = { kind: 'claude-code' };
  // The server resolves the local Ollama URL before calling this function.
  const wanted = requested?.trim();
  const matches = (m: PlanningModel) => provider.kind === 'codex'
    ? m.providerId === 'codex-local' || m.providerId === provider.id
    : provider.kind === 'openai-compatible'
      ? m.providerId === provider.id
      : !m.providerId || m.providerId.startsWith('claude:');
  const available = models.filter(matches);
  const pinned = 'model' in provider ? provider.model : undefined;
  const model = pinned || (wanted && available.some(m => m.id === wanted) ? wanted : undefined)
    || ((provider.kind === 'claude-code' || provider.kind === 'anthropic-api') ? fallback : undefined)
    || available[0]?.id || (provider.kind === 'claude-code' || provider.kind === 'anthropic-api' ? fallback : wanted);
  if (!model) throw new Error('No model is available for this provider. Choose a model in Settings → Provider or Models.');
  return { provider, model };
}

export function planningError(error: string, provider: ProviderRef): string {
  if (!/not logged in|please run \/login/i.test(error)) return error;
  if (provider.kind === 'claude-code') return 'Claude Code could not use its login. Run claude in a terminal and sign in with /login for the selected profile, or choose another provider in Settings → Provider.';
  return `${provider.kind === 'codex' ? 'Codex' : 'The selected provider'} could not authenticate through Foreman’s agent runtime. This is not a request to log in to Claude. Check the selected provider’s credentials in Settings → Provider. Details: ${error}`;
}

/** Carry conversation text across provider profiles without trying to resume
 * a session that lives in the previous profile. Never carry tool permissions. */
export function planningHistory(events: ForemanEvent[]): string {
  const lines: string[] = [];
  for (const event of events) {
    const data = event.data as { text?: string; msg?: { type?: string; message?: { content?: Array<{ type?: string; text?: string }> } } };
    if (event.event === 'chat_message' && typeof data.text === 'string') lines.push(`User: ${data.text}`);
    if (event.event === 'message' && data.msg?.type === 'assistant') {
      const text = data.msg.message?.content?.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');
      if (text && !/not logged in|please run \/login/i.test(text)) lines.push(`Assistant: ${text}`);
    }
  }
  return lines.join('\n\n').slice(-24000);
}
