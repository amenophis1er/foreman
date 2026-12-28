/**
 * Does a server accept Claude's own API format?
 *
 * The Claude agent talks to a custom endpoint directly, with nothing in
 * between to translate, so a server that only speaks OpenAI's format cannot
 * be used. That is asked before a run starts and by the connection check, so
 * it is said as a sentence rather than as the agent's first failed call.
 *
 * The question costs nothing: an empty request to `/v1/messages`. A server
 * that has it complains about what is missing; one that does not has no such
 * page. A complaint that is not in Claude's own words is compared with what
 * the server says to a page nobody has, since some complain about everything.
 */
export interface FormatProblem {
  state: 'unsupported' | 'no-key' | 'unreachable';
  detail: string;
}

/** Usable servers, until when: a chat asks on every message. Failures are asked again. */
const usable = new Map<string, number>();
const USABLE_MS = 10 * 60_000;

/** Why the Claude agent cannot talk to this server, or null. Never throws. */
export async function claudeFormatProblem(
  baseUrl: string, apiKey: string | undefined, { timeoutMs = 10_000, fresh = false } = {},
): Promise<FormatProblem | null> {
  const known = `${baseUrl}\n${apiKey ?? ''}`;
  if (!fresh && (usable.get(known) ?? 0) > Date.now()) return null;
  usable.delete(known);

  const host = URL.canParse(baseUrl) ? new URL(baseUrl).host : baseUrl;
  const signal = AbortSignal.timeout(timeoutMs);
  const ask = async (page: string) => {
    const res = await fetch(`${baseUrl}/v1/${page}`, {
      method: 'POST',
      // The key must not follow a redirect to another host.
      redirect: 'manual',
      signal,
      headers: {
        'content-type': 'application/json', 'anthropic-version': '2023-06-01',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: '{}',
    });
    return { status: res.status, body: await res.json().catch(() => null) as { type?: unknown } | null };
  };
  let status: number;
  let accepts: boolean;
  try {
    const answer = await ask('messages');
    status = answer.status;
    accepts = status >= 400 && (answer.body?.type === 'error'
      || ((status === 400 || status === 422) && answer.body !== null && (await ask('foreman-no-such-page')).status !== status));
  } catch {
    return { state: 'unreachable', detail: `cannot reach ${host}` };
  }

  if (status === 401 || status === 403) return { state: 'no-key', detail: `${host} refused the key` };
  if (status >= 500 || status === 429) return { state: 'unreachable', detail: `${host} answered ${status} — try again` };
  if (accepts) {
    usable.set(known, Date.now() + USABLE_MS);
    return null;
  }
  return {
    state: 'unsupported',
    detail: `${host} does not accept Claude's API format (no /v1/messages), so agents cannot run on it. `
      + 'Update the server if it is an old Ollama, vLLM or LM Studio; otherwise use the model through OpenRouter',
  };
}
