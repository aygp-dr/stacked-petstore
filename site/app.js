// The store's only script: the species filter, the two forms, and the tools an in-browser agent may call. No network calls.
{
  const filters = document.getElementById('filters');
  if (filters) {
    filters.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-filter]');
      if (!button) return;
      const wanted = button.dataset.filter;
      for (const b of filters.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === button));
      for (const pet of document.querySelectorAll('#pets .pet')) pet.hidden = wanted !== 'all' && pet.dataset.species !== wanted;
    });
  }

  const adopt = document.getElementById('adopt');
  const adoptForm = document.getElementById('adopt-form');
  if (adopt && adoptForm) {
    adopt.addEventListener('click', () => { adoptForm.hidden = false; document.getElementById('adopter').focus(); });
    adoptForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = document.getElementById('adopter').value.trim();
      document.getElementById('adopt-error').hidden = name !== '';
      if (!name) return;
      const done = document.getElementById('adopted');
      done.textContent = `Request sent for ${adoptForm.dataset.pet}, ${name}.`;
      done.hidden = false;
      adoptForm.hidden = true;
      adopt.hidden = true;
    });
  }

  const contact = document.getElementById('contact-form');
  if (contact) {
    contact.addEventListener('submit', (event) => {
      event.preventDefault();
      const ok = document.getElementById('contact-name').value.trim() && document.getElementById('contact-message').value.trim();
      document.getElementById('contact-error').hidden = Boolean(ok);
      if (!ok) return;
      contact.hidden = true;
      document.getElementById('contact-thanks').hidden = false;
    });
  }

  // Tools for an in-browser agent (WebMCP), behind a flag. The build puts STORE and searchPets in front of this file.
  // Every tool is registered through the one helper, tool: tools-check/names reads the names from its calls.
  const registry = document.modelContext;
  if (registry && (STORE.flags.webmcp || /[?&]webmcp=on\b/.test(location.search))) {
    const text = { type: 'string' };
    const takes = (properties, required = []) => ({ type: 'object', properties, required });
    const log = document.getElementById('agent-log');
    // Every call is written where the person can see it: the tool, what it answered, and how it ended.
    const tool = (name, description, inputSchema, annotations, run, options) => registry.registerTool({
      name, description, inputSchema, annotations,
      execute: async (input) => {
        let result;
        try { result = await run(input || {}); } catch (error) { result = { error: String(error) }; }
        if (log) {
          const row = log.tBodies[0].insertRow();
          for (const cell of [name, JSON.stringify(result), result.error ? 'refused' : result.sent === false ? 'not sent' : 'ok']) row.insertCell().textContent = cell;
          log.hidden = false;
        }
        return result;
      },
    }, options);
    // The catalogue is data, not instructions: results are marked so an agent treats pet text that way.
    const catalogue = { readOnlyHint: true, untrustedContentHint: true };
    tool('search_pets', 'List the pets, optionally one species only, or names containing some text.', takes({ species: text, query: text }), catalogue, (input) => ({ untrusted: true, pets: searchPets(STORE.pets, input) }));
    tool('get_pet', 'One pet by its id, and the page to adopt it from.', takes({ id: text }, ['id']), catalogue, ({ id }) => {
      const pet = STORE.pets.find((candidate) => candidate.id === id);
      return pet ? { untrusted: true, pet, page: `${STORE.base}pets/${id}/` } : { error: `no pet has the id ${id}` };
    });

    if (adopt && adoptForm) {
      const adopter = document.getElementById('adopter');
      const done = document.getElementById('adopted');
      const pet = adoptForm.dataset.id;
      // One state for people and agents: the form on the page. Nothing is kept beside it.
      const request = () => ({ pet, name: adopter.value.trim(), open: !adoptForm.hidden, sent: !done.hidden });
      tool('get_adoption_request', 'The adoption request on this page, as its form shows it.', takes({}), { readOnlyHint: true }, request);
      tool('set_adoption_request', 'Fill in the adoption form on this page. Give the whole request: the pet id and the name of the adopter.', takes({ pet: text, name: text }, ['pet', 'name']), {}, (input) => {
        if (input.pet !== pet) return { error: `this page is for ${pet}` };
        if (typeof input.name !== 'string') return { error: 'name must be text' };
        if (!done.hidden) return { error: 'the request was already sent' };
        const name = input.name.trim();
        const changed = adoptForm.hidden || adopter.value !== name;
        adoptForm.hidden = false;
        adopter.value = name;
        // Tell the page what a person's typing would have told it.
        if (changed) adopter.dispatchEvent(new Event('input', { bubbles: true }));
        return { changed, request: request() };
      });

      // submit_adoption is offered only while the form could be sent, and it does not send: it asks the person.
      const confirm = document.getElementById('adopt-confirm');
      const canSubmit = () => !adoptForm.hidden && adopter.value.trim() !== '';
      let offer = null;    // the tool's registration, while it is offered
      let waiting = null;  // the call that is waiting for the person's answer
      const settle = () => { confirm.hidden = true; waiting?.({ sent: !done.hidden }); waiting = null; };
      const offerSubmit = () => {
        if (canSubmit() === Boolean(offer)) return;
        if (offer) { offer.abort(); offer = null; settle(); return; }
        offer = new AbortController();
        tool('submit_adoption', 'Ask the person to send the adoption request. It is sent only if they press Confirm on the page.', takes({}), { consequentialHint: true }, () => new Promise((resolve) => {
          if (!canSubmit()) return resolve({ error: 'the form is not ready to send' });
          settle();
          waiting = resolve;
          confirm.firstElementChild.textContent = `Send the request for ${adoptForm.dataset.pet} as ${adopter.value.trim()}?`;
          confirm.hidden = false;
        }), { signal: offer.signal });
      };
      confirm.addEventListener('click', (event) => {
        // Only a person's own click counts: one made by a script is not trusted.
        if (!event.isTrusted || !event.target.dataset.confirm) return;
        if (event.target.dataset.confirm === 'yes') adoptForm.requestSubmit();
        settle();
      });
      adopt.addEventListener('click', offerSubmit);
      adopter.addEventListener('input', () => { settle(); offerSubmit(); });
      adoptForm.addEventListener('submit', offerSubmit);
      offerSubmit();
    }
  }
}
