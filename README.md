# LLM Integration: Gemini + LangChain + RAG

A small Node.js project that connects Google Gemini to LangChain and adds a
retrieval-augmented generation (RAG) pipeline on top of it. It has a command-line chat,
a web chat UI, document upload, a live architecture view, and a SQLite vector database
that stores both your documents and your chat history.

## Features

- **Gemini through LangChain**: connection test, terminal chat and web chat.
- **RAG pipeline**: load, split, embed, store, retrieve, then generate an answer with citations.
- **Web UI** with streaming replies, document upload, a "use my documents" switch and a
  setting for how many chunks to send to the model.
- **Architecture panel**: shows each pipeline step with timings, the retrieved chunks with
  similarity scores, and the exact prompt sent to Gemini.
- **SQLite vector database** (`vectors.db`): document chunks and embeddings, plus saved chats
  and the sources behind every answer. Reopen old chats from the **Past chats** menu.
- **Incremental indexing**: only new or changed files are embedded.

## Requirements

- Node.js 22.13 or newer (developed on v26). The database uses the built-in `node:sqlite`
  module, so there is no database server or native package to install.
- A Google Gemini API key. Get a free one at https://aistudio.google.com/apikey.

## Setup

```bash
npm install
```

Create a `.env` file in the project folder:

```
GOOGLE_API_KEY=your-gemini-key
```

The scripts load `.env` themselves. `.env` and `vectors.db*` are listed in `.gitignore`, so
your key and your chats are not committed.

## Usage

| Command | What it does |
|---|---|
| `node gemini.js` | Sends one test message to Gemini and prints `successfully connected`. |
| `node chat.js` | Chat with Gemini in the terminal (type `exit` to quit). |
| `node server.js` | Starts the web UI at http://localhost:3000 (set `PORT` to change the port). |
| `node rag.js ingest` | Embeds new or changed files from `docs/` into the database. |
| `node rag.js ask "question"` | Answers a question from your documents in the terminal. |
| `node rag.js stats` | Prints document, chunk, chat and message counts. |

### Web UI

1. Run `node server.js` and open http://localhost:3000.
2. Click **Upload document** to add a `.txt` or `.md` file. It is saved to `docs/` and indexed.
3. Keep **Use my documents** ticked to answer from your files. Untick it for a normal chat.
4. Use **Context chunks** (3, 5, 8 or 12) to control how much document text Gemini receives.
5. Click **Architecture** to see how the last question moved through the pipeline.
6. Every chat is saved automatically. Use **Past chats** to reopen one, **New chat** to start over.

## How the RAG pipeline works

Indexing (when you upload or run `ingest`):

1. **Load**: read every `.txt` and `.md` file in `docs/`.
2. **Split**: cut each file into chunks of about 600 characters with 120 characters of overlap,
   preferring to break at paragraph or sentence ends.
3. **Embed**: turn each chunk into a vector with `gemini-embedding-001` (3072 numbers).
4. **Store**: save the chunk text and its vector in `vectors.db`.

Answering (every question):

1. **Embed** the question. For short follow-ups, the previous question is added so the
   search still has context.
2. **Retrieve** the closest chunks by cosine similarity (default top 5).
3. **Build the prompt**: instructions, the numbered chunks, and the chat history.
4. **Generate** the answer with `gemini-3.5-flash-lite`, streamed to the browser, with
   citations like `[1]`. If the documents don't contain the answer, the model says so.

## Project structure

```
.
├── server.js        Web server: chat streaming, upload, chat history endpoints
├── rag.js           RAG pipeline (split, embed, store, retrieve) and command-line tool
├── db.js            SQLite schema and vector helpers
├── chat.js          Terminal chat with Gemini
├── gemini.js        Gemini connection test
├── public/
│   └── index.html   Web UI (chat, upload, architecture panel)
├── docs/            Your documents (.txt, .md)
├── vectors.db       SQLite database (created automatically)
├── .env             Your API key (not committed)
└── package.json
```

## Database

`vectors.db` is one SQLite file with two groups of tables.

RAG data:
- `documents`: file name, content hash and size.
- `chunks`: chunk text and its embedding vector, linked to a document.

LLM data:
- `conversations`: one row per chat.
- `messages`: user and assistant messages. Assistant rows also store the model, search
  query, number of chunks, prompt size, and timings.
- `message_sources`: the chunks (text and score) behind each answer. The text is copied, so
  old chats still show their sources after a document is deleted.

You can inspect the file with any SQLite viewer.

## Configuration

Settings live at the top of [rag.js](rag.js):

| Setting | Default | Meaning |
|---|---|---|
| `CHUNK_SIZE` | 600 | Characters per chunk |
| `CHUNK_OVERLAP` | 120 | Characters shared between neighbouring chunks |
| `TOP_K` | 5 | Default number of chunks retrieved |
| `EMBED_MODEL` | `gemini-embedding-001` | Embedding model |
| `CHAT_MODEL` | `gemini-3.5-flash-lite` | Answer model (also set in `server.js`, `chat.js` and `gemini.js`) |

If you change the chunk settings or the embedding model, re-embed everything: delete
`vectors.db*` and run `node rag.js ingest`.

Environment variables: `GOOGLE_API_KEY` (required), `PORT` (default 3000), `VECTOR_DB`
(path to a different database file).

## Limits and notes

- Only `.txt` and `.md` files are supported. PDFs need to be converted to text first.
- Search compares vectors in memory, which suits thousands of chunks. For much larger
  collections, use a dedicated vector database.
- The server listens on `127.0.0.1` only and has no login, so it is meant for local use.
- Model names change over time. If Gemini returns a "model no longer available" error, update
  the model name in the files above.
- The free Gemini tier has rate limits, and embedding many documents at once can hit them.

## Troubleshooting

- **`GOOGLE_API_KEY is not set`**: add it to `.env` in the project folder.
- **`node: command not found`**: add Node to your PATH, for example
  `export PATH="$HOME/.local/node/bin:$PATH"`.
- **Answers ignore a new file**: check that it appears in the document list under the header
  and that the upload finished indexing.
- **Port already in use**: start with `PORT=3001 node server.js`.

## Web UI (Sid's Agent)

The default interface lives in [ui/](ui/) and is split into separate files:

| File | Purpose |
|---|---|
| `ui/index.html` | Markup |
| `ui/styles.css` | Styles and both themes (edit the colour variables at the top) |
| `ui/app.js` | Chat logic: streaming, history, sources, settings, upload. Edit `CONFIG` at the top to change the name, tagline and suggested prompts |
| `ui/markdown.js` | Markdown renderer with code highlighting (HTML-escapes everything, so replies cannot run scripts) |
| `ui/theme-init.js` | Applies the saved theme before first paint |

Run `node server.js` and open http://localhost:3000. The previous interface, with the Architecture
panel and Past chats menu, is still available at http://localhost:3000/classic.
