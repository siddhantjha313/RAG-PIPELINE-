try { process.loadEnvFile(); } catch {}
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { ChatGoogleGenerativeAI } = require("@langchain/google-genai");
const rag = require("./rag");
const { db, tx } = require("./db");
const { HumanMessage, AIMessage, SystemMessage } = require("@langchain/core/messages");

if (!process.env.GOOGLE_API_KEY) {
  console.error("GOOGLE_API_KEY is not set (add it to .env).");
  process.exit(1);
}

const PORT = process.env.PORT || 3000;
const model = new ChatGoogleGenerativeAI({ model: "gemini-3.5-flash-lite" });
const SYSTEM = "You are a helpful, concise assistant.";

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) { reject(new Error("Body too large")); req.destroy(); }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

let ingestQueue = Promise.resolve(); // run re-indexing one at a time

function listDocs() {
  return fs.readdirSync(rag.DOCS_DIR).filter((f) => /\.(txt|md)$/i.test(f)).sort();
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

// Save one finished exchange (user question + assistant answer + the chunks used) to the database.
function saveExchange({ conversationId, userText, reply, trace, timing }) {
  return tx(() => {
    let id = conversationId && db.prepare("SELECT id FROM conversations WHERE id = ?").get(conversationId)?.id;
    if (!id) {
      const title = userText.replace(/\s+/g, " ").slice(0, 60);
      id = Number(db.prepare("INSERT INTO conversations (title) VALUES (?)").run(title).lastInsertRowid);
    }
    db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', ?)").run(id, userText);
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO messages (conversation_id, role, content, model, rag, search_query, top_k, prompt_chars,
         approx_tokens, embed_ms, search_ms, first_token_ms, total_ms)
       VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, reply, trace.model, trace.rag ? 1 : 0, trace.query ?? null, trace.topK ?? null, trace.promptChars,
      trace.approxTokens, trace.timings?.embedMs ?? null, trace.timings?.searchMs ?? null,
      timing.firstTokenMs, timing.totalMs
    );
    for (const h of trace.hits || []) {
      db.prepare(
        "INSERT INTO message_sources (message_id, rank, chunk_id, source, chunk_index, score, text) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(lastInsertRowid, h.n, h.id, h.source, h.chunk, h.score, h.text);
    }
    return id;
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/docs") {
    return sendJson(res, 200, { docs: listDocs(), stats: rag.getStats(), config: rag.CONFIG });
  }

  if (req.method === "GET" && req.url === "/conversations") {
    return sendJson(res, 200, {
      conversations: db.prepare("SELECT id, title, created_at FROM conversations ORDER BY id DESC LIMIT 50").all(),
    });
  }

  const convMatch = req.url.match(/^\/conversations\/(\d+)$/);
  if (convMatch && req.method === "GET") {
    const id = Number(convMatch[1]);
    const rows = db.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id").all(id);
    if (!rows.length) return sendJson(res, 404, { error: "Conversation not found" });
    const sources = db.prepare("SELECT rank AS n, source, chunk_index AS chunk, score, text FROM message_sources WHERE message_id = ? ORDER BY rank");
    return sendJson(res, 200, {
      id,
      messages: rows.map((m) => ({ role: m.role, content: m.content, sources: m.role === "assistant" ? sources.all(m.id) : [] })),
    });
  }
  if (convMatch && req.method === "DELETE") {
    db.prepare("DELETE FROM conversations WHERE id = ?").run(Number(convMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && req.url === "/upload") {
    try {
      const { name, content } = JSON.parse(await readBody(req));
      const safe = path.basename(String(name || "")).replace(/[^\w.\- ]/g, "_");
      if (!/\.(txt|md)$/i.test(safe)) throw new Error("Only .txt and .md files are supported.");
      if (typeof content !== "string" || !content.trim()) throw new Error("The file is empty.");
      fs.writeFileSync(path.join(rag.DOCS_DIR, safe), content);
      const run = ingestQueue.then(() => rag.ingest());
      ingestQueue = run.catch(() => {});
      const chunks = await run;
      return sendJson(res, 200, { name: safe, chunks, docs: listDocs(), stats: rag.getStats() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // ---- Front end: the new UI lives in ui/ (markup, styles and scripts are separate files) ----
  if (req.method === "GET") {
    const urlPath = req.url.split("?")[0];
    const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
    const serve = (file, extraHeaders = {}) => {
      const type = types[path.extname(file)];
      if (!type || !fs.existsSync(file)) { res.writeHead(404); return res.end("Not found"); }
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache", ...extraHeaders });
      fs.createReadStream(file).pipe(res);
    };
    if (urlPath === "/" || urlPath === "/index.html") {
      // Strict CSP: only our own files can run, which is a second line of defence against XSS.
      return serve(path.join(__dirname, "ui", "index.html"), {
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'",
        "X-Content-Type-Options": "nosniff",
      });
    }
    if (urlPath.startsWith("/ui/")) return serve(path.join(__dirname, "ui", path.basename(urlPath)));
    if (urlPath === "/classic") return serve(path.join(__dirname, "public", "index.html")); // previous UI with the Architecture panel
  }

  // /chat streams: line 1 = JSON trace of the retrieval step, then the answer text,
  // then "\u0001" + JSON with generation timings.
  if (req.method === "POST" && req.url === "/chat") {
    try {
      const { messages, useRag, topK, conversationId } = JSON.parse(await readBody(req));
      if (!Array.isArray(messages) || !messages.length) throw new Error("messages required");
      const tStart = Date.now();
      let system = SYSTEM;
      let trace = { rag: false };
      if (useRag) {
        const userMsgs = messages.filter((m) => m.role === "user").map((m) => String(m.content));
        const question = userMsgs[userMsgs.length - 1];
        // Short follow-ups ("and its height?") carry little meaning alone, so add the previous question.
        const query = question.length < 40 && userMsgs.length > 1
          ? `${userMsgs[userMsgs.length - 2]} ${question}` : question;
        const k = Math.min(Math.max(parseInt(topK, 10) || rag.CONFIG.TOP_K, 1), 12);
        const { hits, timings, stats } = await rag.retrieve(query, k);
        const context = rag.buildContext(hits);
        system = `${rag.RAG_SYSTEM}\n\nContext:\n${context}`;
        trace = {
          rag: true, question, query, topK: k, stats, timings,
          contextChars: context.length,
          hits: hits.map((h, i) => ({ n: i + 1, id: h.id, source: h.source, chunk: h.chunk, score: +h.score.toFixed(3), text: h.text })),
          systemPrompt: system,
        };
      }
      trace.historyMsgs = messages.length;
      trace.promptChars = system.length + messages.reduce((n, m) => n + String(m.content).length, 0);
      trace.approxTokens = Math.round(trace.promptChars / 4);
      trace.model = rag.CONFIG.CHAT_MODEL;

      const history = [
        new SystemMessage(system),
        ...messages.map((m) =>
          m.role === "user" ? new HumanMessage(String(m.content)) : new AIMessage(String(m.content))
        ),
      ];
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
      res.write(JSON.stringify(trace) + "\n");
      let firstTokenMs = null;
      let reply = "";
      for await (const chunk of await model.stream(history)) {
        if (typeof chunk.content === "string" && chunk.content) {
          if (firstTokenMs === null) firstTokenMs = Date.now() - tStart;
          res.write(chunk.content);
          reply += chunk.content;
        }
      }
      const timing = { firstTokenMs, totalMs: Date.now() - tStart };
      const savedId = saveExchange({
        conversationId, userText: String(messages[messages.length - 1].content), reply, trace, timing,
      });
      res.write("\u0001" + JSON.stringify({ ...timing, conversationId: savedId }));
      return res.end();
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      return res.end(`Error: ${err.message}`);
    }
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, "127.0.0.1", () => console.log(`Chat UI running at http://localhost:${PORT}`));
