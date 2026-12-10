// Builds postman/NightWatch.postman_collection.json from a Night file.
// Usage: node scripts/make-postman.mjs [night.json] [baseUrl]
import fs from "node:fs";

const file = process.argv[2] || "problem_set/Night_Watch_Night_0.json";
const baseUrl = process.argv[3] || "https://ng-watch.vercel.app";
const night = JSON.parse(fs.readFileSync(file, "utf8"));

// Shared checker at collection level: each /decide request stores its expected answer in "nwExpected".
const CHECKER = `
const expRaw = pm.variables.get("nwExpected");
if (expRaw) {
  const { status: expStatus, body: expBody } = JSON.parse(expRaw);
  const GRADED = ["decision", "reason_codes", "matched_rules", "actions", "balance_after", "error"];
  pm.test("status " + expStatus, () => pm.response.to.have.status(expStatus));
  pm.test("responds within 8 s", () => pm.expect(pm.response.responseTime).to.be.below(8000));
  let body = null;
  pm.test("body is JSON", () => { body = pm.response.json(); });
  if (body) {
    for (const k of GRADED) {
      if (expBody[k] === undefined) continue;
      pm.test(k + " = " + JSON.stringify(expBody[k]), () => pm.expect(body[k]).to.eql(expBody[k]));
    }
    for (const [fk, fv] of Object.entries(expBody.facts || {}))
      pm.test("facts." + fk + " = " + JSON.stringify(fv), () => pm.expect((body.facts || {})[fk]).to.eql(fv));
  }
}`.trim();

const json = (o) => JSON.stringify(o, null, 2);
const lines = (s) => s.split("\n");

function decide(name, body, expStatus, expBody, { raw, prerequest, description } = {}) {
  const pre = [`pm.variables.set("nwExpected", ${JSON.stringify(JSON.stringify({ status: expStatus, body: expBody }))});`];
  if (prerequest) pre.push(...lines(prerequest));
  const event = [{ listen: "prerequest", script: { type: "text/javascript", exec: pre } }];
  return {
    name,
    event,
    request: {
      method: "POST",
      header: [{ key: "Content-Type", value: "application/json" }],
      body: { mode: "raw", raw: raw ?? json(body), options: { raw: { language: "json" } } },
      url: { raw: "{{baseUrl}}/decide", host: ["{{baseUrl}}"], path: ["decide"] },
      ...(description ? { description } : {}),
    },
  };
}

const withSession = (ev, v = "sessionId") => ({ ...ev, session_id: `{{${v}}}` });
const byseq = Object.fromEntries(night.deliveries.map((d) => [d.event.seq, d]));

// 1. Night 0, in seq order (the runner is sequential, so the out-of-order wave is covered in folder 3).
const nightItems = [...night.deliveries]
  .sort((a, b) => a.event.seq - b.event.seq)
  .map((d) =>
    decide(`seq ${d.event.seq} ${d.event.type}`, withSession(d.event), d.status, d.body, {
      prerequest:
        d.event.seq === 1
          ? `pm.collectionVariables.set("sessionId", "${d.event.session_id}-" + Date.now());`
          : undefined,
    }),
  );

// 2. Duplicates of Night 0 (same session, after the night has run).
const s6 = byseq[6];
const dupItems = [
  decide("duplicate seq 6 → same answer as first time", withSession(s6.event), s6.status, s6.body),
  decide(
    "seq 6 with changed amount → 409 PAYLOAD_MISMATCH",
    withSession({ ...s6.event, amount: s6.event.amount + 1 }),
    409,
    { error: "PAYLOAD_MISMATCH" },
  ),
];

// 3. Ordering: fresh session, seq 3 arrives before seq 2.
const start = byseq[1].event;
const login = byseq[2].event;
const gap = start.config.gap_timeout_ms;
const orderItems = [
  decide("seq 1 SESSION_START", withSession(start, "edgeSession"), 200, byseq[1].body, {
    prerequest: `pm.collectionVariables.set("edgeSession", "EDGE-" + Date.now());`,
  }),
  decide(
    `seq 3 LOGIN before seq 2 → ACK after the ${gap} ms gap timeout`,
    withSession({ ...login, seq: 3 }, "edgeSession"),
    200,
    byseq[2].body,
    { description: `seq 2 never arrives, so the service waits gap_timeout_ms (${gap} ms), gives up on it and answers seq 3.` },
  ),
  decide("late seq 2 → 409 STALE_SEQ", withSession(login, "edgeSession"), 409, { error: "STALE_SEQ" }),
  decide(
    "seq 4 TRANSFER from unknown account → 400 UNKNOWN_ACCOUNT",
    withSession({ ...s6.event, seq: 4, account_id: "A-999" }, "edgeSession"),
    400,
    { error: "UNKNOWN_ACCOUNT" },
  ),
];

// 4. Validation errors (§8.4). Validation runs before the session lookup.
const bad = (name, ev, code) => decide(name, withSession(ev), 400, { error: code });
const { seq: _omit, ...noSeq } = login;
const validationItems = [
  decide("body is not JSON → MALFORMED_JSON", null, 400, { error: "MALFORMED_JSON" }, { raw: "{ this is not json" }),
  decide("body is an array → MALFORMED_JSON", null, 400, { error: "MALFORMED_JSON" }, { raw: "[1, 2, 3]" }),
  bad("seq missing → MISSING_FIELD", noSeq, "MISSING_FIELD"),
  bad("customer.id is null → MISSING_FIELD", { ...login, customer: { ...login.customer, id: null } }, "MISSING_FIELD"),
  bad("type FOO → UNKNOWN_TYPE", { ...login, type: "FOO" }, "UNKNOWN_TYPE"),
  bad("amount 150.5 → INVALID_FIELD", { ...s6.event, amount: 150.5 }, "INVALID_FIELD"),
  bad("amount 0 → INVALID_FIELD", { ...s6.event, amount: 0 }, "INVALID_FIELD"),
  bad("rail SWIFT → INVALID_FIELD", { ...s6.event, rail: "SWIFT" }, "INVALID_FIELD"),
  bad("timestamp without +06:00 → INVALID_FIELD", { ...login, ts: "2026-12-10T22:40:00Z" }, "INVALID_FIELD"),
  decide(
    "event for a session with no SESSION_START → UNKNOWN_SESSION",
    { ...login, session_id: "NO-SUCH-{{$timestamp}}" },
    400,
    { error: "UNKNOWN_SESSION" },
  ),
];

const collection = {
  info: {
    name: "Night Watch /decide",
    description:
      `Generated by scripts/make-postman.mjs from ${file.split(/[\\/]/).pop()} (night ${night.night}).\n` +
      "Run the whole collection in order with the Collection Runner. Every run uses fresh session ids.",
    schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
  },
  event: [{ listen: "test", script: { type: "text/javascript", exec: lines(CHECKER) } }],
  variable: [
    { key: "baseUrl", value: baseUrl },
    { key: "sessionId", value: "" },
    { key: "edgeSession", value: "" },
  ],
  item: [
    {
      name: "0 Health",
      item: [
        {
          name: "GET /health",
          event: [{ listen: "prerequest", script: { type: "text/javascript", exec: ['pm.variables.unset("nwExpected");'] } },
                  { listen: "test", script: { type: "text/javascript", exec: [
            'pm.test("status 200", () => pm.response.to.have.status(200));',
            'pm.test("{\\"status\\":\\"ok\\"}", () => pm.expect(pm.response.json()).to.eql({ status: "ok" }));',
          ] } }],
          request: { method: "GET", url: { raw: "{{baseUrl}}/health", host: ["{{baseUrl}}"], path: ["health"] } },
        },
      ],
    },
    { name: `1 Night 0 (${night.night})`, item: nightItems },
    { name: "2 Duplicates", item: dupItems },
    { name: "3 Ordering and accounts", item: orderItems },
    { name: "4 Validation errors", item: validationItems },
  ],
};

fs.mkdirSync("postman", { recursive: true });
const out = "postman/NightWatch.postman_collection.json";
fs.writeFileSync(out, json(collection) + "\n");
console.log(`wrote ${out}`);
