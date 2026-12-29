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
  assembleDevices, chooseConnection, connectionForRole, connectionIdForRef, connectionOf, ConnectionRefusedError,
  createAdded, defaultCodexId, deviceConnections, findConnection, fleetPlannerChoice, getAdded, InvalidConnectionError,
  legacyRoleId, listAdded, OLLAMA_LOCAL_ID, parseProvider, pinOf, plannerLevel, projectConnection, removeAdded,
  foreignModelProblem, resumeRefusal, roleChoiceOf, roleLevel, runsHolding, settleRoles, updateAdded, type DeviceFacts, type PinnedRun,
} from './connections.js';
import { providerOf } from './provider.js';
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

// ---------------------------------------------------------------------------
// Pinning — docs/connections.md §5 rule 1: refuse, never fall back
// ---------------------------------------------------------------------------

/** Asserts `fn` throws a ConnectionRefusedError with exactly `message`. */
function refuses(fn: () => unknown, message: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof ConnectionRefusedError, `expected a ConnectionRefusedError, got ${String(err)}`);
    assert.equal((err as Error).message, message);
    return true;
  });
}

const OPENROUTER: ProviderRef = { kind: 'openai-compatible', id: 'cn-77777777', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true };

function named(id: string, name: string, ref: ProviderRef, revision = 1): Connection {
  return { id, name, ref, revision, family: 'added', createdAt: 1 };
}

test('connectionForRole: a pin that still matches resolves to the live connection', () => {
  const c = named('cn-77777777', 'OpenRouter', OPENROUTER, 3);
  const got = connectionForRole('workers', { id: 'cn-77777777', revision: 3, name: 'OpenRouter' }, [c]);
  assert.deepEqual(got.ref, OPENROUTER);
  assert.equal(got.connection, c);
});

test('connectionForRole: an unknown id refuses, naming what the role was pointed at', () => {
  refuses(
    () => connectionForRole('workers', { id: 'cn-77777777', revision: 3, name: 'Mac Studio Ollama' }, []),
    'workers were pointed at Mac Studio Ollama (cn-77777777), which no longer exists',
  );
  // A pin recorded without a name still says which id.
  refuses(
    () => connectionForRole('director', { id: 'cn-77777777', revision: 3 }, []),
    'the director was pointed at cn-77777777, which no longer exists',
  );
  refuses(
    () => connectionForRole({ crew: 'Security' }, { id: 'cn-1', revision: 1, name: 'Groq' }, []),
    'the Security reviewer was pointed at Groq (cn-1), which no longer exists',
  );
});

test('connectionForRole: a revision that moved refuses with both numbers and what to do', () => {
  const c = named('cn-77777777', 'OpenRouter', OPENROUTER, 4);
  refuses(
    () => connectionForRole('workers', { id: 'cn-77777777', revision: 3, name: 'OpenRouter' }, [c]),
    'workers were pointed at OpenRouter (cn-77777777), which was edited since this run started '
      + '(revision 3, now 4) — start a new mission or point the role back',
  );
});

test('connectionForRole: a device row that disappeared refuses with the health-style reason', async () => {
  await withEnv({ OLLAMA_HOST: undefined }, () => {
    const none = assembleDevices({ ...FACTS, ollamaHost: null, codexHome: null });
    refuses(
      () => connectionForRole('workers', { id: OLLAMA_LOCAL_ID, revision: 0, name: 'Ollama' }, none),
      'workers were pointed at Ollama (ollama:local), which is not on this machine right now: '
        + 'Ollama is not running at 127.0.0.1:11434',
    );
    refuses(
      () => connectionForRole('director', { id: 'codex:/Users/x/.codex', revision: 0, name: 'Codex' }, none),
      'the director was pointed at Codex (codex:/Users/x/.codex), which is not on this machine right now: '
        + 'there is no Codex login in /Users/x/.codex — run `codex login`',
    );
  });
});

test('connectionForRole: device rows are revision 0 and a present one always matches', () => {
  const devices = assembleDevices(FACTS);
  for (const d of devices) {
    assert.equal(d.revision, 0);
    assert.deepEqual(connectionForRole('workers', pinOf(d), devices).ref, d.ref);
  }
});

test('connectionForRole: an added row edited in the store refuses a resume; a rename does not', async () => {
  await withRoot(async (root) => {
    const c = await createAdded(root, { name: 'Box', ref: { kind: 'openai-compatible', baseUrl: 'http://10.0.0.5:11434' } });
    const pin = pinOf(c);
    await updateAdded(root, c.id, { name: 'Mac Studio' });
    assert.ok(connectionForRole('workers', pin, await listAdded(root)), 'a rename changes nothing a run depends on');
    await updateAdded(root, c.id, { ref: { kind: 'openai-compatible', baseUrl: 'http://10.0.0.6:11434' } });
    const after = await listAdded(root);
    refuses(
      () => connectionForRole('workers', pin, after),
      `workers were pointed at Box (${c.id}), which was edited since this run started (revision 1, now 2) — start a new mission or point the role back`,
    );
    await removeAdded(root, c.id);
    assert.throws(() => connectionForRole('workers', pin, []), ConnectionRefusedError);
  });
});

test('projectConnection: a project with no connection id reads its record exactly as providerOf', () => {
  const blob: ProviderRef = { kind: 'openai-compatible', id: 'pr-1', baseUrl: 'https://x.ai' };
  assert.deepEqual(projectConnection({ provider: blob }, []), { ref: blob });
  assert.deepEqual(projectConnection({}, []), { ref: providerOf({}) });
});

test('projectConnection: a named connection is pinned; a gone one refuses, never the blob beside it', () => {
  const c = named('cn-77777777', 'OpenRouter', OPENROUTER, 2);
  const blob: ProviderRef = { kind: 'openai-compatible', id: 'pr-1', baseUrl: 'https://x.ai' };
  assert.deepEqual(
    projectConnection({ connectionId: 'cn-77777777', provider: blob }, [c]),
    { ref: OPENROUTER, pin: { id: 'cn-77777777', revision: 2, name: 'OpenRouter' } },
  );
  refuses(
    () => projectConnection({ connectionId: 'cn-77777777', provider: blob }, []),
    'this project was pointed at cn-77777777, which no longer exists',
  );
});

test('chooseConnection: an explicit id must resolve; a legacy id equal to the own provider is the own provider', () => {
  const c = named('cn-77777777', 'OpenRouter', OPENROUTER, 2);
  const blob: ProviderRef = { kind: 'openai-compatible', id: 'pr-1', baseUrl: 'https://x.ai' };
  const own = { ref: blob };
  assert.deepEqual(chooseConnection('director', { connectionId: 'cn-77777777' }, own, [c]).pin, pinOf(c));
  refuses(() => chooseConnection('director', { connectionId: 'cn-gone' }, own, [c]),
    'the director was pointed at cn-gone, which no longer exists');
  // The project's own endpoint, picked by its provider id: as it always was.
  assert.equal(chooseConnection('workers', { providerId: 'pr-1' }, own, []), own);
  // No role choice at all: the run's own provider.
  assert.equal(chooseConnection('workers', {}, own, []), own);
});

test('chooseConnection: magic legacy ids pin the device row they always meant, or refuse when it is gone', async () => {
  await withEnv({ CODEX_HOME: '/Users/x/.codex', OLLAMA_HOST: undefined }, () => {
    const own = { ref: providerOf({}) };
    const devices = assembleDevices(FACTS);
    const ollama = chooseConnection('workers', { providerId: 'ollama-local' }, own, devices);
    assert.deepEqual(ollama.pin, { id: OLLAMA_LOCAL_ID, revision: 0, name: 'Ollama' });
    assert.deepEqual(ollama.ref, ollamaProvider(undefined, FACTS.ollamaHost!));
    const codex = chooseConnection('director', { providerId: 'codex-local' }, own, devices);
    assert.deepEqual(codex.pin, { id: 'codex:/Users/x/.codex', revision: 0, name: 'Codex' });
    refuses(
      () => chooseConnection('workers', { providerId: 'ollama-local' }, own, assembleDevices({ ...FACTS, ollamaHost: null })),
      'workers were pointed at Ollama (ollama:local), which is not on this machine right now: Ollama is not running at 127.0.0.1:11434',
    );
  });
});

test('chooseConnection: a stale pr- id refuses — it no longer degrades to the run\'s own provider', () => {
  const own = { ref: providerOf({}) };
  refuses(() => chooseConnection('workers', { providerId: 'pr-deadbeef' }, own, assembleDevices(FACTS)),
    'workers were pointed at pr-deadbeef, which no longer exists');
});

function pinnedRun(over: Partial<PinnedRun> = {}): PinnedRun {
  return { pinsConnections: true, provider: providerOf({}), ...over };
}

test('settleRoles: a new dispatch pins each role; a legacy-blob role stays on the frozen provider, unpinned', async () => {
  await withEnv({ OLLAMA_HOST: undefined }, () => {
    const blob: ProviderRef = { kind: 'openai-compatible', id: 'pr-1', baseUrl: 'https://x.ai' };
    const meta = pinnedRun({ provider: blob, workerProviderId: 'ollama-local' });
    const roles = settleRoles(meta, assembleDevices(FACTS));
    assert.deepEqual(roles.director, blob);
    assert.equal(meta.directorConnection, undefined);
    assert.deepEqual(meta.workerConnection, { id: OLLAMA_LOCAL_ID, revision: 0, name: 'Ollama' });
    assert.deepEqual(roles.worker, ollamaProvider(undefined, FACTS.ollamaHost!));
  });
});

test('settleRoles: roles inheriting a project connection pin it; a resume after an edit refuses', () => {
  const c = named('cn-77777777', 'OpenRouter', OPENROUTER, 1);
  const meta = pinnedRun({ provider: OPENROUTER, ownConnection: pinOf(c) });
  settleRoles(meta, [c]);
  assert.deepEqual(meta.directorConnection, pinOf(c));
  assert.deepEqual(meta.workerConnection, pinOf(c));
  const edited = { ...c, ref: { ...OPENROUTER, baseUrl: 'https://elsewhere.ai/v1' }, revision: 2 };
  refuses(() => settleRoles(meta, [edited]),
    'the director was pointed at OpenRouter (cn-77777777), which was edited since this run started (revision 1, now 2) — start a new mission or point the role back');
  // The record is not touched by a refusal.
  assert.deepEqual(meta.directorConnection, pinOf(c));
});

test('settleRoles: crew presets that name a provider are pinned and checked like roles', () => {
  const c = named('cn-77777777', 'OpenRouter', OPENROUTER, 1);
  const meta = pinnedRun({
    crew: [
      { id: 'rev', name: 'Reviewer', providerId: 'cn-77777777' },
      { id: 'plain', name: 'Plain' },
    ],
  });
  const roles = settleRoles(meta, [c]);
  assert.deepEqual(meta.crew?.[0].connection, pinOf(c));
  assert.deepEqual(roles.crew.get('rev'), OPENROUTER);
  assert.equal(roles.crew.has('plain'), false, 'a preset with no provider runs on the worker env, as before');
  refuses(() => settleRoles(meta, []), 'the Reviewer reviewer was pointed at OpenRouter (cn-77777777), which no longer exists');
});

test('resumeRefusal: a run recorded before pinning is never refused — old runs resume as they did', () => {
  // Every id here would refuse a pinned run; an old record has none of them pinned.
  const old = { directorProviderId: 'pr-gone', workerProviderId: 'ollama-local', provider: OPENROUTER } as PinnedRun;
  assert.equal(resumeRefusal(old, []), null);
  // Even pins written by hand do not retrofit pinning onto a record without the marker.
  assert.equal(resumeRefusal({ ...old, workerConnection: { id: 'cn-gone', revision: 1 } }, []), null);
});

test('resumeRefusal: a pinned run refuses on the first role that moved, and skips a role being re-chosen', async () => {
  await withEnv({ OLLAMA_HOST: undefined }, () => {
    const c = named('cn-77777777', 'OpenRouter', OPENROUTER, 2);
    const meta = pinnedRun({
      directorConnection: { id: 'cn-77777777', revision: 1, name: 'OpenRouter' },
      workerConnection: { id: OLLAMA_LOCAL_ID, revision: 0, name: 'Ollama' },
    });
    const down = [c, ...assembleDevices({ ...FACTS, ollamaHost: null })];
    assert.equal(resumeRefusal(meta, down),
      'the director was pointed at OpenRouter (cn-77777777), which was edited since this run started (revision 1, now 2) — start a new mission or point the role back');
    assert.equal(resumeRefusal(meta, down, { director: true }),
      'workers were pointed at Ollama (ollama:local), which is not on this machine right now: Ollama is not running at 127.0.0.1:11434');
    assert.equal(resumeRefusal(meta, down, { director: true, worker: true }), null);
    assert.equal(resumeRefusal({ ...meta, directorConnection: pinOf(c) }, [c, ...assembleDevices(FACTS)]), null);
  });
});

// ---------------------------------------------------------------------------
// Settings — stored legacy keys read exactly as before
// ---------------------------------------------------------------------------

test('settings: with only legacy keys stored, role choices are exactly what the old reads produced', () => {
  const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
    [{}, {}],
    [{ directorProviderId: 'codex-local' }, { directorProviderId: 'ollama-local' }],
    [{}, { directorProviderId: 'ollama-local', workerProviderId: ' pr-1 ' }],
    [{ directorProviderId: '' }, { directorProviderId: 'ollama-local' }],
    [{ workerProviderId: null }, { workerProviderId: 'codex-local' }],
  ];
  const s = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
  for (const [p, g] of cases) {
    for (const role of ['director', 'worker'] as const) {
      const old = s(p[`${role}ProviderId`] ?? g[`${role}ProviderId`]);
      assert.deepEqual(roleChoiceOf(role, roleLevel(role, p, g)), { [`${role}ProviderId`]: old }, JSON.stringify([role, p, g]));
    }
    const oldPlanner = s('plannerModel' in p ? p.plannerProviderId : g.plannerProviderId);
    assert.deepEqual(roleChoiceOf('planner', plannerLevel(p, g)), { plannerProviderId: oldPlanner });
  }
  for (const g of [{}, { plannerProviderId: 'codex-local' }, { fleetPlannerModel: 'x', fleetPlannerProviderId: 'ollama-local', plannerProviderId: 'codex-local' }]) {
    const old = s((g as Record<string, unknown>).fleetPlannerModel ? (g as Record<string, unknown>).fleetPlannerProviderId : (g as Record<string, unknown>).plannerProviderId);
    assert.deepEqual(fleetPlannerChoice(g), { providerId: old });
  }
});

test('settings: a connection key wins at its level, and a project overlay still beats the global', () => {
  assert.deepEqual(roleChoiceOf('director', roleLevel('director', {}, { directorConnectionId: 'cn-1', directorProviderId: 'ollama-local' })),
    { directorConnectionId: 'cn-1' });
  // The project said something about the role (by the legacy key); the global connection does not reach past it.
  assert.deepEqual(roleChoiceOf('worker', roleLevel('worker', { workerProviderId: 'codex-local' }, { workerConnectionId: 'cn-1' })),
    { workerProviderId: 'codex-local' });
  assert.deepEqual(roleChoiceOf('planner', plannerLevel({ plannerConnectionId: 'ollama:local' }, { plannerProviderId: 'codex-local' })),
    { plannerConnectionId: 'ollama:local' });
  assert.deepEqual(fleetPlannerChoice({ fleetPlannerModel: 'x', fleetPlannerConnectionId: 'cn-2', plannerConnectionId: 'cn-1' }), { connectionId: 'cn-2' });
  assert.deepEqual(fleetPlannerChoice({ plannerConnectionId: 'cn-1' }), { connectionId: 'cn-1' });
});

test('runsHolding: only running, pinned runs hold a connection, through any role', () => {
  const pin = (id: string) => ({ id, revision: 1 });
  const runs = [
    { id: 'r1', status: 'running', pinsConnections: true, directorConnection: pin('cn-a') },
    { id: 'r2', status: 'running', pinsConnections: true, workerConnection: pin('cn-a') },
    { id: 'r3', status: 'running', pinsConnections: true, ownConnection: pin('cn-a') },
    { id: 'r4', status: 'running', pinsConnections: true, crew: [{ connection: pin('cn-a') }] },
    // Not holders: finished, interrupted, unpinned, or pinned elsewhere.
    { id: 'r5', status: 'done', pinsConnections: true, directorConnection: pin('cn-a') },
    { id: 'r6', status: 'interrupted', pinsConnections: true, directorConnection: pin('cn-a') },
    { id: 'r7', status: 'running', directorConnection: pin('cn-a') },
    { id: 'r8', status: 'running', pinsConnections: true, directorConnection: pin('cn-b') },
  ];
  assert.deepEqual(runsHolding('cn-a', runs), ['r1', 'r2', 'r3', 'r4']);
  assert.deepEqual(runsHolding('cn-c', runs), []);
});

test('foreignModelProblem: a catalogue model on another wire is refused with what to pick', () => {
  const said = foreignModelProblem('director', 'fable', 'codex', 'Codex · ~/.codex');
  assert.match(said ?? '', /the director was given 'fable', an Anthropic model/);
  assert.match(said ?? '', /runs on Codex · ~\/.codex/);
  // Codex never serves the concrete id either; a proxy may list exactly that.
  assert.ok(foreignModelProblem('workers', 'claude-fable-5-1', 'codex', 'Codex'));
  assert.ok(foreignModelProblem('workers', 'opus', 'anthropic-direct', 'Ollama'));
  assert.equal(foreignModelProblem('workers', 'claude-fable-5-1', 'anthropic-direct', 'My proxy'), null);
  // Not refused: a native wire, no model, or a model the catalogue does not claim.
  assert.equal(foreignModelProblem('director', 'fable', 'anthropic-native', 'Claude Code'), null);
  assert.equal(foreignModelProblem('director', undefined, 'codex', 'Codex'), null);
  assert.equal(foreignModelProblem('director', 'gpt-6-sol', 'codex', 'Codex'), null);
  assert.equal(foreignModelProblem('director', 'someones/claude-tune', 'anthropic-direct', 'OpenRouter'), null);
});
