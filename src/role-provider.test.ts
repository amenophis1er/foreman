import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeModelsConnection } from './connections.js';
import { planningChoice } from './planning-provider.js';
import { reconcileRole } from './role-provider.js';

const models = [
  { id: 'fable' }, { id: 'opus' }, { id: 'sonnet' }, { id: 'haiku' },
  { id: 'gemma4:12b', providerId: 'ollama-local' },
  { id: 'gpt-5.5', providerId: 'codex-local' },
  { id: 'kimi-k3', providerId: 'prov-abc' },
];

test('reconcileRole: a consistent pairing passes through untouched', () => {
  assert.deepEqual(reconcileRole('director', 'fable', undefined, models), { providerId: undefined });
  assert.deepEqual(reconcileRole('workers', 'gpt-5.5', 'codex-local', models), { providerId: 'codex-local' });
  assert.deepEqual(reconcileRole('workers', 'gemma4:12b', 'ollama-local', models), { providerId: 'ollama-local' });
});

test('reconcileRole: an Anthropic alias on the Codex provider is corrected — the bug this exists for', () => {
  const r = reconcileRole('director', 'fable', 'codex-local', models);
  assert.equal(r.providerId, undefined);
  assert.match(r.note ?? '', /fable is served by the project's provider, not codex-local/);
});

test('reconcileRole: a listed model moves to whichever provider lists it', () => {
  assert.equal(reconcileRole('workers', 'gemma4:12b', undefined, models).providerId, 'ollama-local');
  assert.equal(reconcileRole('workers', 'gpt-5.5', 'ollama-local', models).providerId, 'codex-local');
  assert.equal(reconcileRole('director', 'kimi-k3', 'codex-local', models).providerId, 'prov-abc');
  assert.equal(reconcileRole('director', 'FABLE', 'codex-local', models).providerId, undefined);
});

test('reconcileRole: where two connections list a model, the chosen one keeps it', () => {
  const both = [{ id: 'gpt-x', providerId: 'codex-local' }, { id: 'gpt-x', providerId: 'cn-key' }];
  assert.deepEqual(reconcileRole('workers', 'gpt-x', 'cn-key', both), { providerId: 'cn-key' });
  assert.deepEqual(reconcileRole('workers', 'gpt-x', 'codex-local', both), { providerId: 'codex-local' });
  assert.equal(reconcileRole('workers', 'gpt-x', 'cn-other', both).providerId, 'codex-local');
});

test('reconcileRole: a provider pin without a model is stale and dropped', () => {
  const r = reconcileRole('director', undefined, 'codex-local', models);
  assert.equal(r.providerId, undefined);
  assert.match(r.note ?? '', /no model was chosen/);
  assert.deepEqual(reconcileRole('director', undefined, undefined, models), { providerId: undefined });
  assert.deepEqual(reconcileRole('director', '', '  ', models), { providerId: undefined });
});

test('reconcileRole: an unlisted model keeps its provider, unless it is a Claude id on a closed provider', () => {
  // A custom endpoint's model the discovery call missed: trust the pairing.
  assert.deepEqual(reconcileRole('workers', 'mystery-9b', 'prov-abc', models), { providerId: 'prov-abc' });
  assert.deepEqual(reconcileRole('workers', 'mystery-9b', undefined, models), { providerId: undefined });
  // A full claude-* id nobody listed still cannot go through Codex or Ollama.
  const r = reconcileRole('director', 'claude-opus-4-1', 'codex-local', models);
  assert.equal(r.providerId, undefined);
  assert.match(r.note ?? '', /Anthropic model/);
  assert.equal(reconcileRole('director', 'claude-opus-4-1', 'ollama-local', models).providerId, undefined);
  // On a custom endpoint a claude-* id may be a real proxy route; left alone.
  assert.equal(reconcileRole('director', 'claude-opus-4-1', 'prov-abc', models).providerId, 'prov-abc');
});

test('reconcileRole: works with an empty model list (discovery failed) by the closed-provider rule alone', () => {
  assert.equal(reconcileRole('director', 'fable', 'codex-local', []).providerId, undefined);
  assert.equal(reconcileRole('director', 'gpt-5.5', 'codex-local', []).providerId, 'codex-local');
});

test('reconcileRole: Opus in a project on Ollama runs on Claude, whatever was stored with it', () => {
  const claude = claudeModelsConnection({ kind: 'openai-compatible', id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434' });
  assert.match(claude ?? '', /^claude:/);
  for (const own of [null, { kind: 'claude-code' }, { kind: 'anthropic-api', id: 'work', apiKeyEnv: 'K' }] as const) {
    assert.equal(claudeModelsConnection(own), undefined, 'there it is the project\'s own');
  }
  const offered = [{ id: 'opus', providerId: claude, label: 'Anthropic' }, { id: 'gemma4:12b', providerId: 'ollama-local', label: 'Ollama' }];
  for (const stored of ['ollama-local', undefined]) {
    const r = reconcileRole('director', 'opus', stored, offered);
    assert.equal(r.providerId, claude);
    assert.match(r.note ?? '', stored ? /served by Anthropic, not Ollama/ : /served by Anthropic, not the project's provider/);
  }
  assert.deepEqual(reconcileRole('director', 'opus', claude, offered), { providerId: claude });
  assert.equal(planningChoice({ kind: 'openai-compatible', id: 'ollama-local', baseUrl: 'x' }, 'opus', 'anthropic', offered, 'sonnet').model, 'opus');
});
