// app-logic.js — pure, DOM-free helpers for bbCRM.html. Loaded by the page (<script>)
// and by Node tests (require). No fetch, no DOM, no globals beyond the export shim.
(function (root) {
  function buildModel(campaigns, orgs, leads, trail) {
    const campaignsById = {}, orgsById = {}, leadsById = {};
    const leadsByOrg = {}, leadsByCampaign = {};
    campaigns.forEach(c => campaignsById[c.id] = c);
    orgs.forEach(o => orgsById[o.id] = o);
    leads.forEach(l => {
      leadsById[l.id] = l;
      (leadsByOrg[l.orgId] = leadsByOrg[l.orgId] || []).push(l);
      (leadsByCampaign[l.campaignId] = leadsByCampaign[l.campaignId] || []).push(l);
    });
    return { campaignsById, orgsById, leadsById, leadsByOrg, leadsByCampaign,
             trailByLead: trail || {} };
  }

  function stateKind(campaign, stateKey) {
    if (!campaign) return "unknown";
    const s = (campaign.states || []).find(s => s.key === stateKey);
    return s ? s.kind : "unknown";
  }

  function orgRollup(org, leadsByOrg, campaignsById) {
    const ls = leadsByOrg[org.id] || [];
    const counts = { active: 0, won: 0, lost: 0 };
    ls.forEach(l => {
      const k = stateKind(campaignsById[l.campaignId], l.state);
      if (counts[k] !== undefined) counts[k]++;
    });
    return {
      alive: ls.some(l => stateKind(campaignsById[l.campaignId], l.state) !== "lost"),
      counts, leadCount: ls.length
    };
  }

  // Bare date check: followUpDate present and due. The Today view pairs this with an
  // active-kind check so lost/won rows don't resurface.
  function leadDue(lead, today) {
    today = today || new Date();
    if (!lead.followUpDate) return false;
    return new Date(lead.followUpDate) <= today;
  }

  function campaignFunnel(campaign, leads) {
    const byKind = { active: 0, won: 0, lost: 0 }, byState = {};
    leads.forEach(l => {
      const k = stateKind(campaign, l.state);
      if (byKind[k] !== undefined) byKind[k]++;
      byState[l.state] = (byState[l.state] || 0) + 1;
    });
    const total = leads.length;
    return { total, byKind, byState, pctWon: total ? Math.round(100 * byKind.won / total) : 0 };
  }

  // A bot flag (needsAction) is stale once the user has acted on the lead after the
  // inbound that raised it: any non-bot Log entry newer than `since` counts as acting.
  function actedSince(comments, leadId, since) {
    return (comments || []).some(x => x.key === leadId && x.via !== "bot" && String(x.ts || "") > String(since || ""));
  }

  // The state a Won/Drop click lands on: the campaign's existing won/lost state, or — when
  // the campaign never defined one — a new state to add first, with a key not already in use.
  function closeState(campaign, kind, currentKey) {
    const states = (campaign && campaign.states) || [];
    // Already closed this way (e.g. "published" is won-kind): keep the state, never fall back to
    // another won/lost state further up the list — that silently moved a lead backwards.
    const cur = states.find(s => s.key === currentKey);
    if (cur && cur.kind === kind) return { state: cur, isNew: false, already: true };
    // prefer the canonical key so adding a second won-state ("referred") never hijacks the Won button
    const prefer = kind === "won" ? ["won"] : ["lost", "passed"];
    const found = prefer.map(k => states.find(s => s.kind === kind && s.key === k)).find(Boolean)
               || states.find(s => s.kind === kind);
    if (found) return { state: found, isNew: false };
    let key = kind === "won" ? "won" : "passed", label = kind === "won" ? "Won" : "Passed";
    while (states.some(s => s.key === key)) key += "-closed";
    return { state: { key, label, kind }, isNew: true };
  }

  // Upcoming calendar meetings (bot-owned, lead-matched). Future only, soonest first.
  function upcomingMeetings(meetings, now) {
    // Real dates, not strings: "19:45:00+03:00" sorts after "16:07:22Z" as text, so a
    // finished meeting stayed "upcoming" all evening.
    const t = now || new Date();
    return (meetings || []).filter(m => new Date(m.end || m.start) >= t)
      .slice().sort((a, b) => String(a.start).localeCompare(String(b.start)));
  }
  function nextMeeting(meetings, leadId, now) {
    return upcomingMeetings(meetings, now).find(m => m.leadId === leadId) || null;
  }
  // Urgency rank for a lead list, lowest first: bot flag, you owe, overdue, due today,
  // dated ahead, undated active, won, lost. `flag` is the caller's bot-flag verdict.
  function leadUrgency(lead, kind, flag, today) {
    const t = (today || new Date()).toISOString().slice(0, 10);
    if (flag) return 0;
    if (lead.waiting === "me") return 1;
    if (kind === "active") {
      if (!lead.followUpDate) return 5;
      return lead.followUpDate < t ? 2 : lead.followUpDate === t ? 3 : 4;
    }
    return kind === "won" ? 6 : 7;
  }

  // The CRM is behind the calendar when the lead's followUpDate is not the meeting's date —
  // the reminder would fire on the wrong day, or not at all. Catches reschedules. Drives "check".
  function meetingMismatch(lead, meeting) {
    if (!lead || !meeting) return false;
    return (lead.followUpDate || null) !== String(meeting.start).slice(0, 10);
  }

  // Funnel by furthest stage reached: 0 reached, 1 contacted, 2 engaged, 3 won. Evidence beats
  // labels: a received message (trail, or the bot's lastInbound) makes a lead engaged whatever
  // its state says. A campaign whose leads all enter mid-funnel (imported from replies) sets
  // entryStage on the campaign. A lost lead counts in every stage it reached, and drops at the last.
  const STAGES = ["reached", "contacted", "engaged", "won"];
  const ENGAGED = new Set(["replied", "phoned", "scheduled", "published", "referred", "won", "declined"]);
  function leadStage(campaign, lead, trail, observations) {
    const tr = (trail && trail[lead.id]) || [];
    const ob = observations && observations[lead.id];
    if (stateKind(campaign, lead.state) === "won") return 3;
    const floor = Math.max(0, STAGES.indexOf((campaign && campaign.entryStage) || "reached"));
    const replied = tr.some(e => e.direction === "received") || !!(ob && ob.lastInbound);
    if (replied || ENGAGED.has(lead.state)) return Math.max(2, floor);
    if (lead.state !== "prospect" || tr.length) return Math.max(1, floor);
    return floor;
  }
  function funnelStages(campaign, leads, trail, observations) {
    const reached = [0, 0, 0, 0], lostAt = [0, 0, 0, 0];
    leads.forEach(l => {
      const s = leadStage(campaign, l, trail, observations);
      for (let k = 0; k <= s; k++) reached[k]++;
      if (stateKind(campaign, l.state) === "lost") lostAt[s]++;
    });
    return { stages: STAGES, reached, lostAt };
  }

  // Campaign page grouping. "stopped" is set by hand (campaign.status); otherwise a campaign is
  // active while an open lead (active-kind, not nurture) is being worked: it has a follow-up
  // date or waits on the user. A campaign with no leads yet counts as active (just started).
  // Open leads with neither are stale, so their campaign is dormant.
  function campaignStatus(campaign, leads) {
    if (campaign.status === "stopped") return "stopped";
    if (!leads.length) return "active";
    return leads.some(l => l.state !== "nurture" && stateKind(campaign, l.state) === "active"
      && (l.followUpDate || l.waiting === "me")) ? "active" : "dormant";
  }

  // Last touch on a lead: newest trail event, else the bot's lastInbound. null when neither.
  function lastAction(trail, ob) {
    let best = null;
    (trail || []).forEach(e => { if (e.date && (!best || String(e.date) > String(best.date))) best = { date: e.date, direction: e.direction }; });
    if (ob && ob.lastInbound && (!best || String(ob.lastInbound) > String(best.date))) best = { date: ob.lastInbound, direction: "received" };
    return best;
  }

  // Trail + the email/LinkedIn messages logged in comments.json, as one per-lead event list.
  // A bot line duplicating a trail entry (same link + direction) is dropped.
  // Bot entries carry `channel` but no `direction`; its phrasing gives it ("Emailed them…" = sent,
  // "They replied…" = received). Older hand-logged "LinkedIn DM sent …" notes count too.
  const SENT_RE = /^(emailed|sent|messaged|you (sent|emailed|messaged)|linkedin (dm|message) sent)\b/i;
  function commsTrail(trail, comments) {
    const out = {};
    Object.keys(trail || {}).forEach(k => out[k] = trail[k].map(e =>
      Object.assign({ channel: "email", link: e.gmailLink || null }, e)));
    (comments || []).forEach(x => {
      const text = String(x.text || "").trim();
      const channel = x.channel || (/^linkedin (dm|message) sent\b/i.test(text) ? "linkedin" : null);
      if (channel !== "email" && channel !== "linkedin") return;
      const direction = x.direction || (SENT_RE.test(text) ? "sent" : "received");
      // the same message already in trail.json (same link + direction) counts once
      if ((trail && trail[x.key] || []).some(e => x.link && e.gmailLink === x.link && e.direction === direction)) return;
      (out[x.key] = out[x.key] || []).push({ date: x.ts, direction, channel, summary: text, link: x.link || null });
    });
    return out;
  }

  const api = { buildModel, commsTrail, stateKind, orgRollup, leadDue, campaignFunnel, funnelStages, campaignStatus, actedSince, closeState,
                upcomingMeetings, nextMeeting, meetingMismatch, leadUrgency, lastAction };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AppLogic = api;
})(typeof window !== "undefined" ? window : globalThis);
