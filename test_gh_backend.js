// Plain-assert tests for gh-backend.js against a fake GitHub contents API.
// Run: node test_gh_backend.js  -> prints "ok"
const G = require("./gh-backend.js");
const assert = require("assert");

// Fake GitHub: Git data API (ref, commits, trees) plus contents reads. A ref update whose
// commit's parent is not the current head gets 422, like a non-fast-forward on GitHub.
function fakeGitHub(files, users) {
  let n = 0, beforePatch = null;
  const commits = {}, trees = {};
  const id = p => p + (n++);
  const mk = (filesMap, parent) => { const t = id("t"); trees[t] = filesMap; const c = id("c"); commits[c] = { tree: t, parent }; return c; };
  const init = {}; for (const [p, v] of Object.entries(files)) init[p] = JSON.stringify(v, null, 1);
  let head = mk(init, null);
  const res = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const blob = text => "b" + [...text].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7);
  const g = {
    get repo() { const o = {}; for (const [p, t] of Object.entries(trees[commits[head].tree])) o[p] = { text: t }; return o; },
    rival(path, text) { const f = Object.assign({}, trees[commits[head].tree], { [path]: text }); head = mk(f, head); },
    setBeforePatch(f) { beforePatch = f; },
    fetchFor(token) {
      return async (url, opts = {}) => {
        const m = opts.method || "GET", u = url.replace("https://api.github.com", "").replace("/repos/x/y", "");
        if (u === "/user") return res(200, users[token]);
        if (u === "") return res(g.blind === token ? 404 : 200, {});
        if (u.startsWith("/git/ref/heads/")) return res(200, { object: { sha: head } });
        if (u.startsWith("/git/commits/") && m === "GET") { const c = commits[u.split("/").pop()]; return res(200, { tree: { sha: c.tree } }); }
        if (u.startsWith("/contents/")) {
          const [path, q] = decodeURIComponent(u.slice(10)).split("?ref=");
          const t = trees[commits[q === "main" ? head : q].tree][path];
          return t === undefined ? res(404, {}) : res(200, { sha: blob(t), content: G.b64enc(t) });
        }
        const b = JSON.parse(opts.body);
        if (u === "/git/trees") {
          const f = Object.assign({}, trees[b.base_tree]); for (const e of b.tree) f[e.path] = e.content;
          const t = id("t"); trees[t] = f; return res(201, { sha: t, tree: Object.entries(f).map(([path, x]) => ({ path, sha: blob(x) })) });
        }
        if (u === "/git/commits") { const c = id("c"); commits[c] = { tree: b.tree, parent: b.parents[0] }; return res(201, { sha: c }); }
        if (u.startsWith("/git/refs/heads/") && m === "PATCH") {
          if (beforePatch) { const f = beforePatch; beforePatch = null; await f(); }   // a rival commit sneaks in
          if (commits[b.sha].parent !== head) return res(422, {});
          head = b.sha; return res(200, {});
        }
        return res(404, {});
      };
    },
  };
  return g;
}

(async () => {
  const camp = { id: "c", name: "C", targetType: "organization", goal: "g",
    states: [{ key: "prospect", label: "P", kind: "active" }, { key: "won", label: "W", kind: "won" }] };
  const lead = (id) => ({ id, orgId: "c:o", campaignId: "c", name: id, emails: [], handles: {}, state: "prospect",
    strength: "medium", followUpDate: null, waiting: "me", facts: { paidStatus: "unknown", formatRequested: null, formatSent: null } });
  const gh = fakeGitHub({ "campaigns.json": [camp], "organizations.json": [{ id: "c:o", name: "O" }],
    "leads.json": [lead("c:a"), lead("c:b")], "comments.json": [] },
    { ty: { login: "ann", name: "Ann" }, ta: { login: "ben", name: "Ben" }, tb: { login: "bob" } });
  let clock = Date.parse("2026-11-25T10:00:00Z");
  const now = () => clock;
  const Y = G.create({ repo: "x/y", token: "ty", fetchImpl: gh.fetchFor("ty"), now });
  const A = G.create({ repo: "x/y", token: "ta", fetchImpl: gh.fetchFor("ta"), now });
  const post = (who, path, body) => who.handle(path, { method: "POST", body: JSON.stringify(body) });
  const leads = () => JSON.parse(gh.repo["leads.json"].text);

  // read
  assert.strictEqual((await Y.handle("/leads")).body.length, 2);
  assert.deepStrictEqual((await Y.handle("/trail")).body, {});            // missing file -> default

  // a save needs ownership; nobody owns a lead at first
  let r = await post(Y, "/lead", { id: "c:a", state: "won" });
  assert.strictEqual(r.status, 423); assert.match(r.body.error, /Take ownership/);
  assert.strictEqual((await Y.takeOwnership("c:a")).by, "ann");
  assert.match(JSON.parse(gh.repo["comments.json"].text).at(-1).text, /ownership → Ann/);

  // save applies the delta and logs a comment under the person's name
  r = await post(Y, "/lead", { id: "c:a", state: "won" });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(leads()[0].state, "won");
  assert.strictEqual(JSON.parse(gh.repo["comments.json"].text).at(-1).text, "state → won");

  // validation and unknown ids
  assert.strictEqual((await post(Y, "/lead", { id: "c:a", state: "nope" })).status, 400);
  assert.strictEqual((await post(Y, "/lead", { id: "c:zz", state: "won" })).status, 404);
  assert.strictEqual(leads()[0].state, "won");

  // Ben cannot write c:a while Ann owns it
  r = await post(A, "/lead", { id: "c:a", notes: "ben" });
  assert.strictEqual(r.status, 423); assert.match(r.body.error, /Owned by Ann/);
  assert.strictEqual(leads()[0].notes, undefined);

  // ownership does not lapse: a day later Ann still owns it
  clock += 24 * 3600e3;
  await A.refreshOwners(); assert.strictEqual(A.ownerOf("c:a").by, "ann");

  // a rival write between read and ref update is retried, both fields survive
  await A.takeOwnership("c:b");
  gh.setBeforePatch(async () => { const L = leads(); L[1].role = "rival"; gh.rival("leads.json", JSON.stringify(L, null, 1)); });
  r = await post(A, "/lead", { id: "c:b", name: "B2" });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(leads()[1].name, "B2"); assert.strictEqual(leads()[1].role, "rival");

  // taking another lead keeps the first; Ben takes c:a over, then Ann's save is refused
  await A.takeOwnership("c:a");
  assert.strictEqual(A.ownerOf("c:b").by, "ben"); assert.strictEqual(A.ownerOf("c:a").by, "ben");
  assert.strictEqual((await post(Y, "/lead", { id: "c:a", notes: "late" })).status, 423);
  await Y.takeOwnership("c:a");

  // comments append without a lock; server-only endpoints say so
  r = await post(A, "/comment", { key: "c:a", text: "note while locked", channel: "email", direction: "sent" });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.at(-1).author, "Ben"); assert.strictEqual(r.body.at(-1).channel, "email");
  assert.strictEqual((await post(A, "/import", {})).status, 501);

  // unicode round-trip
  await post(Y, "/lead", { id: "c:a", name: "עופר מירן" });
  assert.strictEqual(leads()[0].name, "עופר מירן");

  // GitHub 500 on a ref update that actually landed: retried, no duplicate comment, lock taken
  const flaky = gh.fetchFor("ta"); let failed = 0;
  const A2 = G.create({ repo: "x/y", token: "ta", now, fetchImpl: async (url, opts = {}) => {
    const r = await flaky(url, opts);
    if (opts.method === "PATCH" && failed < 2) { failed++; return { ok: false, status: 500, json: async () => ({}) }; }
    return r;
  } });
  const before = JSON.parse(gh.repo["comments.json"].text).length;
  r = await post(A2, "/comment", { key: "c:b", text: "once" });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(JSON.parse(gh.repo["comments.json"].text).length, before + 1);
  assert.strictEqual((await A2.takeOwnership("c:b")).by, "ben");

  // a request that times out (or a dropped connection) is retried too
  let slow = 0;
  const A3 = G.create({ repo: "x/y", token: "ta", now, fetchImpl: async (url, opts = {}) => {
    if (opts.method === "POST" && slow++ === 0) { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
    return flaky(url, opts);
  } });
  r = await post(A3, "/comment", { key: "c:b", text: "after a timeout" });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.at(-1).text, "after a timeout");
  // a token that signs in but cannot see the repo fails loudly instead of showing an empty board
  gh.blind = "tb";
  const B = G.create({ repo: "x/y", token: "tb", fetchImpl: gh.fetchFor("tb"), now });
  await assert.rejects(B.whoami(), /cannot read x\/y/);
  console.log("ok");
})().catch(e => { console.error(e); process.exit(1); });
