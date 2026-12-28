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
  assert.deepEqual(c.record('s')?.usage, { input_tokens: 100 });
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
