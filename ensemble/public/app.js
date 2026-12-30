const $ = (id) => document.getElementById(id);
const COLORS = ['#2f4bd8', '#0a756d', '#8b3a8f', '#955608', '#b42a58', '#4a5a78', '#3f7019', '#6a45c4'];

// Small DOM builder. Text always goes in as text, so agent output can't inject markup.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'style') for (const [k, v] of Object.entries(value)) el.style.setProperty(k, v);
    else if (key in el && typeof value !== 'string') el[key] = value;
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(9).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined });
  } catch {
    throw new Error('Ensemble is not answering. Check that it is still running in your terminal.');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 7000);
}

// Wraps a click handler: disables the button while it works and shows any error.
const act = (fn) => async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await fn(event); } catch (err) { toast(err.message); } finally { button.disabled = false; }
};

const setup = await api('GET', 'setup').catch((err) => (toast(err.message), { kinds: [], project: '' }));
const runs = new Map();
let started = false;
let current = null; // run id, or null for the new-task page
let selected = null; // step id
let following = true; // move along with the work until the user picks a part
let tab = 'activity';
let draft = null; // the plan while the user edits it
let entries = []; // log of the selected step

const form = {
  task: '', repo: setup.project, commands: false, review: true, reviewer: 1, lead: 0,
  members: [],
};
{
  const installed = setup.kinds.filter((k) => k.installed);
  form.members = installed.slice(0, 3).map((k) => ({ kind: k.id, model: '' }));
  if (form.members.length === 1) form.members.push({ ...form.members[0] });
}

const STATUS = { planning: 'Planning', ready: 'Plan ready for you', working: 'Working', reviewing: 'Reviewing', done: 'Finished', failed: 'Needs attention', stopped: 'Stopped' };
const colorOf = (run, id) => COLORS[Math.max(0, run.members.findIndex((m) => m.id === id)) % COLORS.length];
const kindName = (id) => setup.kinds.find((k) => k.id === id)?.name ?? id;
const nameIn = (members, i) => {
  const n = members.slice(0, i + 1).filter((m) => m.kind === members[i].kind).length;
  const many = members.filter((m) => m.kind === members[i].kind).length > 1;
  return kindName(members[i].kind) + (many ? ` ${n}` : '');
};
const nameOf = (run, id) => {
  const i = run.members.findIndex((m) => m.id === id);
  return i === -1 ? (id === 'you' ? 'You' : id) : nameIn(run.members, i);
};
const duration = (s) => {
  const secs = Math.round(((s.endedAt ?? Date.now()) - s.startedAt) / 1000);
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
};

/* Task list */
function drawNav() {
  const list = [...runs.values()].sort((a, b) => b.createdAt - a.createdAt);
  $('tasks').replaceChildren(
    h('div', { class: 'brand' }, h('img', { src: 'icon.svg', alt: '' }), 'Ensemble'),
    h('button', { class: 'btn', onclick: () => open(null) }, 'New task'),
    h('ul', {}, list.map((r) => h('li', {}, h('button', { 'aria-current': r.id === current ? 'page' : null, onclick: () => open(r.id) },
      h('b', {}, r.task), h('span', { class: r.status === 'failed' ? 'bad' : '' }, STATUS[r.status]))))),
  );
}

function open(id) {
  if (location.hash.slice(1) !== (id ?? '')) history.pushState(null, '', id ? `#${id}` : location.pathname);
  current = id;
  selected = null;
  following = true;
  draft = null;
  drawNav();
  draw();
  $('main').focus({ preventScroll: true });
  scrollTo(0, 0);
}
addEventListener('popstate', () => open(runs.has(location.hash.slice(1)) ? location.hash.slice(1) : null));

function draw() {
  const run = runs.get(current);
  document.title = run ? `${STATUS[run.status]}: ${run.task.slice(0, 50)}` : 'Ensemble';
  if (run) drawRun(run);
  else drawCompose();
}

/* New task */
function drawCompose() {
  const recent = [...new Set([...runs.values()].map((r) => r.repo))];
  const { members } = form;
  form.lead = Math.min(form.lead, Math.max(0, members.length - 1));
  if (form.reviewer >= members.length) form.reviewer = members.length - 1;

  const start = act(async () => {
    const run = await api('POST', 'runs', { ...form, reviewer: form.review ? form.reviewer : null });
    form.task = '';
    runs.set(run.id, runs.get(run.id) ?? run);
    open(run.id);
  });
  const missing = setup.kinds.filter((k) => !k.installed && k.install);

  $('main').replaceChildren(h('div', { class: 'compose' },
    h('div', {},
      h('h1', {}, h('label', { for: 'task' }, 'What should they build together?')),
      h('textarea', { id: 'task', class: 'task', rows: '4', value: form.task, placeholder: 'Add CSV export to the reports page, with an API endpoint, a download button and tests.', oninput: (e) => { form.task = e.target.value; } })),
    h('label', { class: 'field' }, 'Project folder',
      h('input', { type: 'text', value: form.repo, list: 'recent', spellcheck: 'false', placeholder: '/Users/you/code/my-project', oninput: (e) => { form.repo = e.target.value; } }),
      h('datalist', { id: 'recent' }, recent.map((r) => h('option', { value: r })))),
    h('section', {},
      h('h2', {}, 'The team'),
      h('p', { class: 'soft' }, 'The lead splits up the work. You approve the plan before anyone changes code.'),
      h('div', { class: 'seats' }, members.map((m, i) => h('div', { class: 'seat staff', style: { '--part': COLORS[i] } },
        h('span', { class: 'chip' }, nameIn(members, i)),
        h('input', { type: 'text', value: m.model, 'aria-label': `Model for ${nameIn(members, i)}`, placeholder: 'Default model', spellcheck: 'false', oninput: (e) => { m.model = e.target.value; } }),
        h('label', {}, h('input', { type: 'radio', name: 'lead', checked: form.lead === i, onchange: () => { form.lead = i; } }), 'Leads'),
        h('label', {}, h('input', { type: 'radio', name: 'reviewer', disabled: !form.review, checked: form.review && form.reviewer === i, onchange: () => { form.reviewer = i; } }), 'Reviews'),
        h('button', { class: 'link', 'aria-label': `Remove ${nameIn(members, i)}`, onclick: () => {
          members.splice(i, 1);
          if (form.lead > i) form.lead--;
          if (form.reviewer > i) form.reviewer--;
          drawCompose();
        } }, 'Remove')))),
      h('div', { class: 'row', style: { 'margin-top': '14px' } }, setup.kinds.filter((k) => k.installed).map((k) => h('button', { class: 'btn', disabled: members.length >= 8, onclick: () => { members.push({ kind: k.id, model: '' }); drawCompose(); } }, `Add ${k.name}`))),
      missing.length > 0 && h('div', { class: 'soft', style: { 'margin-top': '14px' } },
        missing.map((k) => h('p', {}, `${k.name} isn't installed. To add it, run `, h('code', { class: 'cmd' }, k.install), ', sign in, and reload.')))),
    h('section', { style: { display: 'grid', gap: '12px' } },
      h('label', { class: 'option' }, h('input', { type: 'checkbox', checked: form.review, onchange: (e) => { form.review = e.target.checked; drawCompose(); } }),
        h('span', {}, 'Review the combined work and fix what the review finds')),
      h('label', { class: 'option' }, h('input', { type: 'checkbox', checked: form.commands, onchange: (e) => { form.commands = e.target.checked; } }),
        h('span', {}, 'Let agents run commands, such as tests and installs',
          h('br'), h('span', { class: 'soft' }, 'Claude Code and Gemini CLI run them on your computer without asking each time. Codex always runs commands in its own sandbox, even with this off.')))),
    h('div', {}, h('button', { class: 'btn primary', disabled: !members.length, onclick: start }, 'Plan the work'))));
}

/* A task */
const partSteps = (run) => run.steps.filter((s) => s.kind === 'work');

// Columns: the plan, one per level of dependency, then reviews and fixes in order.
function columns(run, steps) {
  const work = steps.filter((s) => s.kind === 'work');
  const level = (s, seen = []) => (seen.includes(s.id) ? 0 : Math.max(0, ...s.deps.map((d) => work.find((w) => w.id === d)).filter(Boolean).map((d) => 1 + level(d, [...seen, s.id]))));
  const levels = [];
  for (const s of work) (levels[level(s)] ??= []).push(s);
  const tail = steps.filter((s) => s.kind === 'review' || s.kind === 'fix');
  const cols = [{ name: 'Plan', steps: steps.filter((s) => s.kind === 'plan') }];
  levels.forEach((list, i) => cols.push({ name: levels.length > 1 ? `Round ${i + 1}` : 'Build', steps: list }));
  tail.forEach((s) => cols.push({ name: s.kind === 'fix' ? 'Fixes' : s.id === 'review-1' ? 'Review' : 'Second review', steps: [s] }));
  if (run.reviewer && !tail.length && run.status !== 'done') cols.push({ name: 'Review', steps: [{ id: 'coming', kind: 'coming', title: 'Review the work', agent: run.reviewer, status: 'waiting', deps: [] }] });
  return cols;
}

const shownSteps = (run) => (draft
  ? [...run.steps.filter((s) => s.kind !== 'work'), ...draft.map((p) => ({ ...p, agent: p.assignee, deps: p.depends_on, kind: 'work', status: 'waiting' }))]
  : run.steps);

function stepLine(run, s, steps) {
  if (s.status === 'running') return `${s.activity ?? 'Working'}, ${duration(s)}`;
  if (s.status === 'done') return `Done in ${duration(s)}`;
  if (s.status === 'failed') return 'Did not finish';
  const after = s.deps.map((d) => steps.find((x) => x.id === d)?.title).filter(Boolean);
  return after.length ? `After ${after.join(' and ')}` : 'Waiting';
}

function drawScore(run) {
  const steps = shownSteps(run);
  const cols = columns(run, steps);
  return h('div', { class: 'scroll' }, h('div', { class: 'score', style: { 'grid-template-columns': `max-content repeat(${cols.length}, minmax(200px, 1fr))` } },
    h('span'), cols.map((c) => h('span', { class: 'head' }, c.name)),
    run.members.map((m) => h('div', { class: 'stave staff', style: { '--part': colorOf(run, m.id) } },
      h('div', { class: 'who' }, h('span', { class: 'chip' }, nameOf(run, m.id))),
      cols.map((c) => h('div', { class: 'cell' }, c.steps.filter((s) => s.agent === m.id).map((s) => h('button', {
        class: `note ${s.status}`, id: `note-${s.id}`, disabled: s.kind === 'coming', 'aria-pressed': String(s.id === selected), onclick: () => { following = false; pick(s.id); },
      }, h('b', {}, s.title), h('span', {}, stepLine(run, s, steps))))))))));
}

function sentence(run) {
  const n = partSteps(run).length;
  const count = `${n} ${n === 1 ? 'part' : 'parts'}`;
  switch (run.status) {
    case 'planning': return `${nameOf(run, run.lead)} is reading the project and splitting up the work.`;
    case 'ready': return `${nameOf(run, run.lead)} suggests ${count}. Select ${n === 1 ? 'it to make changes' : 'one to change it'}, then start.`;
    case 'working': return `${partSteps(run).filter((s) => s.status === 'done').length} of ${count} finished.`;
    case 'reviewing': return 'The parts are combined and being checked.';
    case 'done': return !run.files.length ? 'Finished, but nobody changed any files.'
      : `Finished. ${run.files.length} ${run.files.length === 1 ? 'file' : 'files'} changed.${run.review ? (run.review.approved ? ` ${nameOf(run, run.reviewer)} approved the result.` : '') : ''}`;
    case 'failed': return run.error || 'Something went wrong.';
    default: return 'Stopped. Finished parts are kept.';
  }
}

function drawRun(run) {
  if (run.status === 'ready' && !draft) {
    draft = partSteps(run).map((s) => ({ id: s.id.slice(5), title: s.title, instructions: s.instructions, assignee: s.agent, depends_on: s.deps.map((d) => d.slice(5)) }));
  }
  if (run.status !== 'ready') draft = null;
  const steps = shownSteps(run);
  if (!steps.some((s) => s.id === selected)) {
    // Follow the work until the user picks something.
    const next = draft ? draft[0] : steps.find((s) => s.status === 'failed') ?? steps.find((s) => s.status === 'running') ?? steps.at(-1);
    if (next) return pick(next.id);
  }
  const go = (path, body) => act(() => api('POST', `runs/${run.id}/${path}`, typeof body === 'function' ? body() : body));
  const busy = ['planning', 'working', 'reviewing'].includes(run.status);
  $('main').replaceChildren(...[
    h('div', { class: 'top' },
      h('div', {},
        h('h1', { title: run.task }, run.task),
        h('p', { class: run.status === 'failed' ? 'bad' : 'soft', role: 'status' }, sentence(run)),
        run.dirty && run.status === 'ready' && h('p', { class: 'soft' }, `${run.repo} has uncommitted changes. The team works from the last commit and won't see them.`)),
      h('div', { class: 'row' },
        run.status === 'ready' && h('button', { class: 'btn primary', disabled: !draft.length, onclick: go('approve', () => ({ parts: draft })) }, 'Start work'),
        busy && h('button', { class: 'btn', onclick: go('stop') }, 'Stop'),
        ['failed', 'stopped'].includes(run.status) && h('button', { class: 'btn primary', onclick: go('resume') }, 'Continue'),
        !busy && h('button', { class: 'btn', onclick: act(async () => {
          if (confirm(`Remove this task from Ensemble?\n\nIts working copies are deleted. The branch ${run.branch} stays in your project.`)) await api('POST', `runs/${run.id}/remove`);
        }) }, 'Remove'))),
    drawScore(run),
    run.status === 'ready' ? drawFeedback(run) : null,
    run.status === 'done' && run.files.length ? drawResult(run) : null,
    h('div', { class: 'below' },
      h('section', { class: 'panel', id: 'detail', 'aria-label': 'Selected part' }),
      h('section', { class: 'panel', 'aria-label': 'Shared notes' }, drawNotes(run))),
  ].filter(Boolean));
  drawDetail(run);
}

function drawFeedback(run) {
  const input = h('input', { type: 'text', 'aria-label': 'What should change about the plan', placeholder: 'Keep the API and the page in separate parts', value: run.feedback ?? '', oninput: (e) => { run.feedback = e.target.value; } });
  return h('div', { class: 'box' }, h('h2', {}, 'Want a different plan?'),
    h('div', { class: 'row' }, h('div', { style: { flex: '1 1 300px' } }, input),
      h('button', { class: 'btn', onclick: act(async () => { await api('POST', `runs/${run.id}/replan`, { feedback: input.value }); }) }, 'Ask for a new plan')));
}

function drawResult(run) {
  // Quote the path for the shell, since folder names can hold spaces.
  const command = `cd '${run.repo.replaceAll("'", "'\\''")}' && git merge ${run.branch}`;
  return h('div', { class: 'box' },
    h('h2', {}, 'The result is on its own branch'),
    run.review && !run.review.approved && h('p', { class: 'bad' }, `The reviewer still sees ${run.review.issues.length === 1 ? 'a problem' : 'problems'}: ${run.review.issues.map((i) => i.title).join('; ')}. Read the last review before merging.`),
    h('p', {}, `Nothing in your checkout has changed. To bring it into ${run.baseBranch}, run this there:`),
    h('div', { class: 'row' }, h('code', { class: 'cmd' }, command),
      h('button', { class: 'btn', onclick: act(async () => { await navigator.clipboard.writeText(command); toast('Copied'); }) }, 'Copy')),
    h('div', {}, h('button', { class: 'link', onclick: () => { tab = 'all'; drawDetail(run); $('detail').scrollIntoView(); } }, 'See all changes')));
}

const noteDrafts = {};
function drawNotes(run) {
  const open = run.status !== 'done';
  return [
    h('h2', {}, 'Shared notes'),
    h('p', { class: 'soft' }, 'Agents read these when they start a part.'),
    open && h('div', { style: { display: 'grid', gap: '9px', 'justify-items': 'start' } },
      h('textarea', { id: 'note-text', rows: '2', 'aria-label': 'Note to the team', placeholder: 'Tell the team something', value: noteDrafts[run.id] ?? '', oninput: (e) => { noteDrafts[run.id] = e.target.value; } }),
      h('button', { class: 'btn', onclick: act(async () => {
        const text = noteDrafts[run.id];
        noteDrafts[run.id] = '';
        try { await api('POST', `runs/${run.id}/note`, { text }); } catch (err) { noteDrafts[run.id] = text; throw err; }
      }) }, 'Post note')),
    run.notes.length ? h('ul', { class: 'shared' }, [...run.notes].reverse().map((n) => h('li', { style: n.from === 'you' ? {} : { '--part': colorOf(run, n.from) } },
      h('b', {}, nameOf(run, n.from)), n.about ? h('span', { class: 'soft' }, ` on ${n.about}`) : null, h('p', {}, n.text))))
      : h('p', { class: 'soft' }, 'Each agent leaves a summary here when it finishes.'),
  ];
}

/* The selected part */
async function pick(id) {
  const runId = current;
  selected = id;
  entries = [];
  const step = runs.get(runId).steps.find((s) => s.id === id);
  tab = step?.status === 'waiting' ? 'brief' : 'activity';
  draw();
  if (!step) return;
  try {
    const log = await api('GET', `runs/${runId}/log/${id}`);
    if (current !== runId || selected !== id) return;
    // Lines that streamed in while loading are already in the fetched log.
    const last = log.at(-1)?.at ?? 0;
    entries = [...log, ...entries.filter((e) => e.at > last)];
    drawDetail(runs.get(runId));
  } catch (err) { toast(err.message); }
}

function drawDetail(run) {
  const box = $('detail');
  if (!box) return;
  if (draft && draft.some((p) => p.id === selected)) return drawEditor(run, box);
  const step = run.steps.find((s) => s.id === selected);
  if (!step) return box.replaceChildren();
  const tabs = [
    ['activity', 'Activity'],
    step.instructions && ['brief', 'Instructions'],
    step.files?.length && ['changes', `Changes (${step.files.length})`],
    run.status === 'done' && run.files.length && ['all', 'All changes'],
  ].filter(Boolean);
  if (!tabs.some((t) => t[0] === tab)) tab = 'activity';
  const body = h('div', { role: 'tabpanel' });
  box.replaceChildren(
    h('h2', {}, step.title, h('span', { class: 'soft' }, `, ${nameOf(run, step.agent)}`)),
    h('div', { class: 'tabs', role: 'tablist' }, tabs.map(([id, name]) => h('button', { role: 'tab', 'aria-selected': String(id === tab), onclick: () => { tab = id; drawDetail(run); } }, name))),
    body);
  if (tab === 'brief') body.append(h('p', { class: 'prose' }, step.instructions));
  if (tab === 'activity') {
    const log = h('div', { class: 'log', id: 'log', tabindex: '0', 'aria-label': 'Activity' }, entries.map(logLine));
    if (!entries.length) log.append(h('p', { class: 'soft' }, step.status === 'waiting' ? 'Not started yet.' : step.status === 'running' ? 'Starting up.' : 'No activity was recorded.'));
    body.append(log);
    log.scrollTop = log.scrollHeight;
  }
  if (tab === 'changes' || tab === 'all') drawDiff(run, body, tab === 'all' ? '' : `/${step.id}`);
}

const logLine = (e) => h('div', { class: e.type === 'tool' ? 'tool' : e.type === 'error' ? 'prose bad' : 'prose' }, e.text);

async function drawDiff(run, body, suffix) {
  try {
    const { diff } = await api('GET', `runs/${run.id}/diff${suffix}`);
    const lines = diff.split('\n');
    const shown = lines.slice(0, 4000);
    let header = false;
    body.replaceChildren(h('div', { class: 'diff', tabindex: '0', 'aria-label': 'Changes' }, shown.map((line) => {
      if (line.startsWith('diff --git ')) {
        header = true;
        return h('div', { class: 'file' }, line.slice(line.lastIndexOf(' b/') + 3));
      }
      if (line.startsWith('@@')) header = false;
      if (header && !/^(new file|deleted file|rename|Binary)/.test(line)) return null;
      const kind = header || line.startsWith('@@') ? 'hunk' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : '';
      return h('div', { class: kind }, line);
    }), lines.length > shown.length && h('div', { class: 'hunk' }, `${lines.length - shown.length} more lines. See them all with git diff.`)));
  } catch (err) { toast(err.message); }
}

function drawEditor(run, box) {
  const part = draft.find((p) => p.id === selected);
  const refresh = () => document.querySelector('.scroll').replaceWith(drawScore(run));
  box.replaceChildren(
    h('label', { class: 'field' }, 'Part', h('input', { type: 'text', value: part.title, oninput: (e) => { part.title = e.target.value; refresh(); } })),
    h('label', { class: 'field' }, 'Who does it', h('select', { onchange: (e) => { part.assignee = e.target.value; refresh(); } },
      run.members.map((m) => h('option', { value: m.id, selected: m.id === part.assignee }, nameOf(run, m.id))))),
    h('label', { class: 'field' }, 'Instructions', h('textarea', { rows: '12', value: part.instructions, oninput: (e) => { part.instructions = e.target.value; } })),
    h('div', {}, h('button', { class: 'link', disabled: draft.length < 2, onclick: () => {
      draft = draft.filter((p) => p !== part).map((p) => ({ ...p, depends_on: p.depends_on.filter((d) => d !== part.id) }));
      selected = null;
      draw();
    } }, 'Remove this part')));
}

/* Live updates */
// A redraw replaces elements, so put focus, caret and scroll positions back afterwards.
function redraw() {
  const active = document.activeElement;
  const id = active?.id;
  const caret = active?.selectionStart;
  const score = document.querySelector('.scroll')?.scrollLeft;
  const notes = document.querySelector('.shared')?.scrollTop;
  draw();
  if (id && $(id) && $(id) !== document.activeElement) {
    $(id).focus({ preventScroll: true });
    if (typeof caret === 'number') $(id).setSelectionRange(caret, caret);
  }
  if (score) document.querySelector('.scroll')?.scrollTo(score, 0);
  if (notes) document.querySelector('.shared')?.scrollTo(0, notes);
}

const events = new EventSource('/api/events');
events.addEventListener('runs', (e) => {
  runs.clear();
  for (const run of JSON.parse(e.data)) runs.set(run.id, run);
  const wanted = location.hash.slice(1);
  if (!started) { started = true; open(runs.has(wanted) ? wanted : null); return; }
  drawNav();
  if (current && !runs.has(current)) open(null);
  else if (current) pick(selected ?? runs.get(current).steps[0]?.id);
});
events.addEventListener('run', (e) => {
  const run = JSON.parse(e.data);
  const before = runs.get(run.id);
  runs.set(run.id, run);
  drawNav();
  if (current !== run.id) return;
  const watched = (r) => r?.steps.find((s) => s.id === selected);
  // Once the part the user picked has ended, or the task moves on, follow the work again.
  if (before?.status !== run.status || (watched(before)?.status === 'running' && watched(run)?.status !== 'running')) following = true;
  if (following && watched(run)?.status !== 'running' && (before?.status !== run.status || run.steps.some((s) => s.status === 'running'))) selected = null;
  if (watched(before)?.status === 'waiting' && watched(run)?.status === 'running') tab = 'activity';
  redraw();
});
events.addEventListener('log', (e) => {
  const { run, step, entry } = JSON.parse(e.data);
  if (run !== current || step !== selected) return;
  entries.push(entry);
  const log = $('log');
  if (!log) return;
  if (entries.length === 1) log.replaceChildren();
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.append(logLine(entry));
  if (atEnd) log.scrollTop = log.scrollHeight;
});
events.addEventListener('removed', (e) => {
  const id = JSON.parse(e.data);
  runs.delete(id);
  if (current === id) open(null);
  else drawNav();
});

// Keeps the running times moving without rebuilding the page.
setInterval(() => {
  const run = runs.get(current);
  for (const s of run?.steps ?? []) {
    if (s.status === 'running') document.querySelector(`#note-${s.id} span`)?.replaceChildren(stepLine(run, s, run.steps));
  }
}, 1000);
