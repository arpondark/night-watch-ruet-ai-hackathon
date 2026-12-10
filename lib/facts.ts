// Built-in facts, features (Rule Language §1.5, §1.6, §2) and condition evaluation (§1.3, §1.4).
import { MONEY_OUT } from "./validate";

const OUT = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];
const MIN = 60_000;

export const tsMs = (ts: string) => Date.parse(ts);

/** Dotted-path lookup. Returns undefined for absent or null. */
export function getPath(obj: any, path: string): any {
  let cur = obj;
  for (const p of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur === null ? undefined : cur;
}

type Agg = "count" | "sum" | "max" | "distinct" | "latest" | "since";
interface FeatureSpec {
  types: string[];
  key: string; // shared key path
  win?: number; // minutes; undefined = no window (latest/since)
  inc?: boolean; // current event also counts if it qualifies
  filter?: (e: any) => boolean;
  agg: Agg;
  field?: string; // for sum/max/distinct/latest
}

const failed = (e: any) => e.success === false;
const succeeded = (e: any) => e.success === true;

export const FEATURES: Record<string, FeatureSpec> = {
  "f.agents_90m": { types: ["MFS_CASHOUT"], key: "account_id", win: 90, inc: true, agg: "distinct", field: "agent_id" },
  "f.bills_20m": { types: ["BILL_PAY"], key: "account_id", win: 20, agg: "count" },
  "f.card_30m": { types: ["CARD_TXN"], key: "card_id", win: 30, agg: "count" },
  "f.card_cnt_5m": { types: ["CARD_TXN"], key: "card_id", win: 5, agg: "count" },
  "f.card_count_10m": { types: ["CARD_TXN"], key: "card_id", win: 10, agg: "count" },
  "f.card_max_120m": { types: ["CARD_TXN"], key: "card_id", win: 120, inc: true, agg: "max", field: "amount" },
  "f.card_max_30m": { types: ["CARD_TXN"], key: "card_id", win: 30, agg: "max", field: "amount" },
  "f.card_txn_15m": { types: ["CARD_TXN"], key: "card_id", win: 15, agg: "count" },
  "f.cash_count_60m": { types: ["MFS_CASHOUT"], key: "customer.id", win: 60, agg: "count" },
  "f.cash_max_45m": { types: ["MFS_CASHOUT"], key: "account_id", win: 45, agg: "max", field: "amount" },
  "f.cashouts_10m": { types: ["MFS_CASHOUT"], key: "account_id", win: 10, agg: "count" },
  "f.cp_senders_30m": { types: ["TRANSFER"], key: "counterparty.account_id", win: 30, inc: true, agg: "distinct", field: "account_id" },
  "f.cust_amt_60m": { types: ["TRANSFER", "LOGIN"], key: "customer.id", win: 60, agg: "sum", field: "amount" },
  "f.dev_big_60m": { types: ["TRANSFER", "MFS_CASHOUT"], key: "device_id", win: 60, agg: "count", filter: (e) => typeof e.amount === "number" && e.amount >= 10000 },
  "f.dev_fail_30m": { types: ["LOGIN"], key: "device_id", win: 30, agg: "count", filter: failed },
  "f.dev_people_60m": { types: ["LOGIN", "TRANSFER"], key: "device_id", win: 60, agg: "distinct", field: "customer.id" },
  "f.devices_60m": { types: ["LOGIN"], key: "customer.id", win: 60, agg: "distinct", field: "device_id" },
  "f.failed_25m": { types: ["LOGIN"], key: "customer.id", win: 25, agg: "count", filter: failed },
  "f.last_memo": { types: ["TRANSFER"], key: "account_id", agg: "latest", field: "memo" },
  "f.last_out_memo": { types: ["TRANSFER", "MFS_CASHOUT"], key: "account_id", agg: "latest", field: "memo" },
  "f.last_reset_method": { types: ["PASSWORD_RESET"], key: "customer.id", agg: "latest", field: "method" },
  "f.mins_since_device_change": { types: ["DEVICE_CHANGE"], key: "customer.id", agg: "since" },
  "f.mins_since_fail": { types: ["LOGIN"], key: "customer.id", agg: "since", filter: failed },
  "f.mins_since_login": { types: ["LOGIN"], key: "customer.id", agg: "since", filter: succeeded },
  "f.mins_since_out": { types: OUT, key: "account_id", agg: "since" },
  "f.mins_since_reset": { types: ["PASSWORD_RESET"], key: "customer.id", agg: "since" },
  "f.mins_since_sim_swap": { types: ["SIM_SWAP"], key: "customer.id", agg: "since" },
  "f.new_device": { types: ["DEVICE_CHANGE"], key: "customer.id", agg: "latest", field: "new_device_id" },
  "f.out_cnt_60m": { types: OUT, key: "account_id", win: 60, agg: "count" },
  "f.out_new_sum_90m": { types: ["TRANSFER"], key: "account_id", win: 90, agg: "sum", field: "amount", filter: (e) => getPath(e, "counterparty.first_seen") === undefined },
  "f.out_sum_30m_inc": { types: OUT, key: "account_id", win: 30, inc: true, agg: "sum", field: "amount" },
  "f.payers_60m": { types: ["TRANSFER"], key: "counterparty.account_id", win: 60, agg: "distinct", field: "account_id" },
  "f.senders_15m": { types: ["TRANSFER"], key: "counterparty.account_id", win: 15, inc: true, agg: "distinct", field: "account_id" },
  "f.senders_to_cp_60m": { types: ["TRANSFER"], key: "counterparty.account_id", win: 60, inc: true, agg: "distinct", field: "account_id" },
  "f.small_card_10m": { types: ["CARD_TXN"], key: "card_id", win: 10, agg: "count", filter: (e) => typeof e.amount === "number" && e.amount <= 100 },
  "f.tr_max_60m": { types: ["TRANSFER"], key: "account_id", win: 60, agg: "max", field: "amount" },
};
for (const n of [20, 30, 45, 60])
  FEATURES[`f.failed_logins_${n}m`] = { types: ["LOGIN"], key: "customer.id", win: n, agg: "count", filter: failed };
for (const n of [10, 15, 20, 25, 30])
  FEATURES[`f.out_count_${n}m`] = { types: OUT, key: "account_id", win: n, agg: "count" };
for (const n of [15, 30, 60, 90])
  FEATURES[`f.out_sum_${n}m`] = { types: OUT, key: "account_id", win: n, agg: "sum", field: "amount" };

export const BUILTINS = new Set([
  "account.balance", "txn.hour", "txn.geo_is_home", "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new", "counterparty.first_seen_days", "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
]);

/** Keywords graded in `facts` (everything an enabled rule reads, minus event.*). */
export const isKnownFact = (name: string) => BUILTINS.has(name) || name in FEATURES;

export interface FactContext {
  history: any[]; // processed events of the night, seq order
  balance: number; // available balance of account_id before this event
  confirmedFraud: Set<string>;
}

function computeFeature(spec: FeatureSpec, ev: any, history: any[]): any {
  const kv = getPath(ev, spec.key);
  if (kv === undefined) return undefined;
  const t = tsMs(ev.ts);
  const matches = (e: any) =>
    spec.types.includes(e.type) &&
    getPath(e, spec.key) === kv &&
    (!spec.filter || spec.filter(e));
  const cands: any[] = [];
  for (const e of history) {
    if (!matches(e)) continue;
    if (spec.win !== undefined) {
      const et = tsMs(e.ts);
      if (et < t - spec.win * MIN || et > t) continue;
    }
    cands.push(e);
  }
  if (spec.inc && matches(ev)) cands.push(ev);

  switch (spec.agg) {
    case "count":
      return cands.length;
    case "sum": {
      let s = 0;
      for (const e of cands) {
        const v = getPath(e, spec.field!);
        if (typeof v === "number") s += v;
      }
      return s;
    }
    case "max": {
      let m: number | undefined;
      for (const e of cands) {
        const v = getPath(e, spec.field!);
        if (typeof v === "number" && (m === undefined || v > m)) m = v;
      }
      return m;
    }
    case "distinct": {
      const set = new Set<string>();
      for (const e of cands) {
        const v = getPath(e, spec.field!);
        if (v !== undefined) set.add(typeof v + ":" + JSON.stringify(v));
      }
      return set.size;
    }
    case "latest": {
      const last = cands[cands.length - 1];
      return last ? getPath(last, spec.field!) : undefined;
    }
    case "since": {
      const last = cands[cands.length - 1];
      return last ? Math.floor((t - tsMs(last.ts)) / MIN) : undefined;
    }
  }
}

function dhakaParts(ts: string) {
  const d = new Date(tsMs(ts) + 6 * 3600_000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours() };
}
export function dhakaHourKey(ts: string) {
  const p = dhakaParts(ts);
  return `${p.y}-${p.m}-${p.d}-${p.h}`;
}

/** Value of one fact for the current event, or undefined when missing. */
export function getFact(name: string, ev: any, ctx: FactContext): any {
  if (name.startsWith("event.")) return getPath(ev, name.slice(6));
  const out = MONEY_OUT.has(ev.type);
  const isTransfer = ev.type === "TRANSFER";
  switch (name) {
    case "account.balance":
      return out ? ctx.balance : undefined;
    case "txn.hour":
      return out ? dhakaParts(ev.ts).h : undefined;
    case "txn.geo_is_home": {
      if (!out || getPath(ev, "geo") === undefined) return undefined;
      return ev.geo === getPath(ev, "customer.home_geo");
    }
    case "txn.amount_pct_of_monthly_avg": {
      if (!out || typeof ev.amount !== "number") return undefined;
      const avg = getPath(ev, "customer.avg_monthly_out");
      return Math.floor((ev.amount * 100) / Math.max(1, typeof avg === "number" ? avg : 0));
    }
    case "counterparty.is_new":
      return isTransfer ? getPath(ev, "counterparty.first_seen") === undefined : undefined;
    case "counterparty.first_seen_days": {
      if (!isTransfer) return undefined;
      const fs = getPath(ev, "counterparty.first_seen");
      if (typeof fs !== "string") return undefined;
      const p = dhakaParts(ev.ts);
      const [y, m, d] = fs.split("-").map(Number);
      return Math.round((Date.UTC(p.y, p.m, p.d) - Date.UTC(y, m - 1, d)) / 86400_000);
    }
    case "counterparty.confirmed_fraud":
      return isTransfer ? ctx.confirmedFraud.has(getPath(ev, "counterparty.account_id")) : undefined;
    case "counterparty.mins_since_beneficiary_add": {
      if (!isTransfer) return undefined;
      const cp = getPath(ev, "counterparty.account_id");
      const cust = getPath(ev, "customer.id");
      if (cp === undefined || cust === undefined) return undefined;
      let last: any;
      for (const e of ctx.history)
        if (e.type === "BENEFICIARY_ADD" && getPath(e, "customer.id") === cust && getPath(e, "beneficiary.account_id") === cp)
          last = e;
      return last ? Math.floor((tsMs(ev.ts) - tsMs(last.ts)) / MIN) : undefined;
    }
  }
  const spec = FEATURES[name];
  if (spec) return computeFeature(spec, ev, ctx.history);
  return undefined; // not in the keyword table: missing
}

// ---------- conditions ----------

const scalarType = (v: any) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const sameScalar = (a: any, b: any) => {
  const ta = scalarType(a);
  return ta === scalarType(b) && (ta === "string" || ta === "number" || ta === "boolean") && a === b;
};
const norm = (s: string) => s.normalize("NFC").toLowerCase();

export function evalLeaf(v: any, op: string, val: any): boolean {
  if (op === "is_missing") return v === undefined || v === null;
  if (v === undefined || v === null) return false;
  const vt = scalarType(v);
  if (vt !== "string" && vt !== "number" && vt !== "boolean") return false;
  switch (op) {
    case "eq": return vt === scalarType(val) && v === val;
    case "neq": return vt === scalarType(val) && v !== val;
    case "gt": return vt === "number" && typeof val === "number" && v > val;
    case "gte": return vt === "number" && typeof val === "number" && v >= val;
    case "lt": return vt === "number" && typeof val === "number" && v < val;
    case "lte": return vt === "number" && typeof val === "number" && v <= val;
    case "in": return Array.isArray(val) && val.some((x) => sameScalar(x, v));
    case "not_in": return Array.isArray(val) && !val.some((x) => sameScalar(x, v));
    case "contains_any":
      return vt === "string" && Array.isArray(val) &&
        val.some((x) => typeof x === "string" && norm(v).includes(norm(x)));
  }
  return false;
}

export function evalCond(c: any, get: (name: string) => any): boolean {
  if (!c || typeof c !== "object") return false;
  if (Array.isArray(c.all)) return c.all.every((x: any) => evalCond(x, get));
  if (Array.isArray(c.any)) return c.any.some((x: any) => evalCond(x, get));
  if ("not" in c) return !evalCond(c.not, get);
  if (typeof c.fact === "string") return evalLeaf(get(c.fact), c.op, c.value);
  return false;
}

export function collectFacts(c: any, out: Set<string>) {
  if (!c || typeof c !== "object") return;
  if (Array.isArray(c.all)) c.all.forEach((x: any) => collectFacts(x, out));
  else if (Array.isArray(c.any)) c.any.forEach((x: any) => collectFacts(x, out));
  else if ("not" in c) collectFacts(c.not, out);
  else if (typeof c.fact === "string") out.add(c.fact);
}
