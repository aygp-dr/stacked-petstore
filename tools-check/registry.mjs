// A stand-in for the browser's tool registry (WebMCP) and a scripted agent that uses it. A developer
// check (npm run check:tools), not part of the gate: there is no real registry to test against, so what
// passes here agrees with this file and proves nothing about a browser. It is never served and it is
// not a polyfill. Playwright injects the registry before the page's own script runs.
//
// It mirrors the part of Chrome's imperative API the store uses, as documented at
// https://developer.chrome.com/docs/ai/webmcp/imperative-api (last updated 2026-11-26, read 2026-12-22):
//
//   document.modelContext.registerTool(tool, { signal })   tool: name, description, inputSchema, execute, annotations;
//                                                          aborting the signal unregisters it
//   document.modelContext.getTools()                       what is registered now, in alphabetical order
//   document.modelContext.executeTool(tool, input)         runs it; execute receives (input, { signal })
//
// Nothing else of the API is here. That page does not say what a second registration under one
// name does, or what an invalid name does; this refuses both, as the community-group draft does.

// Runs inside the page.
export function installRegistry() {
  const tools = new Map();
  const NAME = /^[A-Za-z0-9_.-]{1,128}$/;
  const refuse = (message) => { throw new DOMException(message, 'InvalidStateError'); };
  const describe = ({ name, description, inputSchema, annotations }) => ({
    name, description, inputSchema,
    annotations: { readOnlyHint: false, untrustedContentHint: false, consequentialHint: false, ...annotations },
  });
  const registry = {
    async registerTool(tool, { signal } = {}) {
      if (!tool || !NAME.test(tool.name)) refuse(`not a tool name: ${JSON.stringify(tool?.name)}`);
      if (!tool.description || typeof tool.execute !== 'function') refuse(`${tool.name} needs a description and an execute function`);
      if (tools.has(tool.name)) refuse(`${tool.name} is already registered`);
      if (signal?.aborted) return;
      tools.set(tool.name, tool);
      signal?.addEventListener('abort', () => { if (tools.get(tool.name) === tool) tools.delete(tool.name); }, { once: true });
    },
    async getTools() { return [...tools.values()].map(describe).sort((a, b) => (a.name < b.name ? -1 : 1)); },
    async executeTool(tool, input = {}) {
      const registered = tools.get(tool?.name);
      if (!registered) refuse(`${tool?.name} is not registered`);
      // Input and result cross to the agent as JSON, so anything that does not survive that is lost here too.
      const result = await registered.execute(JSON.parse(JSON.stringify(input)), { signal: new AbortController().signal });
      return result === undefined ? null : JSON.parse(JSON.stringify(result));
    },
  };
  Object.defineProperty(document, 'modelContext', { value: registry, configurable: true });
}

// ---- the scripted agent: it can list the tools a page offers and call them, and nothing else.

export const withRegistry = (page) => page.addInitScript(installRegistry);

export const listTools = (page) => page.evaluate(() => document.modelContext.getTools());

export const toolNames = async (page) => (await listTools(page)).map((tool) => tool.name);

export const callTool = (page, name, input) => page.evaluate(async ([wanted, args]) => {
  const tool = (await document.modelContext.getTools()).find((offered) => offered.name === wanted);
  if (!tool) throw new Error(`the page does not offer ${wanted}`);
  return document.modelContext.executeTool(tool, args);
}, [name, input]);
