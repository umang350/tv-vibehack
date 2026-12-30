# Ensemble

Put several coding agents on one task. Ensemble is a local web page that runs Claude Code, Codex
and Gemini CLI side by side on your project. One agent plans, they build at the same time, and
another reviews the combined result.

## Start

You need Node 20+, git, and at least one agent CLI installed and signed in. macOS, Linux or WSL.
There is nothing to `npm install`.

```bash
cd ensemble
npm start -- /path/to/your/project
```

Open http://localhost:4321. Agents use the accounts you are already signed in to, and each one's
usage counts against that account.

## How a task runs

1. **Plan.** The lead reads the project and splits the task into parts with an owner for each. You
   can edit the parts, reassign them or ask for a new plan. Nobody changes code until you start.
2. **Build.** Each part runs in its own git worktree. Independent parts run at the same time, one
   per agent. Finished parts are merged into a shared branch, and parts that depend on them start
   from there. If a merge conflicts, the agent whose part it is resolves it.
3. **Shared notes.** Each agent leaves a summary that later parts receive. Notes you post go to
   every part that starts after them; they don't interrupt one that is already running.
4. **Review.** The reviewer checks the combined change. Findings are fixed by another agent and
   reviewed once more. Anything still open is shown to you.
5. **Result.** The work is on a branch named `ensemble/<date>-<id>`. Your checkout is never touched;
   you decide when to merge.

If a part fails or you stop the task, **Continue** picks up from there and keeps finished parts.

## Good to know

- Agents work from your last commit. Uncommitted changes, and ignored files such as `node_modules`
  or `.env`, are not in their copies.
- With "Let agents run commands" on, Claude Code and Gemini CLI run commands on your computer
  without asking and without a sandbox. Use it for projects and tasks you trust. Codex always uses
  its `workspace-write` sandbox.
- Git hooks are skipped for Ensemble's own commits and merges. They run as usual when you merge.
- The server only listens on your own computer and refuses requests from other websites.
- An agent is stopped after 45 minutes on one part.

## Add another agent

Any CLI that takes a prompt and edits files can join. Create `~/.ensemble/agents.json`:

```json
{
  "aider": {
    "name": "Aider",
    "command": "aider",
    "args": ["--yes-always", "--no-auto-commits", "--message", "{prompt}"],
    "readArgs": ["--dry-run", "--yes-always", "--message", "{prompt}"]
  }
}
```

`{prompt}` is replaced with the instructions; leave it out to send them on standard input.
`readArgs` is used for planning and reviewing.

## Settings and files

| Variable | Default | |
|---|---|---|
| `PORT` | `4321` | Where the page is served |
| `ENSEMBLE_HOME` | `~/.ensemble` | Tasks, logs and working copies |

`lib/engine.js` runs tasks, `lib/agents.js` launches the CLIs, `lib/prompts.js` holds what agents are
told, and `public/` is the page. `npm test` runs everything against scripted agents and needs no
accounts. The Familjen Grotesk typeface is under the SIL Open Font License
(`public/FONT-LICENSE-OFL.txt`).
