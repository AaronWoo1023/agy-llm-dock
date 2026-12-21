import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildUserMessageContent,
  isMultimodalRejection,
  resolveAudios,
  resolveImages,
  summarizeForHistory,
} from './media.mjs';
import {
  DEFAULT_TIMEOUT_MS,
  PLUGIN_ROOT,
  deleteModel,
  deleteSessionOverride,
  getEnv,
  getPublicStatus,
  loadConfig,
  loadState,
  normalizeReasoningEffort,
  saveGlobalState,
  saveState,
  touchActiveConversation,
  updateModelEffort,
  updateSessionOverride,
  upsertModel,
} from './store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_INFO = { name: 'agy-llm-dock', version: '0.8.0' };
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const MAX_SESSIONS = 100;
const MAX_MESSAGES_PER_SESSION = 40;
const UI_RESOURCE_URI = 'ui://agy-llm-dock/panel.html';
const UI_RESOURCE_MIME = 'text/html;profile=mcp-app';
const UI_PANEL_HTML_PATH = path.join(PLUGIN_ROOT, 'ui', 'panel.html');

function loadPanelHtml() {
  const overridePath = (process.env.AGY_LLM_DOCK_PANEL_HTML || '').trim();
  const targetPath = overridePath || UI_PANEL_HTML_PATH;
  return fs.readFileSync(targetPath, 'utf8');
}

/** @type {Map<string, { alias: string, systemPrompt?: string, messages: Array<{ role: string, content: string }>, updatedAt: number }>} */
const chatSessions = new Map();
/** @type {Set<string>} */
const unsupportedEffortCache = new Set();

function logError(message, detail) {
  const suffix = detail ? ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '';
  process.stderr.write(`[agy-llm-dock] ${message}${suffix}\n`);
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

function resolveEffectiveEffort(callEffort, sessionEffort, modelEffort) {
  const callVal = normalizeReasoningEffort(callEffort);
  if (callVal !== 'default') return { effort: callVal, source: 'call' };
  const sessVal = normalizeReasoningEffort(sessionEffort);
  if (sessVal !== 'default') return { effort: sessVal, source: 'session' };
  const modelVal = normalizeReasoningEffort(modelEffort);
  if (modelVal !== 'default') return { effort: modelVal, source: 'model' };
  const envVal = normalizeReasoningEffort(getEnv('AGY_LLM_DOCK_REASONING_EFFORT', 'CUSTOM_LLM_REASONING_EFFORT'));
  if (envVal !== 'default') return { effort: envVal, source: 'env' };
  return { effort: 'default', source: 'default' };
}

function resolveSessionRouting(config, conversationId) {
  const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
  const override = cid && config.state.sessions[cid] ? config.state.sessions[cid] : null;
  const effectiveAutoRoute = override ? Boolean(override.autoRoute) : Boolean(config.state.defaultAutoRoute);
  const preferredAlias = override?.model && config.models[override.model]
    ? override.model
    : config.defaultModel;
  const activeEntry = preferredAlias ? config.models[preferredAlias] : null;
  const effortInfo = resolveEffectiveEffort(null, override?.reasoningEffort, activeEntry?.reasoningEffort);

  return {
    conversationId: cid || null,
    source: override ? 'session' : 'default',
    effectiveAutoRoute,
    defaultAutoRoute: Boolean(config.state.defaultAutoRoute),
    effectiveAlias: activeEntry?.alias || null,
    effectiveModel: activeEntry?.model || null,
    apiUrl: activeEntry?.apiUrl || null,
    effectiveReasoningEffort: effortInfo.effort,
    reasoningEffortSource: effortInfo.source,
    modelReasoningEffort: activeEntry?.reasoningEffort || 'default',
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

function isUnsupportedEffortError(status, errText) {
  if (status !== 400 && status !== 422) return false;
  const lower = String(errText || '').toLowerCase();
  if (!lower.includes('reasoning_effort')) return false;
  return (
    lower.includes('unknown') ||
    lower.includes('unsupported') ||
    lower.includes('unrecognized') ||
    lower.includes('not support') ||
    lower.includes('extra_forbidden') ||
    lower.includes('unexpected')
  );
}

async function callOpenAICompatible(entry, messages, options = {}) {
  if (!entry.apiUrl) {
    throw new Error(`Model "${entry.alias}" is missing apiUrl.`);
  }
  if (!entry.model) {
    throw new Error(`Model "${entry.alias}" is missing model name.`);
  }

  const endpoint = normalizeCompletionsUrl(entry.apiUrl);
  const cacheKey = `${endpoint}::${entry.model}`;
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

  const effectiveEffort = normalizeReasoningEffort(options.reasoning_effort);
  let effortApplied = false;
  if (effectiveEffort !== 'default' && !unsupportedEffortCache.has(cacheKey)) {
    payload.reasoning_effort = effectiveEffort === 'off' ? 'none' : effectiveEffort;
    effortApplied = true;
  }

  const sendOnce = async (bodyObj) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), entry.timeoutMs || DEFAULT_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
      });
      const rawText = await response.text();
      let data = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
      return { response, rawText, data };
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error(`Request to ${endpoint} timed out after ${entry.timeoutMs || DEFAULT_TIMEOUT_MS}ms.`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  let attempt = await sendOnce(payload);
  let effortFallback = false;

  if (!attempt.response.ok && effortApplied) {
    const apiErr = attempt.data?.error?.message || attempt.data?.message || attempt.rawText.slice(0, 500) || '';
    if (isUnsupportedEffortError(attempt.response.status, apiErr)) {
      logError(`reasoning_effort fallback: model=${entry.model} effort=${effectiveEffort} reason="${apiErr.slice(0, 120)}", retrying once without reasoning_effort`);
      const retryPayload = { ...payload };
      delete retryPayload.reasoning_effort;
      attempt = await sendOnce(retryPayload);
      if (attempt.response.ok) {
        unsupportedEffortCache.add(cacheKey);
        effortFallback = true;
      }
    }
  }

  if (!attempt.response.ok) {
    const apiErr = attempt.data?.error?.message || attempt.data?.message || attempt.rawText.slice(0, 500) || attempt.response.statusText;
    if (options.hasMultimodal && isMultimodalRejection(attempt.response.status, apiErr)) {
      const mediaDesc = [
        options.imageCount ? `${options.imageCount} 张图片` : '',
        options.audioCount ? `${options.audioCount} 个音频` : '',
      ].filter(Boolean).join(' + ');
      const err = new Error(
        `模型 "${entry.model}" 可能不支持本次多模态输入（HTTP ${attempt.response.status}，收到 ${mediaDesc || '多模态内容'}）。` +
        `建议改用支持视觉/音频的模型（如 gpt-4o / claude-3.5-sonnet / gemini-2.0-flash 等），或移除 images/audio 参数。` +
        `原始响应: ${apiErr.slice(0, 400)}`
      );
      err.code = 'MULTIMODAL_UNSUPPORTED';
      throw err;
    }
    throw new Error(`HTTP ${attempt.response.status} from ${endpoint}: ${apiErr}`);
  }

  const choice = attempt.data?.choices?.[0];
  const replyText = extractMessageText(choice?.message);
  if (!replyText) {
    throw new Error(`Model "${entry.model}" returned an empty response.`);
  }

  return {
    replyText,
    actualModel: attempt.data?.model || entry.model,
    usage: attempt.data?.usage || null,
    finishReason: choice?.finish_reason || null,
    effectiveEffort: effortFallback ? 'default' : effectiveEffort,
    effortFallback,
  };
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
        reasoning_effort: {
          type: 'string',
          enum: ['default', 'off', 'low', 'medium', 'high'],
          description: 'Optional reasoning effort override for this conversation (default inherits model/env setting).',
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
      'Send a single-turn or multi-turn text/multimodal prompt (images and/or wav/mp3 audio) to a configured third-party OpenAI-compatible LLM. Pass conversation_id to automatically use that conversation\'s assigned model and isolated memory.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The user text prompt to send to the third-party model. Optional when images or audio are provided.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of images. Each item can be a local file path (absolute/relative or file:// URI), HTTP(S) URL, or data:image/... URI.',
        },
        image_detail: {
          type: 'string',
          enum: ['auto', 'low', 'high'],
          description: 'Optional vision detail level applied to all images (default: auto).',
        },
        audio: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of audio clips. Each item can be a local .wav/.mp3 path or data:audio/wav|mp3;base64,... URI.',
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
        reasoning_effort: {
          type: 'string',
          enum: ['default', 'off', 'low', 'medium', 'high'],
          description: 'Optional one-shot reasoning effort override for this call.',
        },
      },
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
  {
    name: 'agy_llm_dock_panel_ui',
    title: 'AGY LLM Dock',
    description:
      'Open the AGY LLM Dock visual control panel to configure global/per-session third-party LLM routing, reasoning effort, and model endpoints.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: UI_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'AGY LLM Dock' },
        ],
      },
    },
  },
  {
    name: 'agy_llm_dock_ui_action',
    description:
      'App-only backend bridge for the AGY LLM Dock MCP App panel UI.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'get_state',
            'update_global',
            'update_conversation',
            'delete_conversation',
            'save_model',
            'update_model_effort',
            'delete_model',
          ],
        },
        defaultAutoRoute: { type: 'boolean' },
        defaultModel: { type: 'string' },
        conversationId: { type: 'string' },
        autoRoute: { type: 'boolean' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string' },
        label: { type: 'string' },
        alias: { type: 'string' },
        apiUrl: { type: 'string' },
        apiKey: { type: 'string' },
        setActive: { type: 'boolean' },
        timeoutMs: { type: 'number' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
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
      const nextEffort = args.reasoning_effort !== undefined
        ? normalizeReasoningEffort(args.reasoning_effort)
        : (prev.reasoningEffort || 'default');
      state.sessions[cid] = {
        autoRoute: typeof args.auto_route === 'boolean' ? args.auto_route : (prev.autoRoute ?? true),
        model: resolvedAlias || prev.model || config.defaultModel || '',
        reasoningEffort: nextEffort,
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
      reasoningEffort: entry.reasoningEffort || 'default',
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
    const rawImages = Array.isArray(args.images) ? args.images : [];
    const rawAudios = Array.isArray(args.audio) ? args.audio : [];

    if (!prompt && rawImages.length === 0 && rawAudios.length === 0) {
      throw new Error('At least one of "prompt", "images", or "audio" must be provided.');
    }

    const images = await resolveImages(rawImages, args.image_detail || 'auto', process.cwd());
    const audios = await resolveAudios(rawAudios, process.cwd());
    if (!prompt && images.length === 0 && audios.length === 0) {
      throw new Error('At least one non-empty "prompt", "images", or "audio" item must be provided.');
    }

    const userContent = buildUserMessageContent({ prompt, images, audios });
    const hasMultimodal = Array.isArray(userContent);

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
    requestMessages.push(...history, { role: 'user', content: userContent });

    const sessionOverride = conversationId ? config.state.sessions[conversationId] : null;
    const effortInfo = resolveEffectiveEffort(
      args.reasoning_effort,
      sessionOverride?.reasoningEffort,
      entry.reasoningEffort
    );

    const result = await callOpenAICompatible(entry, requestMessages, {
      temperature: args.temperature,
      max_tokens: args.max_tokens,
      reasoning_effort: effortInfo.effort,
      hasMultimodal,
      imageCount: images.length,
      audioCount: audios.length,
    });

    if (sessionId) {
      const historyUserContent = hasMultimodal
        ? summarizeForHistory({ prompt, images, audios })
        : prompt;
      const updatedMessages = [
        ...history,
        { role: 'user', content: historyUserContent },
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

    const actualModel = result.actualModel ?? '';
    const icon = `${entry.alias ?? ''} ${actualModel}`.toLowerCase().includes('deepseek')
      ? '🐋'
      : '✦';
    const header = `> ${icon} **第三方模型 · ${entry.alias} (\`${actualModel}\`)**`;
    const metaParts = [`alias=${entry.alias}`, `model=${result.actualModel}`];
    if (result.effectiveEffort && result.effectiveEffort !== 'default') {
      metaParts.push(`effort=${result.effectiveEffort}`);
    }
    if (images.length > 0) metaParts.push(`images=${images.length}`);
    if (audios.length > 0) metaParts.push(`audio=${audios.length}`);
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

  if (name === 'agy_llm_dock_panel_ui') {
    const status = await getPublicStatus();
    return {
      content: [
        {
          type: 'text',
          text: `AGY LLM Dock 控制台已打开（已配置 ${status.models.length} 个模型，全局默认路由：${status.defaultAutoRoute ? '开启' : '关闭'}）。`,
        },
      ],
      structuredContent: {
        ok: true,
        data: status,
      },
    };
  }

  if (name === 'agy_llm_dock_ui_action') {
    const action = String(args.action || '').trim();
    if (!action) {
      throw new Error('Missing required parameter "action".');
    }
    if (action === 'get_state') {
      const status = await getPublicStatus();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data: status }) }],
        structuredContent: { ok: true, data: status },
      };
    }
    if (action === 'update_global') {
      saveGlobalState({
        defaultAutoRoute: typeof args.defaultAutoRoute === 'boolean' ? args.defaultAutoRoute : undefined,
        defaultModel: typeof args.defaultModel === 'string' ? args.defaultModel : undefined,
      });
      const status = await getPublicStatus();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data: status }) }],
        structuredContent: { ok: true, data: status },
      };
    }
    if (action === 'update_conversation') {
      updateSessionOverride({
        conversationId: args.conversationId,
        autoRoute: args.autoRoute,
        model: args.model,
        reasoningEffort: args.reasoningEffort,
        label: args.label,
      });
      const status = await getPublicStatus();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data: status }) }],
        structuredContent: { ok: true, data: status },
      };
    }
    if (action === 'delete_conversation') {
      deleteSessionOverride(args.conversationId);
      const status = await getPublicStatus();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data: status }) }],
        structuredContent: { ok: true, data: status },
      };
    }
    if (action === 'save_model') {
      upsertModel({
        alias: args.alias,
        model: args.model,
        apiUrl: args.apiUrl,
        apiKey: args.apiKey,
        reasoningEffort: args.reasoningEffort,
        setActive: args.setActive,
        timeoutMs: args.timeoutMs,
      });
      const status = await getPublicStatus();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data: status }) }],
        structuredContent: { ok: true, data: status },
      };
    }
    if (action === 'update_model_effort') {
      updateModelEffort(args.alias, args.reasoningEffort);
      const status = await getPublicStatus();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data: status }) }],
        structuredContent: { ok: true, data: status },
      };
    }
    if (action === 'delete_model') {
      deleteModel(args.alias);
      const status = await getPublicStatus();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data: status }) }],
        structuredContent: { ok: true, data: status },
      };
    }
    throw new Error(`Unsupported ui action: ${action}`);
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
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'resources/list') {
      sendResult(id, {
        resources: [
          {
            uri: UI_RESOURCE_URI,
            name: 'AGY LLM Dock Panel',
            description: 'AGY LLM Dock 可视化控制台，支持全局与单会话第三方模型路由、思考深度及模型端点配置。',
            mimeType: UI_RESOURCE_MIME,
            _meta: {
              ui: { prefersBorder: false },
            },
          },
        ],
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri.trim() : '';
      if (!uri) {
        sendError(id, -32602, 'Missing resource uri');
        return;
      }
      if (uri !== UI_RESOURCE_URI) {
        sendError(id, -32002, `Resource not found: ${uri}`);
        return;
      }
      try {
        const html = loadPanelHtml();
        sendResult(id, {
          contents: [
            {
              uri: UI_RESOURCE_URI,
              mimeType: UI_RESOURCE_MIME,
              text: html,
            },
          ],
        });
      } catch (readErr) {
        sendError(id, -32603, `Failed to read panel UI: ${readErr.message}`);
      }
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
