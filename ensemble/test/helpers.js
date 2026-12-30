import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agent.js');

// A throwaway git project plus an Ensemble data folder whose "fake" agent follows `scenario`.
export function sandbox(t, scenario) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ensemble-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'project');
  const dataDir = path.join(dir, 'data');
  mkdirSync(repo);
  mkdirSync(dataDir);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(path.join(repo, 'shared.txt'), 'original\n');
  git('add', '-A');
  git('commit', '-qm', 'first');
  const file = path.join(dir, 'scenario.mjs');
  writeFileSync(file, `import fs from 'node:fs';\nconst DIR = ${JSON.stringify(dir)};\nexport default ${scenario};\n`);
  writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify({ fake: { name: 'Fake', command: process.execPath, args: [FAKE, file] } }));
  return { dir, repo, dataDir, git };
}

export const team = (n, extra = {}) => ({
  task: 'Do it', members: Array.from({ length: n }, () => ({ kind: 'fake' })), lead: 0, reviewer: n - 1, commands: false, ...extra,
});

export async function until(check, ms = 15000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const settle = (run) => until(() => !['planning', 'working', 'reviewing'].includes(run.status)).then(() => run.status);

export const parts = (run) => run.steps.filter((s) => s.kind === 'work')
  .map((s) => ({ id: s.id.slice(5), title: s.title, instructions: s.instructions, assignee: s.agent, depends_on: s.deps.map((d) => d.slice(5)) }));
