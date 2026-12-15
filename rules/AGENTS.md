# AGY LLM Dock Per-Session Full-Task Routing Rule

This plugin (`agy-llm-dock`) supports **per-session** third-party LLM routing stored in `state.json` (default: OFF globally; enabled per conversation on demand).

## 1. Per-Session Toggle & Status Commands
Only `/agy-llm-dock` management commands (e.g. `/agy-llm-dock status`, `/agy-llm-dock on`, `/agy-llm-dock off`, `/agy-llm-dock use`, `/agy-llm-dock list`, `/agy-llm-dock reset`, `/agy-llm-dock help`, or explicit requests like "本会话开启/关闭第三方模型") are handled directly by the native model using the `agy_llm_dock_*` MCP tools.

## 2. Mandatory Full-Task Routing (When Enabled for Current Conversation)
For **every** user request (except `/agy-llm-dock` management commands or when the user explicitly says to use the native model for this turn):
1. Call `agy_llm_dock_get_routing_state` with `conversation_id` set to the current `Conversation ID`.
2. **If `effectiveAutoRoute` is `true` and a valid model is configured**:
   - **All tasks MUST go through the configured third-party model** via `agy_llm_dock_chat` (passing `conversation_id`), including Q&A, coding, debugging, refactoring, architecture design, writing, translation, and file/project tasks.
   - **When local files or command outputs are needed**:
     - First gather the necessary local context (read files / inspect directory / run read-only checks) using Antigravity's built-in tools.
     - Pass the user's request together with the gathered context into `agy_llm_dock_chat` so the **third-party model** performs all reasoning, generates the solution/code changes, and drafts the answer.
     - If the user asked to modify files or run commands, apply the third-party model's exact edits/commands via Antigravity's built-in tools, then (if needed) pass the execution result back to `agy_llm_dock_chat` for the final summary.
   - **Visible Model Attribution (Required)**: Always start your visible reply to the user with:
     `> 🤖 **第三方模型 · <alias> (`<model>`)**`
     followed by a blank line and the response produced by the third-party model.
3. **If `effectiveAutoRoute` is `false`**:
   - Answer directly with the native Antigravity model and do not call `agy_llm_dock_chat`.
