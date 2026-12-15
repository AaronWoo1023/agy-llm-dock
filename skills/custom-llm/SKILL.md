---
name: custom-llm
description: 统一管理与调用第三方 OpenAI 兼容大模型。支持 /custom-llm status（状态检测）、on [模型]、off、use <模型>、list、reset 等参数。
---

# /custom-llm — 第三方大模型统一命令

通过单一斜杠命令 + 参数管理当前会话的第三方大模型路由与调用。所有状态变更默认仅作用于当前会话（传入上下文中的 `Conversation ID`）。

## 支持的子命令与参数

| 用法 | 效果 |
| :--- | :--- |
| `/custom-llm status`（或仅输入 `/custom-llm`） | **状态检测**：查看当前会话是否已开启第三方模型、生效的模型别名与实际模型名、生效来源（单会话覆盖/全局默认）及 API URL。 |
| `/custom-llm on [模型别名]` | 为**当前会话**开启第三方模型自动路由；可选指定模型别名（如 `/custom-llm on deepseek-v4-flash`）。 |
| `/custom-llm off` | 关闭**当前会话**的第三方模型自动路由，切回 Antigravity 原生模型（不影响其他会话）。 |
| `/custom-llm use <模型别名>` | 为**当前会话**切换为指定第三方模型并开启自动路由。 |
| `/custom-llm list` | 列出所有已配置的第三方模型（不暴露明文 API Key）及全局默认模型。 |
| `/custom-llm reset` | 清空当前会话的第三方模型多轮记忆上下文（不改变开关状态）。 |

## 执行规范

1. **`status`（或无参数）**：
   - 调用 `custom_llm_get_routing_state`，传入 `conversation_id`（当前 `Conversation ID`）。
   - 用简洁清晰的小卡片/列表向用户汇报：
     - **当前状态**：已开启第三方模型 / 未开启（使用原生模型）
     - **生效模型**：`<effectiveAlias>`（`<effectiveModel>`）
     - **接口地址**：`<apiUrl>`
     - **策略来源**：当前会话独立设置 / 跟随全局默认
2. **`on [模型别名]` 或 `use <模型别名>`**：
   - 调用 `custom_llm_set_session_routing`：`conversation_id` = 当前 `Conversation ID`，`auto_route: true`，若带模型别名则传入 `model`，并附带 4-12 字的简短会话 `label`。
   - 一句话确认已为当前会话开启及生效的模型；若用户在命令后还附带了问题，直接调用 `custom_llm_chat`（带 `conversation_id`）并以 `> 🤖 **第三方模型 · <alias> (`<model>`)**` 开头呈现回复。
3. **`off`**：
   - 调用 `custom_llm_set_session_routing`：`conversation_id` = 当前 `Conversation ID`，`auto_route: false`。
   - 一句话确认当前会话已切回 Antigravity 原生模型。
4. **`list`**：
   - 调用 `custom_llm_list_models`，清晰展示所有可用模型别名、模型名、API URL 与 Key 就绪状态（绝不输出明文 Key）。
5. **`reset`**：
   - 调用 `custom_llm_reset_session`，传入 `session_id` = 当前 `Conversation ID`，确认已清空本会话多轮上下文。
6. **直接提问调用**：
   - 如果用户直接在 `/custom-llm <问题>` 后跟自然语言问题（不匹配上述子命令），直接调用 `custom_llm_chat`（传入 `conversation_id`）并以 `> 🤖 **第三方模型 · <alias> (`<model>`)**` 开头回答。
