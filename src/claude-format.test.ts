import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { claudeFormatProblem } from './claude-format.js';

test('a server is asked whether it accepts Claude\'s format', async (t) => {
  let answer: { status: number; body?: string; location?: string; everywhere?: boolean } = { status: 400 };
  const seen: Array<{ url?: string; auth?: string; key?: unknown }> = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, key: req.headers['x-api-key'] });
    if (req.url !== '/v1/messages' && !answer.everywhere) { res.writeHead(404); res.end(); return; }
    res.writeHead(answer.status, answer.location ? { location: answer.location } : {});
    res.end(answer.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (a: typeof answer, fresh = true) => { answer = a; return (await claudeFormatProblem(url, 'k', { fresh }))?.state ?? null; };

  assert.equal(await ask({ status: 404 }), 'unsupported');
  assert.equal(await ask({ status: 404, body: '{"error":{"code":"unknown_url"}}' }), 'unsupported');
  assert.equal(await ask({ status: 405 }), 'unsupported');
  assert.equal(await ask({ status: 200, body: '<html>' }), 'unsupported');
  assert.equal(await ask({ status: 302, location: `${url}/elsewhere` }), 'unsupported');
  assert.ok(seen.every((r) => r.url === '/v1/messages'), 'the key does not follow a redirect');
  assert.equal(await ask({ status: 404, body: '{"type":"error","error":{"type":"not_found_error"}}' }), 'unsupported');
  assert.equal(await ask({ status: 401 }), 'no-key');
  assert.equal(await ask({ status: 502 }), 'unreachable');
  assert.equal(await ask({ status: 400, body: 'plain HTTP sent to HTTPS port' }), 'unsupported');
  assert.equal(await ask({ status: 400, body: '{"error":"bad"}', everywhere: true }), 'unsupported', 'it complains about any page');
  assert.equal(await ask({ status: 422, body: '{"detail":[]}' }), null, 'in its own words, and only about this page');
  assert.equal(seen[0].auth, 'Bearer k');
  assert.equal(await ask({ status: 404 }, false), null, 'a yes is remembered for a while');
  assert.equal((await claudeFormatProblem('http://127.0.0.1:1', undefined))?.state, 'unreachable');
  assert.equal((await claudeFormatProblem('not a url', undefined))?.state, 'unreachable');
});
