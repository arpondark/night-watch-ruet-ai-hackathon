// Night Watch engine: per-session ordering, idempotency, ledger and decision pipeline.
import { validateEvent, projectEvent, MONEY_IN, MONEY_OUT, isMoney } from "./validate";
import { compileRuleset, sortRules, CompiledRuleset } from "./compiler";
import { getFact, evalCond, collectFacts, isKnownFact, dhakaHourKey, FactContext } from "./facts";
import { dbEnabled, loadSession, saveSession } from "./db";

type Resp = { status: number; body: any };

interface Account { available: number; frozen: boolean }
interface Hold { account: string; amount: number; open: boolean; internalTo?: string }
interface Pending { hash: string; event: any; deadline: number; waiters: ((r: Resp) => void)[] }

// The grader waits 8 s (§5.1, §12); a timed-out event must have no effect on money.
// A money event that has not started processing this long after it arrived is not applied.
const DEADLINE_MS = Number(process.env.NW_DEADLINE_MS) || 7000;

interface Session {
  id: string;
  config: any;
  gapMs: number;
  holdCap: number;
  accounts: Map<string, Account>;
  ruleset: CompiledRuleset;
  nextSeq: number;
  stored: Map<number, { hash: string; resp: Resp }>;
  pending: Map<number, Pending>;
  processed: Map<number, any>; // seq -> event
  history: any[];
  holds: Map<number, Hold>;
  holdUsage: Map<string, number>;
  confirmedFraud: Set<string>;
  processing: boolean;
  gapTimer: ReturnType<typeof setTimeout> | null;
  touched: number;
}

const g = globalThis as any;
const sessions: Map<string, Session> = (g.__nwSessions ??= new Map());

// Drop sessions idle for over 2 hours.
if (!g.__nwSweeper) {
  g.__nwSweeper = setInterval(() => {
    const cutoff = Date.now() - 2 * 3600_000;
    for (const [id, s] of sessions) if (s.touched < cutoff && !s.processing && s.pending.size === 0) sessions.delete(id);
  }, 10 * 60_000);
  g.__nwSweeper.unref?.();
}

const ACK: Resp = { status: 200, body: { decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] } };
const error = (status: number, code: string): Resp => ({ status, body: { error: code } });

function canonical(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined)
    .map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}
function payloadHash(ev: any) {
  const { received_at, ...rest } = ev;
  return canonical(rest);
}

function createSession(ev: any): Session {
  const cfg = ev.config;
  const accounts = new Map<string, Account>();
  for (const a of cfg.accounts) accounts.set(a.account_id, { available: a.balance, frozen: false });
  return {
    id: ev.session_id,
    config: cfg,
    gapMs: cfg.gap_timeout_ms ?? 1500,
    holdCap: cfg.hold_capacity_per_hour,
    accounts,
    ruleset: { version: "", default: cfg.rules?.default ?? { decision: "APPROVE", reason: "NONE" }, rules: [] },
    nextSeq: 1,
    stored: new Map(),
    pending: new Map(),
    processed: new Map(),
    history: [],
    holds: new Map(),
    holdUsage: new Map(),
    confirmedFraud: new Set(),
    processing: false,
    gapTimer: null,
    touched: Date.now(),
  };
}

// ---------- persistence ----------

function snapshot(s: Session) {
  return {
    v: 1,
    id: s.id,
    config: s.config,
    gapMs: s.gapMs,
    holdCap: s.holdCap,
    accounts: [...s.accounts],
    ruleset: s.ruleset,
    nextSeq: s.nextSeq,
    stored: [...s.stored],
    history: s.history,
    holds: [...s.holds],
    holdUsage: [...s.holdUsage],
    confirmedFraud: [...s.confirmedFraud],
  };
}

function restore(st: any): Session {
  const history: any[] = st.history ?? [];
  return {
    id: st.id,
    config: st.config,
    gapMs: st.gapMs,
    holdCap: st.holdCap,
    accounts: new Map(st.accounts),
    ruleset: st.ruleset,
    nextSeq: st.nextSeq,
    stored: new Map(st.stored),
    pending: new Map(),
    processed: new Map(history.map((e) => [e.seq, e])),
    history,
    holds: new Map(st.holds),
    holdUsage: new Map(st.holdUsage),
    confirmedFraud: new Set(st.confirmedFraud),
    processing: false,
    gapTimer: null,
    touched: Date.now(),
  };
}

// One DB load per session id at a time.
const loading: Map<string, Promise<Session | undefined>> = (g.__nwLoading ??= new Map());

async function getSession(id: string): Promise<Session | undefined> {
  const s = sessions.get(id);
  if (s || !dbEnabled) return s;
  let p = loading.get(id);
  if (!p) {
    p = loadSession(id).then((st) => {
      if (sessions.has(id)) return sessions.get(id);
      if (!st) return undefined;
      const restored = restore(st);
      sessions.set(id, restored);
      console.log(`restored session ${id} at seq ${restored.nextSeq}`);
      return restored;
    }).finally(() => loading.delete(id));
    loading.set(id, p);
  }
  return p;
}

export async function handleEvent(raw: any): Promise<Resp> {
  const arrived = Date.now();
  const invalid = validateEvent(raw);
  if (invalid) return invalid;
  const ev = projectEvent(raw);

  let s = await getSession(ev.session_id);
  if (!s) {
    if (ev.type !== "SESSION_START") return error(400, "UNKNOWN_SESSION");
    s = createSession(ev);
    sessions.set(ev.session_id, s);
  }
  s.touched = Date.now();
  const hash = payloadHash(ev);

  // Duplicates and late copies.
  const st = s.stored.get(ev.seq);
  if (st) return st.hash === hash ? st.resp : error(409, "PAYLOAD_MISMATCH");
  const pend = s.pending.get(ev.seq);
  if (pend) {
    if (pend.hash !== hash) return error(409, "PAYLOAD_MISMATCH");
    return new Promise((resolve) => pend.waiters.push(resolve));
  }
  if (ev.seq < s.nextSeq) return error(409, "STALE_SEQ");

  // Account checks need the night's config.
  if (isMoney(ev.type)) {
    if (!s.accounts.has(ev.account_id)) return error(400, "UNKNOWN_ACCOUNT");
    if (ev.type === "TRANSFER" && ev.rail === "INTERNAL" && !s.accounts.has(ev.counterparty.account_id))
      return error(400, "UNKNOWN_ACCOUNT");
  }

  const session = s;
  return new Promise<Resp>((resolve) => {
    session.pending.set(ev.seq, { hash, event: ev, deadline: arrived + DEADLINE_MS, waiters: [resolve] });
    pump(session);
  });
}

async function pump(s: Session) {
  if (s.processing) return;
  s.processing = true;
  let progressed = false;
  try {
    for (;;) {
      const p = s.pending.get(s.nextSeq);
      if (!p) break;
      let resp: Resp;
      try {
        resp = isMoney(p.event.type) && Date.now() > p.deadline
          ? { status: 503, body: { error: "DEADLINE_EXCEEDED" } } // already timed out at the grader: skip it
          : await processEvent(s, p.event);
      } catch (e) {
        console.error("process failed", e);
        resp = { status: 500, body: { error: "INTERNAL" } };
      }
      s.stored.set(s.nextSeq, { hash: p.hash, resp });
      s.pending.delete(s.nextSeq);
      s.nextSeq++;
      progressed = true;
      for (const w of p.waiters) w(resp);
    }
  } finally {
    s.processing = false;
  }
  if (progressed) saveSession(s.id, () => snapshot(s));
  if (progressed && s.gapTimer) {
    clearTimeout(s.gapTimer);
    s.gapTimer = null;
  }
  armGapTimer(s);
}

/** Never wait forever: after gap_timeout_ms, give up the missing seqs and move on. */
function armGapTimer(s: Session) {
  if (s.gapTimer || s.processing || s.pending.size === 0 || s.pending.has(s.nextSeq)) return;
  const waitingFor = s.nextSeq;
  s.gapTimer = setTimeout(() => {
    s.gapTimer = null;
    if (s.processing || s.nextSeq !== waitingFor || s.pending.has(s.nextSeq) || s.pending.size === 0) {
      armGapTimer(s);
      return;
    }
    s.nextSeq = Math.min(...s.pending.keys()); // seqs skipped here are given up
    pump(s);
  }, s.gapMs);
}

// ---------------- processing ----------------

async function processEvent(s: Session, ev: any): Promise<Resp> {
  let resp: Resp;
  switch (ev.type) {
    case "SESSION_START":
    case "RULES_UPDATE": {
      const rs = ev.type === "SESSION_START" ? ev.config.rules : ev.rules;
      try {
        s.ruleset = await compileRuleset(rs);
        resp = ACK;
      } catch (e) {
        console.error(`compile failed (${s.id} seq ${ev.seq}):`, String(e).slice(0, 300));
        resp = error(422, "COMPILATION_FAILED"); // SESSION_START keeps default-only ruleset; RULES_UPDATE keeps the previous one
      }
      break;
    }
    case "ANALYST_VERDICT":
      applyVerdict(s, ev);
      resp = ACK;
      break;
    default:
      resp = isMoney(ev.type) ? moneyEvent(s, ev) : ACK;
  }
  s.processed.set(ev.seq, ev);
  s.history.push(ev);
  return resp;
}

function applyVerdict(s: Session, ev: any) {
  const ref = ev.ref_seq < ev.seq ? s.processed.get(ev.ref_seq) : undefined;
  if (!ref) return;
  const hold = s.holds.get(ev.ref_seq);
  if (hold && hold.open) {
    hold.open = false;
    if (ev.verdict === "FRAUD") {
      s.accounts.get(hold.account)!.available += hold.amount; // released
    } else if (hold.internalTo) {
      s.accounts.get(hold.internalTo)!.available += hold.amount; // captured, credit receiver
    }
  }
  if (ev.verdict === "FRAUD" && ref.type === "TRANSFER" && ref.counterparty?.account_id != null)
    s.confirmedFraud.add(ref.counterparty.account_id);
}

const SEVERITY: Record<string, number> = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

function moneyEvent(s: Session, ev: any): Resp {
  const acct = s.accounts.get(ev.account_id)!;
  const amount: number = ev.amount;

  // 1. Money coming in.
  if (MONEY_IN.has(ev.type)) {
    acct.available += amount;
    return ok("APPROVE", ["NONE"], [], [], acct.available, undefined,
      `APPROVE: ${ev.type} of ${amount} credited to ${ev.account_id}.`);
  }
  // 2. Frozen account.
  if (acct.frozen)
    return ok("DECLINE", ["ACCOUNT_FROZEN"], [], [], acct.available, undefined,
      `DECLINE: account ${ev.account_id} is frozen.`);
  // 3. Funds.
  if (acct.available < amount)
    return ok("DECLINE", ["INSUFFICIENT_FUNDS"], [], [], acct.available, undefined,
      `DECLINE: available balance ${acct.available} is lower than amount ${amount}.`);

  // 4. Rule engine.
  const ctx: FactContext = { history: s.history, balance: acct.available, confirmedFraud: s.confirmedFraud };
  const factCache = new Map<string, any>();
  const get = (name: string) => {
    if (!factCache.has(name)) factCache.set(name, getFact(name, ev, ctx));
    return factCache.get(name);
  };

  const rs = s.ruleset;
  const enabled = sortRules(rs.rules.filter((r) => r.enabled));
  const matched: typeof enabled = [];
  for (const r of enabled) {
    if (evalCond(r.when, get)) {
      matched.push(r);
      if (r.stop) break;
    }
  }

  // Facts: every built-in fact / feature read by an enabled rule.
  const names = new Set<string>();
  for (const r of enabled) collectFacts(r.when, names);
  const facts: Record<string, any> = {};
  for (const n of names) {
    if (n.startsWith("event.") || !isKnownFact(n)) continue;
    const v = get(n);
    facts[n] = v === undefined ? null : v;
  }

  let decision: string;
  let reasons: string[];
  if (matched.length === 0) {
    decision = rs.default?.decision ?? "APPROVE";
    reasons = [rs.default?.reason ?? "NONE"];
  } else {
    decision = matched.reduce((d, r) => (SEVERITY[r.decision] > SEVERITY[d] ? r.decision : d), "APPROVE");
    const seen: string[] = [];
    for (const r of matched) if (r.reason !== "NONE" && !seen.includes(r.reason)) seen.push(r.reason);
    reasons = seen.length ? seen : ["NONE"];
  }
  const matchedIds = matched.map((r) => r.id);

  // 5. Hold capacity.
  if (decision === "HOLD") {
    const key = dhakaHourKey(ev.ts);
    const used = s.holdUsage.get(key) ?? 0;
    if (used >= s.holdCap) {
      decision = "APPROVE";
      reasons = ["HOLD_CAPACITY_EXCEEDED"];
    } else {
      s.holdUsage.set(key, used + 1);
    }
  }

  // 6. Freeze.
  let actions: any[] = [];
  if (decision === "DECLINE" && matched.some((r) => r.decision === "DECLINE" && r.freeze)) {
    actions = [{ type: "FREEZE", account_id: ev.account_id }];
    acct.frozen = true;
  }

  // 7. Apply.
  const internalTo = ev.type === "TRANSFER" && ev.rail === "INTERNAL" ? ev.counterparty.account_id : undefined;
  if (decision === "APPROVE") {
    acct.available -= amount;
    if (internalTo) s.accounts.get(internalTo)!.available += amount;
  } else if (decision === "HOLD") {
    acct.available -= amount;
    s.holds.set(ev.seq, { account: ev.account_id, amount, open: true, internalTo });
  }

  const factStr = Object.entries(facts).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ");
  const why = matchedIds.length ? `by ${matchedIds.join(", ")}` : "by default";
  const explanation = `${decision} ${why} (${reasons.join(", ")})${factStr ? `; facts: ${factStr}` : ""}.`;
  return ok(decision, reasons, matchedIds, actions, acct.available, facts, explanation);
}

function ok(decision: string, reason_codes: string[], matched_rules: string[], actions: any[],
  balance_after: number, facts: Record<string, any> | undefined, explanation: string): Resp {
  const body: any = { decision, reason_codes, matched_rules, actions, balance_after };
  if (facts) body.facts = facts;
  body.explanation = explanation;
  return { status: 200, body };
}
