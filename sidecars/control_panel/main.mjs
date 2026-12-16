import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, '..', '..');
const STATE_PATH = path.join(PLUGIN_ROOT, 'state.json');
const DEFAULT_TIMEOUT_MS = 120_000;
const VALID_EFFORTS = new Set(['default', 'off', 'low', 'medium', 'high']);

function normalizeReasoningEffort(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (!val || val === 'default' || val === 'inherit' || val === 'reset') return 'default';
  if (val === 'none' || val === 'off' || val === 'false') return 'off';
  return VALID_EFFORTS.has(val) ? val : 'default';
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function getEnv(primary, legacy) {
  const val = (process.env[primary] || '').trim();
  if (val) return val;
  return legacy ? (process.env[legacy] || '').trim() : '';
}

function getConfigPath() {
  return getEnv('AGY_LLM_DOCK_CONFIG_PATH', 'CUSTOM_LLM_CONFIG_PATH') || path.join(PLUGIN_ROOT, 'models.json');
}

function resolveApiKey(rawKey) {
  if (typeof rawKey !== 'string') return { value: '', source: 'missing' };
  const trimmed = rawKey.trim();
  if (!trimmed) return { value: '', source: 'missing' };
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

function loadState() {
  const defaults = { defaultAutoRoute: false, defaultModel: '', lastActiveConversationId: '', sessions: {} };
  if (!fs.existsSync(STATE_PATH)) return defaults;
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

function writeState(next) {
  const tmpPath = `${STATE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, STATE_PATH);
  return next;
}

function saveGlobalState(patch) {
  const prev = loadState();
  const next = {
    defaultAutoRoute: typeof patch?.defaultAutoRoute === 'boolean' ? patch.defaultAutoRoute : prev.defaultAutoRoute,
    defaultModel: typeof patch?.defaultModel === 'string' ? patch.defaultModel.trim() : prev.defaultModel,
    lastActiveConversationId: prev.lastActiveConversationId || '',
    sessions: prev.sessions,
  };
  return writeState(next);
}

function updateSessionOverride(payload) {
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
  writeState(state);
}

function deleteSessionOverride(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) throw new Error('缺少会话 ID');
  const state = loadState();
  delete state.sessions[cid];
  writeState(state);
}

function readRawModelsFile() {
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

function writeRawModelsFile(data) {
  const configPath = getConfigPath();
  const tmpPath = `${configPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, configPath);
}

function upsertModel(payload) {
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

function updateModelEffort(alias, rawEffort) {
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

function deleteModel(alias) {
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
  writeState(state);
}

function loadCatalog() {
  const configPath = getConfigPath();
  const models = {};
  let fileDefault = '';
  let configError = null;
  let configFileExists = false;

  if (fs.existsSync(configPath)) {
    configFileExists = true;
    try {
      const parsed = JSON.parse(stripBom(fs.readFileSync(configPath, 'utf8')));
      if (typeof parsed?.defaultModel === 'string') {
        fileDefault = parsed.defaultModel.trim();
      }
      if (parsed?.models && typeof parsed.models === 'object') {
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
            origin: 'models.json',
          };
        }
      }
    } catch (err) {
      configError = `配置解析失败: ${err.message}`;
    }
  }

  const envUrl = getEnv('AGY_LLM_DOCK_API_URL', 'CUSTOM_LLM_API_URL');
  const envKey = getEnv('AGY_LLM_DOCK_API_KEY', 'CUSTOM_LLM_API_KEY');
  const envModel = getEnv('AGY_LLM_DOCK_MODEL', 'CUSTOM_LLM_MODEL');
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
        timeoutMs: DEFAULT_TIMEOUT_MS,
        origin: 'environment',
      };
    }
  }

  const state = loadState();
  const aliases = Object.keys(models);
  let defaultAlias = '';
  if (state.defaultModel && models[state.defaultModel]) {
    defaultAlias = state.defaultModel;
  } else if (fileDefault && models[fileDefault]) {
    defaultAlias = fileDefault;
  } else {
    defaultAlias = aliases[0] || '';
  }

  return { configPath, configFileExists, configError, state, defaultAlias, models };
}

async function fetchLocalConversations() {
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

async function getPublicStatus() {
  const catalog = loadCatalog();
  const live = await fetchLocalConversations();
  const merged = new Map();

  // 1. Add all live conversations from Antigravity sidebar
  for (const item of live.items) {
    const override = catalog.state.sessions[item.conversationId];
    const hasOverride = Boolean(override);
    const effectiveAutoRoute = hasOverride
      ? Boolean(override.autoRoute)
      : Boolean(catalog.state.defaultAutoRoute);
    const model = override?.model && catalog.models[override.model]
      ? override.model
      : catalog.defaultAlias;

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

  // 2. Also include any stored overrides not in the top 40 live list
  for (const [cid, override] of Object.entries(catalog.state.sessions)) {
    if (merged.has(cid)) continue;
    const model = override?.model && catalog.models[override.model]
      ? override.model
      : catalog.defaultAlias;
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
    defaultAlias: catalog.defaultAlias,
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
      isDefault: m.alias === catalog.defaultAlias,
    })),
  };
}

function renderHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AGY LLM Dock 控制台</title>
<script src="/preload.js"></script>
<style>
:root {
  color-scheme: light dark;
  --cl-bg: var(--background, #f6f7f9);
  --cl-fg: var(--foreground, #111827);
  --cl-muted: color-mix(in srgb, var(--cl-fg) 58%, transparent);
  --cl-subtle: color-mix(in srgb, var(--cl-fg) 42%, transparent);
  --cl-card: var(--card, #ffffff);
  --cl-surface: color-mix(in srgb, var(--cl-fg) 4%, transparent);
  --cl-hover: color-mix(in srgb, var(--cl-fg) 7%, transparent);
  --cl-border: color-mix(in srgb, var(--cl-fg) 12%, transparent);
  --cl-border-strong: color-mix(in srgb, var(--cl-fg) 22%, transparent);
  --cl-accent: #2563eb;
  --cl-accent-soft: color-mix(in srgb, #2563eb 11%, transparent);
  --cl-ok: #16a34a;
  --cl-ok-soft: color-mix(in srgb, #16a34a 14%, transparent);
  --cl-bad: #dc2626;
  --cl-bad-soft: color-mix(in srgb, #dc2626 11%, transparent);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  background: var(--cl-bg);
  color: var(--cl-fg);
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: var(--cl-card);
  border-bottom: 1px solid var(--cl-border);
  padding: 12px 18px;
}
.topbar-inner {
  max-width: 740px;
  margin: 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.route-control {
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
  user-select: none;
}
.switch {
  position: relative;
  width: 36px;
  height: 20px;
  border-radius: 999px;
  background: var(--cl-border-strong);
  transition: background 0.18s ease;
  flex-shrink: 0;
  cursor: pointer;
}
.switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
  transition: transform 0.18s ease;
}
.switch.on { background: var(--cl-ok); }
.switch.on::after { transform: translateX(16px); }
.route-text { display: flex; flex-direction: column; }
.route-title { font-size: 13.5px; font-weight: 600; color: var(--cl-fg); line-height: 1.25; }
.route-desc { font-size: 11.5px; color: var(--cl-muted); line-height: 1.3; }
.model-picker { display: flex; align-items: center; gap: 8px; }
.picker-label { font-size: 12px; color: var(--cl-muted); white-space: nowrap; }
select {
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--cl-fg);
  background: var(--cl-bg);
  border: 1px solid var(--cl-border-strong);
  border-radius: 8px;
  padding: 0 24px 0 10px;
  height: 30px;
  min-width: 140px;
  max-width: 220px;
  cursor: pointer;
  outline: none;
}
select:focus { border-color: var(--cl-accent); }

.main {
  max-width: 740px;
  margin: 0 auto;
  padding: 16px 18px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.toast {
  display: none;
  padding: 9px 12px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 500;
}
.toast.show { display: block; }
.toast.ok { background: var(--cl-ok-soft); color: var(--cl-ok); }
.toast.err { background: var(--cl-bad-soft); color: var(--cl-bad); }

.section {
  background: var(--cl-card);
  border: 1px solid var(--cl-border);
  border-radius: 14px;
  overflow: hidden;
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--cl-border);
  flex-wrap: wrap;
}
.section-title-group { display: flex; align-items: center; gap: 8px; }
.section-title { font-size: 13.5px; font-weight: 600; color: var(--cl-fg); }
.count-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--cl-surface);
  color: var(--cl-muted);
}
.search-input {
  font: inherit;
  font-size: 12.5px;
  color: var(--cl-fg);
  background: var(--cl-bg);
  border: 1px solid var(--cl-border-strong);
  border-radius: 8px;
  padding: 0 10px;
  height: 30px;
  width: 200px;
  outline: none;
}
.search-input:focus { border-color: var(--cl-accent); }
.search-input::placeholder { color: var(--cl-subtle); }

.btn {
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--cl-border-strong);
  background: transparent;
  color: var(--cl-fg);
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.btn:hover { background: var(--cl-hover); }
.btn-primary { background: var(--cl-accent); border-color: var(--cl-accent); color: #ffffff; }
.btn-primary:hover { background: #1d4ed8; border-color: #1d4ed8; }
.btn-ghost-danger { border-color: transparent; color: var(--cl-muted); height: 28px; padding: 0 9px; }
.btn-ghost-danger:hover { background: var(--cl-bad-soft); color: var(--cl-bad); }

.session-scroll {
  max-height: 360px;
  overflow-y: auto;
}
.session-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px 10px 13px;
  border-left: 3px solid transparent;
  border-bottom: 1px solid var(--cl-border);
  transition: background 0.14s ease, border-color 0.14s ease;
}
.session-row:last-child { border-bottom: none; }
.session-row.enabled { background: var(--cl-ok-soft); }
.session-row.current {
  background: linear-gradient(90deg, var(--cl-accent-soft), transparent 85%);
  border-left-color: var(--cl-accent);
}
.session-row.current.enabled {
  background: linear-gradient(90deg, var(--cl-accent-soft) 0%, var(--cl-ok-soft) 100%);
  border-left-color: var(--cl-accent);
}
.session-row.current .session-label {
  font-weight: 600;
}
.badge-current {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--cl-accent);
  color: #ffffff;
  flex-shrink: 0;
}
.session-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}
.session-meta { min-width: 0; flex: 1; display: flex; flex-direction: column; }
.session-title-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.session-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--cl-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--cl-ok);
  flex-shrink: 0;
}
.session-sub {
  font-size: 11px;
  color: var(--cl-muted);
}
.session-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }

.model-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  cursor: pointer;
  transition: background 0.14s ease;
  border-bottom: 1px solid var(--cl-border);
}
.model-item:last-child { border-bottom: none; }
.model-item:hover { background: var(--cl-surface); }
.model-item.active { background: var(--cl-accent-soft); }
.model-left { display: flex; align-items: flex-start; gap: 11px; min-width: 0; flex: 1; }
.radio-dot {
  margin-top: 4px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 2px solid var(--cl-border-strong);
  flex-shrink: 0;
  position: relative;
}
.model-item.active .radio-dot { border-color: var(--cl-accent); }
.model-item.active .radio-dot::after {
  content: "";
  position: absolute;
  inset: 3px;
  border-radius: 50%;
  background: var(--cl-accent);
}
.model-info { min-width: 0; flex: 1; }
.model-name-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.model-alias { font-size: 13.5px; font-weight: 600; color: var(--cl-fg); }
.tag {
  font-size: 11px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 6px;
  background: var(--cl-surface);
  color: var(--cl-muted);
}
.tag-active { background: var(--cl-accent); color: #ffffff; }
.model-detail {
  margin-top: 3px;
  font-size: 12px;
  color: var(--cl-muted);
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
}
.model-detail code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  color: var(--cl-muted);
}
.empty-state {
  padding: 20px 16px;
  text-align: center;
  color: var(--cl-muted);
  font-size: 12.5px;
}

.form-drawer {
  display: none;
  padding: 16px;
  background: var(--cl-card);
  border: 1px solid var(--cl-border);
  border-radius: 14px;
}
.form-drawer.open { display: block; }
.form-title { font-size: 13.5px; font-weight: 600; margin-bottom: 12px; color: var(--cl-fg); }
.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 14px;
}
@media (max-width: 520px) { .form-grid { grid-template-columns: 1fr; } }
.field { display: flex; flex-direction: column; gap: 5px; }
.field label { font-size: 12px; font-weight: 500; color: var(--cl-muted); }
.field input {
  font: inherit;
  font-size: 13px;
  color: var(--cl-fg);
  background: var(--cl-bg);
  border: 1px solid var(--cl-border-strong);
  border-radius: 8px;
  padding: 0 10px;
  height: 34px;
  outline: none;
  width: 100%;
}
.field input:focus { border-color: var(--cl-accent); }
.field input::placeholder { color: var(--cl-subtle); }
.field select {
  font: inherit;
  font-size: 13px;
  color: var(--cl-fg);
  background: var(--cl-bg);
  border: 1px solid var(--cl-border-strong);
  border-radius: 8px;
  padding: 0 24px 0 10px;
  height: 34px;
  outline: none;
  width: 100%;
  max-width: none;
}
.model-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.effort-select {
  min-width: 96px !important;
  max-width: 118px !important;
  height: 28px !important;
  font-size: 12px !important;
  padding: 0 20px 0 8px !important;
}
.form-footer { margin-top: 14px; display: flex; justify-content: flex-end; gap: 8px; }
.meta-foot { font-size: 11.5px; color: var(--cl-subtle); padding: 0 4px; word-break: break-all; }
</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div id="toggleWrap" class="route-control" role="switch" aria-checked="false" tabindex="0">
        <span id="toggleSwitch" class="switch"></span>
        <div class="route-text">
          <span id="toggleTitle" class="route-title">全局默认：关闭</span>
          <span id="toggleDesc" class="route-desc">新会话默认使用原生模型；对话内可用 /agy-llm-dock on 快捷开启</span>
        </div>
      </div>

      <div class="model-picker">
        <span class="picker-label">默认模型</span>
        <select id="defaultModelSelect" aria-label="默认第三方模型"></select>
      </div>
    </div>
  </header>

  <main class="main">
    <div id="toast" class="toast"></div>

    <section class="section">
      <div class="section-head">
        <div class="section-title-group">
          <span class="section-title">模型列表</span>
          <span id="modelCount" class="count-pill">0</span>
        </div>
        <button id="toggleFormBtn" class="btn" type="button">+ 添加模型</button>
      </div>
      <div id="modelList"></div>
    </section>

    <section id="formDrawer" class="form-drawer">
      <div class="form-title">添加 / 更新第三方模型</div>
      <div class="form-grid">
        <div class="field">
          <label for="fAlias">显示别名</label>
          <input id="fAlias" placeholder="例如 deepseek" />
        </div>
        <div class="field">
          <label for="fModel">模型名称 (model)</label>
          <input id="fModel" placeholder="例如 deepseek-chat" />
        </div>
        <div class="field">
          <label for="fUrl">API URL</label>
          <input id="fUrl" placeholder="例如 https://api.deepseek.com/v1" />
        </div>
        <div class="field">
          <label for="fKey">API Key</label>
          <input id="fKey" type="password" placeholder="sk-... 或 env:OPENAI_API_KEY" />
        </div>
        <div class="field">
          <label for="fEffort">默认思考深度</label>
          <select id="fEffort">
            <option value="default">默认（不传参）</option>
            <option value="off">关闭（off / none）</option>
            <option value="low">低（low）</option>
            <option value="medium">中（medium）</option>
            <option value="high">高（high）</option>
          </select>
        </div>
      </div>
      <div class="form-footer">
        <button id="cancelFormBtn" class="btn" type="button">取消</button>
        <button id="saveModelBtn" class="btn btn-primary" type="button">保存并设为默认</button>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <div class="section-title-group">
          <span class="section-title">会话列表</span>
          <span id="sessionCount" class="count-pill">0</span>
        </div>
        <input id="sessionSearch" class="search-input" placeholder="搜索会话标题…" />
      </div>
      <div id="sessionList" class="session-scroll"></div>
    </section>

    <div id="configPathHint" class="meta-foot"></div>
  </main>

<script>
let currentState = null;
let lastDigest = '';
let searchQuery = '';
let toastTimer = null;

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  return res.json();
}

function showToast(text, kind = 'ok', persistent = false) {
  const el = document.getElementById('toast');
  clearTimeout(toastTimer);
  if (!text) { el.className = 'toast'; return; }
  el.textContent = text;
  el.className = 'toast show ' + kind;
  if (!persistent) toastTimer = setTimeout(() => { el.className = 'toast'; }, 2800);
}

function setFormOpen(open) {
  const drawer = document.getElementById('formDrawer');
  const btn = document.getElementById('toggleFormBtn');
  drawer.className = 'form-drawer' + (open ? ' open' : '');
  btn.textContent = open ? '收起' : '+ 添加模型';
}

function formatShortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return mm + '-' + dd + ' ' + hh + ':' + mi;
}

function parseTs(iso) {
  const n = Date.parse(iso || '');
  return Number.isFinite(n) ? n : 0;
}

function resolveActiveConversationId(data) {
  const list = data.sessions || [];
  if (!list.length) return null;
  const byId = new Map(list.map((s) => [s.conversationId, s]));
  const params = new URLSearchParams(window.location.search || '');
  const explicitId = (
    params.get('conversationId') ||
    params.get('sessionId') ||
    data.envConversationId ||
    ''
  ).trim();
  const mcpId = (data.lastActiveConversationId || '').trim();
  const running = list.filter((s) => s.isRunning);
  const newest = (arr) => [...arr].sort((a, b) =>
    parseTs(b.updateTime) - parseTs(a.updateTime) || a.conversationId.localeCompare(b.conversationId)
  )[0];

  const picked =
    (explicitId && byId.get(explicitId)) ||
    (mcpId && byId.get(mcpId)) ||
    (running.length === 1 ? running[0] : null) ||
    (running.length > 1 ? newest(running) : null) ||
    newest(list);

  return picked ? picked.conversationId : null;
}

function renderSessions(data) {
  const all = data.sessions || [];
  const activeId = resolveActiveConversationId(data);
  const sorted = [...all].sort((a, b) => {
    const aCur = a.conversationId === activeId ? 1 : 0;
    const bCur = b.conversationId === activeId ? 1 : 0;
    if (aCur !== bCur) return bCur - aCur;
    return parseTs(b.updateTime) - parseTs(a.updateTime) || a.conversationId.localeCompare(b.conversationId);
  });

  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? sorted.filter((s) => (s.title || '').toLowerCase().includes(q) || s.conversationId.toLowerCase().includes(q))
    : sorted;

  const enabledCount = all.filter((s) => s.effectiveAutoRoute).length;
  document.getElementById('sessionCount').textContent = enabledCount + ' / ' + all.length + ' 已开启';

  const container = document.getElementById('sessionList');
  container.innerHTML = '';
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = all.length
      ? '没有匹配的会话'
      : '未读取到会话列表。可在任意对话输入框输入 /agy-llm-dock on 快速开启当前会话。';
    container.appendChild(empty);
    return;
  }

  for (const s of filtered) {
    const isCurrent = s.conversationId === activeId;
    const row = document.createElement('div');
    row.className = 'session-row' + (isCurrent ? ' current' : '') + (s.effectiveAutoRoute ? ' enabled' : '');
    if (isCurrent) row.setAttribute('aria-current', 'true');

    const left = document.createElement('div');
    left.className = 'session-left';

    const sw = document.createElement('span');
    sw.className = 'switch' + (s.effectiveAutoRoute ? ' on' : '');
    sw.title = s.effectiveAutoRoute ? '点击关闭此会话的第三方模型' : '点击开启此会话的第三方模型';
    sw.onclick = () => updateSession({
      conversationId: s.conversationId,
      autoRoute: !s.effectiveAutoRoute,
      label: s.title,
    });

    const meta = document.createElement('div');
    meta.className = 'session-meta';

    const titleRow = document.createElement('div');
    titleRow.className = 'session-title-row';
    if (isCurrent) {
      const curBadge = document.createElement('span');
      curBadge.className = 'badge-current';
      curBadge.textContent = '当前';
      titleRow.appendChild(curBadge);
    }
    if (s.isRunning) {
      const dot = document.createElement('span');
      dot.className = 'live-dot';
      dot.title = '进行中';
      titleRow.appendChild(dot);
    }
    const label = document.createElement('span');
    label.className = 'session-label';
    label.textContent = s.title;
    label.title = s.title;
    titleRow.appendChild(label);

    const sub = document.createElement('span');
    sub.className = 'session-sub';
    const timeText = formatShortTime(s.updateTime);
    const stateText = s.effectiveAutoRoute ? '已开启第三方模型' : '原生模型';
    const effortText = s.effectiveAutoRoute && s.reasoningEffort && s.reasoningEffort !== 'default'
      ? ' · 思考: ' + s.reasoningEffort
      : '';
    sub.textContent = (timeText ? timeText + ' · ' : '') + stateText + effortText;

    meta.appendChild(titleRow);
    meta.appendChild(sub);
    left.appendChild(sw);
    left.appendChild(meta);

    const right = document.createElement('div');
    right.className = 'session-right';

    if (data.models.length && s.effectiveAutoRoute) {
      const sel = document.createElement('select');
      sel.style.minWidth = '118px';
      for (const m of data.models) {
        const opt = document.createElement('option');
        opt.value = m.alias;
        opt.textContent = m.alias;
        if (m.alias === s.model) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.onchange = (e) => updateSession({
        conversationId: s.conversationId,
        autoRoute: true,
        model: e.target.value,
        label: s.title,
      });
      right.appendChild(sel);

      const effSel = document.createElement('select');
      effSel.className = 'effort-select';
      effSel.title = '该会话的思考深度覆盖';
      const effortOpts = [
        ['default', '思考: 继承'],
        ['off', '思考: 关闭'],
        ['low', '思考: 低'],
        ['medium', '思考: 中'],
        ['high', '思考: 高'],
      ];
      for (const [val, text] of effortOpts) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        if ((s.reasoningEffort || 'default') === val) opt.selected = true;
        effSel.appendChild(opt);
      }
      effSel.onchange = (e) => updateSession({
        conversationId: s.conversationId,
        autoRoute: true,
        reasoningEffort: e.target.value,
        label: s.title,
      });
      right.appendChild(effSel);
    }

    row.appendChild(left);
    row.appendChild(right);
    container.appendChild(row);
  }
}

function render(data, force = false) {
  const digest = JSON.stringify(data);
  if (!force && digest === lastDigest) return;
  lastDigest = digest;
  currentState = data;

  const globalOn = Boolean(data.defaultAutoRoute);
  document.getElementById('toggleSwitch').className = 'switch' + (globalOn ? ' on' : '');
  document.getElementById('toggleWrap').setAttribute('aria-checked', String(globalOn));
  document.getElementById('toggleTitle').textContent = globalOn ? '全局默认：开启' : '全局默认：关闭';
  document.getElementById('toggleDesc').textContent = globalOn
    ? '新会话默认使用第三方模型；对话内可用 /agy-llm-dock off 单独关闭'
    : '新会话默认使用原生模型；对话内可用 /agy-llm-dock on 快捷开启';

  const defaultSelect = document.getElementById('defaultModelSelect');
  defaultSelect.innerHTML = '';
  if (!data.models.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无可用模型';
    defaultSelect.appendChild(opt);
    setFormOpen(true);
  } else {
    for (const m of data.models) {
      const opt = document.createElement('option');
      opt.value = m.alias;
      opt.textContent = m.alias;
      if (m.alias === data.defaultAlias) opt.selected = true;
      defaultSelect.appendChild(opt);
    }
  }

  if (data.configError) showToast(data.configError, 'err', true);

  renderSessions(data);

  document.getElementById('modelCount').textContent = String(data.models.length);
  const modelList = document.getElementById('modelList');
  modelList.innerHTML = '';
  if (!data.models.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '还没有配置第三方模型，请在下方填写 API URL、API Key 与模型名称。';
    modelList.appendChild(empty);
  } else {
    for (const m of data.models) {
      const item = document.createElement('div');
      item.className = 'model-item' + (m.isDefault ? ' active' : '');
      item.onclick = () => updateGlobal({ defaultModel: m.alias });

      const left = document.createElement('div');
      left.className = 'model-left';
      const dot = document.createElement('span');
      dot.className = 'radio-dot';

      const info = document.createElement('div');
      info.className = 'model-info';
      const nameRow = document.createElement('div');
      nameRow.className = 'model-name-row';

      const aliasEl = document.createElement('span');
      aliasEl.className = 'model-alias';
      aliasEl.textContent = m.alias;
      nameRow.appendChild(aliasEl);

      if (m.isDefault) {
        const tag = document.createElement('span');
        tag.className = 'tag tag-active';
        tag.textContent = '默认模型';
        nameRow.appendChild(tag);
      }
      const keyTag = document.createElement('span');
      keyTag.className = 'tag';
      keyTag.textContent = m.hasApiKey ? 'Key 已就绪' : '未填 Key';
      nameRow.appendChild(keyTag);

      const detail = document.createElement('div');
      detail.className = 'model-detail';
      const mCode = document.createElement('code');
      mCode.textContent = m.model;
      const uCode = document.createElement('code');
      uCode.textContent = m.apiUrl;
      detail.appendChild(mCode);
      detail.appendChild(uCode);

      info.appendChild(nameRow);
      info.appendChild(detail);
      left.appendChild(dot);
      left.appendChild(info);
      item.appendChild(left);

      if (m.origin === 'models.json') {
        const actions = document.createElement('div');
        actions.className = 'model-actions';
        actions.onclick = (e) => e.stopPropagation();

        const effSel = document.createElement('select');
        effSel.className = 'effort-select';
        effSel.title = '模型默认思考深度';
        const modelEffortOpts = [
          ['default', '思考: 默认'],
          ['off', '思考: 关闭'],
          ['low', '思考: 低'],
          ['medium', '思考: 中'],
          ['high', '思考: 高'],
        ];
        for (const [val, text] of modelEffortOpts) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = text;
          if ((m.reasoningEffort || 'default') === val) opt.selected = true;
          effSel.appendChild(opt);
        }
        effSel.onchange = async (e) => {
          const res = await api('/api/model/effort', 'POST', { alias: m.alias, reasoningEffort: e.target.value });
          if (res.error) showToast(res.error, 'err');
          else { render(res, true); showToast('已更新 ' + m.alias + ' 思考深度：' + e.target.value, 'ok'); }
        };
        actions.appendChild(effSel);

        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn-ghost-danger';
        delBtn.type = 'button';
        delBtn.textContent = '删除';
        delBtn.onclick = async (e) => {
          e.stopPropagation();
          const res = await api('/api/model/delete', 'POST', { alias: m.alias });
          if (res.error) showToast(res.error, 'err');
          else { render(res, true); showToast('已删除模型 ' + m.alias, 'ok'); }
        };
        actions.appendChild(delBtn);
        item.appendChild(actions);
      }
      modelList.appendChild(item);
    }
  }

  document.getElementById('configPathHint').textContent = '配置路径：' + data.configPath;
}

async function pollStatus() {
  try {
    const data = await api('/api/status');
    render(data);
  } catch {}
}

async function updateGlobal(patch) {
  const res = await api('/api/state', 'POST', patch);
  if (res.error) showToast(res.error, 'err');
  else render(res, true);
}

async function updateSession(patch) {
  const res = await api('/api/session/update', 'POST', patch);
  if (res.error) showToast(res.error, 'err');
  else render(res, true);
}

document.getElementById('toggleWrap').onclick = () => {
  if (!currentState) return;
  updateGlobal({ defaultAutoRoute: !currentState.defaultAutoRoute });
};

document.getElementById('defaultModelSelect').onchange = (e) => {
  if (e.target.value) updateGlobal({ defaultModel: e.target.value });
};

document.getElementById('sessionSearch').oninput = (e) => {
  searchQuery = e.target.value || '';
  if (currentState) renderSessions(currentState);
};

document.getElementById('toggleFormBtn').onclick = () => {
  const isOpen = document.getElementById('formDrawer').classList.contains('open');
  setFormOpen(!isOpen);
};

document.getElementById('cancelFormBtn').onclick = () => setFormOpen(false);

document.getElementById('saveModelBtn').onclick = async () => {
  const alias = document.getElementById('fAlias').value.trim();
  const model = document.getElementById('fModel').value.trim();
  const apiUrl = document.getElementById('fUrl').value.trim();
  const apiKey = document.getElementById('fKey').value.trim();
  const reasoningEffort = document.getElementById('fEffort').value;
  const res = await api('/api/model/save', 'POST', { alias, model, apiUrl, apiKey, reasoningEffort, setActive: true });
  if (res.error) {
    showToast(res.error, 'err');
  } else {
    document.getElementById('fAlias').value = '';
    document.getElementById('fModel').value = '';
    document.getElementById('fUrl').value = '';
    document.getElementById('fKey').value = '';
    document.getElementById('fEffort').value = 'default';
    setFormOpen(false);
    render(res, true);
    showToast('已保存并设为默认模型：' + alias, 'ok');
  }
};

pollStatus();
setInterval(pollStatus, 4000);
</script>
</body>
</html>`;
}

async function handleApiPost(urlPath, data) {
  try {
    if (urlPath === '/api/state') {
      saveGlobalState(data || {});
      return await getPublicStatus();
    }
    if (urlPath === '/api/session/update') {
      updateSessionOverride(data || {});
      return await getPublicStatus();
    }
    if (urlPath === '/api/session/delete') {
      deleteSessionOverride(data?.conversationId);
      return await getPublicStatus();
    }
    if (urlPath === '/api/model/save') {
      upsertModel(data || {});
      return await getPublicStatus();
    }
    if (urlPath === '/api/model/effort') {
      updateModelEffort(data?.alias, data?.reasoningEffort);
      return await getPublicStatus();
    }
    if (urlPath === '/api/model/delete') {
      deleteModel(data?.alias);
      return await getPublicStatus();
    }
    return { error: `Unknown endpoint: ${urlPath}` };
  } catch (err) {
    return { error: err.message };
  }
}

async function startServer() {
  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    try {
      const { SidecarApp } = await import('sidecar_sdk');
      const app = new SidecarApp();
      app.page('/', () => renderHtml());
      app.api('/api/status', async () => getPublicStatus(), 'GET');
      app.api('/api/state', async (data) => handleApiPost('/api/state', data), 'POST');
      app.api('/api/session/update', async (data) => handleApiPost('/api/session/update', data), 'POST');
      app.api('/api/session/delete', async (data) => handleApiPost('/api/session/delete', data), 'POST');
      app.api('/api/model/save', async (data) => handleApiPost('/api/model/save', data), 'POST');
      app.api('/api/model/effort', async (data) => handleApiPost('/api/model/effort', data), 'POST');
      app.api('/api/model/delete', async (data) => handleApiPost('/api/model/delete', data), 'POST');
      app.run();
      console.log('[agy-llm-dock-panel] started via sidecar_sdk');
      setInterval(() => {}, 1 << 30);
      return;
    } catch (err) {
      console.error('[agy-llm-dock-panel] sidecar_sdk unavailable, falling back to http:', err?.message || err);
    }
  }

  const port = Number(getEnv('AGY_LLM_DOCK_PANEL_PORT', 'CUSTOM_LLM_PANEL_PORT') || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHtml());
      return;
    }
    if (req.method === 'GET' && urlPath === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('');
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(await getPublicStatus()));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', async () => {
        let parsed = {};
        try { parsed = body ? JSON.parse(body) : {}; } catch {}
        const result = await handleApiPost(urlPath, parsed);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      });
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  server.listen(port, '127.0.0.1', () => {
    const actualPort = server.address().port;
    console.log(`[agy-llm-dock-panel] listening on http://127.0.0.1:${actualPort}`);
  });
}

startServer();
