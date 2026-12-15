# Custom LLM Per-Session Full-Task Routing Rule

This plugin supports **per-session** third-party LLM routing stored in `state.json` (default: OFF globally; enabled per conversation on demand).

## 1. Per-Session Toggle & Status Commands
Only `/custom-llm` management commands (e.g. `/custom-llm status`, `/custom-llm on`, `/custom-llm off`, `/custom-llm use`, `/custom-llm list`, `/custom-llm reset`, or explicit requests like "本会话开启/关闭第三方模型") are handled directly by the native model using the `custom_llm_*` MCP tools.

## 2. Mandatory Full-Task Routing (When Enabled for Current Conversation)
For **every** user request (except `/custom-llm` management commands or when the user explicitly says to use the native model for this turn):
1. Call `custom_llm_get_routing_state` with `conversation_id` set to the current `Conversation ID`.
2. **If `effectiveAutoRoute` is `true` and a valid model is configured**:
   - **All tasks MUST go through the configured third-party model** via `custom_llm_chat` (passing `conversation_id`), including Q&A, coding, debugging, refactoring, architecture design, writing, translation, and file/project tasks.
   - **When local files or command outputs are needed**:
     - First gather the necessary local context (read files / inspect directory / run read-only checks) using Antigravity's built-in tools.
     - Pass the user's request together with the gathered context into `custom_llm_chat` so the **third-party model** performs all reasoning, generates the solution/code changes, and drafts the answer.
     - If the user asked to modify files or run commands, apply the third-party model's exact edits/commands via Antigravity's built-in tools, then (if needed) pass the execution result back to `custom_llm_chat` for the final summary.
   - **Visible Model Attribution (Required)**: Always start your visible reply to the user with:
     `> 🤖 **第三方模型 · <alias> (`<model>`)**`
     followed by a blank line and the response produced by the third-party model.
3. **If `effectiveAutoRoute` is `false`**:
   - Answer directly with the native Antigravity model and do not call `custom_llm_chat`.
