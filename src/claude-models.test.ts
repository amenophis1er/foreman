import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogOf, claudeModels } from './claude-models.js';
import { isClaudeModel } from './anthropic-models.js';

const row = (value: string, resolvedModel: string, displayName: string) => ({ value, resolvedModel, displayName, description: '' });
const rows = [
  row('default', 'claude-opus-5-6', 'Default (recommended)'), row('opus', 'claude-opus-5-6', 'Opus 5.6'),
  row('haiku', 'claude-haiku-5-5', 'Haiku 5.5'), row('claude-opus-5-5', 'claude-opus-5-5', 'Opus 5.5'),
];

test('claude models: an alias carries the version it stands for, earlier ones follow by exact id', () => {
  const list = catalogOf(rows);
  assert.deepEqual(list.map((m) => [m.id, m.label, m.model, m.older]), [
    ['opus', 'Opus 5.6', 'claude-opus-5-6', undefined], ['haiku', 'Haiku 5.5', 'claude-haiku-5-5', undefined],
    ['claude-opus-5-5', 'Opus 5.5', 'claude-opus-5-5', true],
  ]);
  assert.equal(list[2].cost, list[0].cost);
});

test('claude models: no answer falls back to the families, and the first answer is kept', async () => {
  const env = async () => ({ env: {} });
  let asked = 0;
  const failed = await claudeModels(env, '', 1e12, async () => { asked += 1; throw new Error('no'); });
  assert.deepEqual(failed.map((m) => m.label), ['Fable', 'Opus', 'Sonnet', 'Haiku']);
  const later = Date.now() + 120_000;
  const load = async () => { asked += 1; return catalogOf(rows); };
  assert.equal((await claudeModels(env, '', later, load))[0].label, 'Opus 5.6');
  await claudeModels(env, '', later, load);
  assert.equal(asked, 2);
  // Another Claude Code answers for itself.
  const older = await claudeModels(env, '/opt/claude', later, async () => catalogOf([row('opus', 'claude-opus-4-8', 'Opus 4.8')]));
  assert.equal(older[0].label, 'Opus 4.8');
  assert.equal((await claudeModels(env, '', later, load))[0].label, 'Opus 5.6');
});

test('a Claude model is known by its alias or its exact id', () => {
  for (const id of ['opus', 'claude-opus-5-5', 'claude-haiku-4-5-20251001']) assert.equal(isClaudeModel(id), true, id);
  for (const id of ['gpt-5.6', 'anthropic/claude-opus-5', undefined]) assert.equal(isClaudeModel(id), false, String(id));
});
