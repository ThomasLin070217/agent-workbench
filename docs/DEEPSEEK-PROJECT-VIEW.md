# DeepSeek: one project, multiple original conversations

The native DeepSeek workspace browser groups exact execution directories. This previously showed every task worktree as a separate project. The desktop plugin now defaults to a logical project view: `project_id` plus canonical project root identifies one project; all associated native workspace sessions are listed beneath it.

The implementation uses DeepSeek's published `sidebar.workspaces` and `sidebar.footer.action` slots. It does not edit the application bundle, native registry, conversation logs, cwd, pins, or IDs. Clicking a conversation calls the existing native `uiWorkspace.openSession(id)`. Manual forks in an associated workspace are included. Other workspaces and ungrouped conversations remain accessible. Archived conversations remain hidden. The footer's 文件夹视图 restores the vendor browser for its complete workspace and archive controls; 项目视图 returns to grouping.

Project association comes from local workbench task records in `.state/native-sessions`. A missing or ambiguous association is not guessed from the task title. This change does not add GPT dispatch, migrate Codex chats, or certify the broader multi-agent workflow.

Native verification on 2026-11-07: the 股票复核 group contained both original sessions `session-cae74d98-0889-400c-b433-15376eb3db59` and `session-fe8fb633-c00b-487c-884b-409aaf88466c`. Clicking the original review displayed its three historical turns. A question pasted and sent through the native GUI in the smoke conversation returned its prior `NATIVE-PROJECT-1107` marker. Neither conversation was copied or recreated. Full Codex automatic project membership remains unaccepted.

Checks: `node --test tests/test_dsh_projects.mjs tests/test_dsh_project_view.cjs tests/test_browser_contract.cjs`, plus the existing Python test suite and JavaScript syntax checks. Native GUI evidence proves this presentation and original-session continuation, not completion of the larger dispatch feature.
