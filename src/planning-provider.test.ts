import test from 'node:test';
import assert from 'node:assert/strict';
import { planningChoice, planningError, planningHistory } from './planning-provider.js';
const models = [{ id: 'opus' }, { id: 'sonnet' }, { id: 'glm:cloud', providerId: 'ollama-local' }, { id: 'codex-model', providerId: 'codex-local' }];
test('switching the project to Codex replaces an old Ollama model', () => {
  const result = planningChoice({ kind: 'codex', id: 'project-codex' }, 'glm:cloud', undefined, models, 'sonnet');
  assert.equal(result.model, 'codex-model');
  assert.equal(result.provider.kind, 'codex');
});
test('native defaults do not accidentally select the first model in the catalog', () => {
  assert.equal(planningChoice({ kind: 'claude-code' }, undefined, undefined, models, 'sonnet').model, 'sonnet');
});
test('a planner model override carries its provider, even on a Claude project', () => {
  const result = planningChoice({ kind: 'claude-code' }, 'codex-model', 'codex-local', models, 'sonnet');
  assert.equal(result.model, 'codex-model');
  assert.equal(result.provider.kind, 'codex');
});
test('an explicit Anthropic role overrides a Codex project', () => {
  assert.equal(planningChoice({ kind: 'codex', id: 'c' }, 'sonnet', 'anthropic', models, 'sonnet').provider.kind, 'claude-code');
});
test('an Anthropic role preserves the project API billing account', () => {
  const provider = { kind: 'anthropic-api' as const, id: 'work', apiKeyEnv: 'WORK_KEY' };
  assert.deepEqual(planningChoice(provider, 'sonnet', 'anthropic', models, 'sonnet').provider, provider);
});
test('custom endpoints retain their configured model without discovery', () => {
  assert.equal(planningChoice({ kind: 'openai-compatible', id: 'c', baseUrl: 'http://localhost:1234', model: 'custom' }, 'sonnet', undefined, [], 'sonnet').model, 'custom');
});
test('an empty catalog requires a model rather than guessing an Anthropic alias', () => {
  assert.throws(() => planningChoice({ kind: 'codex', id: 'c' }, undefined, undefined, [], 'sonnet'), /No model/);
});
test('another server\'s authentication errors do not instruct users to log in to Claude', () => {
  assert.match(planningError('Not logged in · Please run /login', { kind: 'codex', id: 'c' }), /not a request to log in to Claude/);
  assert.equal(planningError('Connection refused', { kind: 'codex', id: 'c' }), 'Connection refused');
});
test('changing profiles keeps user context but drops old authentication replies', () => {
  const events = [
    { ts: 1, event: 'chat_message', data: { text: 'Build my app' } },
    { ts: 2, event: 'message', data: { msg: { type: 'assistant', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } } } },
  ];
  assert.equal(planningHistory(events), 'User: Build my app');
});
