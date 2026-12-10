// Postgres persistence. Memory stays the working copy (fast, race-free); every processed event
// is written behind to Postgres so a restart can reload a night that is still running.
// Without DATABASE_URL the service runs in memory only.
import { Pool } from "pg";

const URL = process.env.DATABASE_URL;
export const dbEnabled = !!URL;

const g = globalThis as any;
let pool: Pool | null = g.__nwPool ?? null;
let ready: Promise<void> | null = g.__nwDbReady ?? null;

function getPool(): Pool {
  if (!pool) {
    const local = /localhost|127\.0\.0\.1/.test(URL!);
    pool = g.__nwPool = new Pool({
      connectionString: URL,
      ssl: process.env.PGSSL === "disable" || local ? false : { rejectUnauthorized: false },
      max: Number(process.env.PG_POOL_MAX || 5),
    });
    pool.on("error", (e) => console.error("pg pool error:", e.message));
  }
  return pool;
}

function init(): Promise<void> {
  if (!ready) {
    ready = g.__nwDbReady = getPool()
      .query(`
        CREATE TABLE IF NOT EXISTS nw_sessions (
          session_id TEXT PRIMARY KEY,
          state      JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS nw_rule_cache (
          rule_text  TEXT PRIMARY KEY,
          compiled   JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );`)
      .then(() => console.log("postgres ready"))
      .catch((e) => {
        ready = g.__nwDbReady = null; // retry on next use
        throw e;
      });
  }
  return ready;
}

export async function loadSession(id: string): Promise<any | null> {
  if (!dbEnabled) return null;
  try {
    await init();
    const r = await getPool().query("SELECT state FROM nw_sessions WHERE session_id = $1", [id]);
    return r.rows[0]?.state ?? null;
  } catch (e: any) {
    console.error("loadSession failed:", e.message);
    return null;
  }
}

// Writes are serialized per session and coalesced: at most one in flight, the latest state wins.
const writers: Map<string, { running: boolean; next: (() => any) | null }> = (g.__nwWriters ??= new Map());

export function saveSession(id: string, snapshot: () => any) {
  if (!dbEnabled) return;
  let w = writers.get(id);
  if (!w) writers.set(id, (w = { running: false, next: null }));
  w.next = snapshot;
  if (w.running) return;
  w.running = true;
  (async () => {
    try {
      await init();
      while (w!.next) {
        const state = JSON.stringify(w!.next());
        w!.next = null;
        await getPool().query(
          `INSERT INTO nw_sessions (session_id, state, updated_at) VALUES ($1, $2, now())
           ON CONFLICT (session_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
          [id, state],
        );
      }
    } catch (e: any) {
      console.error("saveSession failed:", e.message);
      w!.next = null; // drop it; the next processed event saves again (avoids a tight retry loop)
    } finally {
      w!.running = false;
      if (w!.next) saveSession(id, w!.next);
      else writers.delete(id);
    }
  })();
}

export async function loadRule(text: string): Promise<any | null> {
  if (!dbEnabled) return null;
  try {
    await init();
    const r = await getPool().query("SELECT compiled FROM nw_rule_cache WHERE rule_text = $1", [text]);
    return r.rows[0]?.compiled ?? null;
  } catch (e: any) {
    console.error("loadRule failed:", e.message);
    return null;
  }
}

export function saveRule(text: string, compiled: any) {
  if (!dbEnabled) return;
  init()
    .then(() => getPool().query(
      "INSERT INTO nw_rule_cache (rule_text, compiled) VALUES ($1, $2) ON CONFLICT (rule_text) DO NOTHING",
      [text, JSON.stringify(compiled)],
    ))
    .catch((e) => console.error("saveRule failed:", e.message));
}
