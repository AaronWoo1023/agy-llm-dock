# AGY LLM Dock (`agy-llm-dock`)

一个极简、零外部依赖的 Antigravity 第三方大模型插件：只需提供 **API URL**、**API Key** 和 **模型名称**，即可在 Antigravity 中接入任意 OpenAI 兼容大模型，支持**按会话独立开关与选模型**以及**可视化控制台**。

## 特性

- **零依赖**：纯 Node.js（Node 18+ / 24+ 内置 `fetch`），无需 `npm install`。
- **按会话精确控制**：全局默认关闭，可在控制台勾选任意左侧会话独立开启，或在对话内通过 `/agy-llm-dock on` / `off` 一键切换，不同会话可绑定不同模型。
- **全任务路由 + 醒目标识**：开启后所有任务走第三方模型，回复自动带 `> <ICON> **第三方模型 · <别名> (`<模型名>`)**` 标识（`deepseek` 模型自动显示 `🐋`，其他模型显示 `✦`）。
- **多模态输入（图片 / 音频）**：支持通过 `images`（本地路径 / HTTP(S) URL / `data:` URI，支持 `image_detail` 精度）和 `audio`（本地 `.wav` / `.mp3` 或 `data:` URI）发送多模态消息，自动检测 MIME 与大小限制，且多轮历史仅存紧凑占位文本避免 base64 膨胀。
- **左侧边栏独立入口 + 可视化控制台**：通过 Antigravity MCP App (`global` entrypoint) 直接在左侧导航栏显示 **AGY LLM Dock** 入口，点击即可全页管理全局/单会话开关、模型切换、思考深度与模型端点配置。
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
│   ├── mcp.mjs                     # 零依赖 MCP 服务端 (stdio JSON-RPC 2.0 + MCP App)
│   ├── media.mjs                   # 零依赖多模态媒体解析与 MIME 检测模块
│   └── store.mjs                   # 共享状态、模型配置与会话同步模块
├── ui/
│   └── panel.html                  # 左侧边栏 MCP App 单文件可视化控制台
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
- `AGY_LLM_DOCK_MAX_MEDIA_MB`（可选，单个多模态文件体积上限，单位 MB，默认 `20`）
- `AGY_LLM_DOCK_CONFIG_PATH`（可选，兼容 `CUSTOM_LLM_CONFIG_PATH`）

## 多模态支持（图片 / 音频）

`agy_llm_dock_chat` 支持 OpenAI 兼容多模态消息格式：

- **`images`**（`string[]`，可选）：支持本地文件路径（相对/绝对/`file://`）、HTTP(S) URL 或 `data:image/...` URI（支持 PNG/JPEG/GIF/WEBP/BMP，自动按文件魔数 + 扩展名识别 MIME）。
- **`image_detail`**（`"auto" | "low" | "high"`，可选）：控制所有图片的视觉解析精度，默认 `auto`。
- **`audio`**（`string[]`，可选）：支持本地 `.wav`/`.mp3` 路径或 `data:audio/wav|mp3;base64,...` URI（按 OpenAI `input_audio` 规范编码）。
- **`prompt`**（`string`，多模态时可省略）：仅传入 `images`/`audio` 时会自动附带默认提示词。
- **多轮记忆优化**：当前轮发送完整多模态内容，写入历史记忆时自动压缩为文本占位（如 `[附带 1 张图片: screenshot.png]`），避免后续轮次重复携带巨型 base64。
- **不支持多模态的模型**：若上游模型返回 400/415/422 拒收多模态内容，会给出明确错误提示，建议切换支持视觉/音频的模型。

## 统一斜杠命令 `/agy-llm-dock`

- `/agy-llm-dock status`：查看当前会话是否开启第三方模型及生效模型
- `/agy-llm-dock on [模型别名]`：为当前会话开启第三方模型
- `/agy-llm-dock off`：关闭当前会话的第三方模型，切回原生模型
- `/agy-llm-dock use <模型别名>`：为当前会话切换指定模型
- `/agy-llm-dock effort [default|off|low|medium|high]`：查看或设置当前会话的思考深度
- `/agy-llm-dock list`：查看所有已配置模型
- `/agy-llm-dock reset`：清空当前会话的多轮记忆
- `/agy-llm-dock help`：查看命令帮助
