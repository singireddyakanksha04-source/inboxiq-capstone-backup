// The Dot: one assistant that runs InboxIQ for the person.
//
// The person talks to it in plain words ("what needs me today?", "remind me
// Friday at 9 to answer Raja", "tell me whenever a recruiter writes"). The
// model answers through a small set of tools the worker carries out: search
// and read mail, see what is waiting, set reminders, and create or change
// agents. It also writes first: agent finds, the daily brief and reminders
// arrive in the same conversation. It can write an email from what was said
// in the conversation and what it remembers about the person, but only the
// person sends it, with the Send button on the email card. It never labels,
// moves or deletes mail.
(function (InboxIQ) {
  InboxIQ.DOT_KEEP = 60;          // conversation lines kept
  InboxIQ.DOT_CONTEXT = 8;        // recent lines the model sees
  InboxIQ.DOT_WHOLE = 3;          // of those, the newest kept in full
  InboxIQ.DOT_ROUNDS = 6;         // tool rounds per answer
  InboxIQ.DOT_DAILY = 150;        // model requests per day for the Dot
  InboxIQ.DOT_REMINDERS = 20;
  InboxIQ.DOT_MEMORY = 30;        // things it remembers about the person
  InboxIQ.DOT_FOLD = 6;           // older lines gathered before they are summed up
  InboxIQ.SUMMARY_CHARS = 600;    // a remembered conversation
  InboxIQ.FOLD_CHARS = 900;       // the running summary of older lines
  InboxIQ.CHART_KINDS = ["categories", "senders", "days", "waiting"];
  var TEXT_CHARS = 1200;
  var OLD_CHARS = 240;

  function clean(text, max) {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
  }

  function fn(name, description, properties, required) {
    return { type: "function", function: { name: name, description: description,
      parameters: { type: "object", properties: properties || {}, required: required || [] } } };
  }
  var str = function (d) { return { type: "string", description: d }; };

  InboxIQ.DOT_TOOLS = [
    fn("inbox_overview", "What needs the user: emails awaiting their reply, bills and security notices, mailbox counts, agent finds."),
    fn("follow_ups", "Emails the user sent that nobody has answered yet (who, subject, days waiting).",
      { refresh: { type: "boolean", description: "Look again now instead of using the last hour's list." } }),
    fn("search_mail", "Gmail search, e.g. 'from:raja newer_than:7d'. Up to 10 emails, newest first; the user also gets a button for every match in Gmail.",
      { q: str("Gmail query"), limit: { type: "integer", description: "1-10" } }, ["q"]),
    fn("read_email", "Read one email's text.", { id: str("email id") }, ["id"]),
    fn("read_emails", "Read emails' text to summarize them. 'What's important': no arguments (picks what waits on the user, bills, account safety, agent finds). A topic or sender: q only. 'This email': thread_id only.",
      { q: str("optional Gmail query"), thread_id: str("optional"), limit: { type: "integer", description: "1-5" } }),
    fn("calendar_events", "Events on the user's Google Calendar.",
      { from: str("optional first day YYYY-MM-DD, default today"), days: { type: "integer", description: "1-14, default 1" } }),
    fn("prepare_event", "A calendar event as an editable card; added only when the user presses Add.",
      { title: str("short title"), start: str("local YYYY-MM-DDTHH:MM, or YYYY-MM-DD for all day"),
        minutes: { type: "integer", description: "length, default 30" }, location: str("optional"),
        guests: str("optional addresses, comma separated; they get an invite"), notes: str("optional"),
        meet: { type: "boolean", description: "add a Google Meet link (calls, online meetings)" },
        thread_id: str("optional: the email it came from") }, ["title", "start"]),
    fn("show_map", "A small Google map of a street address or place from an email or event.",
      { place: str("the address or place, exactly as written") }, ["place"]),
    fn("find_contact", "Look up someone's email address in Google Contacts.", { name: str("their name") }, ["name"]),
    fn("prepare_task", "A Google Tasks item as an editable card; added only when the user presses Add to Tasks.",
      { title: str("short task"), due: str("optional YYYY-MM-DD"), notes: str("optional"),
        thread_id: str("optional: the email it came from") }, ["title"]),
    fn("find_files", "Search the user's Google Drive by file name or text.", { q: str("a few words") }, ["q"]),
    fn("set_reminder", "Chrome notification plus a message from you at a time.",
      { text: str("a few words"), at: str("local YYYY-MM-DDTHH:MM"),
        in_minutes: { type: "integer", description: "instead of at: 'in 10 minutes' = 10, 'in 2 hours' = 120" },
        thread_id: str("optional email thread") }, ["text"]),
    fn("list_reminders", "Upcoming reminders."),
    fn("cancel_reminder", "Cancel a reminder.", { id: str("reminder id") }, ["id"]),
    fn("list_agents", "The user's agents and what they found."),
    fn("create_agent", "An agent that works on its own: 'watch' checks each new email for something; 'brief' writes a daily summary at a time.",
      { type: { type: "string", enum: ["watch", "brief"] }, name: str("up to 30 characters"),
        about: str("watch: what to look for, one sentence"), from: str("watch, optional: sender"),
        words: str("watch, optional: required words, comma-separated"), time: str("brief: HH:MM 24-hour") },
      ["type", "name"]),
    fn("change_agent", "Pause, resume or delete an agent.",
      { id: str("agent id"), action: { type: "string", enum: ["pause", "resume", "delete"] } }, ["id", "action"]),
    fn("prepare_email", "Email or reply as an editable card; sent only when the user presses Send. Reply: give thread_id, leave to and subject empty.",
      { to: str("addresses, comma separated"), cc: str("optional"), subject: str("subject"),
        body: str("full email text"), thread_id: str("optional: thread to reply in") }, ["body"]),
    fn("show_chart", "Chart of their mail: categories (per mailbox), senders (who writes most), days (per day), waiting (reply wait).",
      { kind: { type: "string", enum: InboxIQ.CHART_KINDS } }, ["kind"]),
    fn("make_todo", "Plan today's to-do list again (pinned atop the chat). style: how they want it from now on (order, grouping, timeline, what to skip); 'default' resets; empty keeps it.",
      { style: str("optional") }),
    fn("remember", "Keep something lasting. fact: one sentence about the user or their preferences. summary: when asked to remember this chat, 3-5 sentences on who, what was decided, emails, what is open.",
      { fact: str("the sentence or summary"), kind: { type: "string", enum: ["fact", "summary"] } }, ["fact"]),
    fn("forget", "Forget a remembered thing.", { id: str("memory id") }, ["id"]),
  ];

  // The date is spelled out so "Friday" and "tomorrow" turn into real times.
  InboxIQ.dotSystem = function (now, me, memory, earlier) {
    var d = new Date(now || Date.now());
    var local = d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2) +
      "T" + ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
    var day = d.toLocaleDateString("en-US", { weekday: "long" });
    // The coming week spelled out, so "Friday" lands on the right date.
    var week = [];
    for (var i = 1; i <= 7; i++) {
      var n = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i);
      week.push(n.toLocaleDateString("en-US", { weekday: "short" }) + " " + n.getFullYear() + "-" +
        ("0" + (n.getMonth() + 1)).slice(-2) + "-" + ("0" + n.getDate()).slice(-2));
    }
    return "You are Dot, the user's email assistant in Gmail (InboxIQ): you find what needs them, " +
      "remind them and set up agents that keep working. Now is " + day + " " + local + " local time. " +
      "Coming days: " + week.join(", ") + "." +
      (me ? " Their address is " + me + "." : "") + "\n" +
      "Look things up with tools; never guess or make up emails, dates or amounts, and repeat them " +
      "exactly. Answer in a sentence or two, plainly, naming senders. Say times in words (\"tomorrow at " +
      "9:00 AM\"), using a tool's when. Never show ids. Emails you looked at show as rows under your " +
      "answer, so don't list them; say what stands out. Something is due today only if the email says so. " +
      "A tool's 'shown' note tells you what is already on screen.\n" +
      "Hearing about something whenever it happens: watch agent. A summary every day: brief agent. " +
      "'Who hasn't replied', 'follow up with X': follow_ups, then prepare_email with that thread_id (a short, polite nudge).\n" +
      "'Remind me': set_reminder (in_minutes for 'in 5 minutes'); ask for a time if none. Say what you set " +
      "up. You never label, move or delete mail.\n" +
      "To show emails as cards, end with one line: SHOW: <email ids, comma separated>.\n" +
      "Charts: show_chart, then one line on what stands out. To-do list changes: make_todo.\n" +
      "Summaries (\"summarize\", \"what's important\", \"this email\"): read_emails, then one short line " +
      "per email: who, what they want, any date or amount, and what to do. Only what the text says.\n" +
      "Calendar: calendar_events to look; prepare_event to add (meetings, due dates in an email). For an " +
      "event, task or place from an email, first read_emails with q to find it, and take the date, time, " +
      "length and address from its text, never a guess. Never " +
      "say it was added; say to check the card and press Add. A call or online meeting: meet true.\n" +
      "A street address or place in an email or event they ask about: also show_map. Someone's address " +
      "for an email or invite: find_contact. 'Add to my tasks': prepare_task (never say it was added). " +
      "A file or document: find_files; attachments in mail: search_mail with has:attachment.\n" +
      "Email: prepare_email in the user's voice, from this chat, what you remember and, for a reply, " +
      "read_email first. Greeting, short paragraphs, a clear question or next step, sign-off with their " +
      "name if known. Never say it was sent or repeat its text; say in one line what it says and to " +
      "check the card and press Send. Use real ids, never placeholders.\n" +
      "When they say something lasting (\"from now on\", \"always\", \"I prefer\", their name, their " +
      "job search), also call remember; to remember this chat, remember with kind summary." +
      ((memory && memory.length) ? "\nWhat you remember about the user:\n" +
        memory.map(function (m) { return "- [" + m.id + "] " + (m.kind === "summary" ? "Past conversation: " : "") + m.fact; }).join("\n") : "") +
      (earlier ? "\nEarlier in this conversation (summed up): " + earlier : "");
  };

  // Sentences that say how the person wants things from now on. A backstop
  // for when the model does what was asked but forgets to remember it.
  var LASTING = /\b(from now on|(?:always|never) (?:sign|reply|write|keep|use|call|cc|add|answer|start|end|mention|include|say)|i prefer|i'd prefer|i like my|my name is|call me|sign (?:as|my|off|emails?)|keep (?:my|it|them|replies|emails))\b/i;
  InboxIQ.dotLasting = function (text) {
    return String(text || "").split(/(?<=[.!?])\s+|\n+/).map(function (t) { return clean(t, 200); })
      .filter(function (t) { return t.length >= 8 && LASTING.test(t); }).slice(0, 2);
  };

  // "...text\nSHOW: a1, b2" -> { text, show: ["a1", "b2"] }
  InboxIQ.dotSplitShow = function (content) {
    var show = [];
    var text = String(content || "").replace(/(?:^|\s|\b)SHOW:\s*([^\n]*)/g, function (all, ids) {
      ids.split(/[,\s]+/).forEach(function (id) { if (/^[0-9a-f]{6,24}$/i.test(id) && show.indexOf(id) === -1) show.push(id); });
      return "";
    });
    // The panel shows plain text: no markdown bold or headings.
    text = text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "");
    // Ids are for the tools, never for the person.
    text = text.replace(/\s*\((?:id|thread_id)\b[^)]*\)/gi, "");
    return { text: text.trim(), show: show.slice(0, 10) };
  };

  // "2026-11-21T09:00" (local) -> ms, or throws a message the model can act on.
  InboxIQ.dotWhen = function (at, now) {
    now = now || Date.now();
    var m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/.exec(String(at || "").trim());
    if (!m) throw new Error("Give the time as YYYY-MM-DDTHH:MM.");
    var date = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    // Feb 30 or 25:00 would roll over to another day; ask again instead.
    if (date.getMonth() !== +m[2] - 1 || date.getDate() !== +m[3] || +m[4] > 23 || +m[5] > 59) {
      throw new Error("That date or time doesn't exist.");
    }
    var when = date.getTime();
    if (!(when > now)) throw new Error("That time has already passed.");
    if (when - now > 366 * 24 * 3600 * 1000) throw new Error("Pick a time within a year.");
    return when;
  };

  // A reminder time in plain words: "today at 12:45 PM", "tomorrow at 9:00 AM",
  // "Friday, Nov 21 at 5:30 PM".
  InboxIQ.dotSpoken = function (at, now) {
    now = now || Date.now();
    var d = new Date(at), today = new Date(now);
    today.setHours(0, 0, 0, 0);
    var days = Math.round((new Date(d).setHours(0, 0, 0, 0) - today.getTime()) / 86400000);
    var time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    var day = days === 0 ? "today" : days === 1 ? "tomorrow" :
      d.toLocaleDateString("en-US", days < 7 ? { weekday: "long" } : { weekday: "long", month: "short", day: "numeric" });
    return day + " at " + time;
  };

  // "in_minutes" or "at" from the reminder tool -> ms.
  InboxIQ.dotReminderTime = function (args, now) {
    now = now || Date.now();
    var mins = Number(args && args.in_minutes);
    if (args && args.in_minutes != null && args.in_minutes !== "") {
      if (!(mins >= 1) || mins > 366 * 24 * 60) throw new Error("Give in_minutes as a number from 1 up to a year.");
      return now + Math.round(mins) * 60000;
    }
    return InboxIQ.dotWhen(args && args.at, now);
  };

  // The conversation as the model sees it: the newest lines, with the emails
  // each answer looked at, so "reply to him" later still knows which thread.
  // Only the last few lines are kept whole; older ones are cut short and
  // lose their email lists, so a long chat doesn't use up Groq's tokens
  // per minute on every question.
  InboxIQ.dotHistory = function (lines) {
    // A question that never got an answer (the request failed) is left out,
    // so Dot answers what was asked last, not an older question.
    var all = (lines || []).filter(function (line, i, list) {
      return line.role !== "user" || i === list.length - 1 || list[i + 1].role !== "user";
    });
    var recent = all.slice(-InboxIQ.DOT_CONTEXT);
    return recent.map(function (line, i) {
      var whole = i >= recent.length - InboxIQ.DOT_WHOLE;
      var text = clean(line.text, whole ? TEXT_CHARS : OLD_CHARS) || "…";
      var emails = (whole ? line.emails || [] : []).slice(0, 5).map(function (m) {
        return "- " + (m.from_name || "") + ": " + clean(m.subject, 80) + " (id " + m.id + ", thread_id " + m.thread_id + ")";
      });
      var sent = (line.cards || []).filter(function (c) { return c.kind === "email"; }).map(function (c) {
        return "- email to " + clean(c.to, 80) + " \u201c" + clean(c.subject, 80) + "\u201d: " + (c.status === "sent" ? "sent" : "not sent yet");
      });
      if (emails.length) text += "\n[Emails in this answer]\n" + emails.join("\n");
      if (sent.length) text += "\n[Email cards]\n" + sent.join("\n");
      return { role: line.role === "user" ? "user" : "assistant", content: text };
    });
  };

  async function call(key, messages) {
    // Dot is what the person is waiting on, so it never queues behind other
    // work; a wait for Groq's minute is shown as a countdown.
    var response = await InboxIQ.groqPost(key, { temperature: 0.2, max_tokens: 1200, reasoning_effort: "low",
      messages: messages, tools: InboxIQ.DOT_TOOLS, tool_choice: "auto" },
      { first: true, models: InboxIQ.MODELS.slice().reverse(),
        onWait: function (ms) { if (InboxIQ.onDotWait) InboxIQ.onDotWait(ms); } });
    if (response.status === 401) throw new Error("The Groq key was rejected. Check it and save it again.");
    if (response.status === 429) throw new Error("The AI is busy (rate limit). Try again in a minute.");
    if (!response.ok) throw new Error("The AI is unavailable right now.");
    var body = await response.json();
    return (body.choices && body.choices[0] && body.choices[0].message) || {};
  }

  // One answer. `run(name, args)` carries out a tool and returns something
  // JSON-able; what it throws goes back to the model as an error to work
  // around. Returns { text, show, cards } where cards are what the tools
  // asked to show (a reply button, a new agent).
  InboxIQ.dotAnswer = async function (key, system, lines, run) {
    var messages = [{ role: "system", content: system }].concat(InboxIQ.dotHistory(lines));
    var cards = [];
    var retried = false;
    var worked = [];   // tools that ran without an error, this answer
    for (var round = 0; round < InboxIQ.DOT_ROUNDS; round++) {
      var reply = await call(key, messages);
      var calls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];
      if (!calls.length) {
        var out = InboxIQ.dotSplitShow(reply.content);
        // An answer that says a card is ready when none was made gets one
        // more try; after that it says so instead of pointing at nothing.
        var missing = InboxIQ.dotMissingCard(out.text, cards);
        if (missing && !retried && round < InboxIQ.DOT_ROUNDS - 1) {
          retried = true;
          messages.push({ role: "assistant", content: reply.content || "" });
          messages.push({ role: "user", content: "[No " + missing.label + " card is on screen. Call " + missing.tool +
            " now, or say what you still need from me.]" });
          continue;
        }
        if (!missing && InboxIQ.dotSaysAdded(out.text, cards) && !retried && round < InboxIQ.DOT_ROUNDS - 1) {
          retried = true;
          messages.push({ role: "assistant", content: reply.content || "" });
          messages.push({ role: "user", content: "[Nothing is added yet: it's a card on my screen. Say that in one line, without 'created' or 'added'.]" });
          continue;
        }
        var undone = !missing && InboxIQ.dotNotDone(out.text, worked);
        if (undone && !retried && round < InboxIQ.DOT_ROUNDS - 1) {
          retried = true;
          messages.push({ role: "assistant", content: reply.content || "" });
          messages.push({ role: "user", content: "[You said it's done, but " + undone + " didn't succeed. Call " + undone +
            " now (with the right id), or say plainly that it didn't work.]" });
          continue;
        }
        if (missing) out.text = "I couldn't get the " + missing.label + " card ready. Try asking again.";
        else if (undone) out.text = "That didn't work this time. Try asking again.";
        return { text: out.text || "Done.", show: out.show, cards: cards };
      }
      messages.push({ role: "assistant", content: reply.content || "", tool_calls: calls });
      for (var i = 0; i < calls.length; i++) {
        var c = calls[i];
        var result;
        try {
          var args = {};
          try { args = JSON.parse((c.function && c.function.arguments) || "{}") || {}; } catch (err) { args = {}; }
          result = await run(c.function && c.function.name, args);
          if (result && result.card) { cards.push(result.card); result = result.result; }
          if (!(result && result.error)) worked.push(c.function && c.function.name);
        } catch (err) {
          result = { error: err && err.message ? err.message : String(err) };
        }
        messages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(result === undefined ? {} : result).slice(0, 6000) });
      }
    }
    return { text: "That took more steps than I can take at once. Try asking a smaller part.", show: [], cards: cards };
  };

  // What the system prompt says about the email open in Gmail. "This email"
  // always means that one, whatever the chat talked about before.
  InboxIQ.dotOpenHint = function (text, openThread) {
    if (!/^[0-9a-f]{6,24}$/i.test(String(openThread || ""))) return "";
    if (/\bthis (e-?mail|mail|message|thread|one)\b|\bthe open (e-?mail|one)\b/i.test(String(text || ""))) {
      return "\nThe user means the email open in Gmail now, thread_id " + openThread + ", not one from earlier in the chat. " +
        "Call read_emails with thread_id " + openThread + " first (for a reply: prepare_email with that thread_id).";
    }
    return "\nThe email open in Gmail now has thread_id " + openThread + ". Use it only when they mean that email; otherwise leave it out.";
  };

  // A day the person named ("Thursday", "tomorrow") that a card's date
  // doesn't match -> what to tell the model, or null when it fits or none was named.
  var DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  InboxIQ.dotDayCheck = function (said, ymd, now) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ""));
    if (!m) return null;
    var pad = function (n) { return ("0" + n).slice(-2); };
    var day = function (d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
    var base = new Date(now || Date.now());
    base = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    var text = String(said || "").toLowerCase();
    var ok = [];
    var named = [];
    if (/\btoday\b|\btonight\b/.test(text)) { ok.push(day(base)); named.push("today"); }
    if (/\btomorrow\b/.test(text)) { ok.push(day(new Date(base.getTime() + 86400000 + 3600000))); named.push("tomorrow"); }
    DAYS.forEach(function (name, i) {
      if (!new RegExp("\\b" + name + "\\b").test(text)) return;
      var ahead = (i - base.getDay() + 7) % 7;
      [ahead, ahead + 7].forEach(function (k) { ok.push(day(new Date(base.getFullYear(), base.getMonth(), base.getDate() + k))); });
      named.push(name[0].toUpperCase() + name.slice(1) + " (" + ok[ok.length - (ahead === 0 ? 1 : 2)] + ")");
    });
    if (!named.length || ok.indexOf(m[0]) !== -1) return null;
    return "That date doesn't match what they said: " + named.join(", ") + ". Use that date.";
  };

  // A reply that says a card's item was already added or created.
  InboxIQ.dotSaysAdded = function (text, cards) {
    var drafts = (cards || []).some(function (c) { return (c.kind === "task" || c.kind === "event") && c.status !== "added"; });
    return drafts && /\b(task|event|meeting|reminder)\s+(is\s+|has been\s+)?(created|added)\b|\b(i['\u2019]?ve|i have)\s+(created|added)\b|\b(created|added)\s+(it|(a|an|the|your)\s+(new\s+)?(task|event|meeting))\b/i.test(String(text || ""));
  };

  // A reply that says something was done (forgotten, cancelled, set up,
  // deleted) when the tool that does it didn't succeed -> that tool's name.
  var DONE_CLAIMS = [
    [/\b(forgot|forgotten|removed\b[^.]*\bmemory|won'?t remember|no longer remember)\b/i, "forget"],
    [/\b(cancel+ed|removed (the|both|your) reminders?)\b/i, "cancel_reminder"],
    [/\b(set|scheduled|added) (a |the |your )?reminder\b|\bI'?ll remind you\b|\breminder (is )?set\b/i, "set_reminder"],
    [/\bagents? (has|have) been (deleted|removed|paused|resumed)|\b(deleted|removed|paused|resumed) (the |both |your |all )?[^.]*agents?\b/i, "change_agent"],
    [/\b(created|set up|made) (a |an |the )?[^.]{0,30}agent\b/i, "create_agent"],
  ];
  InboxIQ.dotNotDone = function (text, worked) {
    var t = String(text || "");
    for (var i = 0; i < DONE_CLAIMS.length; i++) {
      if (DONE_CLAIMS[i][0].test(t) && (worked || []).indexOf(DONE_CLAIMS[i][1]) === -1) return DONE_CLAIMS[i][1];
    }
    return null;
  };

  // The card an answer points to ("press Send") that no tool made, or null.
  InboxIQ.dotMissingCard = function (text, cards) {
    var t = String(text || "");
    var has = function (kind) { return (cards || []).some(function (c) { return c.kind === kind; }); };
    if (/press send/i.test(t) && !has("email")) return { label: "email", tool: "prepare_email" };
    if (/press add to tasks/i.test(t)) return has("task") ? null : { label: "task", tool: "prepare_task" };
    if (/press add\b/i.test(t) && !has("event")) return { label: "event", tool: "prepare_event" };
    return null;
  };

  // "Raja <raja@x.com>, b@y.org" -> ["Raja <raja@x.com>", "b@y.org"]; throws
  // when something is not an address.
  InboxIQ.dotAddresses = function (text) {
    var list = String(text || "").split(/[,;]+/).map(function (a) { return a.replace(/[\r\n]/g, " ").trim(); })
      .filter(Boolean);
    list.forEach(function (a) {
      var bare = (/<([^>]+)>/.exec(a) || [null, a])[1].trim();
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(bare)) throw new Error("\u201c" + a + "\u201d is not an email address.");
    });
    return list;
  };

  // What prepare_event (or the edited card) gave -> a checked event card.
  // start: "YYYY-MM-DDTHH:MM", or "YYYY-MM-DD" for a whole day.
  InboxIQ.calCard = function (args, now) {
    now = now || Date.now();
    args = args || {};
    var title = clean(args.title, 120);
    if (!title) throw new Error("Give the event a title.");
    var text = String(args.start || "").trim();
    var day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    var start, allDay = Boolean(day);
    if (day) {
      var d = new Date(+day[1], +day[2] - 1, +day[3]);
      if (d.getMonth() !== +day[2] - 1 || d.getDate() !== +day[3]) throw new Error("That date doesn't exist.");
      var today = new Date(now);
      today.setHours(0, 0, 0, 0);
      if (d.getTime() < today.getTime()) throw new Error("That day has already passed.");
      start = d.getTime();
    } else {
      start = InboxIQ.dotWhen(text, now);
      text = text.slice(0, 16).replace(" ", "T");
    }
    var minutes = Math.max(5, Math.min(24 * 60, parseInt(args.minutes, 10) || 30));
    var guests = InboxIQ.dotAddresses(Array.isArray(args.guests) ? args.guests.join(",") : args.guests).slice(0, 20);
    var thread = /^[0-9a-f]{6,24}$/i.test(String(args.thread_id || "")) ? args.thread_id : "";
    return { kind: "event", title: title, start: start, start_text: text, all_day: allDay, minutes: allDay ? 0 : minutes,
      location: clean(args.location, 120), guests: guests, notes: String(args.notes || "").trim().slice(0, 1000),
      meet: (args.meet === true || args.meet === "true") && !allDay, thread_id: thread, status: "draft" };
  };

  // The heads-up ready when Gmail opens: one line per email that matters,
  // each with what Dot can get ready for it (a map, an event, a task).
  InboxIQ.SUMMARY_SYSTEM =
    "You are Dot, the user's email assistant. Summarize the emails below for the user, who just opened " +
    "Gmail. Leave out sales, ads, newsletters and anything that needs nothing from them. For each email " +
    "that matters, one short line: what it is and what to do, with any date, time, amount or place " +
    "exactly as written. Most important first. Also, only from the email's own text: place: a street " +
    "address or venue in it, else \"\"; event: a meeting, call, appointment or visit at a set time, as " +
    "{\"title\", \"day\": the day exactly as the email writes it (\"tomorrow\", \"Friday\", \"Dec 3\"), " +
    "\"time\": \"HH:MM\" 24-hour or \"\" for all day, \"minutes\"}, else null; task: something to do by a " +
    "day (pay, send, return, pick up), as {\"title\", \"day\": the day exactly as written}, else null; " +
    "replies: if the email asks the user something, up to 2 short replies they might send, each a few words " +
    "in their voice (\"Yes, Thursday works\", \"Can we do Friday instead?\"), else []. " +
    "Answer JSON: {\"headline\": one short sentence on what is going on, \"items\": " +
    "[{\"ref\", \"line\", \"place\", \"event\", \"task\", \"replies\"}]}. No items if nothing matters.";
  // A day as an email writes it -> "YYYY-MM-DD", counted from the day the
  // email was sent: "tomorrow" in yesterday's email is today. null if unclear.
  var WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  var MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  InboxIQ.dayFrom = function (text, sent) {
    var t = String(text || "").toLowerCase().trim();
    var base = new Date(sent || Date.now());
    base = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    var shift = function (n) { return InboxIQ.taskDay(new Date(base.getFullYear(), base.getMonth(), base.getDate() + n).getTime()); };
    var iso = /(\d{4})-(\d{2})-(\d{2})/.exec(t);
    if (iso) return iso[0];
    var md = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/.exec(t) ||
      /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/.exec(t);
    if (md) {
      var mon = MONTHS.indexOf(isNaN(+md[1]) ? md[1] : md[2]);
      var day = +(isNaN(+md[1]) ? md[2] : md[1]);
      var d = new Date(base.getFullYear(), mon, day);
      if (d.getMonth() !== mon) return null;
      if (d.getTime() < base.getTime() - 180 * 86400000) d = new Date(base.getFullYear() + 1, mon, day);
      return InboxIQ.taskDay(d.getTime());
    }
    var num = /\b(\d{1,2})\/(\d{1,2})\b/.exec(t);
    if (num) {
      var nd = new Date(base.getFullYear(), +num[1] - 1, +num[2]);
      return nd.getMonth() === +num[1] - 1 ? InboxIQ.taskDay(nd.getTime()) : null;
    }
    if (/\b(today|tonight|this (morning|afternoon|evening))\b/.test(t)) return shift(0);
    if (/\b(tomorrow|tmrw)\b/.test(t)) return shift(1);
    var wd = /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/.exec(t);
    if (wd) {
      var ahead = (WEEKDAYS.indexOf(wd[1]) - base.getDay() + 7) % 7;
      if (/\bnext\b/.test(t) && ahead === 0) ahead = 7;
      return shift(ahead);
    }
    return null;
  };

  InboxIQ.summaryPrompt = function (emails, now) {
    var d = new Date(now || Date.now());
    var days = [];
    for (var i = 0; i <= 7; i++) {
      var n = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i);
      days.push(n.toLocaleDateString("en-US", { weekday: "short" }) + " " + InboxIQ.taskDay(n.getTime()));
    }
    return "Now: " + d.toString().slice(0, 21) + ". Coming days: " + days.join(", ") + ".\n\n" + emails.map(function (e, i) {
      var sent = e.date ? " | Sent: " + new Date(e.date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : "";
      return "[m" + (i + 1) + "] " + e.why + " | From: " + e.from_name + " | Subject: " + e.subject + sent + "\n" + e.text;
    }).join("\n\n");
  };
  // What the model sent back -> at most 6 lines, each tied to a real email;
  // an event or task that doesn't check out is left off, not guessed at.
  InboxIQ.summaryClean = function (data, emails, now) {
    now = now || Date.now();
    var used = {};
    var items = [];
    ((data && data.items) || []).forEach(function (it) {
      var m = /^m(\d+)$/.exec(String(it && it.ref || ""));
      var e = m && emails[+m[1] - 1];
      var text = clean(it && it.line, 220);
      if (!e || used[e.id] || !text || items.length >= 6) return;
      used[e.id] = true;
      var out = { id: e.id, thread_id: e.thread_id, from_name: e.from_name, subject: e.subject, line: text,
        why: e.why || "", reply: e.why === "waiting on your reply", place: clean(it.place, 200), event: null, task: null,
        replies: (Array.isArray(it.replies) ? it.replies : []).map(function (r) { return clean(r, 80); }).filter(Boolean).slice(0, 2),
        join: InboxIQ.callLink(e.text) };
      if (it.event && typeof it.event === "object") {
        try {
          var evDay = InboxIQ.dayFrom(it.event.day || it.event.start, e.date || now);
          var time = /^(\d{1,2}):(\d{2})/.exec(String(it.event.time || "").trim()) ||
            /T(\d{2}):(\d{2})/.exec(String(it.event.start || ""));
          var start = evDay && (time ? evDay + "T" + ("0" + time[1]).slice(-2) + ":" + time[2] : evDay);
          var ev = InboxIQ.calCard({ title: it.event.title, start: start, minutes: it.event.minutes, thread_id: e.thread_id }, now);
          out.event = { title: ev.title, start: ev.start_text, minutes: ev.minutes, all_day: ev.all_day, at: ev.start,
            location: out.place };
        } catch (err) { out.event = null; }
      }
      if (it.task && typeof it.task === "object") {
        try {
          var due = InboxIQ.dayFrom(it.task.day || it.task.due, e.date || now);
          if (!due) throw new Error("no day");
          var tk = InboxIQ.taskCard({ title: it.task.title, due: due, thread_id: e.thread_id }, now);
          out.task = { title: tk.title, due: tk.due };
        } catch (err) { out.task = null; }
      }
      items.push(out);
    });
    return { headline: clean(data && data.headline, 160), items: items };
  };

  // A Google Meet or Zoom link in the email's own text, else "". Only these
  // two, so the button never opens some other link from a stranger's email.
  InboxIQ.callLink = function (text) {
    var m = /https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}\b/.exec(String(text || "")) ||
      /https:\/\/(?:[a-z0-9-]+\.)?zoom\.us\/j\/\d{9,12}(?:\?pwd=[A-Za-z0-9._-]+)?/.exec(String(text || ""));
    return m ? m[0] : "";
  };

  // "Remind me" on a heads-up line -> when: an hour from now, tonight at 7
  // (tomorrow evening if it's already past 6), or tomorrow at 9 in the morning.
  InboxIQ.briefRemindAt = function (when, now) {
    now = now || Date.now();
    var d = new Date(now);
    if (when === "hour") return now + 3600000;
    if (when === "tonight") {
      var t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 19, 0);
      if (d.getHours() >= 18) t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 19, 0);
      return t.getTime();
    }
    if (when === "morning") return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9, 0).getTime();
    throw new Error("Pick when to be reminded.");
  };

  // "YYYY-MM-DD" for a day, local time.
  InboxIQ.taskDay = function (ms) {
    var d = new Date(ms);
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  };

  // What prepare_task (or the edited card) gave -> a checked task card.
  InboxIQ.taskCard = function (args, now) {
    args = args || {};
    var title = clean(args.title, 200);
    if (!title) throw new Error("Give the task a title.");
    var due = String(args.due || "").trim().slice(0, 10);
    if (due) {
      var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due);
      var d = m && new Date(+m[1], +m[2] - 1, +m[3]);
      if (!d || d.getMonth() !== +m[2] - 1) throw new Error("Give the due day as YYYY-MM-DD.");
      if (due < InboxIQ.taskDay(now || Date.now())) throw new Error("That day has already passed.");
    }
    var thread = /^[0-9a-f]{6,24}$/i.test(String(args.thread_id || "")) ? args.thread_id : "";
    return { kind: "task", title: title, due: due, notes: String(args.notes || "").trim().slice(0, 1000),
      thread_id: thread, status: "draft" };
  };

  // The card -> what Google Calendar's events.insert takes.
  InboxIQ.calBody = function (ev) {
    var pad = function (n) { return ("0" + n).slice(-2); };
    var ymd = function (ms) { var d = new Date(ms); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
    var body = { summary: ev.title };
    if (ev.location) body.location = ev.location;
    if (ev.notes) body.description = ev.notes;
    if (ev.all_day) {
      body.start = { date: ymd(ev.start) };
      body.end = { date: ymd(ev.start + 86400000 + 3600000) };  // the day after (an hour over for DST)
    } else {
      body.start = { dateTime: new Date(ev.start).toISOString() };
      body.end = { dateTime: new Date(ev.start + ev.minutes * 60000).toISOString() };
    }
    if (ev.meet) {
      body.conferenceData = { createRequest: { requestId: "iq" + ev.start.toString(36) + Math.random().toString(36).slice(2, 8),
        conferenceSolutionKey: { type: "hangoutsMeet" } } };
    }
    if (ev.guests.length) {
      body.attendees = ev.guests.map(function (g) { return { email: (/<([^>]+)>/.exec(g) || [null, g])[1].trim() }; });
    }
    return body;
  };

  function b64(bytes) {
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function word(text) {
    return /^[\x20-\x7e]*$/.test(text) ? text : "=?UTF-8?B?" + b64(new TextEncoder().encode(text)) + "?=";
  }

  // The message Gmail's send call takes: RFC 2822, base64url. Headers can
  // carry no line breaks, so a crafted subject cannot add a recipient.
  InboxIQ.mimeMessage = function (mail) {
    var one = function (v) { return String(v || "").replace(/[\r\n]+/g, " ").trim(); };
    var lines = ["To: " + InboxIQ.dotAddresses(mail.to).join(", ")];
    var cc = InboxIQ.dotAddresses(mail.cc);
    if (cc.length) lines.push("Cc: " + cc.join(", "));
    lines.push("Subject: " + word(one(mail.subject)));
    if (mail.in_reply_to) lines.push("In-Reply-To: " + one(mail.in_reply_to));
    if (mail.references) lines.push("References: " + one(mail.references));
    lines.push("MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "");
    var body = b64(new TextEncoder().encode(String(mail.body || "").replace(/\r?\n/g, "\r\n")));
    var raw = lines.join("\r\n") + "\r\n" + body.replace(/.{76}/g, "$&\r\n");
    return b64(new TextEncoder().encode(raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };

  // Chart data from the decorated scan. rows: [{ label, value, key }].
  InboxIQ.chartData = function (kind, messages, now) {
    now = now || Date.now();
    messages = messages || [];
    var oldest = messages.reduce(function (t, m) { return m.date && m.date < t ? m.date : t; }, now);
    var span = "Your newest " + messages.length + " emails, since " +
      new Date(oldest).toLocaleDateString([], { month: "short", day: "numeric" }) + ".";
    function tally(keyOf, labelOf) {
      var counts = {};
      var labels = {};
      messages.forEach(function (m) {
        var k = keyOf(m);
        if (!k) return;
        counts[k] = (counts[k] || 0) + 1;
        labels[k] = labelOf ? labelOf(m) : k;
      });
      return Object.keys(counts).map(function (k) { return { key: k, label: labels[k], value: counts[k] }; })
        .sort(function (a, b) { return b.value - a.value; });
    }
    if (kind === "categories") {
      return { type: "bars", title: "Mail by mailbox", note: span, rows: tally(function (m) { return m.category; }) };
    }
    if (kind === "senders") {
      return { type: "bars", title: "Who writes most", note: span, rows: tally(function (m) {
        // By name, so one company writing from two addresses counts once.
        return String(m.from_name || "").trim().toLowerCase() || String(m.sender || "").toLowerCase().replace(/.*<|>.*/g, "");
      }, function (m) { return m.from_name || m.sender; }).slice(0, 8) };
    }
    if (kind === "days") {
      var rows = [];
      for (var i = 13; i >= 0; i--) {
        var day = new Date(now);
        day.setHours(0, 0, 0, 0);
        day.setDate(day.getDate() - i);
        var start = day.getTime();
        var end = start + 24 * 3600 * 1000;
        rows.push({ key: String(start), label: day.toLocaleDateString([], { month: "short", day: "numeric" }),
          value: messages.filter(function (m) { return m.date >= start && m.date < end; }).length });
      }
      return { type: "columns", title: "Emails per day", note: span, rows: rows };
    }
    if (kind === "waiting") {
      return { type: "bars", title: "Waiting on your reply", note: "Days since each email arrived.",
        unit: "d", rows: messages.filter(function (m) { return m.needs_reply; }).map(function (m) {
          return { key: m.id, label: m.from_name || m.sender, value: Math.max(0, Math.floor((now - (m.date || now)) / 86400000)) };
        }).sort(function (a, b) { return b.value - a.value; }).slice(0, 8) };
    }
    throw new Error("Pick one of: " + InboxIQ.CHART_KINDS.join(", ") + ".");
  };

  // The running summary: lines that slid out of what the model sees are
  // folded into a few sentences, so a long conversation keeps its start.
  var FOLD_SYSTEM =
    "You keep a short running summary of a conversation between a user and Dot, their email " +
    "assistant. You get the summary so far and the next part of the conversation. Write one updated " +
    "summary in at most 6 sentences: who and what was discussed, what was decided or set up, emails " +
    "written or sent, and what is still open. Keep names, dates, amounts and ids (thread_id) exactly " +
    "as given. Leave out small talk.\n" +
    'Reply with JSON only: {"summary": <the summary>}';
  InboxIQ.FOLD_SYSTEM = FOLD_SYSTEM;

  // Which lines are due to be folded: older than what the model sees, newer
  // than what the summary already covers, and enough of them to be worth it.
  InboxIQ.dotToFold = function (lines, summary) {
    var after = (summary && summary.upto) || 0;
    var older = (lines || []).slice(0, Math.max(0, (lines || []).length - InboxIQ.DOT_CONTEXT));
    var due = older.filter(function (l) { return (l.at || 0) > after; });
    return due.length >= InboxIQ.DOT_FOLD ? due : [];
  };

  InboxIQ.dotFold = async function (key, summary, lines) {
    var text = lines.map(function (line) {
      var m = InboxIQ.dotHistory([line])[0];
      return (line.role === "user" ? "User: " : "Dot: ") + m.content;
    }).join("\n");
    var data = await InboxIQ.ask(key, FOLD_SYSTEM, "Summary so far: " + ((summary && summary.text) || "(none)") +
      "\n\nNext part:\n" + text, 0, true);
    var out = clean(data && data.summary, InboxIQ.FOLD_CHARS);
    if (!out) throw new Error("No summary came back.");
    return { text: out, upto: lines[lines.length - 1].at, at: Date.now() };
  };

  // An email as the tools hand it to the model.
  InboxIQ.dotEmail = function (m) {
    return { id: m.id, thread_id: m.thread_id, from: m.from_name || m.sender || "", subject: clean(m.subject, 140),
      date: m.date ? new Date(m.date).toISOString().slice(0, 16).replace("T", " ") : "",
      preview: clean(m.snippet, 160), category: m.category || undefined, reason: m.needs_reason || m.reason || undefined };
  };
})(self.InboxIQ || (self.InboxIQ = {}));
