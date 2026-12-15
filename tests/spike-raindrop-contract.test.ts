import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MARKER_COLORS, type MarkerColor } from '../src/core/types/clip';

/**
 * Phase 0.5 Spike 4: Faithful Raindrop REST v1 mock server + sync contract test suite.
 * Verifies ADR-01 (12 colors), ADR-02 (bookmark note 10,000-char guard + highlight note),
 * ADR-03 (soft delete -> -99, restore, local purge -> DELETE /raindrops/-99, remote purge reconciliation),
 * ADR-04 (Bearer Test Token zero-leak logging), ADR-08 (Unsorted _id = -1), and 429 outbox retry.
 */

interface MockHighlight {
  _id: string;
  text: string;
  color: MarkerColor;
  note: string;
  created: string;
}

interface MockRaindrop {
  _id: number;
  title: string;
  link: string;
  note: string;
  tags: string[];
  important: boolean;
  collection: { $id: number };
  highlights: MockHighlight[];
  lastUpdate: string;
}

interface OutboxEntry {
  id: number;
  op: 'upsert' | 'trash' | 'restore' | 'purge';
  raindropId: number;
  payload: Record<string, unknown>;
  attempts: number;
}

interface ConflictRecord {
  kind: 'field_conflict' | 'remote_deleted' | 'note_truncated';
  itemId: string;
  raindropId: number;
  detail: string;
}

const VALID_TEST_TOKEN = 'rd-test-secret-token-do-not-log';
const RAINDROP_NOTE_MAX_CHARS = 10_000;

class MockRaindropServer {
  private server: http.Server;
  public baseUrl = '';
  public items = new Map<number, MockRaindrop>();
  public inject429Remaining = 0;
  public requestLog: { method: string; path: string; authOk: boolean }[] = [];

  constructor() {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address() as AddressInfo;
        this.baseUrl = `http://127.0.0.1:${addr.port}/rest/v1`;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const authOk = req.headers.authorization === `Bearer ${VALID_TEST_TOKEN}`;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    this.requestLog.push({ method: req.method ?? 'GET', path: url.pathname, authOk });

    if (!authOk) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: false, errorMessage: 'Unauthorized' }));
      return;
    }

    if (this.inject429Remaining > 0) {
      this.inject429Remaining--;
      res.writeHead(429, {
        'content-type': 'application/json',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 1),
      });
      res.end(JSON.stringify({ result: false, errorMessage: 'Rate limit exceeded' }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    // GET /rest/v1/raindrops/:collectionId
    const listMatch = url.pathname.match(/^\/rest\/v1\/raindrops\/(-?\d+)$/);
    if (req.method === 'GET' && listMatch?.[1]) {
      const colId = Number(listMatch[1]);
      const all = [...this.items.values()];
      const filtered =
        colId === 0
          ? all.filter((i) => i.collection.$id !== -99)
          : all.filter((i) => i.collection.$id === colId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: true, items: filtered }));
      return;
    }

    // DELETE /rest/v1/raindrops/-99 (Permanent purge from Trash)
    if (req.method === 'DELETE' && url.pathname === '/rest/v1/raindrops/-99') {
      const ids = Array.isArray(body.ids) ? (body.ids as number[]) : [];
      for (const id of ids) {
        const cur = this.items.get(id);
        if (cur && cur.collection.$id === -99) {
          this.items.delete(id);
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: true, modified: ids.length }));
      return;
    }

    // PUT /rest/v1/raindrop/:id (Update fields, restore collection, upsert/delete highlights)
    const itemMatch = url.pathname.match(/^\/rest\/v1\/raindrop\/(\d+)$/);
    if (req.method === 'PUT' && itemMatch?.[1]) {
      const id = Number(itemMatch[1]);
      const cur = this.items.get(id);
      if (!cur) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: false }));
        return;
      }

      if (typeof body.note === 'string') {
        if (body.note.length > RAINDROP_NOTE_MAX_CHARS) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ result: false, errorMessage: 'note exceeds 10000 chars' }));
          return;
        }
        cur.note = body.note;
      }
      if (body.collection && typeof (body.collection as { $id?: number }).$id === 'number') {
        cur.collection = { $id: (body.collection as { $id: number }).$id };
      }
      if (Array.isArray(body.highlights)) {
        for (const h of body.highlights as Partial<MockHighlight>[]) {
          if (h._id && h.text === '') {
            // Official Raindrop API highlight delete contract: { _id, text: "" }
            cur.highlights = cur.highlights.filter((x) => x._id !== h._id);
          } else if (h._id) {
            const idx = cur.highlights.findIndex((x) => x._id === h._id);
            const nextH: MockHighlight = {
              _id: h._id,
              text: h.text ?? '',
              color: (h.color ?? 'yellow') as MarkerColor,
              note: h.note ?? '',
              created: h.created ?? new Date().toISOString(),
            };
            if (idx >= 0) cur.highlights[idx] = nextH;
            else cur.highlights.push(nextH);
          }
        }
      }
      cur.lastUpdate = new Date().toISOString();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: true, item: cur }));
      return;
    }

    // DELETE /rest/v1/raindrop/:id (First delete -> Trash -99; second delete inside -99 -> permanent)
    if (req.method === 'DELETE' && itemMatch?.[1]) {
      const id = Number(itemMatch[1]);
      const cur = this.items.get(id);
      if (!cur) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: false }));
        return;
      }
      if (cur.collection.$id === -99) {
        this.items.delete(id);
      } else {
        cur.collection = { $id: -99 };
        cur.lastUpdate = new Date().toISOString();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: true }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: false }));
  }
}

/**
 * Minimal prototype sync runner validating 03-raindrop-sync-spec.md invariants.
 */
async function flushOutbox(
  baseUrl: string,
  token: string,
  outbox: OutboxEntry[],
  conflicts: ConflictRecord[],
  auditLogs: string[],
): Promise<{ processed: number; remaining: number }> {
  let processed = 0;
  const remaining: OutboxEntry[] = [];

  for (const entry of outbox) {
    // ADR-02: Never silently truncate > 10,000 char bookmark notes
    if (
      entry.op === 'upsert' &&
      typeof entry.payload.note === 'string' &&
      entry.payload.note.length > RAINDROP_NOTE_MAX_CHARS
    ) {
      conflicts.push({
        kind: 'note_truncated',
        itemId: `rd-${entry.raindropId}`,
        raindropId: entry.raindropId,
        detail: `Local note (${entry.payload.note.length} chars) exceeds Raindrop 10,000-char limit`,
      });
      auditLogs.push(`sync:held note_truncated raindrop_id=${entry.raindropId}`);
      continue;
    }

    let url = `${baseUrl}/raindrop/${entry.raindropId}`;
    let method = 'PUT';
    let reqBody: string | undefined = JSON.stringify(entry.payload);

    if (entry.op === 'trash') {
      method = 'DELETE';
      reqBody = undefined;
    } else if (entry.op === 'purge') {
      url = `${baseUrl}/raindrops/-99`;
      method = 'DELETE';
      reqBody = JSON.stringify({ ids: [entry.raindropId] });
    }

    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(reqBody ? { 'content-type': 'application/json' } : {}),
      },
      ...(reqBody ? { body: reqBody } : {}),
    });

    if (res.status === 429) {
      entry.attempts++;
      remaining.push(entry);
      auditLogs.push(`sync:retry_429 op=${entry.op} raindrop_id=${entry.raindropId}`);
      continue;
    }

    if (!res.ok) {
      throw new Error(`Unexpected Raindrop HTTP ${res.status} on ${method} ${url}`);
    }
    processed++;
    auditLogs.push(`sync:ok op=${entry.op} raindrop_id=${entry.raindropId}`);
  }

  outbox.splice(0, outbox.length, ...remaining);
  return { processed, remaining: remaining.length };
}

async function reconcileRemoteDeletions(
  baseUrl: string,
  token: string,
  localRaindropIds: readonly number[],
): Promise<ConflictRecord[]> {
  const headers = { authorization: `Bearer ${token}` };
  const activeRes = (await (await fetch(`${baseUrl}/raindrops/0`, { headers })).json()) as {
    items: MockRaindrop[];
  };
  const trashRes = (await (await fetch(`${baseUrl}/raindrops/-99`, { headers })).json()) as {
    items: MockRaindrop[];
  };
  const remoteIds = new Set<number>([
    ...activeRes.items.map((i) => i._id),
    ...trashRes.items.map((i) => i._id),
  ]);

  const conflicts: ConflictRecord[] = [];
  for (const id of localRaindropIds) {
    if (!remoteIds.has(id)) {
      conflicts.push({
        kind: 'remote_deleted',
        itemId: `rd-${id}`,
        raindropId: id,
        detail: 'Missing from both Raindrop active (0) and Trash (-99); local files preserved',
      });
    }
  }
  return conflicts;
}

describe('Phase 0.5 Spike 4: Raindrop REST v1 sync contract (ADR-01..04, ADR-08)', () => {
  const mock = new MockRaindropServer();

  beforeAll(async () => {
    await mock.start();
  });

  afterAll(async () => {
    await mock.stop();
  });

  it('round-trips all 12 highlight colors + highlight notes + highlight deletion without loss (ADR-01/02)', async () => {
    mock.items.set(1001, {
      _id: 1001,
      title: '12-Color Highlight Sync Test',
      link: 'https://example.com/12-colors',
      note: '初期ブックマークメモ',
      tags: ['sync'],
      important: true,
      collection: { $id: -1 }, // Unsorted (ADR-08)
      highlights: [],
      lastUpdate: '2026-12-14T00:00:00Z',
    });

    const allTwelve: MockHighlight[] = MARKER_COLORS.map((color, idx) => ({
      _id: `hl-${idx + 1}`,
      text: `Quote for ${color}`,
      color,
      note: `Inline note for ${color}`,
      created: '2026-12-14T00:00:00Z',
    }));

    const outbox: OutboxEntry[] = [
      {
        id: 1,
        op: 'upsert',
        raindropId: 1001,
        payload: { note: '更新済み _note.md 本文', highlights: allTwelve },
        attempts: 0,
      },
    ];
    const conflicts: ConflictRecord[] = [];
    const logs: string[] = [];

    const r1 = await flushOutbox(mock.baseUrl, VALID_TEST_TOKEN, outbox, conflicts, logs);
    expect(r1).toEqual({ processed: 1, remaining: 0 });
    expect(conflicts).toEqual([]);

    const stored = mock.items.get(1001);
    expect(stored?.collection.$id).toBe(-1);
    expect(stored?.note).toBe('更新済み _note.md 本文');
    expect(stored?.highlights.map((h) => h.color)).toEqual([...MARKER_COLORS]);
    expect(stored?.highlights[0]?.note).toBe('Inline note for yellow');

    // Delete single highlight via official `{ _id, text: "" }` contract
    outbox.push({
      id: 2,
      op: 'upsert',
      raindropId: 1001,
      payload: { highlights: [{ _id: 'hl-2', text: '' }] },
      attempts: 0,
    });
    await flushOutbox(mock.baseUrl, VALID_TEST_TOKEN, outbox, conflicts, logs);
    expect(mock.items.get(1001)?.highlights).toHaveLength(11);
    expect(mock.items.get(1001)?.highlights.some((h) => h._id === 'hl-2')).toBe(false);

    // Zero token leakage in logs (ADR-04)
    expect(logs.join('\n')).not.toContain(VALID_TEST_TOKEN);
  });

  it('guards >10,000-char bookmark notes via note_truncated conflict instead of silently truncating (ADR-02)', async () => {
    mock.items.set(1002, {
      _id: 1002,
      title: 'Long Note Test',
      link: 'https://example.com/long-note',
      note: '既存の安全なメモ',
      tags: [],
      important: false,
      collection: { $id: -1 },
      highlights: [],
      lastUpdate: '2026-12-14T00:00:00Z',
    });

    const oversized = 'あ'.repeat(10_001);
    const outbox: OutboxEntry[] = [
      { id: 3, op: 'upsert', raindropId: 1002, payload: { note: oversized }, attempts: 0 },
    ];
    const conflicts: ConflictRecord[] = [];
    const logs: string[] = [];

    await flushOutbox(mock.baseUrl, VALID_TEST_TOKEN, outbox, conflicts, logs);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.kind).toBe('note_truncated');
    // Remote note must remain untouched (no silent truncation)
    expect(mock.items.get(1002)?.note).toBe('既存の安全なメモ');
  });

  it('handles 429 retry, trash/restore/purge lifecycle, and remote deletion reconciliation (ADR-03)', async () => {
    mock.items.set(1003, {
      _id: 1003,
      title: 'Deletion Lifecycle Item',
      link: 'https://example.com/delete-me',
      note: '',
      tags: [],
      important: false,
      collection: { $id: 42 },
      highlights: [],
      lastUpdate: '2026-12-14T00:00:00Z',
    });

    const outbox: OutboxEntry[] = [
      { id: 4, op: 'trash', raindropId: 1003, payload: {}, attempts: 0 },
    ];
    const conflicts: ConflictRecord[] = [];
    const logs: string[] = [];

    // Inject HTTP 429 on first attempt -> stays in persistent outbox with attempts=1
    mock.inject429Remaining = 1;
    const firstTry = await flushOutbox(mock.baseUrl, VALID_TEST_TOKEN, outbox, conflicts, logs);
    expect(firstTry).toEqual({ processed: 0, remaining: 1 });
    expect(outbox[0]?.attempts).toBe(1);

    // Second attempt succeeds -> item moves to Raindrop Trash (-99)
    const secondTry = await flushOutbox(mock.baseUrl, VALID_TEST_TOKEN, outbox, conflicts, logs);
    expect(secondTry).toEqual({ processed: 1, remaining: 0 });
    expect(mock.items.get(1003)?.collection.$id).toBe(-99);

    // Restore back to collection 42
    outbox.push({
      id: 5,
      op: 'restore',
      raindropId: 1003,
      payload: { collection: { $id: 42 } },
      attempts: 0,
    });
    await flushOutbox(mock.baseUrl, VALID_TEST_TOKEN, outbox, conflicts, logs);
    expect(mock.items.get(1003)?.collection.$id).toBe(42);

    // Trash -> Permanent purge from Trash (-99)
    outbox.push(
      { id: 6, op: 'trash', raindropId: 1003, payload: {}, attempts: 0 },
      { id: 7, op: 'purge', raindropId: 1003, payload: {}, attempts: 0 },
    );
    await flushOutbox(mock.baseUrl, VALID_TEST_TOKEN, outbox, conflicts, logs);
    expect(mock.items.has(1003)).toBe(false);

    // Periodic full-ID reconciliation detects an item permanently deleted on Raindrop side
    const reconcileConflicts = await reconcileRemoteDeletions(
      mock.baseUrl,
      VALID_TEST_TOKEN,
      [1001, 9999],
    );
    expect(reconcileConflicts).toHaveLength(1);
    expect(reconcileConflicts[0]?.kind).toBe('remote_deleted');
    expect(reconcileConflicts[0]?.raindropId).toBe(9999);
  });
});
