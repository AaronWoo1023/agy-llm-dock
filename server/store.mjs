import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, '..');
export const STATE_PATH = path.join(PLUGIN_ROOT, 'state.json');
export const DEFAULT_TIMEOUT_MS = 120_000;
export const VALID_EFFORTS = new Set(['default', 'off', 'low', 'medium', 'high']);

export function normalizeReasoningEffort(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (!val || val === 'default' || val === 'inherit' || val === 'reset') return 'default';
  if (val === 'none' || val === 'off' || val === 'false') return 'off';
  return VALID_EFFORTS.has(val) ? val : 'default';
}

export function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

export function getEnv(primary, legacy) {
  const val = (process.env[primary] || '').trim();
  if (val) return val;
  return legacy ? (process.env[legacy] || '').trim() : '';
}

export function getConfigPath() {
  return getEnv('AGY_LLM_DOCK_CONFIG_PATH', 'CUSTOM_LLM_CONFIG_PATH') || path.join(PLUGIN_ROOT, 'models.json');
}

export function resolveApiKey(rawKey) {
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

export function loadState() {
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
        reasoningEffort: normalizeReasoningEffort(entry.reasoningEffort ?? entry.reasoning_effort),
        label: typeof entry.label === 'string' ? entry.label.trim() : '',
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
      };
    }
    return { defaultAutoRoute, defaultModel, lastActiveConversationId, sessions };
  } catch {
    return defaults;
  }
}

export function saveState(nextState) {
  const tmpPath = `${STATE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(nextState, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, STATE_PATH);
  return nextState;
}

export function touchActiveConversation(conversationId) {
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

export function saveGlobalState(patch) {
  const prev = loadState();
  const next = {
    defaultAutoRoute: typeof patch?.defaultAutoRoute === 'boolean' ? patch.defaultAutoRoute : prev.defaultAutoRoute,
    defaultModel: typeof patch?.defaultModel === 'string' ? patch.defaultModel.trim() : prev.defaultModel,
    lastActiveConversationId: prev.lastActiveConversationId || '',
    sessions: prev.sessions,
  };
  return saveState(next);
}

export function updateSessionOverride(payload) {
  const cid = String(payload?.conversationId || '').trim();
  if (!cid) throw new Error('缺少会话 ID');
  const state = loadState();
  const prev = state.sessions[cid] || {};
  state.sessions[cid] = {
    autoRoute: typeof payload?.autoRoute === 'boolean' ? payload.autoRoute : Boolean(prev.autoRoute),
    model: typeof payload?.model === 'string' ? payload.model.trim() : (prev.model || state.defaultModel || ''),
    reasoningEffort: payload?.reasoningEffort !== undefined
      ? normalizeReasoningEffort(payload.reasoningEffort)
      : normalizeReasoningEffort(prev.reasoningEffort),
    label: typeof payload?.label === 'string' && payload.label.trim() ? payload.label.trim() : (prev.label || ''),
    updatedAt: new Date().toISOString(),
  };
  saveState(state);
}

export function deleteSessionOverride(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) throw new Error('缺少会话 ID');
  const state = loadState();
  delete state.sessions[cid];
  saveState(state);
}

export function readRawModelsFile() {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) {
    return { defaultModel: '', models: {} };
  }
  const parsed = JSON.parse(stripBom(fs.readFileSync(configPath, 'utf8')));
  return {
    defaultModel: typeof parsed?.defaultModel === 'string' ? parsed.defaultModel.trim() : '',
    models: parsed?.models && typeof parsed.models === 'object' ? { ...parsed.models } : {},
  };
}

export function writeRawModelsFile(data) {
  const configPath = getConfigPath();
  const tmpPath = `${configPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, configPath);
}

export function upsertModel(payload) {
  const alias = String(payload?.alias || '').trim();
  const apiUrl = String(payload?.apiUrl || '').trim();
  const apiKey = String(payload?.apiKey || '').trim();
  const model = String(payload?.model || '').trim();
  if (!alias) throw new Error('请填写显示别名');
  if (!model) throw new Error('请填写模型名称');
  if (!apiUrl) throw new Error('请填写 API URL');

  const raw = readRawModelsFile();
  const existing = raw.models[alias] || {};
  const effort = payload?.reasoningEffort !== undefined
    ? normalizeReasoningEffort(payload.reasoningEffort)
    : normalizeReasoningEffort(existing.reasoningEffort ?? existing.reasoning_effort);
  const nextEntry = {
    ...existing,
    apiUrl,
    apiKey: apiKey || existing.apiKey || '',
    model,
    timeoutMs: Number(payload?.timeoutMs) > 0 ? Number(payload.timeoutMs) : (existing.timeoutMs || DEFAULT_TIMEOUT_MS),
  };
  if (effort !== 'default') {
    nextEntry.reasoningEffort = effort;
  } else {
    delete nextEntry.reasoningEffort;
    delete nextEntry.reasoning_effort;
  }
  raw.models[alias] = nextEntry;
  if (!raw.defaultModel || payload?.setActive) {
    raw.defaultModel = alias;
  }
  writeRawModelsFile(raw);
  if (payload?.setActive) {
    saveGlobalState({ defaultModel: alias });
  }
}

export function updateModelEffort(alias, rawEffort) {
  const name = String(alias || '').trim();
  if (!name) throw new Error('缺少模型别名');
  const raw = readRawModelsFile();
  if (!raw.models[name]) throw new Error(`模型 ${name} 不存在于 models.json`);
  const effort = normalizeReasoningEffort(rawEffort);
  if (effort === 'default') {
    delete raw.models[name].reasoningEffort;
    delete raw.models[name].reasoning_effort;
  } else {
    raw.models[name].reasoningEffort = effort;
    delete raw.models[name].reasoning_effort;
  }
  writeRawModelsFile(raw);
}

export function deleteModel(alias) {
  const name = String(alias || '').trim();
  if (!name) throw new Error('缺少模型别名');
  const raw = readRawModelsFile();
  delete raw.models[name];
  const remaining = Object.keys(raw.models);
  if (raw.defaultModel === name) {
    raw.defaultModel = remaining[0] || '';
  }
  writeRawModelsFile(raw);
  const state = loadState();
  if (state.defaultModel === name) {
    state.defaultModel = remaining[0] || '';
  }
  for (const s of Object.values(state.sessions)) {
    if (s.model === name) s.model = remaining[0] || '';
  }
  saveState(state);
}

export function loadConfig() {
  const configPath = getConfigPath();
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
              reasoningEffort: normalizeReasoningEffort(entry.reasoningEffort ?? entry.reasoning_effort),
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
        reasoningEffort: normalizeReasoningEffort(getEnv('AGY_LLM_DOCK_REASONING_EFFORT', 'CUSTOM_LLM_REASONING_EFFORT')),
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

export async function fetchLocalConversations() {
  const addr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const token = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !token) {
    return { available: false, items: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
      body: JSON.stringify({ pageSize: 40 }),
      signal: controller.signal,
    });
    if (!res.ok) return { available: false, items: [] };
    const data = await res.json();
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    const items = list
      .filter((c) => c && c.id)
      .map((c) => {
        const title = String(c?.annotations?.title || '').trim();
        const summary = String(c?.state?.summary || '').trim().replace(/\s+/g, ' ');
        return {
          conversationId: String(c.id),
          title: title || (summary ? summary.slice(0, 48) : `会话 ${String(c.id).slice(0, 8)}`),
          updateTime: String(c?.state?.updateTime || c?.metadata?.createTime || ''),
          runState: String(c?.state?.runState || ''),
        };
      });
    return { available: true, items };
  } catch {
    return { available: false, items: [] };
  } finally {
    clearTimeout(timer);
  }
}

export async function getPublicStatus() {
  const catalog = loadConfig();
  const live = await fetchLocalConversations();
  const merged = new Map();

  for (const item of live.items) {
    const override = catalog.state.sessions[item.conversationId];
    const hasOverride = Boolean(override);
    const effectiveAutoRoute = hasOverride
      ? Boolean(override.autoRoute)
      : Boolean(catalog.state.defaultAutoRoute);
    const model = override?.model && catalog.models[override.model]
      ? override.model
      : catalog.defaultModel;

    merged.set(item.conversationId, {
      conversationId: item.conversationId,
      title: item.title || override?.label || `会话 ${item.conversationId.slice(0, 8)}`,
      updateTime: item.updateTime,
      isRunning: item.runState === 'RUN_STATE_RUNNING',
      hasOverride,
      effectiveAutoRoute,
      model,
      reasoningEffort: normalizeReasoningEffort(override?.reasoningEffort),
    });
  }

  for (const [cid, override] of Object.entries(catalog.state.sessions)) {
    if (merged.has(cid)) continue;
    const model = override?.model && catalog.models[override.model]
      ? override.model
      : catalog.defaultModel;
    merged.set(cid, {
      conversationId: cid,
      title: override.label || `会话 ${cid.slice(0, 8)}`,
      updateTime: override.updatedAt || '',
      isRunning: false,
      hasOverride: true,
      effectiveAutoRoute: Boolean(override.autoRoute),
      model,
      reasoningEffort: normalizeReasoningEffort(override?.reasoningEffort),
    });
  }

  const sessions = [...merged.values()].sort((a, b) =>
    (b.updateTime || '').localeCompare(a.updateTime || '')
  );

  return {
    defaultAutoRoute: catalog.state.defaultAutoRoute,
    defaultAlias: catalog.defaultModel,
    lastActiveConversationId: catalog.state.lastActiveConversationId || '',
    envConversationId: (process.env.AGY_LLM_DOCK_CONVERSATION_ID || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim(),
    configPath: catalog.configPath,
    configFileExists: catalog.configFileExists,
    configError: catalog.configError,
    liveSyncAvailable: live.available,
    sessions,
    models: Object.values(catalog.models).map((m) => ({
      alias: m.alias,
      model: m.model,
      apiUrl: m.apiUrl,
      reasoningEffort: m.reasoningEffort || 'default',
      hasApiKey: Boolean(m.apiKey),
      apiKeySource: m.apiKeySource,
      origin: m.origin,
      isDefault: m.alias === catalog.defaultModel,
    })),
  };
}
