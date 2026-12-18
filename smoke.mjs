// smoke.mjs URL SHA: the deployed site serves this build, and every route answers.
// Retries the version check (TRIES x 10s) because a deploy takes a moment to reach the edge.
const [url, sha] = process.argv.slice(2);
if (!url || !sha) { console.error('usage: node smoke.mjs URL SHA'); process.exit(2); }
const base = url.endsWith('/') ? url : `${url}/`;
const tries = Number(process.env.TRIES || 18);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (route) => { const r = await fetch(new URL(route, base), { cache: 'no-store' }); return { status: r.status, body: await r.text() }; };

let served = '';
for (let i = 1; i <= tries; i++) {
  try { served = JSON.parse((await get('version.json')).body).sha; } catch { served = '(unreadable)'; }
  if (served === sha) break;
  if (i < tries) await wait(10000);
}
const failures = [];
if (served !== sha) failures.push(`version.json serves ${served}, expected ${sha}`);
const health = await get('health.json');
if (health.status !== 200 || !health.body.includes('"ok"')) failures.push(`health.json: ${health.status}`);
for (const route of ['', 'pets/', 'pets/biscuit/', 'faq/', 'contact/']) {
  const page = await get(route);
  if (page.status !== 200) failures.push(`${route || '/'}: ${page.status}`);
}
const missing = await get('pets/no-such-pet/');
if (missing.status !== 404) failures.push(`unknown pet: ${missing.status}, expected 404`);
for (const f of failures) console.error(`smoke: ${f}`);
console.log(failures.length ? `smoke: FAIL at ${base}` : `smoke: ${base} serves ${sha}`);
process.exit(failures.length ? 1 : 0);
