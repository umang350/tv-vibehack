import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadKinds, runAgent } from '../lib/agents.js';
import { checkPlan, checkReview, extractJson } from '../lib/plan.js';
import { sandbox } from './helpers.js';

// Runs a built-in adapter against a script that prints recorded output.
async function replay(t, id, events, exit = 0) {
  const box = sandbox(t, '{}');
  const bin = path.join(box.dir, 'cli');
  writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\ncat <<'EOF'\n${events.map((e) => JSON.stringify(e)).join('\n')}\nEOF\necho oops >&2\nexit ${exit}\n`);
  chmodSync(bin, 0o755);
  const log = [];
  const kind = { ...loadKinds(box.dataDir)[id], command: bin };
  const result = runAgent({ kind, mode: 'edit', prompt: 'hi', cwd: box.repo, signal: new AbortController().signal, timeoutMs: 10000, onEvent: (type, text) => log.push([type, text]) });
  return { log, text: await result };
}

test('reads Claude Code output', async (t) => {
  const { log, text } = await replay(t, 'claude', [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking' }, { type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'All done' },
  ]);
  assert.deepEqual(log, [['text', 'Looking'], ['tool', 'Read a.js']]);
  assert.equal(text, 'All done');
  await assert.rejects(replay(t, 'claude', [{ type: 'result', is_error: true, result: 'No credit' }]), /No credit/);
});

test('reads Codex output; reconnect notices are not fatal', async (t) => {
  const { log, text } = await replay(t, 'codex', [
    { type: 'thread.started', thread_id: 'x' },
    { type: 'error', message: 'Reconnecting... 1/5' },
    { type: 'item.started', item: { type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'a.js', kind: 'add' }] } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
    { type: 'turn.completed', usage: {} },
  ]);
  assert.deepEqual(log.map((l) => l[1]), ['Reconnecting... 1/5', '$ ls', 'Edit a.js', 'Done']);
  assert.equal(text, 'Done');
  await assert.rejects(replay(t, 'codex', [{ type: 'turn.failed', error: { message: 'Usage limit' } }]), /Usage limit/);
});

test('joins Gemini message fragments', async (t) => {
  const { log, text } = await replay(t, 'gemini', [
    { type: 'message', role: 'user', content: 'hi' },
    { type: 'message', role: 'assistant', content: 'Let me ', delta: true },
    { type: 'message', role: 'assistant', content: 'look', delta: true },
    { type: 'tool_use', tool_name: 'read_file', parameters: { path: 'a.js' } },
    { type: 'message', role: 'assistant', content: 'Done', delta: true },
    { type: 'result', status: 'success' },
  ]);
  assert.deepEqual(log, [['text', 'Let me look'], ['tool', 'read_file a.js'], ['text', 'Done']]);
  assert.equal(text, 'Done');
});

test('a crash reports what the CLI printed', async (t) => {
  await assert.rejects(replay(t, 'codex', [], 1), /oops/);
});

test('finds JSON inside prose and code fences', () => {
  assert.deepEqual(extractJson('I used {braces} here.\n```json\n{"steps":[{"t":"a } b"}]}\n```', (v) => v.steps), { steps: [{ t: 'a } b' }] });
  assert.equal(extractJson('nothing { here'), null);
});

test('rejects plans that cannot run', () => {
  const p = (id, deps = [], assignee = 'x-1') => ({ id, title: id, instructions: id, assignee, depends_on: deps });
  assert.throws(() => checkPlan([p('a', ['b']), p('b', ['a'])], ['x-1']), /circle/);
  assert.throws(() => checkPlan([p('a'), p('a')], ['x-1']), /share/);
  assert.throws(() => checkPlan([p('a', ['z'])], ['x-1']), /does not exist/);
  assert.throws(() => checkPlan([p('../a')], ['x-1']), /usable/);
  assert.throws(() => checkReview({ approved: false, issues: [] }), /without listing/);
});
