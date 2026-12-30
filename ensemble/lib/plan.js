// Reading structured answers out of agent prose, and checking them.

// Returns the last top-level JSON object in the text that satisfies `accept`.
export function extractJson(text, accept = () => true) {
  let found = null;
  for (let start = text.indexOf('{'); start !== -1; ) {
    const end = matchingBrace(text, start);
    let value;
    if (end !== -1) {
      try { value = JSON.parse(text.slice(start, end + 1)); } catch { /* not JSON */ }
    }
    if (value !== undefined && accept(value)) found = value;
    start = text.indexOf('{', value !== undefined ? end + 1 : start + 1);
  }
  return found;
}

function matchingBrace(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

export const MAX_PARTS = 12;

// Accepts the agent's or the user's list of parts; throws a readable message if it can't work.
export function checkPlan(parts, memberIds) {
  if (!Array.isArray(parts) || !parts.length) throw new Error('The plan has no parts.');
  if (parts.length > MAX_PARTS) throw new Error(`The plan has ${parts.length} parts; the limit is ${MAX_PARTS}.`);
  const ids = new Set();
  const clean = parts.map((p) => {
    const id = String(p?.id ?? '');
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) throw new Error(`"${id}" is not a usable part id (lowercase letters, digits, dashes).`);
    if (ids.has(id)) throw new Error(`Two parts share the id "${id}".`);
    ids.add(id);
    const title = String(p.title ?? '').trim().slice(0, 120);
    const instructions = String(p.instructions ?? '').trim();
    if (!title || !instructions) throw new Error(`Part "${id}" needs a title and instructions.`);
    if (!memberIds.includes(p.assignee)) throw new Error(`Part "${id}" is assigned to "${p.assignee}", who is not on the team.`);
    const deps = [...new Set(Array.isArray(p.depends_on) ? p.depends_on.map(String) : [])];
    return { id, title, instructions, agent: p.assignee, deps };
  });
  for (const p of clean) {
    for (const d of p.deps) if (!ids.has(d)) throw new Error(`Part "${p.id}" waits for "${d}", which does not exist.`);
  }
  const settled = new Set();
  while (settled.size < clean.length) {
    const next = clean.filter((p) => !settled.has(p.id) && p.deps.every((d) => settled.has(d)));
    if (!next.length) throw new Error('Some parts wait for each other in a circle.');
    next.forEach((p) => settled.add(p.id));
  }
  return clean;
}

export function checkReview(value) {
  if (typeof value?.approved !== 'boolean') throw new Error('The review did not say whether it approves.');
  const issues = (Array.isArray(value.issues) ? value.issues : [])
    .map((i) => ({ title: String(i?.title ?? '').slice(0, 200), detail: String(i?.detail ?? '') }))
    .filter((i) => i.title || i.detail);
  // "Not approved" with nothing listed gives nobody anything to fix.
  if (!value.approved && !issues.length) throw new Error('The review rejected the work without listing any issues.');
  return { approved: value.approved, summary: String(value.summary ?? ''), issues: value.approved ? [] : issues };
}
