// Compiles the desk's spoken English rules into exact rules (Rule Language §1) using Claude.
import Anthropic from "@anthropic-ai/sdk";
import { loadRule, saveRule } from "./db";

export interface CompiledRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: any;
  decision: "APPROVE" | "HOLD" | "DECLINE";
  reason: string;
  freeze: boolean;
  stop: boolean;
}
export interface CompiledRuleset {
  version: string;
  default: { decision: string; reason: string };
  rules: CompiledRule[]; // sorted: priority asc, then id codepoint asc
}

const MODEL = process.env.NW_MODEL || "claude-opus-5-5";
const EFFORT = (process.env.NW_EFFORT || "low") as "low" | "medium" | "high";
const TIMEOUT_MS = Number(process.env.NW_COMPILE_TIMEOUT_MS || 7000);

let client: Anthropic | null = null;
const getClient = () => (client ??= new Anthropic({ maxRetries: 0, timeout: TIMEOUT_MS }));

const SYSTEM = `You translate one spoken fraud rule of Byte City Bank into an exact JSON rule. Output ONLY one JSON object, no prose, no code fences:
{"when": <condition>, "decision": "APPROVE"|"HOLD"|"DECLINE", "reason": <reason>, "freeze": true|false, "stop": true|false}

condition = {"fact": <keyword>, "op": <op>, "value": <value>} | {"all": [condition,...]} | {"any": [condition,...]} | {"not": condition}
ops: eq, neq, gt, gte, lt, lte, in, not_in, contains_any, is_missing (value null).
reason: ACCOUNT_TAKEOVER, MULE_ACTIVITY, SOCIAL_ENGINEERING_SCAM, CARD_TESTING, DORMANT_REACTIVATION, NONE.

WORDING CONVENTIONS (exact):
- "X or more"/"at least X" = gte. "X or less"/"no more than X" = lte. "more than X" = gt. "less than X" = lt.
- "is not equal to"/"is something other than" = neq. "it is not the case that ..." = {"not": ...} over the whole group it covers. "is missing or null" = is_missing.
- "is one of" = in; "is none of" = not_in (also for one element). "contains any of these, ignoring case: ..." = contains_any. Keep every list element in order, exactly as quoted (case, spacing, Bangla kept).
- "both A and B", "all of these", "three things: ..." = all. "either A or B", "any one of these" = any. An empty list/group is said explicitly, e.g. "all of an empty list of conditions" = {"all": []}, "one of an empty list of values" = {"op":"in","value":[]}.
- Numbers appear in digits; use them as JSON integers. Quoted text values are JSON strings exactly as quoted. Booleans true/false, null is null.
- When the text names a value's type that differs from the fact ("the number 1", "the string \\"7000\\""), use exactly that JSON type (e.g. 1 or "7000"), even though it will never match.
- Published enums in plain words map to their exact value: e.g. "sent by RTGS" -> event.rail eq "RTGS"; "elderly customers" -> event.customer.segment eq "ELDERLY"; "aged 60 or more" -> event.customer.age_band eq "60+"; "online" -> event.entry_mode eq "ONLINE"; "at a point of sale" -> "POS"; "a transfer" (as the event kind) -> event.type eq "TRANSFER".
- Outcome: "approve it"/"hold it"/"decline it" = decision. "as an account takeover" ACCOUNT_TAKEOVER, "as mule activity" MULE_ACTIVITY, "as a social engineering scam" SOCIAL_ENGINEERING_SCAM, "as card testing" CARD_TESTING, "as a dormant reactivation" DORMANT_REACTIVATION, "with no fraud reason" NONE. "freeze the account" -> freeze true, else false. "don't check any further rules" -> stop true; "keep checking the rest" -> stop false.
- Every part of the condition is said, nothing extra. Never add conditions of your own. Enforce the text literally even if it looks like a mistake.
- If the text refers to something the keyword table does NOT define (e.g. a risk score, or a count over a window that is not listed such as failed logins in 50 minutes), still emit a leaf with an invented fact name starting with "undefined." (e.g. "undefined.failed_logins_50m"); it counts as missing.

KEYWORDS (pick the single one whose meaning fits exactly; pay attention to: which event types count, the key (same account / customer / card / device / payee account), the window, and whether the current event also counts):
Event fields: event.type, event.amount, event.account_id, event.customer.id, event.customer.segment (STUDENT,SALARIED,BUSINESS,ELDERLY,EXPAT_FAMILY,GENERAL), event.customer.age_band (18-25,26-35,36-45,46-59,60+), event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo, event.geo, event.device_id, event.rail (NPSB,BEFTN,RTGS,INTERNAL), event.memo, event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen, event.agent_id, event.card_id, event.merchant.id, event.merchant.category, event.merchant.country, event.entry_mode (ONLINE,POS), event.biller_category, event.source, event.source_country, event.success, event.old_device_id, event.new_device_id, event.method, event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name, event.ref_seq, event.verdict.
Event type values: LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT (MFS cash-out), CARD_TXN (card payment), BILL_PAY (bill payment), SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT.
Built-in facts:
- account.balance: what the customer could still spend from the account just before this event.
- txn.hour: hour on a Dhaka clock when the event happened, 0-23.
- txn.geo_is_home: whether the event's place is exactly the customer's home city/district (boolean).
- txn.amount_pct_of_monthly_avg: floor(amount*100/max(1, average monthly outgoing)) - amount as a percentage of the monthly average.
- counterparty.is_new: transfer to a payee this customer has never paid before (boolean).
- counterparty.first_seen_days: how many days ago (Dhaka calendar) the customer first paid this payee.
- counterparty.confirmed_fraud: analysts have confirmed this payee as a fraudster (boolean).
- counterparty.mins_since_beneficiary_add: full minutes since this customer last added this payee as a beneficiary.
Features ("outgoing payments" always = transfers, MFS cash-outs, card payments or bill payments; windows include both ends; "current does not count" unless stated):
- f.agents_90m: number of different MFS agents among MFS cash-outs of the same account in the 90 minutes before this event, current also counts.
- f.bills_20m: number of earlier bill payments of the same account in the 20 minutes before.
- f.card_30m: number of earlier card payments of the same card in the 30 minutes before.
- f.card_cnt_5m: number of earlier card payments of the same card in the 5 minutes before.
- f.card_count_10m: number of earlier card payments of the same card in the 10 minutes before.
- f.card_txn_15m: number of earlier card payments of the same card in the 15 minutes before.
- f.card_max_120m: largest amount among card payments of the same card in the 120 minutes before, current also counts.
- f.card_max_30m: largest amount among earlier card payments of the same card in the 30 minutes before (current not counted).
- f.small_card_10m: number of earlier card payments of the same card with amount at most 100 in the 10 minutes before.
- f.cash_count_60m: number of earlier MFS cash-outs of the same CUSTOMER in the 60 minutes before.
- f.cash_max_45m: largest amount among earlier MFS cash-outs of the same account in the 45 minutes before.
- f.cashouts_10m: number of earlier MFS cash-outs of the same account in the 10 minutes before.
- f.cp_senders_30m: number of different sending accounts among transfers to the same payee account in the 30 minutes before, current also counts.
- f.senders_15m: number of different sending accounts among transfers to the same payee account in the 15 minutes before, current also counts.
- f.senders_to_cp_60m: number of different sending accounts among transfers to the same payee account in the 60 minutes before, current also counts.
- f.payers_60m: number of different sending accounts among EARLIER transfers to the same payee account in the 60 minutes before, current does NOT count.
- f.cust_amt_60m: sum of amounts over earlier transfers or logins of the same customer in the 60 minutes before.
- f.dev_big_60m: number of earlier transfers or MFS cash-outs from the same device with amount at least 10000 in the 60 minutes before.
- f.dev_fail_30m: number of earlier failed logins on the same device in the 30 minutes before.
- f.dev_people_60m: number of different customers among earlier logins or transfers on the same device in the 60 minutes before.
- f.devices_60m: number of different devices among earlier logins of the same customer in the 60 minutes before.
- f.failed_25m: number of earlier failed logins of the same customer in the 25 minutes before.
- f.failed_logins_20m, f.failed_logins_30m, f.failed_logins_45m, f.failed_logins_60m: number of earlier failed logins of the same customer in the N minutes before (only N = 20, 30, 45, 60 exist; 25 is f.failed_25m).
- f.last_memo: memo of the latest earlier transfer of the same account.
- f.last_out_memo: memo of the latest earlier transfer or MFS cash-out of the same account.
- f.last_reset_method: method of the customer's latest earlier password reset.
- f.mins_since_device_change: whole minutes since the customer's latest device change.
- f.mins_since_fail: whole minutes since the customer's latest failed login.
- f.mins_since_login: whole minutes since the customer's latest successful login.
- f.mins_since_out: whole minutes since the account's latest outgoing payment.
- f.mins_since_reset: whole minutes since the customer's latest password reset.
- f.mins_since_sim_swap: whole minutes since the customer's latest SIM swap ("SIM was swapped 60 minutes ago or less" -> f.mins_since_sim_swap lte 60).
- f.new_device: the new device id of the customer's latest device change.
- f.out_cnt_60m: number of earlier outgoing payments of the same account in the 60 minutes before.
- f.out_count_10m, f.out_count_15m, f.out_count_20m, f.out_count_25m, f.out_count_30m: number of earlier outgoing payments of the same account in the N minutes before (60 is f.out_cnt_60m).
- f.out_new_sum_90m: sum of amounts of earlier transfers of the same account to payees never paid before (first-seen missing or null) in the 90 minutes before.
- f.out_sum_30m_inc: sum of amounts of outgoing payments of the same account in the 30 minutes before, current also counts.
- f.out_sum_15m, f.out_sum_30m, f.out_sum_60m, f.out_sum_90m: sum of amounts of earlier outgoing payments of the same account in the N minutes before (current not counted).
- f.tr_max_60m: largest amount among earlier transfers of the same account in the 60 minutes before.

EXAMPLE
Text: "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules."
Output: {"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true,"stop":true}
Text: "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."
Output: {"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false,"stop":false}`;

const OPS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any", "is_missing"]);
const DECISIONS = new Set(["APPROVE", "HOLD", "DECLINE"]);
const REASONS = new Set(["ACCOUNT_TAKEOVER", "MULE_ACTIVITY", "SOCIAL_ENGINEERING_SCAM", "CARD_TESTING", "DORMANT_REACTIVATION", "NONE"]);

function validCond(c: any, depth = 0): boolean {
  if (!c || typeof c !== "object" || Array.isArray(c) || depth > 12) return false;
  if ("all" in c) return Array.isArray(c.all) && c.all.every((x: any) => validCond(x, depth + 1));
  if ("any" in c) return Array.isArray(c.any) && c.any.every((x: any) => validCond(x, depth + 1));
  if ("not" in c) return validCond(c.not, depth + 1);
  if (typeof c.fact !== "string" || !OPS.has(c.op)) return false;
  if (!("value" in c)) c.value = null;
  return true;
}

function extractJson(text: string): any {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("no JSON in model output");
  return JSON.parse(text.slice(start, end + 1));
}

const PROVIDER = (process.env.NW_PROVIDER || "deepseek").toLowerCase();
const DEEPSEEK_URL = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com";
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || "deepseek-chat";

async function callDeepSeek(text: string): Promise<string> {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("DEEPSEEK_API_KEY is not set");
  const res = await fetch(`${DEEPSEEK_URL.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({
      model: DEEPSEEK_MODEL,
      temperature: 0,
      max_tokens: 2000,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: `Text: ${JSON.stringify(text)}\nOutput (JSON):` },
      ],
    }),
  });
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  return data?.choices?.[0]?.message?.content ?? "";
}

async function callModel(text: string): Promise<any> {
  const out = PROVIDER === "anthropic" ? await callClaude(text) : await callDeepSeek(text);
  const r = extractJson(out);
  if (!validCond(r.when) || !DECISIONS.has(r.decision) || !REASONS.has(r.reason) ||
      typeof r.stop !== "boolean")
    throw new Error("invalid compiled rule: " + out);
  return { when: r.when, decision: r.decision, reason: r.reason, freeze: r.decision === "DECLINE" && r.freeze === true, stop: r.stop };
}

async function callClaude(text: string): Promise<string> {
  const response: any = await (getClient().beta.messages.create as any)({
    model: MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: EFFORT },
    system: SYSTEM,
    messages: [{ role: "user", content: `Text: ${JSON.stringify(text)}\nOutput:` }],
  });
  if (response.stop_reason === "refusal") throw new Error("model refused");
  return response.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
}

// Same text always means the same rule: cache across sessions.
const g = globalThis as any;
const cache: Map<string, Promise<any>> = (g.__nwRuleCache ??= new Map());

// Optional: preload known translations ({ "<rule text>": {when, decision, reason, freeze, stop} }).
if (!g.__nwFixturesLoaded) {
  g.__nwFixturesLoaded = true;
  const file = process.env.NW_RULE_FIXTURES;
  if (file) {
    try {
      const fx = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
      for (const [text, rule] of Object.entries(fx)) cache.set(text, Promise.resolve(rule));
      console.log(`loaded ${Object.keys(fx).length} rule fixtures`);
    } catch (e) {
      console.warn("could not load rule fixtures:", e);
    }
  }
}

function compileText(text: string): Promise<any> {
  let p = cache.get(text);
  if (!p) {
    p = (async () => {
      const saved = await loadRule(text);
      if (saved) return saved;
      const compiled = await callModel(text).catch(async (e) => {
        console.warn("compile retry:", String(e).slice(0, 200));
        return callModel(text);
      });
      saveRule(text, compiled);
      return compiled;
    })();
    cache.set(text, p);
    p.catch(() => cache.delete(text));
  }
  return p;
}

export function sortRules<T extends { priority: number; id: string }>(rules: T[]): T[] {
  return [...rules].sort((a, b) => a.priority - b.priority || compareCodePoints(a.id, b.id));
}

/** Orders strings by Unicode code point (Rule Language §1.2), not by UTF-16 unit as `<` does. */
export function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

/** Throws if the ruleset cannot be compiled. */
export async function compileRuleset(rs: any): Promise<CompiledRuleset> {
  const rules = Array.isArray(rs?.rules) ? rs.rules : [];
  const deadline = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("compile deadline")), TIMEOUT_MS + 300));
  const compiled = await Promise.race([
    Promise.all(
      rules.map(async (r: any) => {
        // Disabled rules are skipped completely; no need to compile them.
        const body = r.enabled ? await compileText(String(r.text ?? "")) : { when: { any: [] }, decision: "APPROVE", reason: "NONE", freeze: false, stop: false };
        return { id: String(r.id), priority: Number(r.priority), enabled: !!r.enabled, ...body } as CompiledRule;
      }),
    ),
    deadline,
  ]);
  return { version: String(rs?.version ?? ""), default: rs?.default ?? { decision: "APPROVE", reason: "NONE" }, rules: sortRules(compiled) };
}
