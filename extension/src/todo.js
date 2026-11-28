// Today's to-do list, planned by Dot from the inbox: what to do, in what
// order, and how the list looks. The model answers with a plan in a fixed
// shape (a layout, sections with an icon and a colour, items that point at
// emails); the panel draws it with its own parts, so nothing the model
// writes is ever put into the page as markup.
(function (InboxIQ) {
  InboxIQ.TODO_LAYOUTS = ["checklist", "focus", "timeline"];
  InboxIQ.TODO_TONES = ["red", "orange", "yellow", "green", "teal", "blue", "indigo", "purple", "pink", "gray"];
  InboxIQ.TODO_ICONS = ["reply", "bill", "security", "personal", "shipping", "subscription", "receipt",
    "alert", "inbox", "sparkle", "send"];
  InboxIQ.TODO_SECTIONS = 4;
  InboxIQ.TODO_ITEMS = 10;
  InboxIQ.TODO_DAILY = 12;          // plans made per day, inside the Dot's own limit
  InboxIQ.TODO_GAP_MS = 2 * 60000;  // a changed inbox is planned again after this long

  function clean(text, max) {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
  }
  function ago(ms, now) {
    var days = Math.floor((now - ms) / 86400000);
    return days <= 0 ? "today" : days === 1 ? "yesterday" : days + " days ago";
  }

  // What the plan can draw on, each with a short ref ("e1") the model uses
  // instead of a Gmail id it might copy wrong.
  InboxIQ.todoCandidates = function (messages, agents, reminders, now) {
    now = now || Date.now();
    var parts = InboxIQ.briefParts(messages || [], agents || [], now);
    var byId = {};
    (messages || []).forEach(function (m) { byId[m.id] = m; });
    var out = [];
    var add = function (kind, it, note) {
      if (out.some(function (c) { return c.id === it.id; })) return;
      var m = byId[it.id] || it;
      out.push({ ref: "e" + (out.length + 1), kind: kind, id: m.id, thread_id: m.thread_id,
        from_name: m.from_name || m.sender || "", subject: m.subject || "", date: m.date || 0, note: note || "" });
    };
    parts.reply.items.forEach(function (it) { add("waiting on your reply", it, it.reason); });
    parts.urgent.items.forEach(function (it) { add("bill or security notice", it, it.reason); });
    parts.found.items.forEach(function (it) { add("found by an agent", it, it.reason); });
    parts.people.items.forEach(function (it) { add("new from a person", it, ""); });
    (reminders || []).filter(function (r) { return r.at - now < 24 * 3600e3; }).forEach(function (r) {
      out.push({ ref: "r" + (out.length + 1), kind: "reminder today", id: "", thread_id: r.thread_id || "",
        from_name: "", subject: r.text, date: r.at, note: InboxIQ.dotSpoken ? InboxIQ.dotSpoken(r.at, now) : "" });
    });
    return out;
  };

  // Changes when there is something new to plan.
  InboxIQ.todoBasis = function (candidates, style, now) {
    return InboxIQ.agentToday(now) + "|" + clean(style, 300) + "|" +
      candidates.map(function (c) { return c.id || c.subject; }).join(",");
  };

  InboxIQ.TODO_SYSTEM =
    "You are Dot, the user's email assistant. Plan their to-do list for today from the inbox items " +
    "InboxIQ found, and design how the list looks. Most important first: people waiting on the user, " +
    "then money and account safety, then the rest. Merge items about the same thing, skip what needs " +
    "nothing from them, and write each item as a short action in plain words (\"Answer Raja about the " +
    "Python Lead role\"). Use only what the items say; never make up names, dates or amounts. Between 3 and 8 items when there are enough; with nothing to do, " +
    "return no sections and a short cheerful greeting.\n" +
    "Design it for this day: pick the layout ('checklist' for a plain list, 'focus' when one thing " +
    "clearly matters most and should stand out, 'timeline' when times or due dates set the order), " +
    "group items into 1 to 4 sections with their own title, icon and colour, and write a title and a " +
    "one-line greeting. Follow the user's own wishes for the list exactly when they gave any.\n" +
    "icons: " + InboxIQ.TODO_ICONS.join(", ") + ". colours: " + InboxIQ.TODO_TONES.join(", ") + ".\n" +
    'Reply with JSON only: {"title": <up to 40 characters>, "greeting": <one sentence>, ' +
    '"layout": "checklist"|"focus"|"timeline", "sections": [{"title": <short>, "icon": <icon>, ' +
    '"tone": <colour>, "items": [{"ref": <the item ref, or empty>, "text": <the action>, ' +
    '"why": <a few words that add something: how long they waited, the amount, the deadline>, ' +
    '"action": "reply"|"open"|"none", "priority": "high"|"normal"}]}]}';

  InboxIQ.todoPrompt = function (candidates, style, memory, now) {
    now = now || Date.now();
    var d = new Date(now);
    var lines = ["Now is " + d.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" }) + ", " +
      d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) + " (greet for the time of day)."];
    if (style) lines.push("How the user wants the list: " + clean(style, 300));
    var facts = (memory || []).filter(function (m) { return m.kind !== "summary"; }).map(function (m) { return "- " + m.fact; });
    if (facts.length) lines.push("What you remember about the user:\n" + facts.join("\n"));
    lines.push("Inbox items (" + candidates.length + "):");
    candidates.forEach(function (c) {
      lines.push("[" + c.ref + "] " + c.kind + ": " + (c.from_name ? c.from_name + ": " : "") + clean(c.subject, 120) +
        (c.note ? " (" + clean(c.note, 120) + ")" : "") + (c.date && c.kind !== "reminder today" ? ", " + ago(c.date, now) : ""));
    });
    if (!candidates.length) lines.push("(nothing)");
    return lines.join("\n");
  };

  function hash(text) {
    var h = 0;
    for (var i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
    return "t" + (h >>> 0).toString(36);
  }

  // Whatever came back -> a plan the panel can draw safely: known layouts,
  // icons and colours only, short text, and email links only to real items.
  InboxIQ.todoClean = function (data, candidates) {
    data = data && typeof data === "object" ? data : {};
    var byRef = {};
    (candidates || []).forEach(function (c) { byRef[c.ref] = c; });
    var used = {};
    var total = 0;
    var sections = (Array.isArray(data.sections) ? data.sections : []).slice(0, InboxIQ.TODO_SECTIONS).map(function (s) {
      s = s && typeof s === "object" ? s : {};
      var items = (Array.isArray(s.items) ? s.items : []).map(function (it) {
        it = it && typeof it === "object" ? it : {};
        var text = clean(it.text, 90);
        if (!text || total >= InboxIQ.TODO_ITEMS) return null;
        var c = byRef[clean(it.ref, 8)];
        var id = c && c.id ? c.id : hash(text.toLowerCase());
        if (used[id]) return null;
        used[id] = true;
        total += 1;
        // Every item about an email opens it; "reply" also starts a draft.
        var action = c && c.thread_id ? (it.action === "reply" && c.id ? "reply" : "open") : "none";
        // Times come from InboxIQ's own reminders, never from the model,
        // which gets dates wrong.
        var due = c && c.kind === "reminder today" ? InboxIQ.dotSpoken(c.date) : "";
        return { id: id, text: text, why: clean(it.why, 80), due: due,
          priority: it.priority === "high" ? "high" : "normal", action: action,
          email: c && c.id ? { id: c.id, thread_id: c.thread_id, from_name: c.from_name, subject: c.subject } :
            c && c.thread_id ? { thread_id: c.thread_id } : null };
      }).filter(Boolean);
      return { title: clean(s.title, 40) || "To do",
        icon: InboxIQ.TODO_ICONS.indexOf(s.icon) !== -1 ? s.icon : "inbox",
        tone: InboxIQ.TODO_TONES.indexOf(s.tone) !== -1 ? s.tone : "blue", items: items };
    }).filter(function (s) { return s.items.length; });
    return {
      title: clean(data.title, 40) || "Today",
      greeting: clean(data.greeting, 160),
      layout: InboxIQ.TODO_LAYOUTS.indexOf(data.layout) !== -1 ? data.layout : "checklist",
      sections: sections,
    };
  };

  // first: the person asked for it (Dot's tool, the refresh button).
  InboxIQ.todoPlan = async function (key, candidates, style, memory, now, first) {
    var data = await InboxIQ.ask(key, InboxIQ.TODO_SYSTEM, InboxIQ.todoPrompt(candidates, style, memory, now), 0.4, first);
    return InboxIQ.todoClean(data, candidates);
  };
})(self.InboxIQ || (self.InboxIQ = {}));
