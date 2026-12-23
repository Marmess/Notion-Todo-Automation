// Faux Notion et faux Diffusion en mémoire pour les tests (données fictives, aucun réseau).
const assert = require('node:assert/strict');
const { createTasksSync } = require('../tasks-sync');

const DB = 'db000000000000000000000000000001';
const PROJECTS = 'db000000000000000000000000000002';
const KEYS = ['name', 'priorite', 'dates', 'dates_end', 'due_date', 'todo', 'notes', 'recur_interval', 'person', 'project'];

function fakeWorld({ diffusionUrl = 'https://diffusion.test', diffusionFetch = null, onNotionChanged = null } = {}) {
  let clock = Date.parse('2026-12-22T10:00:00Z');
  const tick = () => new Date((clock += 60000)).toISOString();
  const notion = new Map(); // id → page
  const projects = new Map([['pr-1', 'Projet fictif A'], ['pr-2', 'Projet fictif B']]);
  const users = [{ object: 'user', id: 'u-1', type: 'person', name: 'Martin Messier' }];
  let nextPage = 1;
  const props = {
    Name: { id: 'title', type: 'title' }, Priorité: { id: 'p', type: 'select' }, Dates: { id: 'd', type: 'date' },
    'Due Date': { id: 'dd', type: 'date' }, Todo: { id: 't', type: 'status' }, notes: { id: 'n', type: 'rich_text' },
    'Recur interval': { id: 'r', type: 'number' }, Person: { id: 'pe', type: 'people' }, Project: { id: 'pj', type: 'relation', relation: { database_id: PROJECTS } },
  };
  const rt = (s) => (s ? [{ plain_text: s, text: { content: s } }] : []);
  function makePage(v) {
    const id = `00000000-0000-4000-8000-${String(nextPage++).padStart(12, '0')}`;
    const page = { object: 'page', id, archived: false, in_trash: false, last_edited_time: tick(), parent: { database_id: DB }, properties: {} };
    setProps(page, v);
    notion.set(id, page);
    return page;
  }
  function setProps(page, v) {
    const P = page.properties;
    if ('name' in v) P.Name = { type: 'title', title: rt(v.name) };
    if ('priorite' in v) P['Priorité'] = { type: 'select', select: v.priorite ? { name: v.priorite } : null };
    if ('dates' in v || 'dates_end' in v) P.Dates = { type: 'date', date: v.dates ? { start: v.dates, end: v.dates_end || null } : null };
    if ('due_date' in v) P['Due Date'] = { type: 'date', date: v.due_date ? { start: v.due_date, end: null } : null };
    if ('todo' in v) P.Todo = { type: 'status', status: v.todo ? { name: v.todo } : null };
    if ('notes' in v) P.notes = { type: 'rich_text', rich_text: rt(v.notes) };
    if ('recur_interval' in v) P['Recur interval'] = { type: 'number', number: v.recur_interval ?? null };
    if ('person' in v) P.Person = { type: 'people', people: v.person ? [{ id: 'u-1', name: v.person }] : [] };
    if ('project' in v) P.Project = { type: 'relation', relation: v.project ? [...projects].filter(([, t]) => t === v.project).map(([id]) => ({ id })) : [] };
    page.last_edited_time = tick();
  }
  // Diffusion (même logique que sources/tasks/sync.php)
  const rows = new Map();
  let nextId = 1;
  function dRow(values, extra = {}) {
    const id = nextId++;
    rows.set(id, { id, notion_page_id: null, deleted: false, updated_at: tick(), synced: null, values: Object.fromEntries(KEYS.map((k) => [k, values[k] ?? null])), ...extra });
    return id;
  }
  const calls = [];
  async function fetchImpl(url, init = {}) {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const json = (status, data) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => data });
    if (diffusionFetch && url.startsWith(diffusionUrl)) return diffusionFetch(url, init);
    if (url.startsWith('https://diffusion.test/')) {
      assert.ok(url.startsWith('https://diffusion.test/tasks/?api=notion_sync'), url);
      assert.equal(init.headers['X-Service-Token'], 'token-fictif');
      if (body.op === 'list') return json(200, { ok: true, tasks: [...rows.values()].map((r) => structuredClone(r)) });
      const results = [];
      for (const it of body.items) {
        let r = it.op === 'update' ? rows.get(it.id) : [...rows.values()].find((x) => x.notion_page_id === it.notion_page_id);
        if (!r) { const id = dRow(it.values || {}); r = rows.get(id); r.notion_page_id = it.notion_page_id; r.synced = it.synced ?? null; results.push({ id, notion_page_id: it.notion_page_id, created: true }); continue; }
        results.push({ id: r.id, notion_page_id: it.notion_page_id ?? r.notion_page_id });
        let changed = false;
        for (const [k, v] of Object.entries(it.values || {})) if (r.values[k] !== v) { r.values[k] = v; changed = true; }
        if (it.notion_page_id) r.notion_page_id = it.notion_page_id;
        if (it.trash && !r.deleted) { r.deleted = true; changed = true; }
        if (it.restore && r.deleted) { r.deleted = false; changed = true; }
        if ('synced' in it) r.synced = it.synced;
        if (changed) r.updated_at = tick();
      }
      return json(200, { ok: true, results });
    }
    const path = url.replace('https://api.notion.com/v1/', '');
    if (path === `databases/${DB}`) return json(200, { properties: props });
    if (path === `databases/${DB}/query`) return json(200, { results: [...notion.values()].filter((p) => !p.archived).map((p) => structuredClone(p)), has_more: false });
    if (path === `databases/${PROJECTS}`) return json(200, { properties: { Title: { type: 'title' } } });
    if (path === `databases/${PROJECTS}/query`) {
      const t = body.filter.title.equals;
      return json(200, { results: [...projects].filter(([, x]) => x === t).map(([id, x]) => ({ id, properties: { Title: { type: 'title', title: rt(x) } } })) });
    }
    if (path.startsWith('users')) return json(200, { results: users, has_more: false });
    if (path === 'pages' && method === 'POST') {
      const page = makePage({});
      applyNotion(page, body.properties);
      return json(200, structuredClone(page));
    }
    const m = /^pages\/([\w-]+)$/.exec(path);
    if (m) {
      if (projects.has(m[1])) return json(200, { id: m[1], properties: { Title: { type: 'title', title: rt(projects.get(m[1])) } } });
      const page = notion.get(m[1]);
      if (!page) return json(404, { message: 'Could not find page' });
      if (method === 'PATCH') {
        if ('archived' in body) { page.archived = body.archived; page.in_trash = body.archived; page.last_edited_time = tick(); }
        if (body.properties) applyNotion(page, body.properties);
      }
      return json(200, structuredClone(page));
    }
    return json(400, { message: 'route inconnue ' + path });
  }
  function applyNotion(page, properties) {
    for (const [name, p] of Object.entries(properties)) page.properties[name] = { type: Object.keys(p)[0], ...p };
    for (const p of Object.values(page.properties)) {
      if (p.title) p.title = p.title.map((t) => ({ plain_text: t.text.content, text: t.text }));
      if (p.rich_text) p.rich_text = p.rich_text.map((t) => ({ plain_text: t.text?.content ?? t.plain_text, text: t.text }));
      if (p.people) p.people = p.people.map((u) => ({ id: u.id, name: users.find((x) => x.id === u.id)?.name }));
    }
    page.last_edited_time = tick();
  }
  const sync = createTasksSync({
    notionKey: 'secret-fictif', databaseId: DB, diffusionUrl, diffusionUser: 'agent-notion-fictif',
    diffusionPassword: 'mot-fictif', diffusionToken: 'token-fictif', env: {}, fetchImpl, pauseMs: 0, log: { log() {}, warn() {}, error() {} },
    onNotionChanged,
  });
  const nv = (page) => {
    const P = page.properties;
    return { name: P.Name?.title?.map((t) => t.plain_text).join('') || null, priorite: P['Priorité']?.select?.name ?? null, dates: P.Dates?.date?.start ?? null,
      dates_end: P.Dates?.date?.end ?? null, todo: P.Todo?.status?.name ?? null, notes: P.notes?.rich_text?.map((t) => t.plain_text).join('') || null,
      person: P.Person?.people?.map((u) => u.name).join(', ') || null, project: P.Project?.relation?.map((r) => projects.get(r.id)).join(', ') || null };
  };
  return { notion, rows, makePage, setProps, dRow, sync, calls, tick, nv };
}

module.exports = { fakeWorld, KEYS };
