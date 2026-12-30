import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadKinds } from '../lib/agents.js';
import { Engine } from '../lib/engine.js';
import { parts, sandbox, settle, team, until } from './helpers.js';

const engineFor = (box) => new Engine({ dataDir: box.dataDir, kinds: loadKinds(box.dataDir) });
const APPROVE = "review: () => ({ approved: true, summary: 'Good', issues: [] })";
const step = (id, assignee, deps = []) => ({ id, title: id.toUpperCase(), instructions: `do ${id}`, assignee, depends_on: deps });
const planOf = (...steps) => `plan: () => (${JSON.stringify({ steps })})`;

async function ready(box, spec) {
  const engine = engineFor(box);
  const run = await engine.create({ repo: box.repo, ...spec });
  assert.equal(await settle(run), 'ready', run.error);
  return { engine, run };
}

test('parallel parts overlap, dependents see earlier work and notes, checkout is untouched', async (t) => {
  const box = sandbox(t, `{
    ${planOf(step('a', 'fake-1'), step('b', 'fake-2'), step('c', 'fake-1', ['a', 'b']))},
    async work({ step, prompt }) {
      if (step === 'c') {
        if (!prompt.includes('summary of a') || !prompt.includes('summary of b')) throw new Error('missing notes');
        fs.writeFileSync('c.txt', fs.readFileSync('a.txt', 'utf8') + fs.readFileSync('b.txt', 'utf8'));
        return 'c';
      }
      // a and b each wait until the other has started, so this only passes if they overlap.
      fs.writeFileSync(DIR + '/started-' + step, '');
      const other = DIR + '/started-' + (step === 'a' ? 'b' : 'a');
      for (let i = 0; !fs.existsSync(other); i++) { if (i > 400) throw new Error('not parallel'); await new Promise((r) => setTimeout(r, 20)); }
      fs.writeFileSync(step + '.txt', step);
      return 'summary of ' + step;
    },
    ${APPROVE},
  }`);
  const { engine, run } = await ready(box, team(2));
  engine.approve(run.id, parts(run));
  assert.equal(await settle(run), 'done', run.error);
  assert.equal(box.git('show', `${run.branch}:c.txt`), 'ab');
  assert.deepEqual(run.files, ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(run.review.approved, true);
  assert.equal(box.git('status', '--porcelain'), '');
  assert.equal(box.git('rev-parse', 'main'), run.base);
  // Working copies and helper branches are gone, so the result can be checked out.
  assert.equal(box.git('worktree', 'list').split('\n').length, 1);
  assert.equal(box.git('branch', '--list', 'ensemble/*'), run.branch);
  assert.match(await engine.diff(run.id, 'part-c'), /\+ab/);
  await engine.remove(run.id);
  assert.equal(box.git('branch', '--list', 'ensemble/*'), run.branch);
});

const CONFLICT = (resolve) => `{
  ${planOf(step('a', 'fake-1'), step('b', 'fake-2'))},
  async work({ step }) {
    fs.writeFileSync(DIR + '/started-' + step, '');
    while (!fs.existsSync(DIR + '/started-a') || !fs.existsSync(DIR + '/started-b')) await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync('shared.txt', 'from ' + step + '\\n');
    return 'ok';
  },
  conflict: () => { ${resolve} return 'kept both'; },
  ${APPROVE},
}`;

test('a merge conflict is resolved by the agent', async (t) => {
  const box = sandbox(t, CONFLICT("fs.writeFileSync('shared.txt', 'both\\n');"));
  const { engine, run } = await ready(box, team(2));
  engine.approve(run.id, parts(run));
  assert.equal(await settle(run), 'done', run.error);
  assert.equal(box.git('show', `${run.branch}:shared.txt`), 'both');
});

test('leftover conflict markers fail the part and leave the result clean', async (t) => {
  const box = sandbox(t, CONFLICT(''));
  const { engine, run } = await ready(box, team(2));
  engine.approve(run.id, parts(run));
  assert.equal(await settle(run), 'failed');
  assert.match(run.steps.find((s) => s.status === 'failed').error, /Conflict markers/);
  assert.match(box.git('show', `${run.branch}:shared.txt`), /^from [ab]$/);
});

test('review findings are fixed by someone else and reviewed again', async (t) => {
  const box = sandbox(t, `{
    ${planOf(step('a', 'fake-1'))},
    work: () => { fs.writeFileSync('a.txt', 'bug'); return 'ok'; },
    review: ({ prompt }) => prompt.includes('+fixed')
      ? { approved: true, summary: 'Good', issues: [] }
      : { approved: false, summary: 'Bug', issues: [{ title: 'Wrong text', detail: 'a.txt' }] },
    fix: ({ prompt }) => { if (!prompt.includes('Wrong text')) throw new Error('no issue'); fs.writeFileSync('a.txt', 'fixed'); return 'done'; },
  }`);
  const { engine, run } = await ready(box, team(2));
  engine.approve(run.id, parts(run));
  assert.equal(await settle(run), 'done', run.error);
  assert.deepEqual(run.steps.map((s) => `${s.kind}:${s.agent}`), ['plan:fake-1', 'work:fake-1', 'review:fake-2', 'fix:fake-1', 'review:fake-2']);
  assert.equal(run.review.approved, true);
  assert.equal(box.git('show', `${run.branch}:a.txt`), 'fixed');
});

test('stops after two reviews and keeps the open findings', async (t) => {
  const box = sandbox(t, `{
    ${planOf(step('a', 'fake-1'))},
    work: () => { fs.writeFileSync('a.txt', 'x'); return 'ok'; },
    fix: () => 'could not',
    review: () => ({ approved: false, summary: 'Bug', issues: [{ title: 'Still wrong', detail: '' }] }),
  }`);
  const { engine, run } = await ready(box, team(2));
  engine.approve(run.id, parts(run));
  assert.equal(await settle(run), 'done');
  assert.equal(run.steps.filter((s) => s.kind === 'review').length, 2);
  assert.equal(run.review.issues[0].title, 'Still wrong');
});

test('a failed part can be continued without redoing finished parts', async (t) => {
  const box = sandbox(t, `{
    ${planOf(step('a', 'fake-1'), step('b', 'fake-2', ['a']))},
    work({ step }) {
      fs.appendFileSync(DIR + '/calls', step);
      if (step === 'b' && !fs.existsSync(DIR + '/tried')) { fs.writeFileSync(DIR + '/tried', ''); fs.writeFileSync('junk.txt', ''); throw new Error('boom'); }
      fs.writeFileSync(step + '.txt', step);
      return 'ok';
    },
    ${APPROVE},
  }`);
  const { engine, run } = await ready(box, team(2));
  engine.approve(run.id, parts(run));
  assert.equal(await settle(run), 'failed');
  assert.match(run.steps.at(-1).error, /boom/);
  engine.resume(run.id);
  assert.equal(await settle(run), 'done', run.error);
  assert.equal(readFileSync(path.join(box.dir, 'calls'), 'utf8'), 'abb');
  assert.deepEqual(run.files, ['a.txt', 'b.txt']);
});

test('stop ends the agent and anything it launched; the task can continue after a restart', async (t) => {
  const box = sandbox(t, `{
    ${planOf(step('a', 'fake-1'))},
    async work() {
      if (fs.existsSync(DIR + '/go')) { fs.writeFileSync('a.txt', 'a'); return 'ok'; }
      const { spawn } = await import('node:child_process');
      fs.writeFileSync(DIR + '/pid', String(spawn('sleep', ['600']).pid));
      await new Promise((r) => setTimeout(r, 600000));
    },
    ${APPROVE},
  }`);
  const { engine, run } = await ready(box, team(1, { reviewer: null }));
  engine.approve(run.id, parts(run));
  const pidFile = path.join(box.dir, 'pid');
  await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8'));
  await engine.stop(run.id);
  assert.equal(run.status, 'stopped');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  // A killed orphan can linger as a zombie in containers without an init process.
  await until(() => {
    try { process.kill(pid, 0); } catch { return true; }
    try { return / Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
  });

  // Pretend the server died mid-run.
  const file = path.join(box.dataDir, 'runs', run.id, 'run.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.status = 'working';
  saved.steps.at(-1).status = 'running';
  writeFileSync(file, JSON.stringify(saved));
  writeFileSync(path.join(box.dir, 'go'), '');
  const second = engineFor(box);
  const again = second.get(run.id);
  assert.equal(again.status, 'stopped');
  second.resume(run.id);
  assert.equal(await settle(again), 'done', again.error);
  assert.deepEqual(again.files, ['a.txt']);
});

test('a bad plan gets one correction, and edits made while planning are dropped', async (t) => {
  const box = sandbox(t, `{
    plan: ({ prompt }) => {
      fs.writeFileSync('sneaky.txt', '');
      return { steps: [{ id: 'a', title: 'A', instructions: 'x', assignee: prompt.includes('could not be used') ? 'fake-1' : 'nobody' }] };
    },
    work: () => 'nothing to do',
  }`);
  const { engine, run } = await ready(box, team(1));
  engine.approve(run.id, parts(run));
  assert.equal(await settle(run), 'done', run.error);
  assert.deepEqual(run.files, []);
});

test('feedback on the plan reaches the next plan', async (t) => {
  const box = sandbox(t, `{ plan: ({ prompt }) => ({ steps: [{ id: 'a', title: prompt.includes('use blue') ? 'Blue' : 'Red', instructions: 'x', assignee: 'fake-1' }] }) }`);
  const { engine, run } = await ready(box, team(1));
  assert.equal(run.steps[1].title, 'Red');
  engine.replan(run.id, 'use blue');
  assert.equal(await settle(run), 'ready');
  assert.equal(run.steps[1].title, 'Blue');
});

test('refuses unusable input', async (t) => {
  const box = sandbox(t, '{}');
  const engine = engineFor(box);
  await assert.rejects(engine.create({ repo: box.dir, ...team(1) }), /not inside a git repository/);
  await assert.rejects(engine.create({ repo: 'relative', ...team(1) }), /full path/);
  await assert.rejects(engine.create({ repo: box.repo, ...team(1), members: [{ kind: 'fake', model: '--evil' }] }), /not a model name/);
  await assert.rejects(engine.create({ repo: box.repo, ...team(1), members: [{ kind: 'constructor' }] }), /not available/);
});
