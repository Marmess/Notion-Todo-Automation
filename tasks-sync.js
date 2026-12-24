// Synchronisation dans les deux sens : base Notion des tâches ↔ source « Tasks » de Diffusion.
//
// Toutes les minutes (et quelques secondes après un webhook Notion, ou sur demande avec POST /sync-tasks) :
//  1. lit toutes les pages de la base Notion et toutes les tâches de Diffusion (corbeille comprise) ;
//  2. compare chaque champ à l'état de la dernière synchronisation (gardé dans Diffusion, colonne notion_synced) :
//     · changé d'un seul côté → copié de l'autre côté ;
//     · changé des deux côtés → la modification la plus récente l'emporte ;
//  3. tâche nouvelle d'un côté → créée de l'autre ; mise à la corbeille d'un côté → corbeille de l'autre
//     (et restaurée de l'autre côté si on la restaure).
// Une page Notion simplement introuvable (accès retiré) ne met jamais une tâche à la corbeille : seule une page
// confirmée « dans la corbeille » par Notion le fait.
//
// Les dates sont des jours (AAAA-MM-JJ) dans Diffusion : une heure ajoutée dans Notion (Notion Calendar) est gardée
// tant que le jour ne change pas dans Diffusion.

const FIELDS = [
  // champ Diffusion, nom de la propriété Notion (variable d'environnement possible), types acceptés
  { key: 'name', env: 'NOTION_TITLE_PROPERTY', fallback: 'Name', types: ['title'] },
  { key: 'priorite', env: 'NOTION_PRIORITY_PROPERTY', fallback: 'Priorité', types: ['select', 'status', 'multi_select'] },
  { key: 'dates', env: 'NOTION_TASK_DATE_PROPERTY', fallback: 'Dates', types: ['date'], part: 'start' },
  { key: 'dates_end', env: 'NOTION_TASK_DATE_PROPERTY', fallback: 'Dates', types: ['date'], part: 'end' },
  { key: 'due_date', env: 'NOTION_DUE_DATE_PROPERTY', fallback: 'Due Date', types: ['date'], part: 'start' },
  { key: 'todo', env: 'NOTION_DONE_PROPERTY', fallback: 'Todo', types: ['status', 'select'] },
  { key: 'notes', env: 'NOTION_NOTES_PROPERTY', fallback: 'notes', types: ['rich_text'] },
  { key: 'recur_interval', env: 'NOTION_RECUR_PROPERTY', fallback: 'Recur interval', types: ['number'] },
  { key: 'person', env: 'NOTION_PERSON_PROPERTY', fallback: 'Person', types: ['people', 'select', 'rich_text'] },
  { key: 'project', env: 'NOTION_PROJECT_PROPERTY', fallback: 'Project', types: ['relation', 'select', 'multi_select', 'rich_text'] },
];

const normalizeName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const sameValue = (a, b) => (a ?? null) === (b ?? null);
const plain = (rich) => (rich || []).map((t) => t.plain_text ?? t.text?.content ?? '').join('');

function textValue(s) {
  if (s === null || s === undefined) return null;
  const v = String(s).replace(/\r\n?/g, '\n').trim();
  return v === '' ? null : v;
}
function dayOf(s) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s || ''));
  return m ? m[1] : null;
}
// Notion limite chaque bloc de texte à 2000 caractères.
function richText(s) {
  if (!s) return [];
  const out = [];
  for (let i = 0; i < s.length && out.length < 100; i += 2000) out.push({ type: 'text', text: { content: s.slice(i, i + 2000) } });
  return out;
}

function createTasksSync(options) {
  const {
    notionKey,
    databaseId,
    diffusionUrl = 'https://diffusion.martinmessier.art',
    tasksPath = '/tasks/', // Tasks n'est pas une source : /diffusion/tasks sur le serveur
    diffusionUser,
    diffusionPassword,
    diffusionToken,
    env = process.env,
    fetchImpl = fetch,
    log = console,
    pauseMs = 340, // ~3 requêtes Notion par seconde, la limite de Notion
    // Appelé quand une synchronisation a changé des tâches dans Notion (modif. faite dans Diffusion) : le courriel de
    // mise à jour part comme pour une modification faite dans Notion (Notion n'envoie pas de webhook pour nos écritures).
    onNotionChanged = null,
  } = options;
  const base = String(diffusionUrl).replace(/\/+$/, '');
  const path = '/' + String(tasksPath).replace(/^\/+|\/+$/g, '') + '/';
  const notionHeaders = { Authorization: `Bearer ${notionKey}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastNotionCall = 0;

  const ready = () => Boolean(notionKey && databaseId && diffusionUser && diffusionPassword && diffusionToken);

  async function notion(path, { method = 'GET', body, allow404 = false } = {}) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const wait = lastNotionCall + pauseMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastNotionCall = Date.now();
      const res = await fetchImpl(`https://api.notion.com/v1/${path}`, {
        method, headers: notionHeaders, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
      });
      if (res.status === 429 || res.status >= 500) {
        const retry = Number(res.headers?.get?.('retry-after')) || 2 ** attempt;
        await sleep(Math.min(30, retry) * 1000);
        continue;
      }
      if (allow404 && res.status === 404) return null;
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(`Notion ${method} ${path.split('?')[0]}: HTTP ${res.status}${data?.message ? ' — ' + data.message : ''}`);
      return data;
    }
    throw new Error(`Notion ${method} ${path.split('?')[0]}: trop de tentatives`);
  }

  async function diffusion(body) {
    const res = await fetchImpl(`${base}${path}?api=notion_sync&table=tasks`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${diffusionUser}:${diffusionPassword}`).toString('base64'),
        'X-Service-Token': diffusionToken, 'Content-Type': 'application/json', Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* pas du JSON */ }
    if (!res.ok || !data?.ok) throw new Error(`Diffusion tasks/notion_sync: HTTP ${res.status}${data?.error ? ' — ' + data.error : ''}`);
    return data;
  }

  // --- Schéma de la base Notion : quelle propriété pour quel champ ---------------------------------------
  let schemaCache = null;
  async function schema() {
    if (schemaCache && Date.now() - schemaCache.at < 10 * 60 * 1000) return schemaCache.map;
    const db = await notion(`databases/${databaseId}`);
    const props = Object.entries(db.properties || {});
    const map = {};
    for (const f of FIELDS) {
      const wanted = normalizeName(env[f.env] || f.fallback);
      let found = props.find(([name, p]) => normalizeName(name) === wanted && f.types.includes(p.type));
      if (!found && f.key === 'name') found = props.find(([, p]) => p.type === 'title');
      if (found) map[f.key] = { name: found[0], type: found[1].type, part: f.part, relationDb: found[1].relation?.database_id };
    }
    const missing = FIELDS.filter((f) => !map[f.key]).map((f) => f.key);
    if (missing.length && !schemaCache) log.log(`ℹ️ Tasks ↔ Notion : champs sans colonne Notion (ignorés) : ${missing.join(', ')}`);
    schemaCache = { at: Date.now(), map };
    return map;
  }

  // --- Personnes et pages liées : noms ↔ identifiants -----------------------------------------------------
  let usersCache = null;
  async function users() {
    if (usersCache && Date.now() - usersCache.at < 60 * 60 * 1000) return usersCache.list;
    const list = [];
    let cursor;
    for (let i = 0; i < 10; i++) {
      const data = await notion(`users?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`);
      list.push(...(data.results || []).filter((u) => u.type === 'person' && u.name));
      if (!data.has_more) break;
      cursor = data.next_cursor;
    }
    usersCache = { at: Date.now(), list };
    return list;
  }
  const relationTitles = new Map(); // id de page liée → titre
  async function relationTitle(id) {
    if (relationTitles.has(id)) return relationTitles.get(id);
    const page = await notion(`pages/${id}`, { allow404: true });
    const title = page ? textValue(plain(Object.values(page.properties || {}).find((p) => p.type === 'title')?.title)) : null;
    relationTitles.set(id, title);
    return title;
  }
  async function relationIdByTitle(dbId, title) {
    for (const [id, t] of relationTitles) if (t && normalizeName(t) === normalizeName(title)) return id;
    const db = await notion(`databases/${dbId}`, { allow404: true });
    const titleProp = db && Object.entries(db.properties || {}).find(([, p]) => p.type === 'title')?.[0];
    if (!titleProp) return null;
    const data = await notion(`databases/${dbId}/query`, { method: 'POST', body: { page_size: 10, filter: { property: titleProp, title: { equals: title } } } });
    const page = (data.results || [])[0];
    if (!page) return null;
    relationTitles.set(page.id, title);
    return page.id;
  }

  // --- Lecture d'une page Notion en valeurs Diffusion ------------------------------------------------------
  async function pageValues(page, map) {
    const out = {};
    for (const [key, m] of Object.entries(map)) {
      const p = page.properties?.[m.name];
      if (!p) { out[key] = null; continue; }
      let v = null;
      switch (m.type) {
        case 'title': v = textValue(plain(p.title)); break;
        case 'rich_text': v = textValue(plain(p.rich_text)); break;
        case 'select': v = textValue(p.select?.name); break;
        case 'status': v = textValue(p.status?.name); break;
        case 'multi_select': v = textValue((p.multi_select || []).map((o) => o.name).join(', ')); break;
        case 'date': v = dayOf(m.part === 'end' ? p.date?.end : p.date?.start); break;
        case 'number': v = Number.isInteger(p.number) && p.number >= 0 ? p.number : (typeof p.number === 'number' && p.number >= 0 ? Math.round(p.number) : null); break;
        case 'people': v = textValue((p.people || []).map((u) => u.name).filter(Boolean).join(', ')); break;
        case 'relation': {
          const titles = [];
          for (const r of p.relation || []) { const t = await relationTitle(r.id); if (t) titles.push(t); }
          v = textValue(titles.join(', '));
          break;
        }
        default: v = null;
      }
      out[key] = v;
    }
    return out;
  }

  // --- Valeurs Diffusion en propriétés Notion (seulement les champs donnés) --------------------------------
  // Renvoie { properties, skipped } : un champ qu'on ne peut pas écrire (personne ou projet introuvable) est sauté.
  async function notionProperties(values, map, page) {
    const properties = {};
    const skipped = [];
    const dateProps = new Map();
    for (const [key, v] of Object.entries(values)) {
      const m = map[key];
      if (!m) continue;
      switch (m.type) {
        case 'title': properties[m.name] = { title: richText(v) }; break;
        case 'rich_text': properties[m.name] = { rich_text: richText(v) }; break;
        case 'select': properties[m.name] = { select: v ? { name: v } : null }; break;
        case 'status': if (v) properties[m.name] = { status: { name: v } }; else skipped.push(key); break;
        case 'multi_select': properties[m.name] = { multi_select: v ? v.split(',').map((s) => s.trim()).filter(Boolean).map((name) => ({ name })) : [] }; break;
        case 'number': properties[m.name] = { number: v ?? null }; break;
        case 'date': {
          if (!dateProps.has(m.name)) dateProps.set(m.name, {});
          dateProps.get(m.name)[m.part] = v;
          break;
        }
        case 'people': {
          if (!v) { properties[m.name] = { people: [] }; break; }
          let list = [];
          try { list = await users(); } catch (err) { log.warn(`⚠️ Tasks → Notion : liste des personnes illisible (${err.message}).`); }
          const ids = [];
          for (const n of v.split(',').map((s) => s.trim()).filter(Boolean)) {
            const u = list.find((x) => normalizeName(x.name) === normalizeName(n));
            if (u) ids.push({ id: u.id });
          }
          if (ids.length) properties[m.name] = { people: ids }; else skipped.push(key);
          break;
        }
        case 'relation': {
          if (!v) { properties[m.name] = { relation: [] }; break; }
          const ids = [];
          let missing = false;
          for (const t of v.split(',').map((s) => s.trim()).filter(Boolean)) {
            let id = null;
            try { id = m.relationDb ? await relationIdByTitle(m.relationDb, t) : null; } catch (err) { log.warn(`⚠️ Tasks → Notion : « ${t} » introuvable (${err.message}).`); }
            if (id) ids.push({ id }); else missing = true;
          }
          if (!missing) properties[m.name] = { relation: ids }; else skipped.push(key);
          break;
        }
        default: skipped.push(key);
      }
    }
    // Dates : début et fin dans la même propriété ; l'heure existante est gardée si le jour ne change pas.
    for (const [name, parts] of dateProps) {
      const current = page?.properties?.[name]?.date || null;
      const startDay = 'start' in parts ? parts.start : dayOf(current?.start);
      const endDay = 'end' in parts ? parts.end : dayOf(current?.end);
      if (!startDay) { properties[name] = { date: null }; continue; }
      const start = current?.start && dayOf(current.start) === startDay ? current.start : startDay;
      let end = endDay && endDay >= startDay ? (current?.end && dayOf(current.end) === endDay ? current.end : endDay) : null;
      // Une fin sans heure avec un début à heure (ou l'inverse) : Notion refuse le mélange, on garde les jours.
      const timed = (s) => /T\d{2}:\d{2}/.test(s || '');
      if (end && timed(start) !== timed(end)) { properties[name] = { date: { start: startDay, end: endDay } }; continue; }
      properties[name] = { date: { start, end, ...(current?.time_zone && timed(start) ? { time_zone: current.time_zone } : {}) } };
    }
    return { properties, skipped };
  }

  // --- Fusion champ par champ ----------------------------------------------------------------------------
  // d = valeurs Diffusion, p = valeurs Notion, s = valeurs de la dernière synchronisation (ou null).
  // diffusionNewer : vrai si la tâche a changé dans Diffusion après la dernière modification Notion.
  function merge(keys, d, p, s, diffusionNewer) {
    const final = {};
    for (const k of keys) {
      const dv = d[k] ?? null, pv = p[k] ?? null;
      if (sameValue(dv, pv)) final[k] = dv;
      else if (!s) final[k] = pv !== null ? pv : dv; // premier lien : Notion d'abord, sauf s'il est vide
      else if (sameValue(dv, s[k])) final[k] = pv; // changé dans Notion
      else if (sameValue(pv, s[k])) final[k] = dv; // changé dans Diffusion
      else final[k] = diffusionNewer ? dv : pv; // changé des deux côtés : le plus récent
    }
    return final;
  }
  const changes = (from, to, keys) => Object.fromEntries(keys.filter((k) => !sameValue(from[k], to[k])).map((k) => [k, to[k] ?? null]));
  const stateJson = (s) => JSON.stringify(s ?? null);

  async function listNotionPages() {
    const pages = [];
    let cursor;
    for (let i = 0; i < 100; i++) {
      const data = await notion(`databases/${databaseId}/query`, { method: 'POST', body: { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) } });
      pages.push(...(data.results || []));
      if (!data.has_more) return pages;
      cursor = data.next_cursor;
    }
    throw new Error('Base Notion trop grande (plus de 10 000 pages) : synchronisation arrêtée.');
  }
  const pageInTrash = (page) => Boolean(page && (page.in_trash || page.archived));
  const cleanId = (id) => String(id || '').replace(/-/g, '').toLowerCase();

  // --- Liens des courriels vers Diffusion : page Notion → fiche Tasks ------------------------------------------
  let links = { at: 0, map: new Map() };
  function rememberLinks(tasks) {
    const map = new Map();
    for (const t of tasks || []) if (t.notion_page_id && !t.deleted) map.set(cleanId(t.notion_page_id), t.id);
    links = { at: Date.now(), map };
  }
  // Relit la liste si elle a plus de maxAgeMs (la synchronisation la tient à jour toutes les minutes).
  async function refreshLinks(maxAgeMs = 2 * 60 * 1000) {
    if (!ready() || Date.now() - links.at < maxAgeMs) return;
    try { rememberLinks((await diffusion({ op: 'list' })).tasks); } catch (err) { log.warn(`⚠️ Liens Diffusion : ${err.message}`); }
  }
  function diffusionLink(pageId) {
    const id = links.map.get(cleanId(pageId));
    return id ? `${base}${path}?contact=${encodeURIComponent(id)}` : null;
  }

  // --- Une synchronisation complète -------------------------------------------------------------------------
  async function syncOnce() {
    const map = await schema();
    const keys = Object.keys(map);
    const [pages, list] = [await listNotionPages(), await diffusion({ op: 'list' })];
    const byPage = new Map(pages.filter((p) => !pageInTrash(p)).map((p) => [cleanId(p.id), p]));
    const tasks = list.tasks || [];
    rememberLinks(tasks);
    const items = [];
    const n = { toDiffusion: 0, toNotion: 0, createdInDiffusion: 0, createdInNotion: 0, trashed: 0, restored: 0, skipped: 0 };
    const linked = new Set(tasks.filter((t) => t.notion_page_id).map((t) => cleanId(t.notion_page_id)));
    const valuesOf = async (page) => pageValues(page, map);
    const newState = (values, trashed) => ({ values: Object.fromEntries(keys.map((k) => [k, values[k] ?? null])), trashed });

    async function writeNotion(page, values) {
      const { properties, skipped } = await notionProperties(values, map, page);
      if (skipped.length) { n.skipped += skipped.length; log.log(`ℹ️ Tasks → Notion : ${skipped.join(', ')} non écrit(s) pour « ${values.name ?? page?.id} » (personne ou projet introuvable dans Notion).`); }
      if (!Object.keys(properties).length) return { page, skipped };
      const updated = await notion(`pages/${page.id}`, { method: 'PATCH', body: { properties } });
      return { page: updated, skipped };
    }

    // 1. Tâches déjà liées à une page Notion.
    for (const t of tasks.filter((x) => x.notion_page_id)) {
      const s = t.synced && typeof t.synced === 'object' ? t.synced : null;
      let page = byPage.get(cleanId(t.notion_page_id)) || null;
      if (!page) {
        page = await notion(`pages/${t.notion_page_id}`, { allow404: true });
        if (!page || !pageInTrash(page)) {
          if (!t.deleted) log.warn(`⚠️ Tasks ↔ Notion : page ${t.notion_page_id} introuvable pour la tâche ${t.id} (accès retiré ?) — rien n'est mis à la corbeille.`);
          continue;
        }
      }
      if (pageInTrash(page)) {
        if (t.deleted) {
          if (!s?.trashed) items.push({ op: 'update', id: t.id, synced: { ...(s || newState(t.values, true)), trashed: true } });
        } else if (s?.trashed) {
          // Restaurée dans Diffusion : la page revient dans Notion avec les valeurs de Diffusion.
          await notion(`pages/${page.id}`, { method: 'PATCH', body: { archived: false } });
          const pv = await valuesOf(page);
          await writeNotion(page, changes(pv, t.values, keys));
          items.push({ op: 'update', id: t.id, synced: newState(t.values, false) });
          n.restored++;
        } else {
          items.push({ op: 'update', id: t.id, trash: true, synced: { ...(s || newState(t.values, false)), trashed: true } });
          n.trashed++;
        }
        continue;
      }
      const pv = await valuesOf(page);
      if (t.deleted) {
        if (s?.trashed) {
          // Restaurée dans Notion : la tâche revient dans Diffusion avec les valeurs de Notion.
          items.push({ op: 'update', id: t.id, restore: true, values: changes(t.values, pv, keys), synced: newState(pv, false) });
          n.restored++;
        } else {
          await notion(`pages/${page.id}`, { method: 'PATCH', body: { archived: true } });
          items.push({ op: 'update', id: t.id, synced: newState(t.values, true) });
          n.trashed++;
        }
        continue;
      }
      const diffusionNewer = Date.parse(t.updated_at) > Date.parse(page.last_edited_time);
      const final = merge(keys, t.values, pv, s?.values || null, diffusionNewer);
      const toNotion = changes(pv, final, keys);
      const toDiffusion = changes(t.values, final, keys);
      let inNotion = { ...pv, ...toNotion };
      if (Object.keys(toNotion).length) {
        const { skipped } = await writeNotion(page, toNotion);
        for (const k of skipped) inNotion[k] = pv[k];
        n.toNotion++;
      }
      const state = newState({ ...final, ...Object.fromEntries(keys.filter((k) => !sameValue(inNotion[k], final[k])).map((k) => [k, inNotion[k]])) }, false);
      if (Object.keys(toDiffusion).length || stateJson(state) !== stateJson(s)) {
        items.push({ op: 'update', id: t.id, ...(Object.keys(toDiffusion).length ? { values: toDiffusion } : {}), synced: state });
        if (Object.keys(toDiffusion).length) n.toDiffusion++;
      }
    }

    // 2. Pages Notion sans tâche : liées à une tâche du même nom pas encore liée (import), sinon créées.
    const unlinked = tasks.filter((t) => !t.notion_page_id && !t.deleted);
    const used = new Set();
    for (const page of byPage.values()) {
      if (linked.has(cleanId(page.id))) continue;
      const pv = await valuesOf(page);
      const twin = unlinked.find((t) => !used.has(t.id) && t.values.name && pv.name && normalizeName(t.values.name) === normalizeName(pv.name));
      if (twin) {
        used.add(twin.id);
        const final = merge(keys, twin.values, pv, null, false);
        const toNotion = changes(pv, final, keys);
        if (Object.keys(toNotion).length) { await writeNotion(page, toNotion); n.toNotion++; }
        items.push({ op: 'update', id: twin.id, notion_page_id: page.id, values: changes(twin.values, final, keys), synced: newState(final, false) });
        continue;
      }
      items.push({ op: 'create', notion_page_id: page.id, values: pv, synced: newState(pv, false) });
      n.createdInDiffusion++;
    }

    // 3. Tâches de Diffusion sans page : créées dans Notion.
    for (const t of unlinked.filter((x) => !used.has(x.id))) {
      const fields = Object.fromEntries(keys.map((k) => [k, t.values[k] ?? null]).filter(([, v]) => v !== null));
      if (!fields.name) fields.name = 'Task';
      const { properties, skipped } = await notionProperties(fields, map, null);
      const page = await notion('pages', { method: 'POST', body: { parent: { database_id: databaseId }, properties } });
      const pv = await valuesOf(page);
      items.push({ op: 'update', id: t.id, notion_page_id: page.id, ...(t.values.name ? {} : { values: { name: pv.name } }), synced: newState({ ...t.values, ...Object.fromEntries(skipped.map((k) => [k, pv[k]])), name: pv.name }, false) });
      n.createdInNotion++;
    }

    for (let i = 0; i < items.length; i += 100) {
      const r = await diffusion({ op: 'apply', items: items.slice(i, i + 100) });
      for (const x of r.results || []) if (x.id && x.notion_page_id) links.map.set(cleanId(x.notion_page_id), x.id);
    }
    for (const it of items) {
      if (it.op === 'update' && it.notion_page_id) links.map.set(cleanId(it.notion_page_id), it.id);
      if (it.trash) for (const [k, v] of links.map) if (v === it.id) links.map.delete(k);
    }
    return { ...n, notionPages: byPage.size, tasks: tasks.length };
  }

  // --- Planification : une seule synchronisation à la fois ---------------------------------------------------
  let running = null;
  let again = false;
  let soonTimer = null;
  async function run(reason = 'minute') {
    if (!ready()) return null;
    if (running) { again = true; return running; }
    running = (async () => {
      try {
        const r = await syncOnce();
        const moved = r.toDiffusion + r.toNotion + r.createdInDiffusion + r.createdInNotion + r.trashed + r.restored;
        if (moved || reason !== 'minute') log.log(`🔄 Tasks ↔ Notion (${reason}) : ${r.toDiffusion} → Diffusion, ${r.toNotion} → Notion, ${r.createdInDiffusion} créée(s) dans Diffusion, ${r.createdInNotion} créée(s) dans Notion, ${r.trashed} corbeille, ${r.restored} restaurée(s).`);
        // Any move (also Notion → Diffusion: Notion's webhook does not always arrive) asks for the update
        // email; it is only sent when the Todo list differs from the last email.
        if (moved && typeof onNotionChanged === 'function') {
          try { onNotionChanged(r); } catch (err) { log.error(`❌ Tasks ↔ Notion (après synchronisation) : ${err.message}`); }
        }
        return r;
      } catch (err) {
        log.error(`❌ Tasks ↔ Notion : ${err.message}`);
        return null;
      } finally {
        running = null;
        if (again) { again = false; setTimeout(() => run('suite'), 1000); }
      }
    })();
    return running;
  }
  // Après un webhook Notion : quelques secondes d'attente, remises à zéro à chaque événement.
  function soon(reason = 'Notion') {
    clearTimeout(soonTimer);
    soonTimer = setTimeout(() => run(reason), 4000);
  }
  function start(intervalSeconds = 60) {
    if (!ready()) {
      log.log('ℹ️ Tasks ↔ Notion inactive (DIFFUSION_USER, DIFFUSION_PASSWORD, DIFFUSION_TOKEN et NOTION_DATABASE_ID requis).');
      return false;
    }
    const every = Math.max(30, Number(intervalSeconds) || 60) * 1000;
    setTimeout(() => run('démarrage'), 5000);
    setInterval(() => run('minute'), every);
    log.log(`🔄 Tasks ↔ Notion active (toutes les ${every / 1000} s).`);
    return true;
  }

  return { ready, run, soon, start, syncOnce, merge, notionProperties, pageValues, schema, refreshLinks, diffusionLink };
}

module.exports = { createTasksSync, FIELDS };
