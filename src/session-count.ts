/**
 * What an agent used since it was started, from what the SDK says its session
 * used in all.
 *
 * Within one `query()` call the SDK's totals grow from result to result. Over
 * a resume it depends on the version of Claude Code: up to 2.1.274 a resumed
 * session began again at zero, 2.1.358 goes on from where it was (both seen in
 * recorded runs). Taken for the new start's own, the second kind charges
 * everything before the resume again.
 */
export interface SessionTotal {
  session: string;
  usage: Record<string, number>;
  usd: number;
  /** How many of those tokens belong to requests that were cut off; the session may have forgotten them. */
  open?: number;
}

/**
 * What a session has used in all, from an SDK result: every model's share,
 * with the calls that are never streamed, such as those of a subagent, where
 * `usage` is the last turn of the agent itself.
 */
export function sessionUsage(result: Record<string, unknown>): Record<string, number> {
  const all = Object.values((result.modelUsage ?? {}) as Record<string, Record<string, unknown>>);
  const raw = (result.usage ?? {}) as Record<string, unknown>;
  const sum = (k: string) => all.reduce((n, u) => n + num(u[k]), 0);
  return all.length ? {
    input_tokens: sum('inputTokens'), output_tokens: sum('outputTokens'),
    cache_read_input_tokens: sum('cacheReadInputTokens'), cache_creation_input_tokens: sum('cacheCreationInputTokens'),
  } : Object.fromEntries(KEYS.map((k) => [k, num(raw[k])]));
}

const KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const tokens = (u: Record<string, unknown>) => KEYS.reduce((n, k) => n + num(u[k]), 0);

/** Counts one `query()` call. `seen` is the session's total as last recorded; `record` gives the next one. */
export class SessionCount {
  private last?: SessionTotal;
  private before?: { usage: Record<string, number>; usd: number; open?: number };

  constructor(private resumed: string | undefined, private seen?: SessionTotal) {
    // A total of some other session says nothing about this one.
    this.last = resumed && seen?.session === resumed ? seen : undefined;
  }

  /** What was used since the call began, up to this result. */
  own(result: Record<string, unknown>): { usage: Record<string, number>; usd: number } {
    const usage = sessionUsage(result);
    const usd = num(result.total_cost_usd);
    // A start that failed before it asked anything says nothing about the session.
    if (!tokens(usage) && !usd) return { usage, usd };
    const before = this.before ??= this.atStart(result, usage, usd);
    this.last = { session: String(result.session_id ?? ''), usage, usd };
    return {
      usage: Object.fromEntries(KEYS.map((k) => [k, Math.max(0, usage[k] - num(before.usage[k]))])),
      usd: Math.max(0, usd - before.usd),
    };
  }

  /**
   * The session's total, to be kept for its next start. A call that is
   * stopped gives no result, and the session still carries what it did:
   * `used` is what Foreman counted of it by itself. Without that nothing was
   * charged yet, and the next start's total brings it. `open` is how many of
   * those tokens were asked with in a request that never finished. May be
   * called at any moment of the call: Foreman can be shut down in the middle.
   */
  record(session: string | undefined, used?: Record<string, number>, open = 0): SessionTotal | undefined {
    const before = this.before ?? (!this.resumed ? { usage: {} as Record<string, number>, usd: 0, open: 0 }
      : this.seen?.session === this.resumed ? this.seen : undefined);
    if (session && before) {
      this.last ??= { session, usage: {}, usd: 0 };
      const reached = Object.fromEntries(KEYS.map((k) => [k, num(before.usage[k]) + num(used?.[k])]));
      if (tokens(reached) >= tokens(this.last.usage)) {
        const unsure = (before.open ?? 0) + open;
        this.last = { session, usage: reached, usd: this.last.usd, ...(unsure ? { open: unsure } : {}) };
      }
    }
    return this.last;
  }

  private atStart(result: Record<string, unknown>, usage: Record<string, number>, usd: number) {
    const none = { usage: {} as Record<string, number>, usd: 0 };
    if (!this.resumed) return none;
    const turn = (result.usage ?? {}) as Record<string, unknown>;
    const all = tokens(usage);
    if (this.seen?.session === this.resumed) {
      // Well short of what was recorded, it began at zero. A little short, the
      // session forgot an answer that was cut off, and this turn is what is new.
      // A cut-off request can be larger than all the rest, so it has no say.
      if (all - tokens(turn) < (tokens(this.seen.usage) - (this.seen.open ?? 0)) / 2) return none;
      const { usage: was, usd: wasUsd } = this.seen;
      return {
        usage: Object.fromEntries(KEYS.map((k) => [k, Math.min(num(was[k]), Math.max(0, usage[k] - num(turn[k])))])),
        usd: Math.min(wasUsd, usd),
      };
    }
    // Resumed from a record that did not keep the total: the turn's own tokens
    // are known, and its dollars are taken to be the same share of the whole.
    if (!tokens(turn) || all <= tokens(turn)) return none;
    return {
      usage: Object.fromEntries(KEYS.map((k) => [k, Math.max(0, usage[k] - num(turn[k]))])),
      usd: usd * (1 - tokens(turn) / all),
    };
  }
}

/** Adds up what a server states each streamed answer cost; undefined where it states nothing. */
export class StatedBill {
  private done = 0;
  private answer = 0;
  private stated = false;

  /** True for a stream event, which is for counting and not for anybody to read. */
  take(m: Record<string, unknown>): boolean {
    if (m.type !== 'stream_event') return false;
    const e = m.event as { type?: string; usage?: { cost?: unknown } } | undefined;
    if (e?.type === 'message_start') { this.done += this.answer; this.answer = 0; }
    const cost = e?.usage?.cost;
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) { this.answer = cost; this.stated = true; }
    return true;
  }

  get usd(): number | undefined { return this.stated ? this.done + this.answer : undefined; }
}
