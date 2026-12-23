// Runs app.html's inline script in Node vm contexts — each one a "device" with
// its own localStorage and a stub DOM — against a fake server that applies the
// Lambda's GET/PUT /entries rules (409 when stale, the wipe guard, 413).
// No browser and no dependencies. Used by tests/app.test.mjs.
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { handleMcp } from "../backend/mcp.mjs";

const APP = process.argv[2] || fileURLToPath(new URL("../app.html", import.meta.url));
const html = fs.readFileSync(APP, "utf8");
const code = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));

// backend: "current" mirrors backend/index.mjs; "previous" is the Lambda as it
// was before tombstone sync (no old-client lockout, wipe guard on entries only).
export function makeServer({ backend = "current" } = {}){
  let item = null;
  return {
    puts: 0, conflicts: 0,
    // An agent's MCP call, through the real tools (backend/mcp.mjs) and the
    // Lambda's save rule for them: read the item, change it, write rev+1.
    async mcp(method, params){
      const read = () => {
        const st = item ? JSON.parse(item.state) : { entries: [], prompts: [], trash: [], deleted: {}, rev: 0, backupRev: 0 };
        st.entries ||= []; st.prompts ||= [];
        return st;
      };
      const out = await handleMcp({ jsonrpc: "2.0", id: 1, method, params }, {
        read: async () => read(),
        update: async change => {
          const st = read(), res = change(st);
          st.rev = (st.rev || 0) + 1;
          item = { state: JSON.stringify(st), rev: st.rev };
          return res;
        } });
      return out.result ?? out;
    },
    // tools/call, with the JSON result parsed (or { error } for a refused call).
    async tool(name, args = {}){
      const r = await this.mcp("tools/call", { name, arguments: args });
      return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
    },
    get state(){ return item ? JSON.parse(item.state) : null; },
    set state(s){ item = s ? { state: JSON.stringify(s), rev: s.rev } : null; },
    async handle(method, path, bodyStr){
      if(path === "/entries" && method === "GET")
        return [200, item ? JSON.parse(item.state) : { entries: [], rev: 0, backupRev: 0 }];
      if(path === "/entries" && method === "PUT"){
        const body = JSON.parse(bodyStr);
        if(!Array.isArray(body.entries) || !Number.isFinite(body.rev)) return [400, { error: "Bad state" }];
        const s = JSON.stringify(body);
        if(s.length > 350000) return [413, { error: "Bank too large to sync" }];
        const cur = item ? JSON.parse(item.state) : null, curRev = cur ? cur.rev || 0 : 0;
        if(body.rev <= curRev){ this.conflicts++; return [409, { error: "stale", rev: curRev }]; }
        const curEntries = cur ? cur.entries || [] : [];
        let kept = body.entries.length;
        if(backend === "current"){
          const tomb = body.deleted && typeof body.deleted === "object" && !Array.isArray(body.deleted) ? body.deleted : null;
          if(cur && cur.deleted && !tomb){ this.conflicts++; return [409, { error: "stale", rev: curRev }]; }
          kept += tomb ? curEntries.filter(e => e && tomb[e.id]).length : 0;
        }
        if(curEntries.length >= 10 && kept < curEntries.length / 2){ this.conflicts++; return [409, { error: "stale", rev: curRev }]; }
        item = { state: s, rev: body.rev }; this.puts++;
        return [200, { ok: true }];
      }
      if(path === "/title") return [200, { title: "AI Title" }];
      if(path === "/classify") return [200, { title: "AI Title", cats: [1] }];
      return [404, { error: "Not found" }];
    }
  };
}

function makeEl(id){
  const set = new Set();
  return {
    id, attrs: {}, innerHTML: "", textContent: "", value: "", placeholder: "", title: "", hidden: false,
    disabled: false, style: {}, dataset: {}, offsetWidth: 100, scrollHeight: 20, isConnected: true,
    classList: { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c),
      toggle(c, on){ if(on === undefined) on = !set.has(c); on ? set.add(c) : set.delete(c); return on; } },
    setAttribute(k, v){ this.attrs[k] = String(v); }, getAttribute(k){ return this.attrs[k]; },
    focus(){}, blur(){}, select(){}, remove(){}, click(){}, scrollIntoView(){}, insertAdjacentHTML(){},
    appendChild(){}, querySelector(){ return null; }, querySelectorAll(){ return []; }, closest(){ return null; },
    addEventListener(){}, setSelectionRange(){}
  };
}

export function makeDevice(name, server, { storage } = {}){
  const els = new Map();
  const ls = storage || new Map();
  const ss = new Map();
  const toasts = [];
  const handlers = {};
  const store = m => ({ getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)),
    removeItem: k => m.delete(k) });
  const dev = { name, online: true, toasts, els, ls, handlers, server };
  const document = {
    getElementById(id){ if(!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
    createElement: tag => makeEl(tag), head: { appendChild(){} }, body: makeEl("body"),
    addEventListener(t, fn){ (handlers[t] ||= []).push(fn); },
    querySelector(){ return null; }, querySelectorAll(){ return []; },
    activeElement: null, visibilityState: "visible"
  };
  const sandbox = {
    document, console, setTimeout, clearTimeout, URL, URLSearchParams, Blob, atob, btoa, structuredClone,
    crypto: globalThis.crypto, innerWidth: 1200,
    location: { hostname: "localhost", origin: "http://localhost:8765", hash: "", pathname: "/app", search: "",
      href: "http://localhost:8765/app", replace(){} },
    history: { replaceState(){} },
    localStorage: store(ls), sessionStorage: store(ss),
    navigator: { clipboard: { writeText: async t => { dev.clipboard = t; } } },
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ getPropertyValue: n => "val(" + n + ")" }),
    getSelection: () => ({ isCollapsed: true, toString: () => "" }), scrollTo(){},
    addEventListener(t, fn){ (handlers["win:" + t] ||= []).push(fn); },
    print(){ dev.printed = sandbox.document.getElementById("printout").innerHTML; },
    async fetch(url, opts = {}){
      if(!dev.online) throw new TypeError("Failed to fetch");
      const [status, data] = await server.handle(opts.method || "GET", new URL(url).pathname, opts.body);
      return { status, ok: status >= 200 && status < 300, json: async () => structuredClone(data) };
    }
  };
  sandbox.window = sandbox;
  sandbox.Clerk = { load: async opts => { dev.clerkLoad = opts; },
    user: { id: "u1", primaryEmailAddress: { emailAddress: "t@x" } },
    session: { getToken: async () => "tok" }, signOut: async () => {},
    // like ClerkJS: a listener hears the current account at once, then every change
    addListener(fn){ (dev.clerkListeners ||= []).push(fn); fn({ user: this.user }); return () => {}; },
    openUserProfile(opts){ dev.profile = opts; } };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "app.js" });
  dev.ctx = sandbox;
  dev.run = src => vm.runInContext(src, sandbox);
  // capture toasts
  const t = document.getElementById("toast");
  let txt = "";
  Object.defineProperty(t, "textContent", { get: () => txt, set: v => { txt = v; toasts.push(v); } });
  let ih = "";
  Object.defineProperty(t, "innerHTML", { get: () => ih, set: v => { ih = v; toasts.push(v.replace(/<[^>]+>/g, " ")); } });
  dev.html = id => document.getElementById(id).innerHTML;
  dev.settle = async (ms = 3000) => {
    const t0 = Date.now();
    await new Promise(r => setTimeout(r, 5));
    while(Date.now() - t0 < ms){
      const busy = dev.run("syncing || pushT !== null");
      if(!busy) return;
      if(dev.run("pushT !== null && !syncing")) dev.run("clearTimeout(pushT); doPush()");
      await new Promise(r => setTimeout(r, 5));
    }
    throw new Error(name + ": sync never settled");
  };
  // Runs the app's real clerkInit (signed-in path) and waits for boot() to finish.
  dev.signIn = async () => {
    dev.run(`globalThis.__booted = false;
      { const realBoot = boot; boot = async () => { await realBoot(); globalThis.__booted = true; }; }
      clerkInit();`);
    const t0 = Date.now();
    while(!sandbox.__booted){
      if(Date.now() - t0 > 3000) throw new Error(name + ": boot never finished");
      await new Promise(r => setTimeout(r, 5));
    }
    await dev.settle();
  };
  dev.visible = async () => { for(const fn of handlers.visibilitychange || []) fn(); await dev.settle(); };
  return dev;
}
