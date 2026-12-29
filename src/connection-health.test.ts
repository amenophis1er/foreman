/**
 * Connection health tests.
 *
 * Health is advisory, so the properties worth guarding are the ones that make
 * it trustworthy rather than merely present: each kind's verdict agrees with
 * what resolution would do, a verdict about an old revision is never shown as
 * one about the new, and nothing here can throw out of the background loop.
 * Endpoints are real loopback servers; no test leaves the machine.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import {
  cachedHealth, cachedModels, checkConnection, endpointModels, refreshAll, refreshHealth, resetHealthCache,
} from './connection-health.js';
import { putSecret } from './secrets.js';
import { resolveProvider } from './provider.js';
import type { Yoke } from './yoke-worker.js';
import type { Connection, ProviderRef } from './types.js';

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foreman-health-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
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

/** Credentials Claude Code could find in the environment; cleared so a test sees only its own. */
const NO_ENV_CREDENTIALS = {
  ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined,
  CLAUDE_CODE_USE_BEDROCK: undefined, CLAUDE_CODE_USE_VERTEX: undefined,
};

function conn(id: string, ref: ProviderRef, revision = 1): Connection {
  return { id, name: id, ref, revision, family: 'added', createdAt: 1 };
}

/**
 * A loopback OpenAI-compatible endpoint listing `ids`, counting list requests
 * and recording the bearer it was sent.
 */
async function endpoint(ids: string[], messages = 400): Promise<{
  url: string; hits: () => number; auth: () => string | undefined; close: () => Promise<void>;
}> {
  let hits = 0;
  let auth: string | undefined;
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      hits++;
      auth = req.headers.authorization;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
    } else {
      res.writeHead(req.url === '/v1/messages' ? messages : 404);
      res.end('{}');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => hits,
    auth: () => auth,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** A loopback port with nothing listening on it. */
async function deadUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

test.beforeEach(() => resetHealthCache());

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

test('endpoint: a reachable one is ok, counts its models, and fills the model cache', async () => {
  const ep = await endpoint(['b-model', 'a-model']);
  try {
    await withRoot(async (root) => {
      const c = conn('cn-ep1', { kind: 'openai-compatible', id: 'cn-ep1', baseUrl: ep.url });
      const h = await refreshHealth(c, root);
      assert.equal(h.state, 'ok');
      assert.equal(h.models, 2);
      const cached = cachedModels('cn-ep1');
      assert.deepEqual(cached?.models?.map((m) => m.id), ['a-model', 'b-model']);
      assert.ok(cached && cached.checkedAt <= Date.now());
    });
  } finally {
    await ep.close();
  }
});

test('endpoint: one that does not answer is unreachable, naming the host', async () => {
  await withRoot(async (root) => {
    const url = await deadUrl();
    const c = conn('cn-dead', { kind: 'openai-compatible', id: 'cn-dead', baseUrl: url });
    const h = await checkConnection(c, root);
    assert.equal(h.state, 'unreachable');
    assert.match(h.detail, new RegExp(new URL(url).host.replace(/\./g, '\\.')));
  });
});

test('endpoint: one that lists models but does not accept Claude\'s format cannot be used, and says so', async () => {
  for (const [status, state, says] of [[404, 'unsupported', /Claude's API format/], [401, 'no-key', /refused the key/], [503, 'unreachable', /503/]] as const) {
    const ep = await endpoint(['m'], status);
    try {
      await withRoot(async (root) => {
        const h = await checkConnection(conn('cn-f', { kind: 'openai-compatible', id: 'cn-f', baseUrl: ep.url }), root);
        assert.equal(h.state, state);
        assert.match(h.detail, says);
      });
    } finally {
      await ep.close();
    }
  }
});

test('endpoint: a keyed one with no key is no-key, and is not probed', async () => {
  const ep = await endpoint(['m']);
  try {
    await withRoot(async (root) => {
      const ref: ProviderRef = { kind: 'openai-compatible', id: 'cn-keyed', baseUrl: ep.url, needsKey: true };
      const h = await checkConnection(conn('cn-keyed', ref), root);
      assert.equal(h.state, 'no-key');
      assert.equal(ep.hits(), 0, 'no point asking an endpoint we cannot authenticate to');

      // Stored under the ref's provider id, the key is found and sent.
      await putSecret(root, 'cn-keyed', 'sk-test-0123456789');
      const after = await checkConnection(conn('cn-keyed', ref), root);
      assert.equal(after.state, 'ok');
      assert.equal(ep.auth(), 'Bearer sk-test-0123456789');
    });
  } finally {
    await ep.close();
  }
});

test('anthropic-api: no key is no-key; a stored key is ok without a network probe', async () => {
  await withRoot(async (root) => {
    await withEnv({ FOREMAN_TEST_HEALTH_KEY: undefined }, async () => {
      const ref: ProviderRef = { kind: 'anthropic-api', id: 'cn-ant', apiKeyEnv: 'FOREMAN_TEST_HEALTH_KEY' };
      assert.equal((await checkConnection(conn('cn-ant', ref), root)).state, 'no-key');
      await putSecret(root, 'cn-ant', 'sk-ant-test');
      const h = await checkConnection(conn('cn-ant', ref), root);
      assert.equal(h.state, 'ok');
      assert.doesNotMatch(h.detail, /sk-ant/);
    });
  });
});

// ---------------------------------------------------------------------------
// Logins
// ---------------------------------------------------------------------------

test('claude-code: a config dir with a stored login is ok; without one an own-login row is stale', async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, 'claude-a');
    await mkdir(dir, { recursive: true });
    const ref: ProviderRef = { kind: 'claude-code', configDir: dir, ownLogin: true };
    const stale = await checkConnection(conn('claude:a', ref), root);
    assert.equal(stale.state, 'stale-login');
    assert.match(stale.detail, /\/login/);

    await writeFile(path.join(dir, '.credentials.json'), '{}');
    assert.equal((await checkConnection(conn('claude:a', ref), root)).state, 'ok');
  });
});

test('claude-code: an environment key pays for a row that does not strip it, and not for one that does', async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, 'claude-empty');
    await mkdir(dir, { recursive: true });
    await withEnv({ ...NO_ENV_CREDENTIALS, ANTHROPIC_API_KEY: 'sk-ant-env' }, async () => {
      const inherits = await checkConnection(conn('claude:e', { kind: 'claude-code', configDir: dir }), root);
      assert.equal(inherits.state, 'ok');
      assert.match(inherits.detail, /ANTHROPIC_API_KEY/);
      assert.doesNotMatch(inherits.detail, /sk-ant-env/);
      const strips = await checkConnection(conn('claude:e', { kind: 'claude-code', configDir: dir, ownLogin: true }), root);
      assert.equal(strips.state, 'stale-login');
    });
  });
});

/** A yoke that finds this Codex, or none. */
const yoke = (codex?: object, asked: string[] = []) => async () => ({
  detect: async () => { asked.push('detect'); return codex ? [{ id: 'codex', path: '/c', version: '1', testedVersion: '1', versionIs: 'tested', signedIn: true, can: { gate: 'every-call', readOnly: true, mcpServers: true, send: true }, ...codex }] : []; },
  runner: () => ({ models: async () => [{ id: 'gpt-a' }, { id: 'gpt-b' }] }),
}) as unknown as Yoke;

test('codex: what Codex says of itself is the verdict; a Test asks it anew', async () => {
  await withRoot(async (root) => {
    const at = (home: string, load: () => Promise<Yoke>, active = false) =>
      checkConnection(conn('codex:x', { kind: 'codex', id: 'codex-local', codexHome: home }), root, { load, active });
    assert.equal((await at('/h/none', yoke())).state, 'no-codex');
    const out = await at('/h/out', yoke({ signedIn: false }));
    assert.equal(out.state, 'stale-login');
    assert.match(out.detail, /CODEX_HOME=\/h\/out codex login/);
    const asked: string[] = [];
    const good = await at('/h/ok', yoke({}, asked));
    assert.deepEqual([good.state, good.models], ['ok', 2]);
    await at('/h/ok', yoke({}, asked));
    assert.equal(asked.length, 1, 'the loop reads the last answer');
    await at('/h/ok', yoke({}, asked), true);
    assert.equal(asked.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

test('cache: a verdict is filed against the revision it checked, and an edit hides it', async () => {
  await withRoot(async (root) => {
    await withEnv({ FOREMAN_TEST_HEALTH_KEY: undefined }, async () => {
      const ref: ProviderRef = { kind: 'anthropic-api', id: 'cn-rev', apiKeyEnv: 'FOREMAN_TEST_HEALTH_KEY' };
      assert.equal(cachedHealth('cn-rev'), null);
      await refreshHealth(conn('cn-rev', ref, 3), root);
      assert.equal(cachedHealth('cn-rev')?.state, 'no-key');
      assert.equal(cachedHealth('cn-rev', 3)?.state, 'no-key');
      assert.equal(cachedHealth('cn-rev', 4), null, 'health of revision 3 says nothing about revision 4');
    });
  });
});

test('refreshAll: never throws, and forgets connections that are gone', async () => {
  await withRoot(async (root) => {
    await withEnv({ FOREMAN_TEST_HEALTH_KEY: undefined }, async () => {
      const ref: ProviderRef = { kind: 'anthropic-api', id: 'cn-gone', apiKeyEnv: 'FOREMAN_TEST_HEALTH_KEY' };
      await refreshAll(root, async () => [conn('cn-gone', ref)]);
      assert.ok(cachedHealth('cn-gone'));

      await refreshAll(root, async () => { throw new Error('unreadable'); });
      assert.ok(cachedHealth('cn-gone'), 'a failed listing changes nothing');

      await refreshAll(root, async () => []);
      assert.equal(cachedHealth('cn-gone'), null);
    });
  });
});

test('endpointModels: a cold cache probes; a fresh one answers without asking again', async () => {
  const ep = await endpoint(['m1']);
  try {
    await withRoot(async (root) => {
      const ref = { kind: 'openai-compatible' as const, id: 'pr-models', baseUrl: ep.url };
      const resolved = await resolveProvider(ref, root);
      assert.deepEqual((await endpointModels(ref, resolved))?.map((m) => m.id), ['m1']);
      assert.equal(ep.hits(), 1);
      assert.deepEqual((await endpointModels(ref, resolved))?.map((m) => m.id), ['m1']);
      assert.equal(ep.hits(), 1, 'a fresh entry is read, not re-probed');
      // Stale: the next read waits on a live probe.
      await endpointModels(ref, resolved, 0);
      assert.equal(ep.hits(), 2);
    });
  } finally {
    await ep.close();
  }
});

test('endpointModels: a connection probe and a project ref to the same endpoint share one entry', async () => {
  const ep = await endpoint(['shared']);
  try {
    await withRoot(async (root) => {
      const ref = { kind: 'openai-compatible' as const, id: 'pr-shared', baseUrl: ep.url };
      await refreshHealth(conn('cn-shared', ref), root);
      assert.equal(ep.hits(), 1);
      const models = await endpointModels(ref, await resolveProvider(ref, root));
      assert.deepEqual(models?.map((m) => m.id), ['shared']);
      assert.equal(ep.hits(), 1);
    });
  } finally {
    await ep.close();
  }
});
