# InboxIQ for Gmail

A Chrome extension that sorts the signed-in Gmail inbox into the InboxIQ
mailboxes - Bills, Security, Codes, Subscriptions, Receipts, Shipping, Alerts,
Promotions, Newsletters, Personal - and shows them in its own column on the
right of Gmail, next to Dot, an assistant you talk to. It reads mail, and
sends only an email you press Send on in a Dot email card; nothing is
labelled, moved, archived or deleted.

You can also add up to five categories of your own. Give one a name and a
one-sentence description ("emails about my job applications, interviews and
recruiters") and an model model sorts your newest mail into it, with a short
reason for each message.

## Load it

1. Open `chrome://extensions`, turn on Developer mode.
2. "Load unpacked" and pick this `extension/` folder.
3. Open Gmail. The panel opens as a column on the right; Gmail narrows to
   make room. The ✕ closes it to a round button on the right edge, which
   opens it again. The toolbar icon opens the mailboxes in a popup.

## Gmail access

Sorting needs a Chrome-extension OAuth client:

1. In the Google Cloud project that already has the Gmail API enabled, create
   an OAuth client of type **Chrome extension** with the application id
   `jicokcehhmimilfichhjaajdceboopbi`. The `key` in `manifest.json` pins that id,
   so it survives reloads of the unpacked build. The backend's web client cannot
   be reused: web clients are confidential and would need their secret shipped
   inside the extension.
2. Put that client id in `manifest.json` under `oauth2.client_id`.
3. Add your Google account as a test user on the consent screen.

Scopes: `gmail.readonly` for everything that reads. `gmail.send` is asked for
the first time you press Send on a Dot email card, not before; add it to the
consent screen's scopes too.

## My categories (model)

1. In the panel, under **My categories**, click **+ New category**, name it
   and describe it in one sentence.
2. The Groq key comes from the project's `.env`: run
   `node extension/scripts/load_key.mjs` once, then reload the extension. It
   writes `src/local_key.js`, which is git-ignored and must never be shared.
   Without that file the panel asks for a key instead (free at
   console.groq.com/keys) and keeps it in this browser's extension storage.
3. **Sort with model** checks the newest 50 messages; later scans do it
   automatically. Open a category to see each message's reason.

Only sender, subject and Gmail's preview are sent, ten messages per request.
A message is not sent again until the category list changes.

### Reply drafts

Open an email and click **Draft reply with model** in the panel. Pick a tone
(Friendly or Formal) and a length (Short or Detailed); the choice is kept for
next time, and changing it rewrites the draft on screen. The text of that
email (without the earlier mail quoted under it) and up to five earlier
messages of the thread, each cut short, go to the model, and the draft shows
in the panel to edit. **Insert into Gmail** puts it at the
top of Gmail's reply box; you read it and press Send yourself. This reply action never sends or saves mail. Dot email cards have a separate
Send button that requires your review.

### Needs reply

Emails waiting on your answer get a small **Needs reply** tag before their
subject in Gmail's own mail list; hover it for the reason, click it to open
the email and start a draft. **Needs reply** at the top of the panel shows
only those emails in Gmail's list. Open one and the reply card
says what it is waiting for ("Priya asks if Thursday at 3 works"), with
a draft action under it. Rules settle most mail first:
bills, codes, receipts, newsletters, promotions and no-reply senders are never
sent to the model. The rest of the newest 50 messages go with sender, subject
and preview only. A thread whose newest message is yours (an unsent draft
does not count) leaves the list. It runs after each sort, and **Check again**
runs it by hand.

### Agents

An agent keeps watching the inbox for one thing. **+ New agent** under
**Agents** takes a name and at least one of: a sentence in your own words
("a recruiter writing to me personally, not job alerts"), a sender, or some
words. It looks at the newest 50 sorted emails straight away, then every 15
minutes checks only the mail that reached the inbox since its last check
(Gmail's history, read-only) while Chrome is open. Sender and words are
checked in the browser; the sentence is checked by the model from each new
email's sender, subject and preview, up to 40 requests per agent a day.

Each agent is a dot: blue while it watches, orange with a count when it has
found something new, grey when paused. A find shows a Chrome notification
(click it to open the email), a count on the toolbar icon, and an orange tag
with the agent's name before the subject in Gmail's list. Picking the agent
shows its finds in Gmail's list, with **Check now**, **Pause** and
**Delete**. Agents never send, label, move or delete mail.

A **Daily brief** agent (pick it at the top of the form) runs once a day at
the time you choose: it reads the inbox again, finds what needs a reply, and
sums up the day in a few sentences: who is waiting on you, bills and
notices, new mail from people, and what your other agents found. The model
gets only senders, subjects and reasons. The brief shows under its dot and
as a notification; **Make brief now** runs it at once.

### Dot

The **Dot** tab is a conversation with an assistant that looks after the
inbox. Type, or press the microphone and speak; the speaker button reads its
answers aloud. It can:

- say what needs you: emails waiting on your reply, bills and notices, new
  mail from people, and what your agents found;
- search your mail with Gmail search, and read one email when the preview is
  not enough;
- set reminders ("remind me Friday at 9 to answer Raja"), shown as a Chrome
  notification and a message from Dot when they are due;
- create, pause and delete agents itself ("tell me whenever a recruiter
  writes", "brief me every morning at 8");
- show charts of your mail: how much lands in each mailbox, who writes most,
  emails per day over two weeks, and how long replies have been waiting;
- write an email or a reply from the conversation ("tell Raja I'm interested
  but remote only"), using the email it read and what it remembers about
  you. It shows as a card: to, subject and text can all be changed. Nothing
  goes until you press **Send**, and **Undo** stops it for 5 seconds after
  that. A reply stays in its Gmail thread;
- remember how you like things ("sign my emails as Abhiram", "keep my replies
  short from now on") and use that from then on. Say "remember this chat"
  and it keeps a few sentences on what was discussed, decided and still
  open, for later conversations. **Dot remembers …** at the top of the
  conversation lists it all, each with a way to forget it;
- list emails as rows that open in Gmail (up to 10 per answer), with **Show
  all in Gmail** for every match in Gmail's own list.

The conversation is kept across visits (the last 60 messages). The model
reads the newest 8; older ones are summed up in a few sentences as the
conversation grows, so it still knows how it started. **Clear chat** starts
over and keeps what Dot remembers.

Dot also writes first: agent finds, the daily brief and reminders arrive in
the same conversation, with the emails as rows that open in Gmail. The
model sees what you type, the last few lines of the conversation and what
its tools look up for that answer (sender, subject and preview, or one
email's text when it reads that email), plus what it remembers, up to 150
requests a day. Dot never sends by itself, and never labels, moves or
deletes mail.

## Layout

| File | What it does |
| --- | --- |
| `src/categories.js` | Mailbox labels, colours and icons, in step with the web dashboard |
| `src/classifier.js` | The rule classifier, ported from the backend |
| `src/personal.js` | Your own categories: the model prompt, batching and answer checks |
| `src/reply.js` | Reply drafts: the prompt, reading the email's text, cleaning the draft |
| `src/agents.js` | Agents: the watch rules, the prompt and the daily request limit |
| `src/dot.js` | Dot: its tools, its prompt and the conversation loop with the model |
| `src/needs.js` | Needs reply: the rules, the prompt and the answered-thread check |
| `src/background.js` | Gmail sign-in, message fetching, sorting, caching |
| `src/content.js` | Mounts the panel as a column on the right of Gmail, voice, and view state |
| `src/panel.js` | Draws the Dot conversation, the mailbox list and the per-mailbox message list |
| `src/panel.css` | The panel's look; loaded into the shadow root, out of Gmail's reach |
| `popup.html`, `src/popup.js` | The toolbar popup, sharing the same view and cache |

## Tests

```
node extension/tests/classifier_parity.test.mjs   # same verdicts as the backend
node extension/tests/background_scan.test.mjs     # scan, sort, count, token loss
node extension/tests/personal_categories.test.mjs # own categories, model sorting, failures
node extension/tests/subcategories.test.mjs      # split a category, rename, delete, failures
node extension/tests/reply_drafts.test.mjs       # reply drafts, email text, failures, read-only
node extension/tests/agents.test.mjs             # agents: rules, new mail only, limits, notifications
node extension/tests/dot.test.mjs                # dot: tools, reminders, agents, charts, memory, sending only from the card
node extension/tests/needs_reply.test.mjs        # needs reply: rules, answered threads, failures
```

## Limits

- A scan reads the newest 150 inbox messages, headers and Gmail's preview
  snippet only. Full bodies are not fetched, so a rule that depends on wording
  deep in the body can miss where the dashboard catches it.
- Built-in sorting happens in the browser and sends nothing anywhere. Your
  own categories are the exception: with a key saved, sender, subject and
  preview of the newest 50 messages go to Groq.
- The model can be wrong; that is why each message shows its reason.
