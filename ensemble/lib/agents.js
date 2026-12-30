// Knows how to launch each coding CLI headlessly and read its output.
import { spawn } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import path from 'node:path';

// Modes: read (look only), edit (change files), full (change files and run commands).
const BUILT_IN = {
  claude: {
    name: 'Claude Code',
    command: 'claude',
    install: 'npm install -g @anthropic-ai/claude-code',
    args(mode, model) {
      const args = ['-p', '--output-format', 'stream-json', '--verbose'];
      if (model) args.push('--model', model);
      if (mode === 'read') args.push('--strict-mcp-config', '--tools', 'Read,Grep,Glob');
      else args.push('--permission-mode', 'acceptEdits');
      if (mode === 'full') args.push('--allowedTools', 'Bash');
      return args;
    },
    parser: claudeParser,
  },
  codex: {
    name: 'Codex',
    command: 'codex',
    install: 'npm install -g @openai/codex',
    args(mode, model) {
      const args = ['exec', '--json', '--skip-git-repo-check'];
      args.push('--sandbox', mode === 'read' ? 'read-only' : 'workspace-write');
      if (model) args.push('--model', model);
      return [...args, '-'];
    },
    parser: codexParser,
  },
  gemini: {
    name: 'Gemini CLI',
    command: 'gemini',
    install: 'npm install -g @google/gemini-cli',
    args(mode, model) {
      const approval = { read: 'plan', edit: 'auto_edit', full: 'yolo' }[mode];
      const args = ['-p', '', '--output-format', 'stream-json', '--skip-trust', '--approval-mode', approval];
      if (model) args.push('--model', model);
      return args;
    },
    parser: geminiParser,
  },
};

// Extra CLIs come from agents.json in the data folder, never from the web page.
export function loadKinds(dataDir) {
  const kinds = { ...BUILT_IN };
  let custom;
  try {
    custom = JSON.parse(readFileSync(path.join(dataDir, 'agents.json'), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return kinds;
    throw new Error(`Could not read ${path.join(dataDir, 'agents.json')}: ${err.message}`);
  }
  for (const [id, c] of Object.entries(custom)) {
    if (!/^[a-z][a-z0-9]*$/.test(id) || typeof c.command !== 'string' || !Array.isArray(c.args)) {
      throw new Error(`agents.json: "${id}" needs a lowercase name, a "command" and an "args" list.`);
    }
    kinds[id] = {
      name: c.name || id,
      command: c.command,
      install: '',
      args: (mode) => (mode === 'read' && c.readArgs) || c.args,
      parser: textParser,
    };
  }
  return kinds;
}

export function findCommand(command) {
  const candidates = command.includes(path.sep)
    ? [command]
    : (process.env.PATH || '').split(path.delimiter).map((dir) => path.join(dir, command));
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* keep looking */ }
  }
  return null;
}

// Each parser gets decoded lines and reports events. `final()` is the agent's closing message.
function claudeParser(emit) {
  let text = '';
  let failure = '';
  return {
    line(e) {
      if (e.type === 'assistant') {
        for (const part of e.message?.content ?? []) {
          if (part.type === 'text' && part.text.trim()) emit('text', (text = part.text));
          if (part.type === 'tool_use') emit('tool', describe(part.name, part.input));
        }
      } else if (e.type === 'result') {
        if (e.is_error) failure = e.result || e.errors?.join('\n') || e.subtype || 'Claude Code reported an error.';
        else if (e.result) text = e.result;
      }
    },
    final: () => text,
    failure: () => failure,
  };
}

function codexParser(emit) {
  let text = '';
  let failure = '';
  return {
    line(e) {
      const item = e.item;
      if (e.type === 'item.started' && item?.type === 'command_execution') emit('tool', `$ ${item.command}`);
      if (e.type === 'item.completed' && item) {
        if (item.type === 'agent_message') emit('text', (text = item.text));
        if (item.type === 'file_change') {
          emit('tool', `Edit ${(item.changes ?? []).map((c) => c.path).join(', ')}`);
        }
        if (item.type === 'mcp_tool_call') emit('tool', `${item.server}: ${item.tool}`);
      }
      if (e.type === 'turn.failed') failure = e.error?.message || 'Codex could not finish its turn.';
      // Plain "error" events include reconnect notices, so they are logged but not fatal.
      if (e.type === 'error') emit('error', e.message || 'Codex reported an error.');
    },
    final: () => text,
    failure: () => failure,
  };
}

function geminiParser(emit) {
  let text = '';
  let pending = '';
  let failure = '';
  const flush = () => {
    if (pending.trim()) emit('text', (text = pending));
    pending = '';
  };
  return {
    line(e) {
      if (e.type === 'message') {
        if (e.role === 'assistant') pending += e.content ?? '';
        return;
      }
      flush();
      if (e.type === 'tool_use') emit('tool', describe(e.tool_name, e.parameters));
      if (e.type === 'error') emit('error', e.message || 'Gemini reported an error.');
      if (e.type === 'result' && e.status === 'error') failure = e.error?.message || 'Gemini could not finish.';
    },
    final: () => (flush(), text),
    failure: () => failure,
  };
}

function textParser(emit) {
  const lines = [];
  return {
    line(e) {
      const value = typeof e === 'string' ? e : JSON.stringify(e);
      lines.push(value);
      if (value.trim()) emit('text', value);
    },
    raw: true,
    final: () => lines.join('\n'),
    failure: () => '',
  };
}

function describe(name, input = {}) {
  const detail = input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.description ?? '';
  return `${name} ${String(detail)}`.trim().slice(0, 400);
}

const children = new Set();
const kill = (child, sig) => {
  try { process.kill(-child.pid, sig); } catch { /* already gone */ }
};
export const killAll = () => children.forEach((child) => kill(child, 'SIGKILL'));

export function runAgent({ kind, model, mode, prompt, cwd, onEvent, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Stopped'));
    const bin = findCommand(kind.command);
    if (!bin) return reject(new Error(`${kind.name} is not installed. ${kind.install && `Install it with: ${kind.install}`}`));

    let args = kind.args(mode, model);
    const promptInArgs = args.some((a) => a.includes('{prompt}'));
    // A function replacement keeps "$&" and friends in the prompt literal.
    args = args.map((a) => a.replaceAll('{prompt}', () => prompt));

    const env = { ...process.env };
    delete env.CLAUDECODE; // Lets Ensemble itself be started from inside Claude Code.
    // Its own process group, so stopping also stops whatever the agent launched.
    const child = spawn(bin, args, { cwd, env, detached: true });
    children.add(child);

    const parser = kind.parser(onEvent);
    let buffer = '';
    let stderr = '';
    let ended = '';
    const onLine = (line) => {
      if (parser.raw) return parser.line(line);
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { return onEvent('text', line); }
      if (event && typeof event === 'object') parser.line(event);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.stdin.on('error', () => {}); // The CLI may exit before reading its prompt.
    child.stdin.end(promptInArgs ? '' : prompt);

    let force;
    const end = (reason) => {
      ended ||= reason;
      kill(child, 'SIGTERM');
      force = setTimeout(() => kill(child, 'SIGKILL'), 4000);
    };
    const onAbort = () => end('Stopped');
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => end(`Took longer than ${Math.round(timeoutMs / 60000)} minutes`), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(force);
      signal.removeEventListener('abort', onAbort);
      children.delete(child);
    };

    child.on('error', (err) => { cleanup(); reject(err); });
    child.on('close', (code) => {
      cleanup();
      kill(child, 'SIGKILL'); // Leftover background processes from the agent's group.
      if (buffer) onLine(buffer);
      const text = parser.final();
      const problem = ended || parser.failure() || (code !== 0 && (stderr.trim() || `${kind.name} exited with code ${code}.`));
      if (problem) reject(new Error(problem));
      else resolve(text);
    });
  });
}
