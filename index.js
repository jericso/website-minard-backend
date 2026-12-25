require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');
const pg = require('pg');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // behind nginx, so req.ip is the real client and the rate limit works

for (const name of [
  'MINARD_PROLEGOMA_BACKEND_PORT',
  'DO_MODEL_ACCESS_KEY',
  'DO_INFERENCE_BASE_URL',
  'DO_INFERENCE_EMBEDDING_MODEL',
  'DATABASE_URL',
]) {
  if (!process.env[name]) throw new Error(`${name} is not set`);
}

const port = process.env.MINARD_PROLEGOMA_BACKEND_PORT;
const doInferenceApiKey = process.env.DO_MODEL_ACCESS_KEY;
const doInferenceBaseUrl = process.env.DO_INFERENCE_BASE_URL;
const doInferenceEmbeddingModel = process.env.DO_INFERENCE_EMBEDDING_MODEL;
const doDBUrl = new URL(process.env.DATABASE_URL);

app.use(
  cors({
    origin: 'https://minard.prolegoma.com',
    methods: ['POST'],
    allowedHeaders: ['Content-Type'],
  }),
);

const passageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again in a few minutes.' },
});

doDBUrl.searchParams.delete('sslmode');
const pool = new pg.Pool({
  connectionString: doDBUrl.toString(),
  max: 4,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 10_000,
  ssl: { rejectUnauthorized: false }, // encrypted, but the server's certificate isn't verified
});
pool.on('error', (err) => console.error('idle db client error:', err));

const BOOK_WORDS = [
  'ONE',
  'TWO',
  'THREE',
  'FOUR',
  'FIVE',
  'SIX',
  'SEVEN',
  'EIGHT',
  'NINE',
  'TEN',
  'ELEVEN',
  'TWELVE',
  'THIRTEEN',
  'FOURTEEN',
  'FIFTEEN',
];

function toRoman(n) {
  const map = [
    [100, 'C'],
    [90, 'XC'],
    [50, 'L'],
    [40, 'XL'],
    [10, 'X'],
    [9, 'IX'],
    [5, 'V'],
    [4, 'IV'],
    [1, 'I'],
  ];
  let s = '';
  for (const [v, r] of map)
    while (n >= v) {
      s += r;
      n -= v;
    }
  return s;
}

function int(v, min, max, fallback) {
  const n = Number(v);
  return v != null && Number.isInteger(n) && n >= min && n <= max
    ? n
    : fallback;
}

const cache = new Map();
const TTL = 60 * 60 * 1000;

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > TTL) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (cache.size >= 500) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), value });
}

async function embed(text) {
  const res = await fetch(`${doInferenceBaseUrl}/embeddings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${doInferenceApiKey}`,
    },
    body: JSON.stringify({ model: doInferenceEmbeddingModel, input: [text] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`embedding request failed (${res.status})`);
  return (await res.json()).data[0].embedding;
}

async function search(vecLiteral, k, bookWord, chapterLabels) {
  const params = [vecLiteral, k];
  const where = [];
  if (bookWord) {
    params.push(`^BOOK ${bookWord}\\M`);
    where.push(`part ~* $${params.length}`);
  }
  if (chapterLabels) {
    params.push(chapterLabels);
    where.push(`chapter = ANY($${params.length}::text[])`);
  }

  const sql = `
    SELECT part, chapter, chunk_index, content, 1 - (embedding <=> $1::vector) AS similarity
    FROM chunks
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY embedding <=> $1::vector
    LIMIT $2`;

  const client = await pool.connect();
  try {
    // exact search: the vector index can return too few rows when filtered
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_indexscan = off');
    const { rows } = await client.query(sql, params);
    await client.query('COMMIT');
    return rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

app.post(
  '/api/passages',
  passageLimiter,
  express.json({ limit: '4kb' }),
  async (req, res) => {
    try {
      const body = req.body || {};
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (!query || query.length > 300)
        return res
          .status(400)
          .json({ error: 'query must be 1 to 300 characters' });

      const k = int(body.k, 1, 8, 4);
      const f = body.filter || {};
      const book = int(f.book, 1, 15, null);
      const from = int(f.chapterFrom, 1, 200, null);
      const to = int(f.chapterTo, 1, 200, null);
      const hasRange = book && from && to && to >= from && to - from <= 60;

      const key = JSON.stringify([
        query,
        k,
        book,
        hasRange ? from : null,
        hasRange ? to : null,
      ]);
      const cached = cacheGet(key);
      if (cached) return res.json(cached);

      const vec = `[${(await embed(query)).join(',')}]`;
      const bookWord = book ? BOOK_WORDS[book - 1] : null;

      let scope = 'chapters';
      let rows = [];
      if (hasRange) {
        const labels = [];
        for (let n = from; n <= to; n++) labels.push(`CHAPTER ${toRoman(n)}`);
        rows = await search(vec, k, bookWord, labels);
      }

      if (rows.length === 0) {
        rows = await search(vec, k, bookWord, null);
        scope = book ? 'book' : 'all';
      }

      const out = {
        scope,
        passages: rows.map((r) => ({
          text: r.content,
          part: r.part,
          chapter: r.chapter,
          chunkIndex: r.chunk_index,
          score: Number(r.similarity),
        })),
      };
      cacheSet(key, out);
      res.json(out);
    } catch (err) {
      console.error('passages failed:', err);
      res.status(500).json({ error: 'The search failed. Try again.' });
    }
  },
);

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  if (status >= 500) console.error('request failed:', err);
  const error =
    status === 413
      ? 'Request too large.'
      : status >= 500
        ? 'Something went wrong. Try again.'
        : 'Invalid request.';
  res.status(status).json({ error });
});

app.listen(port, '127.0.0.1', () => {
  console.log(`Backend running on port ${port}`);
});
