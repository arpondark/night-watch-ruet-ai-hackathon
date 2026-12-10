// Replays a Night file against a running service and compares graded fields.
// Usage: node scripts/replay.mjs [night.json] [baseUrl]
import fs from "node:fs";

const file = process.argv[2] || "../problem_set/Night_Watch_Night_0.json";
const base = (process.argv[3] || "http://localhost:3000").replace(/\/$/, "");
const night = JSON.parse(fs.readFileSync(file, "utf8"));
const suffix = "-" + Date.now(); // fresh session per run

const GRADED = ["decision", "reason_codes", "matched_rules", "actions", "balance_after", "facts", "error"];
let pass = 0, fail = 0;

async function send(d) {
  const ev = { ...d.event, session_id: d.event.session_id + suffix };
  const t0 = Date.now();
  const res = await fetch(base + "/decide", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ev) });
  const body = await res.json().catch(() => null);
  const ms = Date.now() - t0;
  const problems = [];
  if (res.status !== d.status) problems.push(`status ${res.status} != ${d.status}`);
  for (const k of GRADED) {
    const exp = d.body?.[k], got = body?.[k];
    if (k === "facts") {
      for (const [fk, fv] of Object.entries(exp || {}))
        if (JSON.stringify(got?.[fk] ?? null) !== JSON.stringify(fv)) problems.push(`facts.${fk}: ${JSON.stringify(got?.[fk])} != ${JSON.stringify(fv)}`);
      continue;
    }
    if (exp === undefined) continue;
    if (JSON.stringify(got) !== JSON.stringify(exp)) problems.push(`${k}: ${JSON.stringify(got)} != ${JSON.stringify(exp)}`);
  }
  if (problems.length) { fail++; console.log(`FAIL seq ${d.event.seq} ${d.event.type} (${ms}ms)\n   ` + problems.join("\n   ")); }
  else { pass++; console.log(`ok   seq ${d.event.seq} ${d.event.type} (${ms}ms)`); }
}

const ds = night.deliveries;
for (let i = 0; i < ds.length; ) {
  const d = ds[i];
  if (d.wave === "seq") { await send(d); i++; continue; }
  // a wave: deliveries with the same wave + block are sent together, in file order, slightly staggered
  const group = [];
  while (i < ds.length && ds[i].wave === d.wave && ds[i].block === d.block) group.push(ds[i++]);
  await Promise.all(group.map((x, j) => new Promise((r) => setTimeout(r, j * 30)).then(() => send(x))));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
