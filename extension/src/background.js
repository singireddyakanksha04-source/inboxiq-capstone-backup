// Gmail sign-in, reading and sorting. The content script holds no credentials
// and makes no Gmail calls: it asks this worker, which keeps the token in
// Chrome's own identity store and the sorted result in extension storage.
//
// Read-only, with one exception: an email the person sends from a Dot email
// card, after pressing Send (asking Gmail for send access the first time).
// Nothing is labelled, archived, moved or deleted.
// Built-in sorting is the local rule classifier and sends nothing anywhere.
// The person's own categories (personal.js) are the one exception: when they
// have added categories and their own Groq key, sender, subject and preview
// of the newest messages go to the model to be sorted into them. A reply
// draft (reply.js) sends the text of the one email the person asked about.
// Needs reply (needs.js) sends sender, subject and preview of the newest
// messages the rules could not rule out, when a Groq key is saved.
// Agents (agents.js) check new mail against standing jobs on a timer; a job
// written as a sentence sends sender, subject and preview of new mail only.
// The Dot (dot.js) sends what the person types, what it remembers about
// them, and what its tools look up for that answer: sender, subject and
// preview, or one email's text when it reads that email.
importScripts("./classifier.js", "./personal.js", "./reply.js", "./needs.js", "./agents.js", "./dot.js", "./todo.js");
// The developer's own Groq key, copied from .env by scripts/load_key.mjs.
// Git-ignored, so a fresh checkout has no such file and falls back to a key
// saved from the panel.
try {
  importScripts("./local_key.js");
} catch (err) {
  // no local key file
}

var GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
var SCAN_LIMIT = 150;   // newest messages in the inbox, kept small so a scan is quick
var BATCH = 10;         // concurrent metadata fetches

function getToken(interactive) {
  return new Promise(function (resolve, reject) {
    chrome.identity.getAuthToken({ interactive: interactive }, function (token) {
      if (chrome.runtime.lastError || !token) {
        reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : "No Gmail access yet."));
        return;
      }
      resolve(token);
    });
  });
}

// Sending needs a second scope, asked for only the first time the person
// presses Send; reading keeps using the read-only one.
var SEND_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"];
function sendToken() {
  return new Promise(function (resolve, reject) {
    chrome.identity.getAuthToken({ interactive: true, scopes: SEND_SCOPES }, function (token) {
      if (chrome.runtime.lastError || !token) {
        reject(new Error("InboxIQ needs permission to send from your Gmail. " +
          (chrome.runtime.lastError ? chrome.runtime.lastError.message : "")));
        return;
      }
      resolve(token);
    });
  });
}

// Google Calendar, Contacts, Tasks and Drive are asked for together, only
// when the person connects them (a button in the panel); Gmail keeps
// working without them.
var CALENDAR = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
var CAL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/contacts.readonly", "https://www.googleapis.com/auth/contacts.other.readonly",
  "https://www.googleapis.com/auth/tasks", "https://www.googleapis.com/auth/drive.readonly"];
function calToken(interactive) {
  return new Promise(function (resolve, reject) {
    chrome.identity.getAuthToken({ interactive: Boolean(interactive), scopes: CAL_SCOPES }, function (token) {
      if (chrome.runtime.lastError || !token) { reject(new Error("CALENDAR_OFF")); return; }
      resolve(token);
    });
  });
}

// One request to a Google API. what: the name the person knows it by.
async function google(token, url, options, what) {
  var response = await fetch(url, Object.assign({}, options, {
    headers: Object.assign({ Authorization: "Bearer " + token, "Content-Type": "application/json" }, (options || {}).headers),
  }));
  if (response.status === 401) { await dropToken(token); throw new Error("CALENDAR_OFF"); }
  if (response.status === 403) throw new Error(what + " said no (403). The " + what + " API may need turning on for this project.");
  if (!response.ok) throw new Error(what + " said " + response.status + ".");
  return response.status === 204 ? {} : response.json();
}

function calendar(token, path, options) {
  return google(token, CALENDAR + path, options, "Google Calendar");
}

// The tool card shown when Google isn't connected yet.
var CONNECT_CARD = { kind: "calendar_connect", label: "Connect Google tools" };
function connectFirst() {
  return { card: CONNECT_CARD, result: { connected: false,
    shown: "A Connect Google tools button is on screen (Calendar, Contacts, Tasks, Drive). Ask them to press it, then ask again." } };
}

// People in Google Contacts and those they have emailed: [{ name, email }].
var PEOPLE = "https://people.googleapis.com/v1/";
async function findContacts(token, name) {
  var q = encodeURIComponent(String(name || "").trim().slice(0, 60));
  var fields = "names,emailAddresses";
  var lists = await Promise.all([
    google(token, PEOPLE + "people:searchContacts?pageSize=5&readMask=" + fields + "&query=" + q, null, "Google Contacts"),
    google(token, PEOPLE + "otherContacts:search?pageSize=5&readMask=" + fields + "&query=" + q, null, "Google Contacts")
      .catch(function () { return {}; }),
  ]);
  var out = [];
  lists.forEach(function (l) {
    (l.results || []).forEach(function (r) {
      var p = r.person || {};
      var full = ((p.names || [])[0] || {}).displayName || "";
      (p.emailAddresses || []).forEach(function (e) {
        if (e.value && !out.some(function (o) { return o.email === e.value; })) out.push({ name: full, email: e.value });
      });
    });
  });
  return out.slice(0, 5);
}

// Files in Google Drive whose name or text matches.
async function findFiles(token, text) {
  var words = String(text || "").replace(/['\\]/g, " ").trim().slice(0, 80);
  if (!words) throw new Error("Say what to look for.");
  var q = "(name contains '" + words + "' or fullText contains '" + words + "') and trashed = false";
  var got = await google(token, "https://www.googleapis.com/drive/v3/files?pageSize=5&q=" + encodeURIComponent(q) +
    "&fields=" + encodeURIComponent("files(id,name,mimeType,modifiedTime,webViewLink,owners(displayName))"), null, "Google Drive");
  return (got.files || []).map(function (f) {
    return { name: String(f.name || "").slice(0, 120), type: String(f.mimeType || "").replace(/^application\/(vnd\.google-apps\.)?/, ""),
      modified: Date.parse(f.modifiedTime) || 0, owner: ((f.owners || [])[0] || {}).displayName || "", link: f.webViewLink || "" };
  });
}

// A task on the person's default Google Tasks list.
async function addTask(token, task) {
  var body = { title: task.title };
  if (task.notes) body.notes = task.notes;
  if (task.due) body.due = task.due + "T00:00:00.000Z";
  return google(token, "https://www.googleapis.com/tasks/v1/lists/@default/tasks", { method: "POST", body: JSON.stringify(body) }, "Google Tasks");
}

// { id, title, start, end, all_day, location, link } from a Calendar event.
function calEvent(e) {
  var allDay = Boolean(e.start && e.start.date && !e.start.dateTime);
  var at = function (t) {
    if (!t) return 0;
    if (t.dateTime) return Date.parse(t.dateTime);
    var p = String(t.date).split("-");
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])).getTime();
  };
  return { id: e.id, title: String(e.summary || "(no title)").slice(0, 120), start: at(e.start), end: at(e.end),
    all_day: allDay, location: String(e.location || "").slice(0, 120), link: e.htmlLink || "", meet: e.hangoutLink || "" };
}

async function calendarEvents(token, from, days) {
  var q = "?singleEvents=true&orderBy=startTime&maxResults=25&timeMin=" + encodeURIComponent(new Date(from).toISOString()) +
    "&timeMax=" + encodeURIComponent(new Date(from + days * 86400000).toISOString());
  return ((await calendar(token, q)).items || []).filter(function (e) { return e.status !== "cancelled"; }).map(calEvent);
}

// inboxiq_cal: { connected, day, events, at } - today's events for the panel.
async function calendarToday(interactive) {
  var start = new Date();
  start.setHours(0, 0, 0, 0);
  var store;
  try {
    var token = await calToken(interactive);
    store = { connected: true, day: InboxIQ.agentToday(), events: await calendarEvents(token, start.getTime(), 1), at: Date.now() };
  } catch (err) {
    if (err.message !== "CALENDAR_OFF") throw err;
    store = { connected: false, day: InboxIQ.agentToday(), events: [], at: Date.now() };
  }
  await chrome.storage.local.set({ inboxiq_cal: store });
  return store;
}

async function calendarView() {
  var c = (await chrome.storage.local.get("inboxiq_cal")).inboxiq_cal;
  if (!c || c.day !== InboxIQ.agentToday()) return null;
  return c;
}

function dropToken(token) {
  return new Promise(function (resolve) {
    chrome.identity.removeCachedAuthToken({ token: token }, resolve);
  });
}

async function gmail(token, path) {
  var response = await fetch(GMAIL + path, { headers: { Authorization: "Bearer " + token } });
  if (response.status === 401) {
    // Chrome handed us a token Google has since expired or revoked.
    await dropToken(token);
    throw new Error("Gmail sign-in expired. Connect again.");
  }
  if (!response.ok) {
    throw new Error("Gmail said " + response.status + " " + response.statusText + ".");
  }
  return response.json();
}

function header(payload, name) {
  var headers = (payload && payload.headers) || [];
  for (var i = 0; i < headers.length; i++) {
    if (headers[i].name.toLowerCase() === name) return headers[i].value || "";
  }
  return "";
}

// 'Nike <news@nike.com>' -> { name: "Nike", domain: "nike.com" }
function parseFrom(raw) {
  var match = /<([^>]+)>/.exec(raw);
  var address = (match ? match[1] : raw).trim();
  var name = (match ? raw.slice(0, match.index) : "").trim().replace(/^"|"$/g, "");
  var at = address.lastIndexOf("@");
  return {
    name: name || address,
    address: address,
    domain: at === -1 ? "" : address.slice(at + 1).toLowerCase(),
  };
}

// Gmail's metadata format carries the headers, the label ids and the snippet,
// which is what the rule classifier reads. Full bodies are skipped on purpose:
// they are the slow part of a scan, and subject plus preview decides nearly
// every rule.
async function readMessage(token, id) {
  var raw = await gmail(token, "/messages/" + id +
    "?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date" +
    "&metadataHeaders=Message-ID");
  var from = parseFrom(header(raw.payload, "from"));
  var email = {
    id: raw.id,
    thread_id: raw.threadId,
    sender: header(raw.payload, "from"),
    sender_domain: from.domain,
    subject: header(raw.payload, "subject"),
    snippet: raw.snippet || "",
    body_text: "",
    labels: raw.labelIds || [],
  };
  var verdict = InboxIQ.classify(email);
  return {
    id: email.id,
    thread_id: email.thread_id,
    sender: email.sender,
    from_name: from.name,
    subject: email.subject,
    snippet: email.snippet,   // the preview the model reads for custom categories
    // The email's own Message-ID, which Gmail search finds with rfc822msgid:
    rfc822_id: header(raw.payload, "message-id").trim().replace(/^<|>$/g, ""),
    date: Number(raw.internalDate) || null,
    category: verdict.category,
    confidence: verdict.confidence,
    promo_subcategory: verdict.category === "promotion" ? InboxIQ.promoSubcategory(email) : null,
  };
}

async function listIds(token, limit) {
  var ids = [];
  var page = "";
  while (ids.length < limit) {
    var query = "/messages?q=in%3Ainbox&maxResults=" + Math.min(100, limit - ids.length) +
      (page ? "&pageToken=" + encodeURIComponent(page) : "");
    var data = await gmail(token, query);
    (data.messages || []).forEach(function (m) { ids.push(m.id); });
    page = data.nextPageToken || "";
    if (!page) break;
  }
  return ids;
}

async function scan(token) {
  var profile = await gmail(token, "/profile");
  var ids = await listIds(token, SCAN_LIMIT);
  var messages = [];
  for (var i = 0; i < ids.length; i += BATCH) {
    var slice = ids.slice(i, i + BATCH);
    var batch = await Promise.all(slice.map(function (id) {
      // One unreadable message must not sink the whole scan.
      return readMessage(token, id).catch(function () { return null; });
    }));
    batch.forEach(function (m) { if (m) messages.push(m); });
  }
  messages.sort(function (a, b) { return (b.date || 0) - (a.date || 0); });

  var counts = {};
  messages.forEach(function (m) { counts[m.category] = (counts[m.category] || 0) + 1; });

  var result = {
    connected: true,
    email: profile.emailAddress,
    counts: counts,
    messages: messages,
    scanned: messages.length,
    scanned_at: Date.now(),
  };
  await chrome.storage.local.set({ inboxiq: result });
  return result;
}

async function cached() {
  var stored = await chrome.storage.local.get("inboxiq");
  return stored.inboxiq || null;
}

// Signed-out answer: the panel shows Connect Gmail and nothing is requested.
var SIGNED_OUT = { connected: false, counts: {}, messages: [], scanned: 0 };

// --- the person's own categories ---------------------------------------------
//
// inboxiq_custom: { categories: [{ id, name, description }],
//                   results: { <message id>: { category, reason, sig } } }
// inboxiq_ai_key: the person's Groq key, kept only in this browser.

async function customStore() {
  var stored = await chrome.storage.local.get("inboxiq_custom");
  var custom = stored.inboxiq_custom || {};
  return { categories: custom.categories || [], results: custom.results || {} };
}

async function aiKey() {
  var stored = await chrome.storage.local.get("inboxiq_ai_key");
  return stored.inboxiq_ai_key || globalThis.InboxIQ_LOCAL_KEY || "";
}

// The scan as the panel sees it: each message carries its custom category
// (only if it was decided against the current category list) and the list
// comes with per-category counts.
async function decorate(result) {
  if (!result.connected) return result;
  var custom = await customStore();
  var sig = InboxIQ.customSignature(custom.categories);
  var counts = {};
  var messages = result.messages.map(function (m) {
    var r = custom.results[m.id];
    var hit = r && r.sig === sig && r.category ? r : null;
    if (hit) counts[hit.category] = (counts[hit.category] || 0) + 1;
    return Object.assign({}, m, {
      custom_category: hit ? hit.category : null,
      custom_reason: hit ? hit.reason : null,
    });
  });
  var split = await subStore();
  var subs = {};
  Object.keys(split).forEach(function (parent) {
    var entry = split[parent];
    var subCounts = {};
    var members = 0;
    messages.forEach(function (m) {
      if (!inParent(m, parent)) return;
      members += 1;
      var r = entry.results[m.id];
      var live = r && r.sub && entry.subs.some(function (s) { return s.id === r.sub; });
      // Each message may sit in a built-in and a custom parent at once.
      m.subs = Object.assign({}, m.subs);
      m.subs[parent] = live ? { id: r.sub, reason: r.reason } : null;
      if (live) subCounts[r.sub] = (subCounts[r.sub] || 0) + 1;
    });
    var placed = Object.values(subCounts).reduce(function (a, b) { return a + b; }, 0);
    subs[parent] = {
      items: entry.subs.map(function (s) { return Object.assign({}, s, { count: subCounts[s.id] || 0 }); }),
      other: members - placed,
    };
  });
  var needs = await needsStore();
  var seenThreads = {};
  var needsCount = 0;
  // Newest first, so a thread with several waiting emails is listed once.
  messages.forEach(function (m) {
    var r = needs.results[m.id];
    var waiting = Boolean(r && r.needs && !needs.answered[m.thread_id] && !seenThreads[m.thread_id]);
    if (waiting) { seenThreads[m.thread_id] = true; needsCount += 1; }
    m.needs_reply = waiting;
    m.needs_reason = waiting ? r.reason : null;
  });
  return Object.assign({}, result, {
    messages: messages,
    needs_count: needsCount,
    needs_checked: Object.keys(needs.results).length > 0,
    agents: agentView(await agentStore()),
    dot: dotView(await dotStore()),
    todo: todoView(await todoStore()),
    brief: briefView(await briefStore()),
    follow: followView(await followStore()),
    alerts_on: !(await alertStore()).off,
    calendar: await calendarView(),
    agents_max: InboxIQ.MAX_AGENTS,
    custom: custom.categories.map(function (c) {
      return Object.assign({}, c, { count: counts[c.id] || 0 });
    }),
    custom_max: InboxIQ.MAX_CUSTOM,
    subs: subs,
    split_min: InboxIQ.SPLIT_MIN,
    ai_ready: Boolean(await aiKey()),
  });
}

// --- subcategories -------------------------------------------------------------
//
// inboxiq_subs: { <parent>: { subs: [{ id, name, description }],
//                             results: { <message id>: { sub, reason } } } }
// <parent> is a built-in category ("promotion") or one of the person's own
// ("my:job_hunt"). A message in the parent without a live subcategory is
// shown as Other, so deleting a subcategory returns its messages there.

async function subStore() {
  var stored = await chrome.storage.local.get("inboxiq_subs");
  return stored.inboxiq_subs || {};
}

function inParent(message, parent) {
  if (parent.indexOf(InboxIQ.CUSTOM_PREFIX) === 0) {
    return message.custom_category === parent.slice(InboxIQ.CUSTOM_PREFIX.length);
  }
  return message.category === parent;
}

// The newest messages of the parent go to the model twice: once to propose
// subcategories, then in groups to be sorted into them. Nothing is saved
// unless both steps finish, so a failed split leaves the category as it was.
async function splitCategory(parent, label, description) {
  parent = String(parent || "");
  var saved = await cached();
  if (!saved || !parent) throw new Error("Connect Gmail first.");
  var view = await decorate(saved);
  var members = view.messages.filter(function (m) { return inParent(m, parent); })
    .slice(0, InboxIQ.AI_LIMIT);
  if (members.length < InboxIQ.SPLIT_MIN) {
    throw new Error("A category needs at least " + InboxIQ.SPLIT_MIN + " emails to split.");
  }
  var key = await aiKey();
  if (!key) throw new Error("Add your Groq key to split with AI.");

  var total = members.length + 1; // the suggestion step counts as one
  try {
    await chrome.storage.local.set({ inboxiq_ai_progress: { done: 0, total: total } });
    var subs = await InboxIQ.aiSuggestSubs(key, String(label || parent), String(description || ""), members);
    if (!subs.length) throw new Error("Couldn't find clear subcategories in these emails.");
    await chrome.storage.local.set({ inboxiq_ai_progress: { done: 1, total: total } });
    var results = {};
    for (var i = 0; i < members.length; i += InboxIQ.AI_BATCH) {
      var batch = members.slice(i, i + InboxIQ.AI_BATCH);
      var answers = await InboxIQ.aiSortBatch(key, subs, batch);
      batch.forEach(function (m, j) {
        results[m.id] = { sub: answers[j].category, reason: answers[j].reason };
      });
      await chrome.storage.local.set({ inboxiq_ai_progress: { done: 1 + i + batch.length, total: total } });
    }
    var store = await subStore();
    store[parent] = { subs: subs, results: results };
    await chrome.storage.local.set({ inboxiq_subs: store });
  } finally {
    await chrome.storage.local.set({ inboxiq_ai_progress: null });
  }
}

async function renameSub(parent, id, name) {
  name = String(name || "").replace(/\s+/g, " ").trim();
  if (!name || name.length > 30) throw new Error("Give the subcategory a name of up to 30 characters.");
  var store = await subStore();
  var entry = store[parent];
  var sub = entry && entry.subs.filter(function (s) { return s.id === id; })[0];
  if (!sub) throw new Error("That subcategory no longer exists.");
  if (entry.subs.some(function (s) { return s.id !== id && s.name.toLowerCase() === name.toLowerCase(); })) {
    throw new Error("There is already a subcategory called " + name + ".");
  }
  sub.name = name;
  await chrome.storage.local.set({ inboxiq_subs: store });
}

async function removeSub(parent, id) {
  var store = await subStore();
  var entry = store[parent];
  if (!entry) return;
  entry.subs = entry.subs.filter(function (s) { return s.id !== id; });
  Object.keys(entry.results).forEach(function (msgId) {
    if (entry.results[msgId].sub === id) delete entry.results[msgId];
  });
  // One group left is no split at all.
  if (entry.subs.length < 2) delete store[parent];
  await chrome.storage.local.set({ inboxiq_subs: store });
}

async function addCategory(name, description) {
  name = String(name || "").trim();
  description = String(description || "").replace(/\s+/g, " ").trim();
  if (!name || name.length > 30) throw new Error("Give the category a name of up to 30 characters.");
  if (description.length < 5 || description.length > 200) {
    throw new Error("Describe the category in one sentence (5 to 200 characters).");
  }
  var custom = await customStore();
  if (custom.categories.length >= InboxIQ.MAX_CUSTOM) {
    throw new Error("You can have up to " + InboxIQ.MAX_CUSTOM + " categories.");
  }
  if (custom.categories.some(function (c) { return c.name.toLowerCase() === name.toLowerCase(); })) {
    throw new Error("You already have a category called " + name + ".");
  }
  var id = InboxIQ.customId(name, custom.categories.map(function (c) { return c.id; }));
  custom.categories.push({ id: id, name: name, description: description });
  await chrome.storage.local.set({ inboxiq_custom: custom });
}

async function removeCategory(id) {
  var custom = await customStore();
  custom.categories = custom.categories.filter(function (c) { return c.id !== id; });
  await chrome.storage.local.set({ inboxiq_custom: custom });
  var store = await subStore();
  if (store[InboxIQ.CUSTOM_PREFIX + id]) {
    delete store[InboxIQ.CUSTOM_PREFIX + id];
    await chrome.storage.local.set({ inboxiq_subs: store });
  }
}

// Ask the model about the newest messages not yet checked against the
// current category list. A model failure comes back as ai_error next to the
// scan, so the built-in mailboxes keep working.
async function aiSort() {
  var saved = await cached();
  if (!saved) return SIGNED_OUT;
  var custom = await customStore();
  var key = await aiKey();
  var error = null;
  if (custom.categories.length && !key) error = "Add your Groq key to sort with AI.";
  if (custom.categories.length && key) {
    var sig = InboxIQ.customSignature(custom.categories);
    var newest = saved.messages.slice(0, InboxIQ.AI_LIMIT);
    var pending = newest.filter(function (m) {
      var r = custom.results[m.id];
      return !r || r.sig !== sig;
    });
    // Forget results for messages that have left the scan.
    var keep = {};
    saved.messages.forEach(function (m) { if (custom.results[m.id]) keep[m.id] = custom.results[m.id]; });
    custom.results = keep;
    // The panel draws a progress bar from this while the batches run.
    await chrome.storage.local.set({ inboxiq_ai_progress: { done: 0, total: pending.length } });
    for (var i = 0; i < pending.length; i += InboxIQ.AI_BATCH) {
      var batch = pending.slice(i, i + InboxIQ.AI_BATCH);
      var answers;
      try {
        answers = await InboxIQ.aiSortBatch(key, custom.categories, batch);
      } catch (err) {
        error = err.message;
        break;
      }
      batch.forEach(function (m, j) {
        custom.results[m.id] = { category: answers[j].category, reason: answers[j].reason, sig: sig };
      });
      await chrome.storage.local.set({
        inboxiq_ai_progress: { done: Math.min(i + batch.length, pending.length), total: pending.length },
      });
    }
    await chrome.storage.local.set({ inboxiq_custom: custom, inboxiq_ai_progress: null });
  }
  var result = await decorate(saved);
  result.ai_error = error;
  return result;
}

// --- needs reply ---------------------------------------------------------------
//
// inboxiq_needs: { results: { <message id>: { needs, reason } },
//                  answered: { <thread id>: true } }
// A message is asked about once; whether its thread is answered is checked
// again on every run, because the person may have replied since.

async function needsStore() {
  var stored = await chrome.storage.local.get("inboxiq_needs");
  var needs = stored.inboxiq_needs || {};
  return { results: needs.results || {}, answered: needs.answered || {} };
}

async function checkNeeds() {
  var saved = await cached();
  if (!saved) return SIGNED_OUT;
  var key = await aiKey();
  if (!key) {
    var none = await decorate(saved);
    none.needs_error = "Add your Groq key to find emails that need a reply.";
    return none;
  }
  var me = String(saved.email || "").toLowerCase();
  var needs = await needsStore();
  // The newest emails that could need a reply, so a person's email is not
  // pushed out of the window by a day of promotions and alerts.
  var newest = saved.messages.filter(function (m) { return InboxIQ.needsCandidate(m, me); }).slice(0, InboxIQ.NEEDS_LIMIT);
  // Rules first: what can never need a reply is settled without the model.
  var results = {};
  var pending = [];
  newest.forEach(function (m) {
    if (!InboxIQ.needsCandidate(m, me)) results[m.id] = { needs: false, reason: "" };
    else if (needs.results[m.id]) results[m.id] = needs.results[m.id];
    else pending.push(m);
  });
  var error = null;
  try {
    await chrome.storage.local.set({ inboxiq_ai_progress: { done: 0, total: pending.length } });
    for (var i = 0; i < pending.length; i += InboxIQ.NEEDS_BATCH) {
      var batch = pending.slice(i, i + InboxIQ.NEEDS_BATCH);
      var answers;
      try {
        answers = await InboxIQ.needsBatch(key, batch);
      } catch (err) {
        error = err.message;
        break;
      }
      batch.forEach(function (m, j) { results[m.id] = answers[j]; });
      await chrome.storage.local.set({
        inboxiq_ai_progress: { done: Math.min(i + batch.length, pending.length), total: pending.length },
      });
    }
    // Answered or not: read who wrote last in each waiting thread (headers only).
    var answered = {};
    var waiting = newest.filter(function (m) { return results[m.id] && results[m.id].needs; });
    var threads = waiting.map(function (m) { return m.thread_id; })
      .filter(function (id, n, all) { return id && all.indexOf(id) === n; });
    var token = threads.length ? await getToken(false).catch(function () { return null; }) : null;
    if (!token) answered = needs.answered;  // signed out for now: keep what was known
    else {
      for (var t = 0; t < threads.length; t += BATCH) {
        await Promise.all(threads.slice(t, t + BATCH).map(function (id) {
          return gmail(token, "/threads/" + id + "?format=metadata&metadataHeaders=From").then(function (thread) {
            // An unsent draft in the thread is not an answer.
            var senders = (thread.messages || []).filter(function (m) {
              return (m.labelIds || []).indexOf("DRAFT") === -1;
            }).map(function (m) { return header(m.payload, "from"); });
            if (InboxIQ.threadAnswered(senders, me)) answered[id] = true;
          }, function () { /* unreadable thread: keep it listed */ });
        }));
      }
    }
    await chrome.storage.local.set({ inboxiq_needs: { results: results, answered: answered } });
  } finally {
    await chrome.storage.local.set({ inboxiq_ai_progress: null });
  }
  var view = await decorate(saved);
  view.needs_error = error;
  return view;
}

// --- reply drafts ------------------------------------------------------------
//
// The thread open in Gmail is read in full (read-only, like the scan) and the
// model drafts a reply to its newest message from someone else. The draft is
// handed back to the panel; it is never sent or saved to Gmail from here.

async function draftReply(threadId, note, previous, style) {
  if (!/^[0-9a-f]{6,24}$/i.test(String(threadId || ""))) throw new Error("Open an email first.");
  var key = await aiKey();
  if (!key) throw new Error("Add your Groq key to draft replies.");
  var token = await getToken(false);
  var saved = await cached();
  var me = String((saved && saved.email) || "").toLowerCase();
  var thread = await gmail(token, "/threads/" + threadId + "?format=full");
  var messages = thread.messages || [];
  var fromOf = function (m) { return parseFrom(header(m.payload, "from")); };
  var mine = function (m) { return Boolean(me) && fromOf(m).address.toLowerCase() === me; };
  var theirs = messages.filter(function (m) { return !mine(m); });
  var target = theirs[theirs.length - 1] || messages[messages.length - 1];
  if (!target) throw new Error("Couldn't read this email.");
  // The person's own name as their earlier mail in this thread shows it.
  var sent = messages.filter(mine)[0];
  var ownerName = sent && fromOf(sent).name !== fromOf(sent).address ? fromOf(sent).name : "";
  var from = fromOf(target);
  var subject = header(target.payload, "subject");
  var textOf = function (m) { return InboxIQ.emailText(m.payload) || m.snippet || ""; };
  // What came before it in the thread, so the reply knows what was said.
  var earlier = messages.slice(0, messages.indexOf(target)).map(function (m) {
    return { from: mine(m) ? "the user" : header(m.payload, "from"), text: textOf(m) };
  });
  var draft = await InboxIQ.draftReply(key, {
    from: header(target.payload, "from"),
    subject: subject,
    text: textOf(target),
    thread: earlier,
  }, ownerName, note, previous, style);
  return { draft: {
    thread_id: threadId,
    to: from.address,
    subject: subject,
    text: draft.text,
    needs_reply: draft.needs_reply,
    options: draft.options,
  } };
}

// --- agents ----------------------------------------------------------------------
//
// inboxiq_agents: { list: [agent], history_id, last_run }
// agent: { id, type: "watch", name, job: { from, words, about }, paused,
//          found: [find], log: [{ at, text }], calls: { day, count },
//          created, last_run }
// The worker wakes on a timer, asks Gmail for what reached the inbox since
// the last history id, reads those messages' headers and preview (the same
// read-only call a scan makes) and checks them against every running agent.

var AGENT_ALARM = "inboxiq-agents";

async function agentStore() {
  var stored = await chrome.storage.local.get("inboxiq_agents");
  var store = stored.inboxiq_agents || {};
  return { list: store.list || [], history_id: store.history_id || null, last_run: store.last_run || null };
}

async function saveAgents(store) {
  await chrome.storage.local.set({ inboxiq_agents: store });
  await updateBadge(store);
}

// What the panel needs: everything but the long tail of the log.
function agentView(store) {
  return store.list.map(function (a) {
    return Object.assign({}, a, {
      log: a.log.slice(0, 5),
      unseen: a.found.filter(function (f) { return !f.seen; }).length + (a.brief && !a.brief.seen ? 1 : 0),
      calls_left: InboxIQ.agentCallsLeft(a),
    });
  });
}

function agentLog(agent, text) {
  agent.log.unshift({ at: Date.now(), text: text });
  agent.log = agent.log.slice(0, InboxIQ.AGENT_LOG_MAX);
}

async function updateBadge(store) {
  if (!chrome.action || !chrome.action.setBadgeText) return;
  var unseen = store.list.reduce(function (n, a) {
    return n + a.found.filter(function (f) { return !f.seen; }).length + (a.brief && !a.brief.seen ? 1 : 0);
  }, 0);
  await chrome.action.setBadgeText({ text: unseen ? String(unseen) : "" });
  if (unseen && chrome.action.setBadgeBackgroundColor) {
    await chrome.action.setBadgeBackgroundColor({ color: "#0b57d0" });
  }
}

function notify(agent, finds) {
  if (!finds.length) return;
  dotPost(finds.length === 1
    ? agent.name + ": " + (finds[0].reason || (finds[0].from_name || "New email") + " — " + (finds[0].subject || ""))
    : agent.name + " found " + finds.length + " new emails.", finds.slice(0, 5)).catch(function () {});
  if (!chrome.notifications) return;
  var first = finds[0];
  chrome.notifications.create("iq|" + agent.id + "|" + (finds.length === 1 ? first.thread_id : ""), {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: agent.name,
    message: finds.length === 1
      ? (first.from_name || "New email") + " — " + (first.subject || "(no subject)")
      : finds.length + " new emails match this agent.",
    contextMessage: finds.length === 1 ? first.reason || "" : "",
    priority: 1,
  });
}

// Checks messages against one agent and returns its new finds (also added
// to agent.found). Rules first; the model only for what the rules let
// through, and only while the agent has requests left today.
async function checkAgent(agent, messages, key, me, first) {
  var known = {};
  agent.found.forEach(function (f) { known[f.id] = true; });
  var finds = [];
  var ask = [];
  messages.forEach(function (m) {
    if (known[m.id]) return;
    var rule = InboxIQ.watchRules(agent.job, m, me);
    if (!rule.pass) return;
    if (rule.decided) finds.push({ m: m, reason: rule.reason });
    else ask.push(m);
  });
  var skipped = 0;
  for (var i = 0; i < ask.length; i += InboxIQ.AI_BATCH) {
    var batch = ask.slice(i, i + InboxIQ.AI_BATCH);
    if (!key) { agentLog(agent, "Add your Groq key so this agent can read its sentence."); break; }
    if (!InboxIQ.agentCallsLeft(agent)) { skipped += batch.length; continue; }
    var today = InboxIQ.agentToday();
    agent.calls = { day: today, count: (agent.calls.day === today ? agent.calls.count || 0 : 0) + 1 };
    var answers;
    try {
      answers = await InboxIQ.watchBatch(key, agent.job, batch, first);
    } catch (err) {
      agentLog(agent, "Couldn't check " + batch.length + " emails: " + err.message);
      continue;
    }
    batch.forEach(function (m, j) {
      if (answers[j].match) finds.push({ m: m, reason: answers[j].reason || "Matches the agent's job" });
    });
  }
  if (skipped) agentLog(agent, "Daily limit reached; " + skipped + " emails were not checked.");
  var added = finds.map(function (f) {
    return {
      id: f.m.id, thread_id: f.m.thread_id, rfc822_id: f.m.rfc822_id, from_name: f.m.from_name,
      sender: f.m.sender, subject: f.m.subject, date: f.m.date, reason: f.reason,
      seen: false, found_at: Date.now(),
    };
  });
  agent.found = added.concat(agent.found)
    .sort(function (a, b) { return (b.date || 0) - (a.date || 0); })
    .slice(0, InboxIQ.AGENT_FOUND_MAX);
  return added;
}

// The inbox messages added since the stored history id, newest first. The
// first run only records where to start from. An expired id (Gmail keeps
// about a week) starts again from now.
async function newMail(token, store) {
  if (!store.history_id) {
    var profile = await gmail(token, "/profile");
    store.history_id = profile.historyId;
    return [];
  }
  var ids = [];
  var page = "";
  var latest = store.history_id;
  try {
    do {
      var data = await gmail(token, "/history?startHistoryId=" + encodeURIComponent(store.history_id) +
        "&historyTypes=messageAdded&labelId=INBOX&maxResults=100" + (page ? "&pageToken=" + encodeURIComponent(page) : ""));
      (data.history || []).forEach(function (h) {
        (h.messagesAdded || []).forEach(function (added) {
          var labels = (added.message && added.message.labelIds) || [];
          if (labels.indexOf("INBOX") !== -1 && labels.indexOf("DRAFT") === -1 && ids.indexOf(added.message.id) === -1) {
            ids.push(added.message.id);
          }
        });
      });
      latest = data.historyId || latest;
      page = data.nextPageToken || "";
    } while (page && ids.length < 200);
  } catch (err) {
    if (!/404/.test(err.message)) throw err;
    var fresh = await gmail(token, "/profile");
    store.history_id = fresh.historyId;
    return [];
  }
  store.history_id = latest;
  var messages = [];
  for (var i = 0; i < ids.length; i += BATCH) {
    var batch = await Promise.all(ids.slice(i, i + BATCH).map(function (id) {
      return readMessage(token, id).catch(function () { return null; });
    }));
    batch.forEach(function (m) { if (m) messages.push(m); });
  }
  return messages.sort(function (a, b) { return (b.date || 0) - (a.date || 0); });
}

// The day's brief: read the inbox again, find what needs a reply, then put
// the sections together and have the model say them in a few sentences.
// Without a key, or if that request fails, the brief is the headline alone.
async function makeBrief(agent, token) {
  await scan(token);
  var key = await aiKey();
  var view = key ? await checkNeeds() : await decorate(await cached());
  var store = await agentStore();
  var parts = InboxIQ.briefParts(view.messages || [], store.list);
  var headline = InboxIQ.briefHeadline(parts);
  var text = "";
  if (key && InboxIQ.agentCallsLeft(agent)) {
    var today = InboxIQ.agentToday();
    agent.calls = { day: today, count: (agent.calls.day === today ? agent.calls.count || 0 : 0) + 1 };
    try {
      text = await InboxIQ.briefText(key, parts);
    } catch (err) {
      agentLog(agent, "Couldn't write the brief: " + err.message);
    }
  }
  agent.brief = { day: InboxIQ.agentToday(), at: Date.now(), headline: headline, text: text, parts: parts, seen: false };
  agentLog(agent, "Brief ready: " + headline);
  var shown = [].concat(parts.reply.items, parts.urgent.items).slice(0, 5);
  await dotPost(agent.name + ": " + (text || headline), shown);
  if (chrome.notifications) {
    chrome.notifications.create("iq|" + agent.id + "|", {
      type: "basic", iconUrl: "icons/icon128.png", title: agent.name,
      message: text || headline, contextMessage: text ? headline : "", priority: 1,
    });
  }
}

var agentsRunning = null;

// One round for every running agent. `why` goes in the log ("timer", "by
// hand"). Never prompts for sign-in: without a token the round is skipped.
function runAgents(why) {
  if (!agentsRunning) {
    agentsRunning = runAgentsOnce(why).finally(function () { agentsRunning = null; });
  }
  return agentsRunning;
}

async function runAgentsOnce(why) {
  var store = await agentStore();
  var live = store.list.filter(function (a) { return !a.paused; });
  if (!live.length) return store;
  var token;
  try {
    token = await getToken(false);
  } catch (err) {
    return store; // signed out: nothing to read
  }
  var saved = await cached();
  var me = String((saved && saved.email) || "").toLowerCase();
  var messages = await newMail(token, store);
  var key = await aiKey();
  for (var i = 0; i < live.length; i++) {
    var agent = live[i];
    if (agent.type === "brief") {
      if (why === "brief" || InboxIQ.briefDue(agent)) {
        try {
          await makeBrief(agent, token);
        } catch (err) {
          agentLog(agent, "Couldn't make the brief: " + err.message);
        }
        agent.last_run = Date.now();
      }
      continue;
    }
    var finds = messages.length ? await checkAgent(agent, messages, key, me) : [];
    agent.last_run = Date.now();
    agentLog(agent, (why === "hand" ? "Checked by hand: " : "Checked: ") + messages.length +
      (messages.length === 1 ? " new email, " : " new emails, ") + finds.length + " found.");
    notify(agent, finds);
  }
  store.last_run = Date.now();
  // Another call may have changed the list meanwhile; keep its agents.
  var latest = await agentStore();
  latest.list = latest.list.map(function (a) {
    return live.filter(function (b) { return b.id === a.id; })[0] || a;
  });
  latest.history_id = store.history_id;
  latest.last_run = store.last_run;
  await saveAgents(latest);
  return latest;
}

async function addAgent(input, first) {
  var type = input && input.type === "brief" ? "brief" : "watch";
  var job = type === "brief" ? InboxIQ.cleanBriefJob(input) : InboxIQ.cleanWatchJob(input);
  var store = await agentStore();
  if (store.list.length >= InboxIQ.MAX_AGENTS) throw new Error("You can have up to " + InboxIQ.MAX_AGENTS + " agents.");
  if (store.list.some(function (a) { return a.name.toLowerCase() === job.name.toLowerCase(); })) {
    throw new Error("You already have an agent called " + job.name + ".");
  }
  var agent = {
    id: InboxIQ.customId(job.name, store.list.map(function (a) { return a.id; })),
    type: type, name: job.name,
    job: type === "brief" ? { time: job.time } : { from: job.from, words: job.words, about: job.about },
    paused: false, found: [], log: [], calls: {}, created: Date.now(), last_run: null,
  };
  if (type === "brief") {
    agentLog(agent, "Created. The first brief comes at " + job.time + ", or use Make brief now.");
    store.list.push(agent);
    await saveAgents(store);
    ensureAlarm();
    return;
  }
  // A first look at the newest sorted mail, so the agent starts with
  // something; no notification for these.
  var saved = await cached();
  var recent = saved ? saved.messages.slice(0, InboxIQ.AGENT_FIRST_LOOK) : [];
  var finds = recent.length
    ? await checkAgent(agent, recent, await aiKey(), String((saved && saved.email) || "").toLowerCase(), first) : [];
  agentLog(agent, "Created. Looked at the newest " + recent.length + " emails, " + finds.length + " found.");
  store.list.push(agent);
  await saveAgents(store);
  ensureAlarm();
}

async function changeAgent(id, change) {
  var store = await agentStore();
  var agent = store.list.filter(function (a) { return a.id === id; })[0];
  if (!agent) throw new Error("That agent no longer exists.");
  change(agent, store);
  await saveAgents(store);
}

function ensureAlarm() {
  if (!chrome.alarms) return;
  chrome.alarms.get(AGENT_ALARM, function (alarm) {
    if (!alarm) chrome.alarms.create(AGENT_ALARM, { periodInMinutes: InboxIQ.AGENT_PERIOD_MIN });
  });
}

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener(function (alarm) {
    if (alarm.name === AGENT_ALARM) runAgents("timer").catch(function (err) {
      console.warn("[InboxIQ] agents:", err && err.message);
    }).then(function () { return alertRun(); }).catch(function (err) {
      console.warn("[InboxIQ] alerts:", err && err.message);
    });
    if (alarm.name.indexOf(REMINDER_PREFIX) === 0) fireReminder(alarm.name.slice(REMINDER_PREFIX.length));
  });
  ensureAlarm();
}

// Clicking a notification opens the email (or the inbox for several) in Gmail.
// "Snooze 10 minutes" on a reminder: the same reminder, 10 minutes from now.
if (chrome.notifications && chrome.notifications.onButtonClicked) {
  chrome.notifications.onButtonClicked.addListener(function (id) {
    var parts = String(id).split("|");
    if (parts[0] !== "iqr") return;
    chrome.notifications.clear(id);
    dotStore().then(function (dot) {
      var hit = dot.fired.filter(function (r) { return r.id === parts[1]; })[0];
      if (hit) return addReminder(hit.text, Date.now() + 10 * 60000, hit.thread_id);
    }).catch(function (err) { console.warn("[InboxIQ] snooze:", err && err.message); });
  });
}

if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener(function (id) {
    var parts = String(id).split("|");
    if (parts[0] === "iqr" || parts[0] === "iqa") {
      var at = /^[0-9a-f]{6,24}$/i.test(parts[2] || "") ? "all/" + parts[2] : "inbox";
      chrome.tabs.create({ url: "https://mail.google.com/mail/u/0/#" + at });
      chrome.notifications.clear(id);
      return;
    }
    if (parts[0] !== "iq") return;
    var thread = /^[0-9a-f]{6,24}$/i.test(parts[2] || "") ? parts[2] : "";
    chrome.tabs.create({ url: "https://mail.google.com/mail/u/0/#" + (thread ? "all/" + thread : "inbox") });
    chrome.notifications.clear(id);
    changeAgent(parts[1], function (agent) {
      agent.found.forEach(function (f) { if (!thread || f.thread_id === thread) f.seen = true; });
      if (agent.brief && !thread) agent.brief.seen = true;
    }).catch(function () {});
  });
}

// --- the Dot ------------------------------------------------------------------------
//
// inboxiq_dot: { lines: [line], reminders: [reminder], memory: [fact],
//               summary: { text, upto, at }, calls: { day, count } }
// summary sums up the lines older than what the model sees; upto is the time
// of the last line it covers.
// line: { id, role: "user" | "dot", text, at, emails: [email], cards: [card], seen }
// card: { kind: "agent" | "open" | "chart" | "email", ... }; an email card
//       is { to, cc, subject, body, thread_id, in_reply_to, references,
//       status: "draft" | "sent", sent_at, error }
// reminder: { id, text, at, thread_id }; fired: the last few that went off
// fact: { id, fact, kind: "fact" | "summary", at }
// Every change goes through dotUpdate, one at a time, so a find posted by the
// timer while an answer is being written is not lost.

var REMINDER_PREFIX = "iqr|";
var dotQueue = Promise.resolve();

async function dotStore() {
  var stored = await chrome.storage.local.get("inboxiq_dot");
  var dot = stored.inboxiq_dot || {};
  return { lines: dot.lines || [], reminders: dot.reminders || [], memory: dot.memory || [],
    summary: dot.summary || null, calls: dot.calls || {}, fired: dot.fired || [] };
}

function dotUpdate(change) {
  var next = dotQueue.then(async function () {
    var dot = await dotStore();
    var out = await change(dot);
    dot.lines = dot.lines.slice(-InboxIQ.DOT_KEEP);
    await chrome.storage.local.set({ inboxiq_dot: dot });
    return out;
  });
  dotQueue = next.catch(function () {});
  return next;
}

function dotView(dot) {
  return {
    lines: dot.lines.slice(-40),
    unseen: dot.lines.filter(function (l) { return l.role === "dot" && !l.seen; }).length,
    reminders: dot.reminders.map(function (r) { return Object.assign({ when: InboxIQ.dotSpoken(r.at) }, r); }),
    memory: dot.memory,
    summary: dot.summary,
  };
}

function cardEmail(m) {
  return { id: m.id, thread_id: m.thread_id, rfc822_id: m.rfc822_id, from_name: m.from_name || m.sender || "",
    subject: m.subject || "", date: m.date || null, reason: m.reason || m.needs_reason || "" };
}

function dotLine(role, text, emails, cards) {
  return { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), role: role,
    text: String(text || ""), at: Date.now(), emails: (emails || []).map(cardEmail), cards: cards || [],
    seen: role === "user" };
}

// The Dot writing first: agent finds, the brief, reminders.
function dotPost(text, emails, cards) {
  return dotUpdate(function (dot) { dot.lines.push(dotLine("dot", text, emails, cards)); });
}

async function fireReminder(id) {
  var due = await dotUpdate(function (dot) {
    var hit = dot.reminders.filter(function (r) { return r.id === id; })[0];
    dot.reminders = dot.reminders.filter(function (r) { return r.id !== id; });
    if (hit) dot.fired = dot.fired.concat([hit]).slice(-5);  // kept so the notification can snooze it
    if (hit) dot.lines.push(dotLine("dot", "Reminder: " + hit.text, [],
      hit.thread_id ? [{ kind: "open", thread_id: hit.thread_id, label: "Open the email" }] : []));
    return hit;
  });
  if (due && chrome.notifications) {
    chrome.notifications.create("iqr|" + due.id + "|" + (due.thread_id || ""), {
      type: "basic", iconUrl: "icons/icon128.png", title: "InboxIQ reminder", message: due.text, priority: 2,
      buttons: [{ title: "Snooze 10 minutes" }],
    });
  }
}

async function addReminder(text, at, thread) {
  var reminder = await dotUpdate(function (dot) {
    if (dot.reminders.length >= InboxIQ.DOT_REMINDERS) throw new Error("There are already " + InboxIQ.DOT_REMINDERS + " reminders.");
    var r = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), text: text, at: at, thread_id: thread || "" };
    dot.reminders.push(r);
    return r;
  });
  if (chrome.alarms) chrome.alarms.create(REMINDER_PREFIX + reminder.id, { when: at });
  return reminder;
}

async function cancelReminder(id) {
  var gone = await dotUpdate(function (dot) {
    var before = dot.reminders.length;
    dot.reminders = dot.reminders.filter(function (r) { return r.id !== id; });
    return before !== dot.reminders.length;
  });
  if (gone && chrome.alarms) chrome.alarms.clear(REMINDER_PREFIX + id);
  return gone;
}

// Chrome drops alarms when the extension is updated or reloaded, so each
// start sets them again from storage. One whose time passed meanwhile fires now.
async function dotRearm() {
  if (!chrome.alarms) return;
  var reminders = (await dotStore()).reminders;
  reminders.forEach(function (r) {
    if (r.at <= Date.now()) { fireReminder(r.id); return; }
    chrome.alarms.get(REMINDER_PREFIX + r.id, function (alarm) {
      if (!alarm) chrome.alarms.create(REMINDER_PREFIX + r.id, { when: r.at });
    });
  });
}
dotRearm().catch(function (err) { console.warn("[InboxIQ] reminders:", err && err.message); });

// The tools the model may call. Each returns what the model reads; a
// { card, result } pair also puts a button under the answer.
function dotTools(seen, chat) {
  function remember(list) { list.forEach(function (m) { seen[m.id] = m; }); return list.map(InboxIQ.dotEmail); }
  // Addresses that came from somewhere real: what the person typed, their
  // contacts, the emails read this turn. A guest from anywhere else was made up.
  var looked = {};
  function realAddress(a) {
    var bare = ((/<([^>]+)>/.exec(a) || [null, a])[1] || "").trim().toLowerCase();
    if (looked[bare]) return true;
    var said = ((chat && chat.lines) || []).some(function (l) { return l.role === "user" && String(l.text || "").toLowerCase().indexOf(bare) !== -1; });
    var mailed = Object.keys(seen).some(function (id) { return String(seen[id].sender || "").toLowerCase().indexOf(bare) !== -1; });
    return said || mailed;
  }
  // What the person typed last: dates on cards are checked against it.
  function lastSaid() {
    var said = ((chat && chat.lines) || []).filter(function (l) { return l.role === "user"; });
    return said.length ? String(said[said.length - 1].text || "") : "";
  }
  return async function (name, args) {
    if (name === "inbox_overview") {
      var view = await decorate((await cached()) || SIGNED_OUT);
      if (!view.connected) throw new Error("Gmail is not connected yet.");
      var parts = InboxIQ.briefParts(view.messages, view.agents);
      var byId = {};
      view.messages.forEach(function (m) { byId[m.id] = m; });
      ["reply", "urgent", "people", "found"].forEach(function (k) {
        parts[k].items.forEach(function (it) { seen[it.id] = byId[it.id] || it; });
      });
      return {
        waiting_on_reply: parts.reply, bills_and_security: parts.urgent, new_from_people: parts.people,
        agent_finds: parts.found, mailbox_counts: view.counts, sorted_emails: view.scanned,
        reply_check_done: view.needs_checked,
      };
    }
    if (name === "follow_ups") {
      var waiting = followView(await followRefresh(await getToken(false), Boolean(args.refresh))).items;
      waiting.forEach(function (it) { seen[it.id] = followEmail(it); });
      return { waiting_on_others: waiting.map(function (it) {
        return { to: it.to_name, subject: it.subject, days_waiting: it.days, thread_id: it.thread_id };
      }), note: waiting.length ? "To write one, prepare_email with its thread_id and a short, polite nudge."
        : "None of the emails the user sent in the last " + InboxIQ.FOLLOW_WINDOW + " days is still unanswered after " +
          InboxIQ.FOLLOW_DAYS + " days. Say exactly that: nobody owes them a reply." };
    }
    if (name === "search_mail") {
      var token = await getToken(false);
      var limit = Math.max(1, Math.min(10, parseInt(args.limit, 10) || 10));
      var found = await gmail(token, "/messages?q=" + encodeURIComponent(String(args.q || "")) + "&maxResults=" + limit);
      var ids = (found.messages || []).map(function (m) { return m.id; });
      var read = await Promise.all(ids.map(function (id) { return readMessage(token, id).catch(function () { return null; }); }));
      var list = read.filter(Boolean);
      // The whole search, not just these rows, can be opened in Gmail's list.
      return { card: { kind: "gmail", q: String(args.q || ""), label: "Show all in Gmail" },
        result: { shown: "These emails are on the user's screen as rows under your answer. Don't list them; say in one line what they are or what stands out.",
          count: list.length, more: Boolean(found.nextPageToken), emails: remember(list) } };
    }
    if (name === "read_email") {
      if (!/^[0-9a-f]{6,24}$/i.test(String(args.id || ""))) throw new Error("Use an email id from search_mail.");
      var tok = await getToken(false);
      var full;
      try {
        full = await gmail(tok, "/messages/" + args.id + "?format=full");
      } catch (err) {
        // A thread id (the email open in Gmail): its newest message.
        var th1 = await gmail(tok, "/threads/" + args.id + "?format=minimal");
        args.id = th1.messages[th1.messages.length - 1].id;
        full = await gmail(tok, "/messages/" + args.id + "?format=full");
      }
      var meta = await readMessage(tok, args.id);
      seen[meta.id] = meta;
      return Object.assign(InboxIQ.dotEmail(meta), {
        text: String(InboxIQ.emailText(full.payload) || full.snippet || "").slice(0, 2500),
      });
    }
    if (name === "read_emails") {
      var tk = await getToken(false);
      var many = Math.max(1, Math.min(5, parseInt(args.limit, 10) || 5));
      var ids = [];
      var threadId = /^[0-9a-f]{6,24}$/i.test(String(args.thread_id || "")) ? args.thread_id :
        args.thread_id ? null : "";
      if (threadId === null) throw new Error("Use a real thread_id.");
      if (threadId) {
        var th = await gmail(tk, "/threads/" + threadId + "?format=minimal");
        ids = (th.messages || []).map(function (m) { return m.id; }).slice(-3);
      } else if (args.q) {
        var hits = await gmail(tk, "/messages?q=" + encodeURIComponent(String(args.q)) + "&maxResults=" + many);
        ids = (hits.messages || []).map(function (m) { return m.id; });
      } else {
        var v = await decorate((await cached()) || SIGNED_OUT);
        if (!v.connected) throw new Error("Gmail is not connected yet.");
        var pp = InboxIQ.briefParts(v.messages, v.agents);
        [].concat(pp.reply.items, pp.urgent.items, pp.found.items, pp.people.items).forEach(function (it) {
          if (ids.indexOf(it.id) === -1) ids.push(it.id);
        });
        ids = ids.slice(0, many);
      }
      var each = ids.length > 2 ? 900 : 2000;
      var texts = await Promise.all(ids.map(async function (id) {
        try {
          var f = await gmail(tk, "/messages/" + id + "?format=full");
          var m = await readMessage(tk, id);
          seen[m.id] = m;
          return Object.assign(InboxIQ.dotEmail(m), { text: String(InboxIQ.emailText(f.payload) || f.snippet || "").replace(/\s+/g, " ").slice(0, each) });
        } catch (err) { return null; }
      }));
      return { shown: "These emails are rows under your answer. Summarize each in one short line from its text.",
        emails: texts.filter(Boolean) };
    }
    if (name === "calendar_events") {
      var ct;
      try { ct = await calToken(false); } catch (err) { return connectFirst(); }
      var day0 = new Date();
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(args.from || ""))) {
        var dp = args.from.split("-");
        day0 = new Date(Number(dp[0]), Number(dp[1]) - 1, Number(dp[2]));
      }
      day0.setHours(0, 0, 0, 0);
      var span = Math.max(1, Math.min(14, parseInt(args.days, 10) || 1));
      var evs = await calendarEvents(ct, day0.getTime(), span);
      return { events: evs.map(function (e) {
        return { title: e.title, when: e.all_day ? "all day " + new Date(e.start).toDateString() : InboxIQ.dotSpoken(e.start),
          minutes: Math.round((e.end - e.start) / 60000), location: e.location || undefined };
      }) };
    }
    if (name === "prepare_event") {
      var ev = InboxIQ.calCard(args, Date.now());
      var offEvent = InboxIQ.dotDayCheck(lastSaid(), InboxIQ.taskDay(ev.start), Date.now());
      if (offEvent) throw new Error(offEvent);
      var madeUp = ev.guests.filter(function (g) { return !realAddress(g); });
      ev.guests = ev.guests.filter(realAddress);
      return { card: ev, result: { prepared: true, added: false, when: ev.all_day ? "all day" : InboxIQ.dotSpoken(ev.start),
        left_off: madeUp.length ? madeUp : undefined,
        shown: "It is NOT on the calendar yet: it is a card they can edit. Say in one line what and when, then that they should check it and press Add." +
          (madeUp.length ? " Guests left off because the address wasn't from the user, their contacts or an email: " + madeUp.join(", ") +
            ". Say so, and that they can type the address in Guests." : "") } };
    }
    if (name === "show_map") {
      var place = String(args.place || "").replace(/\s+/g, " ").trim().slice(0, 200);
      if (!place) throw new Error("Give the address or place.");
      return { card: { kind: "map", place: place },
        result: { shown: "A small Google map of it is on screen with a Directions button. Don't repeat the address; say one line about it." } };
    }
    if (name === "find_contact") {
      var pt;
      try { pt = await calToken(false); } catch (err) { return connectFirst(); }
      var people = await findContacts(pt, args.name);
      people.forEach(function (p) { looked[String(p.email || "").toLowerCase()] = true; });
      return { people: people, found: people.length,
        note: people.length ? "Use these exact addresses." : "Not in Google Contacts. Try search_mail for emails from them, or ask for the address." };
    }
    if (name === "prepare_task") {
      var task = InboxIQ.taskCard(args, Date.now());
      var offTask = InboxIQ.dotDayCheck(lastSaid(), task.due, Date.now());
      if (offTask) throw new Error(offTask);
      return { card: task, result: { prepared: true, added: false,
        shown: "It is NOT in Google Tasks yet: it is a card they can edit. Say in one line what, then to press Add to Tasks." } };
    }
    if (name === "find_files") {
      var dt;
      try { dt = await calToken(false); } catch (err) { return connectFirst(); }
      var files = await findFiles(dt, args.q);
      return { card: { kind: "files", q: String(args.q || "").slice(0, 80), files: files },
        result: { found: files.length, names: files.map(function (f) { return f.name; }),
          shown: files.length ? "The files are rows under your answer with Open buttons. Don't list them; say what stands out." :
            "No Drive files matched. For files sent by email, try search_mail with has:attachment." } };
    }
    if (name === "set_reminder") {
      var at = InboxIQ.dotReminderTime(args);
      var text = String(args.text || "").replace(/\s+/g, " ").trim().slice(0, 140);
      if (!text) throw new Error("Say what to remind them of.");
      var thread = /^[0-9a-f]{6,24}$/i.test(String(args.thread_id || "")) ? args.thread_id : "";
      var reminder = await addReminder(text, at, thread);
      return { set: true, id: reminder.id, text: text, when: InboxIQ.dotSpoken(at) };
    }
    if (name === "list_reminders") {
      return { reminders: (await dotStore()).reminders.map(function (r) {
        return { id: r.id, text: r.text, when: InboxIQ.dotSpoken(r.at) };
      }) };
    }
    if (name === "cancel_reminder") {
      if (!(await cancelReminder(args.id))) throw new Error("No reminder with that id.");
      return { cancelled: true };
    }
    if (name === "list_agents") {
      return { agents: (await agentStore()).list.map(function (a) {
        return { id: a.id, type: a.type, name: a.name, job: a.job, paused: a.paused,
          found: a.found.length, new_finds: a.found.filter(function (f) { return !f.seen; }).length };
      }) };
    }
    if (name === "create_agent") {
      await addAgent(args, true);
      var made = (await agentStore()).list.slice(-1)[0];
      return { card: { kind: "agent", id: made.id, label: made.name },
        result: { created: true, id: made.id, name: made.name, type: made.type, job: made.job, log: made.log[0] && made.log[0].text } };
    }
    if (name === "change_agent") {
      if (args.action === "delete") {
        var store = await agentStore();
        var before = store.list.length;
        store.list = store.list.filter(function (a) { return a.id !== args.id; });
        if (store.list.length === before) throw new Error("No agent with that id.");
        await saveAgents(store);
        return { deleted: true };
      }
      await changeAgent(args.id, function (agent) {
        agent.paused = args.action === "pause";
        agentLog(agent, agent.paused ? "Paused by Dot." : "Running again.");
      });
      return { done: args.action };
    }
    if (name === "show_chart") {
      var shown = await decorate((await cached()) || SIGNED_OUT);
      if (!shown.connected) throw new Error("Gmail is not connected yet.");
      var chart = InboxIQ.chartData(args.kind, shown.messages);
      return { card: { kind: "chart", chart: chart },
        result: { shown: "The chart is on the user's screen. Don't list its numbers; say in one line what stands out.",
          title: chart.title, note: chart.note, rows: chart.rows.map(function (r) { return [r.label, r.value]; }) } };
    }
    if (name === "prepare_email") {
      var mail = { to: String(args.to || ""), cc: String(args.cc || ""), subject: String(args.subject || "").slice(0, 200),
        body: String(args.body || "").slice(0, 8000), thread_id: "", in_reply_to: "", references: "" };
      if (!mail.body.trim()) throw new Error("Write the email's text in body.");
      if (args.thread_id) {
        if (!/^[0-9a-f]{6,24}$/i.test(String(args.thread_id))) throw new Error("Use a thread id from search_mail.");
        var t = await gmail(await getToken(false), "/threads/" + args.thread_id +
          "?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Reply-To&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References");
        var saved = await cached();
        var me = String((saved && saved.email) || "").toLowerCase();
        var all = t.messages || [];
        var theirs = all.filter(function (m) { return parseFrom(header(m.payload, "from")).address.toLowerCase() !== me; });
        var target = theirs[theirs.length - 1] || all[all.length - 1];
        if (!target) throw new Error("Couldn't read that thread.");
        var id = header(target.payload, "message-id").trim();
        mail.thread_id = t.id;
        mail.in_reply_to = id;
        mail.references = (header(target.payload, "references") + " " + id).trim();
        // A thread only the person wrote in (a follow-up) goes to whom they wrote to.
        if (!mail.to.trim()) mail.to = theirs.length ? header(target.payload, "reply-to") || header(target.payload, "from") : header(target.payload, "to");
        var subject = header(target.payload, "subject");
        if (!mail.subject.trim()) mail.subject = /^re:/i.test(subject) ? subject : "Re: " + subject;
      }
      InboxIQ.dotAddresses(mail.to);
      if (!InboxIQ.dotAddresses(mail.to).length) throw new Error("Who is it to? Give an address.");
      InboxIQ.dotAddresses(mail.cc);
      return { card: Object.assign({ kind: "email", status: "draft" }, mail),
        result: { ready: true, to: mail.to, subject: mail.subject, note: "Not sent.",
          shown: "The email is on the user's screen as a card they can edit. Don't repeat its text; say in one line what it says and to check it and press Send." } };
    }
    if (name === "make_todo") {
      var made = await todoMake({ force: true, style: args.style ? String(args.style) : null });
      if (!made || !made.plan) throw new Error("Gmail or the Groq key isn't ready yet.");
      var count = made.plan.sections.reduce(function (n, sec) { return n + sec.items.length; }, 0);
      return { card: { kind: "todo", label: "Show my to-do list" },
        result: { made: true, title: made.plan.title, layout: made.plan.layout, items: count, style: made.style || "default",
          shown: "The list is pinned at the top of the chat. Don't repeat it; say in one line what you changed or what comes first." } };
    }
    if (name === "remember") {
      seen.__remembered = true;
      var kind = args.kind === "summary" ? "summary" : "fact";
      var fact = String(args.fact || "").replace(/\s+/g, " ").trim().slice(0, kind === "summary" ? InboxIQ.SUMMARY_CHARS : 200);
      // A remembered conversation is written from the whole conversation
      // (and its running summary), not from the model's one line.
      if (kind === "summary" && chat && chat.lines.length > 1) {
        try {
          var whole = await InboxIQ.dotFold(chat.key, chat.summary, chat.lines.slice(-InboxIQ.DOT_CONTEXT * 2));
          fact = whole.text.slice(0, InboxIQ.SUMMARY_CHARS);
        } catch (err) {
          // keep the model's own line
        }
      }
      if (!fact) throw new Error("Say what to remember.");
      return { remembered: await dotUpdate(function (dot) {
        var item = { id: "k" + Date.now().toString(36), fact: fact, kind: kind, at: Date.now() };
        dot.memory = dot.memory.concat([item]).slice(-InboxIQ.DOT_MEMORY);
        return item.id;
      }) };
    }
    if (name === "forget") {
      var forgot = await dotUpdate(function (dot) {
        var before = dot.memory.length;
        dot.memory = dot.memory.filter(function (m) { return m.id !== args.id; });
        return before !== dot.memory.length;
      });
      if (!forgot) throw new Error("Nothing remembered with that id.");
      return { forgotten: true };
    }
    throw new Error("Unknown tool " + name + ".");
  };
}

// While Dot answers, background model work waits (personal.js), and a
// "busy" wait is shown in the chat. The running summary is brought up to
// date after the answer, so the person never waits on it.
InboxIQ.onDotWait = function (ms) {
  chrome.storage.local.set({ inboxiq_wait: ms ? { until: Date.now() + ms } : null }).catch(function () {});
};

async function dotSay(text, openThread) {
  InboxIQ.dotActive += 1;
  var key;
  try {
    key = await dotSayNow(text, openThread);
  } finally {
    InboxIQ.dotActive -= 1;
    InboxIQ.onDotWait(0);
  }
  if (key) dotFoldLater(key).catch(function (err) { console.warn("[InboxIQ] dot summary:", err && err.message); });
}

async function dotFoldLater(key) {
  var dot = await dotStore();
  var fold = InboxIQ.dotToFold(dot.lines, dot.summary);
  if (!fold.length) return;
  var summary = await InboxIQ.dotFold(key, dot.summary, fold);
  var today = InboxIQ.agentToday();
  await dotUpdate(function (d) {
    d.summary = summary;
    d.calls = { day: today, count: (d.calls.day === today ? d.calls.count || 0 : 0) + 1 };
  });
}

async function dotSayNow(text, openThread) {
  text = String(text || "").trim().slice(0, 1000);
  if (!text) return null;
  var key = await aiKey();
  var lines = await dotUpdate(function (dot) {
    dot.lines.forEach(function (l) { l.seen = true; });
    dot.lines.push(dotLine("user", text));
    return dot.lines.slice();
  });
  if (!key) { await dotPost("Add your Groq key in Mailboxes › My categories so I can answer."); return null; }
  var dot = await dotStore();
  var today = InboxIQ.agentToday();
  var used = dot.calls.day === today ? dot.calls.count || 0 : 0;
  if (used >= InboxIQ.DOT_DAILY) { await dotPost("I've hit today's limit of questions. Ask me again tomorrow."); return null; }
  var saved = await cached();
  var seen = {};
  var answer;
  try {
    answer = await InboxIQ.dotAnswer(key, InboxIQ.dotSystem(Date.now(), saved && saved.email, dot.memory,
      dot.summary && dot.summary.text) + InboxIQ.dotOpenHint(text, openThread), lines, dotTools(seen, { key: key, lines: lines, summary: dot.summary }));
  } catch (err) {
    answer = { text: "I couldn't answer: " + (err && err.message ? err.message : err), show: [], cards: [] };
  }
  var known = {};
  ((saved && saved.messages) || []).forEach(function (m) { known[m.id] = m; });
  // The emails the answer points to; when it names none, the ones its
  // tools looked at (a search, what needs a reply), so they can be opened.
  var remembered = Boolean(seen.__remembered);
  delete seen.__remembered;
  var emails = answer.show.map(function (id) { return seen[id] || known[id]; }).filter(Boolean);
  // A chart answers on its own; the emails behind it would only crowd it.
  var charted = answer.cards.some(function (c) { return c.kind === "chart"; });
  if (!emails.length && !charted) emails = Object.values(seen).slice(0, 10);
  // One "Show all in Gmail" per answer: the last search it made.
  var searches = emails.length ? answer.cards.filter(function (c) { return c.kind === "gmail"; }) : [];
  answer.cards = answer.cards.filter(function (c) { return c.kind !== "gmail"; }).concat(searches.slice(-1));
  var lasting = remembered ? [] : InboxIQ.dotLasting(text);
  await dotUpdate(function (d) {
    d.calls = { day: today, count: (d.calls.day === today ? d.calls.count || 0 : 0) + 1 };
    var line = dotLine("dot", answer.text, emails, answer.cards);
    line.seen = true; // the person is looking at the conversation
    d.lines.push(line);
    lasting.forEach(function (fact, i) {
      if (d.memory.some(function (m) { return m.fact.toLowerCase() === fact.toLowerCase(); })) return;
      d.memory = d.memory.concat([{ id: "k" + Date.now().toString(36) + i, fact: fact, at: Date.now() }]).slice(-InboxIQ.DOT_MEMORY);
    });
  });
  return key;
}

// The person pressed Send on an email card, with what the card shows now.
async function dotSend(lineId, index, fields) {
  var dot = await dotStore();
  var line = dot.lines.filter(function (l) { return l.id === lineId; })[0];
  var card = line && line.cards[index];
  if (!card || card.kind !== "email") throw new Error("That email is no longer here.");
  if (card.status === "sent") throw new Error("That email was already sent.");
  // Claimed before the send, so Send pressed in a second Gmail tab cannot
  // send it twice. A claim older than a minute is from a send that died.
  await dotUpdate(function (d) {
    var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
    var c = l && l.cards[index];
    if (!c || c.status === "sent") throw new Error("That email was already sent.");
    if (c.sending_at && Date.now() - c.sending_at < 60000) throw new Error("That email is already being sent.");
    c.sending_at = Date.now();
  });
  try {
    return await dotSendNow(lineId, index, card, fields);
  } catch (err) {
    await dotUpdate(function (d) {
      var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
      if (l && l.cards[index]) delete l.cards[index].sending_at;
    });
    throw err;
  }
}

// The person pressed Add on an event card. Claimed first like Send, so a
// second press (or a second tab) cannot add it twice.
async function dotAddEvent(lineId, index, fields) {
  var card = await dotUpdate(function (d) {
    var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
    var c = l && l.cards[index];
    if (!c || c.kind !== "event") throw new Error("That event is gone.");
    if (c.status === "added") throw new Error("That event was already added.");
    if (c.adding_at && Date.now() - c.adding_at < 60000) throw new Error("That event is already being added.");
    c.adding_at = Date.now();
    return Object.assign({}, c);
  });
  try {
    var ev = InboxIQ.calCard(Object.assign({}, card, fields, { start: fields.start || card.start_text }), Date.now());
    var token = await calToken(true);
    var made = await calendar(token, "?conferenceDataVersion=1&sendUpdates=" + (ev.guests.length ? "all" : "none"),
      { method: "POST", body: JSON.stringify(InboxIQ.calBody(ev)) });
    await dotUpdate(function (d) {
      var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
      var c = l && l.cards[index];
      if (!c) return;
      Object.assign(c, ev, { status: "added", link: made.htmlLink || "", meet_link: made.hangoutLink || "", error: "" });
      delete c.adding_at;
    });
    calendarToday(false).catch(function () {});
  } catch (err) {
    var msg = err && err.message === "CALENDAR_OFF" ? "InboxIQ needs permission to use your Google Calendar." : (err && err.message) || String(err);
    await dotUpdate(function (d) {
      var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
      if (l && l.cards[index]) { delete l.cards[index].adding_at; l.cards[index].error = msg; }
    });
    throw new Error(msg);
  }
}

// The person pressed Add to Tasks on a task card. Claimed first, like an event.
async function dotAddTask(lineId, index, fields) {
  var card = await dotUpdate(function (d) {
    var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
    var c = l && l.cards[index];
    if (!c || c.kind !== "task") throw new Error("That task is gone.");
    if (c.status === "added") throw new Error("That task was already added.");
    if (c.adding_at && Date.now() - c.adding_at < 60000) throw new Error("That task is already being added.");
    c.adding_at = Date.now();
    return Object.assign({}, c);
  });
  try {
    var task = InboxIQ.taskCard(Object.assign({}, card, fields), Date.now());
    await addTask(await calToken(true), task);
    await dotUpdate(function (d) {
      var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
      var c = l && l.cards[index];
      if (!c) return;
      Object.assign(c, task, { status: "added", error: "" });
      delete c.adding_at;
    });
  } catch (err) {
    var msg = err && err.message === "CALENDAR_OFF" ? "InboxIQ needs permission to use Google Tasks." : (err && err.message) || String(err);
    await dotUpdate(function (d) {
      var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
      if (l && l.cards[index]) { delete l.cards[index].adding_at; l.cards[index].error = msg; }
    });
    throw new Error(msg);
  }
}

async function dotSendNow(lineId, index, card, fields) {
  var mail = Object.assign({}, card, {
    to: String(fields.to || ""), cc: String(fields.cc || ""),
    subject: String(fields.subject || "").slice(0, 200), body: String(fields.body || "").slice(0, 8000),
  });
  if (!mail.body.trim()) throw new Error("The email is empty.");
  if (!InboxIQ.dotAddresses(mail.to).length) throw new Error("Add who it is to.");
  var raw = InboxIQ.mimeMessage(mail);
  var token = await sendToken();
  var response = await fetch(GMAIL + "/messages/send", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(mail.thread_id ? { raw: raw, threadId: mail.thread_id } : { raw: raw }),
  });
  if (response.status === 401) { await dropToken(token); throw new Error("Gmail sign-in expired. Press Send again."); }
  if (response.status === 403) throw new Error("Gmail didn't allow sending. Allow InboxIQ to send email, then press Send again.");
  if (!response.ok) throw new Error("Gmail couldn't send it (" + response.status + ").");
  var sent = await response.json();
  await dotUpdate(function (d) {
    var l = d.lines.filter(function (x) { return x.id === lineId; })[0];
    if (!l || !l.cards[index]) return;
    l.cards[index] = Object.assign({}, l.cards[index], {
      to: mail.to, cc: mail.cc, subject: mail.subject, body: mail.body,
      status: "sent", sent_at: Date.now(), message_id: sent.id || "", thread_id: sent.threadId || mail.thread_id,
    });
  });
}

// --- today's to-do list ---------------------------------------------------------
//
// inboxiq_todo: { plan, basis, made_at, style, done: { item id: true }, day,
//                 tasked: { item id: true }, calls: { day, count } }
// plan is what todo.js cleaned: { title, greeting, layout, sections }. It is
// planned again when the inbox has something new, on a new day, or when the
// person asks Dot for a different list. Ticked items stay ticked for the day.

async function todoStore() {
  var stored = await chrome.storage.local.get("inboxiq_todo");
  var t = stored.inboxiq_todo || {};
  return { plan: t.plan || null, basis: t.basis || "", made_at: t.made_at || 0, style: t.style || "",
    done: t.done || {}, tasked: t.tasked || {}, day: t.day || "", calls: t.calls || {} };
}

function todoView(t) {
  if (!t.plan) return null;
  var today = InboxIQ.agentToday();
  return { plan: t.plan, made_at: t.made_at, style: t.style, done: t.day === today ? t.done : {},
    tasked: t.day === today ? t.tasked : {} };
}

var todoBusy = null;
function todoMake(opts) {
  // Two Gmail tabs opening at once plan once.
  if (todoBusy) return todoBusy;
  todoBusy = todoMakeNow(opts || {}).finally(function () { todoBusy = null; });
  return todoBusy;
}

async function todoMakeNow(opts) {
  var key = await aiKey();
  if (!key) return null;
  var view = await decorate((await cached()) || SIGNED_OUT);
  if (!view.connected) return null;
  var store = await todoStore();
  var dot = await dotStore();
  var now = Date.now();
  var today = InboxIQ.agentToday(now);
  var style = opts.style == null ? store.style : opts.style === "default" ? "" : String(opts.style).trim().slice(0, 300);
  var candidates = InboxIQ.todoCandidates(view.messages, view.agents, dot.reminders, now);
  var basis = InboxIQ.todoBasis(candidates, style, now);
  if (!opts.force && store.plan) {
    if (store.basis === basis) return store;
    if (store.day === today && store.style === style && now - store.made_at < InboxIQ.TODO_GAP_MS) return store;
  }
  var used = store.calls.day === today ? store.calls.count || 0 : 0;
  if (used >= InboxIQ.TODO_DAILY) {
    if (opts.force) throw new Error("I've planned the list " + InboxIQ.TODO_DAILY + " times today. Try again tomorrow.");
    return store;
  }
  var plan = await InboxIQ.todoPlan(key, candidates, style, dot.memory, now, Boolean(opts.force));
  var next = { plan: plan, basis: basis, made_at: now, style: style, day: today,
    done: store.day === today ? store.done : {}, tasked: store.day === today ? store.tasked : {},
    calls: { day: today, count: used + 1 } };
  await chrome.storage.local.set({ inboxiq_todo: next });
  return next;
}

async function todoDone(id, done) {
  var store = await todoStore();
  var today = InboxIQ.agentToday();
  var marks = store.day === today ? Object.assign({}, store.done) : {};
  if (done) marks[String(id)] = true; else delete marks[String(id)];
  await chrome.storage.local.set({ inboxiq_todo: Object.assign({}, store, { done: marks, day: today }) });
}

// --- the summary ready when the panel opens ---------------------------------------
//
// inboxiq_brief: { day, basis, at, headline, items, calls: { day, count } }
// Written again when what matters changes (new mail waiting, a new bill), at
// most every 15 minutes and BRIEF_DAILY times a day, unless the person asks.
var BRIEF_DAILY = 12;
var BRIEF_GAP_MS = 15 * 60000;
async function briefStore() {
  return (await chrome.storage.local.get("inboxiq_brief")).inboxiq_brief || {};
}
function briefView(b) {
  if (!b || b.day !== InboxIQ.agentToday()) return null;
  var done = b.done || {};
  var items = (b.items || []).filter(function (it) { return !done[it.id]; });
  return { headline: b.headline || "", items: items, at: b.at || 0, counts: b.counts || null,
    done: (b.items || []).length - items.length };
}
var briefBusy = null;
function briefMake(force) {
  if (briefBusy) return briefBusy;
  briefBusy = briefMakeNow(Boolean(force)).finally(function () { briefBusy = null; });
  return briefBusy;
}
// When Gmail was last opened, so the heads-up can say what is new since then.
// inboxiq_visit: { last, prev }. A visit within 10 minutes of the last counts
// as the same one.
async function briefVisit() {
  var v = (await chrome.storage.local.get("inboxiq_visit")).inboxiq_visit || {};
  var now = Date.now();
  if (!v.last || now - v.last > 10 * 60000) v = { prev: v.last || 0, last: now };
  else v.last = now;
  await chrome.storage.local.set({ inboxiq_visit: v });
  return v;
}

// Mail that isn't sales or newsletters: what "new since you were here" counts.
var BRIEF_SKIP = ["promotion", "newsletter", "otp"];

async function briefMakeNow(force) {
  var key = await aiKey();
  if (!key) return null;
  var view = await decorate((await cached()) || SIGNED_OUT);
  if (!view.connected) return null;
  var store = await briefStore();
  var visit = (await chrome.storage.local.get("inboxiq_visit")).inboxiq_visit || {};
  var now = Date.now();
  var today = InboxIQ.agentToday(now);
  var since = visit.prev && now - visit.prev < 7 * 86400000 ? visit.prev : now - 24 * 3600000;
  var fresh = view.messages.filter(function (m) { return (m.date || 0) > since && BRIEF_SKIP.indexOf(m.category) === -1; });
  var parts = InboxIQ.briefParts(view.messages, view.agents, now);
  var picked = [];
  var add = function (list, why) {
    list.forEach(function (it) {
      if (picked.length < 8 && !picked.some(function (p) { return p.id === it.id; })) picked.push(Object.assign({ why: why }, it));
    });
  };
  add(parts.reply.items, "waiting on your reply");
  add(parts.urgent.items, "bill or security notice");
  add(parts.found.items, "found by an agent");
  add(fresh.slice(0, 8).map(function (m) { return { id: m.id, thread_id: m.thread_id, from_name: m.from_name, subject: m.subject, date: m.date }; }),
    "new since you were here");
  add(parts.people.items, "new");
  var basis = today + ":" + picked.map(function (p) { return p.id; }).join(",");
  try { await followRefresh(await getToken(false)); } catch (err) { /* follow-ups wait for the next visit */ }
  var counts = { fresh: fresh.length, reply: parts.reply.count, urgent: parts.urgent.count, since: since };
  if (!force && store.day === today && (store.basis === basis || now - (store.at || 0) < BRIEF_GAP_MS)) {
    if (store.counts && store.counts.since !== since) {
      store.counts = counts;
      await chrome.storage.local.set({ inboxiq_brief: store });
    }
    return store;
  }
  var used = store.calls && store.calls.day === today ? store.calls.count || 0 : 0;
  if (used >= BRIEF_DAILY) {
    if (force) throw new Error("I've written the summary " + BRIEF_DAILY + " times today. Try again tomorrow.");
    return store;
  }
  var next = { day: today, basis: basis, at: now, headline: "", items: [], counts: counts, calls: { day: today, count: used },
    done: store.day === today ? store.done || {} : {} };
  if (picked.length) {
    var token = await getToken(false);
    var emails = (await Promise.all(picked.map(async function (p) {
      try {
        var f = await gmail(token, "/messages/" + p.id + "?format=full");
        return { id: p.id, thread_id: p.thread_id, from_name: p.from_name || p.sender || "", subject: p.subject || "", why: p.why,
          date: p.date || Number(f.internalDate) || 0, text: String(InboxIQ.emailText(f.payload) || f.snippet || "").replace(/\s+/g, " ").slice(0, 600) };
      } catch (err) { return null; }
    }))).filter(Boolean);
    var data = await InboxIQ.ask(key, InboxIQ.SUMMARY_SYSTEM, InboxIQ.summaryPrompt(emails, now), 0.2, true);
    Object.assign(next, InboxIQ.summaryClean(data, emails, now));
    next.calls.count = used + 1;
  }
  if (!next.items.length && !next.headline) next.headline = "Nothing important needs you right now.";
  await chrome.storage.local.set({ inboxiq_brief: next });
  return next;
}

// --- follow-ups -----------------------------------------------------------------
//
// inboxiq_follow: { at, items: [{ id, thread_id, to, to_name, subject, date, days }],
//                   done: { <thread id>: true }, alerted: [<thread id>] }
// Emails the person sent that nobody answered, looked for again at most hourly.
var FOLLOW_REFRESH_MS = 60 * 60000;
async function followStore() {
  return (await chrome.storage.local.get("inboxiq_follow")).inboxiq_follow || {};
}
function followView(f) {
  var done = (f && f.done) || {};
  var items = ((f && f.items) || []).filter(function (it) { return !done[it.thread_id]; });
  return { items: items, done: ((f && f.items) || []).length - items.length, at: (f && f.at) || 0 };
}
function followEmail(it) {
  return { id: it.id, thread_id: it.thread_id, from_name: it.to_name, subject: it.subject, date: it.date };
}
async function followRefresh(token, force) {
  var store = await followStore();
  if (!force && store.at && Date.now() - store.at < FOLLOW_REFRESH_MS) return store;
  var saved = await cached();
  if (!saved || !saved.email) return store;
  var q = "in:sent newer_than:" + InboxIQ.FOLLOW_WINDOW + "d older_than:" + InboxIQ.FOLLOW_DAYS + "d";
  var list = await gmail(token, "/messages?q=" + encodeURIComponent(q) + "&maxResults=30");
  var ids = [];
  (list.messages || []).forEach(function (m) { if (ids.indexOf(m.threadId) === -1) ids.push(m.threadId); });
  var threads = (await Promise.all(ids.slice(0, 15).map(function (id) {
    return gmail(token, "/threads/" + id + "?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject")
      .catch(function () { return null; });
  }))).filter(Boolean);
  var next = { at: Date.now(), items: InboxIQ.followPick(threads, saved.email, Date.now()),
    done: store.done || {}, alerted: store.alerted || [] };
  await chrome.storage.local.set({ inboxiq_follow: next });
  return next;
}

// A button on a follow-up line: a follow-up email card in the chat (sent
// only on Send), a reminder, or Done for today's list.
async function followAct(threadId, action, when) {
  var store = await followStore();
  if (action === "undone") {
    await chrome.storage.local.set({ inboxiq_follow: Object.assign({}, store, { done: {} }) });
    return;
  }
  var it = (store.items || []).filter(function (x) { return x.thread_id === threadId; })[0];
  if (!it) throw new Error("That follow-up is no longer listed.");
  var email = [followEmail(it)];
  if (action === "draft") {
    var made = await dotTools({}, null)("prepare_email", { thread_id: it.thread_id, body: InboxIQ.followBody(it) });
    await dotPost("A follow-up to " + it.to_name + ", " + it.days + " days after your email. Check it and press Send.", email, [made.card]);
    return;
  }
  if (action === "remind") {
    var r = await addReminder("Follow up with " + it.to_name + ": " + (it.subject || "your email"), InboxIQ.briefRemindAt(when, Date.now()), it.thread_id);
    await dotPost("I'll remind you to follow up with " + it.to_name + " " + InboxIQ.dotSpoken(r.at) + ".", email, []);
    return;
  }
  if (action === "done") {
    var done = Object.assign({}, store.done);
    done[it.thread_id] = true;
    await chrome.storage.local.set({ inboxiq_follow: Object.assign({}, store, { done: done }) });
    return;
  }
  throw new Error("Unknown follow-up action.");
}

// --- alerts ---------------------------------------------------------------------
//
// inboxiq_alerts: { off, history_id, day, count, sent: [<message id>] }
// On unless turned off: a notification (and a line from Dot) when a bill or
// security notice arrives, and once for each email still unanswered after
// FOLLOW_DAYS. At most ALERTS_DAILY a day.
async function alertStore() {
  return (await chrome.storage.local.get("inboxiq_alerts")).inboxiq_alerts || {};
}
function alertSay(title, text, thread) {
  if (!chrome.notifications) return;
  chrome.notifications.create("iqa|" + Date.now().toString(36) + "|" + (thread || ""), {
    type: "basic", iconUrl: "icons/icon128.png", title: title, message: text, priority: 1 });
}
async function alertRun() {
  var store = await alertStore();
  if (store.off) return;
  var token;
  try { token = await getToken(false); } catch (err) { return; }
  var today = InboxIQ.agentToday();
  if (store.day !== today) { store.day = today; store.count = 0; }
  var messages = await newMail(token, store);   // moves store.history_id on
  var room = function () { return (store.count || 0) < InboxIQ.ALERTS_DAILY; };
  var picks = InboxIQ.alertPick(messages, store.sent);
  for (var i = 0; i < picks.length && room(); i++) {
    var m = picks[i];
    var kind = m.category === "bill" ? "Bill" : "Security notice";
    alertSay("InboxIQ · " + kind, (m.from_name || "New email") + " — " + (m.subject || "(no subject)"), m.thread_id);
    await dotPost(kind + " from " + (m.from_name || "someone") + ": " + (m.subject || "(no subject)"), [m]);
    store.sent = (store.sent || []).concat([m.id]).slice(-100);
    store.count = (store.count || 0) + 1;
  }
  var follow = await followRefresh(token).catch(function () { return null; });
  if (follow && room()) {
    var due = followView(follow).items.filter(function (it) { return (follow.alerted || []).indexOf(it.thread_id) === -1; })[0];
    if (due) {
      alertSay("InboxIQ · Follow up?", "No reply from " + due.to_name + " in " + due.days + " days — " + (due.subject || "your email"), due.thread_id);
      await dotPost("No reply from " + due.to_name + " in " + due.days + " days. Want a follow-up? Open the heads-up and press Draft follow-up.", [followEmail(due)]);
      follow.alerted = (follow.alerted || []).concat([due.thread_id]).slice(-100);
      await chrome.storage.local.set({ inboxiq_follow: follow });
      store.count = (store.count || 0) + 1;
    }
  }
  await chrome.storage.local.set({ inboxiq_alerts: store });
}

// A side-button action on a heads-up line: the event or task goes into the
// chat as an editable card, added only when the person presses Add.
async function briefAct(id, action, when) {
  var store = await briefStore();
  if (action === "undone") {
    await chrome.storage.local.set({ inboxiq_brief: Object.assign({}, store, { done: {} }) });
    return;
  }
  var it = (store.items || []).filter(function (x) { return x.id === id; })[0];
  if (!it) throw new Error("That email is no longer in the summary.");
  var email = [{ id: it.id, thread_id: it.thread_id, from_name: it.from_name, subject: it.subject }];
  if (action === "event" && it.event) {
    var ev = InboxIQ.calCard({ title: it.event.title, start: it.event.start, minutes: it.event.minutes,
      location: it.place, thread_id: it.thread_id, meet: /\b(call|video|zoom|meet)\b/i.test(it.event.title + " " + it.line) }, Date.now());
    await dotPost("From " + (it.from_name || "this email") + ": check the event and press Add.", email, [ev]);
    return;
  }
  if (action === "task" && it.task) {
    var tk = InboxIQ.taskCard({ title: it.task.title, due: it.task.due, notes: it.line, thread_id: it.thread_id }, Date.now());
    await dotPost("From " + (it.from_name || "this email") + ": check the task and press Add to Tasks.", email, [tk]);
    return;
  }
  if (action === "remind") {
    var at = InboxIQ.briefRemindAt(when, Date.now());
    var r = await addReminder((it.from_name ? it.from_name + ": " : "") + (it.subject || it.line), at, it.thread_id);
    await dotPost("I'll remind you about " + (it.from_name || "this email") + " " + InboxIQ.dotSpoken(r.at) + ".", email, []);
    return;
  }
  if (action === "done") {
    var done = Object.assign({}, store.done);
    done[it.id] = true;
    await chrome.storage.local.set({ inboxiq_brief: Object.assign({}, store, { done: done }) });
    return;
  }
  throw new Error("Nothing to add for that email.");
}

// A to-do item copied to Google Tasks (the person pressed its button).
async function todoToTasks(id) {
  var store = await todoStore();
  var today = InboxIQ.agentToday();
  var item = null;
  ((store.plan && store.plan.sections) || []).forEach(function (sec) {
    sec.items.forEach(function (it) { if (it.id === String(id)) item = it; });
  });
  if (!item) throw new Error("That to-do item is gone.");
  var tasked = store.day === today ? Object.assign({}, store.tasked) : {};
  if (tasked[item.id]) throw new Error("That item is already in Google Tasks.");
  var notes = [item.why, item.email ? "From " + item.email.from_name + ": " + item.email.subject : ""].filter(Boolean).join("\n");
  var token;
  try { token = await calToken(true); } catch (err) { throw new Error("InboxIQ needs permission to use Google Tasks."); }
  await addTask(token, { title: item.text, notes: notes, due: InboxIQ.taskDay(Date.now()) });
  tasked[item.id] = true;
  await chrome.storage.local.set({ inboxiq_todo: Object.assign({}, store, { tasked: tasked, day: today }) });
}

async function current() {
  return decorate((await cached()) || SIGNED_OUT);
}

async function handle(message) {
  if (message.type === "status") {
    var saved = await cached();
    if (!saved) return SIGNED_OUT;
    // Confirm Chrome still holds a token, without ever showing a prompt.
    try {
      await getToken(false);
    } catch (err) {
      return SIGNED_OUT;
    }
    return decorate(saved);
  }

  if (message.type === "custom:add") {
    await addCategory(message.name, message.description);
    return current();
  }
  if (message.type === "custom:remove") {
    await removeCategory(message.id);
    return current();
  }
  if (message.type === "ai:key") {
    var key = String(message.key || "").trim();
    if (key) await chrome.storage.local.set({ inboxiq_ai_key: key });
    else await chrome.storage.local.remove("inboxiq_ai_key");
    return current();
  }
  if (message.type === "custom:sort") {
    return aiSort();
  }
  if (message.type === "needs:check") {
    return checkNeeds();
  }
  if (message.type === "agents:add") {
    await addAgent(message.agent);
    return current();
  }
  if (message.type === "agents:remove") {
    var left = await agentStore();
    left.list = left.list.filter(function (a) { return a.id !== message.id; });
    await saveAgents(left);
    return current();
  }
  if (message.type === "agents:pause") {
    await changeAgent(message.id, function (agent) {
      agent.paused = Boolean(message.paused);
      agentLog(agent, agent.paused ? "Paused." : "Running again.");
    });
    return current();
  }
  if (message.type === "agents:run") {
    await runAgents("hand");
    return current();
  }
  if (message.type === "agents:brief") {
    var token = await getToken(false);
    var briefs = await agentStore();
    var agent = briefs.list.filter(function (a) { return a.id === message.id && a.type === "brief"; })[0];
    if (!agent) throw new Error("That agent no longer exists.");
    await makeBrief(agent, token);
    agent.last_run = Date.now();
    var after = await agentStore();
    after.list = after.list.map(function (a) { return a.id === agent.id ? agent : a; });
    await saveAgents(after);
    return current();
  }
  // The person looked at an agent's finds: no longer new.
  if (message.type === "agents:seen") {
    await changeAgent(message.id, function (agent) {
      agent.found.forEach(function (f) { f.seen = true; });
      if (agent.brief) agent.brief.seen = true;
    });
    return current();
  }
  if (message.type === "agents:dismiss") {
    await changeAgent(message.id, function (agent) {
      agent.found = agent.found.filter(function (f) { return f.id !== message.message_id; });
    });
    return current();
  }
  if (message.type === "dot:say") {
    await dotSay(message.text, message.open_thread);
    return current();
  }
  if (message.type === "dot:send") {
    await dotSend(message.line_id, Number(message.index), message.fields || {});
    return current();
  }
  if (message.type === "dot:add_event") {
    await dotAddEvent(message.line_id, Number(message.index), message.fields || {});
    return current();
  }
  if (message.type === "dot:add_task") {
    await dotAddTask(message.line_id, Number(message.index), message.fields || {});
    return current();
  }
  if (message.type === "calendar:connect") {
    await calendarToday(true);
    return current();
  }
  if (message.type === "calendar:today") {
    var cv = await calendarView();
    if (!cv || message.force || Date.now() - cv.at > 10 * 60000) await calendarToday(false);
    return current();
  }
  if (message.type === "dot:cancel_reminder") {
    await cancelReminder(message.id);
    return current();
  }
  if (message.type === "dot:forget") {
    await dotUpdate(function (dot) { dot.memory = dot.memory.filter(function (m) { return m.id !== message.id; }); });
    return current();
  }
  if (message.type === "dot:seen") {
    await dotUpdate(function (dot) { dot.lines.forEach(function (l) { l.seen = true; }); });
    return current();
  }
  if (message.type === "todo:get") {
    await todoMake({ force: Boolean(message.force) });
    return current();
  }
  if (message.type === "brief:get") {
    if (message.visit) await briefVisit();
    await briefMake(message.force);
    return current();
  }
  if (message.type === "follow:act") {
    await followAct(String(message.thread_id || ""), message.action, message.when);
    return current();
  }
  if (message.type === "alerts:set") {
    var al = await alertStore();
    al.off = !message.on;
    await chrome.storage.local.set({ inboxiq_alerts: al });
    return current();
  }
  if (message.type === "brief:act") {
    await briefAct(String(message.id || ""), message.action, message.when);
    return current();
  }
  if (message.type === "todo:to_tasks") {
    await todoToTasks(message.id);
    return current();
  }
  if (message.type === "todo:done") {
    await todoDone(message.id, Boolean(message.done));
    return current();
  }
  if (message.type === "dot:clear") {
    await dotUpdate(function (dot) { dot.lines = []; dot.summary = null; });
    return current();
  }
  if (message.type === "sub:split") {
    await splitCategory(message.parent, message.label, message.description);
    return current();
  }
  if (message.type === "sub:rename") {
    await renameSub(message.parent, message.id, message.name);
    return current();
  }
  if (message.type === "sub:remove") {
    await removeSub(message.parent, message.id);
    return current();
  }

  if (message.type === "reply:draft") {
    return draftReply(message.thread_id, message.note, message.previous,
      { tone: message.tone, length: message.length });
  }

  if (message.type === "connect" || message.type === "scan") {
    var token;
    try {
      token = await getToken(false);
    } catch (err) {
      // Rescans stay silent until Chrome has actually lost the grant; then
      // they ask the same way the Connect button does.
      token = await getToken(true);
    }
    return decorate(await scan(token));
  }

  return { error: "Unknown request." };
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  handle(message).then(sendResponse, function (err) {
    sendResponse({ error: err && err.message ? err.message : String(err) });
  });
  return true; // reply arrives after the await
});
