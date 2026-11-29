import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicRenameSync,
  hasUnsafeSymlinkAncestor,
  tryWithStrictFileLockSync,
  type FileLockOptions,
} from './fs-safe.js';
import {
  countEnabledModelTools,
  isModuleDomainId,
  isModuleId,
  isNovLocale,
  isNovStartupView,
  isPresetId,
  LOCALE_IDS,
  LOCALE_NATIVE_LABELS,
  MAX_MCP_TOOL_BUDGET,
  MODULE_CATALOG,
  MODULE_CATEGORY_IDS,
  MODULE_CATEGORY_META,
  MODULE_DOMAIN_IDS,
  MODULE_DOMAIN_META,
  MODULE_IDS,
  OFFLINE_NATIVE_MODULE_IDS,
  PRESET_DEFINITIONS,
  PRESET_IDS,
  STARTUP_VIEW_IDS,
  UI_LOCALE_IDS,
  type IsolationTier,
  type ModuleCategoryId,
  type ModuleDomainId,
  type ModuleId,
  type ModuleMetadata,
  type NovConfig,
  type NovLocale,
  type NovStartupView,
  type PresetId,
  type ResolvedUiLocale,
} from './catalog.js';

export {
  countEnabledModelTools,
  isModuleDomainId,
  isModuleId,
  isNovLocale,
  isNovStartupView,
  isPresetId,
  LOCALE_IDS,
  LOCALE_NATIVE_LABELS,
  MAX_MCP_TOOL_BUDGET,
  MODULE_CATALOG,
  MODULE_CATEGORY_IDS,
  MODULE_CATEGORY_META,
  MODULE_DOMAIN_IDS,
  MODULE_DOMAIN_META,
  MODULE_IDS,
  OFFLINE_NATIVE_MODULE_IDS,
  PRESET_DEFINITIONS,
  PRESET_IDS,
  STARTUP_VIEW_IDS,
  UI_LOCALE_IDS,
  type IsolationTier,
  type ModuleCategoryId,
  type ModuleDomainId,
  type ModuleId,
  type ModuleMetadata,
  type NovConfig,
  type NovLocale,
  type NovStartupView,
  type PresetId,
  type ResolvedUiLocale,
};

export function sanitizeDataDirCandidate(candidate: string | undefined | null): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(trimmed)) return undefined;
  return path.resolve(trimmed);
}

/**
 * Read-only detection of an existing Antigravity official plugin data directory
 * (`~/.gemini/antigravity{,-cli,-ide}/plugin_data/agy-nov` and platform XDG/AppData
 * equivalents). Never creates directories and ignores symlinked ancestors.
 */
export function detectExistingOfficialPluginDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string | undefined {
  const roots: string[] = [
    path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'agy-nov'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'plugin_data', 'agy-nov'),
    path.join(homeDir, '.gemini', 'antigravity-ide', 'plugin_data', 'agy-nov'),
  ];
  if (platform === 'linux') {
    const xdgData = env.XDG_DATA_HOME?.trim();
    if (xdgData) {
      roots.push(
        path.join(xdgData, 'gemini', 'antigravity', 'plugin_data', 'agy-nov'),
        path.join(xdgData, 'gemini', 'antigravity-cli', 'plugin_data', 'agy-nov'),
        path.join(xdgData, 'gemini', 'antigravity-ide', 'plugin_data', 'agy-nov'),
      );
    }
  } else if (platform === 'win32') {
    for (const base of [env.LOCALAPPDATA?.trim(), env.APPDATA?.trim()]) {
      if (!base) continue;
      roots.push(
        path.join(base, 'gemini', 'antigravity', 'plugin_data', 'agy-nov'),
        path.join(base, 'gemini', 'antigravity-cli', 'plugin_data', 'agy-nov'),
        path.join(base, 'gemini', 'antigravity-ide', 'plugin_data', 'agy-nov'),
      );
    }
  }

  for (const candidate of roots) {
    try {
      const resolved = path.resolve(candidate);
      if (hasUnsafeSymlinkAncestor(resolved, platform)) continue;
      const st = fs.lstatSync(resolved);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        return resolved;
      }
    } catch {
      // missing or unreadable; continue read-only scan
    }
  }
  return undefined;
}

export function resolveNovDataDir(cliDataDir?: string): string {
  return (
    sanitizeDataDirCandidate(cliDataDir) ??
    sanitizeDataDirCandidate(process.env.AGY_NOV_DATA_DIR) ??
    sanitizeDataDirCandidate(process.env.PLUGIN_DATA) ??
    detectExistingOfficialPluginDataDir() ??
    path.join(os.homedir(), '.agy-nov-data')
  );
}

export function getModuleDataDir(rootDataDir: string, moduleId: ModuleId): string {
  return path.join(rootDataDir, 'modules', moduleId);
}

export function getConfigPath(rootDataDir: string): string {
  return path.join(rootDataDir, 'config.json');
}

export function getConfigFileSignature(rootDataDir: string): string | null {
  const cfgPath = getConfigPath(rootDataDir);
  try {
    const st = fs.statSync(cfgPath);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export function createDefaultConfig(): NovConfig {
  return {
    schemaVersion: 1,
    preset: 'core',
    modules: { ...PRESET_DEFINITIONS.core.modules },
    defaultTab: 'review',
    startupView: 'hub',
    locale: 'auto',
    updatedAt: new Date().toISOString(),
  };
}

export function detectPreset(modules: Record<ModuleId, boolean>): PresetId | 'custom' {
  for (const id of PRESET_IDS) {
    const target = PRESET_DEFINITIONS[id].modules;
    if (MODULE_IDS.every((m) => Boolean(modules[m]) === Boolean(target[m]))) {
      return id;
    }
  }
  return 'custom';
}

export function normalizeConfig(raw: unknown): NovConfig {
  const base = createDefaultConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  const rawMods =
    obj.modules && typeof obj.modules === 'object' && !Array.isArray(obj.modules)
      ? (obj.modules as Record<string, unknown>)
      : {};
  const modules: Record<ModuleId, boolean> = { ...base.modules };
  for (const id of MODULE_IDS) {
    if (Object.prototype.hasOwnProperty.call(rawMods, id) && typeof rawMods[id] === 'boolean') {
      modules[id] = rawMods[id];
    }
  }
  const enabledTabList = MODULE_IDS.filter((id) => modules[id] && MODULE_CATALOG[id].hasUiTab);
  const defaultTab =
    isModuleId(obj.defaultTab) && modules[obj.defaultTab] && MODULE_CATALOG[obj.defaultTab].hasUiTab
      ? obj.defaultTab
      : enabledTabList[0] ?? 'review';
  const startupView: NovStartupView = isNovStartupView(obj.startupView) ? obj.startupView : 'hub';
  const locale: NovLocale = isNovLocale(obj.locale) ? obj.locale : 'auto';
  return {
    schemaVersion: 1,
    preset: detectPreset(modules),
    modules,
    defaultTab,
    startupView,
    locale,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : base.updatedAt,
  };
}

const MAX_CONFIG_FILE_BYTES = 1024 * 1024; // 1 MiB safety cap

export function loadNovConfigReadOnly(rootDataDir: string): NovConfig {
  const cfgPath = getConfigPath(rootDataDir);
  if (!fs.existsSync(cfgPath)) {
    return createDefaultConfig();
  }
  try {
    const st = fs.lstatSync(cfgPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) {
      return createDefaultConfig();
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return normalizeConfig(raw);
  } catch {
    return createDefaultConfig();
  }
}

export function isConfigSemanticallyEqual(a: NovConfig, b: NovConfig): boolean {
  if (
    a.schemaVersion !== b.schemaVersion ||
    a.preset !== b.preset ||
    a.defaultTab !== b.defaultTab ||
    a.startupView !== b.startupView ||
    a.locale !== b.locale
  ) {
    return false;
  }
  return MODULE_IDS.every((id) => Boolean(a.modules[id]) === Boolean(b.modules[id]));
}

function readExistingCanonicalConfig(cfgPath: string): NovConfig | null {
  try {
    const st = fs.lstatSync(cfgPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_CONFIG_FILE_BYTES) {
      return null;
    }
    if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const obj = raw as Record<string, unknown>;
    const rawMods =
      obj.modules && typeof obj.modules === 'object' && !Array.isArray(obj.modules)
        ? (obj.modules as Record<string, unknown>)
        : null;
    if (!rawMods || typeof obj.updatedAt !== 'string' || !obj.updatedAt) {
      return null;
    }
    const normalized = normalizeConfig(obj);
    // Require persisted JSON to already be canonical so malformed/legacy configs still rewrite cleanly
    const modsAlreadyCanonical = MODULE_IDS.every(
      (id) => typeof rawMods[id] === 'boolean' && rawMods[id] === normalized.modules[id],
    );
    if (
      !modsAlreadyCanonical ||
      obj.schemaVersion !== normalized.schemaVersion ||
      obj.preset !== normalized.preset ||
      obj.defaultTab !== normalized.defaultTab ||
      obj.startupView !== normalized.startupView ||
      obj.locale !== normalized.locale
    ) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

function saveNovConfigUnlocked(rootDataDir: string, config: NovConfig): NovConfig {
  const normalized = normalizeConfig({
    ...config,
    updatedAt: new Date().toISOString(),
  });
  const cfgPath = getConfigPath(rootDataDir);
  const existing = readExistingCanonicalConfig(cfgPath);
  if (existing && isConfigSemanticallyEqual(existing, normalized)) {
    return existing;
  }

  fs.mkdirSync(rootDataDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(rootDataDir, 0o700);
  } catch {
    // ignore
  }
  const tmpPath = `${cfgPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore
    }
    atomicRenameSync(tmpPath, cfgPath);
    return normalized;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function saveNovConfig(
  rootDataDir: string,
  config: NovConfig,
  lockOpts?: FileLockOptions,
): NovConfig {
  const cfgPath = getConfigPath(rootDataDir);
  const outcome = tryWithStrictFileLockSync(
    cfgPath,
    () => saveNovConfigUnlocked(rootDataDir, config),
    lockOpts,
  );
  if (!outcome.acquired) {
    throw new Error(`Failed to acquire exclusive lock for config save (${outcome.reason})`);
  }
  return outcome.value;
}

type FastConfigReadOutcome =
  | { kind: 'ok'; config: NovConfig }
  | { kind: 'missing' | 'unsafe' | 'corrupt' };

function inspectConfigFileFast(cfgPath: string): FastConfigReadOutcome {
  if (!fs.existsSync(cfgPath)) {
    return { kind: 'missing' };
  }
  try {
    const st = fs.lstatSync(cfgPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) {
      return { kind: 'unsafe' };
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return { kind: 'ok', config: normalizeConfig(raw) };
  } catch {
    return { kind: 'corrupt' };
  }
}

function recoverCorruptConfigUnlocked(cfgPath: string, rootDataDir: string): NovConfig {
  const recheck = inspectConfigFileFast(cfgPath);
  if (recheck.kind === 'ok') {
    return recheck.config;
  }
  if (recheck.kind !== 'corrupt') {
    return createDefaultConfig();
  }
  try {
    atomicRenameSync(cfgPath, `${cfgPath}.corrupt.${Date.now()}`, process.platform, false);
  } catch {
    // ignore
  }
  return saveNovConfigUnlocked(rootDataDir, createDefaultConfig());
}

function loadOrInitNovConfigInternal(
  rootDataDir: string,
  alreadyLocked: boolean,
  lockOpts?: FileLockOptions,
): NovConfig {
  const cfgPath = getConfigPath(rootDataDir);
  const firstRead = inspectConfigFileFast(cfgPath);
  if (firstRead.kind === 'ok') {
    return firstRead.config;
  }
  if (firstRead.kind !== 'corrupt') {
    return createDefaultConfig();
  }
  if (alreadyLocked) {
    return recoverCorruptConfigUnlocked(cfgPath, rootDataDir);
  }
  const outcome = tryWithStrictFileLockSync(
    cfgPath,
    () => recoverCorruptConfigUnlocked(cfgPath, rootDataDir),
    lockOpts,
  );
  if (outcome.acquired) {
    return outcome.value;
  }
  // Never overwrite disk files when strict lock acquisition fails/times out; re-check once read-only
  const recheckAfterFail = inspectConfigFileFast(cfgPath);
  return recheckAfterFail.kind === 'ok' ? recheckAfterFail.config : createDefaultConfig();
}

export function loadOrInitNovConfig(
  rootDataDir: string,
  lockOpts?: FileLockOptions,
): NovConfig {
  return loadOrInitNovConfigInternal(rootDataDir, false, lockOpts);
}

function updateNovConfig(
  rootDataDir: string,
  updater: (current: NovConfig) => NovConfig,
  lockOpts?: FileLockOptions,
): NovConfig {
  const cfgPath = getConfigPath(rootDataDir);
  const outcome = tryWithStrictFileLockSync(
    cfgPath,
    () => {
      const current = loadOrInitNovConfigInternal(rootDataDir, true);
      return saveNovConfigUnlocked(rootDataDir, updater(current));
    },
    lockOpts,
  );
  if (!outcome.acquired) {
    throw new Error(`Failed to acquire exclusive lock for config update (${outcome.reason})`);
  }
  return outcome.value;
}

export function setModuleEnabled(
  rootDataDir: string,
  moduleId: ModuleId,
  enabled: boolean,
): NovConfig {
  return updateNovConfig(rootDataDir, (current) => ({
    ...current,
    modules: {
      ...current.modules,
      [moduleId]: enabled,
    },
    defaultTab: enabled && MODULE_CATALOG[moduleId].hasUiTab ? moduleId : current.defaultTab,
  }));
}

export function applyPresetConfig(rootDataDir: string, preset: PresetId): NovConfig {
  const def = PRESET_DEFINITIONS[preset];
  return updateNovConfig(rootDataDir, (current) => ({
    ...current,
    preset,
    modules: { ...def.modules },
    defaultTab: MODULE_IDS.find((id) => def.modules[id] && MODULE_CATALOG[id].hasUiTab) ?? 'review',
  }));
}

export function setNovLocale(rootDataDir: string, locale: NovLocale): NovConfig {
  return updateNovConfig(rootDataDir, (current) => ({
    ...current,
    locale,
  }));
}

export function setNovStartupView(rootDataDir: string, startupView: NovStartupView): NovConfig {
  return updateNovConfig(rootDataDir, (current) => ({
    ...current,
    startupView,
  }));
}

export interface SanitizedConfigExport {
  schemaVersion: 1;
  exportedAt: string;
  sanitized: true;
  config: {
    preset: PresetId | 'custom';
    modules: Record<ModuleId, boolean>;
    defaultTab: ModuleId;
    startupView: NovStartupView;
    locale: NovLocale;
  };
}

/**
 * Exports strictly whitelisted agy-NOV configuration fields (never includes secrets,
 * webhooks, pairing tokens, or local filesystem paths).
 */
export function exportSanitizedConfig(config: NovConfig): SanitizedConfigExport {
  const normalized = normalizeConfig(config);
  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    sanitized: true,
    config: {
      preset: normalized.preset,
      modules: { ...normalized.modules },
      defaultTab: normalized.defaultTab,
      startupView: normalized.startupView ?? 'hub',
      locale: normalized.locale,
    },
  };
}

const FORBIDDEN_IMPORT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_CONFIG_IMPORT_BYTES = 32 * 1024;
const MAX_CONFIG_IMPORT_DEPTH = 16;

function hasForbiddenKeyDeep(node: unknown, depth = 0): boolean {
  if (depth > MAX_CONFIG_IMPORT_DEPTH) return true;
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (hasForbiddenKeyDeep(item, depth + 1)) return true;
    }
    return false;
  }
  const obj = node as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_IMPORT_KEYS.has(key)) return true;
    if (hasForbiddenKeyDeep(obj[key], depth + 1)) return true;
  }
  return false;
}

export function parseAndValidateConfigImport(
  rawJson: string,
): { ok: true; config: NovConfig; warnings: string[] } | { ok: false; error: string } {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ok: false, error: 'Import payload must be a non-empty JSON string.' };
  }
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_CONFIG_IMPORT_BYTES) {
    return { ok: false, error: `Import payload exceeds ${MAX_CONFIG_IMPORT_BYTES} bytes limit.` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Invalid JSON syntax in configuration import.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Configuration import must be a JSON object.' };
  }
  if (hasForbiddenKeyDeep(parsed)) {
    return { ok: false, error: 'Rejected unsafe key or excessive nesting in configuration import.' };
  }
  const obj = parsed as Record<string, unknown>;
  const candidate =
    obj.config && typeof obj.config === 'object' && !Array.isArray(obj.config)
      ? (obj.config as Record<string, unknown>)
      : obj;

  const warnings: string[] = [];
  if (candidate.modules !== undefined) {
    if (!candidate.modules || typeof candidate.modules !== 'object' || Array.isArray(candidate.modules)) {
      return { ok: false, error: '"modules" must be a plain object mapping module IDs to booleans.' };
    }
    const rawMods = candidate.modules as Record<string, unknown>;
    for (const key of Object.keys(rawMods)) {
      if (!isModuleId(key)) {
        warnings.push(`Ignored unknown module key "${key}".`);
      } else if (typeof rawMods[key] !== 'boolean') {
        return { ok: false, error: `Module toggle "${key}" must be a boolean.` };
      }
    }
  } else if (!isPresetId(candidate.preset)) {
    return { ok: false, error: 'Import JSON must contain a valid "modules" object or "preset".' };
  }

  let normalized: NovConfig;
  if (isPresetId(candidate.preset) && candidate.modules === undefined) {
    normalized = normalizeConfig({
      ...candidate,
      modules: { ...PRESET_DEFINITIONS[candidate.preset].modules },
    });
  } else {
    normalized = normalizeConfig(candidate);
  }

  // Never silently enable opt-in remote networking during config import unless explicitly kept false
  if (normalized.modules.remote) {
    normalized = normalizeConfig({
      ...normalized,
      modules: { ...normalized.modules, remote: false },
    });
    warnings.push(
      'Opt-in "remote" module was kept OFF for safety on import; toggle it explicitly in Settings if needed.',
    );
  }

  return { ok: true, config: normalized, warnings };
}

export function resetNovConfig(rootDataDir: string): NovConfig {
  return saveNovConfig(rootDataDir, createDefaultConfig());
}

export {
  loadTeamPresetReadOnly,
  MAX_TEAM_CONFIG_BYTES,
  TEAM_CONFIG_FILENAME,
  TEAM_VERIFY_ALLOWED_EXECUTABLES,
  type TeamPresetAuditResult,
  type TeamSpecTemplate,
  type TeamVerifyCommand,
} from './team-config.js';
