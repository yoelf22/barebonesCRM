#!/usr/bin/env python3
"""
Barebones CRM server.

Serves the board at http://localhost:8787/bbCRM.html and persists every edit to the
JSON files in this folder, committing each write to git.

Reads:
  GET /campaigns /organizations /leads /followups /comments
      (/leads serves followUpDate = last send + 10 days when newer than the user's choice; see with_auto_followups)
      /trail /observations /unmatched          -> the matching JSON file

Writes (each one: pull -> apply -> commit -> push, serialized by a global lock):
  POST /lead /org /campaign {id, <field>}      -> single-field delta, validated by model.py
  POST /comment  {key, text[, author]}         -> append a dated log entry
  POST /followup {key, followUpDate}           -> set/clear a follow-up date
                 {key, closed: true}           -> close the item (off the board)
                 {key, reopen: true}           -> undo a close
  POST /import   {campaignId, rows[, campaignName, defaultState, dismissLinks]}
                                               -> create leads (+ orgs, + campaign if new) from CSV rows;
                                                  dismissLinks drops promoted inbox/unmatched entries
  POST /dismiss  {links}                       -> drop inbox/unmatched entries without promoting
  POST /ask      {question, history, leadId}   -> read-only LLM answer; needs ANTHROPIC_API_KEY
                                                  or OPENAI_API_KEY in the env

Single user, localhost only, no auth. Without a git remote, writes still commit locally.

Run:  python3 crm.py     (Ctrl-C to stop; CRM_PORT=8791 to use another port)
"""
import http.server, json, os, subprocess, sys, threading, time
from urllib.parse import urlparse
import model

ROOT = os.path.dirname(os.path.abspath(__file__))
COMMENTS = os.path.join(ROOT, "comments.json")
FOLLOWUPS = os.path.join(ROOT, "followups.json")
PORT = int(os.environ.get("CRM_PORT", 8787))   # override to run a second copy side by side
LOCK = threading.Lock()


def load():
    try:
        with open(COMMENTS, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return []


def load_followups():
    try:
        with open(FOLLOWUPS, encoding="utf-8") as f:
            d = json.load(f)
            return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def load_json_file(name, default):
    try:
        with open(os.path.join(ROOT, name), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default

AUTO_PUSH_DAYS = 10


def with_auto_followups(leads):
    """Serve followUpDate = last outbound + AUTO_PUSH_DAYS when a logged send is newer than the
    user's last follow-up decision on that lead and the stored date is earlier (or missing).

    The file is not rewritten: leads.json stays human-owned, and a date the user sets after the
    send wins because the decision is then newer than the send. Sends come from the bot's
    Log lines (direction "sent") and trail.json; decisions are the Log lines POST /lead writes
    ("follow-up -> ..." / "follow-up cleared"). Nurture, non-active states and leads with an
    upcoming meeting are left alone. Rows changed this way carry followUpAuto: true.
    Added 2026-11-04: thirteen cards emailed on 29 Oct had been pushed by hand to +5 days.
    """
    import datetime
    sent, decided = {}, {}
    for c in load():
        k, ts = c.get("key"), str(c.get("ts") or "")
        if c.get("direction") == "sent":
            sent[k] = max(sent.get(k, ""), ts)
        elif c.get("via") != "bot" and ("follow-up \u2192" in str(c.get("text") or "")
                                        or "follow-up cleared" in str(c.get("text") or "")):
            decided[k] = max(decided.get(k, ""), ts)
    for k, evs in (load_json_file("trail.json", {}) or {}).items():
        for e in evs or []:
            if e.get("direction") == "sent":
                sent[k] = max(sent.get(k, ""), str(e.get("date") or ""))
    meetings = {m.get("leadId") for m in load_json_file("meetings.json", [])}
    kind = {(c["id"], st.get("key")): st.get("kind")
            for c in load_json_file("campaigns.json", []) for st in (c.get("states") or [])}
    for l in leads:
        k, s = l.get("id"), sent.get(l.get("id"))
        if not s or k in meetings or l.get("state") == "nurture" \
           or kind.get((l.get("campaignId"), l.get("state"))) != "active" \
           or s <= decided.get(k, ""):
            continue
        try:
            target = (datetime.date.fromisoformat(s[:10]) + datetime.timedelta(days=AUTO_PUSH_DAYS)).isoformat()
        except ValueError:
            continue
        if not l.get("followUpDate") or l["followUpDate"] < target:
            l["followUpDate"], l["followUpAuto"] = target, True
    return leads


def git(*args):
    return subprocess.run(["git", "-C", ROOT, *args], capture_output=True, text=True)


def persist(comment):
    """Append one comment, commit comments.json only, and push. Bot-safe."""
    with LOCK:
        git("pull", "--no-edit", "--no-rebase", "-q")      # absorb overnight bot commits
        data = load()
        data.append(comment)
        with open(COMMENTS, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1, ensure_ascii=False)
        git("add", "comments.json")                        # comments.json ONLY, never index.html
        git("-c", "user.name=Barebones CRM", "-c", "user.email=crm@localhost",
            "commit", "-q", "-m", "comment: " + comment["key"])
        if git("push", "-q", "origin", "main").returncode != 0:
            git("pull", "--no-edit", "--no-rebase", "-q")
            git("push", "-q", "origin", "main")
        return data


def persist_followup(key, followUpDate, author, via, closed=False, reopen=False):
    """Set or clear one human-chosen follow-up date, or close the item outright.

    `closed` is the third state: not "due later", but "done, off the board". It lives
    in the same file for the same reason a chosen date does — index.html is rewritten
    by the overnight bot every morning, so a decision stored there would not survive.

    Why a separate file rather than editing index.html's snapshot: the overnight
    digest bot rewrites st/fu inside index.html every morning. Two writers on one
    file is how you lose a decision silently. This file is written only from here,
    read by the page, and the page lets it win over the snapshot — so a date YOU
    chose survives the bot, and the bot never has to know it exists.
    """
    with LOCK:
        git("pull", "--no-edit", "--no-rebase", "-q")      # absorb overnight bot commits
        data = load_followups()
        previous = data.get(key) or {}
        if closed:
            entry = {"closed": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                     "closedBy": author, "setVia": via}
            # A date chosen by hand rides along inside the closed entry, so reopening
            # gives it back. Closing something must not silently eat the decision that
            # put a date on it in the first place.
            for carried in ("followUpDate", "setBy", "setAt"):
                if previous.get(carried):
                    entry[carried] = previous[carried]
            data[key] = entry
            message = "closed: %s" % key
        elif reopen:
            if previous.get("followUpDate"):
                # Give back exactly what closing took, including who chose the date and
                # when — a reopen that relabels the user's decision as the reopener's is a
                # quiet rewrite of the record.
                data[key] = {"followUpDate": previous["followUpDate"],
                             "setBy": previous.get("setBy", author),
                             "setVia": previous.get("setVia", via),
                             "setAt": previous.get("setAt", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))}
            else:
                data.pop(key, None)
            message = "reopened: %s" % key
        elif followUpDate:
            data[key] = {"followUpDate": followUpDate, "setBy": author, "setVia": via,
                         "setAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
            message = "follow-up: %s -> %s" % (key, followUpDate)
        else:
            data.pop(key, None)
            message = "follow-up: %s cleared" % key
        with open(FOLLOWUPS, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1, ensure_ascii=False, sort_keys=True)
        git("add", "followups.json")                       # followups.json ONLY, never index.html
        git("-c", "user.name=Barebones CRM", "-c", "user.email=crm@localhost",
            "commit", "-q", "-m", message)
        if git("push", "-q", "origin", "main").returncode != 0:
            git("pull", "--no-edit", "--no-rebase", "-q")
            git("push", "-q", "origin", "main")
        return data


ENTITY = {
  "/lead":     ("leads.json",         {"state","followUpDate","waiting","notes",
                                        "facts","strength","emails","handles","role","referredBy",
                                        "noFollowUp"}),
  "/org":      ("organizations.json", {"name","sector","region","url","campaignId"}),
  "/campaign": ("campaigns.json",     {"name","icp","goal","states","window",
                                        "targetType","notes"}),
}


def _delta_text(delta):
    """One Log line for a human lead edit: 'state → passed', 'follow-up → 2026-09-15'."""
    names = {"state": "state", "followUpDate": "follow-up", "waiting": "waiting"}
    parts = []
    for k, v in delta.items():
        if k == "id":
            continue
        if k == "noFollowUp":
            parts.append("no follow-up" if v else "follow-up resumed")
        elif k in names:
            parts.append("%s cleared" % names[k] if v in (None, "") else "%s → %s" % (names[k], v))
        else:
            parts.append("%s updated" % k)
    return " · ".join(parts)


def persist_entity(fname, delta, allowed, message, log=None):
    """Delta write for leads/orgs/campaigns: pull -> apply -> commit -> push.

    Mirrors persist()/persist_followup() above: same pull-before-write, same
    push-then-retry-on-conflict. model.apply_delta raises KeyError on an
    unknown id, which do_POST turns into a 404.

    `log=(author, via)` — for lead edits, also append a Log line to comments.json in
    the same commit. A human edit is how the user "acts" on a lead, and the Today view
    drops a bot flag only once a non-bot Log entry postdates it; without this line,
    pressing Drop on a lead that is already dropped changed nothing visible.
    """
    with LOCK:
        git("pull", "--no-edit", "--no-rebase", "-q")
        items = load_json_file(fname, [])
        model.apply_delta(items, delta, allowed)   # raises KeyError on unknown id
        if fname == "leads.json":
            # Same check /import runs on the whole model: a bad value written here would
            # otherwise surface later as an /import failure naming this lead.
            camps = load_json_file("campaigns.json", [])
            orgs = {o["id"] for o in load_json_file("organizations.json", [])}
            cst = {c["id"]: {st["key"] for st in c["states"]} for c in camps}
            lead = next(l for l in items if l.get("id") == delta["id"])
            errs = model.validate_lead(lead, orgs, cst)
            if errs:
                raise ValueError("%s: %s" % (delta["id"], "; ".join(errs)))
        model.save(os.path.join(ROOT, fname), items)
        git("add", fname)
        if log and fname == "leads.json":
            comments = load_json_file("comments.json", [])
            comments.append({"key": delta["id"], "author": log[0], "via": log[1],
                             "text": _delta_text(delta),
                             "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
            with open(os.path.join(ROOT, "comments.json"), "w", encoding="utf-8") as f:
                json.dump(comments, f, indent=1, ensure_ascii=False)
            git("add", "comments.json")
        git("-c", "user.name=Barebones CRM", "-c", "user.email=crm@localhost",
            "commit", "-q", "-m", message)
        if git("push", "-q", "origin", "main").returncode != 0:
            git("pull", "--no-edit", "--no-rebase", "-q"); git("push", "-q", "origin", "main")
        return items


def _slug(s):
    import re
    return re.sub(r"[^a-z0-9]+", "-", str(s).lower()).strip("-")[:60] or "x"


DEFAULT_STATES = [{"key": "prospect", "label": "Prospect", "kind": "active"},
                  {"key": "contacted", "label": "Contacted", "kind": "active"},
                  {"key": "phoned", "label": "Phoned", "kind": "active"},
                  {"key": "replied", "label": "Replied", "kind": "active"},
                  {"key": "won", "label": "Won", "kind": "won"},
                  {"key": "lost", "label": "Lost", "kind": "lost"}]


UNMATCHED = os.path.join(ROOT, "inbox", "unmatched.json")


def _drop_unmatched(links):
    """Remove inbox/unmatched.json entries whose link is in `links`. Returns True if
    the file changed. Caller holds LOCK and does the git add/commit."""
    if not links:
        return False
    items = load_json_file("inbox/unmatched.json", [])
    kept = [u for u in items if u.get("link") not in links]
    if len(kept) == len(items):
        return False
    model.save(UNMATCHED, kept)
    return True


def persist_dismiss(links):
    """Drop unmatched entries the human chose not to promote."""
    with LOCK:
        git("pull", "--no-edit", "--no-rebase", "-q")
        if _drop_unmatched(set(links)):
            git("add", "inbox/unmatched.json")
            git("-c", "user.name=Barebones CRM", "-c", "user.email=crm@localhost",
                "commit", "-q", "-m", "dismiss: %d unmatched" % len(links))
            if git("push", "-q", "origin", "main").returncode != 0:
                git("pull", "--no-edit", "--no-rebase", "-q"); git("push", "-q", "origin", "main")
        return load_json_file("inbox/unmatched.json", [])


def persist_meeting(cal_id, action):
    """The user's response to a bot-flagged calendar change on one meeting. The bot NEVER
    silently removes or moves a row — it flags status "missing" (deleted) or "moved"
    (rescheduled, with newStart/newEnd); the user resolves it here.
      action "dismiss" -> remove the row (a deleted event, or one the user no longer wants).
      action "ack"     -> accept a move: adopt newStart/newEnd as start/end and clear the flag.
    meetings.json is otherwise bot-owned; this is the one UI write to it."""
    with LOCK:
        git("pull", "--no-edit", "--no-rebase", "-q")
        items = load_json_file("meetings.json", [])
        changed = False
        if action == "dismiss":
            new = [m for m in items if m.get("calId") != cal_id]
            if len(new) != len(items):
                items = new; changed = True
        elif action == "ack":
            for m in items:
                if m.get("calId") == cal_id and m.get("status") == "moved":
                    if m.get("newStart"): m["start"] = m["newStart"]
                    if m.get("newEnd"):   m["end"] = m["newEnd"]
                    for k in ("status", "newStart", "newEnd"):
                        m.pop(k, None)
                    changed = True
        if changed:
            model.save(os.path.join(ROOT, "meetings.json"), items)
            git("add", "meetings.json")
            git("-c", "user.name=Barebones CRM", "-c", "user.email=crm@localhost",
                "commit", "-q", "-m", "meeting: %s %s" % (action, cal_id))
            if git("push", "-q", "origin", "main").returncode != 0:
                git("pull", "--no-edit", "--no-rebase", "-q"); git("push", "-q", "origin", "main")
        return items


def persist_motion(motion):
    """Queue a batch 'motion' the board asks the bot to carry out (e.g. draft OOO follow-ups on
    each lead's thread). The board has no Gmail; the bot consumes motions.json on its run, drafts
    (never sends, BCC Boardy), and marks the motion done. Bot-owned file; this is the UI's request."""
    import uuid
    with LOCK:
        git("pull", "--no-edit", "--no-rebase", "-q")
        items = load_json_file("motions.json", [])
        motion = {"id": uuid.uuid4().hex[:8], "status": "pending",
                  "requestedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **motion}
        items.append(motion)
        model.save(os.path.join(ROOT, "motions.json"), items)
        git("add", "motions.json")
        git("-c", "user.name=Barebones CRM", "-c", "user.email=crm@localhost",
            "commit", "-q", "-m", "motion: %s (%s)" % (motion.get("type"), motion.get("date","")))
        if git("push", "-q", "origin", "main").returncode != 0:
            git("pull", "--no-edit", "--no-rebase", "-q"); git("push", "-q", "origin", "main")
        return items


def persist_import(campaign_id, campaign_name, rows, default_state, dismiss_links=()):
    """Create leads (and their orgs) from imported CSV rows into a campaign, creating
    the campaign itself with default states if it doesn't exist yet (onboarding).

    Rows are dicts already mapped by the browser: {name, email, org, role, notes,
    sector, region, strength, linkedin}. Appends to organizations.json + leads.json (and
    campaigns.json if a campaign was created), dedups ids, validates the whole
    model, then commits + pushes. `dismiss_links`: unmatched entries to drop in the
    same commit (promote-from-unmatched).
    """
    with LOCK:
        git("pull", "--no-edit", "--no-rebase", "-q")
        campaigns = load_json_file("campaigns.json", [])
        camp = next((c for c in campaigns if c.get("id") == campaign_id), None)
        created_campaign = False
        if not camp:
            camp = {"id": campaign_id, "name": (campaign_name or campaign_id),
                    "targetType": "individual", "icp": "", "goal": "Engagement",
                    "states": [dict(s) for s in DEFAULT_STATES], "window": None, "notes": ""}
            campaigns.append(camp); created_campaign = True
        state_keys = {s["key"] for s in camp.get("states", [])}
        state = default_state if default_state in state_keys else (
            next(iter(state_keys)) if state_keys else "prospect")
        orgs = load_json_file("organizations.json", [])
        leads = load_json_file("leads.json", [])
        org_ids = {o["id"] for o in orgs}
        lead_ids = {l["id"] for l in leads}
        pfx = campaign_id + ":"
        added_leads = added_orgs = 0
        for r in rows:
            name = str(r.get("name", "")).strip()
            if not name:
                continue
            org_name = str(r.get("org", "")).strip() or name
            oid = pfx + _slug(org_name)
            if oid not in org_ids:
                orgs.append({"id": oid, "name": org_name,
                             "sector": str(r.get("sector", "")).strip() or "—",
                             "region": (str(r.get("region", "")).strip() or None),
                             "url": (r.get("url") or None), "campaignId": campaign_id})
                org_ids.add(oid); added_orgs += 1
            lid = base = pfx + _slug(name); i = 2
            while lid in lead_ids:
                lid = base + "-" + str(i); i += 1
            emails = [e.strip() for e in str(r.get("email", "")).replace(";", ",").split(",") if e.strip()]
            leads.append({"id": lid, "orgId": oid, "campaignId": campaign_id, "name": name,
                          "emails": emails,
                          "handles": ({"linkedin": str(r["linkedin"]).strip()} if r.get("linkedin") else {}),
                          "role": (str(r.get("role", "")).strip() or None), "state": state,
                          "strength": r.get("strength") if r.get("strength") in ("strong", "medium", "stretch") else "medium",
                          "followUpDate": None, "waiting": "them",
                          "facts": {"paidStatus": "free", "amount": None, "formatRequested": None,
                                    "formatSent": None, "physicalCopyOffered": False},
                          "gmailThreadId": None, "notes": str(r.get("notes", "")).strip()})
            lead_ids.add(lid); added_leads += 1
        # validate the whole model before writing anything
        cids = {c["id"] for c in campaigns}; oids = {o["id"] for o in orgs}
        cst = {c["id"]: {s["key"] for s in c["states"]} for c in campaigns}
        errs = []
        for o in orgs: errs += model.validate_org(o, cids)
        for l in leads: errs += ["%s: %s" % (l.get("id"), e) for e in model.validate_lead(l, oids, cst)]
        if errs:
            raise ValueError("validation failed: " + "; ".join(errs[:5]))
        files = ["organizations.json", "leads.json"]
        model.save(os.path.join(ROOT, "organizations.json"), orgs)
        model.save(os.path.join(ROOT, "leads.json"), leads)
        if created_campaign:
            model.save(os.path.join(ROOT, "campaigns.json"), campaigns)
            files.append("campaigns.json")
        if _drop_unmatched(set(dismiss_links)):
            files.append("inbox/unmatched.json")
        git("add", *files)
        git("-c", "user.name=Barebones CRM", "-c", "user.email=crm@localhost",
            "commit", "-q", "-m", "import: %d leads into %s" % (added_leads, campaign_id))
        if git("push", "-q", "origin", "main").returncode != 0:
            git("pull", "--no-edit", "--no-rebase", "-q"); git("push", "-q", "origin", "main")
        return {"addedLeads": added_leads, "addedOrgs": added_orgs, "state": state,
                "createdCampaign": created_campaign, "campaignId": campaign_id}


def llm_answer(question, history, context):
    """Plain-English Q&A about the CRM. Read-only/advisory. Provider order:
    (1) a local Claude Code CLI (`claude -p`) if installed — uses the user's own logged-in
        session, so NO API key is needed; (2) ANTHROPIC_API_KEY (Claude) or (3) OPENAI_API_KEY
        (ChatGPT) over raw HTTP, keeping zero dependencies. Override the model with CRM_LLM_MODEL
        (and the CLI path with CRM_CLAUDE_BIN).
    """
    import urllib.request, shutil, tempfile
    system = (
        "You are a friendly assistant helping someone learn and operate 'barebonesCRM', a "
        "small file-based CRM. Data model: Campaigns contain Organizations which contain Leads. "
        "Each lead has a state (one of its campaign's states, each tagged active/won/lost), a "
        "followUpDate, and a 'waiting' side (me/them). The user works through a web UI with these "
        "views: Today (leads due or owed), Campaigns (funnels), People (a sortable table + a "
        "per-person detail with controls). Controls: set state, schedule the next touch (+N days), "
        "mark Won or Drop, and add dated Log notes. Explain the logic in plain English and tell the "
        "user which control to click. You are ADVISORY and READ-ONLY: you cannot change data. "
        "Be concise: 2-5 sentences, name specific leads, and skip caveats about the data snapshot. "
        "Here is a snapshot of their current data:\n" + context)
    msgs = (history or [])[-8:] + [{"role": "user", "content": question}]

    # (1) Local Claude Code CLI — the user's installed `claude`, no API key. Run from a temp
    # dir so it does not pick up this repo's CLAUDE.md; the question goes on stdin (no shell
    # injection); --append-system-prompt carries the CRM context.
    claude_bin = os.environ.get("CRM_CLAUDE_BIN") or shutil.which("claude") \
        or (os.path.expanduser("~/.local/bin/claude") if os.path.exists(os.path.expanduser("~/.local/bin/claude")) else None)
    if claude_bin:
        convo = "\n\n".join("%s: %s" % (m["role"], m["content"]) for m in msgs)
        # Default to sonnet: the CLI's own default may be Opus (~10s); sonnet ~halves the wait
        # for an advisory Q&A. Override with CRM_LLM_MODEL.
        mid = os.environ.get("CRM_LLM_MODEL", "sonnet")
        cmd = [claude_bin, "-p", "--model", mid, "--append-system-prompt", system]
        try:
            r = subprocess.run(cmd, input=convo, capture_output=True, text=True,
                               timeout=180, cwd=tempfile.gettempdir())
            if r.returncode == 0 and r.stdout.strip():
                return r.stdout.strip()
        except Exception:
            pass  # fall through to the HTTP providers below

    ank = os.environ.get("ANTHROPIC_API_KEY")
    opk = os.environ.get("OPENAI_API_KEY")
    if ank:
        mid = os.environ.get("CRM_LLM_MODEL", "claude-opus-5")
        body = json.dumps({"model": mid, "max_tokens": 1500, "system": system,
                           "messages": msgs}).encode("utf-8")
        req = urllib.request.Request("https://api.anthropic.com/v1/messages", data=body,
              headers={"content-type": "application/json", "x-api-key": ank,
                       "anthropic-version": "2023-06-01"})
        with urllib.request.urlopen(req, timeout=90) as r:
            d = json.loads(r.read())
        return ("".join(b.get("text", "") for b in d.get("content", []) if b.get("type") == "text").strip()
                or "(the model returned no text)")
    if opk:
        mid = os.environ.get("CRM_LLM_MODEL", "gpt-4o")
        body = json.dumps({"model": mid, "max_tokens": 1500,
                           "messages": [{"role": "system", "content": system}] + msgs}).encode("utf-8")
        req = urllib.request.Request("https://api.openai.com/v1/chat/completions", data=body,
              headers={"content-type": "application/json", "authorization": "Bearer " + opk})
        with urllib.request.urlopen(req, timeout=90) as r:
            d = json.loads(r.read())
        return d["choices"][0]["message"]["content"].strip()
    return ("No assistant available. Install Claude Code (the `claude` CLI) to use your own "
            "logged-in session with no API key, or export ANTHROPIC_API_KEY / OPENAI_API_KEY "
            "before starting crm.py, then reload.")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def end_headers(self):
        # index.html carries the status snapshots and is rewritten every morning by
        # the digest bot (and by hand). Without an explicit header the browser applies
        # heuristic caching and silently serves yesterday's board — a stale CRM that
        # looks current is worse than one that fails loudly.
        self.send_header("Cache-Control", "no-store, must-revalidate")
        super().end_headers()

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _via(self):
        # Provenance. `via` is derived from request headers, not from the payload, so a
        # script cannot claim to be you by passing author:"the user" — the header pair is
        # what decides. Browser fetch() sends a same-origin Referer and a Mozilla UA;
        # curl/agents send neither. Default author follows: UI posts are yours, anything
        # else is Claude. (Entries with no `via` field predate this and are unknown.)
        ua = self.headers.get("User-Agent", "")
        ref = self.headers.get("Referer", "")
        origins = ("http://localhost:%d" % PORT, "http://127.0.0.1:%d" % PORT)
        return "ui" if ref.startswith(origins) and "Mozilla" in ua else "api"

    def _ask_context(self, lead_id=None):
        """A compact snapshot of the model for the assistant to reason over."""
        camps = load_json_file("campaigns.json", [])
        leads = with_auto_followups(load_json_file("leads.json", []))
        orgs = {o["id"]: o for o in load_json_file("organizations.json", [])}
        lines = []
        for c in camps:
            cl = [l for l in leads if l.get("campaignId") == c["id"]]
            by = {}
            for l in cl:
                by[l.get("state")] = by.get(l.get("state"), 0) + 1
            lines.append("- %s (%s): %d leads; by state %s; goal: %s"
                         % (c.get("name"), c.get("id"), len(cl), by, c.get("goal", "")))
        ctx = "Campaigns:\n" + "\n".join(lines) + "\nTotals: %d leads, %d orgs." % (len(leads), len(orgs))

        # What actually needs attention now, so the assistant can name leads instead of
        # deferring to the Today view: overdue, bot-flagged, and waiting-on-me.
        today = time.strftime("%Y-%m-%d", time.gmtime())
        obs = load_json_file("observations.json", {})
        kind = {}
        for c in camps:
            for st in (c.get("states") or []):
                kind[(c["id"], st.get("key"))] = st.get("kind")
        def line(l):
            o = orgs.get(l.get("orgId"), {})
            return "  - %s (%s / %s, waiting %s, due %s)" % (l.get("name"), o.get("name", ""),
                    l.get("state"), l.get("waiting"), l.get("followUpDate") or "—")
        active = [l for l in leads if kind.get((l.get("campaignId"), l.get("state"))) == "active"]
        overdue = [l for l in active if l.get("followUpDate") and l["followUpDate"] < today]
        owed = [l for l in leads if l.get("waiting") == "me"]
        flagged = []
        for l in leads:
            ob = obs.get(l.get("id")) or {}
            if ob.get("needsAction"):
                flagged.append("  - %s — %s" % (l.get("name"), ob.get("reason", "flagged")))
        att = ""
        if overdue: att += "\nOverdue (%d):\n" % len(overdue) + "\n".join(line(l) for l in overdue[:25])
        if owed:    att += "\nWaiting on you (%d):\n" % len(owed) + "\n".join(line(l) for l in owed[:25])
        if flagged: att += "\nBot-flagged (%d):\n" % len(flagged) + "\n".join(flagged[:25])
        if att: ctx += "\n\nNeeds attention now:" + att

        # Coverage of one-off communications (facts.told = {key: {date, kind, ref}}), so
        # "who hasn't heard about X yet" is answerable. Warm = replied or past first contact,
        # not lost; notes are included because holds live there.
        told = {}
        for l in leads:
            for k, v in ((l.get("facts") or {}).get("told") or {}).items():
                told.setdefault(k, []).append(l)
        for k, got in sorted(told.items()):
            got_ids = {l["id"] for l in got}
            warm = [l for l in leads if l["id"] not in got_ids
                    and kind.get((l.get("campaignId"), l.get("state"))) in ("active", "won")
                    and (l.get("state") not in ("prospect", "contacted")
                         or (obs.get(l["id"]) or {}).get("lastInbound"))]
            ctx += "\n\nCommunication %r — told %d:\n" % (k, len(got)) + "\n".join(
                "  - %s (%s, %s %s)" % (l["name"], l["campaignId"], l["facts"]["told"][k].get("date"),
                                        l["facts"]["told"][k].get("kind", "")) for l in got[:60])
            ctx += "\nWarm leads NOT told %r (%d; check notes for holds before suggesting):\n" % (k, len(warm)) + "\n".join(
                line(l) + " notes: " + (l.get("notes") or "")[:120].replace("\n", " ") for l in warm[:100])
        if lead_id:
            l = next((x for x in leads if x.get("id") == lead_id), None)
            if l:
                o = orgs.get(l.get("orgId"), {})
                ctx += ("\n\nFocused lead: %s at %s — campaign %s, state %s, waiting %s, "
                        "followUp %s, notes: %s" % (l.get("name"), o.get("name", ""),
                        l.get("campaignId"), l.get("state"), l.get("waiting"),
                        l.get("followUpDate"), (l.get("notes", "") or "")[:200]))
        return ctx

    def do_GET(self):
        p = urlparse(self.path).path
        if p in ("/", "/app.html"):     # legacy path + bare root -> the board
            self.send_response(302); self.send_header("Location", "/bbCRM.html"); self.end_headers(); return
        if p == "/comments":
            return self._json(load())
        if p == "/followups":
            return self._json(load_followups())
        if p == "/campaigns":
            return self._json(load_json_file("campaigns.json", []))
        if p == "/organizations":
            return self._json(load_json_file("organizations.json", []))
        if p == "/leads":
            return self._json(with_auto_followups(load_json_file("leads.json", [])))
        if p == "/trail":
            return self._json(load_json_file("trail.json", {}))
        if p == "/meetings":
            return self._json(load_json_file("meetings.json", []))
        if p == "/motions":
            return self._json(load_json_file("motions.json", []))
        if p == "/observations":
            return self._json(load_json_file("observations.json", {}))
        if p == "/unmatched":
            return self._json(load_json_file("inbox/unmatched.json", []))
        return super().do_GET()

    def do_POST(self):
        p = urlparse(self.path).path
        if p == "/followup":
            return self._do_followup()
        if p in ENTITY:
            try:
                n = int(self.headers.get("Content-Length", 0))
                delta = json.loads(self.rfile.read(n))
                assert str(delta.get("id", "")).strip()
            except Exception:
                return self._json({"error": "bad request"}, 400)
            fname, allowed = ENTITY[p]
            via = self._via()
            try:
                return self._json(persist_entity(fname, delta, allowed,
                                  f"{p[1:]}: {delta['id']} ({via})",
                                  log=("You" if via == "ui" else "Claude", via)))
            except KeyError:
                return self._json({"error": "unknown id"}, 404)
            except ValueError as e:
                return self._json({"error": str(e)}, 400)
            except Exception as e:
                return self._json({"error": str(e)}, 500)
        if p == "/import":
            try:
                n = int(self.headers.get("Content-Length", 0))
                c = json.loads(self.rfile.read(n))
                cid = str(c.get("campaignId", "")).strip()
                rows = c.get("rows") or []
                assert cid and isinstance(rows, list) and rows
            except Exception:
                return self._json({"error": "bad request"}, 400)
            try:
                return self._json(persist_import(cid, str(c.get("campaignName", "")).strip(),
                                                 rows, str(c.get("defaultState", "")).strip(),
                                                 [str(x) for x in (c.get("dismissLinks") or [])]))
            except ValueError as e:
                return self._json({"error": str(e)}, 400)
            except Exception as e:
                return self._json({"error": str(e)}, 500)
        if p == "/dismiss":
            try:
                n = int(self.headers.get("Content-Length", 0))
                links = json.loads(self.rfile.read(n)).get("links") or []
                assert isinstance(links, list) and links
            except Exception:
                return self._json({"error": "bad request"}, 400)
            return self._json(persist_dismiss([str(x) for x in links]))
        if p == "/meeting":
            try:
                n = int(self.headers.get("Content-Length", 0))
                c = json.loads(self.rfile.read(n))
                cal_id = str(c.get("calId", "")).strip()
                action = c.get("action", "dismiss")
                assert cal_id and action in ("dismiss", "ack")
            except Exception:
                return self._json({"error": "bad request"}, 400)
            return self._json(persist_meeting(cal_id, action))
        if p == "/motion":
            try:
                c = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                mtype = str(c.get("type", "")).strip()
                ids = c.get("leadIds") or []
                assert mtype and isinstance(ids, list) and ids
            except Exception:
                return self._json({"error": "bad request"}, 400)
            return self._json(persist_motion({"type": mtype, "date": c.get("date"), "leadIds": [str(x) for x in ids]}))
        if p == "/ask":
            try:
                n = int(self.headers.get("Content-Length", 0))
                c = json.loads(self.rfile.read(n))
                q = str(c.get("question", "")).strip()
                assert q
            except Exception:
                return self._json({"error": "bad request"}, 400)
            try:
                ctx = self._ask_context(c.get("leadId"))
                return self._json({"answer": llm_answer(q, c.get("history"), ctx)})
            except Exception as e:
                return self._json({"answer": "Assistant error: %s" % e})
        if p != "/comment":
            return self._json({"error": "not found"}, 404)
        try:
            n = int(self.headers.get("Content-Length", 0))
            c = json.loads(self.rfile.read(n))
            assert str(c.get("key", "")).strip() and str(c.get("text", "")).strip()
        except Exception:
            return self._json({"error": "bad request"}, 400)
        via = self._via()
        entry = {
            "key": str(c["key"]).strip()[:200],
            "author": (str(c.get("author") or "").strip() or ("You" if via == "ui" else "Claude"))[:60],
            "via": via,
            "text": str(c["text"]).strip()[:2000],
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        # a logged message (not a note): counts as an email/LinkedIn event in History
        if c.get("channel") in ("email", "linkedin") and c.get("direction") in ("sent", "received"):
            entry["channel"], entry["direction"] = c["channel"], c["direction"]
        try:
            return self._json(persist(entry))
        except Exception as e:
            return self._json({"error": str(e)}, 500)

    def _do_followup(self):
        """POST /followup {key, followUpDate} — "YYYY-MM-DD" to set, "" or null to clear.

        Still accepts the old short name `fu`. Renamed 2026-08-14: the user could not tell
        what `fu` meant, and a field nobody can read is a field nobody can trust.
        """
        try:
            n = int(self.headers.get("Content-Length", 0))
            c = json.loads(self.rfile.read(n))
            key = str(c.get("key", "")).strip()[:200]
            followUpDate = str(c.get("followUpDate") or c.get("fu") or "").strip()[:10]
            closed = bool(c.get("closed"))
            reopen = bool(c.get("reopen"))
            assert key
            # Reject anything that is not a plain calendar date: a malformed value here
            # would render as "Invalid Date" on the board and quietly stop the row from
            # ever coming due again — a silent miss is worse than a rejected click.
            if followUpDate and not closed:
                time.strptime(followUpDate, "%Y-%m-%d")
        except Exception:
            return self._json({"error": "bad request"}, 400)
        via = self._via()
        author = (str(c.get("author") or "").strip() or ("You" if via == "ui" else "Claude"))[:60]
        try:
            return self._json(persist_followup(key, followUpDate, author, via, closed, reopen))
        except Exception as e:
            return self._json({"error": str(e)}, 500)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    os.chdir(ROOT)
    if "--check-followups" in sys.argv:   # self-check: which rows the auto-push changes, and why
        raw = {l["id"]: l.get("followUpDate") for l in load_json_file("leads.json", [])}
        for l in with_auto_followups(load_json_file("leads.json", [])):
            if l.get("followUpAuto"):
                print("%-45s %s -> %s" % (l["id"], raw[l["id"]], l["followUpDate"]))
        raise SystemExit
    print("Barebones CRM: http://localhost:%d/bbCRM.html" % PORT)
    print("Comments save to comments.json and auto-commit+push. Ctrl-C to stop.")
    try:
        http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
    except KeyboardInterrupt:
        print("\nstopped.")
