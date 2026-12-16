# AGY LLM Dock (`agy-llm-dock`)

一个极简、零外部依赖的 Antigravity 第三方大模型插件：只需提供 **API URL**、**API Key** 和 **模型名称**，即可在 Antigravity 中接入任意 OpenAI 兼容大模型，支持**按会话独立开关与选模型**以及**可视化控制台**。

## 特性

- **零依赖**：纯 Node.js（Node 18+ / 24+ 内置 `fetch`），无需 `npm install`。
- **按会话精确控制**：全局默认关闭，可在控制台勾选任意左侧会话独立开启，或在对话内通过 `/agy-llm-dock on` / `off` 一键切换，不同会话可绑定不同模型。
- **全任务路由 + 醒目标识**：开启后所有任务走第三方模型，回复自动带 `> 🤖 **第三方模型 · <别名> (`<模型名>`)**` 标识。
- **可视化控制台**：同步左侧会话列表，支持搜索过滤、单会话开关、多模型切换与界面增删模型配置。
- **热读取 & 密钥安全**：修改 `models.json` 即时生效；工具输出绝不暴露明文 Key；支持 `"env:VAR_NAME"` 引用系统环境变量。

## 目录结构

```text
agy-llm-dock/
├── plugin.json                     # Antigravity 插件清单
├── mcp_config.json                 # MCP Server 启动配置
├── models.example.json             # 多模型配置模板
├── rules/
│   └── AGENTS.md                   # 按会话全任务路由规则
├── server/
│   └── mcp.mjs                     # 零依赖 MCP 服务端 (stdio JSON-RPC 2.0)
├── sidecars/
│   └── control_panel/
│       ├── sidecar.json            # Sidecar Web UI 声明
│       └── main.mjs                # 可视化控制台服务
├── skills/
│   └── agy-llm-dock/
│       └── SKILL.md                # /agy-llm-dock 统一斜杠命令
├── assets/
│   └── logo.svg                    # 插件图标
├── .gitignore
└── README.md
```

## 安装到 Antigravity

将整个 `agy-llm-dock` 目录复制到 Antigravity 全局插件目录即可：

- **Windows**: `C:\Users\<你的用户名>\.gemini\config\plugins\agy-llm-dock`
- **macOS / Linux**: `~/.gemini/config/plugins/agy-llm-dock`

## 配置方式

### 方式一：编辑 `models.json`（或在控制台直接添加）

复制 `models.example.json` 为 `models.json`，填入 `apiUrl`、`apiKey`、`model`（修改后实时生效，无需重启）。

### 方式二：环境变量（单模型模式）

- `AGY_LLM_DOCK_API_URL`（兼容旧变量 `CUSTOM_LLM_API_URL`）
- `AGY_LLM_DOCK_API_KEY`（兼容旧变量 `CUSTOM_LLM_API_KEY`）
- `AGY_LLM_DOCK_MODEL`（兼容旧变量 `CUSTOM_LLM_MODEL`）
- `AGY_LLM_DOCK_REASONING_EFFORT`（可选：`default` / `off` / `low` / `medium` / `high`）
- `AGY_LLM_DOCK_CONFIG_PATH`（可选，兼容 `CUSTOM_LLM_CONFIG_PATH`）

## 统一斜杠命令 `/agy-llm-dock`

- `/agy-llm-dock status`：查看当前会话是否开启第三方模型及生效模型
- `/agy-llm-dock on [模型别名]`：为当前会话开启第三方模型
- `/agy-llm-dock off`：关闭当前会话的第三方模型，切回原生模型
- `/agy-llm-dock use <模型别名>`：为当前会话切换指定模型
- `/agy-llm-dock effort [default|off|low|medium|high]`：查看或设置当前会话的思考深度
- `/agy-llm-dock list`：查看所有已配置模型
- `/agy-llm-dock reset`：清空当前会话的多轮记忆
- `/agy-llm-dock help`：查看命令帮助
