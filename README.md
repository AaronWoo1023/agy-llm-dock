# Custom LLM Plugin for Antigravity

一个极简、零外部依赖的 Antigravity 插件：只需提供 **API URL**、**API Key** 和 **模型名称**，即可在 Antigravity 中调用任意 OpenAI 兼容的第三方大模型（支持多模型配置切换与多轮对话）。

## 特性

- **零依赖**：纯 Node.js（Node 18+ / 24+ 内置 `fetch`），无需 `npm install`。
- **热读取配置**：修改插件目录下的 `models.json` 后立即生效，无需重启 Antigravity。
- **双配置模式**：支持 `models.json` 多模型配置，也支持通过环境变量快速配置单模型。
- **多轮上下文**：通过 `session_id` 在内存中维护多轮对话历史，并支持随时重置。
- **密钥安全**：工具输出绝不暴露明文 API Key；支持 `"env:VAR_NAME"` 引用系统环境变量；`.gitignore` 默认忽略 `models.json`。

## 目录结构

```text
custom-llm/
├── plugin.json               # Antigravity 插件清单
├── mcp_config.json           # MCP Server 启动配置
├── models.example.json       # 多模型配置模板
├── server/
│   └── mcp.mjs               # 零依赖 MCP 服务端 (stdio JSON-RPC 2.0)
├── skills/
│   └── custom-llm/
│       └── SKILL.md          # 指导代理调用第三方模型的技能说明
├── assets/
│   └── logo.svg              # 插件图标
├── .gitignore
└── README.md
```

## 安装到 Antigravity

将整个 `custom-llm` 目录复制到你的 Antigravity 全局插件目录即可：

- **Windows**: `C:\Users\<你的用户名>\.gemini\config\plugins\custom-llm`
- **macOS / Linux**: `~/.gemini/config/plugins/custom-llm`

复制完成后，插件会自动加载，你可以在 Antigravity 的 Customizations 页面中管理其开关。

## 配置方式

### 方式一：编辑 `models.json`（推荐，支持多模型）

1. 将插件目录下的 `models.example.json` 复制为 `models.json`。
2. 填入你的 `apiUrl`、`apiKey` 和 `model`：

```json
{
  "defaultModel": "deepseek",
  "models": {
    "deepseek": {
      "apiUrl": "https://api.deepseek.com/v1",
      "apiKey": "sk-your-deepseek-key",
      "model": "deepseek-chat",
      "timeoutMs": 120000
    },
    "openai": {
      "apiUrl": "https://api.openai.com/v1",
      "apiKey": "env:OPENAI_API_KEY",
      "model": "gpt-4o-mini"
    },
    "local-ollama": {
      "apiUrl": "http://127.0.0.1:11434/v1",
      "apiKey": "ollama",
      "model": "qwen2.5-coder:14b"
    }
  }
}
```

> 提示：
> - `apiUrl` 填基础地址（如 `https://api.deepseek.com/v1`）或完整地址（`.../chat/completions`）均可，插件会自动规范化。
> - `apiKey` 支持直接填写密钥，也支持写 `"env:环境变量名"` 从系统环境变量动态读取。

### 方式二：环境变量（极简单模型模式）

如果你只需要接入一个模型，也可以不创建 `models.json`，直接在系统环境变量或 `mcp_config.json` 的 `env` 中配置：

- `CUSTOM_LLM_API_URL`：如 `https://api.deepseek.com/v1`
- `CUSTOM_LLM_API_KEY`：如 `sk-xxxx`
- `CUSTOM_LLM_MODEL`：如 `deepseek-chat`
- `CUSTOM_LLM_CONFIG_PATH`（可选）：自定义 `models.json` 路径

## 常见 OpenAI 兼容服务 API URL 参考

| 服务商 | API URL | 示例模型名 |
| :--- | :--- | :--- |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` / `deepseek-reasoner` |
| 阿里百炼 (DashScope) | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |
| 月之暗面 (Kimi) | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| OpenRouter | `https://openrouter.ai/api/v1` | `anthropic/claude-3.5-sonnet` |
| 本地 Ollama | `http://127.0.0.1:11434/v1` | `qwen2.5-coder:14b` |

## 提供的 MCP 工具

1. `custom_llm_list_models`：查看已配置的第三方模型及当前活跃会话（不暴露明文 Key）。
2. `custom_llm_chat`：向默认或指定模型发起单轮/多轮对话（传 `session_id` 自动保持上下文）。
3. `custom_llm_reset_session`：重置指定 `session_id` 或全部会话历史。
