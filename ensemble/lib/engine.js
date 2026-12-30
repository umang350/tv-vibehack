// Runs a task from plan to reviewed branch.
//
// Every part gets its own worktree, branched from the shared result so far. Finished parts are
// merged into the result one at a time. The user's checkout is never touched.
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runAgent } from './agents.js';
import { changedFiles, commitAll, git, identity, inspectRepo, tryGit } from './git.js';
import { checkPlan, checkReview, extractJson } from './plan.js';
import * as prompts from './prompts.js';

const MAX_REVIEWS = 2;
const ACTIVE = ['planning', 'working', 'reviewing'];

export class UserError extends Error {}
const need = (ok, message) => { if (!ok) throw new UserError(message); };

export class Engine extends EventEmitter {
  constructor({ dataDir, kinds, timeoutMs = 45 * 60000 }) {
    super();
    this.kinds = kinds;
    this.timeoutMs = timeoutMs;
    this.runsDir = path.join(dataDir, 'runs');
    this.runs = new Map();
    this.live = new Map(); // run id -> { abort, done }
    mkdirSync(this.runsDir, { recursive: true });
    for (const id of readdirSync(this.runsDir)) this.#load(id);
  }

  #load(id) {
    let run;
    try { run = JSON.parse(readFileSync(path.join(this.runsDir, id, 'run.json'), 'utf8')); } catch { return; }
    this.runs.set(id, run);
    if (!ACTIVE.includes(run.status)) return;
    for (const s of run.steps) if (s.status === 'running') Object.assign(s, { status: 'failed', error: 'Ensemble closed while this was running.' });
    run.status = 'stopped';
    this.#save(run);
  }

  #save(run) {
    if (!this.runs.has(run.id)) return;
    const file = path.join(this.runsDir, run.id, 'run.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(run, null, 1));
    renameSync(`${file}.tmp`, file);
    this.emit('run', run);
  }

  #dir = (run, ...rest) => path.join(this.runsDir, run.id, ...rest);
  #result = (run) => this.#dir(run, 'result');
  #member = (run, id) => run.members.find((m) => m.id === id);

  get(id) {
    const run = this.runs.get(id);
    need(run, 'That task no longer exists.');
    return run;
  }

  list = () => [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt);

  log(id, stepId) {
    const run = this.get(id);
    need(run.steps.some((s) => s.id === stepId), 'No such part.');
    try {
      return readFileSync(this.#dir(run, `${stepId}.log`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch { return []; }
  }

  async diff(id, stepId) {
    const run = this.get(id);
    if (stepId) {
      const step = run.steps.find((s) => s.id === stepId);
      need(step, 'No such part.');
      return step.commit ? git(run.repo, 'diff', step.base, step.commit) : '';
    }
    return (await tryGit(run.repo, 'diff', run.base, run.branch)) ?? '';
  }

  async create({ task, repo, members, lead, reviewer, commands }) {
    task = String(task ?? '').trim();
    need(task, 'Describe the task first.');
    need(typeof repo === 'string' && path.isAbsolute(repo) && existsSync(repo), 'Enter the full path of a project folder on this computer.');
    need(Array.isArray(members) && members.length && members.length <= 8, 'Pick between one and eight agents.');
    const counts = {};
    const seated = members.map((m) => {
      need(Object.hasOwn(this.kinds, m?.kind), 'One of those agents is not available.');
      const model = String(m.model ?? '').trim();
      need(!model || /^[\w][\w.:/@[\]-]*$/.test(model), `"${model}" is not a model name.`);
      counts[m.kind] = (counts[m.kind] ?? 0) + 1;
      return { id: `${m.kind}-${counts[m.kind]}`, kind: m.kind, kindName: this.kinds[m.kind].name, model };
    });
    need(seated[lead], 'Choose who leads.');
    need(reviewer === null || seated[reviewer], 'Choose who reviews.');
    let info;
    try { info = await inspectRepo(repo); } catch (err) { throw new UserError(err.message); }

    const id = `${new Date().toISOString().slice(0, 10)}-${randomBytes(3).toString('hex')}`;
    const run = {
      id, task, repo: info.root, base: info.base, baseBranch: info.branch, dirty: info.dirty,
      branch: `ensemble/${id}`, members: seated, lead: seated[lead].id,
      reviewer: reviewer === null ? null : seated[reviewer].id, commands: Boolean(commands),
      status: 'planning', createdAt: Date.now(), notes: [], steps: [], review: null, files: [],
    };
    mkdirSync(this.#dir(run));
    this.runs.set(id, run);
    try {
      await git(run.repo, 'worktree', 'add', '-q', '-b', run.branch, this.#result(run), run.base);
    } catch (err) {
      this.runs.delete(id);
      rmSync(this.#dir(run), { recursive: true, force: true });
      throw new UserError(`Could not make a copy of the project: ${err.message}`);
    }
    this.#start(run);
    return run;
  }

  approve(id, parts) {
    const run = this.get(id);
    need(run.status === 'ready', 'This plan is not waiting for approval.');
    let clean;
    try { clean = checkPlan(parts, run.members.map((m) => m.id)); } catch (err) { throw new UserError(err.message); }
    this.#setParts(run, clean);
    run.approved = true;
    this.#start(run);
  }

  replan(id, feedback) {
    const run = this.get(id);
    need(run.status === 'ready', 'This plan is not waiting for approval.');
    feedback = String(feedback ?? '').trim();
    need(feedback, 'Say what should change about the plan.');
    run.notes.push({ from: 'you', text: `About the plan: ${feedback}`, at: Date.now() });
    run.steps = [];
    this.#start(run);
  }

  note(id, text) {
    const run = this.get(id);
    text = String(text ?? '').trim();
    need(text, 'Write a note first.');
    run.notes.push({ from: 'you', text: text.slice(0, 5000), at: Date.now() });
    this.#save(run);
  }

  async stop(id) {
    const live = this.live.get(this.get(id).id);
    if (!live) return;
    live.abort.abort();
    await live.done;
  }

  resume(id) {
    const run = this.get(id);
    need(['failed', 'stopped'].includes(run.status), 'There is nothing to continue.');
    run.steps = run.steps.filter((s) => s.status !== 'failed' || s.kind === 'work');
    for (const s of run.steps) if (s.status === 'failed') Object.assign(s, { status: 'waiting', error: null, startedAt: null, endedAt: null });
    this.#start(run);
  }

  // Forgets the task and its working copies. The result branch stays in the user's repository.
  async remove(id) {
    const run = this.get(id);
    await this.stop(id);
    await this.#tidy(run);
    this.runs.delete(id);
    rmSync(this.#dir(run), { recursive: true, force: true });
    this.emit('removed', id);
  }

  async #tidy(run) {
    for (const s of run.steps.filter((x) => x.kind === 'work')) await this.#dropCopy(run, s);
    await tryGit(run.repo, 'worktree', 'remove', '--force', this.#result(run));
  }

  async #dropCopy(run, step) {
    await tryGit(run.repo, 'worktree', 'remove', '--force', this.#dir(run, 'parts', step.id));
    await tryGit(run.repo, 'worktree', 'prune');
    await tryGit(run.repo, 'branch', '-D', `${run.branch}-${step.id}`);
  }

  #setParts(run, parts) {
    run.steps = [
      ...run.steps.filter((s) => s.kind === 'plan'),
      ...parts.map((p) => ({ ...p, id: `part-${p.id}`, deps: p.deps.map((d) => `part-${d}`), kind: 'work', status: 'waiting' })),
    ];
  }

  #start(run) {
    const abort = new AbortController();
    run.error = null;
    run.status = run.approved ? 'working' : 'planning';
    this.#save(run);
    const done = this.#drive(run, abort.signal)
      .catch((err) => {
        run.status = abort.signal.aborted ? 'stopped' : 'failed';
        run.error = abort.signal.aborted ? null : err.message;
      })
      .finally(() => {
        this.live.delete(run.id);
        this.#save(run);
      });
    this.live.set(run.id, { abort, done });
  }

  async #drive(run, signal) {
    // Clears a merge or edit that was cut off by a stop or a crash.
    await git(this.#result(run), 'reset', '-q', '--hard');
    await git(this.#result(run), 'clean', '-fdq');
    if (!run.approved) {
      await this.#plan(run, signal);
      run.status = 'ready';
      return;
    }
    await this.#work(run, signal);
    run.files = await changedFiles(run.repo, run.base, run.branch);
    if (run.reviewer && run.files.length) {
      run.status = 'reviewing';
      this.#save(run);
      await this.#review(run, signal);
      run.files = await changedFiles(run.repo, run.base, run.branch);
    }
    await this.#tidy(run);
    run.status = 'done';
  }

  // Runs one step with shared bookkeeping. `body` returns the closing message.
  async #perform(run, step, body) {
    Object.assign(step, { status: 'running', startedAt: Date.now(), endedAt: null, error: null });
    rmSync(this.#dir(run, `${step.id}.log`), { force: true });
    this.#save(run);
    try {
      const summary = await body();
      Object.assign(step, { status: 'done', summary, activity: null });
    } catch (err) {
      Object.assign(step, { status: 'failed', error: err.message, activity: null });
      this.#log(run, step, 'error', err.message);
      throw err;
    } finally {
      step.endedAt = Date.now();
      this.#save(run);
    }
  }

  #log(run, step, type, text) {
    const entry = { at: Date.now(), type, text: text.slice(0, 20000) };
    appendFileSync(this.#dir(run, `${step.id}.log`), `${JSON.stringify(entry)}\n`);
    this.emit('log', { run: run.id, step: step.id, entry });
  }

  #ask(run, step, signal, { mode, prompt, cwd }) {
    const member = this.#member(run, step.agent);
    const kind = this.kinds[member.kind];
    if (!kind) throw new Error(`${member.kindName} is no longer set up in agents.json.`);
    return runAgent({
      kind, model: member.model, mode, prompt, cwd, signal, timeoutMs: this.timeoutMs,
      onEvent: (type, text) => this.#log(run, step, type, text),
    });
  }

  // Asks for JSON, gives the agent one chance to correct it, and undoes any edits it made anyway.
  async #askForJson(run, step, signal, prompt, accept, check) {
    const cwd = this.#result(run);
    const head = await git(cwd, 'rev-parse', 'HEAD');
    let problem = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      let text;
      try {
        text = await this.#ask(run, step, signal, { mode: 'read', prompt: prompt(problem), cwd });
      } finally {
        await git(cwd, 'reset', '-q', '--hard', head);
        await git(cwd, 'clean', '-fdq');
      }
      const value = extractJson(text, accept);
      try {
        if (!value) throw new Error('The reply did not contain the JSON that was asked for.');
        return check(value);
      } catch (err) {
        problem = err.message;
        this.#log(run, step, 'error', problem);
      }
    }
    throw new Error(problem);
  }

  async #plan(run, signal) {
    const step = { id: 'plan', kind: 'plan', title: 'Plan the work', agent: run.lead, deps: [] };
    run.steps = [step];
    let parts;
    await this.#perform(run, step, async () => {
      parts = await this.#askForJson(run, step, signal,
        (problem) => prompts.planPrompt(run, problem),
        (v) => Array.isArray(v.steps),
        (v) => checkPlan(v.steps, run.members.map((m) => m.id)));
      return `Split the task into ${parts.length} ${parts.length === 1 ? 'part' : 'parts'}.`;
    });
    this.#setParts(run, parts);
  }

  async #work(run, signal) {
    const steps = run.steps.filter((s) => s.kind === 'work');
    const running = new Map(); // agent id -> promise
    let copying = Promise.resolve();
    let merging = Promise.resolve();
    // Git locks shared files when making worktrees, and merges must not overlap.
    const inTurn = {
      copy: (fn) => (copying = copying.catch(() => {}).then(fn)),
      merge: (fn) => (merging = merging.catch(() => {}).then(fn)),
    };
    for (;;) {
      if (!signal.aborted) {
        for (const step of steps) {
          const ready = step.status === 'waiting' && !running.has(step.agent)
            && step.deps.every((d) => steps.find((s) => s.id === d).status === 'done');
          if (!ready) continue;
          running.set(step.agent, this.#part(run, step, signal, inTurn).catch(() => {}).finally(() => running.delete(step.agent)));
        }
      }
      if (!running.size) break;
      await Promise.race(running.values());
    }
    if (signal.aborted) throw new Error('Stopped');
    const failed = steps.filter((s) => s.status === 'failed');
    if (failed.length) throw new Error(`${failed.map((s) => `"${s.title}"`).join(' and ')} did not finish.`);
  }

  #part(run, step, signal, inTurn) {
    return this.#perform(run, step, async () => {
      const cwd = this.#dir(run, 'parts', step.id);
      const branch = `${run.branch}-${step.id}`;
      await inTurn.copy(async () => {
        await this.#dropCopy(run, step); // A retry starts clean.
        step.base = await git(run.repo, 'rev-parse', run.branch);
        await git(run.repo, 'worktree', 'add', '-q', '-b', branch, cwd, step.base);
      });
      const summary = await this.#ask(run, step, signal, { mode: run.commands ? 'full' : 'edit', prompt: prompts.workPrompt(run, step), cwd });
      await commitAll(cwd, step.title);
      step.commit = await git(cwd, 'rev-parse', 'HEAD');
      step.files = await changedFiles(cwd, step.base, step.commit);
      if (step.files.length) await inTurn.merge(() => this.#merge(run, step, signal, step.commit));
      run.notes.push({ from: step.agent, about: step.title, text: summary || 'Finished without a summary.', at: Date.now() });
      return summary;
    });
  }

  async #merge(run, step, signal, commit) {
    if (signal.aborted) throw new Error('Stopped');
    const cwd = this.#result(run);
    try {
      await git(cwd, ...(await identity(cwd)), 'merge', '-q', '--no-ff', '-m', `Merge: ${step.title}`, commit);
      return;
    } catch (err) {
      const files = (await git(cwd, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
      if (!files.length) throw err;
      try {
        step.activity = 'Resolving a merge conflict';
        this.#save(run);
        this.#log(run, step, 'error', `Merge conflict in ${files.join(', ')}. Asking ${step.agent} to resolve it.`);
        await this.#ask(run, step, signal, { mode: 'edit', prompt: prompts.conflictPrompt(run, step, files), cwd });
        const unresolved = files.filter((f) => {
          try { return /^(<{7}|>{7})( |$)/m.test(readFileSync(path.join(cwd, f), 'utf8')); } catch { return false; }
        });
        if (unresolved.length) throw new Error(`Conflict markers were left in ${unresolved.join(', ')}.`);
        await commitAll(cwd, `Merge: ${step.title}`);
      } catch (inner) {
        await git(cwd, 'reset', '-q', '--hard');
        await git(cwd, 'clean', '-fdq');
        throw inner;
      }
    }
  }

  async #review(run, signal) {
    for (;;) {
      const reviews = run.steps.filter((s) => s.kind === 'review' && s.status === 'done');
      const fixes = run.steps.filter((s) => s.kind === 'fix' && s.status === 'done');
      if (reviews.length > fixes.length) {
        if (run.review.approved || reviews.length >= MAX_REVIEWS) return;
        await this.#fix(run, signal, fixes.length + 1);
        continue;
      }
      const step = { id: `review-${reviews.length + 1}`, kind: 'review', title: reviews.length ? 'Review the fixes' : 'Review the work', agent: run.reviewer, deps: [] };
      run.steps.push(step);
      await this.#perform(run, step, async () => {
        const diff = await this.diff(run.id);
        run.review = await this.#askForJson(run, step, signal,
          (problem) => prompts.reviewPrompt(run, step.agent, diff) + (problem ? `\n\nYour previous reply could not be used: ${problem}` : ''),
          (v) => 'approved' in v, checkReview);
        const issues = run.review.issues.map((i) => `- ${i.title}: ${i.detail}`).join('\n');
        const text = [run.review.summary, issues].filter(Boolean).join('\n\n') || 'Approved.';
        run.notes.push({ from: step.agent, about: step.title, text, at: Date.now() });
        return text;
      });
    }
  }

  async #fix(run, signal, n) {
    // Someone other than the reviewer, when there is someone else.
    const agent = run.lead !== run.reviewer ? run.lead : (run.members.find((m) => m.id !== run.reviewer) ?? run.members[0]).id;
    const cwd = this.#result(run);
    const step = {
      id: `fix-${n}`, kind: 'fix', title: 'Fix review findings', agent, deps: [],
      instructions: run.review.issues.map((i, k) => `${k + 1}. ${i.title}\n${i.detail}`).join('\n\n'),
    };
    run.steps.push(step);
    await this.#perform(run, step, async () => {
      step.base = await git(cwd, 'rev-parse', 'HEAD');
      const summary = await this.#ask(run, step, signal, { mode: run.commands ? 'full' : 'edit', prompt: prompts.fixPrompt(run, step), cwd });
      await commitAll(cwd, step.title);
      step.commit = await git(cwd, 'rev-parse', 'HEAD');
      step.files = await changedFiles(cwd, step.base, step.commit);
      run.notes.push({ from: agent, about: step.title, text: summary || 'Finished without a summary.', at: Date.now() });
      return summary;
    });
  }
}
