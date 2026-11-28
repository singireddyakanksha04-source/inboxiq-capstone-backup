// Puts the InboxIQ panel in its own column on the right of Gmail and keeps it
// there: Gmail rebuilds its page on its own, so we watch for the panel going
// away and put it back. All Gmail reading and sorting happens in the service
// worker; this file only holds the view state.
(function (InboxIQ) {
  var PANEL_ID = "inboxiq-panel";

  var state = {
    connected: false,
    busy: false,
    status: "",
    error: "",
    counts: {},
    messages: [],
    custom: [],          // the person's own categories, with counts
    custom_max: 5,
    ai_ready: false,     // a Groq key is saved
    ai_note: "",
    form: null,          // "category" | "key" while a form is open
    drafts: {},
    sorting: false,      // a model sort is running
    splitting: null,     // the category being split into subcategories
    subs: {},            // parent -> { items, other } once split
    ai_progress: null,   // { done, total } while it runs
    collapsed: {},       // group key -> true when closed
    groupsChosen: false, // the person opened/closed a group; stop auto-fitting
    view: undefined, // undefined = mailbox list, null = all mail, else category
    listInGmail: true,   // a picked mailbox shows in Gmail's own list on the right
    selected: undefined, // that mailbox (undefined = none, null = all sorted mail)
    openThread: null,    // Gmail thread id of the email open on the right
    autoDraft: null,     // thread to draft for as soon as Gmail opens it (Needs reply)
    checking: false,     // the reply check is running
    needs_count: 0,
    reply: null,         // { loading } | { error } | { text, to, needs_reply, note } for that email
    replyNote: "",       // the person's optional "what to say" for that email
    replyStyle: { tone: "friendly", length: "short" }, // kept across emails and visits
    scanned: 0,
    tab: "dot",          // "dot" | "mail": which tab of the panel is showing
    dot: null,           // { lines, unseen, reminders } from the worker
    dotBusy: false,      // the Dot is writing an answer
    dotDraft: "",        // what is typed in its box
    dotVoice: false,     // read the Dot's new messages aloud
    listening: false,    // the microphone is on
    emailEdits: {},      // "<line>:<card>" -> { to, subject, body } changed on an email card
    sending: null,       // { key, left } while an email waits out its Undo seconds
    memoryOpen: false,   // the list of what Dot remembers is open
    todayOpen: true,     // the Today block (calendar, reminders) is open
    calendar: null,      // { connected, events } today's Google Calendar
    adding: null,        // "line:index" of an event card being added
    todo: null,          // { plan, done, style } today's list from Dot
    todoOpen: true,      // the list is unfolded at the top of the chat
    todoTop: false,      // scroll up to the list on the next redraw
    todoBusy: false,     // Dot is planning the list again
    dotWait: 0,          // Groq is at its limit: Dot answers after this time
  };

  var handlers = {
    onConnect: function () { send({ type: "connect" }); },
    onRescan: function () { send({ type: "scan", force: true }); },
    // The list stays; the picked mailbox shows in Gmail on the right. Picking
    // it again lets go of it.
    onPick: function (key) {
      state.selected = state.selected === key ? undefined : key;
      state.form = null;
      render();
    },
    onOpen: function (message) { openThread(message); },
    // Open the email, and start a draft once Gmail shows it.
    onDraftFor: function (message) {
      state.autoDraft = message.thread_id;
      openThread(message);
    },
    onDraft: function () {
      if (!state.ai_ready) {
        state.form = "key"; // the key form sits under My categories
        state.collapsed = Object.assign({}, state.collapsed, { mine: false });
        render();
        return;
      }
      var threadId = state.openThread;
      // Redraft: the model is shown the draft on screen and writes another.
      var previous = state.reply && state.reply.text ? state.reply.text : "";
      state.reply = { loading: true };
      render();
      var message = { type: "reply:draft", thread_id: threadId, note: state.replyNote, previous: previous,
        tone: state.replyStyle.tone, length: state.replyStyle.length };
      chrome.runtime.sendMessage(message, function (answer) {
        if (state.openThread !== threadId) return; // the person moved on to another email
        var failed = chrome.runtime.lastError ? chrome.runtime.lastError.message
          : !answer ? "No answer from InboxIQ." : answer.error;
        state.reply = failed ? { error: InboxIQ.friendlyError(failed) } : Object.assign({}, answer.draft);
        render();
      });
    },
    onDraftEdit: function (text) { if (state.reply) state.reply.text = text; },
    onDraftNote: function (text) { state.replyNote = text; },
    onPickOption: function (text) {
      state.replyNote = text;
      handlers.onDraft();
    },
    onReplyStyle: function (key, value) {
      if (state.replyStyle[key] === value) return;
      state.replyStyle = Object.assign({}, state.replyStyle);
      state.replyStyle[key] = value;
      InboxIQ.saveReplyStyle(state.replyStyle);
      // A draft on screen is written again in the new style.
      if (state.reply && state.reply.text) handlers.onDraft();
      else render();
    },
    onCloseDraft: function () { state.reply = null; render(); },
    onCopyDraft: function () {
      copy(state.reply.text).then(function (ok) {
        state.reply.note = ok ? "Copied." : "Couldn't copy. Select the text and copy it.";
        render();
      });
    },
    onInsertDraft: function () {
      var text = state.reply.text;
      insertReply(text).then(function (ok) {
        if (ok) {
          state.reply.note = "Added to Gmail's reply box. Read it, then press Send.";
          render();
          return;
        }
        copy(text).then(function (copied) {
          state.reply.note = copied
            ? "Couldn't find Gmail's reply box. The draft is copied; click Reply and paste it."
            : "Couldn't find Gmail's reply box. Click Reply, then copy the draft in.";
          render();
        });
      });
    },
  };

  var custom = InboxIQ.customHandlers(state, send, render);
  Object.keys(custom).forEach(function (name) { handlers[name] = custom[name]; });

  // --- the Dot -------------------------------------------------------------------
  handlers.onTab = function (tab) {
    state.tab = tab;
    render();
    markDotSeen();
  };
  handlers.onDotSay = function (text) {
    if (state.dotBusy) return;
    state.dotBusy = true;
    state.dotDraft = "";
    // Show the person's line straight away; the worker's copy replaces it.
    var lines = ((state.dot && state.dot.lines) || []).concat([{ id: "pending", role: "user", text: text, at: Date.now() }]);
    state.dot = Object.assign({}, state.dot, { lines: lines });
    state.followNow = true;  // the person just wrote: show their line and the answer
    render();
    chrome.runtime.sendMessage({ type: "dot:say", text: text, open_thread: state.openThread }, function (reply) {
      state.dotBusy = false;
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
      else if (reply) apply(reply);
      render();
    });
  };
  handlers.onDotCard = function (card) {
    if (card.kind === "reply") {
      state.replyNote = card.note || "";
      handlers.onDraftFor(card.email || { thread_id: card.thread_id });
    } else if (card.kind === "open") {
      openThread({ thread_id: card.thread_id });
    } else if (card.kind === "calendar_connect") {
      handlers.onCalendarConnect();
    } else if (card.kind === "todo") {
      state.todoOpen = true;
      state.todoTop = true;
      render();
    } else if (card.kind === "agent") {
      state.tab = "mail";
      var agent = (state.agents || []).filter(function (a) { return a.id === card.id; })[0];
      if (agent) handlers.onPickAgent(agent);
      else render();
    }
  };
  // Send waits a few seconds first; Undo in that time stops it.
  var UNDO_SECONDS = 5;
  var sendTimer = null;
  handlers.onEmailEdit = function (key, field, value) {
    state.emailEdits[key] = Object.assign({}, state.emailEdits[key]);
    state.emailEdits[key][field] = value;
  };
  handlers.onEmailSend = function (lineId, index, fields) {
    if (state.sending) return;
    var key = lineId + ":" + index;
    state.sending = { key: key, left: UNDO_SECONDS };
    render();
    sendTimer = setInterval(function () {
      state.sending.left -= 1;
      if (state.sending.left > 0) { render(); return; }
      clearInterval(sendTimer);
      sendTimer = null;
      render();
      chrome.runtime.sendMessage({ type: "dot:send", line_id: lineId, index: index, fields: fields }, function (reply) {
        state.sending = null;
        if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
        else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
        else if (reply) { delete state.emailEdits[key]; apply(reply); }
        render();
      });
    }, 1000);
  };
  handlers.onEmailUndo = function () {
    if (sendTimer) clearInterval(sendTimer);
    sendTimer = null;
    state.sending = null;
    render();
  };
  // A list from Dot, shown in Gmail's own list as a Gmail search.
  handlers.onDotGmail = function (query) {
    state.selected = undefined; // no mailbox picked any more
    location.hash = "#search/" + encodeURIComponent(query);
    render();
  };
  // Clear chat asks once in the panel: a second press within a few seconds clears.
  var clearTimer = null;
  handlers.onDotClear = function () {
    if (!state.clearArmed) {
      state.clearArmed = true;
      render();
      clearTimer = setTimeout(function () { state.clearArmed = false; render(); }, 4000);
      return;
    }
    clearTimeout(clearTimer);
    state.clearArmed = false;
    chrome.runtime.sendMessage({ type: "dot:clear" }, function (reply) {
      if (!chrome.runtime.lastError && reply && !reply.error) apply(reply);
      render();
    });
  };
  // --- today's to-do list ---------------------------------------------------------
  // Planned by Dot when Gmail opens; the first time a page has one with
  // something left to do, the panel opens (on the newest messages, as always).
  var todoShown = false;
  function requestTodo(force) {
    if (!state.connected || !state.ai_ready) return;
    if (force) { state.todoBusy = true; render(); }
    chrome.runtime.sendMessage({ type: "todo:get", force: Boolean(force) }, function (reply) {
      state.todoBusy = false;
      if (chrome.runtime.lastError || !reply) { render(); return; }
      if (reply.error) {
        if (force) state.error = InboxIQ.friendlyError(reply.error);
        else console.warn("[InboxIQ] to-do:", reply.error);
        if (!force) requestBrief(false);
        render();
        return;
      }
      apply(reply);
      if (!force) requestBrief(false);
      if (!todoShown && InboxIQ.todoLeft(state.todo) > 0) {
        todoShown = true;
        state.tab = "dot";
        state.todoOpen = true;
        if (!state.docked) setDock(true);
      }
      render();
    });
  }
  // The summary of important emails, ready when Gmail opens (after the
  // to-do list, so the two don't ask Groq at the same moment).
  var briefVisited = false;  // this page's first heads-up counts as a visit
  // Coming back to this Gmail tab after a while reads the inbox again, so the
  // heads-up, the to-do list and the counts catch up without a click.
  var FRESH_MS = 10 * 60000;
  var lastFresh = Date.now();
  document.addEventListener("visibilitychange", function () {
    if (document.hidden || !state.connected || state.busy) return;
    if (Date.now() - lastFresh < FRESH_MS) return;
    lastFresh = Date.now();
    briefVisited = false;  // a new visit
    send({ type: "scan" });
  });
  function requestBrief(force) {
    if (!state.connected || !state.ai_ready) return;
    state.briefBusy = true;
    render();
    var visit = !briefVisited;
    briefVisited = true;
    chrome.runtime.sendMessage({ type: "brief:get", force: Boolean(force), visit: visit }, function (reply) {
      state.briefBusy = false;
      if (chrome.runtime.lastError || !reply) { render(); return; }
      if (reply.error) {
        if (force) state.error = InboxIQ.friendlyError(reply.error);
        else console.warn("[InboxIQ] summary:", reply.error);
      } else {
        apply(reply);
      }
      render();
    });
  }
  handlers.onBriefRefresh = function () { if (!state.briefBusy) requestBrief(true); };
  handlers.onBriefToggle = function (id) {
    state.briefOpen = Object.assign({}, state.briefOpen);
    if (state.briefOpen[id]) delete state.briefOpen[id]; else state.briefOpen[id] = true;
    render();
  };
  // Add to calendar / Add to Tasks: the card appears in the chat, ready to check and add.
  // Remind me / Done stay put; Done also closes the line's actions.
  // A follow-up line's buttons: Draft follow-up puts the email card in the chat.
  handlers.onFollowAct = function (threadId, action, when) {
    chrome.runtime.sendMessage({ type: "follow:act", thread_id: threadId, action: action, when: when }, function (reply) {
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
      else if (reply) {
        apply(reply);
        if (action === "draft") { state.tab = "dot"; state.followNow = true; }
        if (action === "remind") state.briefNote = { id: "f:" + threadId, text: "Reminder set" };
        if (action === "done" && state.briefOpen) { state.briefOpen = Object.assign({}, state.briefOpen); delete state.briefOpen["f:" + threadId]; }
      }
      render();
    });
  };
  handlers.onAlertsToggle = function () {
    chrome.runtime.sendMessage({ type: "alerts:set", on: state.alertsOn === false }, function (reply) {
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
      else if (reply) apply(reply);
      render();
    });
  };
  handlers.onBriefAct = function (id, action, when) {
    chrome.runtime.sendMessage({ type: "brief:act", id: id, action: action, when: when }, function (reply) {
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
      else if (reply) {
        apply(reply);
        if (action === "event" || action === "task") { state.tab = "dot"; state.followNow = true; }
        if (action === "remind") state.briefNote = { id: id, text: "Reminder set" };
        if (action === "done" && state.briefOpen) { state.briefOpen = Object.assign({}, state.briefOpen); delete state.briefOpen[id]; }
      }
      render();
    });
  };
  // One small map at a time, above Dot's message box.
  handlers.onMapShow = function (place) {
    if (!mapLayer) return;
    mapLayer.textContent = "";
    var bar = document.createElement("div");
    bar.className = "iq-map-bar";
    var name = document.createElement("span");
    name.className = "iq-map-place";
    name.textContent = place;
    bar.appendChild(name);
    var close = document.createElement("button");
    close.type = "button";
    close.className = "iq-ghost";
    close.title = "Close the map";
    close.setAttribute("aria-label", close.title);
    close.appendChild(InboxIQ.icon("close", 12, 2));
    close.addEventListener("click", handlers.onMapClose);
    bar.appendChild(close);
    mapLayer.appendChild(bar);
    var frame = document.createElement("iframe");
    frame.className = "iq-map";
    frame.title = "Map of " + place;
    // Gmail blocks Google Maps frames; the extension's own page holds the map.
    frame.src = chrome.runtime.getURL("src/map.html") + "?q=" + encodeURIComponent(place);
    mapLayer.appendChild(frame);
    mapLayer.classList.toggle("iq-dark", panel.classList.contains("iq-dark"));
    mapLayer.style.display = "block";
  };
  handlers.onMapClose = function () {
    if (!mapLayer) return;
    mapLayer.textContent = "";
    mapLayer.style.display = "none";
  };
  handlers.onTodoToggle = function () { state.todoOpen = !state.todoOpen; render(); };
  handlers.onTodoRefresh = function () { if (!state.todoBusy) requestTodo(true); };
  handlers.onTodoDone = function (id, done) {
    if (!state.todo) return;
    var marks = Object.assign({}, state.todo.done);
    if (done) marks[id] = true; else delete marks[id];
    state.todo = Object.assign({}, state.todo, { done: marks });
    render();
    chrome.runtime.sendMessage({ type: "todo:done", id: id, done: done }, function () { void chrome.runtime.lastError; });
  };
  handlers.onTodoAction = function (item) {
    if (!item.email) return;
    if (item.action === "reply") handlers.onDraftFor(item.email);
    else openThread(item.email);
  };

  handlers.onMemoryToggle = function () { state.memoryOpen = !state.memoryOpen; render(); };
  handlers.onTodayToggle = function () { state.todayOpen = state.todayOpen === false; render(); };
  handlers.onCalendarConnect = function () {
    chrome.runtime.sendMessage({ type: "calendar:connect" }, function (reply) {
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
      else if (reply) {
        apply(reply);
        if (!state.calendar || !state.calendar.connected) state.error = "Google tools weren't connected.";
      }
      render();
    });
  };
  handlers.onEventAdd = function (lineId, index, fields) {
    if (state.adding) return;
    var key = lineId + ":" + index;
    state.adding = key;
    render();
    chrome.runtime.sendMessage({ type: "dot:add_event", line_id: lineId, index: index, fields: fields }, function (reply) {
      state.adding = null;
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
      else if (reply) { delete state.emailEdits[key]; apply(reply); }
      render();
    });
  };
  handlers.onTaskAdd = function (lineId, index, fields) {
    if (state.adding) return;
    var key = lineId + ":" + index;
    state.adding = key;
    render();
    chrome.runtime.sendMessage({ type: "dot:add_task", line_id: lineId, index: index, fields: fields }, function (reply) {
      state.adding = null;
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
      else if (reply) { delete state.emailEdits[key]; apply(reply); }
      render();
    });
  };
  handlers.onTodoToTasks = function (id) {
    chrome.runtime.sendMessage({ type: "todo:to_tasks", id: id }, function (reply) {
      if (chrome.runtime.lastError) state.error = chrome.runtime.lastError.message;
      else if (reply && reply.error) state.error = InboxIQ.friendlyError(reply.error);
      else if (reply) apply(reply);
      render();
    });
  };
  // Today's events for the Today block; asks Google only every 10 minutes.
  function requestCalendar() {
    chrome.runtime.sendMessage({ type: "calendar:today" }, function (reply) {
      if (chrome.runtime.lastError || !reply || reply.error) return;
      apply(reply);
      render();
    });
  }
  handlers.onCancelReminder = function (id) {
    chrome.runtime.sendMessage({ type: "dot:cancel_reminder", id: id }, function (reply) {
      if (!chrome.runtime.lastError && reply && !reply.error) apply(reply);
      render();
    });
  };
  handlers.onForget = function (id) {
    chrome.runtime.sendMessage({ type: "dot:forget", id: id }, function (reply) {
      if (!chrome.runtime.lastError && reply && !reply.error) apply(reply);
      render();
    });
  };

  var Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  var hearing = null;
  if (Recognition) {
    handlers.onDotListen = function () {
      if (hearing) { hearing.stop(); return; }
      hearing = new Recognition();
      hearing.lang = navigator.language || "en-US";
      hearing.interimResults = true;
      var said = "";
      hearing.onresult = function (e) {
        said = Array.prototype.map.call(e.results, function (r) { return r[0].transcript; }).join(" ");
        state.dotDraft = said;
        render();
      };
      hearing.onerror = function (e) {
        if (e.error === "not-allowed") state.error = "Allow the microphone for Gmail to speak to Dot.";
      };
      hearing.onend = function () {
        hearing = null;
        state.listening = false;
        // Talking to Dot: what was said is sent, and the answer is read back.
        if (said.trim()) { state.dotVoice = true; handlers.onDotSay(said.trim()); }
        else render();
      };
      state.listening = true;
      render();
      hearing.start();
    };
  }
  if (window.speechSynthesis) {
    handlers.onDotVoice = function () {
      state.dotVoice = !state.dotVoice;
      if (!state.dotVoice) window.speechSynthesis.cancel();
      render();
    };
  }
  // Each new message from Dot is read once, when the voice is on.
  var spoken = null;
  function speakNew() {
    var lines = (state.dot && state.dot.lines) || [];
    var last = lines.filter(function (l) { return l.role === "dot"; }).slice(-1)[0];
    if (!last) return;
    if (spoken === null) { spoken = last.id; return; } // what was there before this visit
    if (last.id === spoken) return;
    spoken = last.id;
    if (!state.dotVoice || !window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(last.text));
  }
  function markDotSeen() {
    if (!state.docked || state.tab !== "dot" || !state.dot || !state.dot.unseen) return;
    state.dot = Object.assign({}, state.dot, { unseen: 0 });
    chrome.runtime.sendMessage({ type: "dot:seen" }, function () { void chrome.runtime.lastError; });
  }

  // `then` runs only on success, after the reply is applied.
  function send(message, then) {
    state.busy = true;
    state.error = "";
    if (message.type === "custom:sort") {
      state.sorting = true;
      state.ai_note = "";
      state.ai_progress = null;
    }
    if (message.type === "sub:split") {
      state.splitting = message.parent;
      state.ai_progress = null;
    }
    if (message.type === "needs:check") {
      state.checking = true;
      state.ai_progress = null;
    }
    render();
    chrome.runtime.sendMessage(message, function (reply) {
      state.busy = false;
      if (message.type === "custom:sort") state.sorting = false;
      if (message.type === "sub:split") state.splitting = null;
      if (message.type === "needs:check") state.checking = false;
      if (message.type === "agents:run" || message.type === "agents:brief") state.agentsRunning = false;
      if (chrome.runtime.lastError) {
        state.error = chrome.runtime.lastError.message;
      } else if (reply && reply.error) {
        console.warn("[InboxIQ]", message.type, "failed:", reply.error);
        state.error = InboxIQ.friendlyError(reply.error);
        if (message.type === "custom:remove") {
          // Put the real list back, keeping the error on screen.
          var shown = state.error;
          send({ type: "status" }, function () { state.error = shown; render(); });
        }
        setTimeout(function () { var box = panel && panel.querySelector(".iq-scroll"); if (box) box.scrollTop = 0; }, 0); // errors show at the top
      } else if (reply) {
        apply(reply);
        if (then) return then(reply);
        // A fresh scan brings new mail: sort it into the person's categories,
        // then find what in it is waiting on a reply.
        if ((message.type === "scan" || message.type === "connect") && reply.ai_ready) {
          return send({ type: (reply.custom || []).length ? "custom:sort" : "needs:check" });
        }
        if (message.type === "custom:sort" && reply.ai_ready) return send({ type: "needs:check" });
        // With what waits on a reply known, Dot plans today's list.
        if (message.type === "needs:check") requestTodo(false);
      }
      render();
    });
  }

  function apply(reply) {
    state.connected = !!reply.connected;
    state.counts = reply.counts || {};
    state.messages = reply.messages || [];
    state.scanned = reply.scanned || 0;
    state.status = reply.email
      ? reply.email + " · " + state.scanned + " sorted"
      : "";
    InboxIQ.applyCustom(state, reply);
    state.dot = reply.dot || state.dot;
    if (reply.todo !== undefined) state.todo = reply.todo;
    if (reply.brief !== undefined) state.brief = reply.brief;
    if (reply.follow !== undefined) state.follow = reply.follow;
    if (reply.alerts_on !== undefined) state.alertsOn = reply.alerts_on;
    if (reply.calendar !== undefined) state.calendar = reply.calendar;
    speakNew();
    if (!state.connected) state.view = undefined;
  }

  // Gmail keeps the thread id in the URL fragment; "#all/<id>" opens a thread
  // whatever label it sits under, and leaves the mailbox untouched.
  function openThread(message) {
    var id = String(message.thread_id || "");
    if (!/^[0-9a-f]{6,24}$/i.test(id)) return;
    location.hash = "#all/" + id;
    // Gmail can't open some threads by this id (ones you sent yourself), so
    // when it hasn't opened, its row in the inbox list is clicked instead.
    setTimeout(function () {
      if (currentThread() === id) return;
      if (clickRow(id)) return;
      location.hash = "#inbox";
      setTimeout(function () { clickRow(id); }, 1500);
    }, 1500);
  }

  function clickRow(id) {
    var marks = document.querySelectorAll('tr.zA [data-legacy-thread-id="' + id + '"]');
    for (var i = 0; i < marks.length; i++) {
      if (visible(marks[i])) { marks[i].closest("tr").click(); return true; }
    }
    return false;
  }

  // --- the email open in Gmail -------------------------------------------------
  //
  // Gmail puts the open thread's API id on its subject heading. A list view has
  // no such heading, and Gmail keeps hidden copies of earlier threads around,
  // so only a heading that is actually on screen counts.
  function visible(node) {
    var box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  }

  function currentThread() {
    var heads = document.querySelectorAll("h2[data-legacy-thread-id]");
    for (var i = 0; i < heads.length; i++) {
      if (visible(heads[i])) return heads[i].getAttribute("data-legacy-thread-id");
    }
    return null;
  }

  function watchThread() {
    var id = currentThread();
    if (id === state.openThread) return;
    state.openThread = id;
    state.reply = null; // a draft belongs to the email it was written for
    state.replyNote = "";
    if (id && id === state.autoDraft) {
      state.autoDraft = null;
      handlers.onDraft();
      return;
    }
    render();
  }

  // Gmail's reply editor. A pop-out compose window is left alone: the draft
  // is for the open thread's inline reply.
  function replyBox() {
    var boxes = document.querySelectorAll('div[contenteditable="true"][role="textbox"]');
    for (var i = boxes.length - 1; i >= 0; i--) {
      if (visible(boxes[i]) && !boxes[i].closest('[role="dialog"]')) return boxes[i];
    }
    return null;
  }

  // Gmail's own Reply button under the newest message. Gmail reacts to the
  // mouse events, not just click.
  function pressReply() {
    var buttons = document.querySelectorAll(
      '[role="button"][data-tooltip="Reply"], [role="button"][aria-label="Reply"], span.ams.bkH');
    for (var i = buttons.length - 1; i >= 0; i--) {
      if (!visible(buttons[i])) continue;
      ["mousedown", "mouseup", "click"].forEach(function (type) {
        buttons[i].dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      });
      return true;
    }
    return false;
  }

  function waitFor(find, ms) {
    return new Promise(function (resolve) {
      var start = Date.now();
      (function poll() {
        var hit = find();
        if (hit || Date.now() - start > ms) return resolve(hit);
        setTimeout(poll, 150);
      })();
    });
  }

  // Puts the draft at the top of the reply box, above Gmail's signature and
  // quoted text, as if typed - so Gmail saves it as its own draft. Never sends.
  function insertReply(text) {
    var box = replyBox();
    var opened = box ? Promise.resolve(box) : (pressReply() ? waitFor(replyBox, 3000) : Promise.resolve(null));
    return opened.then(function (target) {
      if (!target) return false;
      target.focus();
      var range = document.createRange();
      range.setStart(target, 0);
      range.collapse(true);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return document.execCommand("insertText", false, text + "\n\n");
    });
  }

  function copy(text) {
    try {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    } catch (err) {
      return Promise.resolve(false);
    }
  }

  var host = null;  // the element placed in Gmail's page
  var panel = null;  // our own root inside its shadow tree
  var edge = null;  // the drag handle on the panel's left edge
  var mapLayer = null;  // the open map, outside the panel so a redraw keeps it

  // Gmail has its own light/dark setting and ignores the system one, so the
  // panel reads the colour it is actually sitting on. Walk up from the mailbox
  // column until something paints a background, then pick ink to match.
  function luminance(colour) {
    var parts = /rgba?\(([^)]+)\)/.exec(colour);
    if (!parts) return null;
    var bits = parts[1].split(",").map(parseFloat);
    if (bits.length > 3 && bits[3] === 0) return null; // transparent
    return (0.299 * bits[0] + 0.587 * bits[1] + 0.114 * bits[2]) / 255;
  }

  function pageIsDark() {
    for (var node = navRoot() || document.body; node; node = node.parentElement) {
      var light = luminance(getComputedStyle(node).backgroundColor);
      if (light !== null) return light < 0.5;
    }
    return false;
  }

  function applyTheme() {
    if (!panel) return;
    var dark = pageIsDark();
    InboxIQ.INK = dark ? "#e8eaed" : "#202124";
    panel.classList.toggle("iq-dark", dark);
  }

  function render() {
    if (!panel) return;
    applyTheme();
    position();
    if (state.docked) {
      InboxIQ.renderPanel(panel, state, handlers);
      InboxIQ.fitPanel(panel, state, function () { InboxIQ.renderPanel(panel, state, handlers); });
    } else {
      panel.textContent = "";
      panel.appendChild(launcher());
    }
    scheduleTags(); // the waiting emails may have changed
    showInGmail();
  }

  // Picking a mailbox in the panel shows its messages in Gmail's own list:
  // a Gmail search for exactly those messages by Message-ID. Leaving it puts
  // Gmail back on the inbox, but only if Gmail is still on that search.
  // Gmail is only moved when the view or the messages behind it change, so an
  // email opened from that list is not pulled away on an ordinary redraw.
  var shownHash = null;
  function showInGmail() {
    if (state.selected === undefined) {
      if (shownHash && location.hash === shownHash) location.hash = "#inbox";
      shownHash = null;
      return;
    }
    var hash = "#inbox"; // all sorted mail is the inbox
    if (state.selected !== null) {
      var query = InboxIQ.gmailQuery(InboxIQ.viewRows(state, state.selected));
      // Without Message-IDs there is nothing exact to search for; leave Gmail
      // where it is rather than show unrelated mail.
      if (!query) return;
      hash = "#search/" + encodeURIComponent(query);
    }
    if (hash === shownHash) return;
    shownHash = hash;
    location.hash = hash;
  }

  // The left column Gmail draws Inbox/Starred/Labels in. Gmail's class names
  // are generated and several parts of the page claim role="navigation" -
  // the Google bar at the top is one of them - so a candidate also has to sit
  // where the mailbox list sits: against the left edge, narrow and tall.
  function isLeftColumn(node) {
    var box = node.getBoundingClientRect();
    return box.left < 80 && box.width >= 120 && box.width <= 400 && box.height > 250;
  }

  function tallest(nodes) {
    var best = null;
    for (var i = 0; i < nodes.length; i++) {
      if (!isLeftColumn(nodes[i])) continue;
      if (!best || nodes[i].getBoundingClientRect().height > best.getBoundingClientRect().height) {
        best = nodes[i];
      }
    }
    return best;
  }

  function navRoot() {
    // The navigation landmark that is actually the mailbox column.
    var landmark = tallest(document.querySelectorAll('[role="navigation"]'));
    if (landmark) return landmark;
    // No landmark fits: climb from the Inbox link instead, still checking
    // that what we land on looks like the column.
    var inbox = document.querySelector('a[href*="#inbox"]');
    for (var node = inbox; node && node !== document.body; node = node.parentElement) {
      if (isLeftColumn(node)) return node;
    }
    return null;
  }

  // --- the dock: InboxIQ's own column on the right of Gmail ---------------------
  //
  // While it is open the page is made narrower by the panel's width; Gmail
  // lays itself out again to fit, so nothing of Gmail is covered. Closed, the
  // panel shrinks to a round button on the right edge. Open or closed is
  // remembered.
  var DOCK_MIN = 300;
  var dockWidth = 340;  // dragged wider or narrower by the person, and remembered
  var DOCK_STYLE = "inboxiq-dock-style";
  var DOCK_KEY = "inboxiq_dock_open";
  var WIDTH_KEY = "inboxiq_dock_width";
  state.docked = true;

  function dockClamp(w) {
    return Math.round(Math.max(DOCK_MIN, Math.min(w, window.innerWidth * 0.6)));
  }

  // Gmail's page is narrowed by the panel's width. Its compose windows sit in
  // their own layer (.dw) the width of the whole window, so that layer is
  // narrowed too, or a new email would open under the panel.
  function makeRoom(open) {
    var style = document.getElementById(DOCK_STYLE);
    var w = dockClamp(dockWidth);
    var css = "html{width:calc(100% - " + w + "px)!important;overflow:hidden!important}" +
      ".dw{right:" + w + "px!important;width:calc(100vw - " + w + "px)!important}";
    if (open) {
      if (!style) {
        style = document.createElement("style");
        style.id = DOCK_STYLE;
        document.head.appendChild(style);
      }
      if (style.textContent === css) return;
      style.textContent = css;
    } else if (style) {
      style.remove();
    } else {
      return;
    }
    window.dispatchEvent(new Event("resize")); // Gmail re-measures the window
  }

  // The panel's left edge can be dragged to make it wider or narrower.
  function resizeEdge() {
    var edge = document.createElement("div");
    edge.className = "iq-resize";
    edge.title = "Drag to resize";
    edge.setAttribute("role", "separator");
    edge.setAttribute("aria-orientation", "vertical");
    var frame = null;
    edge.addEventListener("pointerdown", function (e) {
      if (!state.docked) return;
      e.preventDefault();
      edge.setPointerCapture(e.pointerId);
      edge.classList.add("on");
    });
    edge.addEventListener("pointermove", function (e) {
      if (!edge.hasPointerCapture(e.pointerId)) return;
      dockWidth = dockClamp(window.innerWidth - e.clientX);
      host.style.width = dockWidth + "px";
      if (!frame) frame = requestAnimationFrame(function () { frame = null; makeRoom(true); });
    });
    edge.addEventListener("pointerup", function (e) {
      if (!edge.hasPointerCapture(e.pointerId)) return;
      edge.releasePointerCapture(e.pointerId);
      edge.classList.remove("on");
      try { chrome.storage.local.set({ inboxiq_dock_width: dockWidth }); } catch (err) { /* this visit only */ }
      render();
    });
    edge.addEventListener("dblclick", function () {
      dockWidth = 340;
      try { chrome.storage.local.set({ inboxiq_dock_width: dockWidth }); } catch (err) { /* this visit only */ }
      render();
    });
    return edge;
  }

  function position() {
    if (!host) return;
    var open = state.docked;
    makeRoom(open);
    host.style.display = "block";
    host.style.top = open ? "0" : "50%";
    host.style.right = open ? "0" : "12px";
    host.style.left = "auto";
    host.style.width = open ? dockClamp(dockWidth) + "px" : "40px";
    if (edge) edge.style.display = open ? "block" : "none";
    if (!open && mapLayer) handlers.onMapClose();
    host.style.height = open ? "100vh" : "40px";
    panel.classList.toggle("iq-closed", !open);
  }

  handlers.onClose = function () { setDock(false); };
  function setDock(open) {
    state.docked = open;
    if (open) setTimeout(markDotSeen, 0);
    try { chrome.storage.local.set({ inboxiq_dock_open: open }); } catch (err) { /* kept for this visit only */ }
    render();
  }
  try {
    chrome.storage.local.get([DOCK_KEY, WIDTH_KEY], function (saved) {
      if (saved && saved[WIDTH_KEY]) dockWidth = Number(saved[WIDTH_KEY]) || dockWidth;
      if (saved && saved[DOCK_KEY] === false) state.docked = false;
      render();
    });
  } catch (err) {
    // no extension storage: open by default
  }

  // The closed panel: one round button, with a dot when something waits.
  function launcher() {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "iq-launcher";
    button.title = "Open InboxIQ";
    button.setAttribute("aria-label", "Open InboxIQ");
    button.appendChild(InboxIQ.icon("sparkle", 18, 2));
    var waiting = (state.dot && state.dot.unseen) || 0;
    if (waiting) {
      var dot = document.createElement("span");
      dot.className = "iq-launcher-count";
      dot.textContent = waiting > 9 ? "9+" : String(waiting);
      button.appendChild(dot);
    }
    button.addEventListener("click", function () { setDock(true); });
    return button;
  }

  // Gmail's stylesheet reaches every element on the page and wins on
  // specificity even against !important, which left the mailbox names greyed
  // out. The panel therefore lives in a shadow tree: Gmail's CSS cannot cross
  // that boundary, so panel.css is the only thing styling it.
  var attempts = 0;
  function mount() {
    if (!host || !host.isConnected) {
      attempts += 1;
      if (!navRoot()) return; // Gmail still drawing its page
      host = document.createElement("div");
      host.id = PANEL_ID;
      // Gmail's stylesheet cannot reach inside the shadow tree, but it can
      // still style this host element, and an opacity or filter there dims
      // everything within it - which is what greyed the mailbox names out.
      // These are set as !important inline, which no page rule can beat.
      host.style.cssText = "position:fixed;z-index:500;display:none;";
      ["opacity:1", "filter:none", "-webkit-filter:none", "mix-blend-mode:normal",
       "isolation:isolate", "visibility:visible", "transform:none"].forEach(function (rule) {
        var bits = rule.split(":");
        host.style.setProperty(bits[0], bits.slice(1).join(":"), "important");
      });
      var shadow = host.attachShadow({ mode: "open" });
      var sheet = document.createElement("link");
      sheet.rel = "stylesheet";
      // Version-stamped so a reloaded build never paints with a cached sheet.
      sheet.href = chrome.runtime.getURL("src/panel.css") +
        "?v=" + chrome.runtime.getManifest().version;
      shadow.appendChild(sheet);
      panel = document.createElement("div");
      panel.className = "iq-panel iq-docked";
      shadow.appendChild(panel);
      edge = resizeEdge();
      shadow.appendChild(edge);
      mapLayer = document.createElement("div");
      mapLayer.className = "iq-map-layer";
      mapLayer.style.display = "none";
      shadow.appendChild(mapLayer);
      document.body.appendChild(host);
      console.log("[InboxIQ] panel mounted after " + attempts + " attempt(s), build " +
        chrome.runtime.getManifest().version);
      render();
    }
    position();
  }

  var pending = null;
  function scheduleMount() {
    if (pending) return;
    pending = setTimeout(function () {
      pending = null;
      mount();
    }, 300);
  }

  // --- Needs reply tags in Gmail's own mail list ---------------------------------
  //
  // Each row of Gmail's list that is waiting on the person's answer gets a
  // small "Needs reply" tag before its subject; hovering shows the
  // reason, clicking it opens the email and starts a draft. Gmail's list stays
  // Gmail's: nothing else in the row changes.
  var TAG = "iq-needs-tag";

  // A list row names its thread as data-legacy-thread-id (the API's hex id),
  // or as data-thread-id "#thread-f:<decimal>"; both are read.
  function rowThread(row) {
    var legacy = row.querySelector("[data-legacy-thread-id]");
    if (legacy) return legacy.getAttribute("data-legacy-thread-id");
    var named = row.querySelector("[data-thread-id]");
    var match = named && /thread-f:(\d+)/.exec(named.getAttribute("data-thread-id"));
    if (!match) return null;
    try { return BigInt(match[1]).toString(16); } catch (err) { return null; }
  }

  // One tag: { key, text, title, label, light: [bg, fg], dark: [bg, fg], go }.
  function makeTag(spec) {
    var tag = document.createElement("span");
    tag.className = TAG;
    tag.setAttribute("role", "button");
    tag.setAttribute("tabindex", "0");
    tag.setAttribute("data-key", spec.key);
    tag.title = spec.title;
    tag.setAttribute("aria-label", spec.label);
    tag.textContent = spec.text;
    var colors = pageIsDark() ? spec.dark : spec.light;
    var rules = {
      display: "inline-block", margin: "0 8px 0 0", padding: "0 8px", "border-radius": "10px",
      "font-size": "12px", "font-weight": "500", "line-height": "18px", "vertical-align": "baseline",
      background: colors[0], color: colors[1], "-webkit-text-fill-color": colors[1],
      cursor: "pointer", "white-space": "nowrap",
    };
    Object.keys(rules).forEach(function (k) { tag.style.setProperty(k, rules[k], "important"); });
    var go = function (e) {
      e.preventDefault();
      e.stopPropagation(); // Gmail would open the row on its own as well
      spec.go();
    };
    tag.addEventListener("click", go, true);
    tag.addEventListener("mousedown", function (e) { e.stopPropagation(); }, true);
    tag.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") go(e); });
    return tag;
  }

  // The tags a thread should carry: Needs reply first, then each agent that
  // found it (its name in an orange tag).
  function tagsFor(thread) {
    var specs = [];
    if (!state.connected) return specs;
    var waiting = (state.messages || []).filter(function (m) { return m.needs_reply && m.thread_id === thread; })[0];
    if (waiting) {
      specs.push({
        key: "needs|" + thread, text: "\u21A9 Needs reply",
        title: (waiting.needs_reason ? waiting.needs_reason + ". " : "") + "Click to draft a reply.",
        label: "Needs reply: " + (waiting.needs_reason || "") + ". Draft a reply",
        light: ["#e8eefc", "#0b57d0"], dark: ["rgba(138,180,248,0.24)", "#c5d7fb"],
        go: function () { handlers.onDraftFor(waiting); },
      });
    }
    (state.agents || []).forEach(function (agent) {
      var hit = agent.found.filter(function (f) { return f.thread_id === thread; })[0];
      if (!hit) return;
      specs.push({
        key: "agent:" + agent.id + "|" + thread, text: "\u25CF " + agent.name,
        title: agent.name + (hit.reason ? ": " + hit.reason : "") + ". Click to open.",
        label: "Found by agent " + agent.name + ": " + (hit.reason || "") + ". Open the email",
        light: ["#fff1e0", "#9a4d00"], dark: ["rgba(255,149,0,0.22)", "#ffc680"],
        go: function () { handlers.onOpen(hit); },
      });
    });
    return specs;
  }

  function tagRows() {
    var rows = document.querySelectorAll('tr[role="row"], tr.zA');
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var thread = rowThread(row);
      var specs = thread ? tagsFor(thread) : [];
      var want = specs.map(function (t) { return t.key; }).join(",");
      var old = row.querySelectorAll("." + TAG);
      var have = Array.prototype.map.call(old, function (t) { return t.getAttribute("data-key"); }).join(",");
      if (want === have) continue;
      Array.prototype.forEach.call(old, function (t) { t.remove(); });
      if (!specs.length) continue;
      // Before the subject: the element carrying the thread id sits in it.
      var anchor = row.querySelector("[data-legacy-thread-id], [data-thread-id]");
      if (!anchor || !anchor.parentNode) continue;
      specs.forEach(function (spec) { anchor.parentNode.insertBefore(makeTag(spec), anchor); });
    }
  }

  var tagging = null;
  function scheduleTags() {
    if (tagging) return;
    tagging = setTimeout(function () { tagging = null; tagRows(); }, 250);
  }

  new MutationObserver(function (records) {
    // Our own tags going in must not set off another round.
    var ours = records.every(function (r) {
      return Array.prototype.every.call(r.addedNodes, function (n) { return n.className === TAG; }) &&
        Array.prototype.every.call(r.removedNodes, function (n) { return n.className === TAG; });
    });
    if (ours) return;
    scheduleMount();
    scheduleTags();
  }).observe(document.body, {
    childList: true,
    subtree: true,
  });
  scheduleMount();
  // Gmail can drop the panel without a body change we notice; check on a
  // timer too.
  setInterval(function () { mount(); watchThread(); }, 500);

  console.log("[InboxIQ] content script running on", location.href);

  // An agent that finds something on the timer writes to storage; ask the
  // worker for the new state so the dots and tags update without a click.
  // Groq's free plan allows so many words a minute; when Dot has to wait for
  // it, the seconds count down in the chat.
  var waitTimer = null;
  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== "local" || !changes.inboxiq_wait) return;
      var next = changes.inboxiq_wait.newValue;
      state.dotWait = next && next.until ? next.until : 0;
      if (waitTimer) clearInterval(waitTimer);
      waitTimer = state.dotWait ? setInterval(function () {
        if (Date.now() >= state.dotWait) { clearInterval(waitTimer); waitTimer = null; state.dotWait = 0; }
        render();
      }, 1000) : null;
      render();
    });
  } catch (err) {
    // no extension storage: the dots show without the count
  }

  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== "local" || !(changes.inboxiq_agents || changes.inboxiq_dot || changes.inboxiq_todo) || state.busy) return;
      chrome.runtime.sendMessage({ type: "status" }, function (reply) {
        if (chrome.runtime.lastError || !reply || reply.error) return;
        // While Dot is answering, its reply brings the conversation back.
        if (state.dotBusy && changes.inboxiq_dot && !changes.inboxiq_agents) return;
        apply(reply);
        render();
        markDotSeen();
      });
    });
  } catch (err) {
    // no extension storage: the panel refreshes on the next click
  }

  InboxIQ.loadGroups(state, render);
  InboxIQ.loadReplyStyle(state, render);
  InboxIQ.watchProgress(state, render);

  // Ask for whatever the worker already has; it answers signed-out without
  // prompting, so nothing happens until the person clicks Connect Gmail.
  chrome.runtime.sendMessage({ type: "status" }, function (reply) {
    if (!chrome.runtime.lastError && reply) {
      apply(reply);
      render();
      // A scan saved before Message-IDs were read cannot be shown in Gmail's
      // list; read the inbox again once. Sorting results are kept by message.
      var messages = reply.messages || [];
      if (reply.connected) requestCalendar();
      // Opening Gmail reads the inbox again when the last read is old, so
      // today's mail, the summary and the to-do list are about today.
      var old = !reply.scanned_at || Date.now() - reply.scanned_at > FRESH_MS;
      if (reply.connected && (old || (messages.length && !messages.some(function (m) { return m.rfc822_id; })))) {
        send({ type: "scan" });
      } else if (reply.connected && reply.ai_ready && !reply.needs_checked) {
        send({ type: "needs:check" }); // first visit since Needs reply arrived
      } else {
        requestTodo(false);
      }
    }
  });
})(window.InboxIQ);
