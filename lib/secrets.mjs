// Secret patterns, as data, so the scanner and its unit tests share one list.
// Nothing in this repository may contain a literal that matches one: tests build their samples at run time.
export const PATTERNS = [
  { name: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: 'github-fine-grained-token', re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'assigned-secret', re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\b\s*[:=]\s*['"][^'"\s$]{12,}['"]/i },
];

// A line that carries this marker is skipped; use it only with a reason beside it.
export const ALLOW_MARKER = 'secrets:allow';

export function scanText(text, where) {
  const findings = [];
  text.split('\n').forEach((line, index) => {
    if (line.includes(ALLOW_MARKER)) return;
    for (const { name, re } of PATTERNS) if (re.test(line)) findings.push(`${where}:${index + 1}: ${name}`);
  });
  return findings;
}
