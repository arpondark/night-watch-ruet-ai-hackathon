// Request validation (Problem Statement §7, §8.4).

export const EVENT_TYPES = new Set([
  "ANALYST_VERDICT", "BENEFICIARY_ADD", "BILL_PAY", "CARD_TXN", "DEVICE_CHANGE", "LOGIN",
  "MFS_CASHOUT", "PASSWORD_RESET", "REMITTANCE_IN", "RULES_UPDATE", "SALARY_CREDIT",
  "SESSION_END", "SESSION_START", "SIM_SWAP", "TRANSFER",
]);
export const MONEY_IN = new Set(["SALARY_CREDIT", "REMITTANCE_IN"]);
export const MONEY_OUT = new Set(["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"]);
export const isMoney = (t: string) => MONEY_IN.has(t) || MONEY_OUT.has(t);

const SEGMENTS = ["STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL"];
const AGE_BANDS = ["18-25", "26-35", "36-45", "46-59", "60+"];
const RAILS = ["NPSB", "BEFTN", "RTGS", "INTERNAL"];

type Kind =
  | "str" | "int" | "nonneg" | "posint" | "bool" | "ts" | "obj" | "arr" | "dateOrNull"
  | { enum: string[] };
type Spec = [path: string, kind: Kind, optional?: boolean];

export type Invalid = { status: number; body: { error: string } };
const err = (error: string): Invalid => ({ status: 400, body: { error } });

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validDate(y: number, m: number, d: number) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
export function isTimestamp(v: any) {
  if (typeof v !== "string") return false;
  const m = TS_RE.exec(v);
  if (!m) return false;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  return validDate(y, mo, d) && h < 24 && mi < 60 && s < 60;
}
function isDate(v: any) {
  if (typeof v !== "string") return false;
  const m = DATE_RE.exec(v);
  return !!m && validDate(+m[1], +m[2], +m[3]);
}

function typeOk(kind: Kind, v: any): boolean {
  if (typeof kind === "object") return typeof v === "string" && kind.enum.includes(v);
  switch (kind) {
    case "str": return typeof v === "string";
    case "int": return typeof v === "number" && Number.isInteger(v);
    case "nonneg": return typeof v === "number" && Number.isInteger(v) && v >= 0;
    case "posint": return typeof v === "number" && Number.isInteger(v) && v > 0;
    case "bool": return typeof v === "boolean";
    case "ts": return isTimestamp(v);
    case "obj": return typeof v === "object" && v !== null && !Array.isArray(v);
    case "arr": return Array.isArray(v);
    case "dateOrNull": return v === null || isDate(v);
  }
}

const BAD = Symbol("bad");
// Returns undefined if absent, BAD if an intermediate is not an object.
function lookup(obj: any, path: string): any {
  let cur = obj;
  const parts = path.split(".");
  for (let i = 0; i < parts.length; i++) {
    if (cur === undefined || cur === null) return undefined;
    if (typeof cur !== "object" || Array.isArray(cur)) return BAD;
    if (!(parts[i] in cur)) return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

function check(obj: any, specs: Spec[]): Invalid | null {
  for (const [path, kind, optional] of specs) {
    const v = lookup(obj, path);
    if (v === BAD) return err("INVALID_FIELD");
    if (kind === "dateOrNull") {
      // the key is required, null is allowed
      const parent = path.includes(".") ? lookup(obj, path.slice(0, path.lastIndexOf("."))) : obj;
      const key = path.slice(path.lastIndexOf(".") + 1);
      if (!parent || typeof parent !== "object" || !(key in parent)) return err("MISSING_FIELD");
      if (!typeOk(kind, v)) return err("INVALID_FIELD");
      continue;
    }
    if (v === undefined || v === null) {
      if (optional) continue;
      return err("MISSING_FIELD");
    }
    if (!typeOk(kind, v)) return err("INVALID_FIELD");
  }
  return null;
}

const CUSTOMER: Spec[] = [
  ["customer", "obj"],
  ["customer.id", "str"],
  ["customer.segment", { enum: SEGMENTS }],
  ["customer.age_band", { enum: AGE_BANDS }],
  ["customer.account_age_days", "nonneg"],
  ["customer.last_active_days", "nonneg"],
  ["customer.avg_monthly_out", "nonneg"],
  ["customer.home_geo", "str"],
];
const MONEY: Spec[] = [...CUSTOMER, ["account_id", "str"], ["amount", "posint"]];

const TYPE_SPECS: Record<string, Spec[]> = {
  SESSION_START: [
    ["config", "obj"],
    ["config.night_start", "ts"],
    ["config.night_end", "ts"],
    ["config.hold_capacity_per_hour", "nonneg"],
    ["config.gap_timeout_ms", "nonneg"],
    ["config.accounts", "arr"],
    ["config.rules", "obj"],
  ],
  SESSION_END: [],
  RULES_UPDATE: [["rules", "obj"]],
  ANALYST_VERDICT: [["ref_seq", "int"], ["verdict", { enum: ["FRAUD", "LEGIT"] }]],
  BENEFICIARY_ADD: [
    ...CUSTOMER, ["beneficiary", "obj"], ["beneficiary.account_id", "str"],
    ["beneficiary.bank", "str"], ["beneficiary.name", "str"],
  ],
  BILL_PAY: [...MONEY, ["biller_category", "str"]],
  CARD_TXN: [
    ...MONEY, ["card_id", "str"], ["merchant", "obj"], ["merchant.id", "str"],
    ["merchant.category", "str"], ["merchant.country", "str"],
    ["entry_mode", { enum: ["ONLINE", "POS"] }],
  ],
  DEVICE_CHANGE: [...CUSTOMER, ["old_device_id", "str"], ["new_device_id", "str"]],
  LOGIN: [...CUSTOMER, ["device_id", "str"], ["geo", "str"], ["success", "bool"]],
  MFS_CASHOUT: [...MONEY, ["agent_id", "str"], ["geo", "str"], ["memo", "str", true]],
  PASSWORD_RESET: [...CUSTOMER, ["device_id", "str"], ["method", "str"]],
  REMITTANCE_IN: [...MONEY, ["source_country", "str"]],
  SALARY_CREDIT: [...MONEY, ["source", "str"]],
  SIM_SWAP: [...CUSTOMER],
  TRANSFER: [
    ...MONEY, ["rail", { enum: RAILS }], ["device_id", "str"], ["geo", "str"],
    ["counterparty", "obj"], ["counterparty.account_id", "str"], ["counterparty.bank", "str"],
    ["counterparty.name", "str"], ["counterparty.first_seen", "dateOrNull"], ["memo", "str", true],
  ],
};

const ENVELOPE = ["session_id", "seq", "type", "ts", "received_at"];
const CONFIG_KEYS = ["night_start", "night_end", "hold_capacity_per_hour", "gap_timeout_ms", "accounts", "rules"];

/**
 * Copy of a valid event with only the fields the schema lists (§7.2: other fields must be ignored),
 * so unlisted fields affect neither decisions nor duplicate detection.
 */
export function projectEvent(ev: any): any {
  const paths = [...ENVELOPE, ...TYPE_SPECS[ev.type].map(([p]) => p)];
  const out: any = {};
  for (const path of paths) {
    if (paths.some((q) => q.startsWith(path + "."))) continue; // a block: copy its listed children only
    const parts = path.split(".");
    let src = ev;
    for (const k of parts.slice(0, -1)) src = src?.[k];
    const last = parts[parts.length - 1];
    if (!src || typeof src !== "object" || !(last in src)) continue;
    let dst = out;
    for (const k of parts.slice(0, -1)) dst = dst[k] ??= {};
    dst[last] = src[last];
  }
  if (ev.type === "SESSION_START") {
    const cfg: any = {};
    for (const k of CONFIG_KEYS) if (k in ev.config) cfg[k] = ev.config[k];
    cfg.accounts = ev.config.accounts.map((a: any) => ({ account_id: a.account_id, customer_id: a.customer_id, balance: a.balance }));
    out.config = cfg;
  }
  return out;
}

/** Stateless validation. Returns an error response or null. */
export function validateEvent(ev: any): Invalid | null {
  const env = check(ev, [
    ["session_id", "str"],
    ["seq", "posint"],
    ["type", "str"],
  ]);
  if (env) return env;
  if (!EVENT_TYPES.has(ev.type)) return err("UNKNOWN_TYPE");
  const env2 = check(ev, [["ts", "ts"], ["received_at", "ts"]]);
  if (env2) return env2;
  if (Date.parse(ev.received_at) < Date.parse(ev.ts)) return err("INVALID_FIELD");
  const typeErr = check(ev, TYPE_SPECS[ev.type]);
  if (typeErr) return typeErr;
  if (ev.type === "SESSION_START") {
    for (const a of ev.config.accounts) {
      const e = check({ a }, [["a", "obj"], ["a.account_id", "str"], ["a.customer_id", "str"], ["a.balance", "int"]]);
      if (e) return e;
    }
  }
  return null;
}
