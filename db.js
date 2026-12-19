// SQLite-backed vector database (node:sqlite is built into Node, no extra package).
// One file holds everything: documents, chunk text + embedding vectors,
// and the LLM side: conversations, messages, and which chunks backed each answer.
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const DB_FILE = process.env.VECTOR_DB || path.join(__dirname, "vectors.db");
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  -- RAG data -------------------------------------------------------------
  CREATE TABLE IF NOT EXISTS documents (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    hash        TEXT NOT NULL,            -- sha256 of the file, to skip unchanged files
    chars       INTEGER NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS chunks (
    id           INTEGER PRIMARY KEY,
    document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    chunk_index  INTEGER NOT NULL,
    text         TEXT NOT NULL,
    embedding    BLOB NOT NULL,           -- Float32 vector, length-normalised
    dims         INTEGER NOT NULL,
    embed_model  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(document_id);

  -- LLM data -------------------------------------------------------------
  CREATE TABLE IF NOT EXISTS conversations (
    id          INTEGER PRIMARY KEY,
    title       TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS messages (
    id               INTEGER PRIMARY KEY,
    conversation_id  INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role             TEXT NOT NULL CHECK (role IN ('user','assistant')),
    content          TEXT NOT NULL,
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    -- below: filled on assistant messages
    model            TEXT,
    rag              INTEGER,             -- 1 if documents were used
    search_query     TEXT,
    top_k            INTEGER,
    prompt_chars     INTEGER,
    approx_tokens    INTEGER,
    embed_ms         INTEGER,
    search_ms        INTEGER,
    first_token_ms   INTEGER,
    total_ms         INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
  CREATE TABLE IF NOT EXISTS message_sources (
    id           INTEGER PRIMARY KEY,
    message_id   INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    rank         INTEGER NOT NULL,
    chunk_id     INTEGER REFERENCES chunks(id) ON DELETE SET NULL,
    source       TEXT NOT NULL,           -- snapshot, so history survives document deletion
    chunk_index  INTEGER NOT NULL,
    score        REAL NOT NULL,
    text         TEXT NOT NULL
  );
`);

function tx(fn) {
  db.exec("BEGIN");
  try { const r = fn(); db.exec("COMMIT"); return r; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}

// ---- vector helpers ----
function toBlob(vec) {
  let norm = 0;
  for (const x of vec) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Buffer.from(Float32Array.from(vec, (x) => x / norm).buffer);
}
function fromBlob(buf) {
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

module.exports = { db, tx, toBlob, fromBlob, DB_FILE };
