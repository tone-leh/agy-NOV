import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
  type StandardSchemaV1,
} from '@modelcontextprotocol/ext-apps';
import type {
  ModuleId,
  NovConfig,
  NovLocale,
  NovStartupView,
  PresetId,
} from '../../src/core/catalog.js';
import type { ModuleRuntimeState } from '../../src/core/types.js';

declare global {
  interface Window {
    __AGY_NOV_WORKBENCH__?: boolean;
  }
}

export interface HostCapabilitiesSummary {
  message: boolean;
  updateModelContext: boolean;
  openLinks: boolean;
  isWorkbench: boolean;
}

/**
 * Convert a local absolute filesystem path or local `file://` URI into a safe,
 * canonical local `file://` URI. Rejects remote UNC shares, non-localhost `file://`
 * hosts (SMB/NTLM leak protection), relative paths, control characters, and `..` segments.
 */
export function toSafeLocalFileUri(filePath: string): string | null {
  if (typeof filePath !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(filePath)) return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;

  if (/^file:\/\//i.test(trimmed)) {
    // Reject traversal segments (`..` or percent-encoded `%2e%2e`) and UNC `file:////host/...` before URL normalization
    const rawAfterScheme = trimmed.slice('file://'.length);
    if (!rawAfterScheme || rawAfterScheme.startsWith('//')) {
      return null;
    }
    let rawDecodedAfterScheme: string;
    try {
      rawDecodedAfterScheme = decodeURIComponent(rawAfterScheme);
    } catch {
      return null;
    }
    if (
      /[\x00-\x1f\x7f\\]/.test(rawDecodedAfterScheme) ||
      rawDecodedAfterScheme.split('/').some((seg) => seg === '..')
    ) {
      return null;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'file:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== '' && host !== 'localhost') return null;
    if (parsed.search || parsed.hash) return null;

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
    if (!decodedPath || /[\x00-\x1f\x7f\\]/.test(decodedPath)) return null;
    const rawSegs = decodedPath.replace(/^\/+/, '').split('/');
    if (rawSegs.some((s) => s === '..')) return null;

    const encoded = rawSegs
      .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join('/');
    return `file:///${encoded}`;
  }

  // Reject Windows/POSIX UNC network shares (including extended-length `\\?\UNC\...`)
  if (/^(?:\\\\\?\\UNC\\|\\\\(?!\?\\[A-Za-z]:[\\/])|\/\/)/i.test(trimmed)) {
    return null;
  }

  // Strip local Windows extended-length prefix (`\\?\C:\...`)
  const stripped = /^\\\\\?\\[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.slice(4) : trimmed;
  const normalized = stripped.replace(/\\/g, '/');

  const isWinAbs = /^[A-Za-z]:\//.test(normalized);
  const isPosixAbs = normalized.startsWith('/');
  if (!isWinAbs && !isPosixAbs) {
    return null;
  }

  const rawSegments = (isPosixAbs ? normalized.replace(/^\/+/, '') : normalized).split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    return null;
  }

  const encoded = rawSegments
    .map((seg, idx) =>
      idx === 0 && isWinAbs && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg),
    )
    .join('/');
  return `file:///${encoded}`;
}

export interface ToolResultEvent {
  toolName?: string;
  structuredContent: Record<string, unknown>;
}

export interface ToolInputEvent {
  arguments: Record<string, unknown>;
}

export interface ToolCancelledEvent {
  reason?: string;
}

export type HostResourceReadResult =
  | {
      ok: true;
      text?: string;
      blob?: string;
      mimeType?: string;
      byteLength: number;
    }
  | {
      ok: false;
      error: string;
    };

const MAX_HOST_RESOURCE_BYTES = 10 * 1024 * 1024;
const BASE64_CONTENT_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const CONNECT_TIMEOUT_MS = 10_000;
const CALL_TOOL_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Validate a URI for host `resources/read` requests.
 * Permits only `antigravity-file://` opaque host URIs and canonical local `file://` URIs.
 * Rejects `http(s)://`, remote UNC shares, control characters, backslashes, and `..` traversal.
 */
export function toSafeHostResourceUri(rawUri: string): string | null {
  if (typeof rawUri !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(rawUri)) return null;
  const trimmed = rawUri.trim();
  if (!trimmed) return null;

  if (/^file:\/\//i.test(trimmed)) {
    return toSafeLocalFileUri(trimmed);
  }

  if (!/^antigravity-file:\/\//i.test(trimmed)) {
    return null;
  }

  const rawAfterScheme = trimmed.slice('antigravity-file://'.length);
  if (!rawAfterScheme || rawAfterScheme.startsWith('//') || rawAfterScheme.includes('\\')) {
    return null;
  }

  const rawPathPart = rawAfterScheme.split(/[?#]/, 1)[0] ?? '';
  let decodedRawPath: string;
  try {
    decodedRawPath = decodeURIComponent(rawPathPart);
  } catch {
    return null;
  }
  if (
    /[\x00-\x1f\x7f\\]/.test(decodedRawPath) ||
    decodedRawPath.split('/').some((seg) => seg === '..')
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol.toLowerCase() !== 'antigravity-file:') return null;
  if (parsed.search || parsed.hash) return null;

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname || '');
  } catch {
    return null;
  }
  if (
    /[\x00-\x1f\x7f\\]/.test(decodedPathname) ||
    decodedPathname.split('/').some((seg) => seg === '..')
  ) {
    return null;
  }

  return trimmed;
}

export interface NovConfigSnapshot {
  config: NovConfig;
  enabledCount: number;
  totalModules: number;
  exposedModelTools: number;
  remoteRunning: boolean;
  moduleRuntimes?: Partial<Record<ModuleId, ModuleRuntimeState>>;
  demoMode: boolean;
  workspaceRoot: string;
}

export interface NovFeedAlert {
  level: 'info' | 'warn' | 'danger' | 'error' | string;
  moduleId: ModuleId | string;
  code: string;
  message: string;
}

export interface NovFeedPaths {
  configFile?: string;
  feedFile?: string;
  modulesRoot?: string;
  moduleFiles?: Record<string, string>;
  dataDir?: string;
  configPath?: string;
  feedSnapshotPath?: string;
  feedPath?: string;
}

export type NovModuleSetupState = 'off' | 'needs_setup' | 'ready';

export interface NovFeedSimpleSummary {
  enabled?: boolean;
  setupState?: NovModuleSetupState;
  [key: string]: unknown;
}

export interface NovFeedSummary {
  review?: NovFeedSimpleSummary;
  guard?: {
    enabled?: boolean;
    blockedCount?: number;
    askCount?: number;
    totalSnapshots?: number;
    secretCatches?: number;
    lastEvent?: {
      decision: string;
      toolName: string;
      reason: string;
      timestamp: string;
    };
    setupState?: NovModuleSetupState;
    [key: string]: unknown;
  };
  spec?: {
    enabled?: boolean;
    activeSpecId?: string | null;
    title?: string | null;
    status?: string | null;
    writeLockActive?: boolean;
    totalTasks?: number;
    doneTasks?: number;
    readyTasks?: number;
    totalSpecs?: number;
    specsCount?: number;
    setupState?: NovModuleSetupState;
    [key: string]: unknown;
  };
  verify?: {
    enabled?: boolean;
    enforceOnStop?: boolean;
    lastStatus?: 'pass' | 'fail' | 'blocked' | 'idle' | string;
    lastOutcome?: string | null;
    lastPassed?: boolean | null;
    passedRuns?: number;
    failedRuns?: number;
    blockedStops?: number;
    totalRuns?: number;
    dirtyFilesCount?: number;
    enabledCommandsCount?: number;
    setupState?: NovModuleSetupState;
    [key: string]: unknown;
  };
  worktree?: NovFeedSimpleSummary;
  studio?: NovFeedSimpleSummary;
  canvas?: NovFeedSimpleSummary;
  mem?: {
    enabled?: boolean;
    totalMemories?: number;
    staleCount?: number;
    total?: number;
    pinned?: number;
    stale?: number;
    drifted?: number;
    setupState?: NovModuleSetupState;
    [key: string]: unknown;
  };
  ops?: NovFeedSimpleSummary;
  radar?: {
    enabled?: boolean;
    runningCount?: number;
    awaitingCount?: number;
    stalledCount?: number;
    unreadCount?: number;
    observedSessionCount?: number;
    total?: number;
    running?: number;
    awaitingApproval?: number;
    awaiting_approval?: number;
    stalled?: number;
    unread?: number;
    orphanSubagents?: number;
    setupState?: NovModuleSetupState;
    [key: string]: unknown;
  };
  xray?: {
    enabled?: boolean;
    activeModel?: string | null;
    peakContextTokens?: number;
    estimatedCostUsd?: number;
    totalTokens?: number;
    peakTokens?: number;
    cacheHitRate?: number;
    estCostUsd?: number;
    todayCostUsd?: number;
    setupState?: NovModuleSetupState;
    [key: string]: unknown;
  };
  turbo?: {
    enabled?: boolean;
    autoRtk?: boolean;
    savedTokens?: number;
    totalSavedTokens?: number;
    avgCompressionRatio?: number;
    compactionCount?: number;
    setupState?: NovModuleSetupState;
    [key: string]: unknown;
  };
  remote?: {
    enabled?: boolean;
    running?: boolean;
    bindMode?: 'loopback' | 'lan' | 'public';
    configuredChannels?: number;
    enabledChannels?: number;
    setupState?: NovModuleSetupState;
    connectedClients?: number;
    pendingApprovals?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface NovFeedSnapshot {
  schemaVersion?: number;
  version?: string;
  generatedAt?: string;
  configUpdatedAt?: string;
  updatedAt?: string;
  preset?: PresetId | 'custom';
  locale?: NovLocale;
  startupView?: NovStartupView;
  enabledCount?: number;
  totalModules?: number;
  summary: NovFeedSummary;
  alerts: NovFeedAlert[];
  paths?: NovFeedPaths;
  exposedModelTools?: number;
  toolBudgetLimit?: number;
  feedExists?: boolean;
  [key: string]: unknown;
}

export interface NovHubTeamPresetSummary {
  found?: boolean;
  valid?: boolean;
  preset?: string;
  path?: string;
  warnings?: string[];
  errors?: string[];
  [key: string]: unknown;
}

export interface NovHubStatePayload {
  snapshot: NovConfigSnapshot;
  feed: NovFeedSnapshot;
  teamPreset?: NovHubTeamPresetSummary | null;
}

export interface SanitizedConfigExportPayload {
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

export interface ImportConfigResultPayload {
  ok: true;
  warnings: string[];
  snapshot: NovConfigSnapshot;
}

export interface CleanForkLaunchResult {
  mode: 'new_conversation' | 'context' | 'copied';
  conversationId?: string;
}

export interface CleanForkPackPayload {
  conversationId?: string;
  promptMarkdown: string;
  estimatedTokens: number;
  totalBytes: number;
  truncated: boolean;
  sections: {
    hasHandoff: boolean;
    activeSpecTitle: string | null;
    readyTasksCount: number;
    memAnchorsCount: number;
  };
}

interface ToggleAuxPaneResult {
  isError?: boolean;
  [key: string]: unknown;
}

interface HostResourceContentItem {
  uri?: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

interface ReadResourceResultPayload {
  contents?: HostResourceContentItem[];
  [key: string]: unknown;
}

const ToggleAuxPaneResultSchema: StandardSchemaV1<ToggleAuxPaneResult> = {
  '~standard': {
    version: 1,
    vendor: 'agy-nov',
    validate(value: unknown) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        if (record.isError === undefined || typeof record.isError === 'boolean') {
          return { value: record as ToggleAuxPaneResult };
        }
      }
      return { issues: [{ message: 'Expected object result with optional boolean isError' }] };
    },
  },
};

const ReadResourceResultSchema: StandardSchemaV1<ReadResourceResultPayload> = {
  '~standard': {
    version: 1,
    vendor: 'agy-nov',
    validate(value: unknown) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        if (record.contents === undefined || Array.isArray(record.contents)) {
          return { value: record as ReadResourceResultPayload };
        }
      }
      return { issues: [{ message: 'Expected resources/read object result with contents array' }] };
    },
  },
};

function measureUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length;
}

type ThemeListener = (theme: 'dark' | 'light') => void;
type LocaleHintListener = (localeHint: string) => void;
type ToolResultListener = (evt: ToolResultEvent) => void;
type ToolInputListener = (evt: ToolInputEvent) => void;
type ToolCancelledListener = (evt: ToolCancelledEvent) => void;
type ConfigChangeListener = (snapshot: NovConfigSnapshot) => void;

export class NovBridge {
  private app: McpApp | null = null;
  private readyPromise: Promise<void>;
  private isWorkbenchMode = false;
  private workbenchMessageHandler: ((event: MessageEvent) => void) | null = null;
  private capabilities: HostCapabilitiesSummary = {
    message: false,
    updateModelContext: false,
    openLinks: false,
    isWorkbench: false,
  };
  private themeListeners = new Set<ThemeListener>();
  private localeListeners = new Set<LocaleHintListener>();
  private toolResultListeners = new Set<ToolResultListener>();
  private toolInputListeners = new Set<ToolInputListener>();
  private toolCancelledListeners = new Set<ToolCancelledListener>();
  private configListeners = new Set<ConfigChangeListener>();
  private lastToolResult: ToolResultEvent | null = null;
  private lastToolInput: ToolInputEvent | null = null;
  private currentTheme: 'dark' | 'light' = 'dark';
  private hostLocaleHint: string =
    typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en';

  constructor() {
    this.isWorkbenchMode = Boolean(
      typeof window !== 'undefined' &&
        (window.__AGY_NOV_WORKBENCH__ || window.parent === window),
    );
    this.capabilities.isWorkbench = this.isWorkbenchMode;
    this.readyPromise = this.init();
  }

  private attachWorkbenchMessageListener(): void {
    if (typeof window === 'undefined' || this.workbenchMessageHandler) return;
    const handler = (event: MessageEvent) => {
      if (event.source && event.source !== window && event.source !== window.parent) {
        return;
      }
      if (
        typeof event.origin === 'string' &&
        event.origin &&
        typeof window.location?.origin === 'string' &&
        window.location.origin !== 'null' &&
        event.origin !== window.location.origin
      ) {
        return;
      }
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'nov-workbench-theme' && (data.theme === 'dark' || data.theme === 'light')) {
        this.applyTheme(data.theme);
      }
      if (data.type === 'nov-workbench-locale' && typeof data.locale === 'string') {
        this.applyHostLocaleHint(data.locale);
      }
    };
    this.workbenchMessageHandler = handler;
    window.addEventListener('message', handler);
  }

  dispose(): void {
    if (typeof window !== 'undefined' && this.workbenchMessageHandler) {
      window.removeEventListener('message', this.workbenchMessageHandler);
      this.workbenchMessageHandler = null;
    }
    this.themeListeners.clear();
    this.localeListeners.clear();
    this.toolResultListeners.clear();
    this.toolInputListeners.clear();
    this.toolCancelledListeners.clear();
    this.configListeners.clear();
  }

  private async init(): Promise<void> {
    if (typeof window === 'undefined') return;

    if (this.isWorkbenchMode) {
      // Mount workbench theme/locale postMessage listener strictly in workbench mode
      this.attachWorkbenchMessageListener();
      const initialTheme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      this.applyTheme(initialTheme);
      this.capabilities = {
        message: true,
        updateModelContext: true,
        openLinks: true,
        isWorkbench: true,
      };
      return;
    }

    const app = new McpApp({ name: 'agy-NOV', version: '1.3.3' }, {});
    this.app = app;

    app.ontoolinput = (params) => {
      const args =
        params &&
        typeof params === 'object' &&
        params.arguments &&
        typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      const evt: ToolInputEvent = { arguments: args };
      this.lastToolInput = evt;
      for (const listener of this.toolInputListeners) {
        try {
          listener(evt);
        } catch {
          // isolate subscriber failures
        }
      }
    };

    app.ontoolresult = (result) => {
      const sc =
        result && typeof result === 'object' && result.structuredContent && typeof result.structuredContent === 'object'
          ? (result.structuredContent as Record<string, unknown>)
          : {};
      const evt: ToolResultEvent = {
        toolName: typeof sc.toolName === 'string' ? sc.toolName : undefined,
        structuredContent: sc,
      };
      this.lastToolResult = evt;
      for (const listener of this.toolResultListeners) {
        try {
          listener(evt);
        } catch {
          // isolate subscriber failures
        }
      }
    };

    app.ontoolcancelled = (params) => {
      const reason =
        params && typeof params === 'object' && typeof params.reason === 'string'
          ? params.reason
          : undefined;
      const evt: ToolCancelledEvent = reason !== undefined ? { reason } : {};
      for (const listener of this.toolCancelledListeners) {
        try {
          listener(evt);
        } catch {
          // isolate subscriber failures
        }
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx?.theme === 'dark' || ctx?.theme === 'light') {
        this.applyTheme(ctx.theme);
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      const rawLocale = (ctx as { locale?: unknown } | undefined)?.locale;
      if (typeof rawLocale === 'string' && rawLocale.trim()) {
        this.applyHostLocaleHint(rawLocale.trim());
      }
    };

    try {
      await withTimeout(app.connect(), CONNECT_TIMEOUT_MS, 'MCP host connect');
      const ctx = app.getHostContext();
      if (ctx?.theme === 'dark' || ctx?.theme === 'light') {
        this.applyTheme(ctx.theme);
      } else {
        this.applyTheme('dark');
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      const rawLocale = (ctx as { locale?: unknown } | undefined)?.locale;
      if (typeof rawLocale === 'string' && rawLocale.trim()) {
        this.applyHostLocaleHint(rawLocale.trim());
      }
      const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
      this.capabilities = {
        message: Boolean(caps?.message),
        updateModelContext: Boolean(caps?.updateModelContext),
        openLinks: Boolean(caps?.openLinks),
        isWorkbench: false,
      };
    } catch {
      // Fallback safely to standalone workbench mode if host handshake times out or is unavailable
      this.app = null;
      this.isWorkbenchMode = true;
      this.attachWorkbenchMessageListener();
      this.capabilities = {
        message: true,
        updateModelContext: true,
        openLinks: true,
        isWorkbench: true,
      };
      this.applyTheme('dark');
    }
  }

  private applyHostLocaleHint(localeHint: string): void {
    this.hostLocaleHint = localeHint;
    for (const listener of this.localeListeners) {
      try {
        listener(localeHint);
      } catch {
        // isolate listener error
      }
    }
  }

  private applyTheme(theme: 'dark' | 'light'): void {
    this.currentTheme = theme;
    try {
      applyDocumentTheme(theme);
    } catch {
      // ignore outside browser
    }
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = theme;
    }
    for (const listener of this.themeListeners) {
      try {
        listener(theme);
      } catch {
        // ignore listener failure
      }
    }
  }

  async ready(): Promise<void> {
    await this.readyPromise;
  }

  getCapabilities(): HostCapabilitiesSummary {
    return { ...this.capabilities };
  }

  getTheme(): 'dark' | 'light' {
    return this.currentTheme;
  }

  getHostLocaleHint(): string {
    return this.hostLocaleHint;
  }

  onThemeChange(listener: ThemeListener): () => void {
    this.themeListeners.add(listener);
    return () => this.themeListeners.delete(listener);
  }

  onHostLocaleChange(listener: LocaleHintListener): () => void {
    this.localeListeners.add(listener);
    return () => this.localeListeners.delete(listener);
  }

  onToolResult(listener: ToolResultListener): () => void {
    this.toolResultListeners.add(listener);
    const cached = this.lastToolResult;
    if (cached) {
      Promise.resolve().then(() => {
        if (!this.toolResultListeners.has(listener) || this.lastToolResult !== cached) return;
        try {
          listener(cached);
        } catch {
          // isolate subscriber failures
        }
      });
    }
    return () => this.toolResultListeners.delete(listener);
  }

  onToolInput(listener: ToolInputListener): () => void {
    this.toolInputListeners.add(listener);
    const cached = this.lastToolInput;
    if (cached) {
      Promise.resolve().then(() => {
        if (!this.toolInputListeners.has(listener) || this.lastToolInput !== cached) return;
        try {
          listener(cached);
        } catch {
          // isolate subscriber failures
        }
      });
    }
    return () => this.toolInputListeners.delete(listener);
  }

  onToolCancelled(listener: ToolCancelledListener): () => void {
    this.toolCancelledListeners.add(listener);
    return () => this.toolCancelledListeners.delete(listener);
  }

  onConfigChange(listener: ConfigChangeListener): () => void {
    this.configListeners.add(listener);
    return () => this.configListeners.delete(listener);
  }

  private emitConfigChange(snapshot: NovConfigSnapshot): void {
    for (const listener of this.configListeners) {
      try {
        listener(snapshot);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    await this.readyPromise;

    if (this.isWorkbenchMode || !this.app) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const fetchTimer = controller
        ? setTimeout(() => {
            try {
              controller.abort();
            } catch {
              // ignore abort error
            }
          }, CALL_TOOL_TIMEOUT_MS)
        : undefined;
      try {
        const res = await withTimeout(
          fetch(`/api/tool/${encodeURIComponent(name)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(args),
            ...(controller ? { signal: controller.signal } : {}),
          }),
          CALL_TOOL_TIMEOUT_MS,
          `Tool ${name}`,
        );
        if (!res.ok) {
          const errText = await res.text().catch(() => res.statusText);
          throw new Error(`Tool ${name} failed (${res.status}): ${errText}`);
        }
        const data = (await res.json()) as {
          structuredContent?: T;
          error?: string;
          isError?: boolean;
          content?: Array<{ text?: string }>;
        };
        if (data.error) throw new Error(data.error);
        if (data.isError) {
          const textItem = Array.isArray(data.content)
            ? data.content.find((c) => c && typeof c === 'object' && typeof c.text === 'string')
            : undefined;
          throw new Error(textItem?.text || `Tool ${name} returned error`);
        }
        return (data.structuredContent ?? (data as unknown as T)) as T;
      } finally {
        if (fetchTimer !== undefined) {
          clearTimeout(fetchTimer);
        }
      }
    }

    const res = await withTimeout(
      this.app.callServerTool({ name, arguments: args }),
      CALL_TOOL_TIMEOUT_MS,
      `Tool ${name}`,
    );
    if (res?.isError) {
      const textItem = Array.isArray(res.content)
        ? (res.content.find((c) => c && typeof c === 'object' && 'text' in c) as { text?: string } | undefined)
        : undefined;
      throw new Error(textItem?.text || `Tool ${name} returned error`);
    }
    if (res?.structuredContent && typeof res.structuredContent === 'object') {
      return res.structuredContent as T;
    }
    const textItem = Array.isArray(res?.content)
      ? (res.content.find((c) => c && typeof c === 'object' && 'text' in c) as { text?: string } | undefined)
      : undefined;
    if (textItem?.text) {
      try {
        return JSON.parse(textItem.text) as T;
      } catch {
        return { text: textItem.text } as unknown as T;
      }
    }
    return {} as T;
  }

  private notifyWorkbenchHost(kind: string, payload: Record<string, unknown>): void {
    if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'nov-workbench-event', kind, payload }, '*');
    }
  }

  async sendMessage(text: string): Promise<'sent' | 'context' | 'copied'> {
    await this.readyPromise;
    if (this.isWorkbenchMode || !this.app) {
      this.notifyWorkbenchHost('sendMessage', { text });
      try {
        await navigator.clipboard?.writeText(text);
      } catch {
        // clipboard may be restricted
      }
      return 'sent';
    }
    if (this.capabilities.message) {
      try {
        await this.app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text }],
        });
        return 'sent';
      } catch {
        // fall through to updateModelContext
      }
    }
    if (this.capabilities.updateModelContext) {
      try {
        await this.app.updateModelContext({
          content: [{ type: 'text', text }],
        });
        return 'context';
      } catch {
        // fall through to clipboard
      }
    }
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // ignore
    }
    return 'copied';
  }

  async startCleanFork(text: string): Promise<CleanForkLaunchResult> {
    await this.readyPromise;
    if (this.isWorkbenchMode || !this.app) {
      this.notifyWorkbenchHost('cleanFork', { text, target: 'new' });
      try {
        await navigator.clipboard?.writeText(text);
      } catch {
        // clipboard may be restricted
      }
      return { mode: 'new_conversation', conversationId: 'workbench-fork-preview' };
    }

    if (this.capabilities.message) {
      try {
        const res = (await this.app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text }],
          _meta: { 'com.google.antigravity/message': { target: 'new' } },
        } as Parameters<McpApp['sendMessage']>[0])) as
          | { _meta?: Record<string, unknown> }
          | undefined;
        const agyMeta = res?._meta?.['com.google.antigravity/message'] as
          | { conversationId?: unknown }
          | undefined;
        const conversationId =
          typeof agyMeta?.conversationId === 'string' && agyMeta.conversationId.trim()
            ? agyMeta.conversationId.trim()
            : undefined;
        return {
          mode: 'new_conversation',
          ...(conversationId ? { conversationId } : {}),
        };
      } catch {
        // fall through to updateModelContext
      }
    }

    if (this.capabilities.updateModelContext) {
      try {
        await this.app.updateModelContext({
          content: [{ type: 'text', text }],
        });
        return { mode: 'context' };
      } catch {
        // fall through to clipboard
      }
    }

    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // ignore clipboard restrictions
    }
    return { mode: 'copied' };
  }

  buildCleanForkPack(
    args: { conversationId?: string; maxBytes?: number } = {},
  ): Promise<CleanForkPackPayload> {
    return this.callTool<CleanForkPackPayload>('app_xray_build_clean_fork_pack', args);
  }

  async updateModelContext(text: string): Promise<'context' | 'copied'> {
    await this.readyPromise;
    if (this.isWorkbenchMode || !this.app) {
      this.notifyWorkbenchHost('updateModelContext', { text });
      try {
        await navigator.clipboard?.writeText(text);
      } catch {
        // ignore
      }
      return 'context';
    }
    if (this.capabilities.updateModelContext) {
      try {
        await this.app.updateModelContext({
          content: text ? [{ type: 'text', text }] : [],
        });
        return 'context';
      } catch {
        // fallback to clipboard
      }
    }
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // ignore
    }
    return 'copied';
  }

  async readHostResource(uri: string): Promise<HostResourceReadResult> {
    await this.readyPromise;
    const safeUri = toSafeHostResourceUri(uri);
    if (!safeUri) {
      return { ok: false, error: 'Unsupported or unsafe resource URI' };
    }
    if (this.isWorkbenchMode || !this.app) {
      return {
        ok: false,
        error: 'Host resource reading is unavailable outside Antigravity host mode',
      };
    }
    try {
      const result = await this.app.request(
        {
          method: 'resources/read',
          params: { uri: safeUri },
        },
        ReadResourceResultSchema,
      );
      const item = Array.isArray(result?.contents) ? result.contents[0] : undefined;
      if (!item || (typeof item.text !== 'string' && typeof item.blob !== 'string')) {
        return { ok: false, error: 'Host returned empty resource content' };
      }

      if (typeof item.text === 'string') {
        // UTF-8 byte length is always >= UTF-16 code unit length for valid strings
        if (item.text.length > MAX_HOST_RESOURCE_BYTES) {
          return { ok: false, error: 'Resource exceeds 10 MiB read limit' };
        }
        const byteLength = measureUtf8Bytes(item.text);
        if (byteLength > MAX_HOST_RESOURCE_BYTES) {
          return { ok: false, error: 'Resource exceeds 10 MiB read limit' };
        }
        return {
          ok: true,
          text: item.text,
          ...(typeof item.mimeType === 'string' && item.mimeType ? { mimeType: item.mimeType } : {}),
          byteLength,
        };
      }

      const rawBlob = item.blob ?? '';
      const maxEncodedBlobChars = Math.ceil((MAX_HOST_RESOURCE_BYTES * 4) / 3) + 1024 * 1024;
      if (rawBlob.length > maxEncodedBlobChars) {
        return { ok: false, error: 'Resource exceeds 10 MiB read limit' };
      }
      const cleanedBlob = rawBlob.replace(/\s+/g, '');
      if (!cleanedBlob || cleanedBlob.length % 4 !== 0 || !BASE64_CONTENT_RE.test(cleanedBlob)) {
        return { ok: false, error: 'Host returned malformed base64 resource payload' };
      }
      const padding = cleanedBlob.endsWith('==') ? 2 : cleanedBlob.endsWith('=') ? 1 : 0;
      const byteLength = Math.max(0, Math.floor((cleanedBlob.length * 3) / 4) - padding);
      if (byteLength > MAX_HOST_RESOURCE_BYTES) {
        return { ok: false, error: 'Resource exceeds 10 MiB read limit' };
      }
      return {
        ok: true,
        blob: cleanedBlob,
        ...(typeof item.mimeType === 'string' && item.mimeType ? { mimeType: item.mimeType } : {}),
        byteLength,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async openFile(filePath: string): Promise<boolean> {
    await this.readyPromise;
    const uri = toSafeLocalFileUri(filePath);
    if (!uri) {
      return false;
    }

    if (this.isWorkbenchMode || !this.app) {
      this.notifyWorkbenchHost('openFile', { uri, filePath });
      return true;
    }
    try {
      const result = await this.app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri },
        },
        ToggleAuxPaneResultSchema,
      );
      return !result?.isError;
    } catch {
      return false;
    }
  }

  async openExternalLink(url: string): Promise<boolean> {
    await this.readyPromise;
    if (!/^https?:\/\//i.test(url)) return false;
    if (this.isWorkbenchMode || !this.app) {
      this.notifyWorkbenchHost('openLink', { url });
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (this.capabilities.openLinks) {
      try {
        await this.app.openLink({ url });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  // Convenience typed helpers for top-level config
  getConfig(): Promise<NovConfigSnapshot> {
    return this.callTool<NovConfigSnapshot>('nov_app_get_config', {});
  }

  async setModule(module: ModuleId, enabled: boolean): Promise<NovConfigSnapshot> {
    const next = await this.callTool<NovConfigSnapshot>('nov_app_set_module', { module, enabled });
    this.emitConfigChange(next);
    return next;
  }

  async applyPreset(preset: PresetId): Promise<NovConfigSnapshot> {
    const next = await this.callTool<NovConfigSnapshot>('nov_app_apply_preset', { preset });
    this.emitConfigChange(next);
    return next;
  }

  async setLocale(locale: NovLocale): Promise<NovConfigSnapshot> {
    const next = await this.callTool<NovConfigSnapshot>('nov_app_set_locale', { locale });
    this.emitConfigChange(next);
    return next;
  }

  getHubState(): Promise<NovHubStatePayload> {
    return this.callTool<NovHubStatePayload>('nov_app_get_hub_state', {});
  }

  async setStartupView(startupView: NovStartupView): Promise<NovConfigSnapshot> {
    const next = await this.callTool<NovConfigSnapshot>('nov_app_set_startup_view', {
      startupView,
    });
    this.emitConfigChange(next);
    return next;
  }

  exportConfig(): Promise<SanitizedConfigExportPayload> {
    return this.callTool<SanitizedConfigExportPayload>('nov_app_export_config', {});
  }

  async importConfig(json: string): Promise<ImportConfigResultPayload> {
    const res = await this.callTool<ImportConfigResultPayload>('nov_app_import_config', { json });
    if (res?.snapshot) {
      this.emitConfigChange(res.snapshot);
    }
    return res;
  }

  async resetConfig(): Promise<NovConfigSnapshot> {
    const next = await this.callTool<NovConfigSnapshot>('nov_app_reset_config', { confirm: true });
    this.emitConfigChange(next);
    return next;
  }
}

export const novBridge = new NovBridge();
