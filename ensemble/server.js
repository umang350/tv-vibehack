#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCommand, killAll, loadKinds } from './lib/agents.js';
import { Engine, UserError } from './lib/engine.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8' };
const FILES = new Set(['index.html', 'app.js', 'style.css', 'icon.svg', 'familjen-grotesk.woff2', 'FONT-LICENSE-OFL.txt']);
const expand = (p) => (typeof p === 'string' ? p.trim().replace(/^~(?=\/|$)/, os.homedir()) : p);

export function createServer({ dataDir, project = '', timeoutMs }) {
  const kinds = loadKinds(dataDir);
  const engine = new Engine({ dataDir, kinds, timeoutMs });
  const listeners = new Set();
  const broadcast = (event, data) => {
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    listeners.forEach((res) => res.write(message));
  };
  for (const event of ['run', 'log', 'removed']) engine.on(event, (data) => broadcast(event, data));

  const routes = {
    'GET setup': () => ({
      project,
      kinds: Object.entries(kinds).map(([id, k]) => ({ id, name: k.name, install: k.install, installed: Boolean(findCommand(k.command)) })),
    }),
    'POST runs': (_, body) => engine.create({ ...body, repo: expand(body.repo) }),
    'GET runs/:id/log/:step': ([id, step]) => engine.log(id, step),
    'GET runs/:id/diff': async ([id]) => ({ diff: await engine.diff(id) }),
    'GET runs/:id/diff/:step': async ([id, step]) => ({ diff: await engine.diff(id, step) }),
    'POST runs/:id/approve': ([id], body) => engine.approve(id, body.parts),
    'POST runs/:id/replan': ([id], body) => engine.replan(id, body.feedback),
    'POST runs/:id/note': ([id], body) => engine.note(id, body.text),
    'POST runs/:id/stop': ([id]) => engine.stop(id),
    'POST runs/:id/resume': ([id]) => engine.resume(id),
    'POST runs/:id/remove': ([id]) => engine.remove(id),
  };
  const table = Object.entries(routes).map(([key, handler]) => {
    const [method, pattern] = key.split(' ');
    return { method, handler, re: new RegExp(`^/api/${pattern.replace(/:\w+/g, '([\\w-]+)')}$`) };
  });

  const server = http.createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data ?? {}));
    };
    try {
      // This server starts programs, so other websites must not be able to reach it:
      // the Host check stops DNS rebinding, the Origin and JSON checks stop cross-site posts.
      const { port } = server.address();
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      const { host, origin } = req.headers;
      if (!hosts.includes(host) || (origin && !hosts.some((h) => origin === `http://${h}`))) return send(403, { error: 'Only pages on this computer can use Ensemble.' });

      const { pathname } = new URL(req.url, 'http://localhost');
      if (pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write(`event: runs\ndata: ${JSON.stringify(engine.list())}\n\n`);
        listeners.add(res);
        return res.on('close', () => listeners.delete(res));
      }
      if (pathname.startsWith('/api/')) {
        const route = table.find((r) => r.method === req.method && r.re.test(pathname));
        if (!route) return send(404, { error: 'Not found' });
        let body = {};
        if (req.method === 'POST') {
          if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return send(415, { error: 'Send JSON.' });
          let raw = '';
          for await (const chunk of req.setEncoding('utf8')) {
            raw += chunk;
            if (raw.length > 1e6) return send(413, { error: 'That is too long.' });
          }
          try { body = JSON.parse(raw || '{}'); } catch { body = null; }
          if (!body || typeof body !== 'object') return send(400, { error: 'That request was not valid JSON.' });
        }
        return send(200, await route.handler(pathname.match(route.re).slice(1), body));
      }
      const name = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (req.method !== 'GET' || !FILES.has(name)) return send(404, { error: 'Not found' });
      const file = await readFile(path.join(PUBLIC, name));
      res.writeHead(200, {
        'content-type': TYPES[path.extname(name)], 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(file);
    } catch (err) {
      if (!(err instanceof UserError)) console.error(err);
      if (!res.headersSent) send(err instanceof UserError ? 400 : 500, { error: err.message });
    }
  });
  return { server, engine };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4321;
  const { server } = createServer({
    dataDir: process.env.ENSEMBLE_HOME || path.join(os.homedir(), '.ensemble'),
    project: process.argv[2] ? path.resolve(expand(process.argv[2])) : '',
  });
  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${port} is taken. Try PORT=${port + 1} npm start.` : err.message);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => console.log(`Ensemble is running at http://localhost:${port}`));
  process.on('exit', killAll);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
}
