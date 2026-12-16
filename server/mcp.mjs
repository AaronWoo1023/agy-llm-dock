import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, '..');
const STATE_PATH = path.join(PLUGIN_ROOT, 'state.json');
const SERVER_INFO = { name: 'agy-llm-dock', version: '0.6.0' };
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_SESSIONS = 100;
const MAX_MESSAGES_PER_SESSION = 40;

/** @type {Map<string, { alias: string, systemPrompt?: string, messages: Array<{ role: string, content: string }>, updatedAt: number }>} */
const chatSessions = new Map();

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function logError(message, detail) {
  const suffix = detail ? ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '';
  process.stderr.write(`[agy-llm-dock] ${message}${suffix}\n`);
}

function loadState() {
  const defaults = { defaultAutoRoute: false, defaultModel: '', lastActiveConversationId: '', sessions: {} };
  if (!fs.existsSync(STATE_PATH)) {
    return defaults;
  }
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(STATE_PATH, 'utf8')));
    const defaultAutoRoute = typeof parsed?.defaultAutoRoute === 'boolean'
      ? parsed.defaultAutoRoute
      : false;
    const defaultModel = typeof parsed?.defaultModel === 'string'
      ? parsed.defaultModel.trim()
      : (typeof parsed?.activeModel === 'string' ? parsed.activeModel.trim() : '');
    const lastActiveConversationId = typeof parsed?.lastActiveConversationId === 'string'
      ? parsed.lastActiveConversationId.trim()
      : '';
    const rawSessions = parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
    const sessions = {};
    for (const [cid, entry] of Object.entries(rawSessions)) {
      if (!cid || !entry || typeof entry !== 'object') continue;
      sessions[cid] = {
        autoRoute: typeof entry.autoRoute === 'boolean' ? entry.autoRoute : false,
        model: typeof entry.model === 'string' ? entry.model.trim() : '',
        label: typeof entry.label === 'string' ? entry.label.trim() : '',
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
      };
    }
    return { defaultAutoRoute, defaultModel, lastActiveConversationId, sessions };
  } catch {
    return defaults;
  }
}

function saveState(nextState) {
  const tmpPath = `${STATE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(nextState, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, STATE_PATH);
  return nextState;
}

function touchActiveConversation(conversationId) {
  const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!cid) return;
  try {
    const state = loadState();
    if (state.lastActiveConversationId !== cid) {
      state.lastActiveConversationId = cid;
      saveState(state);
    }
  } catch {}
}

function resolveApiKey(rawKey) {
  if (typeof rawKey !== 'string') {
    return { value: '', source: 'missing' };
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return { value: '', source: 'missing' };
  }
  if (trimmed.startsWith('env:')) {
    const envName = trimmed.slice(4).trim();
    const envValue = (process.env[envName] || '').trim();
    return {
      value: envValue,
      source: envValue ? `env:${envName}` : `env:${envName} (unset)`,
    };
  }
  return { value: trimmed, source: 'config' };
}

function normalizeCompletionsUrl(apiUrl) {
  const clean = String(apiUrl || '').trim().replace(/\/+$/, '');
  if (!clean) {
    throw new Error('apiUrl is empty.');
  }
  if (/\/chat\/completions$/i.test(clean)) {
    return clean;
  }
  return `${clean}/chat/completions`;
}

function getEnv(primary, legacy) {
  const val = (process.env[primary] || '').trim();
  if (val) return val;
  return legacy ? (process.env[legacy] || '').trim() : '';
}

function loadConfig() {
  const configPath = getEnv('AGY_LLM_DOCK_CONFIG_PATH', 'CUSTOM_LLM_CONFIG_PATH') || path.join(PLUGIN_ROOT, 'models.json');
  /** @type {Record<string, any>} */
  const models = {};
  let fileDefaultModel = '';
  let configError = null;
  let configFileExists = false;

  if (fs.existsSync(configPath)) {
    configFileExists = true;
    try {
      const raw = stripBom(fs.readFileSync(configPath, 'utf8'));
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.defaultModel === 'string') {
          fileDefaultModel = parsed.defaultModel.trim();
        }
        if (parsed.models && typeof parsed.models === 'object') {
          for (const [alias, entry] of Object.entries(parsed.models)) {
            if (!entry || typeof entry !== 'object') continue;
            const keyInfo = resolveApiKey(entry.apiKey);
            models[alias] = {
              alias,
              apiUrl: String(entry.apiUrl || '').trim(),
              apiKey: keyInfo.value,
              apiKeySource: keyInfo.source,
              model: String(entry.model || '').trim(),
              timeoutMs: Number(entry.timeoutMs) > 0 ? Number(entry.timeoutMs) : DEFAULT_TIMEOUT_MS,
              systemPrompt: typeof entry.systemPrompt === 'string' ? entry.systemPrompt : undefined,
              headers: entry.headers && typeof entry.headers === 'object' ? entry.headers : undefined,
              origin: 'models.json',
            };
          }
        }
      }
    } catch (err) {
      configError = `Failed to parse ${configPath}: ${err.message}`;
    }
  }

  const envUrl = getEnv('AGY_LLM_DOCK_API_URL', 'CUSTOM_LLM_API_URL');
  const envKey = getEnv('AGY_LLM_DOCK_API_KEY', 'CUSTOM_LLM_API_KEY');
  const envModel = getEnv('AGY_LLM_DOCK_MODEL', 'CUSTOM_LLM_MODEL');
  const envTimeout = Number(getEnv('AGY_LLM_DOCK_TIMEOUT_MS', 'CUSTOM_LLM_TIMEOUT_MS'));
  if (envUrl && envModel) {
    const envAlias = Object.keys(models).length === 0 ? 'default' : 'env';
    if (!models[envAlias]) {
      models[envAlias] = {
        alias: envAlias,
        apiUrl: envUrl,
        apiKey: envKey,
        apiKeySource: envKey ? 'env:AGY_LLM_DOCK_API_KEY' : 'missing',
        model: envModel,
        timeoutMs: envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS,
        origin: 'environment',
      };
    }
  }

  const state = loadState();
  const aliases = Object.keys(models);
  let defaultModel = '';
  if (state.defaultModel && models[state.defaultModel]) {
    defaultModel = state.defaultModel;
  } else if (fileDefaultModel && models[fileDefaultModel]) {
    defaultModel = fileDefaultModel;
  } else {
    defaultModel = aliases[0] || '';
  }

  return { configPath, configFileExists, configError, defaultModel, models, state };
}

function resolveSessionRouting(config, conversationId) {
  const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
  const override = cid && config.state.sessions[cid] ? config.state.sessions[cid] : null;
  const effectiveAutoRoute = override ? Boolean(override.autoRoute) : Boolean(config.state.defaultAutoRoute);
  const preferredAlias = override?.model && config.models[override.model]
    ? override.model
    : config.defaultModel;
  const activeEntry = preferredAlias ? config.models[preferredAlias] : null;

  return {
    conversationId: cid || null,
    source: override ? 'session' : 'default',
    effectiveAutoRoute,
    defaultAutoRoute: Boolean(config.state.defaultAutoRoute),
    effectiveAlias: activeEntry?.alias || null,
    effectiveModel: activeEntry?.model || null,
    apiUrl: activeEntry?.apiUrl || null,
    label: override?.label || null,
    configuredCount: Object.keys(config.models).length,
  };
}

function resolveModelEntry(config, requestedModel, conversationId) {
  const { models, configPath, configError } = config;
  const aliases = Object.keys(models);

  if (aliases.length === 0) {
    const reason = configError
      ? configError
      : `No third-party models configured. Create "${configPath}" (see models.example.json) or set AGY_LLM_DOCK_API_URL, AGY_LLM_DOCK_API_KEY, and AGY_LLM_DOCK_MODEL.`;
    throw new Error(reason);
  }

  const explicit = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (explicit) {
    if (models[explicit]) return models[explicit];
    const byModelId = Object.values(models).find((entry) => entry.model === explicit);
    if (byModelId) return byModelId;
    throw new Error(`Model "${explicit}" not found. Available models: ${aliases.join(', ')}.`);
  }

  const routing = resolveSessionRouting(config, conversationId);
  if (routing.effectiveAlias && models[routing.effectiveAlias]) {
    return models[routing.effectiveAlias];
  }
  return models[aliases[0]];
}

function pruneSessions() {
  if (chatSessions.size <= MAX_SESSIONS) return;
  const entries = [...chatSessions.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const overflow = chatSessions.size - MAX_SESSIONS;
  for (let i = 0; i < overflow; i += 1) {
    chatSessions.delete(entries[i][0]);
  }
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  let text = '';
  if (typeof message.content === 'string') {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    text = message.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  const reasoning = typeof message.reasoning_content === 'string'
    ? message.reasoning_content.trim()
    : '';
  if (reasoning && text) {
    return `<reasoning>\n${reasoning}\n</reasoning>\n\n${text}`;
  }
  return text || reasoning;
}

async function callOpenAICompatible(entry, messages, options = {}) {
  if (!entry.apiUrl) {
    throw new Error(`Model "${entry.alias}" is missing apiUrl.`);
  }
  if (!entry.model) {
    throw new Error(`Model "${entry.alias}" is missing model name.`);
  }

  const endpoint = normalizeCompletionsUrl(entry.apiUrl);
  const headers = {
    'Content-Type': 'application/json',
    ...(entry.headers || {}),
  };
  if (entry.apiKey) {
    headers.Authorization = `Bearer ${entry.apiKey}`;
  }

  const payload = {
    model: entry.model,
    messages,
    stream: false,
  };
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    payload.temperature = options.temperature;
  }
  if (typeof options.max_tokens === 'number' && Number.isFinite(options.max_tokens) && options.max_tokens > 0) {
    payload.max_tokens = Math.floor(options.max_tokens);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), entry.timeoutMs || DEFAULT_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }

    if (!response.ok) {
      const apiErr = data?.error?.message || data?.message || rawText.slice(0, 500) || response.statusText;
      throw new Error(`HTTP ${response.status} from ${endpoint}: ${apiErr}`);
    }

    const choice = data?.choices?.[0];
    const replyText = extractMessageText(choice?.message);
    if (!replyText) {
      throw new Error(`Model "${entry.model}" returned an empty response.`);
    }

    return {
      replyText,
      actualModel: data?.model || entry.model,
      usage: data?.usage || null,
      finishReason: choice?.finish_reason || null,
    };
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Request to ${endpoint} timed out after ${entry.timeoutMs || DEFAULT_TIMEOUT_MS}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const TOOLS = [
  {
    name: 'agy_llm_dock_get_routing_state',
    description:
      'Get the effective third-party LLM auto-routing state for a specific conversation_id (or global default if omitted). Default is OFF unless enabled for that conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'The current Antigravity Conversation ID.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'agy_llm_dock_set_session_routing',
    description:
      'Enable, disable, switch model, or clear the per-session third-party LLM routing override for a specific conversation_id without affecting other conversations.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'The current Antigravity Conversation ID.',
        },
        auto_route: {
          type: 'boolean',
          description: 'Set true to route this conversation to a third-party model, or false to use the native model.',
        },
        model: {
          type: 'string',
          description: 'Optional model alias to bind specifically to this conversation.',
        },
        label: {
          type: 'string',
          description: 'Optional short human-readable title for this conversation in the control panel.',
        },
        reset: {
          type: 'boolean',
          description: 'If true, remove the per-session override so this conversation falls back to the global default.',
        },
      },
      required: ['conversation_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_llm_dock_list_models',
    description:
      'List all configured third-party OpenAI-compatible models (without exposing API keys), global default routing policy, and per-session overrides.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'agy_llm_dock_chat',
    description:
      'Send a single-turn or multi-turn prompt to a configured third-party OpenAI-compatible LLM. Pass conversation_id to automatically use that conversation\'s assigned model and isolated memory.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The user prompt to send to the third-party model.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional Antigravity Conversation ID for per-session model selection and isolated multi-turn context.',
        },
        model: {
          type: 'string',
          description: 'Optional model alias (or exact model ID) overriding the conversation/default model for this call.',
        },
        session_id: {
          type: 'string',
          description: 'Optional explicit memory session_id. Defaults to conversation_id when provided.',
        },
        system_prompt: {
          type: 'string',
          description: 'Optional system prompt (used for single-turn calls or when creating/updating a session).',
        },
        temperature: {
          type: 'number',
          description: 'Optional sampling temperature (e.g. 0.0 to 2.0).',
        },
        max_tokens: {
          type: 'integer',
          description: 'Optional maximum output tokens.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_llm_dock_reset_session',
    description:
      'Clear multi-turn conversation history for a specific session_id (or conversation_id), or clear all active memory sessions when omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Optional session_id / conversation_id to clear. Omit to clear all memory sessions.',
        },
      },
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'agy_llm_dock_get_routing_state') {
    touchActiveConversation(args.conversation_id);
    const config = loadConfig();
    const routing = resolveSessionRouting(config, args.conversation_id);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(routing, null, 2),
        },
      ],
    };
  }

  if (name === 'agy_llm_dock_set_session_routing') {
    const cid = typeof args.conversation_id === 'string' ? args.conversation_id.trim() : '';
    if (!cid) {
      throw new Error('Parameter "conversation_id" is required.');
    }
    const config = loadConfig();
    const state = loadState();
    state.lastActiveConversationId = cid;

    if (args.reset === true) {
      delete state.sessions[cid];
      saveState(state);
    } else {
      const requestedModel = typeof args.model === 'string' ? args.model.trim() : '';
      let resolvedAlias = '';
      if (requestedModel) {
        const entry = resolveModelEntry(config, requestedModel, cid);
        resolvedAlias = entry.alias;
      }
      const prev = state.sessions[cid] || {};
      state.sessions[cid] = {
        autoRoute: typeof args.auto_route === 'boolean' ? args.auto_route : (prev.autoRoute ?? true),
        model: resolvedAlias || prev.model || config.defaultModel || '',
        label: (typeof args.label === 'string' && args.label.trim()) ? args.label.trim() : (prev.label || ''),
        updatedAt: new Date().toISOString(),
      };
      saveState(state);
    }

    const updatedConfig = loadConfig();
    const routing = resolveSessionRouting(updatedConfig, cid);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(routing, null, 2),
        },
      ],
    };
  }

  if (name === 'agy_llm_dock_list_models') {
    const config = loadConfig();
    const list = Object.values(config.models).map((entry) => ({
      alias: entry.alias,
      model: entry.model,
      apiUrl: entry.apiUrl,
      isDefault: entry.alias === config.defaultModel,
      hasApiKey: Boolean(entry.apiKey),
      apiKeySource: entry.apiKeySource,
      timeoutMs: entry.timeoutMs,
      origin: entry.origin,
    }));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              defaultAutoRoute: config.state.defaultAutoRoute,
              configPath: config.configPath,
              configFileExists: config.configFileExists,
              configError: config.configError,
              defaultModel: config.defaultModel || null,
              models: list,
              sessionOverrides: config.state.sessions,
              activeMemorySessions: [...chatSessions.keys()],
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === 'agy_llm_dock_reset_session') {
    const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
    if (sessionId) {
      const existed = chatSessions.delete(sessionId);
      return {
        content: [
          {
            type: 'text',
            text: existed
              ? `Session "${sessionId}" memory has been cleared.`
              : `Session "${sessionId}" had no stored memory.`,
          },
        ],
      };
    }
    const count = chatSessions.size;
    chatSessions.clear();
    return {
      content: [
        {
          type: 'text',
          text: `Cleared ${count} active memory session(s).`,
        },
      ],
    };
  }

  if (name === 'agy_llm_dock_chat') {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) {
      throw new Error('Parameter "prompt" must be a non-empty string.');
    }

    const config = loadConfig();
    const conversationId = typeof args.conversation_id === 'string' ? args.conversation_id.trim() : '';
    touchActiveConversation(conversationId);
    const entry = resolveModelEntry(config, args.model, conversationId);
    const sessionId = (typeof args.session_id === 'string' && args.session_id.trim())
      ? args.session_id.trim()
      : conversationId;
    const existingSession = sessionId ? chatSessions.get(sessionId) : null;

    const effectiveSystemPrompt =
      typeof args.system_prompt === 'string' && args.system_prompt.trim()
        ? args.system_prompt.trim()
        : existingSession?.systemPrompt || entry.systemPrompt || '';

    const history = existingSession ? [...existingSession.messages] : [];
    const requestMessages = [];
    if (effectiveSystemPrompt) {
      requestMessages.push({ role: 'system', content: effectiveSystemPrompt });
    }
    requestMessages.push(...history, { role: 'user', content: prompt });

    const result = await callOpenAICompatible(entry, requestMessages, {
      temperature: args.temperature,
      max_tokens: args.max_tokens,
    });

    if (sessionId) {
      const updatedMessages = [
        ...history,
        { role: 'user', content: prompt },
        { role: 'assistant', content: result.replyText },
      ].slice(-MAX_MESSAGES_PER_SESSION);

      chatSessions.set(sessionId, {
        alias: entry.alias,
        systemPrompt: effectiveSystemPrompt || undefined,
        messages: updatedMessages,
        updatedAt: Date.now(),
      });
      pruneSessions();
    }

    const header = `> 🤖 **第三方模型 · ${entry.alias} (\`${result.actualModel}\`)**`;
    const metaParts = [`alias=${entry.alias}`, `model=${result.actualModel}`];
    if (sessionId) metaParts.push(`session=${sessionId}`);
    if (result.usage?.total_tokens != null) metaParts.push(`tokens=${result.usage.total_tokens}`);

    return {
      content: [
        {
          type: 'text',
          text: `${header}\n\n${result.replyText}\n\n---\n[${metaParts.join(' | ')}]`,
        },
      ],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendJsonRpc(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendJsonRpc({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion =
        typeof params?.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        sendResult(id, result);
      } catch (toolErr) {
        sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: `Error: ${toolErr.message}` }],
        });
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    logError('Unhandled RPC error:', err.message);
    sendError(id, -32603, err.message || 'Internal error');
  }
}

let inputBuffer = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  inputBuffer += chunk;

  while (true) {
    const trimmedStart = inputBuffer.trimStart();
    if (!trimmedStart) {
      inputBuffer = '';
      break;
    }

    if (trimmedStart.startsWith('Content-Length:')) {
      const headerEnd = inputBuffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const headerText = inputBuffer.slice(0, headerEnd);
      const match = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        inputBuffer = inputBuffer.slice(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (Buffer.byteLength(inputBuffer.slice(bodyStart), 'utf8') < length) {
        break;
      }
      const bodyBuf = Buffer.from(inputBuffer.slice(bodyStart), 'utf8');
      const jsonText = bodyBuf.subarray(0, length).toString('utf8');
      inputBuffer = bodyBuf.subarray(length).toString('utf8');
      try {
        void handleRpcMessage(JSON.parse(jsonText));
      } catch (err) {
        logError('Invalid JSON-RPC payload (framed):', err.message);
      }
      continue;
    }

    const newlineIndex = inputBuffer.indexOf('\n');
    if (newlineIndex === -1) break;

    const line = inputBuffer.slice(0, newlineIndex).trim();
    inputBuffer = inputBuffer.slice(newlineIndex + 1);
    if (!line) continue;

    try {
      void handleRpcMessage(JSON.parse(line));
    } catch (err) {
      logError('Invalid JSON-RPC line:', err.message);
    }
  }
});

process.stdin.on('error', (err) => {
  logError('stdin error:', err.message);
});

process.on('uncaughtException', (err) => {
  logError('uncaughtException:', err.stack || err.message);
});

process.on('unhandledRejection', (reason) => {
  logError('unhandledRejection:', String(reason));
});
