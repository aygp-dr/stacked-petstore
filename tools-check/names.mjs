// The tools the store's script offers to an in-browser agent, read from its text. The script registers
// every tool through one helper, tool('name', ...), so the list can be read without a browser.
// Part of the developer check (npm run check:tools); the gate does not use it.
export const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

export function declaredTools(script) {
  // A line that is only a comment declares nothing, whatever it quotes.
  const code = script.replace(/^\s*\/\/.*$/gm, '');
  return [...code.matchAll(/\btool\(\s*'([^']*)'/g)].map((match) => match[1]);
}

// What expected.json says, compared with what the script declares.
export function toolFindings(declared, { max, names }) {
  const findings = [];
  for (const name of declared.filter((name) => !TOOL_NAME.test(name))) findings.push(`tool ${JSON.stringify(name)}: a name is 1 to 128 letters, digits, "_", "-" or "."`);
  for (const name of new Set(declared.filter((name, i) => declared.indexOf(name) !== i))) findings.push(`tool ${name}: declared more than once`);
  for (const name of names.filter((name) => !declared.includes(name))) findings.push(`tool ${name}: expected, not offered by the script. Renaming or removing a tool breaks every agent that calls it`);
  for (const name of declared.filter((name) => !names.includes(name))) findings.push(`tool ${name}: offered by the script, not expected`);
  if (declared.length > max) findings.push(`tools: ${declared.length} offered, at most ${max}`);
  return findings;
}
