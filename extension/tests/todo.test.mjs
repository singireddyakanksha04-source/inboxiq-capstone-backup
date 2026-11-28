// Today's to-do list: what Dot plans from, and that whatever the model sends
// back is cut down to a plan the panel can draw safely.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (name) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
for (const f of ["agents.js", "dot.js", "todo.js"]) new Function("self", read("../src/" + f))(globalThis);
let checks = 0;
const check = (fn) => { fn(); checks += 1; };

const now = Date.now();
const messages = [
  { id: "a1", thread_id: "ta1", from_name: "Raja", subject: "Python Lead role", date: now - 2 * 86400e3,
    category: "personal", needs_reply: true, needs_reason: "asks when you are free" },
  { id: "b2", thread_id: "tb2", from_name: "PSE&G", subject: "Your bill is ready", date: now - 3600e3, category: "bill" },
  { id: "c3", thread_id: "tc3", from_name: "Nike", subject: "40% off", date: now - 3600e3, category: "promotion" },
];
const reminders = [{ id: "r", text: "Send the slides", at: now + 3 * 3600e3, thread_id: "" },
  { id: "far", text: "Next week", at: now + 7 * 86400e3 }];
const cands = InboxIQ.todoCandidates(messages, [], reminders, now);
check(() => assert.deepEqual(cands.map((c) => [c.ref, c.id, c.kind]), [
  ["e1", "a1", "waiting on your reply"], ["e2", "b2", "bill or security notice"], ["r3", "", "reminder today"]],
  "waiting replies first, then bills; promotions and far reminders left out"));
const prompt = InboxIQ.todoPrompt(cands, "group by person", [{ fact: "My name is Abhiram." }, { kind: "summary", fact: "long" }], now);
check(() => assert.match(prompt, /How the user wants the list: group by person/));
check(() => assert.match(prompt, /- My name is Abhiram\./));
check(() => assert.doesNotMatch(prompt, /long/, "past conversations stay out of the list"));
check(() => assert.match(prompt, /\[e1\] waiting on your reply: Raja: Python Lead role \(asks when you are free\), 2 days ago/));
check(() => assert.notEqual(InboxIQ.todoBasis(cands, "", now), InboxIQ.todoBasis(cands, "timeline", now), "a new style plans again"));
check(() => assert.notEqual(InboxIQ.todoBasis(cands, "", now), InboxIQ.todoBasis(cands.slice(1), "", now)));

const plan = InboxIQ.todoClean({
  title: "Your Wednesday", greeting: "Two things today.", layout: "focus",
  sections: [
    { title: "People", icon: "reply", tone: "blue", items: [
      { ref: "e1", text: "Answer Raja about the role", why: "waiting 2 days", action: "reply", priority: "high" },
      { ref: "e1", text: "Duplicate of Raja", action: "reply" }] },
    { title: "Money", icon: "<svg onload=alert(1)>", tone: "url(evil)", items: [
      { ref: "e2", text: "Pay PSE&G", due: "Nov 30", action: "open" },
      { ref: "zz9", text: "<img src=x onerror=alert(1)>", action: "reply" },
      { ref: "r3", text: "Send the slides", action: "reply" }] },
    { title: "Empty", items: [] },
  ],
}, cands);
check(() => assert.equal(plan.layout, "focus"));
check(() => assert.equal(plan.sections.length, 2, "an empty section is dropped"));
check(() => assert.equal(plan.sections[0].items.length, 1, "the same email is listed once"));
check(() => assert.deepEqual(plan.sections[0].items[0].email, { id: "a1", thread_id: "ta1", from_name: "Raja", subject: "Python Lead role" }));
check(() => assert.equal(plan.sections[1].icon, "inbox", "an unknown icon falls back"));
check(() => assert.equal(plan.sections[1].tone, "blue", "an unknown colour falls back"));
const odd = plan.sections[1].items[1];
check(() => assert.equal(odd.action, "none", "a made-up ref links to nothing"));
const timed = InboxIQ.todoClean({ sections: [{ items: [{ ref: "r3", text: "Slides", due: "2023-11-30" },
  { ref: "e2", text: "Pay", due: "Saturday" }] }] }, cands).sections[0].items;
check(() => assert.match(timed[0].due, /^(today|tomorrow) at \d{1,2}:\d{2} [AP]M$/, "a reminder's time comes from the reminder"));
check(() => assert.equal(timed[1].due, "", "the model's own dates are not shown"));
const noBtn = InboxIQ.todoClean({ sections: [{ items: [{ ref: "e2", text: "Check the bill", action: "none" }] }] }, cands);
check(() => assert.equal(noBtn.sections[0].items[0].action, "open", "an item about an email can always be opened"));
check(() => assert.equal(odd.email, null));
check(() => assert.equal(plan.sections[1].items[2].action, "none", "a reminder without an email has no button"));
check(() => assert.equal(InboxIQ.todoClean({ layout: "<script>" }, []).layout, "checklist"));
check(() => assert.deepEqual(InboxIQ.todoClean(null, []), { title: "Today", greeting: "", layout: "checklist", sections: [] }));
const many = InboxIQ.todoClean({ sections: [{ items: Array.from({ length: 30 }, (_, i) => ({ text: "item " + i })) }] }, []);
check(() => assert.equal(many.sections[0].items.length, InboxIQ.TODO_ITEMS, "a list is kept short"));

// Groq's daily limit: the next model is used at once, and with every model
// out the person is told how long, with no waiting.
new Function("self", read("../src/personal.js"))(globalThis);
const asked = [];
let dayOut = ["openai/gpt-oss-20b"];
const slept = [];
InboxIQ.sleep = async (ms) => { slept.push(ms); };
globalThis.fetch = async (url, opts) => {
  const model = JSON.parse(opts.body).model;
  asked.push(model);
  if (dayOut.includes(model)) return new Response(JSON.stringify({ error: { message: "Rate limit reached on tokens per day (TPD)" } }),
    { status: 429, headers: { "retry-after": "940" } });
  return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":1}' } }] }), { status: 200 });
};
const got = await InboxIQ.ask("k", "s", "u", 0, true);
check(() => assert.deepEqual(got, { ok: 1 }));
check(() => assert.deepEqual(asked, ["openai/gpt-oss-20b", "openai/gpt-oss-120b"], "a used-up model hands over to the next"));
check(() => assert.deepEqual(slept, [], "no waiting for a day's limit"));
asked.length = 0;
await InboxIQ.ask("k", "s", "u", 0, true);
check(() => assert.deepEqual(asked, ["openai/gpt-oss-120b"], "the used-up model is skipped until it is back"));
dayOut = InboxIQ.MODELS.slice();
InboxIQ.modelOut = {};
await assert.rejects(InboxIQ.ask("k", "s", "u", 0, true), /used up today's limit\. Try again in 16 minutes\./);
checks += 1;

console.log(checks + " to-do checks passed");
