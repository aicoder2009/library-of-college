// Bring-your-own-agent access: a Model Context Protocol server over the same
// library the app syncs. An MCP client (Claude, Claude Code, Cursor, ChatGPT…)
// signs in through Clerk's OAuth flow and then reads, files and picks stories
// with its own model — nothing here calls the built-in AI routes.
//
// This file is the protocol and the tools, with no HTTP, auth or DynamoDB in it:
// index.mjs hands it one JSON-RPC message plus a `store` ({ read, update }) for
// the signed-in account. tests/app.test.mjs drives it against the fake server.
//
// Tools never delete and never replace a story's text. The only writes are a
// new story, text appended to one, its labels, and essay prompts and picks.

export const CATEGORIES = ["Community/Perspective", "Leadership", "Why School", "Why Major",
  "Creative", "Problem-solver", "My favorite topic"];
const CAT_HELP = [
  "identity, family, culture, background, communities, values",
  "leading people, taking responsibility, changing an outcome",
  "specific colleges: named classes, professors, programs, traditions",
  "why this field: projects and the moment the subject became theirs",
  "something they made, built or invented, in any form",
  "a specific problem they untangled and how they thought it through",
  "the subject they can't stop talking about and how they feed it"
];
const CAT_LIST = CATEGORIES.map((c, i) => `${i} ${c} (${CAT_HELP[i]})`).join("; ");

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_STATE = 350000; // same cap as PUT /entries
const MAX_BODY = 20000, MAX_TITLE = 120, THIN_WORDS = 60;

export const INSTRUCTIONS =
`Library of College is a student's bank of true stories and details for college essays. \
Each story has a title, a body in the student's own words, one or more of seven fixed categories, \
and "used in" tags naming the essays or schools it has already been used for. Essays are the prompts \
the student is answering, with deadline, word limit, status and picked stories.
Use list_stories first, then get_stories for full text. To help with a prompt, read the stories and \
pick by concrete fit; save choices with save_essay. To grow thin notes, call start_interview and follow \
its guide. Only save what the student actually told you, in their words: never invent or embellish a \
detail, and never write their essay into the library.`;

const INTERVIEW_GUIDE =
`How to interview:
1. Pick one thin story below (or ask the student which one). Tell them which note you're asking about.
2. Ask ONE question at a time and wait for the answer. Keep questions short and specific.
3. Dig for what an essay needs: the exact moment (where, when, who was there), what they did step by step, \
what they said or thought, a number or object or line of dialogue, what was hard, what changed afterwards, \
and why it matters to them. Follow up on the most concrete thing they just said.
4. Three to six questions per story is plenty. Stop when they run dry; don't push.
5. Save with update_story { id, append }: the new details in the student's own words, lightly tidied, \
first person. Never invent, embellish or infer a fact they didn't say. If you're unsure they said it, ask.
6. A brand-new story that comes up gets add_story, not an append to an unrelated note.
7. Tell the student what you saved, then offer the next thin story.`;

class ToolError extends Error {}
const bad = msg => { throw new ToolError(msg); };

const wc = s => { s = String(s || "").trim(); return s ? s.split(/\s+/).length : 0; };
const schTag = sch => String(sch || "").split(/[·,]/)[0].trim();
const str = (v, max) => typeof v === "string" ? v.trim().slice(0, max) : "";
// The app stamps edits with the browser's clock and merges by newest stamp, so
// a write here must never look older than the copy it changed.
const realDate = d => { // "2027-02-30" parses, as March 2
  const t = /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(d + "T00:00:00Z") : NaN;
  return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
};
const after = (x, now) => Math.max(now, (x.updatedAt || x.createdAt || 0) + 1);
const day = ts => ts ? new Date(ts).toISOString().slice(0, 10) : null;

function cats(v){
  if(!Array.isArray(v) || !v.length) bad("categories must be a non-empty array of numbers 0-6: " + CAT_LIST);
  const out = [...new Set(v.map(Number))].sort((a, b) => a - b);
  if(out.some(n => !Number.isInteger(n) || n < 0 || n > 6)) bad("categories must be numbers 0-6: " + CAT_LIST);
  return out;
}
// "Used in" tags reuse the spelling already in the library, as the app does.
function mergeTags(state, entry, add){
  const all = state.entries.flatMap(e => e.tags || []);
  let changed = false;
  for(const raw of add){
    const t = str(raw, 60);
    if(!t || (entry.tags || []).some(x => x.toLowerCase() === t.toLowerCase())) continue;
    entry.tags = [...(entry.tags || []), all.find(x => x.toLowerCase() === t.toLowerCase()) || t];
    changed = true;
  }
  return changed;
}
const brief = e => ({ id: e.id, title: e.title || "Untitled",
  categories: (e.cats || []).map(c => CATEGORIES[c]).filter(Boolean),
  used_in: e.tags || [], words: wc(e.body), updated: day(e.updatedAt || e.createdAt),
  ...(e.pinned ? { pinned: true } : {}) });
const snippet = (s, n = 200) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; };
const full = e => ({ ...brief(e), body: e.body || "" });
function essay(state, p){
  const titles = new Map(state.entries.map(e => [e.id, e.title || "Untitled"]));
  return { id: p.id, prompt: p.q || "", school: p.sch || "", due: p.due || null,
    word_limit: p.limit || null, status: p.status || "todo",
    picks: (p.picks || []).filter(id => titles.has(id)).map(id => ({ id, title: titles.get(id) })) };
}

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export const TOOLS = [
  { name: "list_stories", title: "List stories",
    description: "List the student's stories: id, title, categories, used-in tags, word count and a short snippet. "
      + "Filter by category, by words that must all appear (literal match, not semantic), by a used-in tag, or to "
      + "stories not yet used in any essay. Call get_stories for full text before judging fit.",
    inputSchema: obj({
      category: { type: "integer", minimum: 0, maximum: 6, description: CAT_LIST },
      query: { type: "string", description: "Words that must all appear in the title or body." },
      used_in: { type: "string", description: "Only stories carrying this used-in tag (an essay or school name)." },
      unused_only: { type: "boolean", description: "Only stories with no used-in tags." } }),
    annotations: READ },
  { name: "get_stories", title: "Read stories",
    description: "Full text of up to 20 stories by id.",
    inputSchema: obj({ ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 } }, ["ids"]),
    annotations: READ },
  { name: "list_essays", title: "List essays",
    description: "The essay prompts the student is working on: prompt text, school, deadline (YYYY-MM-DD), "
      + "word limit, status (todo, drafting or done) and the stories picked for each.",
    inputSchema: obj({}), annotations: READ },
  { name: "add_story", title: "Add a story",
    description: "Save a new story to the library. The body must be what the student told you, in their own "
      + "words (first person, lightly tidied): never invented, embellished or essay prose. Give it a specific "
      + "3-6 word title and only the categories that genuinely fit.",
    inputSchema: obj({
      title: { type: "string", description: "Short, specific, memorable label (3-6 words)." },
      body: { type: "string", description: "The story or detail in the student's own words." },
      categories: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 }, minItems: 1,
        description: CAT_LIST },
      used_in: { type: "array", items: { type: "string" },
        description: "Essays or schools this story has already been used for. Not general labels." } },
      ["title", "body", "categories"]),
    annotations: WRITE },
  { name: "update_story", title: "Add to a story",
    description: "Append new detail to an existing story, or change its title, categories or used-in tags. "
      + "Existing text is never replaced or removed. Appended text must be the student's own words from this "
      + "conversation: never invented or embellished.",
    inputSchema: obj({
      id: { type: "string" },
      append: { type: "string", description: "New detail to add as a paragraph after the existing text." },
      title: { type: "string" },
      categories: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 }, minItems: 1,
        description: "Replaces the story's categories. " + CAT_LIST },
      add_used_in: { type: "array", items: { type: "string" },
        description: "Essays or schools to add to the story's used-in tags." } }, ["id"]),
    annotations: WRITE },
  { name: "save_essay", title: "Save an essay prompt or its picks",
    description: "Create an essay prompt (omit id) or update one (give id). Set picks to the full list of story "
      + "ids chosen for it; a newly picked story is also tagged as used in that school. Only change picks or "
      + "status when the student has agreed.",
    inputSchema: obj({
      id: { type: "string", description: "Existing essay id. Omit to create a new one." },
      prompt: { type: "string", description: "The prompt text. Required when creating." },
      school: { type: "string", description: "School and essay name, e.g. \"Stanford · Roommate\"." },
      due: { type: "string", description: "Deadline as YYYY-MM-DD, or empty to clear." },
      word_limit: { type: "integer", minimum: 0, maximum: 5000 },
      status: { type: "string", description: "todo, drafting or done." },
      picks: { type: "array", items: { type: "string" }, description: "Story ids, replacing the current picks." } }),
    annotations: WRITE },
  { name: "start_interview", title: "Interview the student",
    description: "Call this when the student wants help fleshing out their notes, or asks to be interviewed. "
      + "Returns the thinnest stories (short notes that need detail), which categories and essays are short of "
      + "material, and a guide for interviewing. Then ask one question at a time and save answers with update_story.",
    inputSchema: obj({
      story_id: { type: "string", description: "Interview about this one story." },
      category: { type: "integer", minimum: 0, maximum: 6, description: "Only thin stories in this category." } }),
    annotations: READ }
];
const WRITES = new Set(["add_story", "update_story", "save_essay"]);

// Each tool takes (args, state, now) and returns a JSON-able result. Write tools
// mutate `state` in place; index.mjs saves it. Throwing ToolError reports a
// problem to the agent without saving anything.
const impl = {
  list_stories(a, state){
    const words = str(a.query, 300).toLowerCase().split(/\s+/).filter(Boolean);
    const tag = str(a.used_in, 60).toLowerCase();
    const list = state.entries.filter(e =>
      (a.category == null || (e.cats || []).includes(Number(a.category)))
      && (!tag || (e.tags || []).some(t => t.toLowerCase() === tag))
      && (!a.unused_only || !(e.tags || []).length)
      && words.every(w => ((e.title || "") + "\n" + (e.body || "")).toLowerCase().includes(w)));
    return { count: list.length, total: state.entries.length,
      stories: list.map(e => ({ ...brief(e), snippet: snippet(e.body) })) };
  },
  get_stories(a, state){
    if(!Array.isArray(a.ids) || !a.ids.length) bad("ids must be a non-empty array of story ids");
    const ids = a.ids.slice(0, 20).map(String);
    const found = ids.map(id => state.entries.find(e => e.id === id)).filter(Boolean);
    return { stories: found.map(full), not_found: ids.filter(id => !found.some(e => e.id === id)) };
  },
  list_essays(a, state){
    return { essays: state.prompts.map(p => essay(state, p)) };
  },
  add_story(a, state, now){
    const title = str(a.title, MAX_TITLE), body = str(a.body, MAX_BODY + 1);
    if(!title) bad("title is required");
    if(!body) bad("body is required");
    if(body.length > MAX_BODY) bad(`body is too long (max ${MAX_BODY} characters)`);
    const e = { id: crypto.randomUUID(), title, body, cats: cats(a.categories), pinned: false, tags: [],
      createdAt: now, updatedAt: now };
    if(Array.isArray(a.used_in)) mergeTags(state, e, a.used_in);
    state.entries.unshift(e);
    return { saved: brief(e) };
  },
  update_story(a, state, now){
    const e = state.entries.find(x => x.id === String(a.id));
    if(!e) bad("No story with that id. Call list_stories for current ids.");
    let changed = false;
    const add = str(a.append, MAX_BODY + 1);
    if(add){
      const body = (e.body ? e.body.trimEnd() + "\n\n" : "") + add;
      if(body.length > MAX_BODY) bad(`That would make the story too long (max ${MAX_BODY} characters)`);
      e.body = body; changed = true;
      // Also kept apart (last twenty): an app tab that edits this story before
      // it has seen the append puts the text back when it merges (keepAdds).
      e.adds = [...(Array.isArray(e.adds) ? e.adds : []), { at: after(e, now), text: add }].slice(-20);
    }
    const title = str(a.title, MAX_TITLE);
    if(title && title !== e.title){ e.title = title; changed = true; }
    if(a.categories != null){ e.cats = cats(a.categories); changed = true; }
    const used = typeof a.add_used_in === "string" ? [a.add_used_in] : a.add_used_in;
    if(Array.isArray(used) && mergeTags(state, e, used)) changed = true;
    if(!changed) bad("Nothing to change: give append, title, categories or add_used_in.");
    e.updatedAt = after(e, now);
    return { saved: brief(e) };
  },
  save_essay(a, state, now){
    let p;
    if(a.id != null){
      p = state.prompts.find(x => x.id === String(a.id));
      if(!p) bad("No essay with that id. Call list_essays for current ids.");
    }else{
      if(str(a.prompt, 2000).length < 4) bad("prompt is required to create an essay");
      p = { id: crypto.randomUUID(), q: "", sch: "", due: "", limit: 0, status: "todo", picks: [], createdAt: now };
      state.prompts.unshift(p);
    }
    if(a.prompt != null){
      const q = str(a.prompt, 2000);
      if(q.length < 4) bad("prompt is too short");
      p.q = q;
    }
    if(a.school != null) p.sch = str(a.school, 120);
    if(a.due != null){
      const d = str(a.due, 10);
      if(d && !realDate(d)) bad("due must be a real date, YYYY-MM-DD");
      p.due = d;
    }
    if(a.word_limit != null){
      const n = Number(a.word_limit);
      if(!Number.isInteger(n) || n < 0 || n > 5000) bad("word_limit must be a whole number from 0 to 5000");
      p.limit = n;
    }
    if(a.status != null){
      if(!["todo", "drafting", "done"].includes(a.status)) bad("status must be todo, drafting or done");
      p.status = a.status;
    }
    if(a.picks != null){
      if(!Array.isArray(a.picks)) bad("picks must be an array of story ids");
      const ids = [...new Set(a.picks.map(String))];
      const missing = ids.filter(id => !state.entries.some(e => e.id === id));
      if(missing.length) bad("Unknown story ids: " + missing.join(", "));
      const had = new Set(p.picks || []), tag = schTag(p.sch);
      // Picking a story tags it with the prompt's school, as the app does.
      for(const id of ids) if(!had.has(id) && tag){
        const e = state.entries.find(x => x.id === id);
        if(mergeTags(state, e, [tag])) e.updatedAt = after(e, now);
      }
      p.picks = ids;
    }
    p.updatedAt = after(p, now);
    return { saved: essay(state, p) };
  },
  start_interview(a, state){
    const one = a.story_id != null ? state.entries.find(e => e.id === String(a.story_id)) : null;
    if(a.story_id != null && !one) bad("No story with that id. Call list_stories for current ids.");
    const thin = one ? [one] : state.entries
      .filter(e => wc(e.body) < THIN_WORDS && (a.category == null || (e.cats || []).includes(Number(a.category))))
      .sort((x, y) => wc(x.body) - wc(y.body)).slice(0, 8);
    return {
      guide: INTERVIEW_GUIDE,
      thin_stories: thin.map(full),
      stories_per_category: CATEGORIES.map((name, i) =>
        ({ category: i, name, stories: state.entries.filter(e => (e.cats || []).includes(i)).length })),
      essays_without_picks: state.prompts.filter(p => p.status !== "done" && !(p.picks || []).length)
        .map(p => essay(state, p)),
      note: thin.length ? undefined
        : "No thin stories here. Ask the student what's missing for their essays, or open a new story with add_story."
    };
  }
};

const text = (v, isError = false) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }],
  ...(isError ? { isError: true } : {}) });

async function callTool(name, args, store){
  const fn = Object.hasOwn(impl, name) && impl[name];
  if(!fn) return text("Unknown tool: " + name, true);
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  try{
    if(!WRITES.has(name)) return text(fn(a, await store.read(), Date.now()));
    return text(await store.update(state => {
      const out = fn(a, state, Date.now());
      if(JSON.stringify(state).length > MAX_STATE - 20) bad("The library is full. Nothing was saved.");
      return out;
    }));
  }catch(e){
    if(e instanceof ToolError) return text(e.message, true);
    throw e;
  }
}

// One JSON-RPC message in, one reply out (null for a notification).
export async function handleMcp(msg, store){
  if(!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid request" } };
  if(msg.id === undefined) return null;
  const ok = result => ({ jsonrpc: "2.0", id: msg.id, result });
  const p = msg.params && typeof msg.params === "object" ? msg.params : {};
  switch(msg.method){
    case "initialize":
      return ok({ protocolVersion: VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : VERSIONS[0],
        capabilities: { tools: {}, prompts: {} },
        serverInfo: { name: "library-of-college", title: "Library of College", version: "1.0.0" },
        instructions: INSTRUCTIONS });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call": return ok(await callTool(p.name, p.arguments, store));
    case "prompts/list":
      return ok({ prompts: [{ name: "interview", title: "Interview me",
        description: "Have the agent interview you to flesh out your thinnest notes." }] });
    case "prompts/get":
      if(p.name !== "interview") break;
      return ok({ description: "Interview me about my thin notes", messages: [{ role: "user", content: { type: "text",
        text: "Interview me to flesh out my Library of College notes. Call start_interview, then follow its guide: "
          + "one question at a time, and save only what I actually tell you." } }] });
  }
  return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
}
