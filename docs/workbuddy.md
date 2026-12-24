# WorkBuddy integration investigation

Status on 2026-11-14: **not connected**. No WorkBuddy worker is registered in SharedNet and no successful model reply has been obtained through this workbench.

## Verified locally

- Installed application: `/Applications/WorkBuddy AI.app`, desktop version 5.9.4, international account.
- Its packaged CLI is `Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`. The package includes `dist/codebuddy-lite-wb.mjs`; the launcher selects it with `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1`.
- CLI help supports `--print`, `--model`, `--tools`, `--strict-mcp-config`, and JSON output. However, a standalone invocation using the desktop product configuration returned “Authentication required” and no model response. The desktop's account credentials use encrypted fields; pointing the CLI at the same configuration directory alone does not provide desktop authentication.
- The desktop exposes an authenticated WBIPC discovery endpoint at `~/.workbuddy-ai/wbipc/endpoint.json`. Its challenge/response handshake and `wb.request` pipe worked. A model request through that pipe was rejected with HTTP 400 / business code 11128. The server stated that channel verification failed and requested use of the official client. Do not treat a working local bridge as working model access, or attempt to spoof the official client's verification headers.
- In the official desktop model picker, Hy4 and Hy3 displayed **Free now / 0.00x**. DeepSeek-V4.1-Flash displayed **0.11x**, so availability does not mean all models are free.
- The account's local product configuration listed `hy4free` and `hy3` with zero credit multipliers and daily free allowances. The promotion configuration ended at `2026-11-16T00:00:00+08:00` (through November 15). This is a dated observation, not a future price guarantee.

## Remaining work

Use an officially supported authenticated CLI/API, or complete an official desktop UI workflow, and obtain a real response before enabling a worker. Desktop UI inspection reached a new task with Hy4 selected, but the computer-control tool became unavailable before a test prompt could be submitted. The new task was not sent.

Any future adapter should verify current free eligibility, use an explicit model, avoid paid fallback, preserve existing desktop tasks, bound requests and responses, distinguish incomplete output from success, and never log or copy account credentials into this repository. UI-based calls also require an available desktop-control tool; they should not be advertised as an unattended API worker.

The unsuccessful experimental WBIPC transport was removed. Existing workers, account settings, and the running Room were not reconfigured.
