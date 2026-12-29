import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionCount, StatedBill } from './session-count.js';

/** A result: the turn's own tokens, and the session's total as this version of Claude Code gives it. */
const result = (turn: number, all: number, session = 's') => ({
  session_id: session, usage: { input_tokens: turn }, total_cost_usd: all / 1000,
  modelUsage: { m: { inputTokens: all, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
});
const tokensOf = (o: { usage: Record<string, number> }) => o.usage.input_tokens;

test('within one start the totals are its own', () => {
  const c = new SessionCount(undefined);
  assert.equal(tokensOf(c.own(result(10, 10))), 10);
  const own = c.own(result(10, 27)); // seven of them a subagent's
  assert.equal(tokensOf(own), 27);
  assert.equal(own.usd, 0.027);
  assert.equal(c.record('s')?.usd, 0.027);
});

test('a resumed session is charged only for what is new, whichever way it counts', () => {
  const seen = { session: 's', usage: { input_tokens: 100 }, usd: 0.1 };
  const goesOn = new SessionCount('s', seen);
  assert.equal(tokensOf(goesOn.own(result(10, 115))), 15);
  const own = goesOn.own(result(10, 125));
  assert.equal(tokensOf(own), 25);
  assert.ok(Math.abs(own.usd - 0.025) < 1e-9);
  assert.equal(tokensOf(new SessionCount('s', seen).own(result(10, 10))), 10, 'from zero again');
  assert.equal(tokensOf(new SessionCount('s', seen).own(result(150, 150))), 150, 'also when it is more than before');
});

test('a resume without a recorded total goes by the turn itself', () => {
  const own = new SessionCount('s').own(result(10, 110));
  assert.equal(tokensOf(own), 10);
  assert.ok(Math.abs(own.usd - 0.01) < 1e-9);
  assert.equal(tokensOf(new SessionCount('s').own(result(10, 10))), 10);
});

test('a start that failed at once does not lose the recorded total', () => {
  const seen = { session: 's', usage: { input_tokens: 100 }, usd: 0.1 };
  const c = new SessionCount('s', seen);
  assert.equal(c.own(result(0, 0)).usd, 0);
  assert.equal(c.record('s')?.usage.input_tokens, 100);
  assert.equal(tokensOf(c.own(result(5, 105))), 5);
});

test('a stated bill is added up answer by answer', () => {
  const bill = new StatedBill();
  assert.equal(bill.take({ type: 'assistant' }), false);
  const say = (type: string, cost?: number) => bill.take({ type: 'stream_event', event: { type, usage: { cost } } });
  say('message_start'); say('message_delta');
  assert.equal(bill.usd, undefined);
  say('message_delta', 0.01); say('message_delta', 0.02); say('message_start'); say('message_delta', 0.03);
  assert.equal(bill.usd, 0.05);
});

// The figures below are measured on 2.1.358: 100, then 40 and stopped while a request of 10 was open, then 5.
test('a call stopped before its result is charged once', () => {
  const first = new SessionCount(undefined);
  first.own(result(100, 100));
  const counted = new SessionCount('s', first.record('s')).record('s', { input_tokens: 50 });
  assert.equal(counted?.usage.input_tokens, 150);
  assert.equal(tokensOf(new SessionCount('s', counted).own(result(5, 145))), 5, 'counted as it went: only what is new');
  const uncounted = new SessionCount('s', first.record('s')).record('s');
  const own = new SessionCount('s', uncounted).own(result(5, 145));
  assert.ok(Math.abs(own.usd - 0.045) < 1e-9, 'not counted before: the next start brings it');
});

test('a first call stopped before any result leaves nothing behind', () => {
  assert.equal(tokensOf(new SessionCount('s', new SessionCount(undefined).record('s')).own(result(5, 45))), 45);
  assert.equal(tokensOf(new SessionCount('s', new SessionCount(undefined).record('s', { input_tokens: 40 })).own(result(5, 45))), 5);
});

test('a cut-off request larger than all the rest is not taken for a session that began again', () => {
  const total = (input: number, turn: number) => ({
    session_id: 's', usage: { input_tokens: turn }, modelUsage: { m: { inputTokens: input } }, total_cost_usd: 0,
  });
  const first = new SessionCount(undefined);
  first.own(total(100, 100));
  // Forty finished, then stopped with a request of a thousand still open.
  const second = new SessionCount('s', first.record('s'));
  const kept = second.record('s', { input_tokens: 1040 }, 1000);
  assert.equal(new SessionCount('s', kept).own(total(145, 5)).usage.input_tokens, 5);
  // A version that does begin again is still told apart.
  assert.equal(new SessionCount('s', kept).own(total(5, 5)).usage.input_tokens, 5);
  // Stopped a second time, the first open request is still known to be one.
  const third = new SessionCount('s', kept).record('s', { input_tokens: 10 }, 0);
  assert.equal(new SessionCount('s', third).own(total(155, 5)).usage.input_tokens, 5);
});

test('a total of another session is not kept for a new one', () => {
  const old = { session: 'old', usage: { input_tokens: 500 }, usd: 5 };
  const kept = new SessionCount(undefined, old).record('new');
  assert.equal(kept?.session, 'new');
  const next = new SessionCount('new', kept).own({ session_id: 'new', usage: { input_tokens: 10 }, modelUsage: { m: { inputTokens: 50 } }, total_cost_usd: 0.5 });
  assert.equal(next.usd, 0.5);
});

test('a total written down in the middle of a call covers what was charged by then', () => {
  const seen = { session: 's', usage: { input_tokens: 100 }, usd: 0 };
  const count = new SessionCount('s', seen);
  count.record('s', { input_tokens: 200 });
  const kept = count.record('s', { input_tokens: 300 });
  // Foreman was shut down here; the session goes on from 400 with a turn of 50.
  const next = new SessionCount('s', kept).own({ session_id: 's', usage: { input_tokens: 50 }, modelUsage: { m: { inputTokens: 450 } }, total_cost_usd: 0 });
  assert.equal(next.usage.input_tokens, 50);
});
