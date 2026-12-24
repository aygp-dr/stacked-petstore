// A stand-in production with two slots, for the local tests of a rollout judged on telemetry
// (queue/rollout.mjs; docs/rollout-model.md). One of these stands for each lane's production
// in the fake forge. Used as it always was, it is one slot: `serving` is the commit that takes
// all the traffic, and a deploy replaces it. A rollout uses the rest.
//
//   stable      `serving`: the commit that takes the traffic the candidate does not
//   candidate   a second build beside it, or null
//   weight      the share of visits, in percent, that go to the candidate
//   markers     one per deployment to a slot: { slot, sha, at }. `at` is in minutes.
//   minute      the clock. Nothing here waits: baking for ten minutes makes ten minutes of visits.
//   schema      the migrations applied to the one database both slots share
//   rows        adoption requests written to that database. A rollback does not take them back.
//
// Telemetry is generated, not measured, and deterministic from a seed. Each minute `visits`
// people arrive and are split by the weight. A slot's error rate and its adoption requests
// per visit come from what its tree contains, the way fault.json travels with a change:
//
//   plant/errors-ID       contents RATE: this build answers that share of visits with an error
//   plant/adoptions-ID    contents RATE: that share of this build's visits ask to adopt
//   plant/migration-ID    contents {"kind": "expand"} (it has a down) or {"kind": "contract"} (it has none)
//
// The generator rounds the expected count up or down by a seeded draw. It is not a model of
// noise: a healthy candidate reads as healthy every time, so that a case fails for what was
// planted and for nothing else. The arithmetic that judges it (queue/rollout.mjs) is tested
// with numbers written by hand as well (test/queue-rollout.test.mjs).
//
// What the platform does wrong is rigged here, not in a tree (`rig`):
//
//   incident    RATE added to BOTH slots' error rates: the platform's bad hour, not the change's
//   visits      people per minute (1000 unless said): a quiet hour
//   missing     'candidate' or 'stable': the provider answers, with nothing for that slot
//   marker      'missing': no marker is written for the candidate; 'other': it names another commit
//   dropLabel   the header that marks verification traffic is lost on the way, so probes count as visitors
//   probes      how many requests one verification sends (400 unless said)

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
    this.schema = [];
    this.applied = [];          // migrations the candidate's deployment applied, for its rollback: [{ id, kind }]
    this.rows = 0;
    this.retired = [];          // builds that were stable and are no longer deployable from a slot
    this.broken = '';           // why the stable slot cannot serve, if it cannot (a migration with no down was left applied)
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

  slots() {
    return { stable: this.serving, candidate: this.candidate, weight: this.weight, migrations: this.applied.map((m) => ({ ...m })), schema: [...this.schema] };
  }

  rates(sha) {
    const traits = this.traits(sha);
    return { errors: Math.min(1, (traits.errors ?? NORMAL.errors) + (this.rig.incident || 0)), adoptions: traits.adoptions ?? NORMAL.adoptions };
  }

  // The expected count, rounded up or down by a seeded draw.
  count(n, share) { return Math.min(n, Math.floor(n * share + this.random())); }

  // A build goes into the candidate slot and takes no traffic yet. Its migrations are applied to the
  // shared database first: that is what makes them matter.
  place(sha) {
    this.candidate = sha;
    this.weight = 0;
    this.applied = [];
    for (const migration of this.traits(sha).migrations || []) {
      if (this.schema.includes(migration.id)) continue;
      this.schema.push(migration.id);
      this.applied.push({ id: migration.id, kind: migration.kind, reversible: migration.kind !== 'contract' });
    }
    this.minute += TAKES.deploy;
    if (this.rig.marker !== 'missing') this.markers.push({ slot: 'candidate', sha: this.rig.marker === 'other' ? this.serving : sha, at: this.minute });
    return { migrations: this.applied.map((m) => ({ ...m })) };
  }

  // Verification traffic to the candidate. It carries a label; the provider reports labelled traffic
  // apart. If the label is lost on the way, these are visitors who never adopt.
  probe() {
    const visits = this.rig.probes ?? NORMAL.probes;
    const errors = this.count(visits, this.rates(this.candidate).errors);
    const sample = { at: this.minute, slot: 'candidate', sha: this.candidate, visits: 0, errors: 0, adoptions: 0, synthetic: { visits: 0, errors: 0 } };
    if (this.rig.dropLabel) { sample.visits = visits; sample.errors = errors; } else sample.synthetic = { visits, errors };
    this.samples.push(sample);
    return { labelled: !this.rig.dropLabel, requests: visits };
  }

  // Minutes pass, and people visit.
  bake(minutes) {
    for (let i = 0; i < minutes; i++) {
      this.minute++;
      const people = this.rig.visits ?? NORMAL.visits;
      const toCandidate = this.candidate ? Math.round((people * this.weight) / 100) : 0;
      for (const [slot, sha, visits] of [['stable', this.serving, people - toCandidate], ['candidate', this.candidate, toCandidate]]) {
        if (!sha || visits <= 0) continue;
        const rates = this.rates(sha);
        // A stable slot whose schema was taken from under it answers nothing but errors.
        const errors = slot === 'stable' && this.broken ? visits : this.count(visits, rates.errors);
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
    return out;
  }

  // The candidate takes everything and becomes the stable slot. The build that was stable is retired:
  // from here on, going back to it is a deployment, not a move of the weight.
  promote() {
    this.retired.push(this.serving);
    this.serving = this.candidate;
    this.candidate = null;
    this.weight = 0;
    // `applied` is kept: these are still the migrations that stand between this build and the one before it.
    this.minute += TAKES.shift;
    this.markers.push({ slot: 'stable', sha: this.serving, at: this.minute });
  }

  // The quick way back, while the stable slot still holds the build: the weight to zero, the candidate
  // dropped, and each migration that has a down taken back out. The rows written meanwhile stay.
  // A migration with no down stays applied, and a stable build that cannot live with it is broken:
  // whoever calls this for such a rollout is pretending.
  abandon() {
    const down = [];
    for (const migration of [...this.applied].reverse()) {
      if (!migration.reversible) { this.broken = `migration ${migration.id} has no down, and the stable build was written before it`; continue; }
      this.schema = this.schema.filter((id) => id !== migration.id);
      down.push(migration.id);
    }
    this.candidate = null;
    this.weight = 0;
    this.applied = [];
    this.minute += TAKES.shift;
    return { down, took: TAKES.shift };
  }

  // The slow way: a deployment of a commit to the stable slot, replacing whatever was in either. Going
  // to another commit than the one that applied them, each migration with a down is taken back out;
  // one without stays, as in abandon().
  deploy(sha) {
    const down = [];
    if (sha !== this.serving || this.candidate) {
      for (const migration of [...this.applied].reverse()) {
        if (!migration.reversible) { this.broken = `migration ${migration.id} has no down, and the build deployed was written before it`; continue; }
        this.schema = this.schema.filter((id) => id !== migration.id);
        down.push(migration.id);
      }
      this.applied = [];
    }
    this.serving = sha;
    this.candidate = null;
    this.weight = 0;
    this.minute += TAKES.deploy;
    this.markers.push({ slot: 'stable', sha, at: this.minute });
    return { took: TAKES.deploy, down };
  }
}
