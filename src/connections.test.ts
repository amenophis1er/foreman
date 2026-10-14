/**
 * Connection tests.
 *
 * Most of what is here guards migration. Matching an old inline ref to a
 * connection re-points a stored record, and a false match does not fail — it
 * quietly moves a project onto a different credential. So the matcher is
 * tested for what it must refuse as much as for what it must find.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import {
  assembleDevices, connectionIdForRef, connectionOf, createAdded, defaultCodexId, deviceConnections,
  findConnection, getAdded, InvalidConnectionError, legacyRoleId, listAdded, OLLAMA_LOCAL_ID,
  parseProvider, removeAdded, updateAdded, type DeviceFacts,
} from './connections.js';
import { ollamaProvider } from './ollama.js';
import type { Connection, ProviderRef } from './types.js';

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foreman-connections-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Runs `fn` with environment variables set (undefined unsets), then restores them. */
async function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** No server default configured: the state a fresh install is in. */
const UNCONFIGURED = { FOREMAN_CLAUDE_CONFIG_DIR: undefined, CLAUDE_CONFIG_DIR: undefined, FOREMAN_CLAUDE_EXECUTABLE: undefined };

const HOME_CLAUDE = path.join(os.homedir(), '.claude');

const FACTS: DeviceFacts = {
  claudeDirs: [HOME_CLAUDE, '/Users/x/.claude-work'],
  claudeDefault: { dir: HOME_CLAUDE, configured: false },
  codexHome: '/Users/x/.codex',
  ollamaHost: 'http://127.0.0.1:11434',
};

function added(id: string, ref: ProviderRef): Connection {
  return { id, name: id, ref, revision: 1, family: 'added', createdAt: 1 };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

test('store: a missing file is an empty list', async () => {
  await withRoot(async (root) => {
    assert.deepEqual(await listAdded(root), []);
    assert.equal(await getAdded(root, 'cn-00000000'), null);
  });
});

test('store: a corrupt file is an empty list, and a bad row does not hide the good ones', async () => {
  await withRoot(async (root) => {
    const file = path.join(root, 'connections.json');
    await writeFile(file, '{not json');
    assert.deepEqual(await listAdded(root), []);
    await writeFile(file, JSON.stringify({ an: 'object' }));
    assert.deepEqual(await listAdded(root), []);

    const good = added('cn-aaaaaaaa', { kind: 'anthropic-api', id: 'cn-aaaaaaaa', apiKeyEnv: 'K' });
    await writeFile(file, JSON.stringify([null, { id: 'cn-bad' }, good]));
    assert.deepEqual((await listAdded(root)).map((c) => c.id), ['cn-aaaaaaaa']);
  });
});

test('store: create → get → list round-trips, minting a cn- id the ref takes as its own', async () => {
  await withRoot(async (root) => {
    const c = await createAdded(root, {
      name: '  OpenRouter ',
      ref: { kind: 'openai-compatible', baseUrl: 'openrouter.ai/api/v1', needsKey: true },
    });
    assert.match(c.id, /^cn-[0-9a-f]{8}$/);
    assert.equal(c.name, 'OpenRouter');
    assert.equal(c.revision, 1);
    assert.equal(c.family, 'added');
    assert.equal(typeof c.createdAt, 'number');
    // The key and owned config dir are filed under the ref's id; a new
    // connection's are its own.
    assert.equal(c.ref.kind === 'openai-compatible' && c.ref.id, c.id);
    // Validated through parseProvider, so normalized like any other ref.
    assert.equal(c.ref.kind === 'openai-compatible' && c.ref.baseUrl, 'https://openrouter.ai/api');

    assert.deepEqual(await getAdded(root, c.id), c);
    assert.deepEqual(await listAdded(root), [c]);
    // Never a key in the file — there is no field for one to land in.
    assert.doesNotMatch(await readFile(path.join(root, 'connections.json'), 'utf8'), /sk-/);
  });
});

test('store: a ref migrated with a pr- id keeps it, so its stored key is still found', async () => {
  await withRoot(async (root) => {
    const c = await createAdded(root, {
      name: 'Custom endpoint · openrouter.ai',
      ref: { kind: 'openai-compatible', id: 'pr-12345678', baseUrl: 'https://openrouter.ai/api' },
    });
    assert.equal(c.ref.kind === 'openai-compatible' && c.ref.id, 'pr-12345678');
  });
});

test('store: invalid input is refused, and nothing is written', async () => {
  await withRoot(async (root) => {
    await assert.rejects(createAdded(root, { name: 'x', ref: { kind: 'nope' } }), InvalidConnectionError);
    await assert.rejects(createAdded(root, { name: 'x', ref: { kind: 'openai-compatible' } }), /needs baseUrl/);
    await assert.rejects(createAdded(root, { name: 'x', ref: undefined }), InvalidConnectionError);
    await assert.rejects(
      createAdded(root, { name: ' ', ref: { kind: 'anthropic-api', apiKeyEnv: 'K' } }),
      /needs a name/,
    );
    assert.deepEqual(await listAdded(root), []);
  });
});

test('store: an edit to the ref bumps revision; a rename does not', async () => {
  await withRoot(async (root) => {
    const c = await createAdded(root, {
      name: 'Box', ref: { kind: 'openai-compatible', baseUrl: 'http://box:11434' },
    });

    const renamed = await updateAdded(root, c.id, { name: 'Mac Studio Ollama' });
    assert.equal(renamed?.name, 'Mac Studio Ollama');
    assert.equal(renamed?.revision, 1, 'a rename changes nothing a run depends on');

    const same = await updateAdded(root, c.id, { ref: { kind: 'openai-compatible', baseUrl: 'box:11434/v1' } });
    assert.equal(same?.revision, 1, 'the same endpoint, typed differently, is not an edit');

    const moved = await updateAdded(root, c.id, { ref: { kind: 'openai-compatible', baseUrl: 'http://studio:11434' } });
    assert.equal(moved?.revision, 2);
    assert.equal(moved?.ref.kind === 'openai-compatible' && moved.ref.baseUrl, 'http://studio:11434');

    // Even an attempt to hand it a different provider id cannot detach it
    // from its own key.
    const hijack = await updateAdded(root, c.id, {
      ref: { kind: 'openai-compatible', id: 'pr-other', baseUrl: 'http://studio:11434', needsKey: true },
    });
    assert.equal(hijack?.ref.kind === 'openai-compatible' && hijack.ref.id, c.id);
    assert.equal(hijack?.revision, 3);

    assert.deepEqual(await getAdded(root, c.id), hijack);
    assert.equal(await updateAdded(root, 'cn-missing', { name: 'x' }), null);
    await assert.rejects(updateAdded(root, c.id, { ref: { kind: 'nope' } }), InvalidConnectionError);
    assert.equal((await getAdded(root, c.id))?.revision, 3, 'a refused edit leaves the record alone');
  });
});

test('store: remove, and concurrent creates all land', async () => {
  await withRoot(async (root) => {
    const made = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      createAdded(root, { name: `c${i}`, ref: { kind: 'anthropic-api', apiKeyEnv: `K${i}` } })));
    assert.equal((await listAdded(root)).length, 8);

    assert.equal(await removeAdded(root, made[3].id), true);
    assert.equal(await removeAdded(root, made[3].id), false);
    assert.equal(await getAdded(root, made[3].id), null);
    assert.equal((await listAdded(root)).length, 7);
  });
});

test('parseProvider still guards the union at the boundary', () => {
  assert.equal(parseProvider(undefined), null);
  assert.equal(parseProvider(null), null);
  assert.equal(typeof parseProvider('claude-code'), 'string');
  assert.equal(typeof parseProvider({ kind: 'claude-code', baseUrl: 'https://evil' }), 'object');
  assert.deepEqual(parseProvider({ kind: 'claude-code', baseUrl: 'https://evil' }), { kind: 'claude-code' });
  assert.match(String(parseProvider({ kind: 'openai-compatible', baseUrl: 'http://[bad' })), /not a usable base URL/);
});

// ---------------------------------------------------------------------------
// Device discovery
// ---------------------------------------------------------------------------

test('devices: deterministic ids, default Claude first, one row per thing found', () => {
  const rows = assembleDevices(FACTS);
  assert.deepEqual(rows.map((r) => r.id), [
    `claude:${HOME_CLAUDE}`, 'claude:/Users/x/.claude-work', 'codex:/Users/x/.codex', OLLAMA_LOCAL_ID,
  ]);
  assert.ok(rows.every((r) => r.family === 'device' && r.revision === 0 && r.createdAt === undefined));
  assert.deepEqual(assembleDevices(FACTS), rows, 'same machine, same rows');
});

test('devices: an unconfigured default stays a bare ref, so it resolves as it always did', () => {
  const [def] = assembleDevices(FACTS);
  assert.deepEqual(def.ref, { kind: 'claude-code' });
  assert.equal(def.name, 'Claude Code');

  const configured = assembleDevices({ ...FACTS, claudeDefault: { dir: '/srv/claude', configured: true } });
  assert.equal(configured[0].id, 'claude:/srv/claude');
  assert.deepEqual(configured[0].ref, { kind: 'claude-code', configDir: '/srv/claude' });
  // ~/.claude is then just another install.
  assert.ok(configured.some((r) => r.id === `claude:${HOME_CLAUDE}`));
});

test('devices: the default Claude row exists even when no install was found on disk', () => {
  const rows = assembleDevices({ ...FACTS, claudeDirs: [], codexHome: null, ollamaHost: null });
  assert.deepEqual(rows.map((r) => r.id), [`claude:${HOME_CLAUDE}`]);
});

test('devices: Codex and Ollama rows carry the provider ids existing runs used', () => {
  const rows = assembleDevices(FACTS);
  const codex = rows.find((r) => r.id.startsWith('codex:'))!;
  assert.deepEqual(codex.ref, { kind: 'codex', id: 'codex-local', codexHome: '/Users/x/.codex' });
  const ollama = rows.find((r) => r.id === OLLAMA_LOCAL_ID)!;
  assert.deepEqual(ollama.ref, ollamaProvider(undefined, 'http://127.0.0.1:11434'));
});

test('deviceConnections takes injected facts', async () => {
  const rows = await deviceConnections(async () => ({ ...FACTS, ollamaHost: null }));
  assert.ok(!rows.some((r) => r.id === OLLAMA_LOCAL_ID));
});

// ---------------------------------------------------------------------------
// Migration shims
// ---------------------------------------------------------------------------

test('connectionIdForRef: claude-code matches by the dir resolution will apply', async () => {
  await withEnv(UNCONFIGURED, () => {
    const devices = assembleDevices(FACTS);
    assert.equal(connectionIdForRef({ kind: 'claude-code' }, devices, []), `claude:${HOME_CLAUDE}`);
    assert.equal(
      connectionIdForRef({ kind: 'claude-code', configDir: ' /Users/x/.claude-work ' }, devices, []),
      'claude:/Users/x/.claude-work',
    );
    // Naming ~/.claude explicitly sets CLAUDE_CONFIG_DIR, which on macOS can
    // pick a different Keychain login than leaving it unset. Not the same row.
    assert.equal(connectionIdForRef({ kind: 'claude-code', configDir: '~/.claude' }, devices, []), null);
    // ownLogin changes who pays; a different executable is a different install.
    assert.equal(connectionIdForRef({ kind: 'claude-code', ownLogin: true }, devices, []), null);
    assert.equal(connectionIdForRef({ kind: 'claude-code', executable: '/opt/claude' }, devices, []), null);
  });
});

test('connectionIdForRef: with a configured server default, bare and explicit are the same', async () => {
  await withEnv({ ...UNCONFIGURED, FOREMAN_CLAUDE_CONFIG_DIR: '/srv/claude' }, () => {
    const devices = assembleDevices({ ...FACTS, claudeDefault: { dir: '/srv/claude', configured: true } });
    assert.equal(connectionIdForRef({ kind: 'claude-code' }, devices, []), 'claude:/srv/claude');
    assert.equal(connectionIdForRef({ kind: 'claude-code', configDir: '/srv/claude' }, devices, []), 'claude:/srv/claude');
  });
});

test('connectionIdForRef: codex matches by home, not by provider id or model', () => {
  const devices = assembleDevices(FACTS);
  assert.equal(
    connectionIdForRef({ kind: 'codex', id: 'pr-abcdef01', codexHome: '/Users/x/.codex', model: 'gpt-5' }, devices, []),
    'codex:/Users/x/.codex',
  );
  assert.equal(connectionIdForRef({ kind: 'codex', id: 'x', codexHome: '/elsewhere' }, devices, []), null);
  assert.equal(
    connectionIdForRef({ kind: 'codex', id: 'x', codexHome: '/Users/x/.codex', upstreamUrl: 'https://proxy' }, devices, []),
    null,
    'a different upstream is a different wire',
  );
});

test('connectionIdForRef: openai-compatible matches a normalized base URL', () => {
  const devices = assembleDevices(FACTS);
  for (const baseUrl of ['http://127.0.0.1:11434', '127.0.0.1:11434', 'http://127.0.0.1:11434/v1', 'http://127.0.0.1:11434/']) {
    assert.equal(
      connectionIdForRef({ kind: 'openai-compatible', id: 'ollama-local', baseUrl, model: 'llama3' }, devices, []),
      OLLAMA_LOCAL_ID,
      baseUrl,
    );
  }
  const router = added('cn-11111111', { kind: 'openai-compatible', id: 'pr-aaaa0000', baseUrl: 'https://openrouter.ai/api', needsKey: true });
  assert.equal(
    connectionIdForRef({ kind: 'openai-compatible', id: 'pr-aaaa0000', baseUrl: 'openrouter.ai/api/v1/', needsKey: true }, devices, [router]),
    'cn-11111111',
  );
});

test('connectionIdForRef: two keys at one endpoint are two accounts', () => {
  const router = added('cn-11111111', { kind: 'openai-compatible', id: 'pr-aaaa0000', baseUrl: 'https://openrouter.ai/api', needsKey: true });
  assert.equal(
    connectionIdForRef({ kind: 'openai-compatible', id: 'pr-bbbb0000', baseUrl: 'https://openrouter.ai/api', needsKey: true }, [], [router]),
    null,
  );
  // A keyed ref never lands on a keyless one at the same URL either.
  const devices = assembleDevices(FACTS);
  assert.equal(
    connectionIdForRef({ kind: 'openai-compatible', id: 'pr-c', baseUrl: 'http://127.0.0.1:11434', apiKeyEnv: 'K' }, devices, []),
    null,
  );
});

test('connectionIdForRef: anthropic-api matches by id and key env', () => {
  const a = added('cn-22222222', { kind: 'anthropic-api', id: 'pr-0000aaaa', apiKeyEnv: 'ANTHROPIC_API_KEY' });
  assert.equal(connectionIdForRef({ kind: 'anthropic-api', id: 'pr-0000aaaa', apiKeyEnv: 'ANTHROPIC_API_KEY', model: 'x' }, [], [a]), 'cn-22222222');
  assert.equal(connectionIdForRef({ kind: 'anthropic-api', id: 'pr-0000aaaa', apiKeyEnv: 'OTHER' }, [], [a]), null);
  assert.equal(connectionIdForRef({ kind: 'anthropic-api', id: 'pr-0000bbbb', apiKeyEnv: 'ANTHROPIC_API_KEY' }, [], [a]), null);
});

test('connectionIdForRef: a device row wins over an added one that matches too', () => {
  const devices = assembleDevices(FACTS);
  const dup = added('cn-33333333', { kind: 'codex', id: 'pr-x', codexHome: '/Users/x/.codex' });
  assert.equal(connectionIdForRef({ kind: 'codex', id: 'y', codexHome: '/Users/x/.codex' }, devices, [dup]), 'codex:/Users/x/.codex');
});

test('legacyRoleId: magic ids become device rows, everything else passes through', async () => {
  await withEnv({ CODEX_HOME: '/Users/x/.codex' }, () => {
    assert.equal(legacyRoleId('ollama-local'), 'ollama:local');
    assert.equal(legacyRoleId('codex-local'), 'codex:/Users/x/.codex');
    assert.equal(defaultCodexId(), 'codex:/Users/x/.codex');
    for (const id of ['cn-12345678', 'claude:/a', 'codex:/b', 'ollama:local', 'pr-12345678']) {
      assert.equal(legacyRoleId(id), id);
    }
  });
});

test('findConnection: resolves magic ids and a pr- id carried into an added ref', async () => {
  await withEnv({ CODEX_HOME: '/Users/x/.codex' }, () => {
    const migrated = added('cn-44444444', { kind: 'openai-compatible', id: 'pr-55555555', baseUrl: 'https://x.ai' });
    const all = [...assembleDevices(FACTS), migrated];
    assert.equal(findConnection('codex-local', all)?.id, 'codex:/Users/x/.codex');
    assert.equal(findConnection('ollama-local', all)?.id, OLLAMA_LOCAL_ID);
    assert.equal(findConnection('pr-55555555', all)?.id, 'cn-44444444');
    assert.equal(findConnection('cn-44444444', all)?.id, 'cn-44444444');
    // The device Codex ref's own provider id is not a way in: `codex-local`
    // reaches it through legacyRoleId, and only added refs are searched by id.
    assert.equal(findConnection('pr-missing', all), undefined);
    assert.equal(findConnection('', all), undefined);
  });
});

test('connectionOf: no connection id reads the record exactly as providerOf did', () => {
  assert.deepEqual(connectionOf({}, []), { kind: 'claude-code', configDir: undefined, executable: undefined, ownLogin: false });
  const blob: ProviderRef = { kind: 'openai-compatible', id: 'pr-1', baseUrl: 'https://x.ai' };
  assert.deepEqual(connectionOf({ provider: blob }, []), blob);
  assert.deepEqual(
    connectionOf({ claudeInstance: { configDir: '/a', billing: 'own-login' } }, []),
    { kind: 'claude-code', configDir: '/a', executable: undefined, ownLogin: true },
  );
});

test('connectionOf: a connection id beats the legacy blob kept beside it', () => {
  const c = added('cn-66666666', { kind: 'anthropic-api', id: 'cn-66666666', apiKeyEnv: 'K' });
  const blob: ProviderRef = { kind: 'openai-compatible', id: 'pr-1', baseUrl: 'https://x.ai' };
  assert.deepEqual(connectionOf({ connectionId: 'cn-66666666', provider: blob }, [c]), c.ref);
  assert.deepEqual(connectionOf({ connectionId: 'ollama-local' }, assembleDevices(FACTS)), ollamaProvider(undefined, FACTS.ollamaHost!));
});

test('connectionOf: a connection id that no longer resolves is null, never a fallback', () => {
  const blob: ProviderRef = { kind: 'openai-compatible', id: 'pr-1', baseUrl: 'https://x.ai' };
  assert.equal(connectionOf({ connectionId: 'cn-gone' }, []), null, 'not the server default');
  assert.equal(connectionOf({ connectionId: 'cn-gone', provider: blob }, []), null, 'not the stale blob');
  // Ollama stopped: the row is absent, so the project cannot quietly run elsewhere.
  assert.equal(connectionOf({ connectionId: OLLAMA_LOCAL_ID }, assembleDevices({ ...FACTS, ollamaHost: null })), null);
});
