// The risk tier of a pull request, as a pure function of its diff, its reviews and one small config file.
//
// Rules (REVIEW.md has the table):
//   - the tier starts at medium;
//   - it is low only if EVERY changed path is on the low list;
//   - any path on the high list makes it high; no rule ever lowers a tier;
//   - veto before score: a path in a veto class makes it high whatever the size of the diff. The classes are
//     kinds of change whose effect is not in their line count (a feature flag is one line);
//   - a large diff, or a deleted test file, raises it one step; so does risk.json's "raise" (the circuit breaker);
//   - a collaborator may raise it with a risk:* label, and can never lower it below the computed floor.
// People required = low 0, medium 1, high 2. A person directing an agent-written change counts as one.
// An approval counts only if it is that person's latest review, is on the head commit, and is not by a bot or the author.
export const TIERS = ['low', 'medium', 'high'];

const globToRegExp = (glob) => new RegExp('^' + glob.split('**/').map((part) => part.split('**').map((piece) =>
  piece.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('.*')).join('(?:.*/)?') + '$');
export const matches = (path, globs) => globs.some((glob) => globToRegExp(glob).test(path));

export function floor(files, config) {
  const reasons = [];
  const paths = files.map((file) => file.path);
  let tier = 1;
  if (paths.length > 0 && paths.every((path) => matches(path, config.low))) { tier = 0; reasons.push('every changed file is documentation'); }
  const high = paths.filter((path) => matches(path, config.high));
  if (high.length) { tier = 2; reasons.push(`changes the pipeline or its rules: ${high.slice(0, 3).join(', ')}${high.length > 3 ? ', ...' : ''}`); }
  // Veto before score. One finding sets the floor to high; nothing counted below can bring it down.
  for (const veto of config.veto || []) {
    const found = paths.filter((path) => matches(path, veto.paths));
    if (found.length) { tier = 2; reasons.push(`${veto.says}: ${found.slice(0, 3).join(', ')}${found.length > 3 ? ', ...' : ''}`); }
  }
  const lines = files.reduce((sum, file) => sum + (file.additions || 0) + (file.deletions || 0), 0);
  let steps = 0;
  if (lines > config.max_lines || files.length > config.max_files) { steps += 1; reasons.push(`large change: ${lines} lines in ${files.length} files`); }
  const removedTests = files.filter((file) => file.status === 'removed' && matches(file.path, config.tests));
  if (removedTests.length) { steps += 1; reasons.push(`deletes a test: ${removedTests[0].path}`); }
  if (config.raise > 0) { steps += config.raise; reasons.push(`the floor is raised by ${config.raise} (circuit breaker)`); }
  if (steps && tier < 2) tier = Math.min(2, tier + steps);
  if (!reasons.length) reasons.push('an ordinary change');
  return { tier, reasons };
}

export function labelTier(labels) {
  const asked = labels.filter((label) => label.startsWith('risk:')).map((label) => TIERS.indexOf(label.slice(5))).filter((index) => index >= 0);
  return asked.length ? Math.max(...asked) : -1;
}

export function agentAuthored(commits, config) {
  const pattern = new RegExp(`^co-authored-by:.*(?:${config.agents.join('|')})`, 'im');
  return commits.some((commit) => pattern.test(commit.message || ''));
}

export function approvers(reviews, head, author) {
  const latest = new Map();
  for (const review of [...reviews].sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at)))) {
    if (review.state === 'COMMENTED' || review.state === 'PENDING') continue;      // a comment does not change a verdict
    latest.set(review.user, review);
  }
  return [...latest.values()]
    .filter((review) => review.state === 'APPROVED' && review.commit_id === head && !review.bot && review.user !== author)
    .map((review) => review.user).sort();
}

export function decide({ files, commits, reviews, labels, author, authorIsBot = false, head }, config) {
  const computed = floor(files, config);
  const asked = labelTier(labels);
  const tier = Math.max(computed.tier, asked);
  const reasons = [...computed.reasons];
  if (asked > computed.tier) reasons.push(`raised to ${TIERS[asked]} by a label`);
  if (asked >= 0 && asked < computed.tier) reasons.push(`a label asked for ${TIERS[asked]}; the floor is ${TIERS[computed.tier]}`);
  const people = approvers(reviews, head, author);
  const directed = agentAuthored(commits, config) && !authorIsBot;
  const have = people.length + (directed ? 1 : 0);
  return {
    floor: TIERS[computed.tier], tier: TIERS[tier], required: tier, have, approvers: people,
    director: directed ? author : null, pass: have >= tier, reasons,
    label: `risk:${TIERS[tier]}`,
  };
}
