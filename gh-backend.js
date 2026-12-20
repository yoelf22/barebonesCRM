// gh-backend.js: the board reads and writes the GitHub repo directly, no server.
//
// It answers the same requests crm.py answers (GET /leads, POST /lead, POST /comment …),
// so bbCRM.html keeps calling fetch("/lead") and does not know which backend it has.
// Every write is a commit under the signed-in person's own GitHub account.
//
// Concurrency: each save is one commit (Git data API) that fast-forwards the branch. If
// someone else committed in between, GitHub refuses the ref update and commit() re-reads,
// re-applies the same field delta and tries again, so two people's edits both survive.
//
// Ownership: owners.json in the repo maps leadId -> {by, name, since}. A card is read-only
// until you press "Take ownership"; it stays yours until someone else takes it. A lead
// save checks ownership too, so a write never lands on a lead someone else owns. The Log
// stays open to everyone.
//
// Opt-in: set the repo on the script tag, <script src="gh-backend.js" data-repo="owner/repo">.
// Left empty, the board stays single-user on crm.py. With a repo, it is active when the page
// is not served from localhost, or with ?gh in the URL.
(function (root) {
  const FILES = {
    "/campaigns": ["campaigns.json", []], "/organizations": ["organizations.json", []],
    "/leads": ["leads.json", []], "/trail": ["trail.json", {}], "/comments": ["comments.json", []],
    "/observations": ["observations.json", {}], "/unmatched": ["inbox/unmatched.json", []],
    "/meetings": ["meetings.json", []], "/motions": ["motions.json", []], "/followups": ["followups.json", {}],
  };
  // Same whitelist as crm.py ENTITY.
  const ENTITY = {
    "/lead": ["leads.json", ["state","followUpDate","waiting","notes","facts","strength","emails","handles","name","role","referredBy","noFollowUp"]],
    "/org": ["organizations.json", ["name","sector","region","url","campaignId"]],
    "/campaign": ["campaigns.json", ["name","icp","goal","states","window","targetType","notes","status"]],
  };
  const SERVER_ONLY = ["/import", "/dismiss", "/meeting", "/motion", "/followup"];

  function err(status, msg) { const e = new Error(msg); e.status = status; return e; }
  function b64dec(s) { const bin = atob(String(s).replace(/\n/g, "")); return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))); }
  function b64enc(s) { let bin = ""; for (const x of new TextEncoder().encode(s)) bin += String.fromCharCode(x); return btoa(bin); }
  const stamp = ms => new Date(ms).toISOString().slice(0, 19) + "Z";

  // Ports of model.apply_delta / model.validate_lead.
  function applyDelta(items, delta, allowed) {
    const it = items.find(x => x.id === delta.id);
    if (!it) throw err(404, "unknown id");
    for (const [f, v] of Object.entries(delta)) {
      if (f === "id" || !allowed.includes(f)) continue;
      if (f === "facts" && v && typeof v === "object" && it.facts && typeof it.facts === "object") Object.assign(it.facts, v);
      else it[f] = v;
    }
    return it;
  }
  function validateLead(l, orgIds, camps) {
    const e = [], c = camps.find(x => x.id === l.campaignId), f = l.facts || {};
    if (!orgIds.has(l.orgId)) e.push("lead.orgId " + l.orgId + " is not a known org");
    if (!c) e.push("lead.campaignId " + l.campaignId + " is not a known campaign");
    else if (!(c.states || []).some(s => s.key === l.state)) e.push("lead.state " + l.state + " not in campaign " + c.id + " states");
    if (!["me", "them"].includes(l.waiting)) e.push("lead.waiting must be me|them");
    if (!["strong", "medium", "stretch"].includes(l.strength)) e.push("lead.strength must be strong|medium|stretch");
    if (!["free", "paid", "vendor-placed", "unknown"].includes(f.paidStatus)) e.push("facts.paidStatus invalid");
    const F = [null, undefined, "epub", "pdf", "physical"];
    if (!F.includes(f.formatRequested) || !F.includes(f.formatSent)) e.push("facts.format* must be epub|pdf|physical|null");
    return e;
  }
  function deltaText(delta) {   // crm.py _delta_text
    const names = { state: "state", followUpDate: "follow-up", waiting: "waiting" };
    return Object.entries(delta).filter(([k]) => k !== "id").map(([k, v]) =>
      k === "noFollowUp" ? (v ? "not a lead" : "marked as lead") : names[k] ? (v == null || v === "" ? names[k] + " cleared" : names[k] + " → " + v) : k + " updated").join(" · ");
  }

  function create({ repo, token, fetchImpl, now = () => Date.now(), branch = "main" }) {
    let me = null, owners = {};
    const api = (path, opts = {}) => fetchImpl((path.startsWith("/user") ? "https://api.github.com" : "https://api.github.com/repos/" + repo) + path,
      Object.assign({ cache: "no-store", signal: AbortSignal.timeout(30000) }, opts, { headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" } }));

    async function whoami() {
      if (me) return me;
      const r = await api("/user");
      if (!r.ok) throw err(r.status === 401 ? 401 : r.status, "GitHub sign-in failed (" + r.status + ")");
      const u = await r.json();
      // GitHub answers 404 for a repo the token cannot see, which read() would take for empty files
      const rr = await api("");
      if (!rr.ok) throw err(403, "Signed in as " + u.login + ", but this token cannot read " + repo
        + " (" + rr.status + "). The token needs this repo selected, and an org owner must approve it.");
      return (me = { login: u.login, name: u.name || u.login });
    }
    async function json(path, opts) {
      const r = await api(path, opts);
      if (!r.ok) throw err(r.status, (opts && opts.method || "GET") + " " + path.split("?")[0] + " failed (" + r.status + ")");
      return r.json();
    }
    async function read(file, dflt, ref = branch) {
      const r = await api("/contents/" + file + "?ref=" + ref);
      if (r.status === 404) return { data: dflt, sha: null };
      if (!r.ok) throw err(r.status, "read " + file + " failed (" + r.status + ")");
      const j = await r.json();
      // files over 1 MB come back without inline content
      const text = j.content ? b64dec(j.content) : b64dec((await json("/git/blobs/" + j.sha)).content);
      return { data: JSON.parse(text), sha: j.sha };
    }
    // One commit for any number of files: read each at the branch head, mutate, write one
    // tree and commit, then fast-forward the branch. GitHub's one-file PUT returns 500/502
    // on back-to-back commits, and a save used to make two or three of them.
    // specs: [{file, dflt, mutate}]; mutate returns undefined for "no change" and must be
    // safe to re-run: a rival commit (ref update refused) or a 5xx re-reads and redoes it.
    async function commit(specs, message) {
      let last;
      for (let i = 0; i < 8; i++) {
        try {
          const head = (await json("/git/ref/heads/" + branch)).object.sha;
          const out = [], tree = [];
          for (const s of specs) {
            const { data, sha } = await read(s.file, s.dflt, head);
            const m = s.mutate(data);
            out.push({ data: m === undefined ? data : m, sha });
            if (m !== undefined) tree.push({ path: s.file, mode: "100644", type: "blob", content: JSON.stringify(m, null, 1) });
          }
          if (!tree.length) return out;
          const base = (await json("/git/commits/" + head)).tree.sha;
          const t = await json("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: base, tree }) });
          const c = await json("/git/commits", { method: "POST", body: JSON.stringify({ message, tree: t.sha, parents: [head] }) });
          await json("/git/refs/heads/" + branch, { method: "PATCH", body: JSON.stringify({ sha: c.sha }) });
          out.forEach((o, k) => { const e = (t.tree || []).find(x => x.path === specs[k].file); if (e) o.sha = e.sha; });
          return out;
        } catch (e) {
          // 409/422: someone committed first. 5xx, timeout, network drop: GitHub hiccup. All retried.
          if (!(e.status === 409 || e.status === 422 || e.status >= 500 || e.name === "TimeoutError" || e.name === "TypeError")) throw e;
          last = e;
        }
        await new Promise(res => setTimeout(res, 300 * (i + 1)));
      }
      throw err(503, "GitHub kept refusing the save (" + (last && last.message) + "); try again");
    }
    const update = async (file, dflt, mutate, message) => (await commit([{ file, dflt, mutate }], message))[0];

    const ownerOf = id => owners[id] || null;
    async function refreshOwners() { return (owners = (await read("owners.json", {})).data); }
    // Take the lead: it stays mine until someone else takes it. Logged on the lead.
    async function takeOwnership(id) {
      await whoami();
      const ts = stamp(now());
      const [r] = await commit([{ file: "owners.json", dflt: {}, mutate: d => {
        if (d[id] && d[id].by === me.login) return undefined;
        d[id] = { by: me.login, name: me.name, since: ts }; return d;
      } }, commentSpec({ key: id, author: me.name, via: "ui", text: "ownership → " + me.name, ts })], "own " + id);
      owners = r.data;
      return owners[id];
    }
    async function ensureOwner(id) {
      await whoami(); await refreshOwners();
      const o = owners[id];
      if (!o || o.by !== me.login) throw err(423, (o ? "Owned by " + o.name + ". " : "") + "Take ownership to edit this lead.");
    }
    const commentSpec = entry => ({ file: "comments.json", dflt: [], mutate: d => {
      if (d.some(c => c.ts === entry.ts && c.key === entry.key && c.text === entry.text)) return undefined;   // landed already
      d.push(entry); return d; } });
    const appendComment = async entry => (await commit([commentSpec(entry)], "comment: " + entry.key))[0].data;

    // The request handler: returns {status, body} for the board's paths, null for anything else.
    async function handle(path, opts = {}) {
      const method = (opts.method || "GET").toUpperCase();
      try {
        if (method === "GET" && FILES[path]) { const [f, d] = FILES[path]; return { status: 200, body: (await read(f, d)).data }; }
        if (method !== "POST") return null;
        if (SERVER_ONLY.includes(path))
          return { status: 501, body: { error: "not available on the hosted board", answer: "The assistant runs only with the local server (python3 crm.py)." } };
        const body = JSON.parse(opts.body || "{}");
        await whoami();
        const ts = stamp(now());
        if (ENTITY[path]) {
          const [file, allowed] = ENTITY[path], id = String(body.id || "").trim();
          if (!id) return { status: 400, body: { error: "bad request" } };
          let camps, orgIds;
          if (path === "/lead") {
            if (!(await read("leads.json", [])).data.some(l => l.id === id)) throw err(404, "unknown id");
            await ensureOwner(id);
            camps = (await read("campaigns.json", [])).data;
            orgIds = new Set((await read("organizations.json", [])).data.map(o => o.id));
          }
          const specs = [{ file, dflt: [], mutate: d => {
            const it = applyDelta(d, body, allowed);
            if (path === "/lead") { const e = validateLead(it, orgIds, camps); if (e.length) throw err(400, id + ": " + e.join("; ")); }
            return d;
          } }];
          if (path === "/lead") specs.push(commentSpec({ key: id, author: me.name, via: "ui", text: deltaText(body), ts }));
          return { status: 200, body: (await commit(specs, path.slice(1) + ": " + id + " (ui)"))[0].data };
        }
        if (path === "/comment") {
          const key = String(body.key || "").trim(), text = String(body.text || "").trim();
          if (!key || !text) return { status: 400, body: { error: "bad request" } };
          const entry = { key: key.slice(0, 200), author: (String(body.author || "").trim() || me.name).slice(0, 60), via: "ui", text: text.slice(0, 2000), ts };
          if (["email", "linkedin", "phone"].includes(body.channel) && ["sent", "received"].includes(body.direction)) { entry.channel = body.channel; entry.direction = body.direction; }
          return { status: 200, body: await appendComment(entry) };
        }
        return null;
      } catch (e) {
        return { status: e.status || 500, body: { error: e.message } };
      }
    }

    return { handle, whoami, takeOwnership, refreshOwners, ownerOf, get owners() { return owners; }, get me() { return me; } };
  }

  root.GHBackend = { create, applyDelta, validateLead, deltaText, b64enc, b64dec };
  if (typeof module !== "undefined") module.exports = root.GHBackend;

  // ---------------- browser glue ----------------
  if (typeof window === "undefined") return;
  const me_ = document.currentScript;
  const REPO = (me_ && me_.dataset.repo || "").trim();
  const BUILD = (me_ && new URL(me_.src).searchParams.get("v")) || "local";
  const on = !!REPO && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) || new URLSearchParams(location.search).has("gh");
  if (!on) return;
  const tokenOf = () => { try { return localStorage.getItem("ghToken") || ""; } catch (e) { return ""; } };
  const realFetch = window.fetch.bind(window);
  const gh = create({ repo: REPO, token: tokenOf(), fetchImpl: realFetch });
  let taking = null;        // leadId while a take is in flight

  window.fetch = async function (url, opts) {
    const u = typeof url === "string" ? url : url.url;
    if (u.startsWith("/")) {
      if (!tokenOf()) return new Response(JSON.stringify({ error: "not signed in" }), { status: 401 });
      const r = await gh.handle(u.split("?")[0], opts);
      if (r) return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
    }
    return realFetch(url, opts);
  };

  window.GH = {
    signedIn: () => !!tokenOf(),
    get login() { return gh.me ? gh.me.login : null; },
    showSignIn(msg) {
      document.getElementById("banner").innerHTML = '<div class="banner"><b>Sign in with GitHub.</b> '
        + (msg ? '<span class="err">' + msg + '</span> ' : '')
        + 'Paste a fine-grained token for <b>' + REPO + '</b> with <i>Contents: Read and write</i>. '
        + '<a class="link" href="https://github.com/settings/personal-access-tokens/new" target="_blank">Create one ↗</a><br>'
        + '<input id="ghtok" type="password" autocomplete="off" placeholder="github_pat_…" style="width:60%;margin-top:6px"> '
        + '<button class="btn" onclick="GH.saveToken()">Sign in</button>'
        + '<div class="muted">The token stays in this browser only.</div></div>';
    },
    saveToken() {
      const v = (document.getElementById("ghtok").value || "").trim();
      if (!v) return;
      try { localStorage.setItem("ghToken", v); } catch (e) {}
      location.reload();
    },
    owns(id) { const o = gh.ownerOf(id); return !!(o && gh.me && o.by === gh.me.login); },
    signOut() { try { localStorage.removeItem("ghToken"); } catch (e) {} location.reload(); },
    async take(id) {
      taking = id; render();
      try { await gh.takeOwnership(id); } catch (e) { alert("Could not take ownership: " + e.message); }
      taking = null; load();
    },
  };

  function openId() { return window.__tab === "people" && window.__personId || null; }

  // Ownership tag at the top of the card. Read-only unless I own it; the Log stays open.
  function guardCard(id) {
    const card = document.querySelector("#view .card");
    if (!card) return;
    const o = gh.ownerOf(id), mine = !!(o && gh.me && o.by === gh.me.login);
    const who = o ? (mine ? "you" : "<b>" + o.name + "</b>") : "nobody";
    const btn = mine ? "" : taking === id ? ' <span class="muted">Taking ownership…</span>'
      : ' <button class="btn" id="gh-take" onclick="GH.take(\'' + id.replace(/'/g, "\\'") + '\')">Take ownership</button>';
    card.insertAdjacentHTML("afterbegin", '<div class="gh-lockbar ' + (mine ? "mine" : "theirs") + '">👤 Owner: ' + who
      + (o ? ' <span class="muted">since ' + new Date(o.since).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + '</span>' : '') + btn + '</div>');
    if (mine) return;
    document.querySelectorAll("#view input, #view select, #view textarea, #view button").forEach(el => {
      if (["noteinput", "notekind", "gh-take"].includes(el.id) || /addNote\(/.test(el.getAttribute("onclick") || "")) return;
      el.disabled = true;
    });
  }

  // Owner column on every lead row (agenda, campaigns), just left of the due date.
  function ownerColumn() {
    document.querySelectorAll(".row").forEach(row => {
      const a = row.querySelector('[onclick^="openPerson("]'), m = a && /openPerson\('([^']+)'/.exec(a.getAttribute("onclick"));
      if (!m || row.children.length < 2 || row.querySelector(".gh-owner")) return;
      const o = gh.ownerOf(m[1]), right = row.lastElementChild;
      const who = o ? (gh.me && o.by === gh.me.login ? "you" : o.name) : "N/A";
      right.insertAdjacentHTML("beforebegin", '<div class="meta gh-owner' + (o ? "" : " none") + '" title="Owner">👤 ' + who + '</div>');
    });
  }

  function afterRender() {
    if (!tokenOf()) return;
    const id = openId();
    if (id) guardCard(id);
  }

  // Pick up someone else taking the open card.
  async function tick() {
    if (!tokenOf() || taking) return;
    const before = JSON.stringify(gh.owners);
    try { await gh.refreshOwners(); } catch (e) { return; }
    if (JSON.stringify(gh.owners) !== before) render();
  }

  document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = ".gh-lockbar{font-size:13px;padding:6px 10px;border-radius:6px;margin-bottom:10px}"
      + ".gh-lockbar.mine{background:#eef6ee;color:#2d6a2d}.gh-lockbar.theirs{background:#fdf1e6;color:#8a4b0f}"
      + ".row>.gh-owner{margin-left:auto;width:110px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.row>.gh-owner.none{opacity:.6}"
      + ".row>.gh-owner+div{min-width:150px;text-align:right}";
    document.head.appendChild(style);
    const orig = window.render;
    window.render = function () { orig.apply(this, arguments); afterRender(); };
    // renderToday() is also called straight from the search box and campaign filter, so the
    // owner column follows the view's content rather than render().
    const view = document.getElementById("view");
    if (view && tokenOf()) new MutationObserver(ownerColumn).observe(view, { childList: true, subtree: true });
    if (tokenOf()) gh.whoami().then(u => {
      const c = document.getElementById("counts");
      if (c) c.insertAdjacentHTML("afterend", '<div class="muted">GitHub: ' + u.name + ' · build ' + BUILD + ' · <a class="link" onclick="GH.signOut()">sign out</a></div>');
    }).catch(e => GH.showSignIn(e.message));
    gh.refreshOwners().then(() => render()).catch(() => {});
    setInterval(tick, 15000);
  });
})(typeof window !== "undefined" ? window : globalThis);
