// The tools the served script offers to an in-browser agent, read from its text. The script
// registers every tool through one helper, tool('name', ...), so the list can be read without a browser.
export const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

export function declaredTools(script) {
  // A line that is only a comment declares nothing, whatever it quotes.
  const code = script.replace(/^\s*\/\/.*$/gm, '');
  return [...code.matchAll(/\btool\(\s*'([^']*)'/g)].map((match) => match[1]);
}

// What the contract says about tools, checked against what the script declares. Zero findings or it fails.
export function toolFindings(declared, { max, names }) {
  const findings = [];
  for (const name of declared.filter((name) => !TOOL_NAME.test(name))) findings.push(`tool ${JSON.stringify(name)}: a name is 1 to 128 letters, digits, "_", "-" or "."`);
  for (const name of new Set(declared.filter((name, i) => declared.indexOf(name) !== i))) findings.push(`tool ${name}: declared more than once`);
  // A tool an agent was promised and is no longer offered is a breaking change, whether it was removed or renamed.
  for (const name of names.filter((name) => !declared.includes(name))) findings.push(`tool ${name}: promised by contract.json, not offered by the served script. Renaming or removing a tool breaks every agent that calls it`);
  for (const name of declared.filter((name) => !names.includes(name))) findings.push(`tool ${name}: offered by the served script, not listed in contract.json`);
  if (declared.length !== names.length) findings.push(`tools: the served script offers ${declared.length} (${declared.join(', ') || 'none'}), contract.json lists ${names.length}`);
  if (declared.length > max) findings.push(`tools: ${declared.length} offered, at most ${max}`);
  return findings;
}
