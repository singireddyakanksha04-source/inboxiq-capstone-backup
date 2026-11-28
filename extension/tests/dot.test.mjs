// The Dot, end to end through the service worker with a stand-in Gmail and a
// stand-in Groq that answers with tool calls: looking up what needs the
// person, searching, setting and firing a reminder, creating an agent,
// writing a reply and sending it only from the card, charts, memory,
// passing tool errors back, the daily limit, seen and clear, and that the one
// write to Gmail is the email the person sent. No Google or Groq account involved.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (name) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
const headers = (h) => Object.entries(h).map(([name, value]) => ({ name, value }));
const ME = "someone@example.com";
const MAIL = {
  "18c0000000000001": { from: "Raja <raja@staffing.com>", subject: "Python Lead role in Irving, TX", snippet: "Are you open to a Python Lead role?" },
  "18c0000000000002": { from: "PSE&G <billing@pseg.com>", subject: "Your bill is ready", snippet: "Amount due $84.12 by Nov 30" },
};
const thread = (id) => "ff" + id.slice(2);

let listener; let snoozeFn; let calendarOn = false; const calCalls = []; const googleCalls = [];
let alarmFn;
const tokenAsks = []; const sentMail = []; const folds = [];
const storage = {};
const alarms = {}; const notes = [];
globalThis.chrome = {
  identity: {
    getAuthToken(opts, cb) {
      tokenAsks.push(opts);
      const cal = (opts.scopes || []).some((x) => x.includes("calendar"));
      if (cal) cb(calendarOn || opts.interactive ? (calendarOn = true, "token-cal") : undefined);
      else cb(opts.scopes ? "token-send" : "token-1");
    },
    removeCachedAuthToken(_, cb) { cb(); },
  },
  runtime: { onMessage: { addListener: (fn) => { listener = fn; } }, lastError: undefined },
  storage: { local: {
    get: async (key) => (key in storage ? { [key]: structuredClone(storage[key]) } : {}),
    set: async (obj) => { Object.assign(storage, structuredClone(obj)); },
    remove: async (key) => { delete storage[key]; },
  } },
  alarms: {
    get: (name, cb) => cb(alarms[name]),
    create: (name, info) => { alarms[name] = info; },
    clear: (name) => { delete alarms[name]; },
    onAlarm: { addListener: (fn) => { alarmFn = fn; } },
  },
  notifications: { create: (id, opts) => { notes.push({ id, ...opts }); }, clear: () => {}, onClicked: { addListener: () => {} },
    onButtonClicked: { addListener: (fn) => { snoozeFn = fn; } } },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  tabs: { create: () => {} },
};

// The stand-in model: each Dot request takes the next scripted step. A step
// is a list of tool calls, or the final text.
const groqDot = []; const gmailCalls = [];
let script = [];
const groqAll = []; let busyOnce = false;
const todoAsks = []; const summaryAsks = [];
let todoReply = { title: "Your day", greeting: "One thing first.", layout: "focus", sections: [
  { title: "Bills", icon: "bill", tone: "red", items: [{ ref: "e1", text: "Pay the PSE&G bill", action: "open", priority: "high" }] }] };
globalThis.fetch = async (url, options = {}) => {
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  if (url.startsWith("https://api.groq.com/")) {
    const body = JSON.parse(options.body);
    groqAll.push(body);
    if (busyOnce) {
      busyOnce = false;
      return { ok: false, status: 429, headers: { get: (h) => (h === "retry-after" ? "7" : null) }, json: async () => ({}) };
    }
    if (!body.tools && body.messages[0].content.startsWith("You keep a short running summary")) {
      folds.push(body.messages[1].content);
      return ok({ choices: [{ message: { content: JSON.stringify({ summary: "Talked about Raja's role (thread_id ff01); reply sent." }) } }] });
    }
    if (!body.tools && body.messages[0].content.startsWith("You are Dot, the user's email assistant. Plan")) {
      todoAsks.push(body.messages[1].content);
      return ok({ choices: [{ message: { content: JSON.stringify(todoReply) } }] });
    }
    if (!body.tools && body.messages[0].content.startsWith("You are Dot, the user's email assistant. Summarize")) {
      summaryAsks.push(body.messages[1].content);
      return ok({ choices: [{ message: { content: JSON.stringify({ headline: "Raja is waiting on you.",
        items: [{ ref: "m1", line: "Raja asks when you are free for the Python Lead role.", place: "12 Main St, Edison, NJ",
          event: { title: "Call with Raja", start: ymd + "T15:00", minutes: 30 }, task: { title: "Send Raja your resume", due: ymd } },
          { ref: "m2", line: "Bad dates are dropped.", event: { title: "x", start: "2020-01-01T10:00" }, task: { title: "y", due: "soon" } },
          { ref: "m9", line: "made up" }] }) } }] });
    }
    if (!body.tools) {
      // the needs-reply check and the like: nothing needs a reply
      return ok({ choices: [{ message: { content: JSON.stringify({ results: [] }) } }] });
    }
    groqDot.push(body);
    const step = script.shift();
    if (Array.isArray(step)) {
      return ok({ choices: [{ message: { content: "", tool_calls: step.map(([name, args], i) => (
        { id: "c" + groqDot.length + i, type: "function", function: { name, arguments: JSON.stringify(args) } })) } }] });
    }
    return ok({ choices: [{ message: { content: step || "Done." } }] });
  }
  if (url.startsWith("https://www.googleapis.com/calendar/")) {
    calCalls.push({ url, method: options.method || "GET", body: options.body && JSON.parse(options.body) });
    if (options.method === "POST") return ok({ id: "ev1", htmlLink: "https://www.google.com/calendar/event?eid=x" });
    const t0 = new Date(); t0.setHours(15, 0, 0, 0);
    return ok({ items: [{ id: "a", summary: "Standup", start: { dateTime: t0.toISOString() }, end: { dateTime: new Date(t0.getTime() + 15 * 60000).toISOString() } },
      { id: "b", summary: "Gone", status: "cancelled", start: { dateTime: t0.toISOString() }, end: { dateTime: t0.toISOString() } }] });
  }
  if (url.startsWith("https://people.googleapis.com/") || url.startsWith("https://www.googleapis.com/drive/") ||
      url.startsWith("https://www.googleapis.com/tasks/")) {
    googleCalls.push({ url, method: options.method || "GET", body: options.body && JSON.parse(options.body) });
    if (url.includes("people:searchContacts")) return ok({ results: [{ person: { names: [{ displayName: "Raja Kumar" }], emailAddresses: [{ value: "raja@example.com" }] } }] });
    if (url.includes("otherContacts:search")) return ok({ results: [{ person: { emailAddresses: [{ value: "raja@example.com" }, { value: "raja.k@work.example" }] } }] });
    if (url.includes("/drive/")) return ok({ files: [{ id: "f1", name: "Offer letter.pdf", mimeType: "application/pdf", modifiedTime: new Date().toISOString(),
      webViewLink: "https://drive.google.com/file/d/f1/view", owners: [{ displayName: "Raja" }] },
      { id: "f2", name: "Odd", mimeType: "application/vnd.google-apps.document", webViewLink: "javascript:alert(1)" }] });
    return ok({ id: "t1", title: "x" });
  }
  gmailCalls.push({ url, method: options.method || "GET" });
  const path = url.replace("https://gmail.googleapis.com/gmail/v1/users/me", "");
  if (path === "/profile") return ok({ emailAddress: ME, historyId: "100" });
  if (path.startsWith("/messages?q=in%3Asent")) return ok({ messages: [{ id: "5e01", threadId: "aa7700" }, { id: "5e02", threadId: "aa7700" }] });
  if (path.startsWith("/messages?q=from")) return ok({ messages: [{ id: "18c0000000000001" }] });
  if (path.startsWith("/messages?")) return ok({ messages: Object.keys(MAIL).map((id) => ({ id })) });
  if (path === "/messages/send" && options.method === "POST") {
    sentMail.push({ ...JSON.parse(options.body), auth: options.headers.Authorization });
    return ok({ id: "sent1", threadId: JSON.parse(options.body).threadId || "new1" });
  }
  if (path.startsWith("/threads/aa7700?format=metadata")) {
    return ok({ id: "aa7700", messages: [
      { id: "5e01", internalDate: String(Date.now() - 5 * 86400000),
        payload: { headers: headers({ From: ME, To: "Priya Shah <priya@studio.example>", Subject: "Portfolio review", "Message-ID": "<p1@gmail.com>" }) } },
    ] });
  }
  const th = /^\/threads\/([0-9a-f]+)\?format=metadata/.exec(path);
  if (th) {
    return ok({ id: th[1], messages: [
      { payload: { headers: headers({ From: "Raja <raja@staffing.com>", Subject: "Python Lead role in Irving, TX", "Message-ID": "<r1@staffing.com>" }) } },
      { payload: { headers: headers({ From: ME, Subject: "Re: Python Lead role in Irving, TX", "Message-ID": "<me1@gmail.com>" }) } },
    ] });
  }
  const msg = /^\/messages\/([^?]+)\?format=(metadata|full)/.exec(path);
  if (msg && MAIL[msg[1]]) {
    const m = MAIL[msg[1]];
    return ok({ id: msg[1], threadId: thread(msg[1]), snippet: m.snippet, labelIds: ["INBOX"],
      internalDate: String(Date.now() - 3600e3),
      payload: { mimeType: "text/plain", body: { data: Buffer.from(m.snippet + " Let me know.").toString("base64url") },
        headers: headers({ From: m.from, Subject: m.subject, "Message-ID": `<${msg[1]}@x>` }) } });
  }
  return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
};

globalThis.importScripts = (...files) => {
  for (const f of files) {
    if (f.includes("local_key")) throw new Error("NetworkError: local_key.js not found");
    new Function("self", read("../src/" + f.replace("./", "")))(globalThis);
  }
};
new Function(read("../src/background.js")).call(globalThis);
InboxIQ.sleep = async () => {};
const send = (message) => new Promise((resolve) => listener(message, null, resolve));
const last = (r) => r.dot.lines.at(-1);
const toolResult = (body, n) => body.messages.filter((m) => m.role === "tool")[n || 0].content;
let checks = 0;
const check = (fn) => { fn(); checks += 1; };

// --- pure parts ------------------------------------------------------------------------
check(() => assert.deepEqual(InboxIQ.dotSplitShow("Two emails.\nSHOW: 18c2a1b2c3d4, nothex, 18c2a1b2c3d4"),
  { text: "Two emails.", show: ["18c2a1b2c3d4"] }));
check(() => assert.equal(InboxIQ.dotSplitShow("**From:** Raja\n## Today").text, "From: Raja\nToday"));
check(() => assert.deepEqual(InboxIQ.dotSplitShow("Check the card and press Send.SHOW: 1a215cad6c19d419"),
  { text: "Check the card and press Send.", show: ["1a215cad6c19d419"] }, "SHOW right after the text is still taken out"));
check(() => assert.equal(InboxIQ.dotSplitShow("- Instacart: Your receipt (id 1a1e7f2b45, thread_id 1a1e7f2b45)").text, "- Instacart: Your receipt"));
const now = new Date(2026, 10, 18, 10, 0).getTime();
check(() => assert.equal(InboxIQ.dotWhen("2026-11-19T09:00", now), new Date(2026, 10, 19, 9, 0).getTime()));
check(() => assert.throws(() => InboxIQ.dotWhen("2026-11-17T09:00", now), /already passed/));
check(() => assert.throws(() => InboxIQ.dotWhen("2027-02-30T09:00", now), /doesn't exist/, "Feb 30 does not roll into March"));
check(() => assert.throws(() => InboxIQ.dotWhen("2026-11-19T25:00", now), /doesn't exist/));
check(() => assert.equal(InboxIQ.dotSplitShow("Here is what I can show: three emails from Raja.").text,
  "Here is what I can show: three emails from Raja.", "the word show in a sentence is kept"));
check(() => assert.throws(() => InboxIQ.dotWhen("tomorrow", now), /YYYY-MM-DD/));
check(() => assert.throws(() => InboxIQ.dotWhen("2028-01-01T09:00", now), /within a year/));
check(() => assert.equal(InboxIQ.dotReminderTime({ in_minutes: 2 }, now), now + 120000));
check(() => assert.equal(InboxIQ.dotReminderTime({ in_minutes: "90" }, now), now + 90 * 60000));
check(() => assert.throws(() => InboxIQ.dotReminderTime({ in_minutes: 0 }, now), /in_minutes/));
check(() => assert.equal(InboxIQ.dotReminderTime({ at: "2026-11-19T09:00" }, now), new Date(2026, 10, 19, 9, 0).getTime()));
check(() => assert.equal(InboxIQ.dotSpoken(new Date(2026, 10, 19, 9, 0).getTime(), now), "tomorrow at 9:00 AM"));
check(() => assert.match(InboxIQ.dotSpoken(now + 5 * 60000, now), /^today at \d{1,2}:\d{2} [AP]M$/));
check(() => assert.equal(InboxIQ.dotSpoken(new Date(2026, 10, 27, 17, 30).getTime(), now), "Friday, Nov 27 at 5:30 PM"));
check(() => assert.match(InboxIQ.dotSystem(now, ME), /Wednesday 2026-11-18T10:00/));
check(() => assert.equal(InboxIQ.DOT_TOOLS.length, 22));
check(() => assert.match(InboxIQ.dotSystem(now, ME, [{ id: "k1", fact: "Sign emails as Abhiram" }]), /\[k1\] Sign emails as Abhiram/));
const decode = (raw) => Buffer.from(raw, "base64url").toString("utf8");
const mime = decode(InboxIQ.mimeMessage({ to: "Raja <raja@x.com>", subject: "Re: Hi\r\nBcc: evil@x.com", body: "Hello — thanks!\nAbhiram",
  in_reply_to: "<r1@x>", references: "<r1@x>" }));
check(() => assert.match(mime, /^To: Raja <raja@x.com>\r\n/));
check(() => assert.ok(!/\r\nBcc:/.test(mime), "a line break in the subject cannot add a header"));
check(() => assert.match(mime, /In-Reply-To: <r1@x>\r\nReferences: <r1@x>/));
check(() => assert.equal(Buffer.from(mime.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8"), "Hello — thanks!\r\nAbhiram"));
check(() => assert.match(decode(InboxIQ.mimeMessage({ to: "a@b.co", subject: "Café", body: "x" })), /Subject: =\?UTF-8\?B\?/));
check(() => assert.throws(() => InboxIQ.dotAddresses("raja, b@c.org"), /not an email address/));
const days = InboxIQ.chartData("days", [{ date: now - 3600e3 }, { date: now - 3600e3 }, { date: now - 3 * 864e5 }], now);
check(() => assert.equal(days.rows.length, 14));
check(() => assert.equal(days.rows.at(-1).value, 2));
check(() => assert.deepEqual(InboxIQ.chartData("categories", [{ category: "bill" }, { category: "bill" }, { category: "otp" }], now).rows
  .map((r) => [r.key, r.value]), [["bill", 2], ["otp", 1]]));
check(() => assert.throws(() => InboxIQ.chartData("pie", [], now), /Pick one/));
check(() => assert.deepEqual(InboxIQ.chartData("senders", [{ from_name: "SHEIN", sender: "SHEIN <a@shein.com>" },
  { from_name: "SHEIN", sender: "SHEIN <b@shein.com>" }, { from_name: "Raja", sender: "Raja <r@x.com>" }], now).rows
  .map((r) => [r.label, r.value]), [["SHEIN", 2], ["Raja", 1]], "one company from two addresses counts once"));

// --- without a key ---------------------------------------------------------------------
await send({ type: "connect" });
let r = await send({ type: "dot:say", text: "hello" });
check(() => assert.equal(groqDot.length, 0, "no key, no request"));
check(() => assert.match(last(r).text, /Groq key/));
await send({ type: "ai:key", key: "gsk_test" });
await send({ type: "dot:clear" });

// --- what needs me ---------------------------------------------------------------------
script = [[["inbox_overview", {}]], "PSE&G sent a bill, $84.12 due Nov 30."];
r = await send({ type: "dot:say", text: "What needs me today?" });
check(() => assert.equal(groqDot.length, 2, "one tool round, then the answer"));
check(() => assert.match(groqDot[0].messages[0].content, /You are Dot/));
check(() => assert.equal(groqDot[0].messages.at(-1).content, "What needs me today?"));
check(() => assert.match(toolResult(groqDot[1]), /bills_and_security/));
check(() => assert.match(toolResult(groqDot[1]), /Your bill is ready/));
check(() => assert.deepEqual(r.dot.lines.map((l) => l.role), ["user", "dot"]));
check(() => assert.equal(last(r).text, "PSE&G sent a bill, $84.12 due Nov 30."));
check(() => assert.ok(last(r).emails.some((e) => e.subject === "Your bill is ready"), "the emails it looked at come along"));
check(() => assert.equal(r.dot.unseen, 0, "an answer the person asked for is not new"));

// --- search, read and a reply written from the conversation -----------------------------
const BODY = "Hi Raja,\n\nThanks for reaching out. I'm interested in the Python Lead role.\nCould we talk on Thursday?\n\nBest,\nAbhiram";
script = [[["search_mail", { q: "from:raja" }]], [["read_email", { id: "18c0000000000001" }]],
  [["prepare_email", { thread_id: thread("18c0000000000001"), body: BODY }]], "Here's a reply. Check it and press Send."];
r = await send({ type: "dot:say", text: "Did Raja write? Tell him I'm interested and ask for Thursday" });
const searchBody = groqDot.at(-3);
check(() => assert.match(toolResult(searchBody), /Python Lead role/));
check(() => assert.ok(gmailCalls.some((c) => c.url.includes("/messages?q=from%3Araja"))));
check(() => assert.match(toolResult(groqDot.at(-2), 1), /Let me know/, "read_email gives the email's text"));
const card = last(r).cards[0];
check(() => assert.equal(card.kind, "email"));
check(() => assert.equal(card.status, "draft"));
check(() => assert.equal(card.to, "Raja <raja@staffing.com>", "a reply goes to the other person, not to the user's own last message"));
check(() => assert.equal(card.subject, "Re: Python Lead role in Irving, TX"));
check(() => assert.equal(card.in_reply_to, "<r1@staffing.com>"));
check(() => assert.equal(card.body, BODY));
check(() => assert.match(toolResult(groqDot.at(-1), 2), /Not sent/));
check(() => assert.equal(sentMail.length, 0, "preparing an email sends nothing"));
check(() => assert.equal(last(r).emails[0].from_name, "Raja"));
check(() => assert.deepEqual(last(r).cards.filter((c) => c.kind === "gmail"), [{ kind: "gmail", q: "from:raja", label: "Show all in Gmail" }],
  "a search can be opened whole in Gmail's list"));

// --- the person presses Send, after editing -------------------------------------------
const lineId = last(r).id;
r = await send({ type: "dot:send", line_id: lineId, index: 0, fields: { to: "", subject: "x", body: "y" } });
check(() => assert.match(r.error, /who it is to/));
// Send pressed in two Gmail tabs at once: one email goes out.
const pair = await Promise.all([1, 2].map(() => send({ type: "dot:send", line_id: lineId, index: 0,
  fields: { to: card.to, subject: card.subject, body: BODY + "\nPS: Thursday 3pm?" } })));
r = pair.find((x) => !x.error);
check(() => assert.match(pair.find((x) => x.error).error, /being sent|already sent/));
check(() => assert.equal(sentMail.length, 1));
check(() => assert.equal(sentMail[0].threadId, thread("18c0000000000001"), "the reply stays in Raja's thread"));
check(() => assert.equal(sentMail[0].auth, "Bearer token-send"));
check(() => assert.ok(tokenAsks.some((t) => t.interactive && t.scopes.includes("https://www.googleapis.com/auth/gmail.send")),
  "send access is asked for when sending, not before"));
check(() => assert.match(decode(sentMail[0].raw), /In-Reply-To: <r1@staffing.com>/));
const sentBody = Buffer.from(decode(sentMail[0].raw).split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8");
check(() => assert.match(sentBody, /PS: Thursday 3pm\?$/, "what the card shows is what is sent"));
const after = r.dot.lines.find((l) => l.id === lineId).cards[0];
check(() => assert.equal(after.status, "sent"));
check(() => assert.match(after.body, /PS: Thursday/));
r = await send({ type: "dot:send", line_id: lineId, index: 0, fields: { to: card.to, subject: "a", body: "b" } });
check(() => assert.match(r.error, /already sent/));
check(() => assert.equal(sentMail.length, 1, "pressing again does not send twice"));

// --- two searches: one Show all, the last; rows for every email looked at --------------
script = [[["search_mail", { q: "from:raja" }]], [["search_mail", { q: "from:pseg" }]], "Here they are."];
r = await send({ type: "dot:say", text: "Emails from Raja and PSE&G?" });
check(() => assert.deepEqual(last(r).cards.map((c) => c.q), ["from:pseg"]));
check(() => assert.match(groqDot.at(-2).tools.find((t) => t.function.name === "search_mail").function.description, /every match in Gmail/));

// --- an answer that says a card is ready when no tool made one -----------------------------
check(() => assert.deepEqual(InboxIQ.dotMissingCard("Check the card and press Send.", []), { label: "email", tool: "prepare_email" }));
check(() => assert.equal(InboxIQ.dotMissingCard("Check the card and press Send.", [{ kind: "email" }]), null));
check(() => assert.equal(InboxIQ.dotMissingCard("Check it and press Add to Tasks.", [{ kind: "task" }]), null));
check(() => assert.equal(InboxIQ.dotMissingCard("Check it and press Add.", [{ kind: "event" }]), null));
check(() => assert.equal(InboxIQ.dotMissingCard("Raja wrote twice.", []), null));
const sentBefore = sentMail.length;
script = [[["search_mail", { q: "from:raja" }]], "I've prepared a reply. Check the card and press Send.",
  [["prepare_email", { thread_id: thread("18c0000000000001"), body: BODY }]], "Here's a reply. Check it and press Send."];
r = await send({ type: "dot:say", text: "Reply to Raja: I'll send my resume by Thursday" });
check(() => assert.match(JSON.stringify(groqDot.at(-2).messages.at(-1)), /No email card is on screen/, "Dot is told no card was made"));
check(() => assert.deepEqual(last(r).cards.filter((c) => c.kind === "email").length, 1, "and makes the card on its second try"));
check(() => assert.equal(sentMail.length, sentBefore, "nothing is sent"));
script = ["I've prepared a reply. Check the card and press Send.", "Done, press Send."];
r = await send({ type: "dot:say", text: "Reply to him again" });
check(() => assert.equal(last(r).text, "I couldn't get the email card ready. Try asking again.", "a second false claim is not shown"));
check(() => assert.equal(last(r).cards.filter((c) => c.kind === "email").length, 0));

// --- a new email, a chart, memory -----------------------------------------------------
script = [[["prepare_email", { to: "priya", body: "Running late" }]], "Who is Priya?"];
r = await send({ type: "dot:say", text: "Tell Priya I'm late" });
check(() => assert.match(toolResult(groqDot.at(-1)), /not an email address/));
check(() => assert.equal(last(r).cards.length, 0));
script = [[["search_mail", { q: "from:raja" }], ["show_chart", { kind: "senders" }]], "Raja writes most."];
r = await send({ type: "dot:say", text: "Who emails me most?" });
check(() => assert.equal(last(r).emails.length, 0, "a chart answer gets no email list"));
check(() => assert.deepEqual(last(r).cards.map((c) => c.kind), ["chart"], "nor a Show all button"));
check(() => assert.match(JSON.stringify(groqDot.at(-1).messages.filter((m) => m.role === "tool")), /Don't list its numbers/));
check(() => assert.equal(last(r).cards[0].kind, "chart"));
check(() => assert.equal(last(r).cards[0].chart.type, "bars"));
check(() => assert.match(JSON.stringify(groqDot.at(-1).messages.filter((m) => m.role === "tool")), /Who writes most/));
script = [[["remember", { fact: "Sign emails as Abhiram" }]], "Got it."];
r = await send({ type: "dot:say", text: "Always sign my emails as Abhiram" });
check(() => assert.equal(r.dot.memory[0].fact, "Sign emails as Abhiram"));
script = ["Hello Abhiram."];
await send({ type: "dot:say", text: "hi" });
check(() => assert.match(groqDot.at(-1).messages[0].content, /Sign emails as Abhiram/, "memory reaches the model"));
r = await send({ type: "dot:forget", id: r.dot.memory[0].id });
check(() => assert.equal(r.dot.memory.length, 0));
script = ["Noted, short replies."];
r = await send({ type: "dot:say", text: "I'm interested in remote roles. Keep my replies short from now on." });
check(() => assert.deepEqual(r.dot.memory.map((m) => m.fact), ["Keep my replies short from now on."],
  "a lasting preference is kept even when the model forgets to"));
check(() => assert.deepEqual(InboxIQ.dotLasting("Never mind, what needs me?"), []));
check(() => assert.deepEqual(InboxIQ.dotLasting("I always get spam from Temu. Show me those."), [], "a habit of others is not a preference"));
check(() => assert.deepEqual(InboxIQ.dotLasting("Always sign as Abhiram."), ["Always sign as Abhiram."]));
r = await send({ type: "dot:forget", id: r.dot.memory[0].id });

// --- reminders -------------------------------------------------------------------------
const soon = new Date(Date.now() + 2 * 3600e3);
const at = soon.getFullYear() + "-" + String(soon.getMonth() + 1).padStart(2, "0") + "-" + String(soon.getDate()).padStart(2, "0") +
  "T" + String(soon.getHours()).padStart(2, "0") + ":" + String(soon.getMinutes()).padStart(2, "0");
script = [[["set_reminder", { text: "Pay the PSE&G bill", at, thread_id: thread("18c0000000000002") }]], "I'll remind you."];
r = await send({ type: "dot:say", text: "Remind me in two hours to pay the bill" });
check(() => assert.equal(r.dot.reminders.length, 1));
const rem = r.dot.reminders[0];
check(() => assert.equal(alarms["iqr|" + rem.id].when, rem.at, "a one-time alarm at that time"));
check(() => assert.match(rem.when, /^(today|tomorrow) at \d{1,2}:\d{2} [AP]M$/, "the panel gets the time in words"));
check(() => assert.match(toolResult(groqDot.at(-1)), /"when":"(today|tomorrow) at/, "the model gets it too"));
script = [[["set_reminder", { text: "Old", at: "2020-01-01T09:00" }]], "That time passed."];
await send({ type: "dot:say", text: "Remind me in 2020" });
check(() => assert.match(toolResult(groqDot.at(-1)), /already passed/, "a tool error goes back to the model"));
check(() => assert.equal(storage.inboxiq_dot.reminders.length, 1));
alarmFn({ name: "iqr|" + rem.id });
await new Promise((done) => setTimeout(done, 30));
r = await send({ type: "status" });
check(() => assert.equal(r.dot.reminders.length, 0, "a fired reminder is gone"));
check(() => assert.equal(last(r).text, "Reminder: Pay the PSE&G bill"));
check(() => assert.deepEqual(last(r).cards[0], { kind: "open", thread_id: thread("18c0000000000002"), label: "Open the email" }));
check(() => assert.equal(r.dot.unseen, 1, "the Dot writing first counts as new"));
check(() => assert.ok(notes.some((n) => n.id.startsWith("iqr|" + rem.id) && n.message === "Pay the PSE&G bill")));
r = await send({ type: "dot:seen" });
check(() => assert.equal(r.dot.unseen, 0));

script = [[["set_reminder", { text: "Call back", at }]], "Set."];
r = await send({ type: "dot:say", text: "Remind me to call back" });
const second = r.dot.reminders[0].id;
script = [[["cancel_reminder", { id: second }]], "Cancelled."];
r = await send({ type: "dot:say", text: "Cancel that" });
check(() => assert.equal(r.dot.reminders.length, 0));
check(() => assert.equal(alarms["iqr|" + second], undefined));

// Two reminders set in one step get their own ids.
script = [[["set_reminder", { text: "One", in_minutes: 30 }], ["set_reminder", { text: "Two", in_minutes: 30 }]], "Set both."];
r = await send({ type: "dot:say", text: "Two reminders in half an hour" });
check(() => assert.equal(new Set(r.dot.reminders.map((x) => x.id)).size, 2));
// Reloading the extension clears Chrome's alarms; a fresh start sets them again,
// and one whose time passed meanwhile fires.
Object.keys(alarms).forEach((k) => { if (k.startsWith("iqr|")) delete alarms[k]; });
storage.inboxiq_dot.reminders[1].at = Date.now() - 1000;
const [kept, missed] = storage.inboxiq_dot.reminders;
new Function(read("../src/background.js")).call(globalThis);
await new Promise((done) => setTimeout(done, 30));
check(() => assert.equal(alarms["iqr|" + kept.id].when, kept.at, "a pending reminder is set again after a reload"));
r = await send({ type: "status" });
check(() => assert.ok(!r.dot.reminders.some((x) => x.id === missed.id), "a missed one fires on start"));
check(() => assert.equal(last(r).text, "Reminder: Two"));
// Snooze on the notification sets the same reminder 10 minutes from now.
check(() => assert.ok(notes.some((n) => n.id.startsWith("iqr|" + missed.id) && n.buttons[0].title === "Snooze 10 minutes")));
snoozeFn("iqr|" + missed.id + "|", 0);
await new Promise((done) => setTimeout(done, 30));
r = await send({ type: "status" });
const snoozed = r.dot.reminders.find((x) => x.text === "Two");
check(() => assert.ok(snoozed && Math.abs(snoozed.at - (Date.now() + 600000)) < 5000, "snoozed for 10 minutes"));
check(() => assert.ok(alarms["iqr|" + snoozed.id]));
// The x in the reminders list cancels without asking the model.
r = await send({ type: "dot:cancel_reminder", id: snoozed.id });
check(() => assert.ok(!r.dot.reminders.some((x) => x.id === snoozed.id)));
check(() => assert.equal(alarms["iqr|" + snoozed.id], undefined));
script = [[["cancel_reminder", { id: kept.id }]], "Cancelled."];
r = await send({ type: "dot:say", text: "Cancel it" });
check(() => assert.equal(r.dot.reminders.length, 0));

const agentWaits = [];
InboxIQ.sleep = async (ms) => { agentWaits.push(ms); };
// --- agents it sets up itself ----------------------------------------------------------
script = [[["create_agent", { type: "watch", name: "Recruiters", about: "A recruiter writing to me about a role" }]], "Made a Recruiters agent."];
r = await send({ type: "dot:say", text: "Tell me whenever a recruiter writes" });
check(() => assert.deepEqual(agentWaits, [], "creating an agent from chat must not wait for its own chat to finish"));
check(() => assert.equal(r.agents.length, 1));
check(() => assert.equal(r.agents[0].job.about, "A recruiter writing to me about a role"));
check(() => assert.deepEqual(last(r).cards[0], { kind: "agent", id: r.agents[0].id, label: "Recruiters" }));
script = [[["create_agent", { type: "brief", name: "Morning", time: "8:00" }]], "Brief at 8."];
r = await send({ type: "dot:say", text: "Brief me at 8" });
check(() => assert.equal(r.agents.find((a) => a.type === "brief").job.time, "08:00"));
script = [[["change_agent", { id: "nobody", action: "pause" }]], "No such agent."];
await send({ type: "dot:say", text: "Pause nobody" });
check(() => assert.match(toolResult(groqDot.at(-1)), /no longer exists/));
script = [[["change_agent", { id: r.agents[0].id, action: "pause" }]], "Paused."];
r = await send({ type: "dot:say", text: "Pause recruiters" });
check(() => assert.equal(r.agents[0].paused, true));
script = [[["change_agent", { id: r.agents[0].id, action: "delete" }]], "Deleted."];
r = await send({ type: "dot:say", text: "Delete recruiters" });
check(() => assert.equal(r.agents.length, 1));

// --- remembering a conversation, and the running summary -------------------------------
const SUMMARY = "Raja offered a Python Lead role in Irving. Abhiram is interested if remote and at least $160k; a reply went out in Raja's thread. Still open: Raja's answer.";
script = [[["remember", { fact: SUMMARY, kind: "summary" }]], "Saved."];
r = await send({ type: "dot:say", text: "Remember this conversation" });
const FOLDED = "Talked about Raja's role (thread_id ff01); reply sent.";
check(() => assert.deepEqual(r.dot.memory.map((m) => [m.kind, m.fact]), [["summary", FOLDED]],
  "a remembered chat is written from the whole conversation"));
check(() => assert.ok(folds.some((f) => /User: Remember this conversation/.test(f)), "the remembered chat includes the latest lines"));
script = ["Hi."];
await send({ type: "dot:say", text: "hello" });
check(() => assert.match(groqDot.at(-1).messages[0].content, /Past conversation: Talked about Raja's role/));
const foldsNow = folds.length;
await send({ type: "dot:clear" });
script = [[["remember", { fact: SUMMARY, kind: "summary" }]], "Saved."];
r = await send({ type: "dot:say", text: "Remember this conversation" });
check(() => assert.equal(folds.length, foldsNow, "nothing to sum up in a new chat"));
check(() => assert.equal(r.dot.memory.at(-1).fact, SUMMARY, "then the model's own summary is kept"));
await send({ type: "dot:forget", id: r.dot.memory.at(-1).id });
check(() => assert.deepEqual(InboxIQ.dotToFold(Array.from({ length: 13 }, (_, i) => ({ at: i + 1 })), null), [], "too few older lines to fold"));
check(() => assert.equal(InboxIQ.dotToFold(Array.from({ length: 20 }, (_, i) => ({ at: i + 1 })), null).length, 12));
check(() => assert.equal(InboxIQ.dotToFold(Array.from({ length: 20 }, (_, i) => ({ at: i + 1 })), { upto: 7 }).length, 0,
  "lines the summary already covers are not folded again"));
check(() => assert.deepEqual(InboxIQ.dotToFold(Array.from({ length: 20 }, (_, i) => ({ at: i + 1 })), { upto: 6 }).map((l) => l.at), [7, 8, 9, 10, 11, 12]));
const longChat = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "x".repeat(1000),
  emails: [{ id: "m" + i, thread_id: "t" + i, from_name: "A", subject: "S" }] }));
const seen = InboxIQ.dotHistory(longChat);
check(() => assert.equal(seen.length, InboxIQ.DOT_CONTEXT));
check(() => assert.ok(seen[0].content.length < 300 && !/Emails in this answer/.test(seen[0].content), "older lines are cut short"));
check(() => assert.ok(seen.at(-1).content.length > 1000 && /id m9/.test(seen.at(-1).content), "the newest keep their emails"));
const foldsBefore = folds.length;
for (let i = 0; i < 10; i++) { script = ["ok " + i]; await send({ type: "dot:say", text: "note " + i }); }
check(() => assert.ok(folds.length > foldsBefore, "older lines are summed up once there are enough"));
check(() => assert.match(folds.at(-1), /User: /));
check(() => assert.equal(storage.inboxiq_dot.summary.text, "Talked about Raja's role (thread_id ff01); reply sent."));
script = ["Sure."];
await send({ type: "dot:say", text: "what did we decide?" });
check(() => assert.match(groqDot.at(-1).messages[0].content, /Earlier in this conversation \(summed up\): Talked about Raja's role/));
const covered = storage.inboxiq_dot.summary.upto;
check(() => assert.ok(covered > 0));
r = await send({ type: "dot:clear" });
check(() => assert.equal(storage.inboxiq_dot.summary, null, "clearing the chat drops its running summary"));
check(() => assert.equal(r.dot.memory.length, 1, "but keeps a remembered conversation"));

// --- the model sees only recent lines; limits -----------------------------------------
check(() => assert.ok(groqDot.at(-1).messages.length <= 1 + InboxIQ.DOT_CONTEXT + 2));
storage.inboxiq_dot.calls = { day: InboxIQ.agentToday(), count: InboxIQ.DOT_DAILY };
const before = groqDot.length;
r = await send({ type: "dot:say", text: "Anything else?" });
check(() => assert.equal(groqDot.length, before, "no request past the daily limit"));
check(() => assert.match(last(r).text, /today's limit/));
r = await send({ type: "dot:clear" });
check(() => assert.equal(r.dot.lines.length, 0));
check(() => assert.ok(r.agents.length === 1, "clearing the conversation keeps the agents"));

// --- today's to-do list --------------------------------------------------------------
storage.inboxiq_dot.calls = {}; // a new day for the Dot
r = await send({ type: "todo:get" });
check(() => assert.equal(todoAsks.length, 1, "opening Gmail plans the day"));
check(() => assert.equal(r.todo.plan.layout, "focus"));
const todoItem = r.todo.plan.sections[0].items[0];
check(() => assert.ok(todoItem.email && todoItem.email.thread_id, "an item links to its email"));
r = await send({ type: "todo:get" });
check(() => assert.equal(todoAsks.length, 1, "nothing new: no second plan"));
r = await send({ type: "todo:done", id: todoItem.id, done: true });
check(() => assert.equal(r.todo.done[todoItem.id], true));
todoReply = { title: "Timeline", layout: "timeline", sections: [
  { title: "Today", icon: "reply", tone: "teal", items: [{ ref: "e1", text: "Pay the PSE&G bill", action: "open" }] }] };
script = [[["make_todo", { style: "a timeline, money first" }]], "Done, it's a timeline now."];
r = await send({ type: "dot:say", text: "Make my to-do list a timeline with money first" });
check(() => assert.equal(todoAsks.length, 2));
check(() => assert.match(todoAsks.at(-1), /How the user wants the list: a timeline, money first/));
check(() => assert.equal(r.todo.plan.layout, "timeline"));
check(() => assert.equal(r.todo.style, "a timeline, money first", "the style is kept for later days"));
check(() => assert.equal(r.todo.done[todoItem.id], true, "a ticked item stays ticked when the list is planned again"));
check(() => assert.deepEqual(last(r).cards.find((c) => c.kind === "todo"), { kind: "todo", label: "Show my to-do list" }));
check(() => assert.match(groqDot.at(-1).messages.filter((m) => m.role === "tool").map((m) => m.content).join(), /pinned at the top/));

// --- Groq busy: wait as long as it says; Dot goes before background work ------------
storage.inboxiq_dot.calls = {};
const waits = [];
InboxIQ.sleep = async (ms) => { waits.push(ms); };
busyOnce = true;
script = ["Here."];
r = await send({ type: "dot:say", text: "hello" });
check(() => assert.equal(last(r).text, "Here.", "a busy answer is tried again"));
check(() => assert.ok(waits.includes(7300), "after the seconds Groq gave, not sooner"));
InboxIQ.sleep = (ms) => new Promise((done) => setTimeout(done, 0));
InboxIQ.dotActive = 1;
const before429 = groqAll.length;
const background = InboxIQ.ask("k", "background job", "x");
await new Promise((done) => setTimeout(done, 20));
check(() => assert.equal(groqAll.length, before429, "background work waits while Dot answers"));
InboxIQ.dotActive = 0;
await background;
check(() => assert.equal(groqAll.length, before429 + 1, "and goes once Dot is done"));
InboxIQ.dotActive = 1;
await InboxIQ.ask("k", "reply draft", "x", 0, true);
check(() => assert.equal(groqAll.length, before429 + 2, "what the person asked for does not wait"));
InboxIQ.dotActive = 0;
InboxIQ.sleep = async () => {};

// --- summaries ---------------------------------------------------------------------------
script = [[["read_emails", {}]], "Raja wants to talk about the role."];
r = await send({ type: "dot:say", text: "Summarize what's important", open_thread: "18c0000000000001" });
check(() => assert.match(groqDot.at(-2).messages[0].content, /open in Gmail now has thread_id 18c0000000000001\. Use it only when they mean that email/));
const summed = JSON.parse(toolResult(groqDot.at(-1)));
check(() => assert.ok(summed.emails.length >= 1 && summed.emails.length <= 5, "up to 5 important emails"));
check(() => assert.match(summed.emails[0].text, /Let me know\./, "with their real text, not just the preview"));
check(() => assert.ok(last(r).emails.length >= 1, "the emails are rows under the summary"));
script = [[["read_emails", { thread_id: "not an id" }]], "Hm."];
r = await send({ type: "dot:say", text: "Summarize this" });
check(() => assert.match(toolResult(groqDot.at(-1)), /real thread_id/));

// --- calendar ------------------------------------------------------------------------------
script = [[["calendar_events", {}]], "Press Connect."];
r = await send({ type: "dot:say", text: "What's on my calendar?" });
check(() => assert.deepEqual(last(r).cards.find((c) => c.kind === "calendar_connect"), { kind: "calendar_connect", label: "Connect Google tools" }));
check(() => assert.equal(calCalls.length, 0, "nothing is asked of Google before they connect"));
r = await send({ type: "calendar:today" });
check(() => assert.equal(r.calendar.connected, false));
r = await send({ type: "calendar:connect" });
check(() => assert.equal(r.calendar.connected, true));
check(() => assert.deepEqual(r.calendar.events.map((e) => e.title), ["Standup"], "cancelled events are left out"));
script = [[["calendar_events", { days: 7 }]], "Standup at 3."];
r = await send({ type: "dot:say", text: "What's on this week?" });
check(() => assert.match(toolResult(groqDot.at(-1)), /"title":"Standup".*"minutes":15/));
check(() => assert.match(calCalls.at(-1).url, /timeMin=.*timeMax=/));

const tomorrow = new Date(Date.now() + 86400e3);
const ymd = tomorrow.getFullYear() + "-" + String(tomorrow.getMonth() + 1).padStart(2, "0") + "-" + String(tomorrow.getDate()).padStart(2, "0");
script = [[["prepare_event", { title: "Call with Satwik", start: ymd + "T15:00", minutes: 45, guests: "satwik@example.com" }]], "Check the card and press Add."];
r = await send({ type: "dot:say", text: "Add a call with Satwik tomorrow at 3" });
const evLine = last(r);
const evIndex = evLine.cards.findIndex((c) => c.kind === "event");
check(() => assert.equal(evLine.cards[evIndex].status, "draft"));
check(() => assert.deepEqual(evLine.cards[evIndex].guests, [], "a guest address Dot made up is left off the card"));
check(() => assert.match(toolResult(groqDot.at(-1)), /left off.*satwik@example\.com/));
check(() => assert.equal(calCalls.filter((c) => c.method === "POST").length, 0, "nothing is added before Add"));
r = await send({ type: "dot:add_event", line_id: evLine.id, index: evIndex, fields: { title: "Call with Satwik", start: ymd + "T15:30", minutes: "45", guests: "satwik@example.com" } });
const posted = calCalls.filter((c) => c.method === "POST");
check(() => assert.equal(posted.length, 1));
check(() => assert.match(posted[0].url, /sendUpdates=all/, "guests get an invite"));
check(() => assert.equal(new Date(posted[0].body.start.dateTime).getHours(), 15));
check(() => assert.equal(new Date(posted[0].body.start.dateTime).getMinutes(), 30, "the person's edit is what gets added"));
check(() => assert.equal((Date.parse(posted[0].body.end.dateTime) - Date.parse(posted[0].body.start.dateTime)) / 60000, 45));
check(() => assert.deepEqual(posted[0].body.attendees, [{ email: "satwik@example.com" }]));
check(() => assert.equal(last(r).cards[evIndex].status, "added"));
r = await send({ type: "dot:add_event", line_id: evLine.id, index: evIndex, fields: {} });
check(() => assert.match(r.error, /already added/));
check(() => assert.equal(calCalls.filter((c) => c.method === "POST").length, 1, "Add twice adds once"));
script = [[["prepare_event", { title: "Call with Satwik", start: ymd + "T15:00", guests: "satwik@example.com" }]], "Check the card."];
r = await send({ type: "dot:say", text: "Add a call with satwik@example.com tomorrow at 3" });
check(() => assert.deepEqual(last(r).cards.find((c) => c.kind === "event").guests, ["satwik@example.com"], "an address the person typed stays"));

check(() => assert.throws(() => InboxIQ.calCard({ title: "x", start: "2020-01-01" }), /already passed/));
check(() => assert.throws(() => InboxIQ.calCard({ title: "x", start: ymd + "T10:00", guests: "not an email" }), /not an email address/));
const allDay = InboxIQ.calBody(InboxIQ.calCard({ title: "Rent due", start: ymd }));
check(() => assert.equal(allDay.start.date, ymd));
check(() => assert.ok(allDay.end.date > ymd, "an all-day event ends the next day"));

// --- Meet, maps, contacts, tasks, Drive ----------------------------------------------------
script = [[["prepare_event", { title: "Call with Raja", start: ymd + "T11:00", meet: true }]], "Check the card."];
r = await send({ type: "dot:say", text: "Set up a call with Raja tomorrow at 11" });
const meetLine = last(r);
const meetIndex = meetLine.cards.findIndex((c) => c.kind === "event");
check(() => assert.equal(meetLine.cards[meetIndex].meet, true));
r = await send({ type: "dot:add_event", line_id: meetLine.id, index: meetIndex, fields: { meet: true } });
const meetPost = calCalls.filter((c) => c.method === "POST").at(-1);
check(() => assert.match(meetPost.url, /conferenceDataVersion=1/));
check(() => assert.equal(meetPost.body.conferenceData.createRequest.conferenceSolutionKey.type, "hangoutsMeet"));
check(() => assert.equal(InboxIQ.calBody(InboxIQ.calCard({ title: "x", start: ymd + "T10:00", meet: false })).conferenceData, undefined,
  "no Meet link unless asked"));
check(() => assert.equal(InboxIQ.calCard({ title: "x", start: ymd, meet: true }).meet, false, "an all-day event has no call"));

script = [[["show_map", { place: "12 Main St, Edison NJ" }]], "It's in Edison."];
r = await send({ type: "dot:say", text: "Where is the dinner?" });
check(() => assert.deepEqual(last(r).cards.find((c) => c.kind === "map"), { kind: "map", place: "12 Main St, Edison NJ" }));
script = [[["show_map", { place: "  " }]], "Hm."];
r = await send({ type: "dot:say", text: "Map it" });
check(() => assert.match(toolResult(groqDot.at(-1)), /Give the address/));

script = [[["find_contact", { name: "Raja" }]], "raja@example.com"];
r = await send({ type: "dot:say", text: "What's Raja's email?" });
check(() => assert.deepEqual(JSON.parse(toolResult(groqDot.at(-1))).people,
  [{ name: "Raja Kumar", email: "raja@example.com" }, { name: "", email: "raja.k@work.example" }], "contacts and people emailed, once each"));
check(() => assert.match(googleCalls.at(-1).url, /query=Raja/));

script = [[["find_files", { q: "offer letter" }]], "Found it."];
r = await send({ type: "dot:say", text: "Find the offer letter" });
const filesCardSeen = last(r).cards.find((c) => c.kind === "files");
check(() => assert.equal(filesCardSeen.files[0].name, "Offer letter.pdf"));
check(() => assert.equal(filesCardSeen.files[0].type, "pdf"));
check(() => assert.equal(filesCardSeen.files[1].type, "document"));
check(() => assert.match(decodeURIComponent(googleCalls.at(-1).url), /fullText contains 'offer letter'.*trashed = false/));
script = [[["find_files", { q: "it's" }]], "None."];
r = await send({ type: "dot:say", text: "find it's" });
check(() => assert.doesNotMatch(decodeURIComponent(googleCalls.at(-1).url), /'it's'/, "a quote cannot break the Drive query"));

const taskPosts = () => googleCalls.filter((c) => c.method === "POST" && c.url.includes("/tasks/"));
script = [[["prepare_task", { title: "Pay PSE&G bill", due: ymd }]], "Press Add to Tasks."];
r = await send({ type: "dot:say", text: "Add paying the bill to my tasks" });
const taskLine = last(r);
const taskIndex = taskLine.cards.findIndex((c) => c.kind === "task");
check(() => assert.equal(taskLine.cards[taskIndex].status, "draft"));
check(() => assert.equal(taskPosts().length, 0, "nothing is added before Add to Tasks"));
r = await send({ type: "dot:add_task", line_id: taskLine.id, index: taskIndex, fields: { title: "Pay the PSE&G bill", due: ymd, notes: "" } });
check(() => assert.deepEqual(taskPosts()[0].body, { title: "Pay the PSE&G bill", due: ymd + "T00:00:00.000Z" }));
check(() => assert.equal(last(r).cards[taskIndex].status, "added"));
r = await send({ type: "dot:add_task", line_id: taskLine.id, index: taskIndex, fields: {} });
check(() => assert.match(r.error, /already added/));
check(() => assert.equal(taskPosts().length, 1, "Add twice adds once"));
check(() => assert.throws(() => InboxIQ.taskCard({ title: "x", due: "2020-01-01" }), /already passed/));
check(() => assert.throws(() => InboxIQ.taskCard({ title: "x", due: "Friday" }), /YYYY-MM-DD/));

// A day the person named wins over the date the model picked.
const dayYmd = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const base = new Date(); base.setHours(0, 0, 0, 0);
const thu = new Date(base); thu.setDate(base.getDate() + ((4 - base.getDay() + 7) % 7 || 7));
const satAfter = new Date(thu); satAfter.setDate(thu.getDate() + 2);
script = [[["prepare_task", { title: "Send my resume to Akanksha", due: dayYmd(satAfter) }]],
  [["prepare_task", { title: "Send my resume to Akanksha", due: dayYmd(thu) }]], "Check the card and press Add to Tasks."];
r = await send({ type: "dot:say", text: "Add send my resume to Akanksha to my tasks for Thursday" });
check(() => assert.match(toolResult(groqDot.at(-2)), /doesn't match what they said: Thursday/));
check(() => assert.equal(last(r).cards.filter((c) => c.kind === "task").length, 1, "only the right card is shown"));
check(() => assert.equal(last(r).cards.find((c) => c.kind === "task").due, dayYmd(thu)));
script = [[["prepare_task", { title: "Send my resume", due: dayYmd(thu) }]], "Added a task: send my resume, due Thursday."];
r = await send({ type: "dot:say", text: "Add send my resume to my tasks for Thursday" });
check(() => assert.doesNotMatch(last(r).text, /Added a task/, "a card that isn't added yet isn't called added"));

r = await send({ type: "todo:get", force: true });
const todoId = r.todo.plan.sections[0].items[0].id;
r = await send({ type: "todo:to_tasks", id: todoId });
check(() => assert.equal(r.todo.tasked[todoId], true));
check(() => assert.equal(taskPosts().at(-1).body.title, "Pay the PSE&G bill"));
r = await send({ type: "todo:to_tasks", id: todoId });
check(() => assert.match(r.error, /already in Google Tasks/));

const unanswered = InboxIQ.dotHistory([{ role: "user", text: "Add the call" }, { role: "user", text: "What's Akanksha's email?" }]);
check(() => assert.deepEqual(unanswered.map((m) => m.content), ["What's Akanksha's email?"], "an unanswered question is left out"));

// --- the summary ready when the panel opens -------------------------------------------------
const wed = new Date(2026, 10, 25, 21, 58).getTime();  // Wed Nov 25
const dayCases = { "tomorrow": "2026-11-26", "lunch tomorrow at 12:30": "2026-11-26", "today": "2026-11-25", "Friday": "2026-11-27",
  "Wednesday": "2026-11-25", "next Wednesday": "2026-12-02", "Dec 3": "2026-12-03", "Thursday, December 3": "2026-12-03",
  "3rd of December": "2026-12-03", "12/5": "2026-12-05", "Jan 5": "2027-01-05", "2026-12-01": "2026-12-01", "soon": null, "Feb 30": null };
Object.entries(dayCases).forEach(([text, want]) => check(() => assert.equal(InboxIQ.dayFrom(text, wed), want, text)));
const sentYesterday = InboxIQ.summaryClean({ items: [{ ref: "m1", line: "Lunch", event: { title: "Lunch", day: "tomorrow", time: "12:30", minutes: 60 },
  task: { title: "Return book", day: "Wednesday, December 2" } }] }, [{ id: "x", thread_id: "y", from_name: "A", subject: "S", date: wed }], wed + 3 * 3600e3);
check(() => assert.equal(sentYesterday.items[0].event.start, "2026-11-26T12:30", "'tomorrow' counts from the day the email was sent"));
check(() => assert.equal(sentYesterday.items[0].task.due, "2026-12-02"));

r = await send({ type: "brief:get", visit: true });
check(() => assert.equal(r.brief.headline, "Raja is waiting on you."));
check(() => assert.equal(r.brief.items.filter((i) => i.line === "made up").length, 0, "a made-up ref is dropped"));
const bi = r.brief.items[0];
check(() => assert.equal(bi.place, "12 Main St, Edison, NJ"));
check(() => assert.deepEqual([bi.event.start, bi.event.minutes], [ymd + "T15:00", 30]));
check(() => assert.deepEqual(bi.task, { title: "Send Raja your resume", due: ymd }));
check(() => assert.ok(r.brief.counts && r.brief.counts.since > 0, "the heads-up says since when"));
const bad = r.brief.items.find((i) => i.line === "Bad dates are dropped.");
if (bad) check(() => assert.deepEqual([bad.event, bad.task], [null, null], "a past or unreadable date is left off"));
r = await send({ type: "brief:act", id: bi.id, action: "event" });
const actEvent = last(r).cards.find((c) => c.kind === "event");
check(() => assert.equal(actEvent.status, "draft", "the event waits for Add"));
check(() => assert.equal(actEvent.location, "12 Main St, Edison, NJ"));
check(() => assert.equal(actEvent.meet, true, "a call gets a Meet link"));
r = await send({ type: "brief:act", id: bi.id, action: "task" });
check(() => assert.equal(last(r).cards.find((c) => c.kind === "task").due, ymd));
r = await send({ type: "brief:act", id: "nope", action: "task" });
check(() => assert.match(r.error, /no longer in the summary/));
check(() => assert.match(bi.line, /Python Lead/));
check(() => assert.ok(bi.thread_id, "each line opens its email"));
check(() => assert.match(summaryAsks.at(-1), /\[m1\] .* \| From: .*\n\S/, "each email goes with its text"));
check(() => assert.match(summaryAsks.at(-1), /\| Sent: \w{3}, \w{3} \d+/, "the sent day, so 'tomorrow' counts from it"));
const asksBefore = summaryAsks.length;
r = await send({ type: "brief:get" });
check(() => assert.equal(summaryAsks.length, asksBefore, "opening Gmail again with nothing new asks nothing"));
r = await send({ type: "brief:get", force: true });
check(() => assert.equal(summaryAsks.length, asksBefore + 1, "the refresh button writes it again"));
const many = InboxIQ.summaryClean({ items: Array.from({ length: 9 }, (_, i) => ({ ref: "m" + (i + 1), line: "x" + i })) },
  Array.from({ length: 9 }, (_, i) => ({ id: "e" + i, thread_id: "t" + i, from_name: "A", subject: "S" })));
check(() => assert.equal(many.items.length, 6, "the summary stays short"));
check(() => assert.deepEqual(InboxIQ.summaryClean(null, []), { headline: "", items: [] }));

// Reply ideas, call links, reminders, tags and Done.
const extras = InboxIQ.summaryClean({ items: [{ ref: "m1", line: "Call", replies: ["Yes, Thursday works", "", "Friday?", "third"] }] },
  [{ id: "c1", thread_id: "c2", from_name: "A", subject: "S", text: "Join https://meet.google.com/abc-defg-hij now" }]);
check(() => assert.deepEqual(extras.items[0].replies, ["Yes, Thursday works", "Friday?"], "at most two reply ideas"));
check(() => assert.equal(extras.items[0].join, "https://meet.google.com/abc-defg-hij"));
check(() => assert.equal(InboxIQ.callLink("Zoom: https://us02web.zoom.us/j/1234567890?pwd=Ab.c1"), "https://us02web.zoom.us/j/1234567890?pwd=Ab.c1"));
check(() => assert.equal(InboxIQ.callLink("see https://evil.example/meet.google.com/abc-defg-hij"), "", "only real Meet or Zoom links"));
check(() => assert.equal(InboxIQ.briefRemindAt("hour", wed), wed + 3600e3));
check(() => assert.equal(InboxIQ.briefRemindAt("tonight", new Date(2026, 10, 25, 14).getTime()), new Date(2026, 10, 25, 19).getTime()));
check(() => assert.equal(InboxIQ.briefRemindAt("tonight", wed), new Date(2026, 10, 26, 19).getTime(), "past 6 PM, tomorrow evening"));
check(() => assert.equal(InboxIQ.briefRemindAt("morning", wed), new Date(2026, 10, 26, 9).getTime()));
check(() => assert.throws(() => InboxIQ.briefRemindAt("someday", wed)));
r = await send({ type: "brief:get" });
const firstId = r.brief.items[0].id, shown = r.brief.items.length;
r = await send({ type: "brief:act", id: firstId, action: "remind", when: "hour" });
check(() => assert.ok(r.dot.reminders.some((x) => x.thread_id === bi.thread_id), "Remind me sets a reminder for that email"));
r = await send({ type: "brief:act", id: firstId, action: "done" });
check(() => assert.deepEqual([r.brief.items.length, r.brief.done], [shown - 1, 1], "Done takes the line off for today"));
r = await send({ type: "brief:get", force: true });
check(() => assert.equal(r.brief.done, 1, "Done lasts when the summary is written again"));
r = await send({ type: "brief:act", id: "", action: "undone" });
check(() => assert.deepEqual([r.brief.items.length, r.brief.done], [shown, 0], "Bring back shows them again"));


// --- a card's date must match the day the person named ------------------------------------
const fri = new Date(2026, 10, 27, 1, 30).getTime();   // Friday, Nov 27
check(() => assert.match(InboxIQ.dotDayCheck("Add it to my tasks for Thursday", "2026-11-28", fri), /Thursday \(2026-12-03\)/));
check(() => assert.equal(InboxIQ.dotDayCheck("Add it to my tasks for Thursday", "2026-12-03", fri), null));
check(() => assert.equal(InboxIQ.dotDayCheck("Add it for next Thursday", "2026-12-10", fri), null, "the Thursday after counts too"));
check(() => assert.match(InboxIQ.dotDayCheck("Lunch tomorrow at 1", "2026-11-29", fri), /tomorrow/));
check(() => assert.equal(InboxIQ.dotDayCheck("Lunch tomorrow at 1", "2026-11-28", fri), null));
check(() => assert.equal(InboxIQ.dotDayCheck("Put the meeting from my email on my calendar", "2027-01-05", fri), null, "no day named: the email decides"));
check(() => assert.equal(InboxIQ.dotSaysAdded("Task created: “Send resume” due Thursday.", [{ kind: "task", status: "draft" }]), true));
check(() => assert.equal(InboxIQ.dotSaysAdded("I've added the lunch to your calendar.", [{ kind: "event", status: "draft" }]), true));
check(() => assert.equal(InboxIQ.dotSaysAdded("I\u2019ve created a task titled \u201cSend my resume\u201d due Thursday.", [{ kind: "task", status: "draft" }]), true));
check(() => assert.equal(InboxIQ.dotSaysAdded("Created a new task for Thursday.", [{ kind: "task", status: "draft" }]), true));
check(() => assert.equal(InboxIQ.dotSaysAdded("A task to send your resume, due Thursday; check the card and press Add to Tasks.", [{ kind: "task", status: "draft" }]), false));
check(() => assert.equal(InboxIQ.dotSaysAdded("Task created.", []), false, "only when a draft card is on screen"));

// --- a reply that says it's done needs the tool that does it -----------------------------
check(() => assert.equal(InboxIQ.dotNotDone("I've removed the short-reply preference from my memory.", []), "forget"));
check(() => assert.equal(InboxIQ.dotNotDone("I've removed the short-reply preference from my memory.", ["forget"]), null));
check(() => assert.equal(InboxIQ.dotNotDone("Both reminders have been cancelled.", ["list_reminders"]), "cancel_reminder"));
check(() => assert.equal(InboxIQ.dotNotDone("Both agents have been deleted.", ["change_agent", "change_agent"]), null));
check(() => assert.equal(InboxIQ.dotNotDone("Created a watch-agent named Recruiter Alert.", []), "create_agent"));
check(() => assert.equal(InboxIQ.dotNotDone("I set a reminder for you in 30 minutes.", ["set_reminder"]), null));
check(() => assert.equal(InboxIQ.dotNotDone("You have two reminders today.", ["list_reminders"]), null, "only claims of doing"));
script = ["I've removed that from my memory.", [["forget", { id: "nope" }]], "That didn't work: nothing is remembered with that id."];
r = await send({ type: "dot:say", text: "Forget that" });
check(() => assert.match(JSON.stringify(groqDot.at(-2).messages.at(-1)), /forget didn't succeed/, "Dot is told it didn't happen"));
check(() => assert.match(last(r).text, /didn't work/));

// --- "this email" means the one open in Gmail ---------------------------------------------
check(() => assert.match(InboxIQ.dotOpenHint("Summarize this email", "1a215cad3e791da4"), /not one from earlier in the chat\. Call read_emails with thread_id 1a215cad3e791da4 first/));
check(() => assert.match(InboxIQ.dotOpenHint("What's on my calendar?", "1a215cad3e791da4"), /Use it only when they mean that email/));
check(() => assert.equal(InboxIQ.dotOpenHint("Summarize this email", "FMfcgz"), "", "only a real thread id"));

// --- follow-ups: mail the person sent that nobody answered ------------------------------
const DAY = 86400000; const ago = (d) => String(Date.now() - d * DAY);
const msg = (id, from, to, d, extra) => ({ id, internalDate: ago(d), labelIds: extra || [],
  payload: { headers: headers({ From: from, To: to, Subject: "About " + id }) } });
const picked = InboxIQ.followPick([
  { id: "t1", messages: [msg("a", "Raja <raja@x.com>", ME, 9), msg("b", "Me <" + ME + ">", "Raja <raja@x.com>", 4)] },
  { id: "t2", messages: [msg("c", ME, "Ann <ann@x.com>", 6), msg("d", "Ann <ann@x.com>", ME, 5)] },
  { id: "t3", messages: [msg("e", ME, "Bo <bo@x.com>", 1)] },
  { id: "t4", messages: [msg("f", ME, "no-reply@shop.example", 5)] },
  { id: "t5", messages: [msg("g", ME, "Cy <cy@x.com>", 8), msg("h", ME, "Cy <cy@x.com>", 0, ["DRAFT"])] },
  { id: "t6", messages: [msg("i", ME, ME, 5)] },
], ME, Date.now());
check(() => assert.deepEqual(picked.map((p) => p.thread_id), ["t5", "t1"], "only threads whose newest sent message waits 3+ days, oldest first"));
check(() => assert.equal(picked[1].to_name, "Raja"));
check(() => assert.equal(picked[1].days, 4));
check(() => assert.equal(InboxIQ.followBody({ to_name: "Raja Kumar", subject: "Re: Python Lead role" }),
  "Hi Raja,\n\nJust following up on my email about “Python Lead role”. Could you let me know when you get a chance?\n\nThanks"));
check(() => assert.deepEqual(InboxIQ.alertPick([{ id: "1", category: "bill" }, { id: "2", category: "promotion" }, { id: "3", category: "security" }], ["3"])
  .map((m) => m.id), ["1"], "bills and security notices, each once"));

script = [[["follow_ups", { refresh: true }]], "Priya hasn't answered your portfolio email in 5 days."];
r = await send({ type: "dot:say", text: "Who hasn't replied to me?" });
check(() => assert.match(toolResult(groqDot.at(-1)), /"to":"Priya Shah".*"days_waiting":5/));
check(() => assert.equal(last(r).emails[0].thread_id, "aa7700", "the unanswered email shows as a row"));
check(() => assert.equal(r.follow.items.length, 1));
const sentNow = sentMail.length;
r = await send({ type: "follow:act", thread_id: "aa7700", action: "draft" });
const fcard = last(r).cards[0];
check(() => assert.equal(fcard.kind, "email"));
check(() => assert.equal(fcard.to, "Priya Shah <priya@studio.example>", "a follow-up goes to whom the person wrote to, not to themselves"));
check(() => assert.equal(fcard.subject, "Re: Portfolio review"));
check(() => assert.match(fcard.body, /^Hi Priya,\n\nJust following up on my email about “Portfolio review”/));
check(() => assert.equal(sentMail.length, sentNow, "a follow-up draft sends nothing"));
r = await send({ type: "follow:act", thread_id: "aa7700", action: "remind", when: "hour" });
check(() => assert.match(last(r).text, /^I'll remind you to follow up with Priya Shah (today|tomorrow) at/));
r = await send({ type: "follow:act", thread_id: "aa7700", action: "done" });
check(() => assert.deepEqual([r.follow.items.length, r.follow.done], [0, 1]));
r = await send({ type: "follow:act", thread_id: "", action: "undone" });
check(() => assert.equal(r.follow.items.length, 1, "Bring back"));
check(() => assert.equal(r.alerts_on, true, "alerts are on unless turned off"));
const wait = () => new Promise((res) => setTimeout(res, 50));
const followNotes = () => notes.filter((n) => n.title === "InboxIQ · Follow up?");
alarmFn({ name: "inboxiq-agents" }); await wait();
check(() => assert.equal(followNotes().length, 1, "the timer raises a follow-up alert"));
check(() => assert.match(followNotes()[0].message, /^No reply from Priya Shah in 5 days — Portfolio review$/));
alarmFn({ name: "inboxiq-agents" }); await wait();
check(() => assert.equal(followNotes().length, 1, "once per email"));
r = await send({ type: "alerts:set", on: false });
check(() => assert.equal(r.alerts_on, false));
r = await send({ type: "alerts:set", on: true });
check(() => assert.equal(r.alerts_on, true));

// --- read-only -------------------------------------------------------------------------
check(() => assert.deepEqual(gmailCalls.filter((c) => c.method !== "GET").map((c) => c.url.replace(/^.*\/users\/me/, "")),
  ["/messages/send"], "the one write is the email the person sent"));

console.log(checks + " dot checks passed");
