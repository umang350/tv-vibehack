import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createServer } from '../server.js';
import { sandbox, settle, team } from './helpers.js';

async function start(t, scenario) {
  const box = sandbox(t, scenario);
  const { server, engine } = createServer({ dataDir: box.dataDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const { port } = server.address();
  const call = (method, url, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', method, path: url, headers: { 'content-type': 'application/json', ...headers } }, async (res) => {
      let raw = '';
      for await (const c of res) raw += c;
      resolve({ status: res.statusCode, raw, json: () => JSON.parse(raw) });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  return { box, engine, call };
}

test('other sites cannot reach the server', async (t) => {
  const { call } = await start(t, '{}');
  assert.equal((await call('GET', '/api/setup')).status, 200);
  assert.equal((await call('GET', '/api/setup', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await call('POST', '/api/runs', { body: {}, headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call('POST', '/api/runs', { body: {}, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call('GET', '/../server.js')).status, 404);
});

test('serves the page and drives a task', async (t) => {
  const { box, engine, call } = await start(t, `{ plan: () => ({ steps: [{ id: 'a', title: 'A', instructions: 'x', assignee: 'fake-1' }] }), work: () => { fs.writeFileSync('a.txt', 'hello'); return 'ok'; } }`);
  assert.match((await call('GET', '/')).raw, /<title>/);
  const created = await call('POST', '/api/runs', { body: { repo: box.repo, ...team(1, { reviewer: null }) } });
  assert.equal(created.status, 200, created.raw);
  const { id } = created.json();
  await settle(engine.get(id));
  const bad = await call('POST', `/api/runs/${id}/approve`, { body: { parts: [] } });
  assert.equal(bad.status, 400);
  assert.match(bad.json().error, /no parts/);
  await call('POST', `/api/runs/${id}/approve`, { body: { parts: [{ id: 'a', title: 'A', instructions: 'x', assignee: 'fake-1' }] } });
  assert.equal(await settle(engine.get(id)), 'done');
  assert.match((await call('GET', `/api/runs/${id}/diff`)).json().diff, /\+hello/);
  assert.match((await call('GET', `/api/runs/${id}/log/part-a`)).raw, /ok/);
  assert.equal((await call('GET', '/api/runs/nope/diff')).status, 400);
});
