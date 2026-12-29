import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupByProvider, recentRows, searchModels } from '../ui/src/ds/forms/modelMenu.js';

const row = (label: string, id: string, providerId: string, providerLabel: string, note = '') => ({ label, id, providerId, providerLabel, note });
const rows = [
  row('Opus 5.6', 'opus', 'claude', 'Claude Code'), row('Haiku 5.5', 'haiku', 'claude', 'Claude Code'),
  row('Opus 5.6', 'opus', 'work', 'Work key'), row('glm', 'glm:cloud', 'ollama', 'Ollama', 'not Claude'),
];

test('model menu: the same model on two connections is two rows, in two groups', () => {
  assert.deepEqual(groupByProvider(rows).map((g) => [g.label, g.items.length]), [['Claude Code', 2], ['Work key', 1], ['Ollama', 1]]);
});

test('model menu: recent is the current one, then the last used that are still offered', () => {
  const used = [{ id: 'glm:cloud', providerId: 'ollama' }, { id: 'gone', providerId: 'ollama' }, { id: 'opus', providerId: 'work' }, { id: 'opus', providerId: 'claude' }];
  assert.deepEqual(recentRows(rows, rows[0], used).map((m) => m.providerId), ['claude', 'ollama', 'work']);
  assert.equal(recentRows(rows, undefined, used, 2).length, 2);
});

test('model menu: a search reads the model and its connection, names first', () => {
  assert.deepEqual(searchModels(rows, 'opus work').map((m) => m.providerId), ['work']);
  assert.deepEqual(searchModels(rows, 'claude').map((m) => m.id), ['opus', 'haiku', 'glm:cloud']);
  assert.deepEqual(searchModels(rows, '5.5').map((m) => m.id), ['haiku']);
  assert.deepEqual(searchModels(rows, 'nothing'), []);
});
