# MiniMax through DeepSeek Harness

COMP2501 Tutorial 1 (Environment Setup — BitFun + MiniMax API), page 8,
specifies `http://www.bio8.cs.hku.hk:8080` with Anthropic Messages.
The authenticated gateway model list verified on 2026-11-09 includes
`MiniMax-M3.1-Flash`; use that exact ID.

The local DSH desktop profile has a `comp2501-minimax` provider named
**COMP2501 MiniMax**. Select **MiniMax-M3.1-Flash** in the model picker.
If the running desktop does not show it, restart the harness to reload its
profile. Its existing default model has been preserved.

For an isolated headless invocation from this repository:

```sh
./launch-minimax-harness.sh --json 'Your task'
./launch-minimax-harness.sh --json --session-id session-EXAMPLE 'Continue'
```

The launcher applies `adapters/minimax-harness.patch.yml` for this process;
it does not change the regular DeepSeek headless default or SharedNet worker
bindings. To use another working directory, invoke the launcher by absolute
path from that directory.

Credentials are referenced by `COMP2501_MINIMAX_API_KEY`. The launcher uses an
explicit environment value first, then the scalar in the `refs` section of
`~/.dsh/.credentials.yaml` (or `DSH_CREDENTIALS_FILE`). `DSH_HOME` overrides
the default home. Keep credential files private and outside version control.
No real key belongs in this document or the patch file.

Validation: the real headless harness completed a one-turn text request and
returned `MINIMAX_CONNECTION_OK`. This verifies authentication, model routing,
and streaming completion, but is not an evaluation of tool execution or task
quality. The model's 1M context follows the course setup; this configuration
sets a 16,384-token ceiling per response in both the desktop profile and
the headless launcher. Reasoning and final text share that ceiling.

For long development sessions, the desktop profile and headless launcher start
automatic history compaction at about 800,000 tokens of estimated context use.
The MiniMax policy keeps approximately the latest 500,000 tokens of eligible
history verbatim and summarizes older messages. The 1,000,000-token window leaves
about 200,000 tokens between the trigger and the model limit, including space
for the next response.

## HTTP transport repair (2026-11-09)

An existing desktop conversation timed out consistently after several tool
rounds. Replaying its roughly 100 KB request directly reproduced an OS-level
`ETIMEDOUT` after about 19 seconds. A 208 KB synthetic request succeeded, ruling
out a simple body-size limit. The same failing JSON request, with every string
Unicode-escaped but identical after JSON decoding, started returning in 2.25
seconds. This isolates a content-sensitive plaintext HTTP transport issue;
the precise network component responsible has not been identified.

Both the desktop provider and headless patch now use `http://127.0.0.1:18761`.
`adapters/minimax_transport.py` forwards only the course API paths to the same
HKU gateway, encoding JSON strings without changing their values. It streams
responses and does not log or persist bodies or keys. The local LaunchAgent
`hk.comp2501.minimax-transport` starts it at login and keeps it running. The
service uses this repository's file, so keep the repository at this location.

Health check: `curl http://127.0.0.1:18761/health`.
Service file: `~/Library/LaunchAgents/hk.comp2501.minimax-transport.plist`.

The repaired headless harness completed a replay using an isolated copy of
the failing conversation (24,698 total reported tokens), returning
`MINIMAX_LONG_CONTEXT_OK`. A subsequent read-file → shell-calculation → final
response test also completed, returning `TOOL_ROUNDTRIP_OK=323`.

Finally, the desktop app was reopened with the updated profile. A diagnostic
message in the original failing conversation completed in 2 seconds, replying
“MiniMax 桌面连接已恢复” (30K tokens shown by the UI). Existing messages were
preserved; only that diagnostic turn was appended.
