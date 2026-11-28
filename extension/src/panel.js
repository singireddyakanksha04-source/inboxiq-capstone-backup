// Renders the InboxIQ mailbox list. Pure view: it reads a state object and
// reports clicks back through handlers, so content.js owns all the data.
(function (InboxIQ) {
  // The ink the host decided on. Gmail follows its own theme rather than the
  // system one, so whoever mounts the panel measures the background it sits
  // on and sets this; the system preference is only the last resort.
  InboxIQ.INK = null;
  function ink() {
    if (InboxIQ.INK) return InboxIQ.INK;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "#e8eaed" : "#202124";
  }

  function paint(node, color) {
    node.style.color = color;
    node.style.webkitTextFillColor = color;
    node.style.opacity = "1";
    return node;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function tile(meta) {
    var span = el("span", "iq-tile iq-tone-" + meta.tone);
    span.appendChild(InboxIQ.icon(meta.icon, 13, 2.2));
    return span;
  }

  function navItem(meta, count, on, onClick) {
    var button = el("button", on ? "iq-item on" : "iq-item");
    button.type = "button";
    button.appendChild(tile(meta));
    button.appendChild(paint(el("span", "iq-label", meta.label), ink()));
    if (count > 0) {
      var tone = " iq-tone-" + (meta.tone || "gray");
      var badge = el("span", "iq-count " + (meta.urgent ? "iq-badge" : "iq-pill") + tone);
      badge.appendChild(el("span", "iq-sr", ", "));
      badge.appendChild(document.createTextNode(String(count)));
      button.appendChild(badge);
    }
    button.addEventListener("click", onClick);
    return button;
  }

  // "9 Oct" / "12:42" the way Gmail itself shortens dates.
  function shortDate(ms) {
    if (!ms) return "";
    var d = new Date(ms);
    var today = new Date();
    if (d.toDateString() === today.toDateString()) {
      return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    return d.toLocaleDateString([], { day: "numeric", month: "short" });
  }

  function headButton(icon, label, onClick, busy) {
    var button = el("button", "iq-ghost");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    var svg = InboxIQ.icon(icon, 16, 2);
    if (busy) svg.classList.add("iq-spin");
    button.appendChild(svg);
    button.addEventListener("click", onClick);
    return button;
  }

  function head(state, handlers) {
    var wrap = el("div", "iq-head");
    var logo = el("span", "iq-logo");
    logo.appendChild(InboxIQ.icon("sparkle", 14, 2.2));
    wrap.appendChild(logo);
    var titles = el("div", "iq-titles");
    titles.appendChild(el("span", "iq-title", "InboxIQ"));
    if (state.status) {
      var status = el("span", "iq-status", state.status);
      status.title = state.status;
      titles.appendChild(status);
    }
    wrap.appendChild(titles);
    var refresh = headButton("sync", state.busy ? "Sorting your inbox…" : "Sort the inbox again",
      handlers.onRescan, state.busy);
    refresh.disabled = state.busy || !state.connected;
    wrap.appendChild(refresh);
    if (handlers.onClose) wrap.appendChild(headButton("close", "Close InboxIQ", handlers.onClose));
    return wrap;
  }

  function mailboxView(state, handlers) {
    var frag = document.createDocumentFragment();
    var counts = state.counts || {};
    var ordered = InboxIQ.orderedCounts(counts);
    var urgent = ordered.filter(function (p) { return InboxIQ.categoryMeta(p[0]).urgent; });
    var rest = ordered.filter(function (p) { return !InboxIQ.categoryMeta(p[0]).urgent; });
    var total = Object.values(counts).reduce(function (a, b) { return a + b; }, 0);

    var list = el("nav", "iq-list");
    list.setAttribute("aria-label", "InboxIQ mailboxes");
    if (total > 0) {
      list.appendChild(
        navItem({ label: "All sorted mail", tone: "blue", icon: "inbox" }, total, isOn(state, null),
          function () { handlers.onPick(null); })
      );
    }
    list.appendChild(navItem(NEEDS_META, state.needs_count || 0, isOn(state, InboxIQ.NEEDS_KEY),
      function () { handlers.onPick(InboxIQ.NEEDS_KEY); }));
    if (isOn(state, InboxIQ.NEEDS_KEY)) list.appendChild(needsInline(state, handlers));
    frag.appendChild(list);
    frag.appendChild(agentSection(state, handlers));
    list = el("nav", "iq-list");
    list.setAttribute("aria-label", "InboxIQ mailboxes");
    function add(pair) {
      var meta = InboxIQ.categoryMeta(pair[0]);
      list.appendChild(navItem(meta, pair[1], isOn(state, pair[0]), function () { handlers.onPick(pair[0]); }));
      if (isOn(state, pair[0])) list.appendChild(inlineActions(state, handlers, pair[0], meta.label, "", pair[1], null));
      appendSubs(list, pair[0], state, handlers);
    }
    function sum(pairs) { return pairs.reduce(function (n, p) { return n + p[1]; }, 0); }
    if (urgent.length) list.appendChild(groupHeader("attention", "Needs attention", sum(urgent), state, handlers));
    if (!isCollapsed(state, "attention")) urgent.forEach(add);
    if (rest.length) list.appendChild(groupHeader("mailboxes", "Mailboxes", sum(rest), state, handlers));
    if (!isCollapsed(state, "mailboxes")) rest.forEach(add);
    frag.appendChild(list);
    frag.appendChild(customSection(state, handlers));
    return frag;
  }

  // --- needs reply -------------------------------------------------------------
  //
  // The emails waiting on the person's answer, each with the model's reason.
  // Draft reply opens the email and starts a draft in the reply card.

  InboxIQ.NEEDS_KEY = "needs";
  var NEEDS_META = { label: "Needs reply", tone: "blue", icon: "reply", urgent: true };

  function needsList(state, handlers) {
    var wrap = el("div", "iq-needs");
    if (!state.ai_ready) {
      wrap.appendChild(el("div", "iq-note", "Add your Groq key to find emails that need a reply."));
      wrap.appendChild(actionLink("Add AI key", function () { handlers.onForm("key"); }));
      return wrap;
    }
    if (state.checking) wrap.appendChild(aiBanner(state, "AI is finding emails that need a reply"));
    if (state.needs_note) wrap.appendChild(el("div", "iq-note iq-error", state.needs_note));
    var rows = InboxIQ.viewRows(state, InboxIQ.NEEDS_KEY);
    if (!rows.length && !state.checking) {
      wrap.appendChild(el("div", "iq-note", state.needs_checked
        ? "Nothing is waiting on your answer."
        : "Not checked yet."));
    }
    rows.forEach(function (m) {
      var row = el("div", "iq-need");
      var open = el("button", "iq-msg");
      open.type = "button";
      var from = el("div", "iq-from");
      from.appendChild(paint(el("span", "iq-from-name", m.from_name || "Unknown sender"), ink()));
      from.appendChild(el("span", "iq-date", shortDate(m.date)));
      open.appendChild(from);
      open.appendChild(paint(el("div", "iq-subject", m.subject || "(no subject)"), ink()));
      if (m.needs_reason) open.appendChild(reasonChip(m.needs_reason));
      open.addEventListener("click", function () { handlers.onOpen(m); });
      row.appendChild(open);
      var draft = el("button", "iq-link iq-with-icon iq-need-draft");
      draft.type = "button";
      draft.appendChild(InboxIQ.icon("sparkle", 11, 2.4));
      draft.appendChild(el("span", null, "Draft reply"));
      draft.setAttribute("aria-label", "Draft a reply to " + (m.from_name || "this email"));
      draft.addEventListener("click", function () { handlers.onDraftFor(m); });
      row.appendChild(draft);
      wrap.appendChild(row);
    });
    if (!state.checking) {
      var again = actionLink(state.needs_checked ? "Check again" : "Check with AI", handlers.onNeedsCheck);
      again.disabled = Boolean(state.busy);
      wrap.appendChild(again);
    }
    return wrap;
  }

  // In Gmail the waiting emails show in Gmail's own mail list on the right;
  // under the item sit only what that list cannot show: progress, errors and
  // Check again.
  function needsInline(state, handlers) {
    var wrap = el("div", "iq-needs-inline");
    if (!state.ai_ready) {
      wrap.appendChild(el("div", "iq-hint", "Add your Groq key to find emails that need a reply."));
      wrap.appendChild(actionLink("Add AI key", function () { handlers.onForm("key"); }));
      return wrap;
    }
    if (state.checking) {
      wrap.appendChild(aiBanner(state, "AI is finding emails that need a reply"));
      return wrap;
    }
    if (state.needs_note) wrap.appendChild(el("div", "iq-note iq-error", state.needs_note));
    var count = InboxIQ.viewRows(state, InboxIQ.NEEDS_KEY).length;
    wrap.appendChild(el("div", "iq-hint", !state.needs_checked ? "Not checked yet."
      : count ? "Showing them in Gmail on the right. Open one to draft a reply."
        : "Nothing is waiting on your answer."));
    var again = actionLink(state.needs_checked ? "Check again" : "Check with AI", handlers.onNeedsCheck);
    again.disabled = Boolean(state.busy);
    wrap.appendChild(again);
    return wrap;
  }

  // --- agents ------------------------------------------------------------------
  //
  // One dot per agent: blue while it watches, orange with a count when it has
  // found something new, grey when paused. Picking one shows its finds in
  // Gmail's list on the right; its actions and last log line sit under it.

  InboxIQ.AGENT_PREFIX = "agent:";

  function findAgent(state, key) {
    if (typeof key !== "string" || key.indexOf(InboxIQ.AGENT_PREFIX) !== 0) return null;
    var id = key.slice(InboxIQ.AGENT_PREFIX.length);
    return (state.agents || []).filter(function (a) { return a.id === id; })[0] || null;
  }
  InboxIQ.findAgent = findAgent;

  function agentDot(agent) {
    var tone = agent.paused ? "gray" : agent.unseen ? "orange" : "blue";
    var dot = el("span", "iq-agent-dot iq-tone-" + tone);
    dot.setAttribute("aria-hidden", "true");
    return dot;
  }

  // "just now", "4 min ago", "2 h ago", "3 days ago"
  function ago(ms) {
    if (!ms) return "not yet";
    var min = Math.round((Date.now() - ms) / 60000);
    if (min < 1) return "just now";
    if (min < 60) return min + " min ago";
    if (min < 48 * 60) return Math.round(min / 60) + " h ago";
    return Math.round(min / 1440) + " days ago";
  }

  function agentJob(agent) {
    var job = agent.job || {};
    if (agent.type === "brief") return "Every day at " + (job.time || "08:00");
    var bits = [];
    if (job.about) bits.push(job.about);
    if (job.from) bits.push("from " + job.from);
    if ((job.words || []).length) bits.push("mentions " + job.words.join(", "));
    return bits.join(" \u00b7 ");
  }

  function agentItem(state, handlers, agent) {
    var key = InboxIQ.AGENT_PREFIX + agent.id;
    var on = isOn(state, key) || state.view === key;
    var button = el("button", on ? "iq-item on" : "iq-item");
    button.type = "button";
    var holder = el("span", "iq-tile iq-agent-tile");
    holder.appendChild(agentDot(agent));
    button.appendChild(holder);
    button.appendChild(paint(el("span", "iq-label", agent.name), ink()));
    var count = agent.unseen || (agent.type === "brief" ? 0 : agent.found.length);
    if (count) {
      var badge = el("span", "iq-count " + (agent.unseen ? "iq-badge iq-tone-orange" : "iq-pill iq-tone-gray"));
      badge.appendChild(el("span", "iq-sr", agent.unseen ? ", new: " : ", found: "));
      badge.appendChild(document.createTextNode(String(count)));
      button.appendChild(badge);
    }
    button.title = agentJob(agent);
    button.addEventListener("click", function () { handlers.onPickAgent(agent); });
    return button;
  }

  // The brief's sections as one list for Gmail's view: waiting on a reply
  // first, then bills and security, people, and other agents' finds.
  InboxIQ.briefRows = function (agent) {
    var parts = (agent.brief && agent.brief.parts) || {};
    var seen = {};
    var rows = [];
    ["reply", "urgent", "people", "found"].forEach(function (k) {
      ((parts[k] || {}).items || []).forEach(function (m) {
        if (seen[m.id]) return;
        seen[m.id] = true;
        rows.push(m);
      });
    });
    return rows;
  };

  function briefDetails(state, handlers, agent) {
    var wrap = el("div", "iq-agent-info");
    wrap.appendChild(el("div", "iq-hint", agentJob(agent) + (agent.paused ? " (paused)." : ".")));
    var brief = agent.brief;
    if (brief) {
      var box = el("div", "iq-brief");
      box.appendChild(el("div", "iq-brief-when", (brief.day === todayKey() ? "Today, " : "") +
        new Date(brief.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })));
      if (brief.text) box.appendChild(paint(el("div", "iq-brief-text", brief.text), ink()));
      box.appendChild(el("div", "iq-brief-head", brief.headline));
      wrap.appendChild(box);
    } else {
      wrap.appendChild(el("div", "iq-hint", "No brief yet."));
    }
    var row = el("div", "iq-agent-actions");
    var make = actionLink(state.agentsRunning ? "Making\u2026" : "Make brief now", function () { handlers.onMakeBrief(agent.id); });
    make.disabled = Boolean(state.agentsRunning || state.busy);
    row.appendChild(make);
    row.appendChild(actionLink(agent.paused ? "Resume" : "Pause", function () { handlers.onPauseAgent(agent.id, !agent.paused); }));
    row.appendChild(actionLink("Delete", function () { handlers.onRemoveAgent(agent.id); }, "iq-delete"));
    wrap.appendChild(row);
    return wrap;
  }

  function todayKey() {
    var d = new Date();
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  }

  function agentDetails(state, handlers, agent) {
    if (agent.type === "brief") return briefDetails(state, handlers, agent);
    var wrap = el("div", "iq-agent-info");
    wrap.appendChild(el("div", "iq-hint", agentJob(agent)));
    var status = agent.paused ? "Paused." : "Checks every 15 minutes. Last check " + ago(agent.last_run) + ".";
    wrap.appendChild(el("div", "iq-hint", status + " " + agent.found.length +
      (agent.found.length === 1 ? " email found." : " emails found.")));
    if (agent.log && agent.log[0]) wrap.appendChild(el("div", "iq-hint iq-agent-log", agent.log[0].text));
    var row = el("div", "iq-agent-actions");
    var run = actionLink(state.agentsRunning ? "Checking\u2026" : "Check now", handlers.onRunAgents);
    run.disabled = Boolean(state.agentsRunning || agent.paused);
    row.appendChild(run);
    row.appendChild(actionLink(agent.paused ? "Resume" : "Pause", function () { handlers.onPauseAgent(agent.id, !agent.paused); }));
    row.appendChild(actionLink("Delete", function () { handlers.onRemoveAgent(agent.id); }, "iq-delete"));
    wrap.appendChild(row);
    return wrap;
  }

  function agentForm(state, handlers) {
    var form = keepKeys(el("form", "iq-form"));
    var drafts = state.drafts;
    function input(key, tag, placeholder, max) {
      var node = el(tag);
      node.maxLength = max;
      node.placeholder = placeholder;
      if (tag === "textarea") node.rows = 2;
      node.value = drafts[key] || "";
      node.addEventListener("input", function () { drafts[key] = node.value; });
      return node;
    }
    var type = drafts.agent_type === "brief" ? "brief" : "watch";
    var kinds = el("div", "iq-chips iq-seg");
    kinds.setAttribute("role", "group");
    kinds.setAttribute("aria-label", "Kind of agent");
    [["watch", "Watch"], ["brief", "Daily brief"]].forEach(function (k) {
      var chip = el("button", "iq-chip" + (type === k[0] ? " is-on" : ""), k[1]);
      chip.type = "button";
      chip.setAttribute("aria-pressed", type === k[0] ? "true" : "false");
      chip.addEventListener("click", function () { handlers.onAgentKind(k[0]); });
      kinds.appendChild(chip);
    });
    form.appendChild(kinds);
    var name = input("agent_name", "input", type === "brief" ? "Morning brief" : "Recruiters", 30);
    name.required = type !== "brief";
    form.appendChild(field("Name", name));
    if (type === "brief") {
      var time = input("agent_time", "input", "08:00", 5);
      time.type = "time";
      if (!time.value) { time.value = "08:00"; drafts.agent_time = "08:00"; }
      form.appendChild(field("Every day at", time));
      form.appendChild(el("div", "iq-hint",
        "Reads the inbox once a day and sums up what needs you: emails waiting on a reply, " +
        "bills and security notices, new mail from people, and what your other agents found."));
    } else {
      form.appendChild(field("Watch for (in your words)", input("agent_about", "textarea",
        "A recruiter writing to me personally, not job alerts", 200)));
      form.appendChild(field("From (optional)", input("agent_from", "input", "priya@uni.edu or a name", 80)));
      form.appendChild(field("Words (optional)", input("agent_words", "input", "interview, offer", 200)));
      form.appendChild(el("div", "iq-hint",
        "Fill in at least one. Sender and words are checked here; the sentence is read by the model " +
        "from each new email's sender, subject and preview. Agents only read your mail."));
    }
    form.appendChild(formActions("Create agent", handlers));
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      handlers.onAddAgent(type === "brief"
        ? { type: "brief", name: drafts.agent_name, time: drafts.agent_time }
        : { type: "watch", name: drafts.agent_name, about: drafts.agent_about,
          from: drafts.agent_from, words: drafts.agent_words });
    });
    setTimeout(function () { if (!name.value) name.focus(); }, 0);
    return form;
  }

  function agentSection(state, handlers) {
    var frag = document.createDocumentFragment();
    var agents = state.agents || [];
    var unseen = agents.reduce(function (n, a) { return n + (a.unseen || 0); }, 0);
    frag.appendChild(groupHeader("agents", "Agents", unseen, state, handlers));
    if (isCollapsed(state, "agents")) return frag;
    var list = el("nav", "iq-list");
    list.setAttribute("aria-label", "Agents");
    agents.forEach(function (agent) {
      list.appendChild(agentItem(state, handlers, agent));
      var key = InboxIQ.AGENT_PREFIX + agent.id;
      if (isOn(state, key) || state.view === key) list.appendChild(agentDetails(state, handlers, agent));
    });
    frag.appendChild(list);
    if (state.form === "agent") {
      frag.appendChild(agentForm(state, handlers));
      return frag;
    }
    if (!agents.length) {
      frag.appendChild(el("div", "iq-note",
        "An agent keeps watching your inbox for one thing and tells you when it shows up."));
    }
    if (agents.length < (state.agents_max || 10)) {
      var tools = el("div", "iq-tools");
      var add = el("button", "iq-link", "+ New agent");
      add.type = "button";
      add.addEventListener("click", function () { handlers.onForm("agent"); });
      tools.appendChild(add);
      frag.appendChild(tools);
    }
    return frag;
  }

  // --- the Dot: the conversation tab ----------------------------------------------
  //
  // The person's messages on the right, the Dot's on the left with any emails
  // it points to as rows that open in Gmail, and buttons for what it set up.
  // The box at the foot stays put while the conversation scrolls.

  var DOT_STARTERS = [
    "What needs me today?",
    "Show me who emails me most",
    "Tell me whenever a recruiter writes to me",
    "Remind me tomorrow at 9 to check my bills",
    "Write to Priya that I'm running 10 minutes late",
  ];

  function tabs(state, handlers) {
    var bar = el("div", "iq-tabs");
    bar.setAttribute("role", "tablist");
    [["dot", "Dot"], ["mail", "Mailboxes"]].forEach(function (pair) {
      var on = (state.tab || "dot") === pair[0];
      var b = el("button", on ? "iq-tab on" : "iq-tab", pair[1]);
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(on));
      var unseen = pair[0] === "dot" && !on && state.dot ? state.dot.unseen : 0;
      if (unseen) b.appendChild(el("span", "iq-tab-dot"));
      b.addEventListener("click", function () { handlers.onTab(pair[0]); });
      bar.appendChild(b);
    });
    return bar;
  }

  function dotTime(ms) {
    var d = new Date(ms);
    return d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : shortDate(ms);
  }

  function dotEmailRow(m, handlers) {
    var row = el("button", "iq-dot-mail");
    row.type = "button";
    var top = el("span", "iq-from");
    top.appendChild(el("span", "iq-from-name", m.from_name || "Email"));
    top.appendChild(el("span", "iq-date", shortDate(m.date)));
    row.appendChild(top);
    row.appendChild(el("span", "iq-subject", m.subject || "(no subject)"));
    if (m.reason) row.appendChild(el("span", "iq-dot-why", m.reason));
    row.addEventListener("click", function () { handlers.onOpen(m); });
    return row;
  }

  function dotCard(card, handlers) {
    var b = el("button", "iq-dot-card", card.label || "Open");
    b.type = "button";
    b.addEventListener("click", function () { handlers.onDotCard(card); });
    return b;
  }

  // A chart from the Dot: horizontal bars for "how many of each", columns
  // for days. Drawn with plain elements so it follows the panel's theme.
  function chartCard(chart) {
    var box = el("div", "iq-chart");
    box.appendChild(el("div", "iq-chart-title", chart.title));
    var rows = chart.rows || [];
    var top = rows.reduce(function (n, r) { return Math.max(n, r.value); }, 0) || 1;
    if (!rows.length) box.appendChild(el("div", "iq-hint", "Nothing to show yet."));
    if (chart.type === "columns") {
      var cols = el("div", "iq-cols");
      rows.forEach(function (r, i) {
        var col = el("div", "iq-col");
        col.title = r.label + ": " + r.value;
        var bar = el("span", "iq-col-bar");
        bar.style.height = Math.max(2, Math.round(r.value / top * 100)) + "%";
        col.appendChild(el("span", "iq-col-value", r.value ? String(r.value) : ""));
        col.appendChild(bar);
        col.appendChild(el("span", "iq-col-label", i % 2 === rows.length % 2 ? "" : r.label.replace(/^\w+ /, "")));
        cols.appendChild(col);
      });
      box.appendChild(cols);
    } else {
      rows.forEach(function (r) {
        var meta = InboxIQ.categoryMeta && InboxIQ.CATEGORY_META && InboxIQ.CATEGORY_META[r.key] ? InboxIQ.categoryMeta(r.key) : null;
        var row = el("div", "iq-bar-row" + (meta ? " iq-tone-" + meta.tone : " iq-tone-blue"));
        row.appendChild(el("span", "iq-bar-label", meta ? meta.label : r.label));
        var track = el("span", "iq-bar-track");
        var fill = el("span", "iq-bar-fill");
        fill.style.width = Math.max(2, Math.round(r.value / top * 100)) + "%";
        track.appendChild(fill);
        row.appendChild(track);
        row.appendChild(el("span", "iq-bar-value", r.value + (chart.unit || "")));
        box.appendChild(row);
      });
    }
    if (chart.note) box.appendChild(el("div", "iq-hint", chart.note));
    return box;
  }

  // An email the Dot wrote. Every field can be changed; it goes only when the
  // person presses Send, after a few seconds in which Undo stops it.
  function emailCard(state, handlers, line, index, card) {
    var key = line.id + ":" + index;
    var box = keepKeys(el("div", "iq-mail-card"));
    var edits = (state.emailEdits && state.emailEdits[key]) || {};
    var value = function (k) { return edits[k] !== undefined ? edits[k] : card[k] || ""; };
    var sent = card.status === "sent";
    var pending = state.sending && state.sending.key === key ? state.sending : null;
    var head = el("div", "iq-mail-head");
    head.appendChild(el("span", "iq-mail-kind", sent ? "Sent" : card.thread_id ? "Reply" : "New email"));
    if (sent) head.appendChild(el("span", "iq-mail-sent", "✓ " + dotTime(card.sent_at)));
    box.appendChild(head);
    function input(k, label, multi) {
      var wrap = el("label", "iq-mail-field" + (multi ? " iq-mail-body" : ""));
      wrap.appendChild(el("span", "iq-mail-label", label));
      var f = el(multi ? "textarea" : "input");
      f.value = value(k);
      f.disabled = sent || Boolean(pending);
      // Tall enough for the whole email, counting lines the panel wraps.
      if (multi) f.rows = Math.min(18, Math.max(5, f.value.split("\n").reduce(function (n, l) {
        return n + Math.max(1, Math.ceil(l.length / 42));
      }, 1)));
      f.setAttribute("data-focus", key + ":" + k);
      f.addEventListener("input", function () { handlers.onEmailEdit(key, k, f.value); });
      wrap.appendChild(f);
      box.appendChild(wrap);
    }
    input("to", "To");
    if (value("cc")) input("cc", "Cc");
    input("subject", "Subject");
    input("body", "", true);
    if (card.error) box.appendChild(el("div", "iq-note iq-error", card.error));
    if (!sent) {
      var actions = el("div", "iq-mail-actions");
      if (pending) {
        actions.appendChild(el("span", "iq-hint", pending.left > 0 ? "Sending in " + pending.left + "…" : "Sending…"));
        if (pending.left > 0) {
          var undo = el("button", "iq-link", "Undo");
          undo.type = "button";
          undo.addEventListener("click", handlers.onEmailUndo);
          actions.appendChild(undo);
        }
      } else {
        actions.appendChild(el("span", "iq-hint", "Check it, then send."));
        var go = el("button", "iq-dot-sendmail", "Send");
        go.type = "button";
        go.addEventListener("click", function () {
          handlers.onEmailSend(line.id, index, { to: value("to"), cc: value("cc"), subject: value("subject"), body: value("body") });
        });
        actions.appendChild(go);
      }
      box.appendChild(actions);
    }
    return box;
  }

  // A calendar event from Dot: every field can be changed, and it goes on
  // the calendar only when the person presses Add.
  function eventCard(state, handlers, line, index, card) {
    var key = line.id + ":" + index;
    var box = keepKeys(el("div", "iq-mail-card iq-event-card"));
    var edits = (state.emailEdits && state.emailEdits[key]) || {};
    var initial = { title: card.title, start: card.start_text, minutes: card.all_day ? "" : String(card.minutes || 30),
      location: card.location, guests: (card.guests || []).join(", "), notes: card.notes };
    var value = function (k) { return edits[k] !== undefined ? edits[k] : initial[k] || ""; };
    var added = card.status === "added";
    var busy = state.adding === key;
    var head = el("div", "iq-mail-head");
    var kind = el("span", "iq-mail-kind");
    kind.appendChild(InboxIQ.icon("calendar", 12, 2.2));
    kind.appendChild(document.createTextNode(added ? " Added to your calendar" : " New event"));
    head.appendChild(kind);
    box.appendChild(head);
    function input(k, label, type) {
      var wrap = el("label", "iq-mail-field" + (k === "notes" ? " iq-mail-body" : ""));
      wrap.appendChild(el("span", "iq-mail-label", label));
      var f = el(k === "notes" ? "textarea" : "input");
      if (type) f.type = type;
      if (k === "notes") f.rows = 2;
      f.value = value(k);
      f.disabled = added || busy;
      f.setAttribute("data-focus", key + ":" + k);
      f.addEventListener("input", function () { handlers.onEmailEdit(key, k, f.value); });
      wrap.appendChild(f);
      box.appendChild(wrap);
    }
    input("title", "What");
    input("start", "When", card.all_day ? "date" : "datetime-local");
    if (!card.all_day) input("minutes", "Minutes", "number");
    input("location", "Where");
    input("guests", "Guests");
    if (value("notes")) input("notes", "Notes");
    var meet = edits.meet !== undefined ? edits.meet : Boolean(card.meet);
    if (!card.all_day) {
      var meetBox = el("label", "iq-event-meet");
      var tick = el("input");
      tick.type = "checkbox";
      tick.checked = meet;
      tick.disabled = added || busy;
      tick.setAttribute("data-focus", key + ":meet");
      tick.addEventListener("change", function () { handlers.onEmailEdit(key, "meet", tick.checked); });
      meetBox.appendChild(tick);
      meetBox.appendChild(document.createTextNode(" Add a Google Meet link"));
      box.appendChild(meetBox);
    }
    if (value("location")) box.appendChild(mapLinks(value("location")));
    if (card.error) box.appendChild(el("div", "iq-note iq-error", card.error));
    var actions = el("div", "iq-mail-actions");
    if (added) {
      actions.appendChild(el("span", "iq-hint", value("guests") ? "Added. Guests got an invite." : "Added."));
      if (card.meet_link && /^https:\/\/meet\.google\.com\//.test(card.meet_link)) actions.appendChild(outLink("Join Meet", card.meet_link));
      if (card.link && /^https:\/\/(www\.)?google\.com\/calendar\//.test(card.link)) {
        var open = el("a", "iq-link", "Open in Calendar");
        open.href = card.link;
        open.target = "_blank";
        open.rel = "noopener";
        actions.appendChild(open);
      }
    } else {
      actions.appendChild(el("span", "iq-hint", busy ? "Adding…" : value("guests") ? "Guests get an invite when you add it." : "Check it, then add."));
      var go = el("button", "iq-dot-sendmail", "Add");
      go.type = "button";
      go.disabled = busy;
      go.addEventListener("click", function () {
        handlers.onEventAdd(line.id, index, { title: value("title"), start: value("start"), minutes: value("minutes"),
          location: value("location"), guests: value("guests"), notes: value("notes"), meet: meet });
      });
      actions.appendChild(go);
    }
    box.appendChild(actions);
    return box;
  }

  function outLink(text, href) {
    var a = el("a", "iq-link", text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  }

  // Open in Google Maps / Directions for a place.
  function mapLinks(place) {
    var row = el("div", "iq-map-links");
    row.appendChild(outLink("Open in Maps", "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(place)));
    row.appendChild(outLink("Directions", "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(place)));
    return row;
  }

  // A place Dot found in an email: Show map opens a small Google map above
  // the message box (kept outside the redrawn panel, so it loads once).
  function mapCard(card, handlers) {
    var box = el("div", "iq-map-card");
    var top = el("div", "iq-map-top");
    var pin = el("span", "iq-tile iq-tone-red");
    pin.appendChild(InboxIQ.icon("pin", 13, 2.2));
    top.appendChild(pin);
    top.appendChild(el("span", "iq-map-place", card.place));
    box.appendChild(top);
    var foot = mapLinks(card.place);
    var show = el("button", "iq-link", "Show map");
    show.type = "button";
    show.addEventListener("click", function () { handlers.onMapShow(card.place); });
    foot.insertBefore(show, foot.firstChild);
    box.appendChild(foot);
    return box;
  }

  // A Google Tasks item from Dot: it is added only when the person presses Add.
  function taskCard(state, handlers, line, index, card) {
    var key = line.id + ":" + index;
    var box = keepKeys(el("div", "iq-mail-card iq-event-card"));
    var edits = (state.emailEdits && state.emailEdits[key]) || {};
    var value = function (k) { return edits[k] !== undefined ? edits[k] : card[k] || ""; };
    var added = card.status === "added";
    var busy = state.adding === key;
    var head = el("div", "iq-mail-head");
    var kind = el("span", "iq-mail-kind");
    kind.appendChild(InboxIQ.icon("check", 12, 2.4));
    kind.appendChild(document.createTextNode(added ? " Added to Google Tasks" : " New task"));
    head.appendChild(kind);
    box.appendChild(head);
    function input(k, label, type) {
      var wrap = el("label", "iq-mail-field" + (k === "notes" ? " iq-mail-body" : ""));
      wrap.appendChild(el("span", "iq-mail-label", label));
      var f = el(k === "notes" ? "textarea" : "input");
      if (type) f.type = type;
      if (k === "notes") f.rows = 2;
      f.value = value(k);
      f.disabled = added || busy;
      f.setAttribute("data-focus", key + ":" + k);
      f.addEventListener("input", function () { handlers.onEmailEdit(key, k, f.value); });
      wrap.appendChild(f);
      box.appendChild(wrap);
    }
    input("title", "Task");
    input("due", "Due", "date");
    input("notes", "Notes");
    if (card.error) box.appendChild(el("div", "iq-note iq-error", card.error));
    var actions = el("div", "iq-mail-actions");
    if (added) {
      actions.appendChild(el("span", "iq-hint", "Added. It shows in Google Tasks on your phone too."));
      actions.appendChild(outLink("Open Tasks", "https://tasks.google.com/"));
    } else {
      actions.appendChild(el("span", "iq-hint", busy ? "Adding…" : "Check it, then add."));
      var go = el("button", "iq-dot-sendmail", "Add to Tasks");
      go.type = "button";
      go.disabled = busy;
      go.addEventListener("click", function () {
        handlers.onTaskAdd(line.id, index, { title: value("title"), due: value("due"), notes: value("notes") });
      });
      actions.appendChild(go);
    }
    box.appendChild(actions);
    return box;
  }

  // Google Drive files Dot found, each with Open.
  function filesCard(card) {
    var box = el("div", "iq-files");
    if (!card.files.length) {
      box.appendChild(el("div", "iq-hint", "No Drive files matched \u201c" + card.q + "\u201d."));
      return box;
    }
    card.files.forEach(function (f) {
      var row = el("div", "iq-file-row");
      var text = el("div", "iq-file-text");
      text.appendChild(el("div", "iq-file-name", f.name));
      text.appendChild(el("div", "iq-file-meta", [f.type, f.owner, f.modified ? shortDate(f.modified) : ""].filter(Boolean).join(" · ")));
      row.appendChild(text);
      if (/^https:\/\/(docs|drive)\.google\.com\//.test(f.link)) row.appendChild(outLink("Open", f.link));
      box.appendChild(row);
    });
    box.appendChild(outLink("Search in Drive", "https://drive.google.com/drive/search?q=" + encodeURIComponent(card.q)));
    return box;
  }

  // --- today: calendar, reminders and quick asks in one place ----------------
  function clock(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  function ago(ms) {
    var min = Math.round((Date.now() - ms) / 60000);
    if (min < 60) return min <= 1 ? "a minute ago" : min + " minutes ago";
    var h = Math.round(min / 60);
    if (h < 24) return h === 1 ? "an hour ago" : h + " hours ago";
    var d = Math.round(h / 24);
    return d === 1 ? "yesterday" : d + " days ago";
  }

  function chip(text, iconName, onClick, primary) {
    var c = el("button", "iq-act" + (primary ? " iq-act-main" : ""));
    c.type = "button";
    if (iconName) c.appendChild(InboxIQ.icon(iconName, 12, 2.2));
    c.appendChild(document.createTextNode(text));
    c.addEventListener("click", onClick);
    return c;
  }

  // The tag on a heads-up line from its event or due day: Overdue, Today,
  // Tomorrow, else "".
  InboxIQ.briefTag = function (it, now) {
    var ymd = function (d) { return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2); };
    var d = new Date(now || Date.now());
    var today = ymd(d);
    var tomorrow = ymd(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1));
    var day = it && it.event ? ymd(new Date(it.event.at)) : it && it.task && it.task.due ? it.task.due : "";
    if (!day) return "";
    if (day < today) return "Overdue";
    if (day === today) return "Today";
    return day === tomorrow ? "Tomorrow" : "";
  };

  // The heads-up: what is new since the last visit and what needs the
  // person, one line per email. The side button on each line opens what Dot
  // has ready for it: reply, map, calendar, task.
  function briefView(state, handlers) {
    var brief = state.brief;
    var box = el("div", "iq-today-part iq-brief");
    var head = el("div", "iq-brief-head");
    head.appendChild(el("div", "iq-today-label", "Heads-up"));
    var again = el("button", "iq-ghost" + (state.briefBusy ? " iq-spin" : ""));
    again.type = "button";
    again.title = "Summarize again";
    again.setAttribute("aria-label", again.title);
    again.disabled = Boolean(state.briefBusy);
    again.appendChild(InboxIQ.icon("sync", 12, 2));
    again.addEventListener("click", handlers.onBriefRefresh);
    var bell = el("button", "iq-ghost iq-brief-bell" + (state.alertsOn === false ? "" : " on"));
    bell.type = "button";
    bell.title = state.alertsOn === false ? "Alerts are off. Turn on alerts for bills, security notices and follow-ups"
      : "Alerts are on for bills, security notices and follow-ups. Turn off";
    bell.setAttribute("aria-label", bell.title);
    bell.setAttribute("aria-pressed", String(state.alertsOn !== false));
    bell.appendChild(InboxIQ.icon("alert", 12, 2));
    bell.addEventListener("click", handlers.onAlertsToggle);
    head.appendChild(bell);
    head.appendChild(again);
    box.appendChild(head);
    if (!brief) {
      box.appendChild(el("div", "iq-hint", state.briefBusy ? "Reading what's new…" : "Your heads-up shows here."));
      followList(box, state, handlers);
      return box;
    }
    var c = brief.counts;
    if (c) {
      var stats = el("div", "iq-brief-stats");
      stats.appendChild(el("span", "iq-brief-since", "Since " + (c.since ? ago(c.since) : "yesterday")));
      var owed = state.follow ? state.follow.items.length : 0;
      [[c.fresh, "new"], [c.reply, "need a reply"], [c.urgent, c.urgent === 1 ? "bill or alert" : "bills or alerts"],
       [owed, "waiting on others"]]
        .forEach(function (p) {
          if (!p[0]) return;
          var pill = el("span", "iq-brief-stat");
          pill.appendChild(el("b", null, String(p[0])));
          pill.appendChild(document.createTextNode(" " + p[1]));
          stats.appendChild(pill);
        });
      box.appendChild(stats);
    }
    if (brief.headline) box.appendChild(el("div", "iq-brief-headline", brief.headline));
    var open = state.briefOpen || {};
    brief.items.forEach(function (it) {
      var item = el("div", "iq-brief-item" + (open[it.id] ? " open" : "") + (it.reply ? " iq-brief-reply" : ""));
      var row = el("div", "iq-brief-row");
      var text = el("button", "iq-brief-text");
      text.type = "button";
      text.title = "Open: " + it.subject;
      var who = el("span", "iq-brief-who", it.from_name || "Email");
      // Small marks for what is ready inside.
      [[it.place, "pin"], [it.event, "calendar"], [it.task, "check"]].forEach(function (p) {
        if (p[0]) who.appendChild(InboxIQ.icon(p[1], 11, 2.2));
      });
      var tag = InboxIQ.briefTag(it, Date.now());
      if (tag) who.appendChild(el("span", "iq-brief-tag" + (tag === "Overdue" ? " iq-brief-late" : ""), tag));
      text.appendChild(who);
      text.appendChild(el("span", "iq-brief-line", it.line));
      text.addEventListener("click", function () { handlers.onDotCard({ kind: "open", thread_id: it.thread_id }); });
      row.appendChild(text);
      var side = el("button", "iq-ghost iq-brief-more");
      side.type = "button";
      side.title = open[it.id] ? "Hide" : "What Dot has ready";
      side.setAttribute("aria-expanded", String(Boolean(open[it.id])));
      side.setAttribute("aria-label", side.title + ": " + it.subject);
      var chev = InboxIQ.icon("chevron", 12, 2.4);
      chev.classList.add("iq-chevron");
      side.appendChild(chev);
      side.addEventListener("click", function () { handlers.onBriefToggle(it.id); });
      row.appendChild(side);
      item.appendChild(row);
      if (open[it.id]) {
        var acts = el("div", "iq-brief-acts");
        acts.appendChild(chip(it.reply ? "Reply" : "Write back", "reply", function () {
          handlers.onDotCard({ kind: "reply", email: { id: it.id, thread_id: it.thread_id, from_name: it.from_name, subject: it.subject } });
        }, it.reply));
        var mail = { id: it.id, thread_id: it.thread_id, from_name: it.from_name, subject: it.subject };
        (it.replies || []).forEach(function (r) {
          var idea = chip("“" + r + "”", "reply", function () { handlers.onDotCard({ kind: "reply", email: mail, note: r }); });
          idea.title = "Write a reply that says: " + r;
          acts.appendChild(idea);
        });
        if (it.join) {
          var join = outLink("Join call", it.join);
          join.className = "iq-act";
          join.insertBefore(InboxIQ.icon("video", 12, 2.2), join.firstChild);
          acts.appendChild(join);
        }
        acts.appendChild(chip("Open email", "inbox", function () { handlers.onDotCard({ kind: "open", thread_id: it.thread_id }); }));
        if (it.place) acts.appendChild(chip("Show map", "pin", function () { handlers.onMapShow(it.place); }));
        if (it.event) {
          var when = it.event.all_day ? new Date(it.event.at).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) :
            new Date(it.event.at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
          acts.appendChild(chip("Add to calendar · " + when, "calendar", function () { handlers.onBriefAct(it.id, "event"); }));
        }
        if (it.task) {
          acts.appendChild(chip("Add to Tasks" + (it.task.due ? " · due " + new Date(it.task.due + "T12:00").toLocaleDateString([], { month: "short", day: "numeric" }) : ""),
            "check", function () { handlers.onBriefAct(it.id, "task"); }));
        }
        var later = el("div", "iq-brief-later");
        var note = state.briefNote && state.briefNote.id === it.id;
        later.appendChild(el("span", "iq-brief-later-label", note ? state.briefNote.text + " ✓" : "Remind me"));
        [["hour", "In 1 hour"], ["tonight", "Tonight"], ["morning", "Tomorrow 9 AM"]].forEach(function (p) {
          later.appendChild(chip(p[1], null, function () { handlers.onBriefAct(it.id, "remind", p[0]); }));
        });
        var done = chip("Done", "check", function () { handlers.onBriefAct(it.id, "done"); });
        done.title = "Take this off the heads-up for today";
        done.classList.add("iq-brief-done");
        later.appendChild(done);
        item.appendChild(acts);
        item.appendChild(later);
      }
      box.appendChild(item);
    });
    followList(box, state, handlers);
    if (brief.done) {
      var undo = el("button", "iq-brief-undo", brief.done + (brief.done === 1 ? " item" : " items") + " done · Bring back");
      undo.type = "button";
      undo.addEventListener("click", function () { handlers.onBriefAct("", "undone"); });
      box.appendChild(undo);
    }
    return box;
  }

  // "Waiting on others": emails the person sent that nobody answered.
  function followList(box, state, handlers) {
    var follow = state.follow;
    if (!follow || (!follow.items.length && !follow.done)) return;
    box.appendChild(el("div", "iq-brief-sub", "Waiting on others"));
    var open = state.briefOpen || {};
    follow.items.forEach(function (it) {
      var key = "f:" + it.thread_id;
      var item = el("div", "iq-brief-item iq-brief-follow" + (open[key] ? " open" : ""));
      var row = el("div", "iq-brief-row");
      var text = el("button", "iq-brief-text");
      text.type = "button";
      text.title = "Open: " + it.subject;
      var who = el("span", "iq-brief-who", it.to_name);
      who.appendChild(el("span", "iq-brief-tag" + (it.days >= 7 ? " iq-brief-late" : ""), it.days + (it.days === 1 ? " day" : " days")));
      text.appendChild(who);
      text.appendChild(el("span", "iq-brief-line", "No reply yet to \u201c" + (it.subject || "your email") + "\u201d"));
      text.addEventListener("click", function () { handlers.onDotCard({ kind: "open", thread_id: it.thread_id }); });
      row.appendChild(text);
      var side = el("button", "iq-ghost iq-brief-more");
      side.type = "button";
      side.title = open[key] ? "Hide" : "What Dot has ready";
      side.setAttribute("aria-expanded", String(Boolean(open[key])));
      side.setAttribute("aria-label", side.title + ": " + it.subject);
      var chev = InboxIQ.icon("chevron", 12, 2.4);
      chev.classList.add("iq-chevron");
      side.appendChild(chev);
      side.addEventListener("click", function () { handlers.onBriefToggle(key); });
      row.appendChild(side);
      item.appendChild(row);
      if (open[key]) {
        var acts = el("div", "iq-brief-acts");
        acts.appendChild(chip("Draft follow-up", "reply", function () { handlers.onFollowAct(it.thread_id, "draft"); }, true));
        acts.appendChild(chip("Open email", "inbox", function () { handlers.onDotCard({ kind: "open", thread_id: it.thread_id }); }));
        var later = el("div", "iq-brief-later");
        var note = state.briefNote && state.briefNote.id === key;
        later.appendChild(el("span", "iq-brief-later-label", note ? state.briefNote.text + " \u2713" : "Remind me"));
        [["hour", "In 1 hour"], ["tonight", "Tonight"], ["morning", "Tomorrow 9 AM"]].forEach(function (p) {
          later.appendChild(chip(p[1], null, function () { handlers.onFollowAct(it.thread_id, "remind", p[0]); }));
        });
        var done = chip("Done", "check", function () { handlers.onFollowAct(it.thread_id, "done"); });
        done.title = "Take this off the list";
        done.classList.add("iq-brief-done");
        later.appendChild(done);
        item.appendChild(acts);
        item.appendChild(later);
      }
      box.appendChild(item);
    });
    if (follow.done) {
      var undo = el("button", "iq-brief-undo", follow.done + (follow.done === 1 ? " follow-up" : " follow-ups") + " done \u00b7 Bring back");
      undo.type = "button";
      undo.addEventListener("click", function () { handlers.onFollowAct("", "undone"); });
      box.appendChild(undo);
    }
  }

  var TODAY_ASKS = ["Summarize what's important", "What's on my calendar this week?"];
  function todayView(state, handlers) {
    var wrap = el("section", "iq-today");
    var head = el("button", "iq-today-head");
    head.type = "button";
    head.setAttribute("aria-expanded", String(state.todayOpen !== false));
    head.appendChild(el("span", "iq-today-title", "Today"));
    head.appendChild(el("span", "iq-today-date", new Date().toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })));
    var chev = InboxIQ.icon("chevron", 12, 2.4);
    chev.classList.add("iq-chevron");
    head.appendChild(chev);
    head.addEventListener("click", handlers.onTodayToggle);
    wrap.appendChild(head);
    if (state.todayOpen === false) { wrap.classList.add("closed"); return wrap; }

    wrap.appendChild(briefView(state, handlers));

    var cal = state.calendar;
    var calBox = el("div", "iq-today-part");
    calBox.appendChild(el("div", "iq-today-label", "Calendar"));
    if (!cal || !cal.connected) {
      var connect = el("button", "iq-dot-card", "Connect Google tools");
      connect.type = "button";
      connect.addEventListener("click", handlers.onCalendarConnect);
      calBox.appendChild(connect);
      calBox.appendChild(el("div", "iq-hint", "Calendar, Contacts, Tasks and Drive, so Dot can use them."));
    } else if (!cal.events.length) {
      calBox.appendChild(el("div", "iq-hint", "Nothing on your calendar today."));
    } else {
      cal.events.forEach(function (e) {
        var row = el("div", "iq-today-row" + (!e.all_day && e.end < Date.now() ? " past" : ""));
        row.appendChild(el("span", "iq-today-time", e.all_day ? "All day" : clock(e.start)));
        row.appendChild(el("span", "iq-today-what", e.title + (e.location ? " · " + e.location : "")));
        if (e.meet && /^https:\/\/meet\.google\.com\//.test(e.meet)) row.appendChild(outLink("Join", e.meet));
        calBox.appendChild(row);
      });
    }
    wrap.appendChild(calBox);

    var reminders = ((state.dot && state.dot.reminders) || []).slice().sort(function (a, b) { return a.at - b.at; });
    if (reminders.length) {
      var remBox = el("div", "iq-today-part");
      remBox.appendChild(el("div", "iq-today-label", "Reminders"));
      reminders.forEach(function (r) {
        var row = el("div", "iq-today-row");
        row.appendChild(el("span", "iq-today-time", r.when || clock(r.at)));
        row.appendChild(el("span", "iq-today-what", r.text));
        var x = el("button", "iq-ghost");
        x.type = "button";
        x.title = "Cancel this reminder";
        x.setAttribute("aria-label", "Cancel reminder: " + r.text);
        x.appendChild(InboxIQ.icon("close", 12, 2));
        x.addEventListener("click", function () { handlers.onCancelReminder(r.id); });
        row.appendChild(x);
        remBox.appendChild(row);
      });
      wrap.appendChild(remBox);
    }

    var asks = el("div", "iq-today-asks");
    TODAY_ASKS.forEach(function (text) {
      var chip = el("button", "iq-chip", text);
      chip.type = "button";
      chip.disabled = Boolean(state.dotBusy);
      chip.addEventListener("click", function () { handlers.onDotSay(text); });
      asks.appendChild(chip);
    });
    wrap.appendChild(asks);
    return wrap;
  }

  // What the Dot remembers about the person, each with a way to forget it.
  function memoryView(state, handlers) {
    var memory = (state.dot && state.dot.memory) || [];
    var lines = (state.dot && state.dot.lines) || [];
    if (!memory.length && !lines.length) return null;
    var wrap = el("div", "iq-memory");
    var bar = el("div", "iq-memory-bar");
    if (memory.length) {
      var toggle = el("button", "iq-memory-toggle", "Dot remembers " + memory.length + (memory.length === 1 ? " thing" : " things"));
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(Boolean(state.memoryOpen)));
      toggle.addEventListener("click", handlers.onMemoryToggle);
      bar.appendChild(toggle);
    }
    if (lines.length) {
      var clear = el("button", "iq-memory-toggle" + (state.clearArmed ? " iq-clear-armed" : ""),
        state.clearArmed ? "Press again to clear the chat" : "Clear chat");
      clear.type = "button";
      clear.title = "Start a new conversation. What Dot remembers is kept.";
      clear.addEventListener("click", handlers.onDotClear);
      bar.appendChild(clear);
    }
    wrap.appendChild(bar);
    if (state.memoryOpen) {
      memory.forEach(function (m) {
        var row = el("div", "iq-memory-row" + (m.kind === "summary" ? " iq-memory-summary" : ""));
        var text = el("span");
        if (m.kind === "summary") text.appendChild(el("b", null, "Conversation " + shortDate(m.at) + ": "));
        text.appendChild(document.createTextNode(m.fact));
        row.appendChild(text);
        var x = el("button", "iq-ghost");
        x.type = "button";
        x.title = "Forget this";
        x.setAttribute("aria-label", "Forget: " + m.fact);
        x.appendChild(InboxIQ.icon("close", 12, 2));
        x.addEventListener("click", function () { handlers.onForget(m.id); });
        row.appendChild(x);
        wrap.appendChild(row);
      });
    }
    return wrap;
  }

  // **bold** inside a line, drawn as text nodes (never as HTML).
  function inline(parent, text) {
    String(text).split(/\*\*([^*]+)\*\*/).forEach(function (bit, i) {
      if (!bit) return;
      parent.appendChild(i % 2 ? el("b", null, bit) : document.createTextNode(bit));
    });
    return parent;
  }

  // Dot's answer: plain lines as paragraphs, "- " or "1. " lines as a list.
  // "Name: what" items show the name in bold.
  var BULLET = /^\s*(?:[-*\u2022]|\d+[.)])\s+(.*)$/;
  function dotText(text) {
    var box = el("div", "iq-dot-text");
    var list = null;
    String(text || "").split(/\n+/).forEach(function (raw) {
      var t = raw.trim();
      if (!t) return;
      var item = BULLET.exec(t);
      if (item) {
        var ordered = /^\s*\d/.test(t);
        if (!list || list.ordered !== ordered) {
          list = el(ordered ? "ol" : "ul", "iq-dot-list");
          list.ordered = ordered;
          box.appendChild(list);
        }
        var li = el("li");
        var body = item[1];
        var head = /^([^:*]{2,60}):\s+(.+)$/.exec(body);
        if (head && body.indexOf("**") === -1) {
          li.appendChild(el("b", null, head[1]));
          inline(li, ": " + head[2]);
        } else {
          inline(li, body);
        }
        list.appendChild(li);
      } else {
        list = null;
        box.appendChild(inline(el("p", "iq-dot-p"), t.replace(/^#+\s*/, "")));
      }
    });
    return box;
  }

  function dotLineView(line, handlers, state) {
    var wrap = el("div", "iq-dot-line iq-dot-" + line.role);
    if (line.role === "dot") {
      var who = el("div", "iq-dot-who");
      who.appendChild(el("span", "iq-dot-avatar"));
      who.appendChild(el("span", null, "Dot · " + dotTime(line.at)));
      wrap.appendChild(who);
    }
    wrap.appendChild(dotText(line.text));
    var search = (line.cards || []).filter(function (c) { return c.kind === "gmail"; })[0];
    if (line.emails && line.emails.length) {
      var list = el("div", "iq-dot-mails");
      line.emails.forEach(function (m) { list.appendChild(dotEmailRow(m, handlers)); });
      // Every match in Gmail's own list: the search Dot ran, or else these
      // exact emails by Message-ID.
      var query = search ? search.q : line.emails.length > 1 ? InboxIQ.gmailQuery(line.emails) : null;
      if (query) {
        var all = el("button", "iq-dot-all", "Show all in Gmail");
        all.type = "button";
        all.title = "Show these emails in Gmail's list";
        all.addEventListener("click", function () { handlers.onDotGmail(query); });
        list.appendChild(all);
      }
      wrap.appendChild(list);
    }
    var buttons = el("div", "iq-dot-cards");
    (line.cards || []).forEach(function (c, i) {
      if (c.kind === "chart") wrap.appendChild(chartCard(c.chart));
      else if (c.kind === "email") wrap.appendChild(emailCard(state, handlers, line, i, c));
      else if (c.kind === "event") wrap.appendChild(eventCard(state, handlers, line, i, c));
      else if (c.kind === "task") wrap.appendChild(taskCard(state, handlers, line, i, c));
      else if (c.kind === "map") wrap.appendChild(mapCard(c, handlers));
      else if (c.kind === "files") wrap.appendChild(filesCard(c));
      else if (c.kind !== "gmail") buttons.appendChild(dotCard(c, handlers));
    });
    if (buttons.childNodes.length) wrap.appendChild(buttons);
    return wrap;
  }

  // --- today's to-do list, as Dot planned and designed it --------------------
  function todoItems(todo) {
    var out = [];
    ((todo && todo.plan && todo.plan.sections) || []).forEach(function (sec) {
      sec.items.forEach(function (it) { out.push({ item: it, section: sec }); });
    });
    return out;
  }
  InboxIQ.todoLeft = function (todo) {
    var done = (todo && todo.done) || {};
    return todoItems(todo).filter(function (x) { return !done[x.item.id]; }).length;
  };

  function todoRow(it, sec, done, handlers, big, tasked) {
    var row = el("div", "iq-todo-row" + (done ? " done" : "") + (it.priority === "high" ? " high" : "") + (big ? " iq-todo-hero" : ""));
    row.classList.add("iq-tone-" + sec.tone);
    var box = el("button", "iq-todo-check");
    box.type = "button";
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", String(done));
    box.setAttribute("aria-label", (done ? "Not done: " : "Done: ") + it.text);
    if (done) box.appendChild(InboxIQ.icon("check", 11, 3));
    box.addEventListener("click", function () { handlers.onTodoDone(it.id, !done); });
    row.appendChild(box);
    var body = el("div", "iq-todo-body");
    if (big) body.appendChild(el("div", "iq-todo-kicker", "Start here"));
    body.appendChild(el("div", "iq-todo-text", it.text));
    var meta = [it.why, it.due].filter(Boolean).join(" · ");
    if (meta) body.appendChild(el("div", "iq-todo-meta", meta));
    row.appendChild(body);
    if (it.email && it.action !== "none" && !done) {
      var go = el("button", big ? "iq-connect iq-small" : "iq-todo-go", it.action === "reply" ? "Reply" : "Open");
      go.type = "button";
      go.addEventListener("click", function () { handlers.onTodoAction(it); });
      row.appendChild(go);
    }
    if (!done) {
      var toTasks = el("button", "iq-ghost" + (tasked ? " iq-tasked" : ""));
      toTasks.type = "button";
      toTasks.title = tasked ? "In Google Tasks" : "Add to Google Tasks";
      toTasks.setAttribute("aria-label", toTasks.title + ": " + it.text);
      toTasks.disabled = Boolean(tasked);
      toTasks.appendChild(InboxIQ.icon(tasked ? "check" : "plus", 12, 2.2));
      toTasks.addEventListener("click", function () { handlers.onTodoToTasks(it.id); });
      row.appendChild(toTasks);
    }
    return row;
  }

  function todoView(state, handlers) {
    var todo = state.todo;
    if (!todo || !todo.plan) return null;
    var plan = todo.plan;
    var done = todo.done || {};
    var tasked = todo.tasked || {};
    var all = todoItems(todo);
    var left = InboxIQ.todoLeft(todo);
    var wrap = el("section", "iq-todo iq-todo-" + plan.layout);
    var head = el("div", "iq-todo-head");
    var toggle = el("button", "iq-todo-title");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(Boolean(state.todoOpen)));
    var tileBox = el("span", "iq-tile iq-tone-" + ((plan.sections[0] && plan.sections[0].tone) || "blue"));
    tileBox.appendChild(InboxIQ.icon("sparkle", 13, 2.2));
    toggle.appendChild(tileBox);
    toggle.appendChild(el("span", "iq-todo-name", plan.title));
    toggle.appendChild(el("span", "iq-pill iq-todo-left", all.length ? (left ? left + " left" : "All done") : "Clear"));
    var chev = InboxIQ.icon("chevron", 12, 2.4);
    chev.classList.add("iq-chevron");
    toggle.appendChild(chev);
    toggle.addEventListener("click", handlers.onTodoToggle);
    head.appendChild(toggle);
    var again = el("button", "iq-ghost" + (state.todoBusy ? " iq-spin" : ""));
    again.type = "button";
    again.title = "Plan the list again";
    again.setAttribute("aria-label", again.title);
    again.disabled = Boolean(state.todoBusy);
    again.appendChild(InboxIQ.icon("sync", 14, 2));
    again.addEventListener("click", handlers.onTodoRefresh);
    head.appendChild(again);
    wrap.appendChild(head);
    if (!state.todoOpen) { wrap.classList.add("closed"); return wrap; }

    if (plan.greeting) wrap.appendChild(el("div", "iq-todo-greeting", plan.greeting));
    if (all.length) {
      var bar = el("div", "iq-todo-progress");
      var fill = el("span");
      fill.style.width = Math.round((all.length - left) / all.length * 100) + "%";
      bar.appendChild(fill);
      wrap.appendChild(bar);
    }
    if (plan.layout === "timeline") {
      var line = el("div", "iq-todo-line");
      all.forEach(function (x) { line.appendChild(todoRow(x.item, x.section, Boolean(done[x.item.id]), handlers, false, tasked[x.item.id])); });
      wrap.appendChild(line);
    } else {
      // focus: the first thing still to do stands out above the rest.
      var hero = plan.layout === "focus" ? all.filter(function (x) { return !done[x.item.id]; })[0] : null;
      if (hero) wrap.appendChild(todoRow(hero.item, hero.section, false, handlers, true, tasked[hero.item.id]));
      plan.sections.forEach(function (sec) {
        var items = sec.items.filter(function (it) { return !hero || it.id !== hero.item.id; });
        if (!items.length) return;
        var title = el("div", "iq-todo-section iq-tone-" + sec.tone);
        var tl = el("span", "iq-tile iq-tone-" + sec.tone);
        tl.appendChild(InboxIQ.icon(sec.icon, 11, 2.2));
        title.appendChild(tl);
        title.appendChild(el("span", null, sec.title));
        wrap.appendChild(title);
        items.forEach(function (it) { wrap.appendChild(todoRow(it, sec, Boolean(done[it.id]), handlers, false, tasked[it.id])); });
      });
    }
    wrap.appendChild(el("div", "iq-todo-foot", "Planned and laid out by Dot. Ask me to change it."));
    return wrap;
  }

  function dotView(state, handlers) {
    var frag = document.createDocumentFragment();
    var lines = (state.dot && state.dot.lines) || [];
    var thread = el("div", "iq-dot-thread");
    if (!lines.length) {
      var hello = el("div", "iq-dot-hello");
      hello.appendChild(el("div", "iq-dot-hello-title", "Hi, I'm Dot."));
      hello.appendChild(el("div", "iq-dot-hello-text",
        "Ask me about your inbox, or give me something to keep an eye on. I can show you " +
        "charts of your mail, remind you, set up agents that watch for you, and write emails " +
        "and replies from what we talk about. You check each one and press Send."));
      var chips = el("div", "iq-dot-starters");
      DOT_STARTERS.forEach(function (text) {
        var chip = el("button", "iq-chip", text);
        chip.type = "button";
        chip.addEventListener("click", function () { handlers.onDotSay(text); });
        chips.appendChild(chip);
      });
      hello.appendChild(chips);
      thread.appendChild(hello);
    }
    var todo = todoView(state, handlers);
    if (todo) thread.insertBefore(todo, thread.firstChild);
    if (state.connected) thread.insertBefore(todayView(state, handlers), thread.firstChild);
    var memory = memoryView(state, handlers);
    if (memory) thread.appendChild(memory);
    lines.forEach(function (line) { thread.appendChild(dotLineView(line, handlers, state)); });
    if (state.dotBusy) {
      var typing = el("div", "iq-dot-line iq-dot-dot");
      var dots = el("div", "iq-dot-typing");
      dots.appendChild(el("span")); dots.appendChild(el("span")); dots.appendChild(el("span"));
      typing.appendChild(dots);
      var left = Math.ceil(((state.dotWait || 0) - Date.now()) / 1000);
      if (left > 0) {
        typing.appendChild(el("div", "iq-dot-wait",
          "Groq's free plan is at its limit for this minute. Answering in " + left + " s…"));
      }
      thread.appendChild(typing);
    }
    frag.appendChild(thread);
    return frag;
  }

  // The box at the foot: type, or hold a conversation by voice.
  function dotComposer(state, handlers) {
    var form = keepKeys(el("form", "iq-dot-compose"));
    var input = el("textarea", "iq-dot-input");
    input.setAttribute("data-focus", "dot-input");
    input.rows = 1;
    input.placeholder = state.listening ? "Listening…" : "Message Dot";
    input.value = state.dotDraft || "";
    input.disabled = !state.ai_ready;
    if (!state.ai_ready) input.placeholder = "Add your Groq key to talk to Dot";
    input.addEventListener("input", function () {
      state.dotDraft = input.value;
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 120) + "px";
    });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
    });
    function submit() {
      var text = input.value.trim();
      if (!text || state.dotBusy) return;
      handlers.onDotSay(text);
    }
    form.appendChild(input);
    var tools = el("div", "iq-dot-tools");
    if (handlers.onDotListen) {
      var mic = el("button", state.listening ? "iq-ghost on" : "iq-ghost");
      mic.type = "button";
      mic.title = state.listening ? "Stop listening" : "Speak to Dot";
      mic.setAttribute("aria-label", mic.title);
      mic.appendChild(InboxIQ.icon("mic", 16, 2));
      mic.addEventListener("click", handlers.onDotListen);
      mic.disabled = !state.ai_ready;
      tools.appendChild(mic);
    }
    if (handlers.onDotVoice) {
      var voice = el("button", state.dotVoice ? "iq-ghost on" : "iq-ghost");
      voice.type = "button";
      voice.title = state.dotVoice ? "Dot reads its answers aloud (on)" : "Read Dot's answers aloud";
      voice.setAttribute("aria-label", voice.title);
      voice.setAttribute("aria-pressed", String(Boolean(state.dotVoice)));
      voice.appendChild(InboxIQ.icon("speaker", 16, 2));
      voice.addEventListener("click", handlers.onDotVoice);
      tools.appendChild(voice);
    }
    tools.appendChild(el("span", "iq-dot-spacer"));
    var send = el("button", "iq-dot-send");
    send.type = "submit";
    send.title = "Send";
    send.setAttribute("aria-label", "Send");
    send.appendChild(InboxIQ.icon("send", 16, 2.2));
    send.disabled = state.dotBusy || !state.ai_ready;
    tools.appendChild(send);
    form.appendChild(tools);
    form.addEventListener("submit", function (e) { e.preventDefault(); submit(); });
    return form;
  }

  // --- collapsible groups ----------------------------------------------------
  //
  // Each group heading opens and closes its mailboxes. A closed group still
  // shows its total, so nothing is hidden without a hint that it is there.

  function isCollapsed(state, key) {
    return Boolean(state.collapsed && state.collapsed[key]);
  }

  function groupHeader(key, label, total, state, handlers) {
    var closed = isCollapsed(state, key);
    var button = el("button", "iq-group iq-group-toggle");
    button.type = "button";
    button.setAttribute("aria-expanded", String(!closed));
    var chevron = InboxIQ.icon("chevron", 12, 2.4);
    chevron.classList.add("iq-chevron");
    button.appendChild(chevron);
    button.appendChild(el("span", "iq-group-label", label));
    if (closed && total > 0) button.appendChild(el("span", "iq-group-total", String(total)));
    button.addEventListener("click", function () { handlers.onToggleGroup(key); });
    return button;
  }

  // When the panel is taller than the space it has, close the big built-in
  // groups (Mailboxes first, then Needs attention) so My categories stays in
  // view. Only until the person opens or closes a group themselves; from then
  // on their choice is kept.
  InboxIQ.fitPanel = function (root, state, rerender) {
    if (state.groupsChosen || state.view !== undefined || !state.connected) return;
    ["mailboxes", "attention"].forEach(function (key) {
      var box = root.querySelector(".iq-scroll") || root;
      if (box.scrollHeight <= box.clientHeight + 4 || isCollapsed(state, key)) return;
      state.collapsed = Object.assign({}, state.collapsed);
      state.collapsed[key] = true;
      rerender();
    });
  };

  // --- My categories: the person's own mailboxes, filled by the model ----------

  var CUSTOM_META = { tone: "indigo", icon: "sparkle" };

  function customMeta(category) {
    return Object.assign({ label: category.name }, CUSTOM_META);
  }

  function findCustom(state, view) {
    if (typeof view !== "string" || view.indexOf(InboxIQ.CUSTOM_PREFIX) !== 0) return null;
    var id = view.slice(InboxIQ.CUSTOM_PREFIX.length);
    return (state.custom || []).filter(function (c) { return c.id === id; })[0] || null;
  }

  // Gmail listens for single-key shortcuts on the whole page; typing "c" or
  // "/" in our fields must not open Compose or jump to Gmail's search.
  function keepKeys(node) {
    ["keydown", "keypress", "keyup"].forEach(function (type) {
      node.addEventListener(type, function (e) { e.stopPropagation(); });
    });
    return node;
  }

  function field(label, input) {
    var wrap = el("label", "iq-field");
    wrap.appendChild(el("span", null, label));
    wrap.appendChild(input);
    return wrap;
  }

  function categoryForm(state, handlers) {
    var form = keepKeys(el("form", "iq-form"));
    var drafts = state.drafts;
    var name = el("input");
    name.maxLength = 30;
    name.required = true;
    name.placeholder = "Job hunt";
    name.value = drafts.name || "";
    name.addEventListener("input", function () { drafts.name = name.value; });
    var about = el("textarea");
    about.maxLength = 200;
    about.rows = 3;
    about.required = true;
    about.placeholder = "Emails about my job applications, interviews and recruiters";
    about.value = drafts.description || "";
    about.addEventListener("input", function () { drafts.description = about.value; });
    form.appendChild(field("Name", name));
    form.appendChild(field("Describe it in one sentence", about));
    form.appendChild(el("div", "iq-hint", "AI reads each email's sender, subject and preview to decide."));
    form.appendChild(formActions("Add", handlers));
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      handlers.onAddCategory(name.value, about.value);
    });
    setTimeout(function () { if (!name.value) name.focus(); }, 0);
    return form;
  }

  function keyForm(state, handlers) {
    var form = keepKeys(el("form", "iq-form"));
    var key = el("input");
    key.type = "password";
    key.required = true;
    key.autocomplete = "off";
    key.placeholder = "gsk_…";
    form.appendChild(field("Groq API key", key));
    form.appendChild(el("div", "iq-hint",
      "Saved only in this browser. Used to sort mail into your own categories."));
    form.appendChild(formActions("Save key", handlers));
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      handlers.onSaveKey(key.value);
    });
    setTimeout(function () { key.focus(); }, 0);
    return form;
  }

  function formActions(label, handlers) {
    var row = el("div", "iq-form-actions");
    var cancel = el("button", "iq-link", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", function () { handlers.onForm(null); });
    var submit = el("button", "iq-connect iq-small", label);
    submit.type = "submit";
    row.appendChild(cancel);
    row.appendChild(submit);
    return row;
  }

  function customSection(state, handlers) {
    var frag = document.createDocumentFragment();
    var custom = state.custom || [];
    var total = custom.reduce(function (n, c) { return n + c.count; }, 0);
    frag.appendChild(groupHeader("mine", "My categories", total, state, handlers));
    if (isCollapsed(state, "mine")) return frag;
    var list = el("nav", "iq-list");
    list.setAttribute("aria-label", "My categories");
    custom.forEach(function (c) {
      var key = InboxIQ.CUSTOM_PREFIX + c.id;
      var item = navItem(customMeta(c), c.count, isOn(state, key), function () { handlers.onPick(key); });
      item.title = c.description;
      list.appendChild(item);
      if (isOn(state, key)) list.appendChild(inlineActions(state, handlers, key, c.name, c.description, c.count, c));
      appendSubs(list, InboxIQ.CUSTOM_PREFIX + c.id, state, handlers);
    });
    frag.appendChild(list);

    if (state.form === "category") {
      frag.appendChild(categoryForm(state, handlers));
    } else if (state.form === "key") {
      frag.appendChild(keyForm(state, handlers));
    } else {
      if (!custom.length) {
        frag.appendChild(el("div", "iq-note",
          "Make your own mailbox: name it, describe it, and AI fills it."));
      }
      if (state.sorting) frag.appendChild(aiBanner(state));
      var tools = el("div", "iq-tools");
      if (custom.length < (state.custom_max || 5)) {
        var add = el("button", "iq-link", "+ New category");
        add.type = "button";
        add.addEventListener("click", function () { handlers.onForm("category"); });
        tools.appendChild(add);
      }
      if (custom.length) {
        var sort = el("button", "iq-link iq-with-icon");
        sort.type = "button";
        sort.appendChild(InboxIQ.icon("sparkle", 12, 2.2));
        sort.appendChild(el("span", null, !state.ai_ready ? "Add AI key" : state.sorting ? "Sorting…" : "Sort with AI"));
        sort.disabled = state.busy;
        sort.addEventListener("click", function () {
          if (state.ai_ready) handlers.onSort();
          else handlers.onForm("key");
        });
        tools.appendChild(sort);
      }
      frag.appendChild(tools);
    }
    if (state.ai_note && !state.sorting) frag.appendChild(aiNote(state.ai_note));
    return frag;
  }

  // --- subcategories -----------------------------------------------------------
  //
  // A split category keeps its own page; its subcategories sit under it in the
  // list (closable like a group) and as chips at the top of its page. A
  // subcategory's page is "sub|<parent>|<id>"; "_other" holds the rest.

  var OTHER = "_other";

  function subView(parent, id) { return "sub|" + parent + "|" + id; }

  function parseSubView(view) {
    if (typeof view !== "string" || view.indexOf("sub|") !== 0) return null;
    var cut = view.lastIndexOf("|");
    return { parent: view.slice(4, cut), id: view.slice(cut + 1) };
  }

  function inParent(m, parent) {
    if (parent.indexOf(InboxIQ.CUSTOM_PREFIX) === 0) {
      return m.custom_category === parent.slice(InboxIQ.CUSTOM_PREFIX.length);
    }
    return m.category === parent;
  }

  function subOf(m, parent) { return (m.subs && m.subs[parent]) || null; }

  function parentLabel(state, parent) {
    var own = findCustom(state, parent);
    return own ? own.name : InboxIQ.categoryMeta(parent).label;
  }

  function subMeta(sub) {
    return sub.id === OTHER
      ? { label: "Other", tone: "gray", icon: "other" }
      : { label: sub.name, tone: "indigo", icon: "sparkle" };
  }

  function subItems(entry) {
    var items = entry.items.slice();
    if (entry.other > 0) items.push({ id: OTHER, name: "Other", count: entry.other });
    return items;
  }

  // In Gmail a picked mailbox stays in the list, highlighted, while its mail
  // shows on the right; its few actions sit in a row under it.
  function isOn(state, key) {
    return Boolean(state.listInGmail) && state.selected !== undefined && state.selected === key;
  }

  function actionLink(label, onClick, extra) {
    var button = el("button", "iq-link" + (extra ? " " + extra : ""), label);
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
  }

  function inlineActions(state, handlers, key, label, description, count, own) {
    if (state.splitting === key) return aiBanner(state, "AI is splitting this category");
    var row = el("div", "iq-inline");
    if (count >= (state.split_min || 6)) {
      var split = el("button", "iq-link iq-with-icon");
      split.type = "button";
      split.disabled = state.busy;
      split.appendChild(InboxIQ.icon("sparkle", 12, 2.2));
      split.appendChild(el("span", null, state.subs && state.subs[key] ? "Split again" : "Split with AI"));
      split.addEventListener("click", function () { handlers.onSplit(key, label, description); });
      row.appendChild(split);
    }
    if (own) row.appendChild(actionLink("Delete", function () { handlers.onRemoveCategory(own.id); }, "iq-delete"));
    return row.childNodes.length ? row : document.createDocumentFragment();
  }

  function subActions(state, handlers, parent, sub) {
    if (state.form === "rename:" + sub.id) return renameForm(sub, parent, handlers);
    var row = el("div", "iq-inline iq-inline-sub");
    row.appendChild(actionLink("Rename", function () { handlers.onForm("rename:" + sub.id); }));
    row.appendChild(actionLink("Delete", function () { handlers.onRemoveSub(parent, sub.id); }, "iq-delete"));
    return row;
  }

  function appendSubs(list, parent, state, handlers) {
    var entry = state.subs && state.subs[parent];
    if (!entry) return;
    var key = "sub:" + parent;
    var closed = isCollapsed(state, key);
    var toggle = el("button", "iq-subhead");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(!closed));
    var chevron = InboxIQ.icon("chevron", 10, 2.4);
    chevron.classList.add("iq-chevron");
    toggle.appendChild(chevron);
    toggle.appendChild(el("span", null, entry.items.length + " subcategories"));
    toggle.addEventListener("click", function () { handlers.onToggleGroup(key); });
    list.appendChild(toggle);
    if (closed) return;
    subItems(entry).forEach(function (s) {
      var key = subView(parent, s.id);
      var item = navItem(subMeta(s), s.count, isOn(state, key), function () { handlers.onPick(key); });
      item.classList.add("iq-sub");
      if (s.description) item.title = s.description;
      list.appendChild(item);
      if (isOn(state, key) && s.id !== OTHER) list.appendChild(subActions(state, handlers, parent, s));
    });
  }

  // Top of a category page: the split button, the progress while it runs, or
  // the subcategories once it has.
  function splitArea(state, handlers, parent, label, description, count) {
    if (state.splitting === parent) return aiBanner(state, "AI is splitting this category");
    var wrap = el("div", "iq-split");
    var entry = state.subs && state.subs[parent];
    var enough = count >= (state.split_min || 6);
    if (entry) {
      var chips = el("div", "iq-chips");
      subItems(entry).forEach(function (s) {
        var chip = el("button", "iq-chip");
        chip.type = "button";
        chip.appendChild(el("span", null, s.id === OTHER ? "Other" : s.name));
        chip.appendChild(el("span", "iq-chip-count", String(s.count)));
        if (s.description) chip.title = s.description;
        chip.addEventListener("click", function () { handlers.onPick(subView(parent, s.id)); });
        chips.appendChild(chip);
      });
      wrap.appendChild(chips);
    }
    if (enough) {
      var button = el("button", entry ? "iq-link iq-with-icon" : "iq-split-btn iq-with-icon");
      button.type = "button";
      button.disabled = state.busy;
      button.appendChild(InboxIQ.icon("sparkle", 12, 2.2));
      button.appendChild(el("span", null, entry ? "Split again" : "Split with AI"));
      button.addEventListener("click", function () { handlers.onSplit(parent, label, description); });
      wrap.appendChild(button);
      if (!entry) wrap.appendChild(el("div", "iq-hint", "AI suggests 2 to 4 smaller groups for these emails."));
    }
    return wrap.childNodes.length ? wrap : document.createDocumentFragment();
  }

  function subPage(state, handlers, where) {
    var frag = document.createDocumentFragment();
    var entry = state.subs && state.subs[where.parent];
    var sub = entry && subItems(entry).filter(function (s) { return s.id === where.id; })[0];
    var plabel = parentLabel(state, where.parent);

    var back = el("button", "iq-back");
    back.type = "button";
    back.appendChild(InboxIQ.icon("back", 14, 2));
    back.appendChild(el("span", null, plabel));
    back.addEventListener("click", function () { handlers.onPick(where.parent); });
    frag.appendChild(back);
    if (!sub) {
      frag.appendChild(el("div", "iq-note", "This subcategory no longer exists."));
      return frag;
    }

    var rows = InboxIQ.viewRows(state);

    var head = el("div", "iq-cat-head");
    var title = el("div", "iq-cat-title");
    title.appendChild(tile(subMeta(sub)));
    title.appendChild(paint(el("span", "iq-cat-name", sub.name), ink()));
    title.appendChild(el("span", "iq-cat-count", rows.length + (rows.length === 1 ? " message" : " messages")));
    if (sub.id !== OTHER) {
      var rename = iconButton("pencil", "Rename " + sub.name, function () {
        handlers.onForm("rename:" + sub.id);
      });
      rename.classList.add("iq-cat-edit");
      title.appendChild(rename);
      title.appendChild(iconButton("trash", "Delete " + sub.name, function () {
        handlers.onRemoveSub(where.parent, sub.id);
      }));
    }
    head.appendChild(title);
    var about = el("div", "iq-cat-about");
    about.appendChild(el("span", "iq-cat-about-label", "In " + plabel));
    about.appendChild(el("span", null, sub.id === OTHER
      ? "Emails that don't fit any of the subcategories."
      : sub.description));
    head.appendChild(about);
    frag.appendChild(head);

    if (state.form === "rename:" + sub.id) frag.appendChild(renameForm(sub, where.parent, handlers));

    if (!rows.length) {
      frag.appendChild(el("div", "iq-note", "No messages here right now."));
      return frag;
    }
    frag.appendChild(rowsOrNote(state, rows, handlers, function (m) {
      var s = subOf(m, where.parent);
      return s && s.reason;
    }));
    return frag;
  }

  function iconButton(icon, label, onClick) {
    var button = el("button", "iq-cat-delete");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.appendChild(InboxIQ.icon(icon, 14, 2));
    button.addEventListener("click", onClick);
    return button;
  }

  function renameForm(sub, parent, handlers) {
    var form = keepKeys(el("form", "iq-form"));
    var name = el("input");
    name.maxLength = 30;
    name.required = true;
    name.value = sub.name;
    form.appendChild(field("New name", name));
    form.appendChild(formActions("Save", handlers));
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      handlers.onRenameSub(parent, sub.id, name.value);
    });
    setTimeout(function () { name.focus(); name.select(); }, 0);
    return form;
  }

  function messageRows(rows, handlers, reasonOf) {
    var list = el("div", "iq-list");
    rows.forEach(function (m) {
      var button = el("button", "iq-msg");
      button.type = "button";
      var from = el("div", "iq-from");
      from.appendChild(paint(el("span", "iq-from-name", m.from_name || m.from || "Unknown sender"), ink()));
      from.appendChild(el("span", "iq-date", shortDate(m.date)));
      button.appendChild(from);
      button.appendChild(paint(el("div", "iq-subject", m.subject || "(no subject)"), ink()));
      if (m.due_label) button.appendChild(el("div", "iq-due", m.due_label));
      var reason = reasonOf && reasonOf(m);
      if (reason) button.appendChild(reasonChip(reason));
      button.addEventListener("click", function () { handlers.onOpen(m); });
      list.appendChild(button);
    });
    return list;
  }

  // The messages a view lists: a subcategory, one of the person's own
  // categories, a built-in one, or (null) all sorted mail.
  InboxIQ.viewRows = function (state, key) {
    var view = arguments.length > 1 ? key : state.view;
    if (view === undefined) return [];
    if (view === InboxIQ.NEEDS_KEY) return (state.messages || []).filter(function (m) { return m.needs_reply; });
    var agent = findAgent(state, view);
    if (agent) return agent.type === "brief" ? InboxIQ.briefRows(agent) : agent.found;
    var where = parseSubView(view);
    var own = findCustom(state, view);
    if (!where && !own && typeof view === "string" && view.indexOf(InboxIQ.CUSTOM_PREFIX) === 0) return [];
    return (state.messages || []).filter(function (m) {
      if (where) {
        if (!inParent(m, where.parent)) return false;
        var s = subOf(m, where.parent);
        return where.id === OTHER ? !s : Boolean(s && s.id === where.id);
      }
      if (own) return m.custom_category === own.id;
      return !view || m.category === view;
    });
  };

  // In Gmail the list itself shows on the right, in Gmail's own mail list (see
  // content.js); the panel only says so. The popup has no Gmail beside it, so
  // it lists the messages itself.
  function rowsOrNote(state, rows, handlers, reasonOf) {
    if (!state.listInGmail) return messageRows(rows, handlers, reasonOf);
    var shown = InboxIQ.gmailIds(rows).length;
    var text = shown === rows.length
      ? "Showing " + rows.length + (rows.length === 1 ? " email" : " emails") + " in Gmail on the right."
      : shown
        ? "Showing the newest " + shown + " of " + rows.length + " emails in Gmail on the right."
        : "Sort the inbox again to show these emails in Gmail.";
    var note = el("div", "iq-ai-note");
    note.appendChild(InboxIQ.icon("inbox", 11, 2.2));
    note.appendChild(el("span", null, text));
    return note;
  }

  // Gmail search finds one exact email by its Message-ID; {a b} means a OR b.
  // Kept to the newest 50 so the search stays a reasonable length.
  InboxIQ.GMAIL_LIST_MAX = 50;
  InboxIQ.gmailIds = function (rows) {
    return rows.map(function (m) { return m.rfc822_id; })
      .filter(function (id) { return id && /^[^\s"{}()]+$/.test(id); })
      .slice(0, InboxIQ.GMAIL_LIST_MAX);
  };
  InboxIQ.gmailQuery = function (rows) {
    var ids = InboxIQ.gmailIds(rows);
    if (!ids.length) return null;
    return "{" + ids.map(function (id) { return "rfc822msgid:" + id; }).join(" ") + "}";
  };

  function messageView(state, handlers) {
    var where = parseSubView(state.view);
    if (where) return subPage(state, handlers, where);
    var frag = document.createDocumentFragment();
    var shownAgent = findAgent(state, state.view);
    if (shownAgent) {
      var backTo = el("button", "iq-back");
      backTo.type = "button";
      backTo.appendChild(InboxIQ.icon("back", 14, 2));
      backTo.appendChild(el("span", null, shownAgent.name));
      backTo.addEventListener("click", function () { handlers.onPick(undefined); });
      frag.appendChild(backTo);
      frag.appendChild(agentDetails(state, handlers, shownAgent));
      var shownRows = InboxIQ.viewRows(state, state.view);
      frag.appendChild(shownRows.length
        ? messageRows(shownRows, handlers, function (m) { return m.reason; })
        : el("div", "iq-note", "Nothing found yet."));
      return frag;
    }
    if (state.view === InboxIQ.NEEDS_KEY) {
      var up = el("button", "iq-back");
      up.type = "button";
      up.appendChild(InboxIQ.icon("back", 14, 2));
      up.appendChild(el("span", null, NEEDS_META.label));
      up.addEventListener("click", function () { handlers.onPick(undefined); });
      frag.appendChild(up);
      frag.appendChild(needsList(state, handlers));
      return frag;
    }
    var category = state.view;
    var own = findCustom(state, category);
    var meta = own ? customMeta(own)
      : category ? InboxIQ.categoryMeta(category) : { label: "All sorted mail" };

    var back = el("button", "iq-back");
    back.type = "button";
    back.appendChild(InboxIQ.icon("back", 14, 2));
    back.appendChild(el("span", null, own ? "Back" : meta.label));
    back.addEventListener("click", function () { handlers.onPick(undefined); });
    frag.appendChild(back);

    var rows = InboxIQ.viewRows(state);

    if (own) {
      frag.appendChild(customHeader(own, rows.length, handlers));
      if (state.sorting) frag.appendChild(aiBanner(state));
      if (!rows.length && state.sorting) {
        frag.appendChild(skeleton());
        return frag;
      }
    } else {
      var action = category && InboxIQ.CATEGORY_ACTIONS[category];
      if (action) frag.appendChild(el("div", "iq-action", action));
    }
    if (category) {
      frag.appendChild(splitArea(state, handlers, own ? InboxIQ.CUSTOM_PREFIX + own.id : category,
        meta.label, own ? own.description : "", rows.length));
    }

    if (!rows.length) {
      frag.appendChild(el("div", "iq-note", own
        ? "Nothing here yet. Use Sort with AI to fill it."
        : "Nothing in this mailbox yet."));
      if (own) frag.appendChild(deleteButton(own, handlers));
      return frag;
    }
    frag.appendChild(rowsOrNote(state, rows, handlers, own ? function (m) { return m.custom_reason; } : null));
    if (own) frag.appendChild(deleteButton(own, handlers));
    return frag;
  }

  // Name, count and the person's own description, at the top of a category.
  function customHeader(category, count, handlers) {
    var wrap = el("div", "iq-cat-head");
    var title = el("div", "iq-cat-title");
    title.appendChild(tile(customMeta(category)));
    title.appendChild(paint(el("span", "iq-cat-name", category.name), ink()));
    title.appendChild(el("span", "iq-cat-count", count + (count === 1 ? " message" : " messages")));
    var remove = el("button", "iq-cat-delete");
    remove.type = "button";
    remove.title = "Delete this category";
    remove.setAttribute("aria-label", "Delete " + category.name);
    remove.appendChild(InboxIQ.icon("trash", 14, 2));
    remove.addEventListener("click", function () { handlers.onRemoveCategory(category.id); });
    title.appendChild(remove);
    wrap.appendChild(title);
    var about = el("div", "iq-cat-about");
    about.appendChild(el("span", "iq-cat-about-label", "Your description"));
    about.appendChild(el("span", null, category.description));
    wrap.appendChild(about);
    return wrap;
  }

  function reasonChip(reason) {
    var chip = el("div", "iq-reason");
    chip.appendChild(InboxIQ.icon("sparkle", 10, 2.4));
    chip.appendChild(el("span", null, reason));
    return chip;
  }

  // Shown while the model works: a spinner, and a bar once the worker has
  // reported how many messages it is checking.
  function aiBanner(state, text) {
    var p = state.ai_progress;
    var banner = el("div", "iq-ai-banner");
    banner.setAttribute("role", "status");
    var top = el("div", "iq-ai-top");
    top.appendChild(el("span", "iq-spinner"));
    top.appendChild(el("span", "iq-ai-text", text || "AI is sorting your mail"));
    if (p && p.total) top.appendChild(el("span", "iq-ai-count", p.done + "/" + p.total));
    banner.appendChild(top);
    var bar = el("div", p && p.total ? "iq-progress" : "iq-progress iq-progress-busy");
    var fill = el("span");
    if (p && p.total) fill.style.width = Math.round((p.done / p.total) * 100) + "%";
    bar.appendChild(fill);
    banner.appendChild(bar);
    return banner;
  }

  function aiNote(text) {
    var note = el("div", "iq-ai-note");
    note.appendChild(InboxIQ.icon("sparkle", 11, 2.4));
    note.appendChild(el("span", null, text));
    return note;
  }

  function skeleton() {
    var list = el("div", "iq-list");
    list.setAttribute("aria-hidden", "true");
    for (var i = 0; i < 3; i++) {
      var row = el("div", "iq-skel-row");
      row.appendChild(el("span", "iq-skel iq-skel-a"));
      row.appendChild(el("span", "iq-skel iq-skel-b"));
      row.appendChild(el("span", "iq-skel iq-skel-c"));
      list.appendChild(row);
    }
    return list;
  }

  function deleteButton(category, handlers) {
    var button = el("button", "iq-link iq-delete", "Delete this category");
    button.type = "button";
    // One click deletes. Messages only lose this extra category; they stay
    // in their normal mailboxes, so nothing is lost. (No confirm dialog:
    // Chrome does not show those reliably from extension pages.)
    button.addEventListener("click", function () { handlers.onRemoveCategory(category.id); });
    return button;
  }

  // Shared by the Gmail panel and the toolbar popup: the custom-category part
  // of the view state, and the clicks that change it.
  InboxIQ.applyCustom = function (state, reply) {
    state.custom = reply.custom || [];
    state.custom_max = reply.custom_max || 5;
    state.ai_ready = Boolean(reply.ai_ready);
    if (reply.ai_error !== undefined) {
      var matched = state.custom.reduce(function (n, c) { return n + c.count; }, 0);
      state.ai_note = reply.ai_error || ("AI put " + matched + " messages in your categories.");
    }
    state.agents = reply.agents || [];
    state.agents_max = reply.agents_max || 10;
    if (typeof state.selected === "string" && state.selected.indexOf(InboxIQ.AGENT_PREFIX) === 0 && !findAgent(state, state.selected)) {
      state.selected = undefined; // that agent was deleted
    }
    if (findAgent(state, state.view) === null && typeof state.view === "string" && state.view.indexOf(InboxIQ.AGENT_PREFIX) === 0) {
      state.view = undefined;
    }
    state.needs_count = reply.needs_count || 0;
    state.needs_checked = Boolean(reply.needs_checked);
    if (reply.needs_error !== undefined) state.needs_note = reply.needs_error || "";
    state.subs = reply.subs || {};
    state.split_min = reply.split_min || 6;
    if (state.view && String(state.view).indexOf(InboxIQ.CUSTOM_PREFIX) === 0 && !findCustom(state, state.view)) {
      state.view = undefined; // that category was deleted
    }
    var picked = parseSubView(state.selected);
    if (picked && !(state.subs[picked.parent] && subItems(state.subs[picked.parent]).some(function (s) { return s.id === picked.id; }))) {
      state.selected = picked.parent;
    }
    if (typeof state.selected === "string" && state.selected.indexOf(InboxIQ.CUSTOM_PREFIX) === 0 && !findCustom(state, state.selected)) {
      state.selected = undefined;
    }
    var where = parseSubView(state.view);
    if (where && !state.subs[where.parent]) {
      // The split (or its parent) is gone: show the parent, or the list.
      state.view = where.parent.indexOf(InboxIQ.CUSTOM_PREFIX) === 0 && !findCustom(state, where.parent)
        ? undefined : where.parent;
    }
  };

  InboxIQ.customHandlers = function (state, send, render) {
    return {
      onForm: function (which) { state.form = which; state.error = ""; render(); },
      onAddCategory: function (name, description) {
        send({ type: "custom:add", name: name, description: description }, function (reply) {
          state.form = null;
          state.drafts = {};
          // A new category is checked against the scan straight away when a
          // key is already saved; otherwise ask for the key next.
          if (reply.ai_ready) send({ type: "custom:sort" });
          else { state.form = "key"; render(); }
        });
      },
      // The category leaves the view at once; the worker's reply then
      // confirms it (or brings it back with an error if the delete failed).
      onRemoveCategory: function (id) {
        console.log("[InboxIQ] delete category", id);
        state.custom = (state.custom || []).filter(function (c) { return c.id !== id; });
        state.messages = (state.messages || []).map(function (m) {
          return m.custom_category === id ? Object.assign({}, m, { custom_category: null, custom_reason: null }) : m;
        });
        state.view = undefined;
        state.selected = undefined;
        send({ type: "custom:remove", id: id }, function (reply) {
          console.log("[InboxIQ] deleted; categories left:", (reply.custom || []).length);
          render();
        });
      },
      onSaveKey: function (key) {
        send({ type: "ai:key", key: key }, function (reply) {
          state.form = null;
          if (reply.ai_ready && (reply.custom || []).length) send({ type: "custom:sort" });
          else if (reply.ai_ready) send({ type: "needs:check" });
          else render();
        });
      },
      onSort: function () { send({ type: "custom:sort" }); },
      // Read the inbox again first, so mail that came in since the last sort
      // is checked too; the scan then sorts and runs Needs reply itself.
      onNeedsCheck: function () { send({ type: "scan" }); },
      onAddAgent: function (agent) {
        send({ type: "agents:add", agent: agent }, function () {
          state.form = null;
          ["agent_type", "agent_name", "agent_about", "agent_from", "agent_words", "agent_time"].forEach(function (k) { delete state.drafts[k]; });
          render();
        });
      },
      // Picking an agent shows its finds; they are no longer new once seen.
      onPickAgent: function (agent) {
        var key = InboxIQ.AGENT_PREFIX + agent.id;
        if (state.listInGmail) state.selected = state.selected === key ? undefined : key;
        else state.view = key;
        state.form = null;
        render();
        if (agent.unseen) send({ type: "agents:seen", id: agent.id });
      },
      onAgentKind: function (kind) { state.drafts.agent_type = kind; render(); },
      onMakeBrief: function (id) {
        state.agentsRunning = true;
        render();
        send({ type: "agents:brief", id: id }, function () { state.agentsRunning = false; render(); });
      },
      onRunAgents: function () {
        state.agentsRunning = true;
        render();
        send({ type: "agents:run" }, function () { state.agentsRunning = false; render(); });
      },
      onPauseAgent: function (id, paused) { send({ type: "agents:pause", id: id, paused: paused }); },
      onRemoveAgent: function (id) {
        if (state.selected === InboxIQ.AGENT_PREFIX + id) state.selected = undefined;
        if (state.view === InboxIQ.AGENT_PREFIX + id) state.view = undefined;
        send({ type: "agents:remove", id: id });
      },
      onSplit: function (parent, label, description) {
        if (!state.ai_ready) {
          // The key form lives on the mailbox list.
          state.view = undefined;
          state.form = "key";
          render();
          return;
        }
        send({ type: "sub:split", parent: parent, label: label, description: description });
      },
      onRenameSub: function (parent, id, name) {
        send({ type: "sub:rename", parent: parent, id: id, name: name }, function () {
          state.form = null;
          render();
        });
      },
      // Like a category: gone from the view at once, the reply confirms it.
      onRemoveSub: function (parent, id) {
        if (state.listInGmail) state.selected = parent;
        else state.view = parent;
        state.form = null;
        send({ type: "sub:remove", parent: parent, id: id });
      },
      onToggleGroup: function (key) {
        state.collapsed = Object.assign({}, state.collapsed);
        state.collapsed[key] = !state.collapsed[key];
        state.groupsChosen = true;
        try { chrome.storage.local.set({ inboxiq_collapsed: state.collapsed }); } catch (err) {}
        render();
      },
    };
  };

  // The groups the person opened or closed last time, shared by panel and popup.
  InboxIQ.loadGroups = function (state, render) {
    try {
      chrome.storage.local.get("inboxiq_collapsed").then(function (stored) {
        if (!stored || !stored.inboxiq_collapsed) return;
        state.collapsed = stored.inboxiq_collapsed;
        state.groupsChosen = true;
        render();
      }, function () {});
    } catch (err) {
      // No extension storage (a plain page preview): groups start open.
    }
  };

  // How replies should sound, as the person picked it last time. The first
  // choice of each is the default; the worker checks the values again.
  InboxIQ.REPLY_STYLE = {
    tone: [["friendly", "Friendly"], ["formal", "Formal"]],
    length: [["short", "Short"], ["detailed", "Detailed"]],
  };

  InboxIQ.loadReplyStyle = function (state, render) {
    try {
      chrome.storage.local.get("inboxiq_reply_style").then(function (stored) {
        var saved = (stored && stored.inboxiq_reply_style) || {};
        Object.keys(InboxIQ.REPLY_STYLE).forEach(function (key) {
          var known = InboxIQ.REPLY_STYLE[key].some(function (c) { return c[0] === saved[key]; });
          if (known) state.replyStyle[key] = saved[key];
        });
        render();
      }, function () {});
    } catch (err) {
      // No extension storage (a plain page preview): the defaults stay.
    }
  };

  InboxIQ.saveReplyStyle = function (style) {
    try { chrome.storage.local.set({ inboxiq_reply_style: style }); } catch (err) {}
  };

  // Progress of a running model sort, written by the worker after each batch.
  InboxIQ.watchProgress = function (state, render) {
    try {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== "local" || !changes.inboxiq_ai_progress) return;
        state.ai_progress = changes.inboxiq_ai_progress.newValue || null;
        if (state.sorting || state.splitting || state.checking) render();
      });
    } catch (err) {
      // No extension storage (a plain page preview): the bar stays indeterminate.
    }
  };

  // --- reply drafts ------------------------------------------------------------
  //
  // Shown while an email is open in Gmail. The draft stays editable here; it
  // only reaches Gmail's reply box when the person inserts it, and they send it.

  function replyCard(state, handlers) {
    var reply = state.reply;
    var card = el("section", "iq-reply");
    card.setAttribute("aria-label", "Reply draft");
    // Opened from Needs reply: say what the email is waiting for.
    var waiting = (state.messages || []).filter(function (m) {
      return m.needs_reply && m.thread_id === state.openThread;
    })[0];
    if (waiting && waiting.needs_reason) card.appendChild(reasonChip(waiting.needs_reason));
    (state.agents || []).forEach(function (agent) {
      var hit = agent.found.filter(function (f) { return f.thread_id === state.openThread; })[0];
      if (hit && hit.reason) card.appendChild(reasonChip(agent.name + ": " + hit.reason));
    });
    if (!reply) {
      card.appendChild(noteField(state, handlers));
      card.appendChild(styleRow(state, handlers));
      var start = el("button", "iq-split-btn iq-with-icon");
      start.type = "button";
      start.appendChild(InboxIQ.icon("sparkle", 12, 2.2));
      start.appendChild(el("span", null, state.ai_ready ? "Draft reply with AI" : "Add AI key to draft replies"));
      start.addEventListener("click", handlers.onDraft);
      card.appendChild(start);
      return card;
    }
    if (reply.loading) {
      card.appendChild(aiBanner({}, "AI is writing a reply"));
      return card;
    }
    if (reply.error) {
      card.appendChild(el("div", "iq-note iq-error", reply.error));
      card.appendChild(noteField(state, handlers));
      card.appendChild(styleRow(state, handlers));
      card.appendChild(replyActions(handlers, false));
      return card;
    }
    if (!reply.needs_reply) card.appendChild(aiNote("This looks automatic; it may not need a reply."));
    var box = keepKeys(el("textarea", "iq-reply-text"));
    box.rows = 8;
    box.value = reply.text;
    box.setAttribute("aria-label", "Reply to " + (reply.to || "the sender"));
    box.addEventListener("input", function () { handlers.onDraftEdit(box.value); });
    card.appendChild(field(reply.to ? "Reply to " + reply.to : "Reply", box));
    card.appendChild(noteField(state, handlers));
    if ((reply.options || []).length) card.appendChild(optionChips(reply.options, handlers));
    card.appendChild(styleRow(state, handlers));
    card.appendChild(replyActions(handlers, true));
    if (reply.note) card.appendChild(el("div", "iq-hint", reply.note));
    return card;
  }

  // Optional: what the person wants the reply to say. Kept for Redraft.
  function noteField(state, handlers) {
    var note = keepKeys(el("textarea"));
    note.rows = 2;
    note.maxLength = 300;
    note.placeholder = "Yes, but Friday works better";
    note.value = state.replyNote || "";
    note.addEventListener("input", function () { handlers.onDraftNote(note.value); });
    return field("What to say (optional)", note);
  }

  // The model's suggestions for what else to say; one click redrafts with it.
  function optionChips(options, handlers) {
    var row = el("div", "iq-chips iq-reply-options");
    row.setAttribute("aria-label", "Other things to say");
    options.forEach(function (text) {
      var chip = el("button", "iq-chip", text);
      chip.type = "button";
      chip.addEventListener("click", function () { handlers.onPickOption(text); });
      row.appendChild(chip);
    });
    return row;
  }

  // Tone and length, one choice each. Changing one rewrites a draft on screen.
  function styleRow(state, handlers) {
    var row = el("div", "iq-reply-style");
    [["tone", "Tone"], ["length", "Length"]].forEach(function (pair) {
      var group = el("div", "iq-chips iq-seg");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", pair[1]);
      group.appendChild(el("span", "iq-seg-label", pair[1]));
      InboxIQ.REPLY_STYLE[pair[0]].forEach(function (choice) {
        var on = state.replyStyle[pair[0]] === choice[0];
        var chip = el("button", "iq-chip" + (on ? " is-on" : ""), choice[1]);
        chip.type = "button";
        chip.setAttribute("aria-pressed", on ? "true" : "false");
        chip.addEventListener("click", function () { handlers.onReplyStyle(pair[0], choice[0]); });
        group.appendChild(chip);
      });
      row.appendChild(group);
    });
    return row;
  }

  function replyActions(handlers, ready) {
    var row = el("div", "iq-form-actions iq-reply-actions");
    function link(label, onClick) {
      var button = el("button", "iq-link", label);
      button.type = "button";
      button.addEventListener("click", onClick);
      row.appendChild(button);
    }
    link("Close", handlers.onCloseDraft);
    link("Redraft", handlers.onDraft);
    if (ready) {
      link("Copy", handlers.onCopyDraft);
      var insert = el("button", "iq-connect iq-small", "Insert into Gmail");
      insert.type = "button";
      insert.addEventListener("click", handlers.onInsertDraft);
      row.appendChild(insert);
    }
    return row;
  }

  // The panel and the worker are separate pieces of the extension; after an
  // update, an old worker does not know the new requests until reloaded.
  InboxIQ.friendlyError = function (message) {
    return message === "Unknown request."
      ? "InboxIQ was updated. Reload it in chrome://extensions, then refresh Gmail."
      : message;
  };

  // state: { connected, busy, status, error, counts, messages, view, scanned }
  InboxIQ.renderPanel = function (root, state, handlers) {
    // A redraw must not take the message box away from someone typing.
    var active = root.getRootNode && root.getRootNode().activeElement;
    var typing = active && root.contains(active) && active.getAttribute("data-focus")
      ? { key: active.getAttribute("data-focus"), start: active.selectionStart, end: active.selectionEnd } : null;
    var oldThread = root.querySelector(".iq-scroll");
    // A scroll to the bottom still waiting from the last redraw counts as being there.
    // state.followNow: something was just added to the chat from elsewhere
    // (a heads-up button), so the chat moves down to show it.
    // root.__atEnd: whether the person was last at the bottom of the chat, kept by
    // its scroll listener, so content that grows after a scroll does not count
    // as scrolling up.
    var atEnd = root.__atEnd !== undefined ? root.__atEnd
      : !oldThread || oldThread.scrollHeight - oldThread.scrollTop - oldThread.clientHeight < 40;
    var stuck = state.followNow || root.__follow || !oldThread || atEnd;
    var keepAt = oldThread ? oldThread.scrollTop : 0;
    state.followNow = false;

    root.textContent = "";
    root.appendChild(head(state, handlers));
    var talking = Boolean(handlers.onDotSay) && state.connected;
    if (talking) root.appendChild(tabs(state, handlers));
    // Everything under the header scrolls on its own, so the header and the
    // Dot's message box stay put.
    var page = el("div", "iq-scroll");
    root.appendChild(page);
    var onDot = talking && (state.tab || "dot") === "dot";
    if (onDot) {
      if (state.error) page.appendChild(el("div", "iq-note iq-error", state.error));
      if (state.openThread) page.appendChild(replyCard(state, handlers));
      page.appendChild(dotView(state, handlers));
      root.appendChild(dotComposer(state, handlers));
      // Follow the conversation down unless the person scrolled up to read;
      // when today's list has just opened, show it instead.
      page.addEventListener("scroll", function () {
        root.__atEnd = page.scrollHeight - page.scrollTop - page.clientHeight < 40;
      });
      // On the first draw the panel's stylesheet may still be loading, so the
      // box does not scroll yet and a scroll does nothing; wait for it.
      var tries = 0;
      var whenReady = function (go) {
        if (!page.isConnected) return;
        var ready = page.clientHeight && getComputedStyle(page).overflowY !== "visible";
        if (!ready && tries++ < 50) return setTimeout(function () { whenReady(go); }, 100);
        go();
      };
      if (state.todoTop) {
        state.todoTop = false;
        root.__follow = false;
        setTimeout(function () { whenReady(function () {
          // to the to-do list itself, which sits under the Today block
          var list = page.querySelector(".iq-todo");
          page.scrollTop = list ? Math.max(0, list.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop - 8) : 0;
        }); }, 0);
      } else if (stuck) {
        root.__follow = true;
        setTimeout(function () {
          whenReady(function () {
            page.scrollTop = page.scrollHeight;
            root.__follow = false;
            root.__atEnd = true;
            // Cards and fonts can still grow the chat a moment later.
            setTimeout(function () {
              if (page.isConnected && root.__atEnd) page.scrollTop = page.scrollHeight;
            }, 400);
          });
        }, 0);
      } else {
        // A redraw keeps the place of someone reading further up.
        setTimeout(function () { whenReady(function () { page.scrollTop = keepAt; }); }, 0);
      }
      var input = typing && Array.prototype.filter.call(root.querySelectorAll("[data-focus]"),
        function (n) { return n.getAttribute("data-focus") === typing.key; })[0];
      if (input) {
        input.focus();
        try { input.setSelectionRange(typing.start, typing.end); } catch (err) { /* nothing to restore */ }
      }
      return;
    }
    root.__atEnd = true; // back on the Dot tab, start at the newest message
    root = page;

    if (state.error) root.appendChild(el("div", "iq-note iq-error", state.error));

    if (!state.connected) {
      root.appendChild(el("div", "iq-note",
        "Sort this inbox into bills, codes, security notices and the rest."));
      var connect = el("button", "iq-connect", "Connect Gmail");
      connect.type = "button";
      connect.disabled = state.busy;
      connect.addEventListener("click", handlers.onConnect);
      root.appendChild(connect);
      return;
    }

    if (state.openThread) root.appendChild(replyCard(state, handlers));

    if (state.view === undefined) root.appendChild(mailboxView(state, handlers));
    else root.appendChild(messageView(state, handlers));
  };
})(window.InboxIQ);
