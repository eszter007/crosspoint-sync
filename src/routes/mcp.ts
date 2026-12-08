import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { DB } from '../db/db.js';
import type { AppEnv, AuthedUser } from '../auth/middleware.js';
import { nowSeconds } from '../models/sync.js';
import { excludedCrossPaperDocuments } from '../models/crosspaper-counts.js';
import { getBit } from '../models/stats.js';
import { listCursor } from './kosync.js';
import { CLIPPINGS_LIMIT } from './v1/clippings.js';

/**
 * A read-only Model Context Protocol server (Streamable HTTP, JSON responses only) and the
 * personal tokens that open it. Tools answer by calling the /api/v1 routes in-process as the
 * token's user, so they share every rule of the API and add no queries of their own.
 */

export const MCP_SCOPES = ['mcp:books:read', 'mcp:highlights:read', 'mcp:stats:read'] as const;
type Scope = (typeof MCP_SCOPES)[number];

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_TOKENS_PER_USER = 20;
const TOKEN_PREFIX = 'cps_';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Ends every MCP token of a sync account: on a new password, and when its master account changes. */
export function revokeMcpTokens(db: DB, userId: number): void {
  db.prepare('UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowSeconds(), userId);
}

/** Create, list and revoke personal MCP tokens. Mounted under /api/v1. */
export function mcpTokenRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const active = 'FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL';

  app.get('/mcp/tokens', (c) => {
    const rows = db.prepare(`SELECT id, kind, name, scopes, created_at, last_used_at ${active} ORDER BY id DESC`)
      .all(c.get('user').id) as { scopes: string }[];
    return c.json({ scopes: MCP_SCOPES, items: rows.map((r) => ({ ...r, scopes: r.scopes.split(' ') })) });
  });

  app.post('/mcp/tokens', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    // A form can't send JSON across sites, so this also stops a page from making tokens with the session cookie.
    if (!c.req.header('content-type')?.startsWith('application/json')) return c.json({ message: 'Send JSON.' }, 415);
    const userId = c.get('user').id;
    let body: { name?: unknown; scopes?: unknown } = {};
    try { body = (await c.req.json()) ?? {}; } catch { /* defaults below */ }
    const name = body.name === undefined ? 'Personal token' : typeof body.name === 'string' ? body.name.trim() : '';
    const scopes = body.scopes === undefined ? [...MCP_SCOPES] : body.scopes;
    if (!name || name.length > 64) return c.json({ message: 'Give the token a name of 1–64 characters.' }, 400);
    if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => MCP_SCOPES.includes(s))) {
      return c.json({ message: `Choose scopes from: ${MCP_SCOPES.join(', ')}.` }, 400);
    }
    const { n } = db.prepare(`SELECT COUNT(*) AS n ${active}`).get(userId) as { n: number };
    if (n >= MAX_TOKENS_PER_USER) return c.json({ message: `At most ${MAX_TOKENS_PER_USER} tokens. Revoke one first.` }, 409);
    const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
    const unique = [...new Set(scopes as Scope[])];
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO mcp_tokens (user_id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(userId, name, sha256(token), unique.join(' '), nowSeconds());
    // The only time the token itself leaves the server.
    return c.json({ id: Number(lastInsertRowid), name, scopes: unique, token }, 201);
  });

  app.delete('/mcp/tokens/:id', (c) => {
    const { changes } = db.prepare('UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .run(nowSeconds(), Number(c.req.param('id')), c.get('user').id);
    return changes ? c.json({ revoked: true }) : c.json({ message: 'No such token' }, 404);
  });

  return app;
}

// ---------------------------------------------------------------------------
// Tools

type Json = Record<string, unknown>;
type Api = (path: string) => Promise<Json | null>;
interface ProgressItem {
  document: string; title: string | null; author: string | null; filename: string | null;
  status: string; percentage: number | null; page: number | null; pages: number | null;
  timestamp: number; device: string | null; page_count: number | null; genres: string[];
  series: string | null; series_position: number | null; release_year: number | null; rating: number | null; user_rating: number | null;
  aliases: string[];
}

const STATUSES = ['reading', 'paused', 'finished', 'dnf'];
const iso = (s: number | null | undefined) => (s ? new Date(s * 1000).toISOString() : null);
const titleOf = (b: ProgressItem) => b.title ?? b.filename;

function bookSummary(b: ProgressItem) {
  return {
    document: b.document,
    title: titleOf(b),
    author: b.author,
    status: b.status,
    percent: b.percentage == null ? null : Math.round(b.percentage * 1000) / 10,
    // The reader's page within the current chapter, not within the book.
    page_in_chapter: b.page,
    chapter_pages: b.pages,
    last_read_at: iso(b.timestamp),
    device: b.device,
  };
}

/** The user's books, newest progress first, a page of the API at a time. */
async function* books(api: Api, cursor?: string): AsyncGenerator<ProgressItem> {
  let next: string | null | undefined = cursor;
  do {
    const page = await api(`/progress?limit=500&include_history=1${next ? `&cursor=${encodeURIComponent(next)}` : ''}`);
    if (!page) throw new ToolError(cursor ? 'Invalid cursor.' : 'The library could not be read.');
    for (const item of page.items as ProgressItem[]) yield item;
    next = page.next as string | null;
  } while (next);
}

const matchesText = (b: ProgressItem, q: string) =>
  [b.title, b.author, b.filename].some((v) => v?.toLowerCase().includes(q));

async function library(api: Api): Promise<ProgressItem[]> {
  const all: ProgressItem[] = [];
  for await (const b of books(api)) all.push(b);
  return all;
}

/** Books for a title, author or document id. An exact title beats a partial match. */
function findBooks(all: ProgressItem[], query: string): ProgressItem[] {
  const id = query.trim();
  const byId = all.filter((b) => b.document === id || b.aliases?.includes(id));
  if (byId.length) return byId;
  const q = id.toLowerCase();
  const exact = all.filter((b) => titleOf(b)?.toLowerCase() === q);
  return exact.length ? exact : all.filter((b) => matchesText(b, q));
}

class ToolError extends Error {}

const TIME_ZONE = {
  type: 'string',
  description: 'The user\'s IANA time zone, e.g. "Europe/Berlin". Decides where a day starts. Without it, days are counted in UTC.',
};

/** Minutes behind UTC now, as the API's `tz` takes it (JavaScript getTimezoneOffset() sign). */
function tzOffset(args: Json): number {
  const name = str(args, 'time_zone', 64);
  if (!name) return 0;
  let label: string | undefined;
  try {
    label = new Intl.DateTimeFormat('en-US', { timeZone: name, timeZoneName: 'longOffset' })
      .formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value;
  } catch {
    throw new ToolError(`Unknown time zone "${name}". Use an IANA name such as "Europe/Berlin".`);
  }
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(label ?? '');
  return m ? (m[1] === '+' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

const str = (args: Json, key: string, max = 200): string | undefined => {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max) throw new ToolError(`${key} must be a string of at most ${max} characters.`);
  return v;
};
const int = (args: Json, key: string, fallback: number, min: number, max: number): number => {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new ToolError(`${key} must be a whole number from ${min} to ${max}.`);
  return v;
};

interface Tool {
  scope: Scope;
  description: string;
  inputSchema: Json;
  run: (api: Api, args: Json, ctx: { db: DB; userId: number }) => Promise<Json>;
}

const TOOLS: Record<string, Tool> = {
  list_books: {
    scope: 'mcp:books:read',
    description: 'List the library with reading progress, most recently read first. Filter by status or by text in the title or author. Pass next_cursor back as cursor for the next page.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: STATUSES, description: 'dnf means did not finish' },
        query: { type: 'string', description: 'Text in the title or author' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
    run: async (api, args) => {
      const status = str(args, 'status');
      if (status && !STATUSES.includes(status)) throw new ToolError(`status must be one of: ${STATUSES.join(', ')}.`);
      const query = str(args, 'query')?.toLowerCase();
      const limit = int(args, 'limit', 20, 1, 50);
      const cursor = str(args, 'cursor', 100);
      const found: ProgressItem[] = [];
      let more = false;
      for await (const b of books(api, cursor)) {
        if ((status && b.status !== status) || (query && !matchesText(b, query))) continue;
        if (found.length === limit) { more = true; break; }
        found.push(b);
      }
      const last = found[found.length - 1];
      return { books: found.map(bookSummary), next_cursor: more && last ? listCursor({ updated_at: last.timestamp, document: last.document }) : null };
    },
  },

  get_currently_reading: {
    scope: 'mcp:books:read',
    description: 'The books being read now (status "reading"), most recently read first, with progress. When more is true, list_books with status "reading" has the rest.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 } },
      additionalProperties: false,
    },
    run: async (api, args) => {
      const limit = int(args, 'limit', 5, 1, 20);
      const found: ProgressItem[] = [];
      let more = false;
      for await (const b of books(api)) {
        if (b.status !== 'reading') continue;
        if (found.length === limit) { more = true; break; }
        found.push(b);
      }
      // list_books with status "reading" pages through the rest.
      return { books: found.map(bookSummary), more };
    },
  },

  get_book: {
    scope: 'mcp:books:read',
    description: 'One book with its details, progress and reading history. Give a title, an author or a document id. When several books match, the candidates are returned instead.',
    inputSchema: {
      type: 'object',
      properties: {
        book: { type: 'string', description: 'Title, author or document id' },
        time_zone: TIME_ZONE,
      },
      required: ['book'],
      additionalProperties: false,
    },
    run: async (api, args) => {
      const query = str(args, 'book');
      if (!query) throw new ToolError('book is required.');
      const tz = tzOffset(args);
      const matches = findBooks(await library(api), query);
      if (matches.length === 0) return { found: false, message: `No book matches "${query}".` };
      if (matches.length > 1) {
        return {
          found: false,
          message: 'Several books match. Ask again with the exact title, or with the document id of one candidate.',
          // The file name tells apart editions with the same title and author.
          candidates: matches.slice(0, 10).map((m) => ({ ...bookSummary(m), filename: m.filename })),
          more_candidates: Math.max(0, matches.length - 10),
        };
      }
      const b = matches[0];
      const [about, activity] = await Promise.all([
        api(`/documents/${encodeURIComponent(b.document)}/about`),
        api(`/stats/books/${encodeURIComponent(b.document)}/activity?tz=${tz}`),
      ]);
      const days = (activity?.days as { seconds?: number }[] | undefined) ?? [];
      return {
        found: true,
        book: {
          ...bookSummary(b),
          description: about?.description ?? null,
          page_count: b.page_count,
          genres: b.genres,
          series: b.series,
          series_position: b.series_position,
          release_year: b.release_year,
          community_rating: b.rating, // Hardcover's average, not the user's
          user_rating: b.user_rating,
          started_at: iso(activity?.started_at as number | undefined),
          finished_at: iso(activity?.finished_at as number | undefined),
          pages_read: activity?.pages_read ?? null,
          reading_days: activity ? ((activity.reading_days as unknown[] | undefined)?.length ?? 0) : null,
          reading_seconds: activity ? days.reduce((sum, d) => sum + (d.seconds ?? 0), 0) : null,
        },
      };
    },
  },

  search_highlights: {
    scope: 'mcp:highlights:read',
    description: 'Search highlights and their notes, in one book or the whole library. Without a query or book, the newest highlights come first. Pass next_offset back as offset for the next page.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text in the highlight, its note or its chapter' },
        book: { type: 'string', description: 'Title, author or document id' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    run: async (api, args) => {
      const query = str(args, 'query')?.toLowerCase();
      const book = str(args, 'book');
      const limit = int(args, 'limit', 20, 1, 50);
      const offset = int(args, 'offset', 0, 0, 5000);
      const all = await library(api);
      const byDocument = new Map<string, ProgressItem>();
      for (const b of all) for (const d of [b.document, ...(b.aliases ?? [])]) byDocument.set(d, b);
      let wanted: Set<ProgressItem> | undefined;
      if (book) {
        wanted = new Set(findBooks(all, book));
        if (wanted.size === 0) return { highlights: [], total: 0, next_offset: null, message: `No book matches "${book}".` };
      }
      const clippings = ((await api('/clippings'))?.items ?? []) as {
        document: string; text: string; note: string | null; chapter: string | null; created_at: number;
      }[];
      const hits = clippings.filter((h) => {
        const b = byDocument.get(h.document);
        if (wanted && (!b || !wanted.has(b))) return false;
        return !query || [h.text, h.note, h.chapter].some((v) => v?.toLowerCase().includes(query));
      });
      const page = hits.slice(offset, offset + limit).map((h) => {
        const b = byDocument.get(h.document);
        return {
          text: h.text,
          note: h.note ?? null,
          chapter: h.chapter ?? null,
          book: { title: b ? titleOf(b) : null, author: b?.author ?? null, document: b?.document ?? h.document },
          created_at: iso(h.created_at),
        };
      });
      return {
        highlights: page,
        total: hits.length,
        next_offset: offset + limit < hits.length ? offset + limit : null,
        // GET /clippings returns the newest 5000; older highlights were not searched.
        ...(clippings.length >= CLIPPINGS_LIMIT ? { searched_newest_only: CLIPPINGS_LIMIT } : {}),
      };
    },
  },

  get_reading_stats: {
    scope: 'mcp:stats:read',
    description: 'Reading statistics for the last 7, 30 or 365 days: reading days, pages, the books finished (newest first), books finished this calendar year, streaks (over the whole history) and reading time. CrossPaper newspaper editions are not counted as finished books.',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['7d', '30d', '365d'], default: '30d' },
        time_zone: TIME_ZONE,
      },
      additionalProperties: false,
    },
    run: async (api, args, { db, userId }) => {
      const range = str(args, 'range') ?? '30d';
      const days = { '7d': 7, '30d': 30, '365d': 365 }[range];
      if (!days) throw new ToolError('range must be 7d, 30d or 365d.');
      const tz = tzOffset(args);
      const [overview, activity, all] = await Promise.all([
        api(`/stats/overview?days=${days}&tz=${tz}`),
        api(`/stats/activity?tz=${tz}`),
        library(api),
      ]);
      // The Stats page's rule: CrossPaper editions are not finished books unless the user opted in.
      const excluded = excludedCrossPaperDocuments(db, userId);
      if (!overview || !activity) throw new ToolError('Statistics are not available right now.');
      const anchor = overview.anchor_day as number;
      const dayString = (n: number) => new Date(Date.UTC(2000, 0, 1 + n)).toISOString().slice(0, 10);
      const from = dayString(anchor - days + 1);
      const bits = Buffer.from((overview.history_b64 as string) ?? '', 'base64');
      let readingDays = 0;
      for (let n = 0; n < days; n++) if (getBit(bits, n)) readingDays++;
      const inRange = ((activity.days ?? []) as { day: string; pages: number }[]).filter((d) => d.day >= from);
      const fromSeconds = Date.parse(`${from}T00:00:00Z`) / 1000 + tz * 60;
      const byDocument = new Map(all.map((b) => [b.document, b]));
      const finished = ((activity.books ?? []) as { document: string; finished_at: number | null }[])
        .filter((b) => b.finished_at && b.finished_at >= fromSeconds && !excluded.has(b.document))
        .sort((a, b) => b.finished_at! - a.finished_at!)
        .map((b) => {
          const book = byDocument.get(b.document);
          return { title: book ? titleOf(book) : null, author: book?.author ?? null, finished_at: iso(b.finished_at) };
        });
      return {
        range,
        from,
        to: dayString(anchor),
        reading_days: readingDays,
        pages_read: inRange.reduce((sum, d) => sum + d.pages, 0),
        books_finished: finished.length,
        finished_books: finished,
        books_finished_this_year: overview.finished_this_year,
        pages_per_day: inRange.map((d) => ({ day: d.day, pages: d.pages })),
        current_streak_days: overview.current_streak,
        longest_streak_days: overview.longest_streak,
        reading_seconds_today: overview.today_seconds,
        reading_seconds_last_7_days: overview.week_seconds,
        reading_seconds_all_time: overview.seconds,
        note: 'Pages are print pages from synced progress. Reading time comes only from readers that record it. Finished books leave out CrossPaper newspaper editions, as the Stats page does, unless the user chose to count them.',
      };
    },
  },
};

// ---------------------------------------------------------------------------
// Endpoint

/** POST /mcp: one JSON-RPC message per request, answered with JSON. */
export function mcpRoutes(db: DB, v1: Hono<AppEnv>, version: string): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const findToken = db.prepare(
    `SELECT t.id, t.scopes, t.last_used_at, u.id AS user_id, u.username
       FROM mcp_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL`
  );
  const touch = db.prepare('UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?');

  const unauthorized = (c: Context, sent: boolean) => {
    c.header('WWW-Authenticate', `Bearer realm="crosspoint-sync"${sent ? ', error="invalid_token"' : ''}`);
    return c.json({ error: 'invalid_token', message: 'Send a CrossPoint Sync MCP token as Authorization: Bearer <token>.' }, 401);
  };

  const notPost = (c: Context) => { c.header('Allow', 'POST'); return c.body(null, 405); };
  app.get('/mcp', notPost);
  app.delete('/mcp', notPost);

  app.post('/mcp', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    const token = bearer
      ? (findToken.get(sha256(bearer)) as { id: number; scopes: string; last_used_at: number | null; user_id: number; username: string } | undefined)
      : undefined;
    if (!token) return unauthorized(c, !!bearer);
    const now = nowSeconds();
    if (!token.last_used_at || now - token.last_used_at >= 60) touch.run(now, token.id);
    const user: AuthedUser = { id: token.user_id, username: token.username };
    const scopes = new Set(token.scopes.split(' '));
    c.header('Cache-Control', 'no-store');

    let msg: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Json };
    try { msg = await c.req.json(); } catch { return c.json(rpcError(null, -32700, 'Parse error'), 400); }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      return c.json(rpcError(null, -32600, 'Invalid request'), 400);
    }
    // A notification (e.g. notifications/initialized) or a response to the client's side: nothing to answer.
    if (msg.id === undefined || typeof msg.method !== 'string') return c.body(null, 202);
    if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return c.json(rpcError(null, -32600, 'Invalid request'), 400);
    const id = msg.id as string | number;
    const params = (msg.params ?? {}) as Json;

    switch (msg.method) {
      case 'initialize': {
        const asked = params.protocolVersion as string;
        return c.json(rpcResult(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'crosspoint-sync', version },
          instructions: 'Read-only access to one CrossPoint Sync library: books and progress, highlights, and reading statistics.',
        }));
      }
      case 'ping':
        return c.json(rpcResult(id, {}));
      case 'tools/list':
        return c.json(rpcResult(id, {
          // Only the tools this token may call.
          tools: Object.entries(TOOLS).filter(([, t]) => scopes.has(t.scope)).map(([name, t]) => ({
            name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: true, openWorldHint: false },
          })),
        }));
      case 'tools/call': {
        const name = params.name as string;
        const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
        if (!tool) return c.json(rpcError(id, -32602, `Unknown tool: ${String(name)}`));
        // Only the tool and its scope are logged: never arguments, results or tokens.
        console.log(JSON.stringify({ msg: 'mcp tool', tool: name, scope: tool.scope }));
        if (!scopes.has(tool.scope)) {
          return c.json(rpcResult(id, toolText({ error: `This token lacks the scope ${tool.scope}, which ${name} needs.` }, true)));
        }
        const api: Api = async (path) => {
          const res = await v1.request(path, { headers: { accept: 'application/json' } }, { mcpUser: user });
          return res.ok ? ((await res.json()) as Json) : null;
        };
        try {
          const args = params.arguments;
          if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) throw new ToolError('arguments must be an object.');
          return c.json(rpcResult(id, toolText(await tool.run(api, (args ?? {}) as Json, { db, userId: user.id }))));
        } catch (e) {
          if (e instanceof ToolError) return c.json(rpcResult(id, toolText({ error: e.message }, true)));
          console.error(JSON.stringify({ msg: 'mcp tool failed', tool: name, error: (e as Error).name }));
          return c.json(rpcResult(id, toolText({ error: 'The tool failed on the server.' }, true)));
        }
      }
      default:
        return c.json(rpcError(id, -32601, `Method not found: ${msg.method}`));
    }
  });

  return app;
}

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const toolText = (out: Json, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(out) }],
  structuredContent: out,
  ...(isError ? { isError: true } : {}),
});
