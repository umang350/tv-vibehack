import { execFile } from 'node:child_process';

export class GitError extends Error {}

export function git(cwd, ...args) {
  return new Promise((resolve, reject) => {
    // Hooks are off: intermediate commits happen in bare worktrees without installed dependencies.
    execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', ...args],
      { cwd, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' } },
      (err, stdout, stderr) => {
        if (err) reject(new GitError((stderr || stdout || err.message).trim()));
        else resolve(stdout.trimEnd());
      });
  });
}

export const tryGit = (cwd, ...args) => git(cwd, ...args).catch(() => null);

export async function inspectRepo(dir) {
  const root = await tryGit(dir, 'rev-parse', '--show-toplevel');
  if (!root) throw new GitError(`${dir} is not inside a git repository. Run "git init" there and commit your files first.`);
  const base = await tryGit(root, 'rev-parse', '--verify', 'HEAD');
  if (!base) throw new GitError(`${root} has no commits yet. Make a first commit, then start again.`);
  const branch = (await tryGit(root, 'symbolic-ref', '--short', 'HEAD')) || base.slice(0, 8);
  const dirty = Boolean(await git(root, 'status', '--porcelain'));
  return { root, base, branch, dirty };
}

// Falls back to a neutral identity when the user has not configured one.
export async function commitAll(cwd, message) {
  await git(cwd, 'add', '-A');
  if (!(await git(cwd, 'status', '--porcelain')) && !(await tryGit(cwd, 'rev-parse', '--verify', 'MERGE_HEAD'))) return;
  await git(cwd, ...(await identity(cwd)), 'commit', '-q', '-m', message);
}

export async function identity(cwd) {
  if (await tryGit(cwd, 'var', 'GIT_COMMITTER_IDENT') && await tryGit(cwd, 'config', 'user.email')) return [];
  return ['-c', 'user.name=Ensemble', '-c', 'user.email=ensemble@localhost'];
}

export const changedFiles = async (cwd, from, to) =>
  (await git(cwd, 'diff', '--name-only', from, to)).split('\n').filter(Boolean);
