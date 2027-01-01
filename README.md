# Minard's War and Peace Backend

Semantic search over Tolstoy's *War and Peace*. It powers a map of Napoleon's 1812 march, where visitors pick a city and read the passages of the novel set there.

**[Live demo](https://minard.prolegoma.com)** · [Frontend code](https://github.com/jericso/website-minard-frontend) · [Ingestion pipeline code](https://github.com/jericso/ai-rag-ingestion-pipeline)

Built with Node.js, Express, PostgreSQL, pgvector and Nginx.

## How it works

There are two parts:

1. **Ingestion** runs once. It splits the novel into short passages, turns each one into an embedding (a list of numbers that represents its meaning), and stores them in PostgreSQL.
2. **Search**, in this repo, runs on every request. It embeds the visitor's query the same way and finds the passages closest in meaning.

### Ingestion pipeline

The pipeline lives in [ai-rag-ingestion-pipeline](https://github.com/jericso/ai-rag-ingestion-pipeline).

```mermaid
flowchart TD
    source["Novel as text or PDF"] --> clean["Clean<br/>remove license text, page numbers<br/>and broken line endings"]
    clean --> label["Label<br/>tag each paragraph with its book and chapter"]
    label --> chunk["Split into passages<br/>up to about 1,000 characters, 150 overlap"]
    chunk --> embed["Embed in batches of 32"]
    embed <--> model["Embedding model"]
    embed --> db[("PostgreSQL + pgvector<br/>chunks table")]
    db --> index["Build vector index"]
    index --> validate["Validate<br/>read-only quality checks"]
```

- **Passages never cross a chapter.** A new book or chapter always starts a new passage, so every result can be traced to one place in the novel.
- **Splits fall between sentences.** Long paragraphs are divided at sentence endings. Passages within a chapter overlap slightly, so context isn't lost at the edges.
- **Failed requests are retried.** Rate limits and server errors from the embedding service are tried up to four times, waiting longer each time.
- **The result is checked.** `validate.mjs` looks for missing embeddings, gaps, duplicates, odd passage lengths, missing labels and leftover license text.

### Searching

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Backend
    participant E as Embedding model
    participant P as PostgreSQL

    B->>A: Query, book and chapter range
    alt Answered in the last hour
        A-->>B: Cached passages
    else New query
        A->>E: Embed the query
        E-->>A: Vector
        A->>P: Closest passages in those chapters
        P-->>A: Matches
        opt No matches
            A->>P: Search the whole book instead
            P-->>A: Matches
        end
        A-->>B: Passages and how widely it searched
    end
```

## Design decisions

- **Exact search over approximate.** The pipeline builds a vector index, but this API turns index scans off. Filtering by chapter can make an approximate index return too few rows, and one novel is small enough to compare exactly.
- **It says when it widened the search.** If the chosen chapters have no matches, it tries the whole book and reports that in `scope`, so the page can tell the visitor.
- **Paid calls are limited.** Each visitor gets 25 searches per 15 minutes, and up to 500 results are cached for an hour.
- **Checked at startup.** The server refuses to start if a required setting is missing.
- **Small public surface.** It listens only on `127.0.0.1` behind Nginx, accepts request bodies up to 4 KB, and needs only read access to the database.

## API

### `POST /api/passages`

```json
{
  "query": "Napoleon crosses the Niemen and enters Russia",
  "k": 4,
  "filter": { "book": 9, "chapterFrom": 2, "chapterTo": 4 }
}
```

| Field | Required | Notes |
|---|---|---|
| `query` | Yes | 1 to 300 characters |
| `k` | No | Passages to return, 1 to 8. Default 4 |
| `filter.book` | No | 1 to 15 |
| `filter.chapterFrom`, `filter.chapterTo` | No | Used together with `book`. The last chapter can be at most 60 after the first |

Out-of-range optional values are ignored.

```json
{
  "scope": "chapters",
  "passages": [
    {
      "text": "...",
      "part": "BOOK NINE: 1812",
      "chapter": "CHAPTER II",
      "chunkIndex": 1234,
      "score": 0.84
    }
  ]
}
```

`scope` is `chapters`, `book` or `all`. `score` is cosine similarity; higher means a closer match. The values above are examples.

| Status | Meaning |
|---|---|
| `400` | Missing or overlong query, or invalid JSON |
| `413` | Request body too large |
| `429` | Too many searches |
| `500` | The search failed |

Errors are returned as `{ "error": "message" }`.

## Running it locally

You need Node.js 20.6 or newer, a PostgreSQL database with the [pgvector](https://github.com/pgvector/pgvector) extension and SSL turned on, and an embedding service with an OpenAI-compatible API.

### 1. Load the novel

```bash
git clone https://github.com/jericso/ai-rag-ingestion-pipeline.git
cd ai-rag-ingestion-pipeline
npm install
```

Save a plain-text copy of the novel, such as Project Gutenberg's, as `data/war-and-peace.txt`. Create a `.env` file:

```dotenv
DATABASE_URL=postgres://USER:PASSWORD@HOST:PORT/DBNAME
INFERENCE_API_KEY=YOUR_KEY
INFERENCE_BASE_URL=https://inference.example.com/v1
EMBEDDING_MODEL=YOUR_EMBEDDING_MODEL
```

This step needs a database user that can create tables. `--reset` empties the `chunks` table first.

```bash
node --env-file=.env ingest.mjs data/war-and-peace.txt --book "War and Peace" --reset
node --env-file=.env validate.mjs
```

### 2. Start the API

```bash
git clone https://github.com/jericso/website-minard-backend.git
cd website-minard-backend
npm install
cp .env.example .env
npm start
```

Fill in `.env` before starting the server.

| Variable | Purpose |
|---|---|
| `MINARD_PROLEGOMA_BACKEND_PORT` | Port the server listens on |
| `DATABASE_URL` | PostgreSQL connection. A read-only user is enough |
| `DO_INFERENCE_BASE_URL` | Embedding service address |
| `DO_MODEL_ACCESS_KEY` | Embedding service key |
| `DO_INFERENCE_EMBEDDING_MODEL` | Embedding model |

All are required. **Use the same embedding model here as for ingestion.** Vectors from different models can't be compared.
