# Night Watch: real-time rule engine (Next.js)

## Team

- **Team:** Biroher_Joddha
- **Institution:** United International University
- **Members:** Md Shazan Mahmud Arpon, Rafiur Rahman, Md Sazzad Hossain Sazid
- **Event:** AI Hackathon (preliminary round), reference `RCF27-HACK-QB500Z`
- **Status:** Registered (submitted Wed, 2 Dec 2026, 6:37 pm BST)

Endpoints: `GET /health` returns `{"status":"ok"}`; `POST /decide` takes one event and returns one decision.

**Live base URL:** <https://ng-watch.vercel.app>

## Tech stack

- **Runtime:** Node.js, TypeScript 7
- **Framework:** Next.js 16 (App Router route handlers for `/health` and `/decide`), React 19
- **Database (optional):** PostgreSQL via `pg`, for session persistence and the compiled-rule cache
- **Hosting:** Vercel
- **Testing:** `scripts/replay.mjs` (replays a Night file), Postman/Newman collection in `postman/`

## AI models and coding assistants used

- **Rule compilation at runtime:** DeepSeek `deepseek-chat` (default, OpenAI-compatible API) turns each spoken English
  rule into a JSON rule. Anthropic Claude (`claude-opus-5-5` via `@anthropic-ai/sdk`) can be used instead with `NW_PROVIDER=anthropic`.
- **Coding assistants:** Claude Code (Anthropic, Claude Opus 5.5) helped write code, tests, the Postman collection and this README;
  OpenAI Codex was used to audit the solution against the problem statement.

## How it works
- `lib/validate.ts`: request validation (400 MALFORMED_JSON / MISSING_FIELD / INVALID_FIELD / UNKNOWN_TYPE).
- `lib/engine.ts`: per-session state (balances, holds, freezes, history). Events are processed strictly in `seq` order.
  An out-of-order event waits; a missing seq is given up after `gap_timeout_ms` (a late copy then gets 409 STALE_SEQ).
  Duplicates replay the stored response (409 PAYLOAD_MISMATCH if the payload differs). Decision pipeline per §10.2:
  money-in → frozen → funds → rules → hold capacity (per Dhaka hour) → freeze → apply. Analyst verdicts release or capture holds
  and mark confirmed-fraud payees.
- `lib/facts.ts`: every built-in fact and feature of the keyword table, plus the condition evaluator (strict types, missing = false).
- `lib/compiler.ts`: turns each spoken English rule into an exact JSON rule with DeepSeek (`deepseek-chat`, or Claude via `NW_PROVIDER=anthropic`), one call per rule
  in parallel, cached by text. On failure the event returns 422 COMPILATION_FAILED (the night continues, per §1.8).

## Run
```bash
npm install
cp .env.example .env.local   # then put your DEEPSEEK_API_KEY in .env.local
npm run build && npm start          # PORT env var respected (default 3000)
npm run replay -- problem_set/Night_Watch_Night_0.json http://localhost:3000
```
Optional env (see `.env.example`): `NW_PROVIDER`, `DEEPSEEK_MODEL`, `DEEPSEEK_BASE_URL`, `NW_COMPILE_TIMEOUT_MS` (default 7000),
`NW_DEADLINE_MS` (default 7000: a money event not started this long after arrival is not applied, since the grader times out at 8 s),
`NW_RULE_FIXTURES` (JSON file `{ "<rule text>": compiledRule }` to preload translations, e.g. `scripts/fixtures.p03.json`).

## Postman
Import `postman/NightWatch.postman_collection.json` and run it with the Collection Runner (set the `baseUrl` variable first).
It covers Night 0, duplicates, out-of-order and stale seqs, and the §8.4 error codes. Regenerate it with `node scripts/make-postman.mjs`.

## Deploy
State is in memory, so run exactly **one long-lived Node instance** (Render / Railway / Fly.io / a VPS).
Do not use serverless (e.g. Vercel functions): requests of one night would land on different instances.
Build: `npm install && npm run build`; start: `npm start`; set `DEEPSEEK_API_KEY` as an environment variable on the host.

## Database (Postgres)
Set `DATABASE_URL` to enable persistence (tables `nw_sessions` and `nw_rule_cache` are created automatically).
- Memory stays the working copy, so decisions stay fast and race-free; after every processed event the session
  (balances, holds, freezes, history, stored responses, ruleset) is written behind to `nw_sessions` as JSONB.
- After a restart, a session is reloaded from Postgres when its next event arrives, so in-progress nights continue.
- Compiled rules are stored in `nw_rule_cache`, so a restart does not re-call the LLM.
- Without `DATABASE_URL` the service runs in memory only.
Free hosted options: Render Postgres, Neon, Supabase (SSL is used automatically for non-localhost URLs).
