// Tasks ↔ Notion avec un faux Notion et un faux Diffusion en mémoire (données fictives, aucun réseau).
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeWorld } = require('./fake-world');

test('Notion → Diffusion: first synchronisation creates every task, then nothing moves', async () => {
  const w = fakeWorld();
  w.makePage({ name: 'Contrat fictif', priorite: 'Urgent', dates: '2026-12-14', todo: 'Not started', person: 'Martin Messier', project: 'Projet fictif A', recur_interval: 7, notes: 'Note fictive' });
  w.makePage({ name: 'Rapport fictif', priorite: 'Cette semaine', dates: '2026-11-23', dates_end: '2026-11-25', todo: 'Done' });
  const r = await w.sync.syncOnce();
  assert.equal(r.createdInDiffusion, 2);
  const [a, b] = [...w.rows.values()];
  assert.deepEqual({ ...a.values }, { name: 'Contrat fictif', priorite: 'Urgent', dates: '2026-12-14', dates_end: null, due_date: null, todo: 'Not started', notes: 'Note fictive', recur_interval: 7, person: 'Martin Messier', project: 'Projet fictif A' });
  assert.equal(b.values.dates_end, '2026-11-25');
  assert.equal(a.synced.trashed, false);
  const before = w.calls.length;
  const r2 = await w.sync.syncOnce();
  assert.deepEqual([r2.toDiffusion, r2.toNotion, r2.createdInDiffusion, r2.createdInNotion, r2.trashed], [0, 0, 0, 0, 0]);
  assert.equal(w.calls.slice(before).filter((c) => c.method === 'PATCH' || c.body?.op === 'apply').length, 0, 'no writes when nothing changed');
});

test('edits on one side go to the other; both sides on the same field: the newest wins; other fields merge', async () => {
  const w = fakeWorld();
  const page = w.makePage({ name: 'Tâche fictive', priorite: 'Non prioritaire', todo: 'Not started' });
  await w.sync.syncOnce();
  const row = [...w.rows.values()][0];
  // Diffusion : nom + projet + personne ; Notion : statut.
  Object.assign(row.values, { name: 'Renommée dans Diffusion', project: 'Projet fictif B', person: 'Martin Messier' }); row.updated_at = w.tick();
  w.setProps(page, { todo: 'In progress' });
  let r = await w.sync.syncOnce();
  assert.equal(r.toNotion, 1); assert.equal(r.toDiffusion, 1);
  assert.equal(w.nv(page).name, 'Renommée dans Diffusion');
  assert.equal(w.nv(page).project, 'Projet fictif B');
  assert.equal(w.nv(page).person, 'Martin Messier');
  assert.equal(row.values.todo, 'In progress');
  // Même champ des deux côtés : Notion modifié après Diffusion → Notion gagne.
  row.values.priorite = 'Urgent'; row.updated_at = w.tick();
  w.setProps(page, { priorite: 'Cette semaine' });
  await w.sync.syncOnce();
  assert.equal(row.values.priorite, 'Cette semaine');
  assert.equal(w.nv(page).priorite, 'Cette semaine');
  // Puis Diffusion modifié après Notion → Diffusion gagne.
  w.setProps(page, { priorite: 'Non prioritaire' });
  row.values.priorite = 'Urgent'; row.updated_at = w.tick();
  await w.sync.syncOnce();
  assert.equal(w.nv(page).priorite, 'Urgent');
  // Un champ vidé dans Diffusion est vidé dans Notion.
  row.values.project = null; row.updated_at = w.tick();
  await w.sync.syncOnce();
  assert.equal(w.nv(page).project, null);
});

test('Diffusion → Notion: a new task becomes a Notion page, linked; an unknown project is not written', async () => {
  const w = fakeWorld();
  const id = w.dRow({ name: 'Créée dans Diffusion', priorite: 'Urgent', dates: '2026-12-30', todo: 'Not started', project: 'Projet inconnu' });
  const r = await w.sync.syncOnce();
  assert.equal(r.createdInNotion, 1);
  const row = w.rows.get(id);
  const page = w.notion.get(row.notion_page_id);
  assert.ok(page);
  assert.equal(w.nv(page).name, 'Créée dans Diffusion');
  assert.equal(w.nv(page).dates, '2026-12-30');
  assert.equal(w.nv(page).project, null);
  assert.equal(row.values.project, 'Projet inconnu', 'Diffusion keeps its value');
  const r2 = await w.sync.syncOnce();
  assert.equal(r2.createdInNotion + r2.createdInDiffusion, 0, 'no duplicate');
  assert.equal(row.values.project, 'Projet inconnu', 'still not overwritten by the empty Notion value');
});

test('a task imported by CSV (same name, no page yet) is linked, not duplicated', async () => {
  const w = fakeWorld();
  w.makePage({ name: 'Taxes fictives', priorite: 'Non prioritaire', dates: '2027-01-13', todo: 'Not started' });
  const id = w.dRow({ name: 'Taxes fictives', priorite: 'Non prioritaire', dates: '2027-01-13', notes: 'Ajouté dans Diffusion' });
  const r = await w.sync.syncOnce();
  assert.equal(r.createdInDiffusion + r.createdInNotion, 0);
  const row = w.rows.get(id);
  assert.ok(row.notion_page_id);
  assert.equal(row.values.todo, 'Not started');
  assert.equal(w.nv(w.notion.get(row.notion_page_id)).notes, 'Ajouté dans Diffusion');
});

test('trash: Notion trash → Diffusion trash; restored in Diffusion → back in Notion; trashed in Diffusion → Notion trash', async () => {
  const w = fakeWorld();
  const page = w.makePage({ name: 'À jeter', todo: 'Not started' });
  await w.sync.syncOnce();
  const row = [...w.rows.values()][0];
  page.archived = true; page.in_trash = true; page.last_edited_time = w.tick();
  let r = await w.sync.syncOnce();
  assert.equal(r.trashed, 1); assert.equal(row.deleted, true); assert.equal(row.synced.trashed, true);
  assert.equal((await w.sync.syncOnce()).trashed, 0, 'stable');
  // Restaurée dans Diffusion (avec un nouveau nom) → la page revient.
  row.deleted = false; row.values.name = 'Gardée finalement'; row.updated_at = w.tick();
  r = await w.sync.syncOnce();
  assert.equal(r.restored, 1); assert.equal(page.archived, false); assert.equal(w.nv(page).name, 'Gardée finalement');
  // Mise à la corbeille dans Diffusion → corbeille Notion.
  row.deleted = true; row.updated_at = w.tick();
  r = await w.sync.syncOnce();
  assert.equal(page.archived, true); assert.equal(row.synced.trashed, true);
  // Restaurée dans Notion → revient dans Diffusion.
  page.archived = false; page.in_trash = false; w.setProps(page, { todo: 'Done' });
  r = await w.sync.syncOnce();
  assert.equal(r.restored, 1); assert.equal(row.deleted, false); assert.equal(row.values.todo, 'Done');
});

test('a page that cannot be read (access removed) never sends a task to the trash', async () => {
  const w = fakeWorld();
  const page = w.makePage({ name: 'Inaccessible' });
  await w.sync.syncOnce();
  w.notion.delete(page.id);
  const r = await w.sync.syncOnce();
  assert.equal(r.trashed, 0);
  assert.equal([...w.rows.values()][0].deleted, false);
});

test('dates: the time set in Notion (Notion Calendar) is kept while the day does not change', async () => {
  const w = fakeWorld();
  const page = w.makePage({ name: 'Rendez-vous fictif' });
  page.properties.Dates = { type: 'date', date: { start: '2026-12-23T14:00:00.000-05:00', end: '2026-12-23T15:30:00.000-05:00', time_zone: null } };
  await w.sync.syncOnce();
  const row = [...w.rows.values()][0];
  assert.equal(row.values.dates, '2026-12-23');
  row.values.name = 'Rendez-vous renommé'; row.updated_at = w.tick();
  await w.sync.syncOnce();
  assert.equal(page.properties.Dates.date.start, '2026-12-23T14:00:00.000-05:00', 'time kept');
  row.values.dates = '2026-12-24'; row.values.dates_end = null; row.updated_at = w.tick();
  await w.sync.syncOnce();
  assert.deepEqual([page.properties.Dates.date.start, page.properties.Dates.date.end], ['2026-12-24', null]);
});

test('merge rules', () => {
  const { merge } = fakeWorld().sync;
  const k = ['a', 'b', 'c', 'd'];
  assert.deepEqual(merge(k, { a: 1, b: 'D', c: 'x', d: 'D' }, { a: 1, b: 'x', c: 'N', d: 'N' }, { a: 1, b: 'x', c: 'x', d: 'x' }, true), { a: 1, b: 'D', c: 'N', d: 'D' });
  assert.deepEqual(merge(k, { a: 1, b: 'D', c: 'x', d: 'D' }, { a: 1, b: 'x', c: 'N', d: 'N' }, { a: 1, b: 'x', c: 'x', d: 'x' }, false).d, 'N');
  assert.deepEqual(merge(['a', 'b'], { a: 'D', b: 'D' }, { a: 'N', b: null }, null, true), { a: 'N', b: 'D' }, 'first link: Notion first unless empty');
});

test('email links open the task in Diffusion once it is synchronised', async () => {
  const w = fakeWorld();
  const page = w.makePage({ name: 'Lien fictif' });
  assert.equal(w.sync.diffusionLink(page.id), null);
  await w.sync.syncOnce();
  const row = [...w.rows.values()][0];
  assert.equal(w.sync.diffusionLink(page.id), `https://diffusion.test/tasks/?contact=${row.id}`);
  assert.equal(w.sync.diffusionLink(page.id.replace(/-/g, '')), `https://diffusion.test/tasks/?contact=${row.id}`);
  row.deleted = true;
  await w.sync.refreshLinks(0);
  assert.equal(w.sync.diffusionLink(page.id), null, 'a task in the trash keeps its Notion link');
});

test('a change made in Diffusion or in Notion asks for the update email, once', async () => {
  const calls = [];
  const w = fakeWorld({ onNotionChanged: (r) => calls.push(r) });
  await w.sync.run('premier');
  const before = calls.length;
  w.dRow({ name: 'Cochée dans Diffusion', priorite: 'Urgent', dates: '2026-12-30', todo: 'Not started' });
  await w.sync.run('minute');
  assert.equal(calls.length, before + 1);
  await w.sync.run('minute');
  assert.equal(calls.length, before + 1, 'nothing moved: no email');
  const page = w.makePage({ name: 'Changée dans Notion', priorite: 'Non prioritaire', todo: 'Not started' });
  await w.sync.run('minute');
  assert.equal(calls.length, before + 2, 'a task made in Notion reaches Diffusion: email check');
  w.setProps(page, { priorite: 'Urgent' });
  await w.sync.run('minute');
  assert.equal(calls.length, before + 3, 'a change in Notion reaches Diffusion: email check');
  await w.sync.run('minute');
  assert.equal(calls.length, before + 3, 'nothing moved: no email');
});
