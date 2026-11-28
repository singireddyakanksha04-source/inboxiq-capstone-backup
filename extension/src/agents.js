// Agents: standing jobs that keep watching the inbox in the background.
//
// The person sets a job once ("tell me when a recruiter writes to me"); the
// worker wakes every few minutes, reads only the mail that is new since the
// last run, and checks it against each agent. Rules go first and cost nothing
// (sender, words in the subject or preview); a job described in a sentence is
// then checked by the model on sender, subject and preview only. What an
// agent finds waits in its list for the person. Agents only read: nothing is
// sent, labelled, moved or deleted.
(function (InboxIQ) {
  InboxIQ.AGENT_PREFIX = "agent:";   // mailbox key of an agent's finds
  InboxIQ.MAX_AGENTS = 10;
  InboxIQ.AGENT_PERIOD_MIN = 15;     // how often the worker wakes
  InboxIQ.AGENT_FIRST_LOOK = 50;     // a new agent checks this many recent emails
  InboxIQ.AGENT_DAILY_CALLS = 40;    // model requests per agent per day
  InboxIQ.AGENT_FOUND_MAX = 50;      // finds kept per agent
  InboxIQ.AGENT_LOG_MAX = 30;        // log lines kept per agent
  var PREVIEW_CHARS = 300;
  var REASON_CHARS = 120;

  function clean(text, max) {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
  }

  // "recruiter, interview;  offer" -> ["recruiter", "interview", "offer"]
  InboxIQ.agentWords = function (text) {
    return String(text || "").split(/[,;\n]+/).map(function (w) { return clean(w, 40).toLowerCase(); })
      .filter(function (w, i, all) { return w && all.indexOf(w) === i; }).slice(0, 10);
  };

  // A watch job from the form, checked. Needs a name and at least one of
  // sender, words or a sentence; throws a message that is safe to show.
  InboxIQ.cleanWatchJob = function (input) {
    input = input || {};
    var job = {
      name: clean(input.name, 30),
      from: clean(input.from, 80).toLowerCase(),
      words: InboxIQ.agentWords(input.words),
      about: clean(input.about, 200),
    };
    if (!job.name) throw new Error("Give the agent a name of up to 30 characters.");
    if (!job.from && !job.words.length && !job.about) {
      throw new Error("Tell the agent what to watch for: a sender, some words, or a sentence.");
    }
    if (job.about && job.about.length < 5) throw new Error("Describe what to watch for in a full sentence.");
    return job;
  };

  // The free first step. A sender or words, when given, must be there; a
  // message that passes and has no sentence to check against is a find.
  InboxIQ.watchRules = function (job, m, me) {
    var sender = String(m.sender || "").toLowerCase();
    if (me && sender.indexOf(String(me).toLowerCase()) !== -1) return { pass: false };
    if (job.from && sender.indexOf(job.from) === -1) return { pass: false };
    var text = (String(m.subject || "") + " " + String(m.snippet || "")).toLowerCase();
    var hit = job.words.filter(function (w) { return text.indexOf(w) !== -1; })[0];
    if (job.words.length && !hit) return { pass: false };
    var reason = hit ? "Mentions “" + hit + "”" : job.from ? "From " + (m.from_name || job.from) : "";
    return { pass: true, decided: !job.about, reason: reason };
  };

  var WATCH_SYSTEM =
    "You check new emails against a watch rule the user set, in their own words. For each " +
    "email you get the sender, the subject and a short preview. Say whether the email is " +
    "what the user asked to be told about. Follow the user's words closely: if they ask for " +
    "a person writing to them, automated alerts, digests and newsletters do not count. " +
    "Prefer false over a weak guess. Give a short reason (under 12 words) that names who " +
    "wrote and what they want, like \"Raja offers a Python Lead role in Irving\".\n" +
    'Reply with JSON only: {"results": [{"i": <email number>, "match": <true or false>, ' +
    '"reason": <short string>}]}';
  InboxIQ.WATCH_SYSTEM = WATCH_SYSTEM;

  InboxIQ.watchPrompt = function (job, messages) {
    var lines = ["Watch rule: " + job.about, "\nEmails:"];
    messages.forEach(function (m, i) {
      lines.push("[" + i + "] From: " + (m.sender || m.from_name || "") +
        "\n    Subject: " + (m.subject || "") +
        "\n    Preview: " + clean(m.snippet, PREVIEW_CHARS));
    });
    return lines.join("\n");
  };

  // One { match, reason } per message, in order. Only an explicit true counts.
  InboxIQ.watchBatch = async function (key, job, messages, first) {
    var data = await InboxIQ.ask(key, WATCH_SYSTEM, InboxIQ.watchPrompt(job, messages), 0, first);
    var out = messages.map(function () { return { match: false, reason: "" }; });
    var rows = data && Array.isArray(data.results) ? data.results : [];
    rows.forEach(function (row) {
      if (!row || typeof row !== "object") return;
      var i = parseInt(row.i, 10);
      if (!(i >= 0 && i < messages.length) || row.match !== true) return;
      out[i] = { match: true, reason: clean(row.reason, REASON_CHARS) };
    });
    return out;
  };

  // --- daily brief ---------------------------------------------------------------
  //
  // Once a day, at the time the person picks, the brief agent reads the inbox
  // again and puts together what needs them: emails waiting on a reply, bills
  // and security notices, new mail from people, and what the other agents
  // found. The list is built here; the model only turns it into a few plain
  // sentences, from subjects and reasons, never full emails.

  InboxIQ.BRIEF_HOURS = 24;          // "new" means the last day
  InboxIQ.BRIEF_TOP = 5;             // items per section

  // "8:00", "08:30" -> "08:00"; anything else is refused.
  InboxIQ.cleanBriefJob = function (input) {
    input = input || {};
    var name = clean(input.name, 30) || "Morning brief";
    var match = /^(\d{1,2}):(\d{2})$/.exec(clean(input.time, 5) || "08:00");
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) throw new Error("Pick a time like 08:00.");
    return { name: name, time: ("0" + Number(match[1])).slice(-2) + ":" + match[2] };
  };

  // Due when today's time has passed and today's brief is not made yet.
  InboxIQ.briefDue = function (agent, now) {
    now = now || Date.now();
    var parts = String((agent.job && agent.job.time) || "08:00").split(":");
    var at = new Date(now);
    at.setHours(Number(parts[0]), Number(parts[1]), 0, 0);
    return now >= at.getTime() && (agent.brief || {}).day !== InboxIQ.agentToday(now);
  };

  var PEOPLE = ["personal", "other", "uncategorized"];
  // Bills and account safety. "alert" is left out: it also holds job,
  // listing and social alerts, which are not urgent.
  var URGENT = ["bill", "security"];

  function line(m, why) {
    return { id: m.id, thread_id: m.thread_id, rfc822_id: m.rfc822_id, from_name: m.from_name,
      subject: m.subject, date: m.date, reason: why || "" };
  }

  // The brief's sections from the decorated scan (messages carry
  // needs_reply) and the agents' finds.
  InboxIQ.briefParts = function (messages, agents, now) {
    now = now || Date.now();
    var since = now - InboxIQ.BRIEF_HOURS * 3600 * 1000;
    var fresh = messages.filter(function (m) { return (m.date || 0) >= since; });
    var reply = messages.filter(function (m) { return m.needs_reply; });
    var urgent = fresh.filter(function (m) { return URGENT.indexOf(m.category) !== -1; });
    var people = fresh.filter(function (m) {
      return PEOPLE.indexOf(m.category) !== -1 && !m.needs_reply;
    });
    var found = [];
    (agents || []).forEach(function (a) {
      if (a.type !== "watch") return;
      a.found.forEach(function (f) {
        if ((f.found_at || 0) >= since) found.push(line(f, a.name + ": " + (f.reason || "")));
      });
    });
    var top = function (list, why) {
      return list.slice(0, InboxIQ.BRIEF_TOP).map(function (m) { return line(m, why ? why(m) : ""); });
    };
    return {
      reply: { count: reply.length, items: top(reply, function (m) { return m.needs_reason; }) },
      urgent: { count: urgent.length, items: top(urgent, function (m) { return m.category; }) },
      people: { count: people.length, items: top(people) },
      found: { count: found.length, items: found.slice(0, InboxIQ.BRIEF_TOP) },
    };
  };

  // "2 need a reply, 1 bill or security notice, 4 from people" for the notification.
  InboxIQ.briefHeadline = function (parts) {
    var bits = [];
    if (parts.reply.count) bits.push(parts.reply.count + (parts.reply.count === 1 ? " needs a reply" : " need a reply"));
    if (parts.urgent.count) bits.push(parts.urgent.count + (parts.urgent.count === 1 ? " bill or security notice" : " bills or security notices"));
    if (parts.people.count) bits.push(parts.people.count + " new from people");
    if (parts.found.count) bits.push(parts.found.count + " found by agents");
    return bits.length ? bits.join(", ") + "." : "Nothing new needs you today.";
  };

  var BRIEF_SYSTEM =
    "You write the user's short morning email brief from a list InboxIQ prepared: emails " +
    "waiting on their reply, bills and security notices, new mail from people, and what their agents " +
    "found. Write 2 to 4 plain sentences, most important first: who is waiting on the user " +
    "and for what, then anything with money or account safety. Name senders. Use only what " +
    "the list says; never make up dates, amounts or details. If the list is empty, say there " +
    "is nothing that needs them.\n" +
    'Reply with JSON only: {"brief": <the sentences>}';
  InboxIQ.BRIEF_SYSTEM = BRIEF_SYSTEM;

  InboxIQ.briefPrompt = function (parts) {
    var out = [];
    [["reply", "Waiting on your reply"], ["urgent", "Bills and security"], ["people", "New from people"],
     ["found", "Found by agents"]].forEach(function (pair) {
      var part = parts[pair[0]];
      out.push(pair[1] + " (" + part.count + "):");
      part.items.forEach(function (m) {
        out.push("- " + (m.from_name || "Someone") + ": " + clean(m.subject, 120) + (m.reason ? " (" + clean(m.reason, 120) + ")" : ""));
      });
    });
    return out.join("\n");
  };

  InboxIQ.briefText = async function (key, parts) {
    var data = await InboxIQ.ask(key, BRIEF_SYSTEM, InboxIQ.briefPrompt(parts));
    return clean(data && data.brief, 700);
  };

  // Model requests left today for one agent; the count resets each day.
  InboxIQ.agentToday = function (now) {
    var d = new Date(now || Date.now());
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  };
  InboxIQ.agentCallsLeft = function (agent, now) {
    var calls = agent.calls || {};
    var used = calls.day === InboxIQ.agentToday(now) ? calls.count || 0 : 0;
    return Math.max(0, InboxIQ.AGENT_DAILY_CALLS - used);
  };

  // --- follow-ups: mail the person sent that nobody answered -----------------
  InboxIQ.FOLLOW_DAYS = 3;        // a sent email waits this long before it is a follow-up
  InboxIQ.FOLLOW_WINDOW = 21;     // and is looked for this many days back
  InboxIQ.FOLLOW_MAX = 5;
  var NO_REPLY = /(^|[._+-])(no-?reply|do-?not-?reply|notifications?|mailer-daemon|bounce)([._+-]|@)/i;

  function head(msg, name) {
    var list = (msg && msg.payload && msg.payload.headers) || [];
    for (var i = 0; i < list.length; i++) if (list[i].name.toLowerCase() === name) return list[i].value || "";
    return "";
  }
  function addressOf(raw) {
    var m = /<([^>]+)>/.exec(raw || "");
    return (m ? m[1] : String(raw || "")).trim().toLowerCase();
  }
  function nameOf(raw) {
    var m = /<([^>]+)>/.exec(raw || "");
    var name = m ? raw.slice(0, m.index).trim().replace(/^"|"$/g, "") : "";
    return name || addressOf(raw);
  }

  // Gmail threads (metadata format) -> the ones whose newest message is the
  // person's own, sent to someone else at least FOLLOW_DAYS ago. Oldest wait first.
  InboxIQ.followPick = function (threads, me, now) {
    me = String(me || "").toLowerCase();
    now = now || Date.now();
    var out = [];
    (threads || []).forEach(function (t) {
      var all = ((t && t.messages) || []).filter(function (m) { return (m.labelIds || []).indexOf("DRAFT") === -1; });
      var last = all[all.length - 1];
      if (!last || addressOf(head(last, "from")) !== me) return;
      var to = String(head(last, "to")).split(",").map(function (a) { return a.trim(); })
        .filter(function (a) { var ad = addressOf(a); return ad && ad !== me && !NO_REPLY.test(ad); })[0];
      if (!to) return;
      var at = Number(last.internalDate) || 0;
      var days = Math.floor((now - at) / 86400000);
      if (days < InboxIQ.FOLLOW_DAYS || days > InboxIQ.FOLLOW_WINDOW) return;
      out.push({ id: last.id, thread_id: t.id, to: to, to_name: nameOf(to), subject: clean(head(last, "subject"), 200),
        date: at, days: days });
    });
    return out.sort(function (a, b) { return a.date - b.date; }).slice(0, InboxIQ.FOLLOW_MAX);
  };

  // The follow-up email's text, ready to edit on its card.
  InboxIQ.followBody = function (item, myName) {
    var first = String(item.to_name || "").split(/[\s@]/)[0];
    return (first ? "Hi " + first + ",\n\n" : "Hi,\n\n") +
      "Just following up on my email" + (item.subject ? " about “" + item.subject.replace(/^(re|fwd?):\s*/i, "") + "”" : "") +
      ". Could you let me know when you get a chance?\n\nThanks" + (myName ? ",\n" + myName : "");
  };

  // --- alerts: bills and security notices as they arrive --------------------
  InboxIQ.ALERTS_DAILY = 8;
  InboxIQ.ALERTS_PER_RUN = 3;
  // New messages -> the ones worth a notification, not already sent today.
  InboxIQ.alertPick = function (messages, sent) {
    return (messages || []).filter(function (m) {
      return URGENT.indexOf(m.category) !== -1 && (sent || []).indexOf(m.id) === -1;
    }).slice(0, InboxIQ.ALERTS_PER_RUN);
  };
})(self.InboxIQ || (self.InboxIQ = {}));
