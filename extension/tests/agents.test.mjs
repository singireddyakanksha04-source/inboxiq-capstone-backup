// Agents, end to end through the service worker with a stand-in Gmail (scan,
// history and messages) and a stand-in Groq: creating a watch agent, its first
// look, the timer round reading only new mail, rules before the model, the
// daily request limit, notifications and the badge, pause, seen and dismiss,
// and that nothing is written to Gmail. No Google or Groq account involved.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (name) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
const headers = (h) => Object.entries(h).map(([name, value]) => ({ name, value }));
const ME = "someone@example.com";

// The inbox as the first scan sees it, newest first.
const MAIL = {
  s1: { from: "Monster <alerts@monster.com>", subject: "Your job alert for: Python Developer", snippet: "Here are today's jobs" },
  s2: { from: "Mohamed Arif <arif@techrec.com>", subject: "Business Analyst in New York", snippet: "Hi, I am a technical recruiter. Are you open to this role?" },
  s3: { from: "Priya Shah <priya@example.com>", subject: "Project sync", snippet: "Could we meet Thursday?" },
};
let INBOX = ["s1", "s2", "s3"];
// What Gmail's history reports after the stored id, per call.
let historyQueue = [];
let historyExpired = false;

let listener; let alarmFn; let clickFn;
const storage = {};
const alarms = {}; const notes = []; const badge = { text: "" }; const opened = [];
globalThis.chrome = {
  identity: { getAuthToken(_, cb) { cb("token-1"); }, removeCachedAuthToken(_, cb) { cb(); } },
  runtime: { onMessage: { addListener: (fn) => { listener = fn; } }, lastError: undefined },
  storage: { local: {
    get: async (key) => (key in storage ? { [key]: structuredClone(storage[key]) } : {}),
    set: async (obj) => { Object.assign(storage, structuredClone(obj)); },
    remove: async (key) => { delete storage[key]; },
  } },
  alarms: {
    get: (name, cb) => cb(alarms[name]),
    create: (name, info) => { alarms[name] = info; },
    onAlarm: { addListener: (fn) => { alarmFn = fn; } },
  },
  notifications: {
    create: (id, opts) => { notes.push({ id, ...opts }); },
    clear: () => {},
    onClicked: { addListener: (fn) => { clickFn = fn; } },
  },
  action: {
    setBadgeText: async ({ text }) => { badge.text = text; },
    setBadgeBackgroundColor: async () => {},
  },
  tabs: { create: ({ url }) => { opened.push(url); } },
};

// --- stand-ins --------------------------------------------------------------------
const groqCalls = []; const gmailCalls = [];
let groqMode = "ok";
// The model's verdict by subject: recruiters writing personally match.
const MATCH = { "Business Analyst in New York": "A recruiter asks about a role", "Python Lead in Irving": "Raja offers a matching role" };
globalThis.fetch = async (url, options = {}) => {
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  if (url.startsWith("https://api.groq.com/")) {
    const body = JSON.parse(options.body);
    const user = body.messages[1].content;
    groqCalls.push({ system: body.messages[0].content, user });
    if (groqMode === "down") return { ok: false, status: 500, json: async () => ({}) };
    if (body.messages[0].content.startsWith("You write the user's short morning")) {
      return ok({ choices: [{ message: { content: JSON.stringify({ brief: "Raja and Mohamed wrote about roles." }) } }] });
    }
    const results = [...user.matchAll(/\[(\d+)\] From: .*\n {4}Subject: (.*)\n/g)].map(([, i, subject]) => (
      { i: Number(i), match: Boolean(MATCH[subject]), reason: MATCH[subject] || "" }));
    return ok({ choices: [{ message: { content: JSON.stringify({ results }) } }] });
  }
  gmailCalls.push({ url, method: options.method || "GET" });
  const path = url.replace("https://gmail.googleapis.com/gmail/v1/users/me", "");
  if (path === "/profile") return ok({ emailAddress: ME, historyId: "100" });
  if (path.startsWith("/messages?")) return ok({ messages: INBOX.map((id) => ({ id })) });
  if (path.startsWith("/history?")) {
    if (historyExpired) return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
    const added = historyQueue.shift() || [];
    return ok({ historyId: String(101 + groqCalls.length + gmailCalls.length),
      history: added.length ? [{ messagesAdded: added.map((id) => ({ message: { id, labelIds: ["INBOX"] } })) }] : [] });
  }
  const msg = /^\/messages\/([^?]+)\?format=metadata/.exec(path);
  if (msg && MAIL[msg[1]]) {
    const m = MAIL[msg[1]];
    return ok({ id: msg[1], threadId: "aa" + Buffer.from(msg[1]).toString("hex"), snippet: m.snippet, labelIds: ["INBOX"],
      internalDate: String(m.date || 1000 - Object.keys(MAIL).indexOf(msg[1])),
      payload: { headers: headers({ From: m.from, Subject: m.subject, "Message-ID": `<${msg[1]}@x>` }) } });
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
const tick = () => new Promise((resolve) => { alarmFn({ name: "inboxiq-agents" }); setTimeout(resolve, 50); });
const agent = (r, id) => r.agents.find((a) => a.id === id);
let checks = 0;
const check = (fn) => { fn(); checks += 1; };

check(() => assert.deepEqual(alarms["inboxiq-agents"], { periodInMinutes: 15 }, "the timer is set up when the worker starts"));
await send({ type: "connect" });
await send({ type: "ai:key", key: "gsk_test" });

// --- creating agents ------------------------------------------------------------------

let r = await send({ type: "agents:add", agent: { name: "  " } });
check(() => assert.match(r.error, /name/));
r = await send({ type: "agents:add", agent: { name: "Empty" } });
check(() => assert.match(r.error, /what to watch for/));
check(() => assert.equal(groqCalls.length, 0));

r = await send({ type: "agents:add", agent: { name: "Recruiters", about: "A recruiter writing to me personally, not job alerts" } });
check(() => assert.equal(r.error, undefined));
let rec = agent(r, "recruiters");
check(() => assert.deepEqual(rec.found.map((f) => f.id), ["s2"], "the first look finds the recruiter, not the job alert"));
check(() => assert.equal(rec.found[0].reason, "A recruiter asks about a role"));
check(() => assert.equal(groqCalls.length, 1, "3 recent emails, one request"));
check(() => assert.ok(groqCalls[0].user.startsWith("Watch rule: A recruiter writing to me personally")));
check(() => assert.match(groqCalls[0].system, /Prefer false over a weak guess/));
check(() => assert.equal(notes.length, 0, "the first look does not notify"));
check(() => assert.equal(badge.text, "1"));
check(() => assert.match(rec.log[0].text, /Looked at the newest 3 emails, 1 found/));

r = await send({ type: "agents:add", agent: { name: "Priya", from: "PRIYA@example.com" } });
const priya = agent(r, "priya");
check(() => assert.deepEqual(priya.found.map((f) => [f.id, f.reason]), [["s3", "From Priya Shah"]]));
check(() => assert.equal(groqCalls.length, 1, "a sender alone is decided by the rules, with no request"));
r = await send({ type: "agents:add", agent: { name: "priya", words: "x" } });
check(() => assert.match(r.error, /already have an agent called/));

// --- timer rounds: new mail only ------------------------------------------------------------

await tick(); // first round only records where Gmail's history starts
check(() => assert.equal(storage.inboxiq_agents.history_id, "100"));
check(() => assert.equal(notes.length, 0));

MAIL.n1 = { from: "Rajagopal <raja@staffing.com>", subject: "Python Lead in Irving", snippet: "My name is Raja, I have a role", date: 2000 };
MAIL.n2 = { from: "Priya Shah <priya@example.com>", subject: "Re: Project sync", snippet: "Thursday 3pm then", date: 2001 };
MAIL.n3 = { from: "Hays <alerts@hays.com>", subject: "Your Hays job alert", snippet: "New jobs", date: 2002 };
historyQueue.push(["n1", "n2", "n3"]);
const before = groqCalls.length;
await tick();
let store = storage.inboxiq_agents;
rec = store.list.find((a) => a.id === "recruiters");
check(() => assert.deepEqual(rec.found.map((f) => f.id), ["n1", "s2"], "Raja found, the Hays alert left out, newest first"));
check(() => assert.equal(groqCalls.length - before, 1, "only the 3 new emails are sent, in one request"));
check(() => assert.ok(!groqCalls.at(-1).user.includes("Subject: Project sync\n") && groqCalls.at(-1).user.includes("Python Lead in Irving")));
check(() => assert.deepEqual(store.list.find((a) => a.id === "priya").found.map((f) => f.id), ["n2", "s3"]));
check(() => assert.equal(notes.length, 2, "one notification per agent that found something"));
check(() => assert.equal(notes[0].title, "Recruiters"));
check(() => assert.equal(notes[0].message, "Rajagopal — Python Lead in Irving"));
check(() => assert.equal(notes[0].contextMessage, "Raja offers a matching role"));
check(() => assert.equal(notes[0].iconUrl, "icons/icon128.png"));
check(() => assert.equal(badge.text, "4"));
check(() => assert.match(rec.log[0].text, /^Checked: 3 new emails, 1 found\./));

// Nothing new: no request, no notification.
await tick();
check(() => assert.equal(groqCalls.length - before, 1));
check(() => assert.equal(notes.length, 2));

// --- clicking a notification ------------------------------------------------------------------

clickFn(notes[0].id);
await new Promise((resolve) => setTimeout(resolve, 20));
check(() => assert.deepEqual(opened, ["https://mail.google.com/mail/u/0/#all/aa6e31"]));
check(() => assert.equal(storage.inboxiq_agents.list.find((a) => a.id === "recruiters").found.find((f) => f.id === "n1").seen, true));
check(() => assert.equal(badge.text, "3"));

// --- pause, seen, dismiss, remove ------------------------------------------------------------------

r = await send({ type: "agents:pause", id: "recruiters", paused: true });
check(() => assert.equal(agent(r, "recruiters").paused, true));
MAIL.n4 = { from: "Victor <victor@hls.com>", subject: "Python Lead in Irving", snippet: "role", date: 2003 };
historyQueue.push(["n4"]);
const beforePause = groqCalls.length;
await tick();
check(() => assert.equal(groqCalls.length, beforePause, "a paused agent asks nothing"));
check(() => assert.ok(!storage.inboxiq_agents.list.find((a) => a.id === "recruiters").found.some((f) => f.id === "n4")));
r = await send({ type: "agents:pause", id: "recruiters", paused: false });
check(() => assert.match(agent(r, "recruiters").log[0].text, /Running again/));

r = await send({ type: "agents:seen", id: "priya" });
check(() => assert.equal(agent(r, "priya").unseen, 0));
r = await send({ type: "agents:dismiss", id: "priya", message_id: "s3" });
check(() => assert.deepEqual(agent(r, "priya").found.map((f) => f.id), ["n2"]));
r = await send({ type: "agents:remove", id: "priya" });
check(() => assert.equal(r.agents.length, 1));
r = await send({ type: "agents:pause", id: "priya", paused: true });
check(() => assert.match(r.error, /no longer exists/));

// --- limits and failures ------------------------------------------------------------------

const a = { calls: { day: InboxIQ.agentToday(), count: InboxIQ.AGENT_DAILY_CALLS } };
check(() => assert.equal(InboxIQ.agentCallsLeft(a), 0));
check(() => assert.equal(InboxIQ.agentCallsLeft({ calls: { day: "2000-1-1", count: 99 } }), InboxIQ.AGENT_DAILY_CALLS,
  "yesterday's count does not carry over"));
storage.inboxiq_agents.list[0].calls = { day: InboxIQ.agentToday(), count: InboxIQ.AGENT_DAILY_CALLS };
MAIL.n5 = { from: "Kim <kim@rec.com>", subject: "Python Lead in Irving", snippet: "role", date: 2004 };
historyQueue.push(["n5"]);
const beforeLimit = groqCalls.length;
await tick();
let rec2 = storage.inboxiq_agents.list[0];
check(() => assert.equal(groqCalls.length, beforeLimit, "over the daily limit, nothing is sent"));
check(() => assert.ok(rec2.log.some((l) => /Daily limit reached; 1 emails/.test(l.text))));

rec2.calls = {};
groqMode = "down";
MAIL.n6 = { from: "Lee <lee@rec.com>", subject: "Python Lead in Irving", snippet: "role", date: 2005 };
historyQueue.push(["n6"]);
await tick();
rec2 = storage.inboxiq_agents.list[0];
check(() => assert.ok(rec2.log.some((l) => /Couldn't check 1 emails: .*unavailable/.test(l.text)),
  "a failed request is logged, the round still finishes"));
groqMode = "ok";

historyExpired = true;
await tick();
check(() => assert.equal(storage.inboxiq_agents.history_id, "100", "an expired history id starts again from now"));
historyExpired = false;

r = await send({ type: "agents:run" });
check(() => assert.match(agent(r, "recruiters").log[0].text, /^Checked by hand/));

// --- daily brief ------------------------------------------------------------------

r = await send({ type: "agents:add", agent: { type: "brief", name: "", time: "25:00" } });
check(() => assert.match(r.error, /Pick a time like 08:00/));
r = await send({ type: "agents:add", agent: { type: "brief", name: "", time: "7:30" } });
let brief = agent(r, "morning_brief");
check(() => assert.deepEqual([brief.type, brief.name, brief.job], ["brief", "Morning brief", { time: "07:30" }]));
check(() => assert.match(brief.log[0].text, /first brief comes at 07:30/));
const at = (h, m) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.getTime(); };
check(() => assert.equal(InboxIQ.briefDue({ job: { time: "07:30" } }, at(7, 29)), false, "not before its time"));
check(() => assert.equal(InboxIQ.briefDue({ job: { time: "07:30" } }, at(7, 31)), true));
check(() => assert.equal(InboxIQ.briefDue({ job: { time: "07:30" }, brief: { day: InboxIQ.agentToday() } }, at(9, 0)), false,
  "once a day"));

const notesBefore = notes.length;
const scansBefore = gmailCalls.filter((c) => c.url.includes("/messages?q=")).length;
r = await send({ type: "agents:brief", id: "morning_brief" });
brief = agent(r, "morning_brief");
check(() => assert.equal(r.error, undefined));
check(() => assert.ok(gmailCalls.filter((c) => c.url.includes("/messages?q=")).length > scansBefore, "the brief reads the inbox again"));
check(() => assert.equal(brief.brief.text, "Raja and Mohamed wrote about roles."));
check(() => assert.match(brief.brief.headline, /found by agents/));
check(() => assert.equal(brief.unseen, 1));
const briefCall = groqCalls.find((c) => c.system.startsWith("You write the user's short morning"));
check(() => assert.ok(briefCall.user.includes("Found by agents (") && briefCall.user.includes("Recruiters: ")));
check(() => assert.match(briefCall.system, /never make up dates, amounts or details/));
check(() => assert.equal(notes.length, notesBefore + 1));
check(() => assert.equal(notes.at(-1).message, "Raja and Mohamed wrote about roles."));
r = await send({ type: "agents:seen", id: "morning_brief" });
check(() => assert.equal(agent(r, "morning_brief").unseen, 0));

const parts = InboxIQ.briefParts([
  { id: "1", needs_reply: true, needs_reason: "Priya asks about Thursday", category: "personal", date: Date.now(), from_name: "Priya", subject: "Sync" },
  { id: "2", category: "bill", date: Date.now(), from_name: "Bank", subject: "Bill due" },
  { id: "3", category: "personal", date: Date.now() - 3 * 86400000, from_name: "Old", subject: "Old" },
  { id: "4", category: "promotion", date: Date.now(), from_name: "Shop", subject: "Sale" },
], []);
check(() => assert.deepEqual([parts.reply.count, parts.urgent.count, parts.people.count], [1, 1, 0],
  "old mail and promotions stay out; a reply-waiting email is not counted twice"));
check(() => assert.equal(InboxIQ.briefHeadline(parts), "1 needs a reply, 1 bill or security notice."));
check(() => assert.equal(InboxIQ.briefHeadline(InboxIQ.briefParts([], [])), "Nothing new needs you today."));

// --- the rules on their own ------------------------------------------------------------------

const job = InboxIQ.cleanWatchJob({ name: "Jobs", words: "Interview, offer;interview", from: "" });
check(() => assert.deepEqual(job.words, ["interview", "offer"]));
check(() => assert.deepEqual(InboxIQ.watchRules(job, { sender: "a@x.com", subject: "Your interview" }, ME),
  { pass: true, decided: true, reason: "Mentions “interview”" }));
check(() => assert.equal(InboxIQ.watchRules(job, { sender: "a@x.com", subject: "Hello" }, ME).pass, false));
check(() => assert.equal(InboxIQ.watchRules(job, { sender: `Me <${ME}>`, subject: "interview" }, ME).pass, false,
  "the person's own mail never counts"));
check(() => assert.throws(() => InboxIQ.cleanWatchJob({ name: "x", about: "abc" }), /full sentence/));

check(() => assert.ok(gmailCalls.every((c) => c.method === "GET"), "agents only read from Gmail"));

console.log(checks + " agent checks passed");
