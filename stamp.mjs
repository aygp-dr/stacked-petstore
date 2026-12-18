// The production stamp: version.json and health.json as this environment serves them.
// A build is made once and validated on staging; production deploys that same build, and
// this is the one step that differs per environment. It is where `wrong-sha` lives: a
// change whose build is right and whose production configuration is not, which only
// production can show.
//   DEPLOY=1 BUILD_SHA=<sha> node stamp.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fault } from './faults.mjs';

const OUT = process.env.OUT || 'dist';
const SHA = process.env.BUILD_SHA || 'dev';
if (!fs.existsSync(path.join(OUT, 'version.json'))) { console.error(`stamp: no build in ${OUT}`); process.exit(2); }
const health = JSON.parse(fs.readFileSync(path.join(OUT, 'health.json'), 'utf8'));
const servedSha = process.env.DEPLOY === '1' && fault() === 'wrong-sha' ? '0000000000000000000000000000000000000000' : SHA;
fs.writeFileSync(path.join(OUT, 'version.json'), JSON.stringify({ sha: servedSha }) + '\n');
fs.writeFileSync(path.join(OUT, 'health.json'), JSON.stringify({ ...health, sha: servedSha }) + '\n');
console.log(`stamp: ${OUT} serves ${servedSha}`);
