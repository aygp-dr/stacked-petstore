// A stand-in production with two slots, for the local tests of a rollout judged on telemetry
// (queue/rollout.mjs; docs/rollout-model.md). One of these stands for each lane's production
// in the fake forge. Used as it always was, it is one slot: `serving` is the commit that takes
// all the traffic, and a deploy replaces it. A rollout uses the rest.
//
//   stable      `serving`: the commit that takes the traffic the candidate does not
//   candidate   a second build beside it, or null
//   weight      the share of visits, in percent, that go to the candidate
//   markers     one per deployment to a slot: { slot, sha, at, by }. `at` is in minutes; `by` is the run that put a candidate there.
//   minute      the clock. Nothing here waits: baking for ten minutes makes ten minutes of visits.
//   schema      the migrations applied to the one database both slots share: [{ id, kind }]
//   rows        adoption requests written to that database. A rollback does not take them back.
//
// MIGRATIONS ARE READ FROM THE TREE, FORWARD AND BACK. A build declares the migrations it needs (below).
// Putting a build in a slot applies those the schema does not have. Deploying a build that does NOT
// declare a migration the schema has is going back: one with a down is taken out, one without stays.
// A build cannot serve a schema that holds a migration with no down which the build does not declare
// (a column it reads is gone): it answers nothing but errors, and `broken` says why. That is worked out
// from the schema and the tree each time it is asked, so it is true whichever way the state was reached.
//
// Telemetry is generated, not measured, and deterministic from a seed. Each minute `visits`
// people arrive and are split by the weight. A slot's error rate and its adoption requests
// per visit come from what its tree contains, the way fault.json travels with a change:
//
//   plant/errors-ID       contents RATE: this build answers that share of visits with an error
//   plant/adoptions-ID    contents RATE: that share of this build's visits ask to adopt
//   plant/migration-ID    contents {"kind": "expand"} (it has a down); anything else has none ("contract")
//
// The generator rounds the expected count up or down by a seeded draw. It is not a model of
// noise: a healthy candidate reads as healthy every time, so that a case fails for what was
// planted and for nothing else. The arithmetic that judges it (queue/rollout.mjs) is tested
// with numbers written by hand as well (test/queue-rollout.test.mjs).
//
// What the platform does wrong is rigged here, not in a tree (`rig`):
//
//   incident    RATE added to BOTH slots' error rates: the platform's bad hour, not the change's
//   errors      { stable: RATE, candidate: RATE }: that slot answers that share with an error, whatever it holds
//   visits      people per minute (1000 unless said): a quiet hour
//   missing     'candidate' or 'stable': the provider answers, with nothing for that slot
//   marker      'missing': no marker is written for the candidate; 'other': it names another commit
//   dropLabel   the header that marks verification traffic is lost on the way, so probes count as visitors
//   probes      how many requests one verification sends (400 unless said)
//   probe       'gone': the candidate slot gives verification no answer; 'stable': the router sends it to the stable slot
//   corrupt     { slot, field, value }: the provider's answer for that slot has that field set to that value
//               (NaN, a string, -1 ...); value undefined: the field is left out

export const NORMAL = Object.freeze({ errors: 0.02, adoptions: 0.1, visits: 1000, probes: 400 });
// How long each way back takes, in minutes of the clock above. Moving the weight is one step of a
// router; a deployment is a build fetched, stamped, served and verified.
export const TAKES = Object.freeze({ shift: 1, deploy: 8 });

// A small seeded generator (mulberry32): the same seed, the same visits.
const seeded = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export class Production {
  // traits(sha): what the tree of a commit says about how its build behaves.
  constructor({ seed = 1, traits = () => ({}) } = {}) {
    this.serving = null;
    this.candidate = null;
    this.weight = 0;
    this.markers = [];
    this.minute = 0;
    this.samples = [];
    this.schema = [];           // [{ id, kind }], in the order applied
    this.placed = [];           // ids the candidate's placement applied: what abandoning it takes back out, where it can
    this.placedBy = null;       // the run that put the candidate there
    this.rows = 0;
    this.retired = [];          // builds that were stable and are no longer deployable from a slot
    this.rig = {};
    this.traits = traits;
    this.random = seeded(seed);
  }

  // What takes the traffic. At rest that is one commit. In the middle of a rollout it is two, and the
  // answer says so: nobody may take it for a commit.
  answer() {
    if (!this.candidate || this.weight === 0) return this.serving;
    if (this.weight === 100) return this.candidate;
    return `mixed:${this.serving}+${this.candidate}@${this.weight}`;
  }

  declared(sha) { return (this.traits(sha).migrations || []).map((m) => ({ id: m.id, kind: m.kind === 'expand' ? 'expand' : 'contract' })); }

  // The migrations in the schema that have no down and that a build does not declare: what it cannot live with.
  unfit(sha) {
    const knows = new Set(this.declared(sha).map((m) => m.id));
    return this.schema.filter((m) => m.kind !== 'expand' && !knows.has(m.id)).map((m) => m.id);
  }

  // Why the stable slot cannot serve, if it cannot.
  get broken() {
    const missing = this.serving ? this.unfit(this.serving) : [];
    return missing.length ? `the schema holds ${missing.join(', ')}, which has no down, and the stable build was written before it` : '';
  }

  // What anyone outside can be told about the slots. `schema` says of each migration whether it has a down.
  slots() {
    const slots = { stable: this.serving, candidate: this.candidate, weight: this.weight, by: this.candidate ? this.placedBy : null, placed: [...this.placed], schema: this.schema.map((m) => ({ ...m, reversible: m.kind === 'expand' })) };
    // Rigged: an answer of a shape nobody foresaw, with no word about the schema at all.
    if (this.rig.noSchema) delete slots.schema;
    return slots;
  }

  // Bring the schema to what a build declares. Forward: apply what it declares and the schema lacks.
  // Back: take out what the schema has and it does not declare, where there is a down.
  migrate(sha, { back }) {
    const up = [];
    const down = [];
    const knows = new Set(this.declared(sha).map((m) => m.id));
    for (const migration of this.declared(sha)) {
      if (this.schema.some((m) => m.id === migration.id)) continue;
      this.schema.push(migration);
      up.push(migration.id);
    }
    if (back) {
      for (const migration of [...this.schema].reverse()) {
        if (knows.has(migration.id) || migration.kind !== 'expand') continue;
        this.schema = this.schema.filter((m) => m.id !== migration.id);
        down.push(migration.id);
      }
    }
    return { up, down };
  }

  rates(sha, slot = '') {
    const traits = this.traits(sha);
    const errors = this.rig.errors?.[slot] ?? Math.min(1, (traits.errors ?? NORMAL.errors) + (this.rig.incident || 0));
    return { errors, adoptions: traits.adoptions ?? NORMAL.adoptions };
  }

  // The expected count, rounded up or down by a seeded draw.
  count(n, share) { return Math.min(n, Math.floor(n * share + this.random())); }

  // A build goes into the candidate slot and takes no traffic yet. Its migrations are applied to the
  // shared database first: that is what makes them matter.
  place(sha, run = null) {
    this.candidate = sha;
    this.weight = 0;
    this.placedBy = run;
    this.placed = this.migrate(sha, { back: false }).up;
    this.minute += TAKES.deploy;
    if (this.rig.marker !== 'missing') this.markers.push({ slot: 'candidate', sha: this.rig.marker === 'other' ? this.serving : sha, at: this.minute, by: run });
    return { migrations: this.slots().schema.filter((m) => this.placed.includes(m.id)) };
  }

  // Verification traffic to the candidate. It carries a label; the provider reports labelled traffic
  // apart. If the label is lost on the way, these are visitors who never adopt.
  probe() {
    const visits = this.rig.probes ?? NORMAL.probes;
    const errors = this.candidate ? this.count(visits, this.rates(this.candidate, 'candidate').errors) : 0;
    const sample = { at: this.minute, slot: 'candidate', sha: this.candidate, visits: 0, errors: 0, adoptions: 0, synthetic: { visits: 0, errors: 0 } };
    if (this.rig.dropLabel) { sample.visits = visits; sample.errors = errors; } else sample.synthetic = { visits, errors };
    this.samples.push(sample);
    // What answered: the candidate, with the commit it serves and the run that put it there. Or nobody
    // (the slot is empty or does not answer). Or the stable slot, when the router sent the request there.
    const answered = this.rig.probe === 'gone' || !this.candidate ? { serves: null, by: null } : this.rig.probe === 'stable' ? { serves: this.serving, by: 'stable' } : { serves: this.candidate, by: this.placedBy };
    return { labelled: !this.rig.dropLabel, requests: visits, ...answered };
  }

  // Minutes pass, and people visit.
  bake(minutes) {
    for (let i = 0; i < minutes; i++) {
      this.minute++;
      const people = this.rig.visits ?? NORMAL.visits;
      const toCandidate = this.candidate ? Math.round((people * this.weight) / 100) : 0;
      for (const [slot, sha, visits] of [['stable', this.serving, people - toCandidate], ['candidate', this.candidate, toCandidate]]) {
        if (!sha || visits <= 0) continue;
        const rates = this.rates(sha, slot);
        // A build whose schema was taken from under it answers nothing but errors.
        const errors = this.unfit(sha).length ? visits : this.count(visits, rates.errors);
        const adoptions = this.count(visits - errors, rates.adoptions);
        this.rows += adoptions;
        this.samples.push({ at: this.minute, slot, sha, visits, errors, adoptions, synthetic: { visits: 0, errors: 0 } });
      }
    }
  }

  // What the provider has for each slot since a minute: totals, organic and synthetic apart.
  // A slot with nothing recorded is absent from the answer, not zero.
  telemetry(since) {
    const out = {};
    for (const sample of this.samples) {
      if (sample.at < since || sample.slot === this.rig.missing) continue;
      if (sample.sha !== (sample.slot === 'candidate' ? this.candidate : this.serving)) continue;
      const slot = out[sample.slot] ||= { visits: 0, errors: 0, adoptions: 0, synthetic: { visits: 0, errors: 0 } };
      slot.visits += sample.visits;
      slot.errors += sample.errors;
      slot.adoptions += sample.adoptions;
      slot.synthetic.visits += sample.synthetic.visits;
      slot.synthetic.errors += sample.synthetic.errors;
    }
    const bad = this.rig.corrupt;
    if (bad && out[bad.slot]) { if (bad.value === undefined) delete out[bad.slot][bad.field]; else out[bad.slot][bad.field] = bad.value; }
    // Rigged: the provider goes on giving its first answer, whatever has happened since.
    if (this.rig.frozen) { this.frozen ||= JSON.stringify(out); return JSON.parse(this.frozen); }
    this.frozen = null;
    return out;
  }

  // The candidate takes everything and becomes the stable slot. The build that was stable is retired:
  // from here on, going back to it is a deployment, not a move of the weight.
  promote() {
    this.retired.push(this.serving);
    this.serving = this.candidate;
    this.candidate = null;
    this.weight = 0;
    this.placed = [];
    this.placedBy = null;
    this.minute += TAKES.shift;
    this.markers.push({ slot: 'stable', sha: this.serving, at: this.minute });
  }

  // The quick way back, while the stable slot still holds the build: the weight to zero, the candidate
  // dropped, and each migration its placement applied that has a down taken back out. The rows written
  // meanwhile stay. A migration with no down stays applied. With no candidate there, it does nothing.
  abandon() {
    if (!this.candidate) return { down: [], took: 0, done: false };
    const down = [];
    for (const id of [...this.placed].reverse()) {
      const migration = this.schema.find((m) => m.id === id);
      if (!migration || migration.kind !== 'expand') continue;
      this.schema = this.schema.filter((m) => m.id !== id);
      down.push(id);
    }
    this.candidate = null;
    this.weight = 0;
    this.placed = [];
    this.placedBy = null;
    this.minute += TAKES.shift;
    return { down, took: TAKES.shift, done: true };
  }

  // The slow way: a deployment of a commit to the stable slot, replacing whatever was in either. The schema
  // is brought to what that commit declares, forward and back (migrate()). A commit that is not one (a
  // test's "unknown") changes no schema.
  deploy(sha) {
    const { up, down } = /^[0-9a-f]{40}$/.test(String(sha)) ? this.migrate(sha, { back: true }) : { up: [], down: [] };
    this.serving = sha;
    this.candidate = null;
    this.weight = 0;
    this.placed = [];
    this.placedBy = null;
    this.minute += TAKES.deploy;
    this.markers.push({ slot: 'stable', sha, at: this.minute });
    return { took: TAKES.deploy, down, up };
  }
}
