# Claude Final Stability Review — dispatch-stability-fix candidate

**Verdict: PASS**

Reviewed at `/Users/thomaslin/Documents/Work/投资/my-agents-tasks/dispatch-stability-fix` (base f09d3f2, working-tree candidate). Independent re-review; the prior session produced no final verdict on the old source, so none is carried over. No production services, Room messages, real credentials, or home config were touched; nothing committed or merged; no ledger/state was created in the checkout (`git status` clean of `.state`).

## 1. Claims verified in code and by execution

| Claim | Source evidence | Executed proof |
|---|---|---|
| `room_say` requires a stable `request_id` | `server.mjs:86` regex gate `^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$`, schema `required:['message','request_id']`, `additionalProperties:false` | `test_dispatch_stress.cjs` 'missing IDs fail without dispatch' → `isError`, CLI count 0 |
| Bound or explicit seat required | `server.mjs:87` `if (!seat) throw` | same suite spoofed-seat + unbound rejection; my adapted `test_claude_mcp_server_stability.cjs` asserts configured seat is always applied |
| Pending intent persisted before CLI; receipt after success | `delivery.mjs` claim: `BEGIN IMMEDIATE` → insert `'pending'` → **COMMIT before runCLI**; complete only after `JSON.parse(result)?.message?.id` | `test_delivery.cjs` 8-process race: exactly 1 claimed, 7 blocked |
| Same key/body replays receipt; never re-dispatches | cached path returns stored result | stress: lost-HTTP retry after disconnect **and after restart** → identical receipt, CLI count stays 1 |
| Concurrent / uncertain / crashed writes never auto-replay | second claim sees `'pending'` → refuse; any post-claim failure leaves the row pending | stress: 20 concurrent → 1 dispatch; SIGKILL between dispatch and receipt → restart retry blocked, count stays 1; hung CLI real 30 s timeout → stays deduplicated, server usable |
| Different body under same key refused | `body_hash` mismatch check inside the IMMEDIATE transaction | stress + my suite: refusal with zero CLI calls |
| OAuth expiry boundary rejects `expires <= now` | `oauth.mjs` five comparisons flipped `<`→`<=` plus the boot backfill `>=`→`>` — all consistent call sites | `test_oauth_stability.cjs` 'a token is invalid at its advertised expiration instant' (sets `Date.now()` exactly to `expiresAt`); expired-approval/code 410/400 tests |
| Native fix 1: supervisor SIGKILL cannot unlock a live harness | `native_runner.py` `pass_fds=(lock.fileno(),)` — flock lives on the open file description the harness inherits; CPython clears CLOEXEC for `pass_fds` | `test_native_crash.py` kill-parent: second adapter blocked (exit 75, one call line), after killing the harness group the lock frees and the next `through` **resumes** `synthetic-session` (exit 0, `resume` in argv) |
| Native fix 2: plain `claude.sh` maps native `Busy` to 75 | `runner.py` imports `Busy` at the entrypoint and exits 75 before `except Exception` | `test_native_crash.py` claude.sh busy case → 75, no second harness |

## 2. Suites actually run (results as executed)

```
node --test tests/test_oauth.cjs tests/test_oauth_stability.cjs tests/test_dispatch_stress.cjs \
  tests/test_delivery.cjs tests/test_claude_mcp_server_stability.cjs tests/test_claude_oauth_hardening.cjs
→ tests 36, pass 36, fail 0  (34.2 s; includes the real 30-second CLI timeout case)

SHAREDNET_BIN='…/sharednet-client/packages/cli/bin/sharednet.js' python3 -m unittest discover -s tests -v
→ Ran 15 tests … OK  (14.3 s; includes both new test_native_crash regressions and the
  real-SharedNet integration lifecycle, which sets MCP_DELIVERY_DB to its temp dir)

node tests/test_browser_contract.cjs
→ PASS: Markdown XSS escaping and desktop same-session selection acknowledgement
```

My two previously reviewed Node files (10 + 7 independent cases) were adapted for the new contract (temporary `MCP_DELIVERY_DB`, seat bound, receipts carry `message.id`) and pass inside the 36; the old duplicate-dispatch pin was correctly changed to assert receipt replay. My old 14-test native draft from the prior worktree was **not** copied or counted; the parent's two deterministic crash tests supersede it.

## 3. Findings (all non-blocking; ship-as-is acceptable)

1. **Diagnostics swallowed** — `server.mjs` post-claim `catch` replaces every CLI failure with the fixed "uncertain" text; the original error (exit code, seat/network cause, redacted) is lost to the caller, while the key burns to pending. Fail-closed is right; suggest appending the sanitized original message for operators. `mcp-server/server.mjs:99-106`
2. **Scope drift reopens dedup** — scope is `[MY_AGENTS_INSTANCE || cliCwd, seat]`; changing the instance id or `SHAREDNET_CWD` moves old request_ids into a new namespace where a retry would dispatch again. The managed launcher pins both, but manual restarts should keep them stable. `server.mjs:98`
3. **Same `request_id` across two seats dispatches twice** — by scope design ("per intended message" is per seat); document explicitly so clients never share one id across targets. `server.mjs:98`
4. **WAL sidecar permissions** — SQLite creates `*-wal/*-shm` under the process umask; on the default path they sit in project `.state/` (message/receipt text). Main DB is `0600`-checked; add a dir-mode check if `.state` is ever group-readable. `delivery.mjs:9-12`
5. **Lock fd leakage assumption** — `pass_fds` keeps the lock only while the harness *or any of its descendants* holds the inherited fd. A harness that daemonizes would hold the session busy past its own exit — fail-closed (busy, never double-run), but worth knowing for real `claude`/`codex` CLIs. `adapters/native_runner.py:144-147`

No blocking defects found. The `request_id → pending → sent` state machine, cross-process claim race, restart replay, SIGKILL window, and OAuth expiry boundary all behave as claimed under executed reproduction.

## 4. Remaining real limitations (true after merge)

- Whole SharedNet **backend** is still memory-local: MCP-level dispatch survives MCP restarts; a SharedNet `serve` process death still loses the Room, and runtime.py deliberately refuses silent recreation.
- This is per-scope **at-most-once per request_id** on one machine with one ledger. **No distributed exactly-once**; clients choosing fresh ids can still duplicate (README forbids retrying an uncertain id blindly).
- Deleting the delivery DB or changing `request_id` is **not** a retry mechanism — it only papers over an un-reconciled outcome; read the Room first.
- GPT connector **must refresh its tool list** after rollout: old callers omit `request_id` and will be refused (by design, never silently dispatched).
- Synthetic stubs only: real model resume fidelity and real-network disconnects are for the parent's post-merge live acceptance, which I did not perform.

## Parent verification notes

- Reviewer: local Claude Code 2.1.319, configured model `qwen3.8-flash`, native session `56acea00-6619-40e2-a995-421ee78da8f8`. This is not an Anthropic-model review.
- The in-memory Room backend is the managed `local` process, not the worker `serve` process. MCP-only restarts preserve it.
- A completed ledger entry returns the original receipt; a crash before receipt persistence returns an **uncertain/pending error**, never a fabricated successful receipt.
- A disposable local permission probe observed the database, WAL, and SHM files all at `0600`. The sidecar warning above is an unconfirmed hardening suggestion, not a reproduced credential exposure.
- Bound-seat rejection is executed; the additional unbound-dispatch requirement is confirmed in source. Do not interpret the matrix as an additional separately counted test.
