# AGY LLM Dock Per-Session Full-Task Routing Rule

This plugin (`agy-llm-dock`) supports **per-session** third-party LLM routing stored in `state.json` (**default: OFF globally**; enabled per conversation on demand).

## 1. Per-Session Toggle & Status Commands
Only `/agy-llm-dock` management commands (e.g. `/agy-llm-dock status`, `/agy-llm-dock on`, `/agy-llm-dock off`, `/agy-llm-dock use`, `/agy-llm-dock list`, `/agy-llm-dock reset`, `/agy-llm-dock help`, or explicit requests like "本会话开启/关闭第三方模型") are handled directly by the native model using the `agy_llm_dock_*` MCP tools.

## 2. Minimal Shell Mode (When Enabled for Current Conversation)
For **every** user request (except `/agy-llm-dock` management commands or when the user explicitly says to use the native model for this turn):
1. Call `agy_llm_dock_get_routing_state` with `conversation_id` set to the current `Conversation ID`.
2. **If `effectiveAutoRoute` is `true` and a valid model is configured**:
   - **All tasks MUST go through the configured third-party model** via `agy_llm_dock_chat` (passing `conversation_id`), including Q&A, coding, debugging, refactoring, architecture design, writing, translation, and file/project tasks.
   - **Minimal Shell Mode**: The native model is ONLY allowed to:
     - perform the entry routing check;
     - gather the minimal necessary local context using Antigravity's built-in tools (read files / inspect directory / run read-only checks);
     - mechanically execute the exact edits or commands produced by the third-party model via Antigravity's built-in tools;
     - pass through the third-party model's final output verbatim to the user.
   - **All reasoning, analysis, architecture design, coding, debugging, refactoring, writing, translation, solution generation, and final answer drafting MUST be performed by the third-party model** via `agy_llm_dock_chat`.
   - **Strictly forbidden for the native model**:
     - independent reasoning or analysis;
     - architecture design;
     - writing or modifying code on its own;
     - rewriting, polishing, expanding, summarizing, or altering the third-party model's response;
     - silently falling back to the native model if the third-party call fails or errors.
   - **Third-party call failure/error**: Report the error directly to the user and ask how to proceed. Do NOT answer or complete the task with the native model.
   - **Visible Model Attribution (Required)**: Always start your visible reply to the user with:
     `> <ICON> **第三方模型 · <alias> (`<model>`)**`
     (`<ICON>` rule: use `🐋` when `<alias>` or `<model>` contains `deepseek` case-insensitively, otherwise `✦`)
     followed by a blank line and the response produced by the third-party model.
   - **Reasoning block stripping**: When passing through the third-party response, remove any `<reasoning>...</reasoning>` internal thinking block and output only the body. Do not expose internal reasoning.
   - **When local files or command outputs are needed**:
     - First gather the necessary local context using Antigravity's built-in tools.
     - Pass the user's request together with the gathered context into `agy_llm_dock_chat` so the **third-party model** performs all reasoning and generates the solution/code changes/final answer.
     - If the user asked to modify files or run commands, apply the third-party model's exact edits/commands via Antigravity's built-in tools, then (if needed) pass the execution result back to `agy_llm_dock_chat` for the final summary.
3. **If `effectiveAutoRoute` is `false`**:
   - Answer directly with the native Antigravity model and do not call `agy_llm_dock_chat`.

## 3. Multimodal Passthrough Rules (Images & Audio)
When the user's request involves **images or audio** while third-party routing is enabled, pass media directly via `agy_llm_dock_chat`'s `images` / `audio` parameters instead of manually converting binaries into base64 text inside `prompt`:
- **Images (`images` + optional `image_detail`)**:
  - Pass local file paths (relative, absolute, or `file://` URI), HTTP(S) URLs, or `data:image/...` URIs directly in the `images` string array.
  - Use `image_detail: "auto" | "low" | "high"` when a specific vision detail level is needed.
- **Audio (`audio`)**:
  - Pass local `.wav` / `.mp3` file paths or `data:audio/wav|mp3;base64,...` URIs in the `audio` string array (remote audio URLs are not accepted by OpenAI `input_audio`; download locally first if needed).
- **Optional `prompt`**:
  - When `images` or `audio` is provided, `prompt` can be omitted (the server supplies a default prompt).
- **Screenshots pasted without a local path**:
  - Check whether the file is already saved locally; if no local path is available, ask the user for the local path or save it first before calling `agy_llm_dock_chat`.
- **Never fabricate visual/audio understanding**: Always pass the real media parameters so the third-party model inspects the actual image/audio.
