try { process.loadEnvFile(); } catch {}
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { db, tx, toBlob, fromBlob, DB_FILE } = require("./db");
const { GoogleGenerativeAIEmbeddings, ChatGoogleGenerativeAI } = require("@langchain/google-genai");

const DOCS_DIR = path.join(__dirname, "docs");
const CHUNK_SIZE = 600;     // characters per chunk
const CHUNK_OVERLAP = 120;  // characters shared between neighbouring chunks
const TOP_K = 5;            // default number of chunks retrieved per question
const EMBED_MODEL = "gemini-embedding-001";
const CHAT_MODEL = "gemini-3.5-flash-lite";

const embeddings = new GoogleGenerativeAIEmbeddings({ model: EMBED_MODEL });
const llm = new ChatGoogleGenerativeAI({ model: CHAT_MODEL });

// 1. Load: read every .txt / .md file in docs/
function loadDocs() {
  return fs
    .readdirSync(DOCS_DIR)
    .filter((f) => /\.(txt|md)$/i.test(f))
    .map((f) => ({ source: f, text: fs.readFileSync(path.join(DOCS_DIR, f), "utf8") }));
}

// 2. Split: fixed-size chunks with overlap, preferring to break at paragraph/sentence ends
function split(text) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK_SIZE, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf(". "));
      if (cut > CHUNK_SIZE * 0.5) end = start + cut + 1;
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= text.length) break;
    start = end - CHUNK_OVERLAP;
  }
  return chunks;
}

// 3. Embed + store: only new or changed files are embedded; results go into the vector database
let vectorCache = null; // all chunk vectors in memory for fast search; cleared whenever the data changes

async function ingest() {
  const files = loadDocs().map((d) => ({ ...d, hash: crypto.createHash("sha256").update(d.text).digest("hex") }));
  const known = new Map(db.prepare("SELECT id, name, hash FROM documents").all().map((r) => [r.name, r]));
  const changed = files.filter((f) => known.get(f.source)?.hash !== f.hash);
  const removed = [...known.keys()].filter((n) => !files.some((f) => f.source === n));

  const pieces = changed.flatMap((f) => split(f.text).map((text, i) => ({ file: f, i, text })));
  const vectors = pieces.length ? await embeddings.embedDocuments(pieces.map((p) => p.text)) : [];

  tx(() => {
    for (const name of removed) db.prepare("DELETE FROM documents WHERE name = ?").run(name);
    for (const f of changed) {
      db.prepare("DELETE FROM documents WHERE name = ?").run(f.source); // chunks go with it (cascade)
      const { lastInsertRowid } = db
        .prepare("INSERT INTO documents (name, hash, chars) VALUES (?, ?, ?)")
        .run(f.source, f.hash, f.text.length);
      pieces.forEach((p, k) => {
        if (p.file !== f) return;
        db.prepare(
          "INSERT INTO chunks (document_id, chunk_index, text, embedding, dims, embed_model) VALUES (?, ?, ?, ?, ?, ?)"
        ).run(lastInsertRowid, p.i, p.text, toBlob(vectors[k]), vectors[k].length, EMBED_MODEL);
      });
    }
  });
  vectorCache = null;
  const stats = getStats();
  console.log(
    `Vector DB updated: ${changed.length} file(s) embedded, ${files.length - changed.length} unchanged, ` +
    `${removed.length} removed. Total ${stats.chunks} chunks from ${stats.docs} file(s).`
  );
  return stats.chunks;
}

function loadVectors() {
  if (!vectorCache) {
    vectorCache = db
      .prepare(
        `SELECT c.id, c.chunk_index AS chunk, c.text, c.embedding, d.name AS source
         FROM chunks c JOIN documents d ON d.id = c.document_id`
      )
      .all()
      .map((r) => ({ id: r.id, chunk: r.chunk, text: r.text, source: r.source, vector: fromBlob(r.embedding) }));
  }
  return vectorCache;
}

// Numbers shown in the architecture view
function getStats() {
  const c = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(dims), 0) AS dims FROM chunks").get();
  const one = (sql) => db.prepare(sql).get().n;
  return {
    docs: one("SELECT COUNT(*) AS n FROM documents"),
    chunks: c.n,
    dims: c.dims,
    conversations: one("SELECT COUNT(*) AS n FROM conversations"),
    messages: one("SELECT COUNT(*) AS n FROM messages"),
    dbFile: path.basename(DB_FILE),
  };
}

// 4. Retrieve: embed the question, return the closest chunks plus timings
// (vectors are stored length-normalised, so the dot product equals cosine similarity)
async function retrieve(question, k = TOP_K) {
  const all = loadVectors();
  if (!all.length) throw new Error("The vector database is empty. Run: node rag.js ingest");
  const t0 = Date.now();
  const raw = await embeddings.embedQuery(question);
  const t1 = Date.now();
  let norm = 0;
  for (const x of raw) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  const q = Float32Array.from(raw, (x) => x / norm);
  const hits = all
    .map((r) => {
      let dot = 0;
      for (let i = 0; i < q.length; i++) dot += q[i] * r.vector[i];
      return { id: r.id, source: r.source, chunk: r.chunk, text: r.text, score: dot };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
  const t2 = Date.now();
  return { hits, timings: { embedMs: t1 - t0, searchMs: t2 - t1 }, stats: getStats() };
}

// 5. Generate: answer using only the retrieved context
const RAG_SYSTEM =
  "You are a careful research assistant. Answer using only the numbered context passages below. " +
  "Read all of the passages, combine information from several when needed, and give a complete, " +
  "well-organised answer. Cite the passages you used like [1] or [2][3]. " +
  "If the passages do not contain the answer, say you don't know instead of guessing.";

function buildContext(hits) {
  return hits.map((h, i) => `[${i + 1}] (${h.source})\n${h.text}`).join("\n\n");
}

async function ask(question) {
  const { hits } = await retrieve(question);
  const res = await llm.invoke([
    ["system", RAG_SYSTEM],
    ["human", `Context:\n${buildContext(hits)}\n\nQuestion: ${question}`],
  ]);
  console.log(`\n${res.content}\n`);
  console.log("Sources:");
  hits.forEach((h, i) => console.log(`  [${i + 1}] ${h.source} (chunk ${h.chunk}, score ${h.score.toFixed(3)})`));
}

async function main() {
  if (!process.env.GOOGLE_API_KEY) throw new Error("GOOGLE_API_KEY is not set (add it to .env).");
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "ingest") return ingest();
  if (cmd === "stats") return console.log(getStats());
  if (cmd === "ask" && rest.length) return ask(rest.join(" "));
  console.log('Usage:\n  node rag.js ingest   (embed new/changed files into the vector database)\n  node rag.js stats\n  node rag.js ask "your question"');
}

const CONFIG = { CHUNK_SIZE, CHUNK_OVERLAP, TOP_K, EMBED_MODEL, CHAT_MODEL };

module.exports = { retrieve, buildContext, getStats, CONFIG, RAG_SYSTEM, ingest, DOCS_DIR };

if (require.main === module) {
  main().catch((err) => { console.error("Error:", err.message); process.exit(1); });
}
