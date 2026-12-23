// End-to-end checks for app.html's sync engine, Essays page, Recently deleted,
// merge, import/export and rendering, run against a fake server.
//   node tests/app.test.mjs            (or pass a path to another app.html)
import { makeServer, makeDevice } from "./harness.mjs";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if(cond){ pass++; } else { fail++; console.log("  FAIL:", msg); } };
const section = s => console.log("\n# " + s);
const bodies = s => (s.entries || []).map(e => e.body).sort();

// Entry factory executed inside a device (uses its newId + persist).
const add = (dev, body, cats = [0]) => dev.run(`(() => { const en = { id: newId(), title: ${JSON.stringify(body)}, body: ${JSON.stringify(body)},
  cats: ${JSON.stringify(cats)}, pinned: false, tags: [], createdAt: Date.now(), updatedAt: Date.now() };
  state.entries.unshift(en); persist(); return en.id; })()`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------
section("1. basic sync: first device writes rev 1, second device boots into it");
{
  const srv = makeServer();
  const A = makeDevice("A", srv);
  await A.signIn();
  ok(A.run("isLocked()") === false, "lock screen dropped after boot");
  add(A, "first story");
  await A.settle();
  ok(srv.state?.rev === 1 && srv.state.entries.length === 1, "server has 1 entry at rev 1");
  ok(A.run("dirty") === false && A.run("state.rev") === 1, "A clean at rev 1");
  ok(!("_dirty" in srv.state), "_dirty never reaches the server");
  const B = makeDevice("B", srv);
  await B.signIn();
  ok(B.run("state.entries.length") === 1 && B.run("state.rev") === 1, "B boots into server state");
}

// ---------------------------------------------------------------------------
section("2. offline phone dumps twice, laptop once — nothing lost");
{
  const srv = makeServer();
  const phoneStore = new Map();
  const phone = makeDevice("phone", srv, { storage: phoneStore });
  await phone.signIn();
  add(phone, "seed"); await phone.settle();
  const laptop = makeDevice("laptop", srv);
  await laptop.signIn();
  phone.online = false;
  add(phone, "phone story 1");
  add(phone, "phone story 2");
  await phone.settle();
  ok(phone.run("dirty") === true && phone.run("syncState") === "offline", "phone holds unsynced edits offline");
  add(laptop, "laptop story"); await laptop.settle();
  ok(srv.state.rev === 2, "laptop pushed rev 2");
  // phone reopens (fresh page load from its own cache) once back online
  const phone2 = makeDevice("phone-reopen", srv, { storage: phoneStore });
  await phone2.signIn();
  const b = bodies(srv.state);
  ok(b.includes("phone story 1") && b.includes("phone story 2") && b.includes("laptop story") && b.includes("seed"),
    "server ends with all 4 stories: " + b.join(" | "));
  ok(phone2.run("dirty") === false, "phone clean after recovery");
  ok(phone2.toasts.some(t => /Recovered unsynced/.test(t)), "recovery toast shown");
}

// ---------------------------------------------------------------------------
section("3. stale device with MORE edits can no longer overwrite the server");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  add(A, "base"); await A.settle();
  const B = makeDevice("B", srv); await B.signIn();
  add(B, "B edit"); await B.settle();           // server rev 2
  // A never pulled; makes 3 quick edits then syncs once
  add(A, "A1"); add(A, "A2"); add(A, "A3");
  await A.settle();
  const b = bodies(srv.state);
  ok(b.includes("B edit") && ["A1", "A2", "A3"].every(x => b.includes(x)), "B's edit survives A's push: " + b.join(" | "));
  ok(srv.conflicts >= 1, "A got a 409 and merged");
}

// ---------------------------------------------------------------------------
section("4. deletes travel as tombstones — a stale device can't resurrect them");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "doomed"); add(A, "keeper"); await A.settle();
  const B = makeDevice("B", srv); await B.signIn();
  A.run(`trashEntries([${JSON.stringify(x)}]); persist();`); await A.settle();
  ok(!srv.state.entries.some(e => e.id === x), "server dropped the entry");
  ok(srv.state.trash.some(e => e.id === x) && srv.state.deleted[x], "server has it in trash + tombstone");
  // B still has it; B edits something else → 409 → merge must honour the delete
  add(B, "B new"); await B.settle();
  ok(!srv.state.entries.some(e => e.id === x), "stale B did not resurrect it");
  ok(B.run(`state.entries.some(e => e.id === ${JSON.stringify(x)})`) === false, "B dropped it locally too");
  ok(B.run(`state.trash.some(e => e.id === ${JSON.stringify(x)})`) === true, "B sees it in Recently deleted");
  ok(bodies(srv.state).includes("B new") && bodies(srv.state).includes("keeper"), "other entries intact");
}

// ---------------------------------------------------------------------------
section("5. an edit made after the delete wins (offline editor)");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "contested"); await A.settle();
  const B = makeDevice("B", srv); await B.signIn();
  A.run(`trashEntries([${JSON.stringify(x)}]); persist();`); await A.settle();
  await sleep(3);
  B.online = false;
  B.run(`(() => { const e = byId(${JSON.stringify(x)}); e.body = "edited later"; e.updatedAt = Date.now(); persist(); })()`);
  await B.settle();
  B.online = true;
  B.run("push()"); await B.settle();
  const e = srv.state.entries.find(e => e.id === x);
  ok(e && e.body === "edited later", "edited copy is back on the server");
  ok(!srv.state.deleted[x] && !srv.state.trash.some(t => t.id === x), "tombstone + trash copy cleared");
}

// ---------------------------------------------------------------------------
section("6. restore from Recently deleted beats the tombstone on other devices");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "oops"); await A.settle();
  const B = makeDevice("B", srv); await B.signIn();
  B.run(`trashEntries([${JSON.stringify(x)}]); persist();`); await B.settle();
  A.run("lastPull = 0"); await A.visible(); // A pulls (not dirty, server ahead)
  ok(A.run(`state.trash.some(t => t.id === ${JSON.stringify(x)})`), "A picked up the delete on focus");
  await sleep(3);
  A.run(`restoreEntries(state.trash.filter(t => t.id === ${JSON.stringify(x)})); persist();`); await A.settle();
  add(B, "B other"); await B.settle(); // B still has tombstone locally → 409 → merge
  ok(srv.state.entries.some(e => e.id === x), "restored entry survives B's merge");
  ok(!srv.state.deleted[x], "tombstone gone");
}

// ---------------------------------------------------------------------------
section("7. prompts: newest edit wins, removals stick");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  A.run(`state.prompts = [{ id: "p1", q: "Why us?", sch: "Stanford", createdAt: 1 }, { id: "p2", q: "Old prompt", sch: "MIT", createdAt: 1 }]; persist();`);
  await A.settle();
  const B = makeDevice("B", srv); await B.signIn();
  await sleep(3);
  A.run(`(() => { const p = promptById("p1"); p.due = "2027-01-05"; p.updatedAt = Date.now(); persist(); })()`);
  await A.settle();
  B.run(`removePrompt(promptById("p2"))`); await B.settle();
  const ps = srv.state.prompts;
  ok(ps.length === 1 && ps[0].id === "p1" && ps[0].due === "2027-01-05", "p1 keeps A's deadline, p2 stays removed");
  // A (stale on p2) edits p1 again → merge must not bring p2 back
  await sleep(3);
  A.run(`(() => { const p = promptById("p1"); p.status = "drafting"; p.updatedAt = Date.now(); persist(); })()`);
  await A.settle();
  ok(srv.state.prompts.length === 1 && srv.state.prompts[0].status === "drafting", "p2 not resurrected by stale A");
}

// ---------------------------------------------------------------------------
section("8. migration: caches written before the dirty flag");
{
  const srv = makeServer();
  srv.state = { entries: [{ id: "s1", title: "server", body: "server", cats: [0], tags: [], createdAt: 1, updatedAt: 1 }], prompts: [], rev: 40, backupRev: 0 };
  // old cache with a local-only entry and an old-scheme rev ahead of the server's
  const st = new Map([["liboc-v1:u1", JSON.stringify({ entries: [
    { id: "s1", title: "server", body: "server", cats: [0], tags: [], createdAt: 1, updatedAt: 1 },
    { id: "l1", title: "local", body: "local only", cats: [0], tags: [], createdAt: 2, updatedAt: 2 }], rev: 45, backupRev: 0 })]]);
  const A = makeDevice("A", srv, { storage: st }); await A.signIn();
  ok(srv.state.entries.some(e => e.id === "l1") && srv.state.rev === 41, "old cache ahead → merged + pushed as rev 41");
  ok(JSON.parse(st.get("liboc-v1:u1"))._dirty === false, "cache now carries the flag");
  // old cache behind the server → adopt the server copy (old behaviour)
  const st2 = new Map([["liboc-v1:u1", JSON.stringify({ entries: [
    { id: "gone", title: "deleted elsewhere", body: "x", cats: [0], tags: [], createdAt: 3, updatedAt: 3 }], rev: 10, backupRev: 0 })]]);
  const B = makeDevice("B", srv, { storage: st2 }); await B.signIn();
  ok(!B.run(`state.entries.some(e => e.id === "gone")`), "old cache behind → server wins, nothing resurrected");
  // old cache, offline at boot, then an edit: must merge before claiming a rev
  const st3 = new Map([["liboc-v1:u1", JSON.stringify({ entries: [], rev: 999, backupRev: 0 })]]);
  const C = makeDevice("C", srv, { storage: st3 });
  C.online = false; await C.signIn();
  add(C, "made offline");
  C.online = true; C.run("push()"); await C.settle();
  ok(srv.state.entries.some(e => e.id === "l1") && bodies(srv.state).includes("made offline"),
    "offline-booted old cache merged instead of overwriting (rev " + srv.state.rev + ")");
  ok(srv.state.rev < 999, "did not jump to the stale cache's rev");
}

// ---------------------------------------------------------------------------
section("9. merge in the bulk bar + undo; prompt picks follow");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const a = add(A, "dup story"); await sleep(2);
  const b = add(A, "dup story extra detail", [1]); await sleep(2);
  const c = add(A, "dup story", [2]);
  A.run(`state.entries.find(e => e.id === ${JSON.stringify(b)}).tags = ["UC"]; persist();`);
  A.run(`state.prompts = [{ id: "p", q: "Q", sch: "UC", picks: [${JSON.stringify(c)}], createdAt: 1, updatedAt: 1 }]; persist();`);
  await A.settle();
  A.run(`selected = new Set([${[a, b, c].map(x => JSON.stringify(x)).join(",")}]); render();`);
  ok(A.els.get("mergeSel").hidden === false, "Merge button shows for 2+ selected");
  A.run(`document.getElementById("mergeSel").onclick()`);
  await A.settle();
  const s = srv.state;
  ok(s.entries.length === 1 && s.entries[0].id === a, "one entry left, the oldest");
  ok(s.entries[0].body === "dup story\n\ndup story extra detail", "bodies joined, exact duplicate dropped");
  ok(JSON.stringify(s.entries[0].cats) === "[0,1,2]" && s.entries[0].tags.includes("UC"), "cats + tags combined");
  ok(s.trash.length === 2, "the others went to Recently deleted");
  ok(JSON.stringify(s.prompts[0].picks) === JSON.stringify([a]), "prompt pick re-pointed to the merged entry");
  // undo via the toast button
  ok(A.toasts.some(t => /Merged 3 entries/.test(t)), "merge toast");
  A.run(`document.getElementById("tact").onclick()`); // Undo
  await A.settle();
  const u = srv.state;
  ok(u.entries.length === 3 && u.trash.length === 0, "undo brings all three back");
  ok(u.entries.find(e => e.id === a).body === "dup story" && JSON.stringify(u.entries.find(e => e.id === a).cats) === "[0]", "base entry restored as it was");
  ok(JSON.stringify(u.prompts[0].picks) === JSON.stringify([c]), "prompt pick restored");
  ok(!Object.keys(u.deleted).length, "no tombstones left behind");
}

// ---------------------------------------------------------------------------
section("10. import: old array backups and new {entries, prompts} backups");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const doImport = text => A.run(`(() => {
    const realFR = globalThis.FileReader;
    globalThis.FileReader = function(){ this.readAsText = () => { this.result = ${JSON.stringify(text)}; this.onload(); }; };
    document.getElementById("importFile").onchange({ target: { files: [{}], value: "x" } });
    globalThis.FileReader = realFR;
  })()`);
  doImport(JSON.stringify([{ id: "old1", title: "Old", body: "old body", cats: [3], tags: [], createdAt: 5, updatedAt: 5 }]));
  ok(A.run(`!!byId("old1")`), "array-format backup imported");
  doImport(JSON.stringify({ app: "liboc", entries: [{ id: "new1", body: "n", cats: [9, 2] }],
    prompts: [{ id: "ip", q: "Prompt text", sch: "Yale", due: "bad", status: "weird" }] }));
  ok(A.run(`JSON.stringify(byId("new1").cats)`) === "[2]", "invalid category dropped on import");
  ok(A.run(`promptById("ip").due === "" && promptById("ip").status === "todo"`), "prompt fields validated");
  ok(A.toasts.some(t => /Imported 1 new entry and 1 prompt/.test(t)), "toast counts prompts");
  // tombstoned id comes back via import
  A.run(`trashEntries(["old1"]); persist();`);
  doImport(JSON.stringify([{ id: "old1", title: "Old", body: "old body", cats: [3], tags: [], createdAt: 5, updatedAt: 5 }]));
  ok(A.run(`!!byId("old1") && !state.deleted["old1"] && !state.trash.some(t => t.id === "old1")`), "import revives a deleted entry");
  await A.settle();
  // export round-trip
  A.run(`document.getElementById("expMenu").onclick({ target: { closest: () => ({ dataset: { exp: "json" } }) } })`);
  ok(A.run("state.backupRev === state.rev"), "JSON export marks the backup");
}

// ---------------------------------------------------------------------------
section("11. every view renders without throwing");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  // empty library, each category
  for(let i = 0; i < 7; i++){
    A.run(`goToCategory(${i})`);
    ok(/class="jogs"/.test(A.html("view")), `empty library jogs on category ${i}`);
  }
  const e1 = add(A, "Teaching my mom to code"), e2 = add(A, "Robotics captain", [1, 5]);
  A.run(`byId(${JSON.stringify(e2)}).tags = ["Stanford"]; persist();`);
  // Local calendar dates, like the app's date inputs (toISOString would be UTC).
  const iso = d => { const x = new Date(); x.setDate(x.getDate() + d);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
  A.run(`state.prompts = [
    { id: "p1", q: "What matters to you, and why?", sch: "Stanford", due: "${iso(3)}", limit: 250, status: "drafting", picks: [${JSON.stringify(e2)}], createdAt: 1, updatedAt: 1 },
    { id: "p2", q: "Old map prompt with <b>html</b> & \\"quotes\\"", sch: "UC · MIT", createdAt: 2 },
    { id: "p3", q: "Done one", sch: "", due: "${iso(-2)}", status: "done", createdAt: 3, updatedAt: 3 },
    { id: "p4", q: "Overdue", sch: "Yale", due: "${iso(-1)}", createdAt: 4, updatedAt: 4 }]; persist();`);
  await A.settle();
  for(let i = 0; i < 7; i++){
    A.run(`goToCategory(${i})`);
    ok(/<h2>/.test(A.html("viewhead")), `category ${i} renders`);
  }
  ok(/your essay prompts/.test(A.html("viewhead")) === false, "(not on Why School now)");
  A.run("goToCategory(2)");
  ok(/your essay prompts/.test(A.html("viewhead")) && /clip from websites/.test(A.html("viewhead")), "Why School links");
  A.run("clipOpen = true; render()");
  ok(/javascript:/.test(A.html("viewhead")) && /bml/.test(A.html("viewhead")), "clipper guide with bookmarklet");
  A.run("query = 'robot'; qraw = 'robot'; render()");
  ok(/Search/.test(A.html("viewhead")) && /Robotics/.test(A.html("view")), "search view");
  A.run("query = qraw = ''; setTagFilter('Stanford')");
  ok(/rtag htag/.test(A.html("viewhead")) && /Back to Why School/.test(A.html("viewhead")), "tag view + back link");
  A.run("tagFilter = null; goToPage('essays')");
  const v = A.html("view"), h = A.html("viewhead");
  ok(/<h2>Essays<\/h2>/.test(h) && /4 to go|3 to go/.test(h), "essays header: " + h.replace(/\s+/g, " ").slice(0, 200));
  ok(v.indexOf('data-id="p4"') < v.indexOf('data-id="p1"') && v.indexOf('data-id="p1"') < v.indexOf('data-id="p2"')
    && v.indexOf('data-id="p2"') < v.indexOf('data-id="p3"'), "sorted: overdue, soonest, undated, done");
  ok(/&lt;b&gt;html&lt;\/b&gt;/.test(v), "prompt text escaped");
  ok(/1d late/.test(v) && /3d/.test(v), "days badges");
  ok(/data-page="essays"[^>]*>[\s\S]*?1d late/.test(A.html("nav")), "sidebar badge shows nearest deadline");
  A.run("expanded = 'p1'; render()");
  ok(/Copy brief/.test(A.html("view")) && /Robotics captain/.test(A.html("view")), "expanded prompt shows picks");
  A.run("pickFor = 'p1'; pickQ = ''; render()");
  ok(/id="pickq"/.test(A.html("view")) && /data-picktoggle/.test(A.html("view")), "picker renders");
  A.run("pickQ = 'mom'; document.getElementById('pickres').innerHTML = pickResultsHTML(promptById('p1'))");
  ok(/Teaching my mom/.test(A.html("pickres")) && !/Robotics/.test(A.html("pickres")), "picker filters by words");
  A.run("promptEdit = 'p1'; render()");
  ok(/id="peq"/.test(A.html("view")), "edit form renders");
  A.run("expanded = 'p2'; render()");
  ok(/No deadline yet/.test(A.html("view")), "old-shape prompt expands fine");
  A.run("addingPrompt = true; render()");
  ok(/id="pq"/.test(A.html("view")), "add form renders");
  // brief text
  const brief = A.run("promptBrief(promptById('p1'))");
  ok(/ESSAY PROMPT — Stanford/.test(brief) && /250-word limit/.test(brief) && /Robotics captain/.test(brief), "brief text");
  // trash view
  A.run(`trashEntries([${JSON.stringify(e1)}]); persist(); goToPage('trash')`);
  ok(/Recently deleted/.test(A.html("viewhead")) && /Teaching my mom/.test(A.html("view")) && /30 days left|29 days left/.test(A.html("view")), "trash view");
  ok(/data-page="trash"/.test(A.html("nav")), "trash nav item appears");
  A.run(`expanded = ${JSON.stringify(e1)}; render()`);
  ok(/Delete forever/.test(A.html("view")), "trash row expands");
  // readable export + print
  const md = A.run("readableMarkdown()");
  ok(/^# Library of College/.test(md) && /## Essays/.test(md) && /## Leadership/.test(md) && /Also in Problem-solver/.test(md), "markdown export");
  A.run("printLibrary()");
  ok(/<h1>Library of College<\/h1>/.test(A.printed || ""), "print view built");
  // qadd placeholder stable across renders
  A.run("goToCategory(1)");
  const p1 = A.els.get("qadd").placeholder; A.run("render(); render();");
  ok(p1 === A.els.get("qadd").placeholder && p1.length > 10, "jogger placeholder stable: " + p1);
  A.run("openDump()");
  ok(/Need a nudge\?/.test(A.els.get("dumpText").placeholder), "dump placeholder nudges");
}

// ---------------------------------------------------------------------------
section("12. clicks: delete → trash → restore; prompt pick toggles; status");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "click me"); await A.settle();
  const target = map => ({ closest: sel => map[sel] || null });
  A.run(`expanded = ${JSON.stringify(x)}`);
  A.ctx.__t = target({ ".entry": { dataset: { id: x } }, "[data-act]": { dataset: { act: "del" } } });
  A.run(`document.getElementById("view").onclick({ target: __t })`);
  await A.settle();
  ok(srv.state.entries.length === 0 && srv.state.trash.length === 1, "delete moved it to trash on the server");
  A.run(`document.getElementById("tact").onclick()`); // Undo straight from the toast
  await A.settle();
  ok(srv.state.entries.length === 1 && srv.state.trash.length === 0, "delete undo restores it");
  A.run(`document.getElementById("view").onclick({ target: __t })`); // delete again for the trash path
  await A.settle();
  A.ctx.__t = target({ ".trow": { dataset: { id: x } }, "[data-restore]": {} });
  A.run(`goToPage('trash'); document.getElementById("view").onclick({ target: __t })`);
  await A.settle();
  ok(srv.state.entries.length === 1 && srv.state.trash.length === 0 && !srv.state.deleted[x], "restore round-trips");
  A.run(`state.prompts = [{ id: "pp", q: "Prompt", sch: "Duke", createdAt: 1 }]; persist(); goToPage('essays');`);
  A.ctx.__t = target({ ".prow": { dataset: { id: "pp" } }, "[data-picktoggle]": { dataset: { picktoggle: x } } });
  A.run(`document.getElementById("view").onclick({ target: __t })`);
  ok(A.run(`promptById("pp").picks[0] === ${JSON.stringify(x)} && byId(${JSON.stringify(x)}).tags.includes("Duke")`), "pick + school tag");
  A.ctx.__t = target({ ".prow": { dataset: { id: "pp" } }, "[data-pstatus]": { dataset: { pstatus: "done" } } });
  A.run(`document.getElementById("view").onclick({ target: __t })`);
  await A.settle();
  ok(srv.state.prompts[0].status === "done" && srv.state.prompts[0].picks.length === 1, "status + picks synced");
  // field change commits without a full re-render
  A.ctx.__t = { dataset: { pfield: "limit" }, value: "650", closest: s => s === ".prow" ? { dataset: { id: "pp" } } : null };
  A.run(`document.getElementById("view").onchange({ target: __t })`);
  await A.settle();
  ok(srv.state.prompts[0].limit === 650, "word limit committed via change");
}

// ---------------------------------------------------------------------------
section("13. wipe guard: a big merge on the current and the previous backend");
for(const backend of ["current", "previous"]){
  const srv = makeServer({ backend });
  const A = makeDevice("A", srv); await A.signIn();
  const list = [];
  for(let i = 0; i < 12; i++){ list.push(add(A, "story " + i)); await sleep(1); }
  await A.settle();
  A.run(`selected = new Set(${JSON.stringify(list.slice(0, 9))}); document.getElementById("mergeSel").onclick()`);
  await A.settle();
  const landed = srv.state.entries.length === 4;
  if(backend === "current") ok(landed && A.run("syncState") === "synced", "current backend accepts a 9-way merge (tombstoned = deliberate)");
  else console.log(`  note: on the previous backend a 9-way merge of 12 ${landed ? "landed" : "is refused (stays " + A.run("syncState") + ")"}`);
}

// ---------------------------------------------------------------------------
section("14. clipper: hash stash → composer prefill after boot (draft-safe)");
{
  const srv = makeServer();
  const A = makeDevice("A", srv);
  // simulate what the IIFE does at load, then a sign-in
  A.ctx.sessionStorage.setItem("liboc-clip", JSON.stringify({ text: "Stanford's CS198 program trains undergrads to TA.",
    src: "https://cs198.stanford.edu/", title: "CS198 Program | Stanford Computer Science Department Undergraduate Section Leading" }));
  await A.signIn();
  ok(A.els.get("composer").classList.contains("on"), "composer opened");
  ok(/CS198/.test(A.els.get("body").value) && /Source: CS198 Program/.test(A.els.get("body").value), "body has text + source");
  ok(A.els.get("title").value.length <= 61 && A.els.get("title").value.endsWith("…"), "long title trimmed: " + A.els.get("title").value);
  ok(A.run("[...picked].join()") === "2", "filed under Why School");
  ok(A.ctx.sessionStorage.getItem("liboc-clip") === null, "clip consumed once");
  // with an existing draft
  A.run(`draft = { title: "My draft", body: "half a thought", picked: [0] };`);
  A.run(`openComposer(null, { title: "T", body: "clipped", cats: [2] })`);
  ok(A.els.get("title").value === "My draft" && /half a thought\n\nclipped/.test(A.els.get("body").value), "clip joins the draft");
  ok(A.run("[...picked].sort().join()") === "0,2", "draft categories kept");
}

// ---------------------------------------------------------------------------
section("15. pull on focus; 413; edits during an in-flight PUT");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const B = makeDevice("B", srv); await B.signIn();
  add(B, "from B"); await B.settle();
  A.run("lastPull = 0");
  await A.visible();
  ok(A.run("state.entries.length") === 1, "A picked up B's entry on focus");
  // edits during an in-flight PUT stay dirty and go out next
  const slow = srv.handle.bind(srv);
  srv.handle = async (...a) => { await sleep(30); return slow(...a); };
  add(A, "first"); A.run("clearTimeout(pushT); doPush()");
  await sleep(5);
  add(A, "second while in flight");
  await A.settle();
  srv.handle = slow;
  ok(bodies(srv.state).includes("second while in flight") && A.run("dirty") === false, "mid-flight edit synced after");
  // 413
  A.run(`(() => { const big = "x".repeat(360000); const en = { id: newId(), title: "big", body: big, cats: [0], pinned: false, tags: [], createdAt: Date.now(), updatedAt: Date.now() }; state.entries.unshift(en); persist(); })()`);
  await A.settle();
  ok(A.run("syncState") === "offline" && A.toasts.some(t => /too big to sync/.test(t)), "413 reported");
}

section("16. match modal pick toggles only for the prompt it was opened from");
{
  const srv = makeServer();
  srv.handle = (orig => async (m, p, b) => p === "/match" ? [200, { matches: [{ id: "e1", why: "fits", fit: "strong" }] }] : orig(m, p, b))(srv.handle.bind(srv));
  const A = makeDevice("A", srv); await A.signIn();
  A.run(`state.entries = [{ id: "e1", title: "Story", body: "b", cats: [0], tags: [], createdAt: 1, updatedAt: 1 }];
    state.prompts = [{ id: "mp", q: "Describe a community.", sch: "Rice", createdAt: 1 }]; persist(); goToPage("essays");`);
  A.ctx.__t = { closest: s => s === ".prow" ? { dataset: { id: "mp" } } : s === "[data-pfind]" ? {} : null };
  await A.run(`document.getElementById("view").onclick({ target: __t })`);
  await new Promise(r => setTimeout(r, 20));
  ok(/data-mpick="e1"/.test(A.html("matchList")), "pick toggle shown for the Essays prompt");
  A.ctx.__t = { closest: s => s === "[data-mpick]" ? { dataset: { mpick: "e1" }, set textContent(v){ this._t = v; } } : null };
  A.run(`document.getElementById("matchList").onclick({ target: __t })`);
  ok(A.run(`promptById("mp").picks.includes("e1") && byId("e1").tags.includes("Rice")`), "toggle picks + tags");
  A.els.get("matchQ").value = "A totally different prompt";
  await A.run("matchRun()");
  ok(!/data-mpick/.test(A.html("matchList")), "no toggles once the prompt text is swapped");
}

section("17. an old app tab (pre-tombstone code) is locked out once a current client has written");
for(const backend of ["current", "previous"]){
  const srv = makeServer({ backend });
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "keep me"); add(A, "doomed"); await A.settle();
  A.run(`trashEntries([state.entries.find(e => e.body === "doomed").id]); persist();`); await A.settle();
  // What the old code PUTs: its boot-time copy, no trash/deleted, a high per-edit rev.
  const oldBody = { entries: [{ id: "stale", title: "stale", body: "stale", cats: [0], tags: [], createdAt: 1, updatedAt: 1 }],
    prompts: [], rev: 999, backupRev: 0 };
  const [status] = await srv.handle("PUT", "/entries", JSON.stringify(oldBody));
  if(backend === "current"){
    ok(status === 409, "old-client PUT refused");
    ok(srv.state.trash.length === 1 && Object.keys(srv.state.deleted).length === 1 && srv.state.entries.some(e => e.id === x),
      "trash, tombstones and newer entries intact");
  } else console.log(`  note: on the previous backend an old tab's PUT ${status === 200 ? "overwrites the library (reload old tabs after deploying)" : "is refused"}`);
}

section("18. Delete forever and Empty now stick across devices");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "purge me"), y = add(A, "purge me too"); await A.settle();
  A.run(`trashEntries([${JSON.stringify(x)}, ${JSON.stringify(y)}]); persist();`); await A.settle();
  const B = makeDevice("B", srv); await B.signIn();
  ok(B.run("state.trash.length") === 2, "B sees both in Recently deleted");
  await new Promise(r => setTimeout(r, 3));
  A.ctx.__t = { closest: s => s === ".trow" ? { dataset: { id: x } } : s === "[data-purge]" ? {} : null };
  A.run(`goToPage("trash"); document.getElementById("view").onclick({ target: __t })`); await A.settle();
  add(B, "B edit"); await B.settle(); // stale B still holds x in trash → merge must drop it
  ok(!srv.state.trash.some(t => t.id === x) && srv.state.trash.some(t => t.id === y), "purged copy didn't come back; the other stays");
  B.ctx.__t = { closest: s => s === "[data-emptytrash]" ? {} : null };
  B.run(`document.getElementById("viewhead").onclick({ target: __t })`); await B.settle();
  add(A, "A edit"); await A.settle();
  ok(srv.state.trash.length === 0, "Empty now sticks too");
  ok(!srv.state.entries.some(e => e.id === x || e.id === y), "and nothing was resurrected");
}

section("19. import refuses ids that could break out of an HTML attribute");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  A.run(`(() => {
    globalThis.FileReader = function(){ this.readAsText = () => { this.result = ${JSON.stringify(JSON.stringify({
      entries: [{ id: 'x" onmouseover="alert(1)', body: "evil" }, { id: "ok-1", body: "fine" }],
      prompts: [{ id: "p ok?", q: "bad id prompt" }, { id: "p2", q: "good", picks: ['y"><img', "ok-1"] }] }))}; this.onload(); }; };
    document.getElementById("importFile").onchange({ target: { files: [{}], value: "x" } });
  })()`);
  ok(A.run(`state.entries.map(e => e.id).join()`) === "ok-1", "only the safe entry id imported");
  ok(A.run(`state.prompts.map(p => p.id).join()`) === "p2" && A.run(`promptById("p2").picks.join()`) === "ok-1", "unsafe prompt id and pick dropped");
}

section("20. the composer draft survives sign-in, and a clip joins it");
{
  const srv = makeServer();
  const st = new Map([["liboc-draft:u1", JSON.stringify({ title: "Half-written", body: "about the robot", picked: [1] })]]);
  const A = makeDevice("A", srv, { storage: st });
  A.ctx.sessionStorage.setItem("liboc-clip", JSON.stringify({ text: "A clipped line.", src: "https://example.edu/", title: "Example" }));
  await A.signIn();
  ok(A.els.get("title").value === "Half-written" && /about the robot\n\nA clipped line\./.test(A.els.get("body").value),
    "per-account draft loaded at sign-in and the clip joined it");
  ok(A.run("[...picked].sort().join()") === "1,2", "draft + clip categories");
}

section("21. an agent (MCP) writes while the app is open: both sides keep everything");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const thin = add(A, "robot club", [1]);
  const gone = add(A, "to be deleted", [0]);
  await A.settle();
  A.run(`trashEntries([${JSON.stringify(gone)}]); persist();`); await A.settle();
  const before = srv.state;
  ok(before.trash.length === 1 && before.deleted[gone], "setup: one trashed entry with a tombstone");

  // reads
  const list = await srv.tool("list_stories", { query: "ROBOT" });
  ok(list.count === 1 && list.stories[0].id === thin && list.stories[0].categories[0] === "Leadership",
    "list_stories: literal search, category names");
  ok((await srv.tool("get_stories", { ids: [thin, "nope"] })).not_found.join() === "nope", "get_stories reports unknown ids");
  const iv = await srv.tool("start_interview");
  ok(iv.thin_stories.some(e => e.id === thin) && /ONE question/.test(iv.guide), "start_interview: thin stories and the guide");
  ok(srv.state.rev === before.rev, "reads never write");

  // the app edits offline while the agent writes
  A.online = false;
  const local = add(A, "typed on the laptop", [4]);
  const added = await srv.tool("add_story", { title: "Regional loss", body: "We lost at regionals and I rebuilt the arm.", categories: [5, 1] });
  await srv.tool("update_story", { id: thin, append: "I ran the Tuesday build sessions for two years." });
  const afterAgent = srv.state;
  ok(afterAgent.rev === before.rev + 2, "each agent write claims the next rev");
  ok(afterAgent.trash.length === 1 && afterAgent.deleted[gone] === before.deleted[gone], "agent writes keep trash and tombstones");
  ok(afterAgent.entries.find(e => e.id === thin).body === "robot club\n\nI ran the Tuesday build sessions for two years.",
    "update_story appends, never replaces");
  A.online = true;
  A.run("push()"); await A.settle();
  const ids = srv.state.entries.map(e => e.id);
  ok(ids.includes(local) && ids.includes(added.saved.id) && ids.includes(thin) && !ids.includes(gone),
    "after the app's 409 and merge: its edit, the agent's story and the append all survive; the deleted one stays deleted");
  ok(A.run(`byId(${JSON.stringify(thin)}).body`).includes("Tuesday build sessions"), "the open tab shows the agent's append");
  ok(srv.conflicts >= 1, "the app's stale push was refused first");

  // essays: create, pick (tags the story like the app does), update
  const es = await srv.tool("save_essay", { prompt: "Why do you want to study here?", school: "Rice · Why Rice", due: "2027-01-01", word_limit: 250 });
  const picked = await srv.tool("save_essay", { id: es.saved.id, picks: [thin], status: "drafting" });
  ok(picked.saved.picks[0].id === thin && picked.saved.status === "drafting", "save_essay sets picks and status");
  ok(srv.state.entries.find(e => e.id === thin).tags.join() === "Rice", "picking tags the story as used in that school");
  A.run("lastPull = 0"); await A.visible();
  ok(A.run(`promptById(${JSON.stringify(es.saved.id)}).picks.join()`) === thin, "the app pulls the agent's essay");
  A.run("page = 'essays'; render()");
  ok(/Why Rice/.test(A.html("view")), "Essays page renders an agent-made prompt");

  // refused calls save nothing
  const rev = srv.state.rev;
  ok((await srv.tool("add_story", { title: "x", body: "y", categories: [9] })).error, "bad category refused");
  ok((await srv.tool("update_story", { id: "nope", append: "x" })).error, "unknown story refused");
  ok((await srv.tool("save_essay", { id: es.saved.id, picks: ["nope"] })).error, "unknown pick refused");
  ok((await srv.tool("update_story", { id: thin, body: "replaced" })).error, "update_story has no way to replace the body");
  ok((await srv.tool("delete_story", { id: thin })).error, "there is no delete tool");
  ok(srv.state.rev === rev, "refused calls leave the library untouched");

  // protocol basics
  const init = await srv.mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  ok(init.protocolVersion === "2025-06-18" && init.capabilities.tools && /never invent/.test(init.instructions), "initialize");
  const tools = (await srv.mcp("tools/list")).tools;
  ok(tools.length === 7 && tools.every(t => t.inputSchema.type === "object" && t.description), "tools/list: seven described tools");
  ok((await srv.mcp("nope")).error.code === -32601, "unknown method");
}

section("21b. the Agents dialog: pick an agent, get its link or command for this origin");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const U = "http://localhost:8765/mcp";
  const click = map => { A.ctx.__t = { closest: sel => map[sel] || null };
    A.run(`document.getElementById("agent").onclick({ target: __t })`); };
  const pick = id => { A.run("agentSel = null"); click({ "[data-agent]": { dataset: { agent: id } } }); return A.html("agentBody"); };
  const way = n => { click({ "[data-agentway]": { dataset: { agentway: String(n) } } }); return A.html("agentBody"); };
  A.els.get("agentBtn").onclick();
  ok(A.run("agentOpen()"), "opens");
  let h = A.html("agentBody");
  ok(h.includes("Which agent do you use?"), "starts on the picker");
  const ids = ["claude", "chatgpt", "gemini", "claude-code", "codex", "cursor", "vscode", "other"];
  ok(JSON.stringify(A.run("AGENTS.map(a => a.id)")) === JSON.stringify(ids), "eight agents, chat assistants first");
  ok(ids.every(id => h.includes(`data-agent="${id}"`)), "a tile for each");
  ok(A.run("mcpUrl()") === U, "the address is <origin>/mcp");

  // every agent and every way draws: its steps, this origin's address, the first message, a way back
  for(const id of ids){
    const n = A.run(`AGENTS.find(a => a.id === "${id}").ways.length`);
    for(let w = 0; w < n; w++){
      h = pick(id); if(w) h = way(w);
      const copies = A.run("agentCopies"), at = `${id}/${w}: `;
      ok(h.includes("data-agentback") && h.includes("Not connecting?"), at + "has Change and Not connecting?");
      ok(copies.at(-1) === "Use Library of College to interview me about my thin notes.", at + "ends on the first message");
      const link = (h.match(/class="agentgo" href="([^"]+)"/) || [])[1] || "";
      ok(copies.some(c => c.includes(U)) || /^(https:\/\/claude\.ai|cursor:|vscode:)/.test(link), at + "carries this origin's address");
      ok(!/undefined|\[object|NaN/.test(h), at + "nothing unrendered");
      ok((h.match(/data-agentway=/g) || []).length === (n > 1 ? n : 0), at + "tabs only when there are two ways");
      ok((h.match(/data-agentcopy="\d+"/g) || []).length === copies.length, at + "a Copy button for each copyable block");
    }
  }

  // "Not connecting?" is the tab's own lines, then the agent's: a tab with no button says nothing about one
  const shared = { cursor: "Sign-in stops after you click Allow", vscode: "It never asked you to sign in" };
  for(const id of ["cursor", "vscode"]){
    h = pick(id);
    ok(/Nothing happens when you click Add to/.test(h) && h.includes(shared[id]),
      id + ": the link tab explains a dead button, and keeps the lines both tabs share");
    h = way(1);
    ok(!/Nothing happens when you click/.test(h) && h.includes(shared[id]),
      id + ": Do it yourself has no button, so no line about one, and keeps the shared lines");
  }
  for(const id of ids){
    const n = A.run(`AGENTS.find(a => a.id === "${id}").ways.length`);
    for(let w = 0; w < n; w++){
      h = pick(id); if(w) h = way(w);
      ok(/<details class="agentfix">.*<li>/s.test(h), `${id}/${w}: Not connecting? is never empty`);
      ok(h.includes("data-agentclose"), `${id}/${w}: has a Close button`);
    }
  }
  // a tab is never named after the link it holds: two controls, two names
  ok(!/data-agentway="\d+"[^>]*>Add to /.test(pick("claude") + pick("cursor") + pick("vscode")), "no tab shares the Add button's name");
  ok(pick("other").includes("Connect another agent") && !A.html("agentBody").includes("Connect Other"), "Other's heading reads as a sentence");
  // what is not known to work says so where it is read, not only under Not connecting?
  const shown = x => x.split("<details")[0];
  ok(/may not connect/.test(shown(pick("gemini"))), "Gemini app: the doubt is on the tab itself");
  ok(/may not finish/.test(shown(pick("cursor"))) && /may not finish/.test(shown(way(1))), "Cursor: so is its sign-in caveat, on both tabs");

  // Claude: the prefilled link, in a new tab
  h = pick("claude");
  ok(h.includes('href="https://claude.ai/customize/connectors?modal=add-custom-connector'
    + '&amp;connectorName=Library%20of%20College&amp;connectorUrl=http%3A%2F%2Flocalhost%3A8765%2Fmcp" target="_blank" rel="noopener">Add to Claude</a>'),
    "Add to Claude link is prefilled");
  // Cursor: base64 of {url} with no name around it, then URL-encoded
  const cur = A.run("agentLink.cursor(mcpUrl())");
  ok(cur.startsWith("cursor://anysphere.cursor-deeplink/mcp/install?name=liboc&config="), "Cursor link shape");
  const cfg = cur.split("&config=")[1];
  ok(!/[+/=]/.test(cfg), "Cursor config is URL-encoded");
  ok(JSON.stringify(JSON.parse(atob(decodeURIComponent(cfg)))) === JSON.stringify({ url: U }), "Cursor config decodes to {url}");
  // a custom-scheme link opens in place: with a target it would leave an empty tab behind
  ok(pick("cursor").includes(`<a class="agentgo" href="${cur.replace(/&/g, "&amp;")}">Add to Cursor</a>`), "Add to Cursor uses it, with no target");
  // VS Code: the JSON with the name inside, URL-encoded
  const vs = A.run("agentLink.vscode(mcpUrl())");
  ok(vs.startsWith("vscode:mcp/install?%7B"), "VS Code link shape");
  ok(JSON.stringify(JSON.parse(decodeURIComponent(vs.slice("vscode:mcp/install?".length))))
    === JSON.stringify({ name: "liboc", type: "http", url: U }), "VS Code link decodes to {name,type,url}");
  ok(pick("vscode").includes(`<a class="agentgo" href="${vs}">Add to VS Code</a>`), "Add to VS Code uses it, with no target");
  // ChatGPT and Gemini have no link that adds anything, so the button only opens the app
  ok(pick("chatgpt").includes('href="https://chatgpt.com/plugins" target="_blank" rel="noopener">Open ChatGPT</a>'), "ChatGPT: Open, not Add");
  ok(pick("gemini").includes('href="https://gemini.google.com/apps" target="_blank" rel="noopener">Open Gemini</a>'), "Gemini: Open, not Add");
  ok(!/class="agentgo"/.test(way(1)), "Antigravity has no button at all: nothing to open");

  // Copy takes the text from the row that shows it
  const copyOf = async text => {
    const i = A.run("agentCopies").indexOf(text);
    click({ "[data-agentcopy]": { dataset: { agentcopy: String(i) }, isConnected: true, style: {}, offsetWidth: 40, textContent: "Copy" } });
    await sleep(5);
    return i >= 0 && A.clipboard === text;
  };
  ok(await copyOf("agy mcp add liboc " + U), "copies the Antigravity command");
  pick("claude-code");
  ok(await copyOf("claude mcp add --transport http --scope user liboc " + U), "copies the Claude Code command");
  pick("codex");
  ok(await copyOf("codex mcp add liboc --url " + U), "copies the Codex command");
  pick("cursor"); way(1);
  ok(await copyOf(JSON.stringify({ mcpServers: { liboc: { url: U } } }, null, 2)), "copies Cursor's mcp.json");
  pick("vscode"); way(1);
  ok(await copyOf(`code --add-mcp '{"name":"liboc","type":"http","url":"${U}"}'`), "copies the VS Code command");
  pick("other");
  ok(await copyOf(U), "copies the bare address");

  // Change goes back to the picker; the dialog reopens where it was left
  click({ "[data-agentback]": {} });
  ok(A.html("agentBody").includes("Which agent do you use?") && A.run("agentSel") === null, "Change returns to the picker");
  ok(A.html("agentBody").includes("data-agentclose"), "the picker has a Close button too");
  pick("codex");
  // Close is a real control: a phone has no Escape, and a tall view leaves no scrim to tap
  const made = await srv.tool("add_story", { title: "From the agent", body: "Filed while the dialog was open.", categories: [1] });
  click({ "[data-agentclose]": {} }); await A.settle();
  ok(!A.run("agentOpen()"), "Close closes it");
  ok(A.run(`!!byId(${JSON.stringify(made.saved.id)})`), "and fetches what the agent filed meanwhile");
  A.els.get("agentBtn").onclick();
  ok(A.html("agentBody").includes("Connect Codex"), "reopens on the agent picked last");
  A.handlers.keydown.forEach(fn => fn({ key: "Escape", target: { closest: () => null }, preventDefault(){} })); await A.settle();
  ok(!A.run("agentOpen()"), "Escape closes it");
  A.els.get("agentBtn").onclick();
  A.run(`document.getElementById("agent").onclick({ target: document.getElementById("agent") })`); await A.settle();
  ok(!A.run("agentOpen()"), "so does a click on the scrim");
}

section("21c. a tab that never saw an agent's append edits the same story: the append survives");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "thin");
  await A.settle();
  await srv.tool("update_story", { id: x, append: "What I told the agent." });
  await srv.tool("update_story", { id: x, append: "A second answer." });
  // stale tab: tags the story (body untouched), then rewrites the body outright
  A.run(`(() => { const e = byId(${JSON.stringify(x)}); e.tags = ["Rice"]; e.updatedAt = Date.now() + 5; persist(); })()`);
  await A.settle();
  let e = srv.state.entries.find(e => e.id === x);
  ok(e.body === "thin\n\nWhat I told the agent.\n\nA second answer." && e.tags.join() === "Rice",
    "stale tag edit keeps both appends and the tag");
  const B = makeDevice("B", srv); await B.signIn();
  await srv.tool("update_story", { id: x, append: "Third answer." });
  B.run(`(() => { const e = byId(${JSON.stringify(x)}); e.body = "my rewrite"; e.updatedAt = Date.now() + 5; persist(); })()`);
  await B.settle();
  e = srv.state.entries.find(e => e.id === x);
  ok(e.body === "my rewrite\n\nThird answer.", "stale rewrite wins, with only the unseen append re-added");
  // having seen an append, deleting it sticks
  B.run(`(() => { const e = byId(${JSON.stringify(x)}); e.body = "my rewrite"; e.updatedAt = Date.now() + 9; persist(); })()`);
  await B.settle();
  await srv.tool("add_story", { title: "Elsewhere", body: "forces B's next push to merge", categories: [0] });
  B.run(`(() => { const e = byId(${JSON.stringify(x)}); e.pinned = true; e.updatedAt = Date.now() + 20; persist(); })()`);
  await B.settle();
  ok(srv.conflicts >= 3 && srv.state.entries.find(e => e.id === x).body === "my rewrite",
    "an append the student removed is not put back by a later merge");
}

section("21e. appends that repeat existing words, bad dates, odd tool names");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "I rehearsed the line: Keep going.");
  await A.settle();
  await srv.tool("update_story", { id: x, append: "Keep going." });
  A.run(`(() => { const e = byId(${JSON.stringify(x)}); e.pinned = true; e.updatedAt = Date.now() + 5; persist(); })()`);
  await A.settle();
  ok(srv.state.entries.find(e => e.id === x).body === "I rehearsed the line: Keep going.\n\nKeep going.",
    "an append whose words already occur in the story is still kept");
  const bad = await srv.mcp("tools/call", { name: "save_essay", arguments: { prompt: "Why us?", due: "2027-02-30" } });
  ok(bad.isError, "a date that doesn't exist is refused");
  for(const due of ["2027-13-01", "2027-02-32", "tomorrow"])
    ok((await srv.mcp("tools/call", { name: "save_essay", arguments: { prompt: "Why us?", due } })).isError, due + " is refused cleanly");
  ok(!(await srv.mcp("tools/call", { name: "save_essay", arguments: { prompt: "Why us?", due: "2028-02-29" } })).isError, "a leap day is fine");
  await srv.tool("update_story", { id: x, add_used_in: "Rice" });
  ok(srv.state.entries.find(e => e.id === x).tags.includes("Rice"), "add_used_in takes a single name too");
  for(const name of ["constructor", "__proto__", "toString"]){
    const r = await srv.mcp("tools/call", { name, arguments: {} });
    ok(r.isError, name + " is not a tool");
  }
}

section("21d. agent writes never look older than the copy they change (fast laptop clock)");
{
  const srv = makeServer();
  const A = makeDevice("A", srv); await A.signIn();
  const x = add(A, "note"), y = add(A, "other");
  A.run(`byId(${JSON.stringify(x)}).updatedAt = Date.now() + 120000; persist()`);
  await A.settle();
  await srv.tool("update_story", { id: x, append: "Said two minutes 'earlier'." });
  ok(srv.state.entries.find(e => e.id === x).updatedAt > Date.now() + 119000, "append stamped after the existing copy");
  A.run(`(() => { const e = byId(${JSON.stringify(y)}); e.pinned = true; e.updatedAt = Date.now(); persist(); })()`);
  await A.settle();
  ok(srv.state.entries.find(e => e.id === x).body.includes("Said two minutes"), "an edit to another story doesn't drop it");
}

section("22. an agent's first write creates a library the app can open");
{
  const srv = makeServer();
  await srv.tool("add_story", { title: "First", body: "Saved before the app was ever opened.", categories: [0], used_in: ["Common App"] });
  ok(srv.state.rev === 1 && srv.state.deleted && Array.isArray(srv.state.trash), "blank library created with tombstone fields");
  const A = makeDevice("A", srv); await A.signIn();
  ok(A.run("state.entries.length") === 1 && A.run("state.entries[0].tags.join()") === "Common App", "app boots into it");
  add(A, "second"); await A.settle();
  ok(srv.state.entries.length === 2 && srv.state.rev === 2, "and can write on top");
}

section("23. the account line: who is signed in, and Clerk's panel");
{
  const A = makeDevice("A", makeServer());
  const btn = A.els.get("acctBtn");
  btn.hidden = true; // as app.html ships it: only paintAccount() shows the line
  await A.signIn();
  ok(btn.hidden === false && A.els.get("acctWho").textContent === "t@x" && A.els.get("acctAv").textContent === "t"
    && btn.attrs["aria-label"] === "Account: t@x", "shows who is signed in");
  const hidesDelete = o => o?.appearance?.elements?.profileSection__danger?.display === "none";
  ok(hidesDelete(A.clerkLoad) && A.clerkLoad.appearance.variables.colorBackground === "val(--panel)",
    "every Clerk surface gets the page's palette, without Delete account");
  A.ctx.getComputedStyle = () => ({ getPropertyValue: n => "dark(" + n + ")" }); // the scheme flipped after load
  btn.onclick();
  ok(hidesDelete(A.profile), "the line opens Clerk's account panel, dressed the same way");
  ok(A.profile.appearance.variables.colorBackground === "dark(--panel)", "in the palette of the moment it opens");
  A.ctx.Clerk.user.primaryEmailAddress = { emailAddress: "new@x" };
  A.clerkListeners.forEach(fn => fn({ user: A.ctx.Clerk.user }));
  ok(A.els.get("acctWho").textContent === "new@x", "a changed email shows without a reload");
  const id = add(A, "a story"); await A.settle();
  A.run(`expanded = ${JSON.stringify(id)}`); // something Escape would collapse
  const key = k => A.handlers.keydown.forEach(fn => fn({ key: k, target: { closest: () => null }, preventDefault(){} }));
  A.ctx.document.querySelector = sel => sel === ".cl-modalBackdrop" ? {} : null; // Clerk's modal is up
  key("d"); key("n"); key("Escape");
  ok(!A.run("dumpOpen() || composerOpen()"), "shortcuts stay out from behind the panel");
  ok(A.run("expanded") === id, "and so does Escape");
  A.ctx.document.querySelector = () => null;
  key("Escape");
  ok(A.run("expanded") === null, "Escape works again once it closes");
  key("d");
  ok(A.run("dumpOpen()"), "and work again once it closes");

  // linking Google from the panel leaves the page and comes back with Clerk's marker
  const B = makeDevice("B", makeServer());
  B.ctx.location.search = "?__clerk_modal_state=abc";
  await B.signIn();
  ok(hidesDelete(B.profile), "back from linking Google: the panel reopens on its own");
  const C = makeDevice("C", makeServer()); await C.signIn();
  ok(C.profile === undefined, "an ordinary load leaves it closed");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
