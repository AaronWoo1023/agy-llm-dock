---
name: agy-llm-dock
description: 统一管理与调用第三方 OpenAI 兼容大模型（AGY LLM Dock），支持图片与音频多模态输入。支持 /agy-llm-dock status、on [模型]、off、use <模型>、effort、list、reset、help 等参数。
---

# /agy-llm-dock — AGY LLM Dock 统一命令

通过单一斜杠命令 + 参数管理当前会话的第三方大模型路由与调用。所有状态变更默认仅作用于当前会话（传入上下文中的 `Conversation ID`）。

## 支持的子命令与参数

| 用法 | 效果 |
| :--- | :--- |
| `/agy-llm-dock status`（或仅输入 `/agy-llm-dock`） | **状态检测**：查看当前会话是否已开启第三方模型、生效的模型别名与实际模型名、生效来源（单会话覆盖/全局默认）及 API URL。 |
| `/agy-llm-dock on [模型别名]` | 为**当前会话**开启第三方模型全任务路由；可选指定模型别名（如 `/agy-llm-dock on deepseek-v4-flash`）。 |
| `/agy-llm-dock off` | 关闭**当前会话**的第三方模型路由，切回 Antigravity 原生模型（不影响其他会话）。 |
| `/agy-llm-dock use <模型别名>` | 为**当前会话**切换为指定第三方模型并开启路由。 |
| `/agy-llm-dock effort [default\|off\|low\|medium\|high]` | 查看或设置**当前会话**的思考深度（`default` 恢复继承模型默认）。 |
| `/agy-llm-dock list` | 列出所有已配置的第三方模型（不暴露明文 API Key）及全局默认模型。 |
| `/agy-llm-dock reset` | 清空当前会话的第三方模型多轮记忆上下文（不改变开关状态）。 |
| `/agy-llm-dock help` | 显示全部子命令用法与可视化控制台入口。 |

## 执行规范

1. **`status`（或无参数）**：
   - 调用 `agy_llm_dock_get_routing_state`，传入 `conversation_id`（当前 `Conversation ID`）。
   - 清晰向用户汇报：当前状态、生效模型（`<effectiveAlias>` / `<effectiveModel>`）、生效思考深度（`<effectiveReasoningEffort>` 及来源）、接口地址、策略来源与已配置模型总数。
2. **`effort [default|off|low|medium|high]`**：
   - 无参数时调用 `agy_llm_dock_get_routing_state` 查看当前会话生效思考深度、来源及模型默认深度；
   - 带档位参数时调用 `agy_llm_dock_set_session_routing`（传入 `conversation_id` 与 `reasoning_effort`）并简洁确认。
2. **`on [模型别名]` 或 `use <模型别名>`**：
   - 调用 `agy_llm_dock_set_session_routing`：`conversation_id` = 当前 `Conversation ID`，`auto_route: true`，若带模型别名则传入 `model`，并附带 4-12 字的简短会话 `label`。
   - 一句话确认已为当前会话开启及生效的模型；若用户在命令后还附带了问题，直接调用 `agy_llm_dock_chat`（带 `conversation_id`）并以 `> <ICON> **第三方模型 · <alias> (`<model>`)**`（`deepseek` 用 `🐋`，其他用 `✦`）开头呈现回复。
3. **`off`**：
   - 调用 `agy_llm_dock_set_session_routing`：`conversation_id` = 当前 `Conversation ID`，`auto_route: false`。
   - 一句话确认当前会话已切回 Antigravity 原生模型。
4. **`list`**：
   - 调用 `agy_llm_dock_list_models`，清晰展示所有可用模型别名、模型名、API URL 与 Key 就绪状态（绝不输出明文 Key）。
5. **`reset`**：
   - 调用 `agy_llm_dock_reset_session`，传入 `session_id` = 当前 `Conversation ID`，确认已清空本会话多轮上下文。
6. **`help`**：
   - 直接输出命令速查表及控制台入口 `[AGY LLM Dock 控制台](sidecar://agy-llm-dock/control_panel/)`。
7. **直接提问与多模态调用**：
   - 如果用户直接在 `/agy-llm-dock <问题>` 后跟自然语言问题（不匹配上述子命令），直接调用 `agy_llm_dock_chat`（传入 `conversation_id`）并以 `> <ICON> **第三方模型 · <alias> (`<model>`)**`（`deepseek` 用 `🐋`，其他用 `✦`）开头回答。
   - 若用户附带图片或音频（本地路径、HTTP(S) 图片链接或 `data:` URI），直接通过 `images`、`image_detail`（`auto|low|high`）和 `audio`（`.wav`/`.mp3`）参数传入 `agy_llm_dock_chat`：
     - 对比多张截图：`{ "prompt": "对比这两张界面的差异", "images": ["C:/tmp/a.png", "C:/tmp/b.png"], "image_detail": "high" }`
     - 仅发图片（可省略 `prompt`）：`{ "images": ["C:/tmp/screenshot.png"] }`
     - 音频转写/分析：`{ "prompt": "请逐句转写这段音频", "audio": ["C:/tmp/voice.mp3"] }`
