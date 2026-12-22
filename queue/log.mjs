// The update log: one commit per record on refs/queue/log, oldest first, never
// rewritten. A record is JSON in the commit message; the commit's tree is empty.
// Appending is a compare-and-swap on the ref, so two writers cannot both succeed.
// Each lane (queue/lanes.mjs) has its own log; a record outside the main lane names its lane.
import { ZERO } from './git.mjs';

export class UpdateLog {
  constructor(git, now = () => new Date().toISOString()) { this.git = git; this.now = now; this.ref = git.lane.refs.log; this.lane = git.lane.name; }

  // Every record, oldest first, as the last sync() saw the log.
  records() {
    const tip = this.git.ref(this.ref);
    if (!tip) return [];
    if (this.cache?.tip !== tip) {
      this.cache = { tip, records: this.git.out(['log', '--reverse', '--format=%B%x01', tip]).split('\x01').map((body) => body.trim()).filter(Boolean)
        .map((body) => JSON.parse(body.slice(body.indexOf('\n\n') + 2))) };
    }
    return this.cache.records;
  }

  // The commit for the next record, not yet pushed: { commit, parent, record }.
  prepare(fields) {
    const parent = this.git.ref(this.ref);
    const seq = this.records().length + 1;
    const record = { seq, at: this.now(), ...(this.lane === 'main' ? {} : { lane: this.lane }), ...fields };
    const numbers = (record.prs || []).map((pr) => `#${pr.number}`).join(' ');
    const subject = `queue${this.lane === 'main' ? '' : `/${this.lane}`} ${seq}: ${record.kind}${record.reason ? ` (${record.reason})` : ''}${numbers ? ` ${numbers}` : ''}`;
    const commit = this.git.commitTree(this.git.emptyTree(), parent ? [parent] : [], `${subject}\n\n${JSON.stringify(record, null, 1)}\n`);
    return { commit, parent, record };
  }

  update(prepared) { return { ref: this.ref, to: prepared.commit, expect: prepared.parent || ZERO }; }

  // Append one record, alone or in one transaction with other ref updates.
  append(fields, withUpdates = []) {
    const prepared = this.prepare(fields);
    const pushed = this.git.push([...withUpdates, this.update(prepared)], { atomic: withUpdates.length > 0 });
    if (!pushed.ok) throw new Error(`the update log could not be appended (record ${prepared.record.seq}, ${fields.kind}): another writer moved it, or the remote refused\n${pushed.text}`);
    return prepared.record;
  }
}
