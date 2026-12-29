// Lanes. A lane is one queue: the branch it lands on, the tag that names what its production
// serves, its update log, its halt, and the prefix of its group refs. The driver, the log and
// the git plumbing take a lane and touch nothing outside it; queue/git.mjs refuses a push to
// a ref the lane does not own.
//
//   main   the single path to `main` and to production (the public site). Nothing about it
//          changes by there being another lane.
//   lab    a second queue on the branch `lab`, for running scenarios and the queue's own code
//          without moving `main`, the `production` tag or the public site. Its production is
//          a mock (61-env-lab.yml): the validated build, stamped, served on loopback in a
//          runner and verified there. It can be reset to `main`'s tree by a logged act.
//
// Everything that differs between lanes is in this file. docs/queue-model.md, section 10.
const lane = (fields) => Object.freeze({ ...fields, refs: Object.freeze({ ...fields.refs }) });

export const LANES = Object.freeze({
  main: lane({
    name: 'main',
    branch: 'main',
    refs: { branch: 'refs/heads/main', production: 'refs/tags/production', log: 'refs/queue/log', halt: 'refs/queue/halt', groupPrefix: 'refs/heads/queue/group-' },
    // What sync() copies from the remote.
    fetch: ['refs/heads/main', 'refs/tags/production', 'refs/queue/*'],
    // The commit status the ruleset on the lane's branch requires, and only this lane's drain sets.
    status: 'queue',
    // Changes under these paths are not landed by this lane's queue.
    protectedPaths: ['.github/', 'queue/'],
    // Top-level trees a group must share with the lane's branch for its staging run to count.
    pipelinePaths: ['.github', 'queue'],
    // Branches whose copy of the drain workflow may drive this lane.
    runsFrom: ['main'],
    // The branch this lane can be reset to; null: never reset.
    resetsTo: null,
    // The repository variable that names the role allowed to clear or reset, and its default.
    clearPermission: { variable: 'QUEUE_CLEAR_PERMISSION', fallback: 'admin' },
    // Can its production hold two builds and split traffic between them? The public site is one
    // static site: every visitor gets the same files, so there is nothing to weigh. It is deployed
    // whole and verified, as it always was.
    rollout: false,
  }),
  lab: lane({
    name: 'lab',
    branch: 'lab',
    refs: { branch: 'refs/heads/lab', production: 'refs/tags/lab/production', log: 'refs/queue/lab/log', halt: 'refs/queue/lab/halt', groupPrefix: 'refs/heads/queue/lab/group-' },
    fetch: ['refs/heads/lab', 'refs/tags/lab/production', 'refs/queue/lab/*', 'refs/heads/main'],
    status: 'queue-lab',
    // The workflow token cannot push a change to a workflow file, so no queue can land one.
    // The queue's own code can go through this lane: that is part of what it is for.
    protectedPaths: ['.github/'],
    pipelinePaths: ['.github'],
    runsFrom: ['main', 'lab'],
    resetsTo: 'main',
    clearPermission: { variable: 'QUEUE_LAB_CLEAR_PERMISSION', fallback: 'write' },
    // Its production is a mock, so it can be given two slots and a weight: a rollout judged on
    // telemetry (queue/rollout.mjs) may be asked for here, with ROLLOUT=telemetry.
    rollout: true,
  }),
});

export function laneNamed(name) {
  const found = LANES[name || 'main'];
  if (!found) throw new Error(`unknown lane: ${JSON.stringify(name)}; known: ${Object.keys(LANES).join(', ')}`);
  return found;
}

// Is `ref` one this lane may write? Its branch, its production tag, its log, its halt, its group refs.
export function owns(lane, ref) {
  const { branch, production, log, halt, groupPrefix } = lane.refs;
  return [branch, production, log, halt].includes(ref) || ref.startsWith(groupPrefix);
}

export const otherLanes = (lane) => Object.values(LANES).filter((other) => other.name !== lane.name);

// A group ref of this lane, as GitHub names the branch of a run: queue/group-abc123, queue/lab/group-abc123.
export const groupBranch = (lane) => new RegExp(`^${lane.refs.groupPrefix.slice('refs/heads/'.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[0-9a-f]+$`);

// Two lanes must not be able to name the same ref, or a ref inside the other's group prefix.
export function overlaps(lanes = Object.values(LANES)) {
  const findings = [];
  for (const a of lanes) {
    for (const b of lanes) {
      if (a === b) continue;
      for (const [role, ref] of Object.entries(b.refs)) {
        if (role === 'groupPrefix' ? ref.startsWith(a.refs.groupPrefix) || a.refs.groupPrefix.startsWith(ref) : owns(a, ref)) findings.push(`${b.name}'s ${role} (${ref}) is inside what ${a.name} owns`);
      }
      if (a.branch === b.branch) findings.push(`${a.name} and ${b.name} share the branch ${a.branch}`);
      if (a.status === b.status) findings.push(`${a.name} and ${b.name} share the status ${a.status}`);
    }
  }
  return findings;
}
