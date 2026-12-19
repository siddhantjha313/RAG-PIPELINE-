/*
 * Sid's Agent: chat UI logic.
 *
 * This file only talks to the existing backend endpoints, it does not change them:
 *   POST /chat    stream: line 1 = JSON trace, then the answer text, then "\u0001" + JSON timings
 *   GET  /docs    document list and index stats
 *   POST /upload  add a .txt / .md document
 *
 * CUSTOMISE the name, tagline and suggested prompts in CONFIG below.
 */
(function () {
  "use strict";

  var CONFIG = {
    agentName: "Sid's Agent",
    userName: "You",
    tagline: "Ask anything about your documents. Every answer comes with sources you can check.",
    suggestions: [
      { title: "Pricing", prompt: "What are the CRM plans and their prices?" },
      { title: "WhatsApp", prompt: "Which WhatsApp plan includes the AI chatbot?" },
      { title: "Compare", prompt: "Compare the Growth and Scale CRM plans in a table." },
      { title: "Bundles", prompt: "What is the cheapest bundle for a team of 5 users?" }
    ],
    storageKey: "sidsagent.chat.v1",
    settingsKey: "sidsagent.settings.v1",
    themeKey: "sidsagent.theme",
    maxStoredMessages: 200,
    healthIntervalMs: 20000
  };

  /* ------------------------------ tiny helpers ------------------------------ */
  var $ = function (id) { return document.getElementById(id); };
  var reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var SVGNS = "http://www.w3.org/2000/svg";

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function icon(name) {
    var svg = document.createElementNS(SVGNS, "svg");
    svg.setAttribute("class", "ic");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var use = document.createElementNS(SVGNS, "use");
    use.setAttribute("href", "#i-" + name);
    svg.appendChild(use);
    return svg;
  }
  var uid = function () { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); };
  function fmtTime(ts) { return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }

  /* --------------------------------- state ---------------------------------- */
  var state = {
    messages: [],            // { id, role, content, ts, status, sources, timing, error }
    conversationId: null,    // lets the server keep saving this chat in its database
    loading: false,
    abort: null,
    stick: true,             // keep auto-scrolling while the user is at the bottom
    settings: { useRag: true, topK: 5 }
  };
  var refs = {};             // message id -> { row, bubble, md }

  var dom = {
    scroller: $("scroller"), log: $("log"), welcome: $("welcome"), input: $("input"), form: $("form"),
    send: $("sendBtn"), toBottom: $("toBottom"), toast: $("toast"), announcer: $("announcer"),
    status: $("status"), statusText: $("statusText"), settings: $("settings"), settingsBtn: $("settingsBtn"),
    themeBtn: $("themeBtn"), fileInput: $("fileInput"),
    ragToggle: $("ragToggle"), topK: $("topK"), docList: $("docList"), docStats: $("docStats")
  };

  /* ------------------------------- persistence ------------------------------ */
  function safeGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function safeSet(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* storage full or blocked */ } }

  function saveChat() {
    var keep = state.messages
      .filter(function (m) { return m.status === "done" || m.status === "error"; })
      .slice(-CONFIG.maxStoredMessages)
      .map(function (m) {
        return { id: m.id, role: m.role, content: m.content, ts: m.ts, status: m.status, sources: m.sources || [], timing: m.timing || null, error: m.error || null };
      });
    safeSet(CONFIG.storageKey, JSON.stringify({ conversationId: state.conversationId, messages: keep }));
  }

  function loadChat() {
    var raw = safeGet(CONFIG.storageKey);
    if (!raw) return;
    try {
      var data = JSON.parse(raw);
      if (!data || !Array.isArray(data.messages)) return;
      state.conversationId = Number.isInteger(data.conversationId) ? data.conversationId : null;
      state.messages = data.messages
        .filter(function (m) { return m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string"; })
        .map(function (m) {
          return {
            id: String(m.id || uid()), role: m.role, content: m.content, ts: Number(m.ts) || Date.now(),
            status: m.status === "error" ? "error" : "done",
            sources: Array.isArray(m.sources) ? m.sources.map(cleanSource).filter(Boolean) : [],
            timing: m.timing && typeof m.timing === "object" ? m.timing : null,
            error: typeof m.error === "string" ? m.error : null
          };
        });
    } catch (e) { state.messages = []; }
  }

  function cleanSource(s) {
    if (!s || typeof s.text !== "string") return null;
    return { n: Number(s.n) || 0, source: String(s.source || "document"), chunk: Number(s.chunk) || 0, score: Number(s.score) || 0, text: s.text };
  }

  function loadSettings() {
    try {
      var s = JSON.parse(safeGet(CONFIG.settingsKey) || "{}");
      if (typeof s.useRag === "boolean") state.settings.useRag = s.useRag;
      if ([3, 5, 8, 12].indexOf(Number(s.topK)) >= 0) state.settings.topK = Number(s.topK);
    } catch (e) { /* ignore corrupt settings */ }
    dom.ragToggle.checked = state.settings.useRag;
    dom.topK.value = String(state.settings.topK);
  }

  /* ---------------------------------- theme --------------------------------- */
  // The switch is "checked" when the theme is dark. Initial theme is set by theme-init.js
  // (saved choice, else the system preference).
  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    dom.themeBtn.setAttribute("aria-checked", String(theme === "dark"));
  }
  var animTimer;
  function setTheme(theme, remember) {
    if (!reduceMotion) {
      document.documentElement.classList.add("theme-anim");        // enables the 300ms colour fade
      clearTimeout(animTimer);
      animTimer = setTimeout(function () { document.documentElement.classList.remove("theme-anim"); }, 400);
    }
    if (remember) safeSet(CONFIG.themeKey, theme);
    applyTheme(theme);
  }
  dom.themeBtn.addEventListener("click", function () {
    setTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark", true);
  });
  // Until the user makes a choice, follow the system setting live.
  if (window.matchMedia) {
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    var onSystemChange = function (e) { if (!safeGet(CONFIG.themeKey)) setTheme(e.matches ? "dark" : "light", false); };
    if (mq.addEventListener) mq.addEventListener("change", onSystemChange); else if (mq.addListener) mq.addListener(onSystemChange);
  }

  /* ------------------------------- notifications ---------------------------- */
  var toastTimer;
  function toast(text) {
    dom.toast.textContent = text;
    dom.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { dom.toast.classList.remove("show"); }, 2600);
  }
  function announce(text) { dom.announcer.textContent = ""; setTimeout(function () { dom.announcer.textContent = text; }, 50); }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var t = el("textarea"); t.value = text; t.setAttribute("readonly", "");
      document.body.appendChild(t); t.select();
      try { document.execCommand("copy") ? resolve() : reject(); } catch (e) { reject(e); }
      document.body.removeChild(t);
    });
  }

  /* -------------------------------- scrolling ------------------------------- */
  function nearBottom() { var s = dom.scroller; return s.scrollHeight - s.scrollTop - s.clientHeight < 120; }
  function scrollToBottom(force) {
    if (!force && !state.stick) return;
    dom.scroller.scrollTo({ top: dom.scroller.scrollHeight, behavior: reduceMotion || !force ? "auto" : "smooth" });
  }
  dom.scroller.addEventListener("scroll", function () {
    state.stick = nearBottom();
    dom.toBottom.hidden = state.stick;
  }, { passive: true });
  dom.toBottom.addEventListener("click", function () { state.stick = true; scrollToBottom(true); });

  /* ------------------------------ message rendering ------------------------- */
  function isAgent(m) { return m.role === "assistant"; }

  function buildRow(msg) {
    var agent = isAgent(msg);
    var row = el("article", "msg " + (agent ? "msg-agent" : "msg-user"));
    row.dataset.id = msg.id;

    var badge = el("span", "badge " + (agent ? "badge-agent" : "badge-user"));
    badge.setAttribute("aria-hidden", "true");
    if (agent) badge.appendChild(icon("sparkle")); else badge.textContent = "Y";

    var body = el("div", "msg-body");
    var meta = el("div", "msg-meta");
    meta.appendChild(el("strong", null, agent ? CONFIG.agentName : CONFIG.userName));
    var time = el("time", null, fmtTime(msg.ts));
    time.dateTime = new Date(msg.ts).toISOString();
    time.title = new Date(msg.ts).toLocaleString();
    meta.appendChild(time);

    var bubble = el("div", "bubble");
    body.appendChild(meta);
    body.appendChild(bubble);

    var r = { row: row, bubble: bubble, body: body, md: null };
    refs[msg.id] = r;
    row.appendChild(badge);
    row.appendChild(body);
    fillMessage(msg);
    return row;
  }

  // (Re)build everything inside a message except its avatar and name line.
  function fillMessage(msg) {
    var r = refs[msg.id];
    if (!r) return;
    r.bubble.replaceChildren();
    r.md = null;
    // remove anything previously added after the bubble (actions, sources)
    while (r.bubble.nextSibling) r.body.removeChild(r.bubble.nextSibling);
    r.bubble.removeAttribute("aria-busy");

    if (!isAgent(msg)) { r.bubble.textContent = msg.content; return; }

    if (msg.status === "pending") {
      r.bubble.setAttribute("aria-busy", "true");
      var typing = el("div", "typing");
      var dots = el("span", "dots");
      dots.setAttribute("aria-hidden", "true");
      dots.append(el("i"), el("i"), el("i"));
      typing.append(dots, el("span", null, CONFIG.agentName + " is thinking..."));
      r.bubble.appendChild(typing);
      return;
    }
    if (msg.status === "streaming") r.bubble.setAttribute("aria-busy", "true");

    if (msg.content) {
      r.md = el("div", "md");
      r.md.innerHTML = window.Md.render(msg.content);   // Md escapes all text first (see markdown.js)
      r.bubble.appendChild(r.md);
    }

    if (msg.status === "error") {
      var card = el("div", "error-card");
      card.setAttribute("role", "alert");
      var p = el("p");
      p.appendChild(icon("alert"));
      p.appendChild(el("span", null, msg.error || "Something went wrong."));
      var retry = el("button", "btn", "Retry");
      retry.type = "button";
      retry.dataset.action = "retry";
      card.append(p, retry);
      r.bubble.appendChild(card);
      if (!msg.content) return;
    }
    if (msg.status === "done" || msg.status === "error") {
      if (msg.content) r.body.appendChild(buildActions(msg));
      if (msg.sources && msg.sources.length) r.body.appendChild(buildSources(msg));
    }
  }

  function buildActions(msg) {
    var box = el("div", "msg-actions");
    var copy = el("button", "act");
    copy.type = "button"; copy.dataset.action = "copy";
    copy.setAttribute("aria-label", "Copy reply");
    copy.append(icon("copy"), el("span", null, "Copy"));
    var regen = el("button", "act act-regen");
    regen.type = "button"; regen.dataset.action = "regen";
    regen.setAttribute("aria-label", "Regenerate reply");
    regen.append(icon("refresh"), el("span", null, "Regenerate"));
    box.append(copy, regen);
    return box;
  }

  function buildSources(msg) {
    var id = "src-" + msg.id;
    var wrap = el("div", "sources");
    var toggle = el("button", "sources-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-controls", id);
    var chev = icon("chevron"); chev.classList.add("chev");
    toggle.append(icon("file"), el("span", null, "Sources"), el("span", "count", String(msg.sources.length)), chev);

    var panel = el("div", "sources-panel");
    panel.id = id; panel.hidden = true;
    var chips = el("div", "chips");
    var excerpt = el("div", "excerpt"); excerpt.hidden = true; excerpt.id = id + "-text";

    msg.sources.forEach(function (s, idx) {
      var chip = el("button", "chip");
      chip.type = "button";
      chip.setAttribute("aria-expanded", "false");
      chip.setAttribute("aria-controls", excerpt.id);
      chip.dataset.idx = String(idx);
      chip.append(el("span", "chip-n", String(s.n || idx + 1)), el("span", "chip-name", s.source), el("span", "chip-score", s.score.toFixed(2)));
      chips.appendChild(chip);
    });
    panel.append(chips, excerpt);
    if (msg.timing && msg.timing.totalMs) {
      panel.appendChild(el("div", "sources-foot", msg.sources.length + " passages retrieved · answered in " + (msg.timing.totalMs / 1000).toFixed(1) + "s"));
    }
    wrap.append(toggle, panel);
    return wrap;
  }

  function markLast() {
    var rows = dom.log.querySelectorAll(".msg-agent");
    rows.forEach(function (r) { r.classList.remove("is-last"); });
    var last = state.messages[state.messages.length - 1];
    if (last && isAgent(last) && refs[last.id] && !state.loading) refs[last.id].row.classList.add("is-last");
  }

  function appendRow(msg) {
    var row = buildRow(msg);
    dom.log.appendChild(row);
    return row;
  }
  function showWelcome(show) { dom.welcome.hidden = !show; }

  function renderAll() {
    dom.log.replaceChildren();
    refs = {};
    state.messages.forEach(appendRow);
    showWelcome(state.messages.length === 0);
    markLast();
    scrollToBottom(true);
  }

  // Streaming: re-render only the markdown body, at most once per animation frame.
  var frame = 0;
  function scheduleStreamRender(msg) {
    if (frame) return;
    frame = requestAnimationFrame(function () {
      frame = 0;
      var r = refs[msg.id];
      if (!r) return;
      if (!r.md) { r.bubble.replaceChildren(); r.md = el("div", "md"); r.bubble.appendChild(r.md); r.bubble.setAttribute("aria-busy", "true"); }
      r.md.innerHTML = window.Md.render(msg.content);
      scrollToBottom(false);
    });
  }

  /* ------------------------------- sending flow ----------------------------- */
  function setLoading(on) {
    state.loading = on;
    updateSendState();
    dom.input.setAttribute("aria-busy", on ? "true" : "false");
    markLast();
  }
  function updateSendState() { dom.send.disabled = state.loading || dom.input.value.trim().length === 0; }

  // Messages sent to the server: finished messages only; back-to-back user turns are merged.
  function buildHistory(exclude) {
    var out = [];
    state.messages.forEach(function (m) {
      if (m === exclude || m.status !== "done" || !m.content) return;
      var last = out[out.length - 1];
      if (last && last.role === m.role) last.content += "\n\n" + m.content;
      else out.push({ role: m.role, content: m.content });
    });
    return out;
  }

  function dropTrailingError() {
    var last = state.messages[state.messages.length - 1];
    if (last && isAgent(last) && last.status === "error") {
      state.messages.pop();
      if (refs[last.id]) { refs[last.id].row.remove(); delete refs[last.id]; }
    }
  }

  function send(text) {
    text = (text || "").trim();
    if (!text || state.loading) return;
    dropTrailingError();
    var userMsg = { id: uid(), role: "user", content: text, ts: Date.now(), status: "done" };
    state.messages.push(userMsg);
    showWelcome(false);
    appendRow(userMsg);
    saveChat();
    state.stick = true;
    generate();
  }

  function fail(msg, text) {
    msg.status = "error";
    msg.error = text;
    fillMessage(msg);
    setLoading(false);
    saveChat();
    announce(CONFIG.agentName + " could not reply. " + text);
  }

  async function generate() {
    var msg = { id: uid(), role: "assistant", content: "", ts: Date.now(), status: "pending", sources: [], timing: null, error: null };
    state.messages.push(msg);
    appendRow(msg);
    setLoading(true);
    scrollToBottom(true);
    announce(CONFIG.agentName + " is thinking");

    var controller = new AbortController();
    state.abort = controller;
    var res;
    try {
      res = await fetch("/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          messages: buildHistory(msg),
          useRag: state.settings.useRag,
          topK: state.settings.topK,
          conversationId: state.conversationId
        })
      });
    } catch (e) {
      if (e.name === "AbortError") return;
      return fail(msg, "Can't reach the server. Make sure it is running (node server.js), then retry.");
    }
    if (!res.ok) {
      var detail = await res.text().catch(function () { return ""; });
      return fail(msg, detail.replace(/^Error:\s*/, "") || "The server returned an error (" + res.status + ").");
    }

    try {
      var reader = res.body.getReader(), decoder = new TextDecoder();
      var buf = "", trace = null, timing = null, reply = "";
      for (;;) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });

        if (!trace) {                                   // first line: retrieval trace
          var nl = buf.indexOf("\n");
          if (nl < 0) continue;
          trace = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (trace.rag && Array.isArray(trace.hits)) msg.sources = trace.hits.map(cleanSource).filter(Boolean);
        }
        var cut = buf.indexOf("\u0001");                // trailer: timings + conversation id
        if (cut >= 0) { timing = JSON.parse(buf.slice(cut + 1)); reply = buf.slice(0, cut); }
        else reply = buf;

        if (reply) {
          if (msg.status === "pending") { msg.status = "streaming"; }
          msg.content = reply;
          scheduleStreamRender(msg);
        }
      }
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      if (timing) {
        msg.timing = timing;
        if (Number.isInteger(timing.conversationId)) state.conversationId = timing.conversationId;
      }
      if (!reply.trim()) return fail(msg, "The agent returned an empty response. Please try again.");
      if (/^Error:/.test(reply)) { msg.content = ""; return fail(msg, reply.replace(/^Error:\s*/, "")); }

      msg.content = reply;
      msg.status = "done";
      fillMessage(msg);
      setLoading(false);
      saveChat();
      announce(CONFIG.agentName + " replied: " + reply.slice(0, 600));
      scrollToBottom(false);
      loadDocs(true);
      dom.input.focus();
    } catch (e) {
      if (e.name === "AbortError") return;
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      fail(msg, "The connection was interrupted while the reply was streaming. Please retry.");
    }
  }

  function regenerate() {
    if (state.loading) return;
    var last = state.messages[state.messages.length - 1];
    if (!last || !isAgent(last)) return;
    state.messages.pop();
    if (refs[last.id]) { refs[last.id].row.remove(); delete refs[last.id]; }
    state.stick = true;
    generate();
  }

  function newChat() {
    if (state.abort) state.abort.abort();
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    state.messages = [];
    state.conversationId = null;
    setLoading(false);
    saveChat();
    renderAll();
    dom.input.value = "";
    autoGrow();
    updateSendState();
    dom.input.focus();
  }

  /* ------------------------------ event wiring ------------------------------ */
  // Copy / retry / regenerate / code-copy / source chips: one delegated listener on the log.
  dom.log.addEventListener("click", function (e) {
    var t = e.target;
    var codeBtn = t.closest("[data-copy-code]");
    if (codeBtn) {
      var code = codeBtn.closest(".code").querySelector("pre code").textContent;
      copyText(code).then(function () {
        codeBtn.textContent = "Copied";
        setTimeout(function () { codeBtn.textContent = "Copy"; }, 1500);
      }).catch(function () { toast("Couldn't copy to the clipboard"); });
      return;
    }
    var actBtn = t.closest("[data-action]");
    if (actBtn) {
      var action = actBtn.dataset.action;
      if (action === "retry" || action === "regen") return regenerate();
      if (action === "copy") {
        var id = actBtn.closest(".msg").dataset.id;
        var m = state.messages.find(function (x) { return x.id === id; });
        if (m) copyText(m.content).then(function () { toast("Reply copied"); }).catch(function () { toast("Couldn't copy to the clipboard"); });
      }
      return;
    }
    var toggle = t.closest(".sources-toggle");
    if (toggle) {
      var open = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", String(!open));
      document.getElementById(toggle.getAttribute("aria-controls")).hidden = open;
      return;
    }
    var chip = t.closest(".chip");
    if (chip) {
      var msgId = chip.closest(".msg").dataset.id;
      var msg = state.messages.find(function (x) { return x.id === msgId; });
      var src = msg && msg.sources[Number(chip.dataset.idx)];
      var box = document.getElementById(chip.getAttribute("aria-controls"));
      var wasOpen = chip.getAttribute("aria-expanded") === "true";
      chip.closest(".chips").querySelectorAll(".chip").forEach(function (c) { c.setAttribute("aria-expanded", "false"); });
      if (wasOpen || !src) { box.hidden = true; return; }
      chip.setAttribute("aria-expanded", "true");
      box.replaceChildren(el("b", null, "[" + (src.n || "") + "] " + src.source + " · chunk " + src.chunk), document.createTextNode(src.text));
      box.hidden = false;
    }
  });

  function autoGrow() {
    dom.input.style.height = "auto";
    dom.input.style.height = Math.min(dom.input.scrollHeight, 200) + "px";
  }
  dom.input.addEventListener("input", function () { autoGrow(); updateSendState(); });
  dom.input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!dom.send.disabled) dom.form.requestSubmit();
    }
  });
  dom.form.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = dom.input.value;
    if (!text.trim() || state.loading) return;
    dom.input.value = "";
    autoGrow();
    updateSendState();
    send(text);
  });
  $("newChatBtn").addEventListener("click", newChat);

  // Welcome-screen suggestions
  function buildSuggestions() {
    var box = $("suggestions");
    CONFIG.suggestions.forEach(function (s) {
      var b = el("button", "suggestion");
      b.type = "button"; b.setAttribute("role", "listitem");
      b.append(el("strong", null, s.title), el("span", null, s.prompt));
      b.addEventListener("click", function () { send(s.prompt); });
      box.appendChild(b);
    });
  }

  /* ---------------------------- settings and documents ---------------------- */
  function setSettingsOpen(open) {
    dom.settings.hidden = !open;
    dom.settingsBtn.setAttribute("aria-expanded", String(open));
    if (open) { loadDocs(true); dom.ragToggle.focus(); }
  }
  dom.settingsBtn.addEventListener("click", function () { setSettingsOpen(dom.settings.hidden); });
  document.addEventListener("click", function (e) {
    if (!dom.settings.hidden && !dom.settings.contains(e.target) && !dom.settingsBtn.contains(e.target)) setSettingsOpen(false);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !dom.settings.hidden) { setSettingsOpen(false); dom.settingsBtn.focus(); }
  });
  function persistSettings() {
    state.settings.useRag = dom.ragToggle.checked;
    state.settings.topK = Number(dom.topK.value);
    safeSet(CONFIG.settingsKey, JSON.stringify(state.settings));
  }
  dom.ragToggle.addEventListener("change", persistSettings);
  dom.topK.addEventListener("change", persistSettings);

  function loadDocs(quiet) {
    return fetch("/docs").then(function (r) { if (!r.ok) throw new Error(); return r.json(); }).then(function (d) {
      dom.docList.replaceChildren();
      (d.docs || []).forEach(function (name) {
        var li = el("li"); li.append(icon("file"), el("span", null, name)); dom.docList.appendChild(li);
      });
      if (!(d.docs || []).length) dom.docList.appendChild(el("li", null, "No documents yet"));
      dom.docStats.textContent = d.stats ? d.stats.chunks + " chunks" : "";
      return d;
    }).catch(function () { if (!quiet) toast("Couldn't load documents"); });
  }

  function pickFile() { dom.fileInput.click(); }
  $("uploadBtn").addEventListener("click", pickFile);
  $("attachBtn").addEventListener("click", pickFile);
  dom.fileInput.addEventListener("change", async function () {
    var file = dom.fileInput.files[0];
    dom.fileInput.value = "";
    if (!file) return;
    if (!/\.(txt|md)$/i.test(file.name)) return toast("Only .txt and .md files are supported");
    toast("Uploading and indexing " + file.name + "...");
    try {
      var content = await file.text();
      var res = await fetch("/upload", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: file.name, content: content }) });
      var data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      toast("Indexed " + data.name + " (" + data.chunks + " chunks total)");
      loadDocs(true);
    } catch (e) {
      toast("Upload failed: " + e.message);
    }
  });

  /* ------------------------------ server status ----------------------------- */
  function checkHealth() {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, 4000);
    fetch("/docs", { signal: ctl.signal, cache: "no-store" })
      .then(function (r) { setOnline(r.ok); })
      .catch(function () { setOnline(false); })
      .finally(function () { clearTimeout(timer); });
  }
  function setOnline(ok) {
    dom.status.dataset.state = ok ? "online" : "offline";
    dom.statusText.textContent = ok ? "Online" : "Offline";
  }

  /* ----------------------------------- boot --------------------------------- */
  function boot() {
    document.title = CONFIG.agentName + " | RAG Assistant";
    $("brandName").textContent = CONFIG.agentName;
    $("welcomeTitle").textContent = "Hi, I'm " + CONFIG.agentName;
    $("tagline").textContent = CONFIG.tagline;
    dom.input.placeholder = "Ask " + CONFIG.agentName + " anything...";

    applyTheme(document.documentElement.getAttribute("data-theme") || "dark");
    loadSettings();
    buildSuggestions();
    loadChat();

    // A saved chat that ends on a user message means the reply never finished (page closed or refreshed).
    var last = state.messages[state.messages.length - 1];
    if (last && last.role === "user") {
      state.messages.push({ id: uid(), role: "assistant", content: "", ts: Date.now(), status: "error",
        error: "This reply was interrupted. Press Retry to generate it again.", sources: [], timing: null });
    }
    renderAll();
    updateSendState();
    checkHealth();
    setInterval(checkHealth, CONFIG.healthIntervalMs);
    loadDocs(true);
    dom.input.focus();
  }
  boot();
})();
