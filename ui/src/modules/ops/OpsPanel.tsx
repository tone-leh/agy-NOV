import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { NovBridge } from '../../bridge.js';
import { useNovI18n } from '../../i18n/index.js';

export interface NovModulePanelProps {
  bridge: NovBridge;
  active: boolean;
  onNotify?: (message: string) => void;
  incomingEvent?: { toolName?: string; structuredContent: Record<string, unknown> } | null;
}

interface PromptTemplate {
  id: string;
  title: string;
  category: 'review' | 'debug' | 'release' | 'security' | 'handoff' | 'custom';
  description?: string;
  body: string;
  variables: Array<{ name: string; defaultValue?: string }>;
  builtIn: boolean;
}

interface RuleBloatView {
  status: 'ok' | 'warn' | 'critical';
  singleFileLimitBytes: number;
  aggregateTokenLimit: number;
  largestFileBytes: number;
  largestFilePath?: string;
  totalRuleBytes: number;
  totalRuleTokens: number;
  offendingFiles: Array<{ path: string; bytes: number; estimatedTokens: number; reason: string }>;
}

interface ToolBudgetView {
  agyNovTools: number;
  externalServersCount: number;
  estimatedExternalTools: number;
  estimatedTotalTools: number;
  hardLimit: number;
  usagePercent: number;
  status: 'ok' | 'warn' | 'critical';
}

interface McpHealthFindingView {
  severity: 'info' | 'warn' | 'error';
  serverName?: string;
  file: string;
  message: string;
}

interface TeamPresetView {
  found: boolean;
  filePath: string;
  valid: boolean;
  preset?: string;
  enableModules: string[];
  verifyCommands: Array<{ label: string; executable: string; args: string[] }>;
  specTemplatesCount: number;
  warnings: string[];
  errors: string[];
}

interface CrossClientFindingView {
  severity: 'info' | 'warn' | 'error';
  code: string;
  client: 'antigravity' | 'claude' | 'cursor' | 'codex' | 'shared';
  file: string;
  message: string;
  suggestion?: string;
}

interface OpsSecurityFindingView {
  id: string;
  severity: 'high' | 'medium' | 'low';
  category: 'prompt-injection' | 'broad-command-allow' | 'risky-hook' | 'mcp-unsafe-env';
  file: string;
  title: string;
  summary: string;
  remediation: string;
}

interface OpsMigrationEntryView {
  client: 'claude' | 'cursor' | 'codex';
  sourcePath: string;
  bytes: number;
  estimatedTokens: number;
  duplicatePercent: number;
  duplicateLines: number;
  totalLines: number;
  recommendedTarget: string;
  action: 'dedupe-merge' | 'migrate-unique' | 'keep-pointer';
}

interface OpsMigrationPreviewView {
  readOnlyPreview: true;
  totalFiles: number;
  totalBytes: number;
  reclaimableBytes: number;
  estimatedSavingsPercent: number;
  estimatedSavedTokens?: number;
  entries: OpsMigrationEntryView[];
}

interface OpsAudit {
  workspaceName: string;
  healthScore: number;
  summary: { assetCount: number; totalBytes: number; totalEstimatedTokens: number };
  assets: Array<{ kind: string; relPath: string; bytes: number; lineCount: number; estimatedTokens: number }>;
  storage: {
    rootDataDirExists: boolean;
    totalFiles: number;
    totalBytes: number;
    modules: Array<{ moduleId: string; files: number; bytes: number }>;
  };
  recommendations: Array<{ level: string; title: string; detail: string }>;
  ruleBloat?: RuleBloatView;
  toolBudget?: ToolBudgetView;
  mcpHealthFindings?: McpHealthFindingView[];
  teamPreset?: TeamPresetView;
  crossClientFindings?: CrossClientFindingView[];
  securityScore?: number;
  securityFindings?: OpsSecurityFindingView[];
  migrationPreview?: OpsMigrationPreviewView;
}

function getStatusColor(status: 'ok' | 'warn' | 'critical' | 'info' | 'error'): string {
  if (status === 'critical' || status === 'error') return 'var(--nov-danger)';
  if (status === 'warn') return 'var(--nov-warn)';
  if (status === 'info') return 'var(--nov-accent)';
  return 'var(--nov-success)';
}

function getStatusSoftBg(status: 'ok' | 'warn' | 'critical' | 'info' | 'error'): string {
  if (status === 'critical' || status === 'error') return 'var(--nov-danger-soft)';
  if (status === 'warn') return 'var(--nov-warn-soft)';
  if (status === 'info') return 'var(--nov-accent-soft)';
  return 'var(--nov-success-soft)';
}

function mapSecuritySeverityToStatus(
  severity: OpsSecurityFindingView['severity'],
): 'error' | 'warn' | 'info' {
  if (severity === 'high') return 'error';
  if (severity === 'medium') return 'warn';
  return 'info';
}

function mapSecurityScoreToStatus(score: number): 'ok' | 'warn' | 'critical' {
  if (score >= 90) return 'ok';
  if (score >= 70) return 'warn';
  return 'critical';
}

function mapMigrationActionToStatus(
  action: OpsMigrationEntryView['action'],
): 'warn' | 'info' | 'ok' {
  if (action === 'dedupe-merge') return 'warn';
  if (action === 'migrate-unique') return 'info';
  return 'ok';
}

interface OpsState {
  mode: string;
  prompts: PromptTemplate[];
  audit: OpsAudit;
}

export const OpsPanel: React.FC<NovModulePanelProps> = ({ bridge, active, onNotify }) => {
  const { dict, t } = useNovI18n();
  const [caps, setCaps] = useState(() => bridge.getCapabilities());
  useEffect(() => {
    let mounted = true;
    void bridge.ready().then(() => {
      if (mounted) setCaps(bridge.getCapabilities());
    });
    return () => {
      mounted = false;
    };
  }, [bridge]);
  const canSendMessage = caps.message;
  const [tab, setTab] = useState<'prompts' | 'audit'>('prompts');
  const [state, setState] = useState<OpsState | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [failedAction, setFailedAction] = useState<'load' | 'audit' | null>(null);
  const loadReqSeqRef = useRef(0);
  const auditReqSeqRef = useRef(0);
  const stateWriteSeqRef = useRef(0);
  const [selectedId, setSelectedId] = useState<string>('');
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [rendered, setRendered] = useState<string>('');
  const [creating, setCreating] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftCategory, setDraftCategory] = useState<PromptTemplate['category']>('custom');
  const [draftBody, setDraftBody] = useState('');
  const [busy, setBusy] = useState(false);

  const loadState = useCallback(async () => {
    const loadSeq = ++loadReqSeqRef.current;
    const writeSeq = ++stateWriteSeqRef.current;
    setLoading(true);
    setLoadError(null);
    setFailedAction(null);
    try {
      const res = await bridge.callTool<OpsState>('app_ops_get_state', {});
      if (loadSeq !== loadReqSeqRef.current || writeSeq !== stateWriteSeqRef.current) return;
      setState(res);
      setSelectedId((prev) => prev || res.prompts[0]?.id || '');
      setLoadError(null);
      setFailedAction(null);
    } catch (err) {
      if (loadSeq !== loadReqSeqRef.current || writeSeq !== stateWriteSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(msg);
      setFailedAction('load');
      onNotify?.(msg);
    } finally {
      if (loadSeq === loadReqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [bridge, onNotify]);

  useEffect(() => {
    if (active) void loadState();
  }, [active, loadState]);

  const selected = state?.prompts.find((p) => p.id === selectedId) ?? state?.prompts[0] ?? null;

  useEffect(() => {
    if (!selected) return;
    const defaults: Record<string, string> = {};
    for (const v of selected.variables) {
      defaults[v.name] = v.defaultValue ?? '';
    }
    setVarValues(defaults);
    setRendered('');
  }, [selected?.id]);

  const handleRender = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const res = await bridge.callTool<{ rendered: string }>('app_ops_render_prompt', {
        id: selected.id,
        variables: varValues,
      });
      setRendered(res.rendered ?? '');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSavePrompt = async () => {
    if (draftTitle.trim().length < 2 || draftBody.trim().length < 4) return;
    setBusy(true);
    try {
      const res = await bridge.callTool<{ saved: PromptTemplate; state: OpsState }>(
        'app_ops_save_prompt',
        { title: draftTitle.trim(), category: draftCategory, body: draftBody.trim() },
      );
      setState(res.state);
      setSelectedId(res.saved.id);
      setCreating(false);
      setDraftTitle('');
      setDraftBody('');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePrompt = async (id: string) => {
    setBusy(true);
    try {
      const res = await bridge.callTool<{ state: OpsState }>('app_ops_delete_prompt', { id });
      setState(res.state);
      setSelectedId(res.state.prompts[0]?.id ?? '');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReaudit = async () => {
    const auditSeq = ++auditReqSeqRef.current;
    const writeSeq = ++stateWriteSeqRef.current;
    setBusy(true);
    setLoadError(null);
    setFailedAction(null);
    try {
      const res = await bridge.callTool<{ state: OpsState }>('app_ops_audit_workspace', {});
      if (auditSeq !== auditReqSeqRef.current || writeSeq !== stateWriteSeqRef.current) return;
      setState(res.state);
      setLoadError(null);
      setFailedAction(null);
    } catch (err) {
      if (auditSeq !== auditReqSeqRef.current || writeSeq !== stateWriteSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(msg);
      setFailedAction('audit');
      onNotify?.(msg);
    } finally {
      if (auditSeq === auditReqSeqRef.current) {
        setBusy(false);
      }
    }
  };

  const ops = dict.ops;
  const categoryLabels: Record<PromptTemplate['category'], string> = {
    custom: ops.catCustom,
    review: ops.catReview,
    debug: ops.catDebug,
    release: ops.catRelease,
    security: ops.catSecurity,
    handoff: ops.catHandoff,
  };

  const handleSendRendered = async () => {
    if (!rendered) return;
    try {
      const mode = await bridge.sendMessage(rendered);
      onNotify?.(
        mode === 'sent'
          ? dict.common.toastPromptSent
          : mode === 'context'
            ? dict.common.toastPromptContext
            : dict.common.toastPromptCopied,
      );
    } catch (err) {
      onNotify?.(
        t(dict.common.actionFailed, { error: err instanceof Error ? err.message : String(err) }),
      );
    }
  };

  return (
    <div className="nov-p-page">
      <section className="nov-p-card">
        <div className="nov-p-row">
          <div>
            <h2 className="nov-hero-title">{dict.ops.title}</h2>
            <p className="nov-hero-sub">{dict.ops.subtitle}</p>
          </div>
          <div className="nov-p-tabs">
            <button
              type="button"
              className={`nov-preset-btn ${tab === 'prompts' ? 'is-active' : ''}`}
              onClick={() => setTab('prompts')}
            >
              {dict.ops.tabPrompts} ({state ? state.prompts.length : '—'})
            </button>
            <button
              type="button"
              className={`nov-preset-btn ${tab === 'audit' ? 'is-active' : ''}`}
              onClick={() => setTab('audit')}
            >
              {dict.ops.tabAudit}
            </button>
          </div>
        </div>
      </section>

      {loadError && !state && (
        <section className="nov-p-card">
          <div className="nov-p-list">
            <strong>{dict.ops.loadErrorTitle}</strong>
            <p style={{ margin: 0, color: 'var(--nov-danger)' }}>{loadError}</p>
            <div>
              <button type="button" className="nov-p-btn is-primary" onClick={() => void loadState()}>
                {dict.retry}
              </button>
            </div>
          </div>
        </section>
      )}

      {loading && !state && !loadError && (
        <section className="nov-p-card">
          <p style={{ margin: 0, color: 'var(--nov-text-2)' }}>{dict.common.loading}</p>
        </section>
      )}

      {tab === 'prompts' && state && (
        <>
          {!state.prompts.some((p) => !p.builtIn) && (
            <section className="nov-p-card">
              <div className="nov-p-list">
                <strong>{dict.ops.guideTitle}</strong>
                <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--nov-text-1)' }}>
                  {dict.ops.guideSteps}
                </p>
              </div>
            </section>
          )}
          <section className="nov-p-card">
            <div className="nov-p-row">
              <div className="nov-p-tabs">
                {(state?.prompts ?? []).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`nov-preset-btn ${selected?.id === p.id ? 'is-active' : ''}`}
                    onClick={() => {
                      setCreating(false);
                      setSelectedId(p.id);
                    }}
                  >
                    {p.title}
                  </button>
                ))}
              </div>
              <button type="button" className="nov-p-btn" onClick={() => setCreating((v) => !v)}>
                + {dict.ops.newPrompt}
              </button>
            </div>

            {creating ? (
              <div className="nov-p-list">
                <input
                  className="nov-p-input"
                  placeholder={dict.ops.promptTitle}
                  value={draftTitle}
                  onChange={(e) => setDraftTitle(e.target.value)}
                />
                <select
                  className="nov-p-select"
                  value={draftCategory}
                  onChange={(e) => setDraftCategory(e.target.value as PromptTemplate['category'])}
                >
                  {(['custom', 'review', 'debug', 'release', 'security', 'handoff'] as const).map(
                    (c) => (
                      <option key={c} value={c}>
                        {categoryLabels[c]}
                      </option>
                    ),
                  )}
                </select>
                <textarea
                  className="nov-p-textarea"
                  placeholder={dict.ops.promptBody}
                  value={draftBody}
                  onChange={(e) => setDraftBody(e.target.value)}
                />
                <div>
                  <button
                    type="button"
                    className="nov-p-btn is-primary"
                    disabled={busy}
                    onClick={() => void handleSavePrompt()}
                  >
                    {dict.common.save}
                  </button>
                </div>
              </div>
            ) : (
              selected && (
                <div className="nov-p-list">
                  <div className="nov-p-row">
                    <strong>{selected.title}</strong>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <span className="nov-badge">
                        {categoryLabels[selected.category] ?? selected.category}
                      </span>
                      {!selected.builtIn && (
                        <button
                          type="button"
                          className="nov-p-btn is-danger"
                          disabled={busy}
                          onClick={() => void handleDeletePrompt(selected.id)}
                        >
                          {dict.common.delete}
                        </button>
                      )}
                    </div>
                  </div>
                  <pre className="nov-p-pre">{selected.body}</pre>

                  {selected.variables.length > 0 && (
                    <div className="nov-p-list">
                      <strong style={{ fontSize: '12px' }}>{dict.ops.variablesTitle}</strong>
                      {selected.variables.map((v) => (
                        <div key={v.name} className="nov-p-row">
                          <code style={{ minWidth: '130px' }}>{`{{${v.name}}}`}</code>
                          <input
                            className="nov-p-input"
                            style={{ flex: 1 }}
                            value={varValues[v.name] ?? ''}
                            onChange={(e) =>
                              setVarValues((prev) => ({ ...prev, [v.name]: e.target.value }))
                            }
                          />
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="nov-p-row">
                    <button
                      type="button"
                      className="nov-p-btn is-primary"
                      disabled={busy}
                      onClick={() => void handleRender()}
                    >
                      {dict.ops.renderBtn}
                    </button>
                    {rendered && (
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <button
                          type="button"
                          className="nov-p-btn"
                          onClick={() => {
                            void navigator.clipboard?.writeText(rendered);
                            onNotify?.(dict.common.copied);
                          }}
                        >
                          {dict.ops.copyRendered}
                        </button>
                        <button
                          type="button"
                          className="nov-p-btn is-primary"
                          onClick={() => void handleSendRendered()}
                        >
                          {canSendMessage ? dict.ops.sendToAgent : dict.common.copyPrompt}
                        </button>
                      </div>
                    )}
                  </div>

                  {rendered && (
                    <>
                      <strong style={{ fontSize: '12px' }}>{dict.ops.renderedPreview}</strong>
                      <pre className="nov-p-pre">{rendered}</pre>
                    </>
                  )}
                </div>
              )
            )}
          </section>
        </>
      )}

      {tab === 'audit' && state && (
        <section className="nov-p-card">
          {loadError && (
            <div className="nov-p-row" style={{ marginBottom: '8px' }}>
              <div className="nov-p-banner" style={{ flex: 1, color: 'var(--nov-danger)' }}>
                <strong>{dict.ops.loadErrorTitle}: </strong>
                {loadError}
              </div>
              <button
                type="button"
                className="nov-p-btn"
                disabled={busy || loading}
                onClick={() => void (failedAction === 'audit' ? handleReaudit() : loadState())}
              >
                {dict.retry}
              </button>
            </div>
          )}
          <div className="nov-p-row">
            <div className="nov-p-banner" style={{ flex: 1 }}>
              {state.audit ? dict.ops.auditCleanNote : dict.ops.auditIdleHint}
            </div>
            <button
              type="button"
              className="nov-p-btn is-primary"
              disabled={busy}
              onClick={() => void handleReaudit()}
            >
              {dict.ops.auditRefresh}
            </button>
          </div>

          {state.audit && (
            <>
              {(state.audit.ruleBloat || state.audit.toolBudget) && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                gap: '10px',
              }}
            >
              {state.audit.ruleBloat && (() => {
                const rb = state.audit.ruleBloat;
                const singlePct = Math.min(
                  100,
                  rb.singleFileLimitBytes > 0
                    ? Math.round((rb.largestFileBytes / rb.singleFileLimitBytes) * 100)
                    : 0,
                );
                const aggPct = Math.min(
                  100,
                  rb.aggregateTokenLimit > 0
                    ? Math.round((rb.totalRuleTokens / rb.aggregateTokenLimit) * 100)
                    : 0,
                );
                const rbColor = getStatusColor(rb.status);
                const rbBg = getStatusSoftBg(rb.status);
                return (
                  <div className="nov-p-item" style={{ gap: '8px' }}>
                    <div className="nov-p-row">
                      <strong style={{ fontSize: '12.5px' }}>{ops.ruleBloatTitle}</strong>
                      <span
                        className="nov-badge"
                        style={{ color: rbColor, background: rbBg, borderColor: rbColor }}
                      >
                        {rb.status.toUpperCase()}
                      </span>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <div className="nov-p-row" style={{ fontSize: '11.5px', color: 'var(--nov-text-1)' }}>
                        <span>
                          {ops.largestFileLabel}
                          {rb.largestFilePath ? `: ${rb.largestFilePath}` : ''}
                        </span>
                        <span style={{ fontFamily: 'var(--nov-font-mono)' }}>
                          {(rb.largestFileBytes / 1024).toFixed(1)} / {(rb.singleFileLimitBytes / 1024).toFixed(0)} KB
                        </span>
                      </div>
                      <div
                        style={{
                          height: '7px',
                          borderRadius: '999px',
                          background: 'var(--nov-bg-0)',
                          border: '1px solid var(--nov-border)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${singlePct}%`,
                            height: '100%',
                            background:
                              rb.largestFileBytes > rb.singleFileLimitBytes
                                ? 'var(--nov-danger)'
                                : rb.largestFileBytes >= rb.singleFileLimitBytes * 0.8
                                  ? 'var(--nov-warn)'
                                  : 'var(--nov-success)',
                            transition: 'width 180ms ease',
                          }}
                        />
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <div className="nov-p-row" style={{ fontSize: '11.5px', color: 'var(--nov-text-1)' }}>
                        <span>{ops.aggregateRuleTokensLabel}</span>
                        <span style={{ fontFamily: 'var(--nov-font-mono)' }}>
                          ~{rb.totalRuleTokens.toLocaleString()} / {rb.aggregateTokenLimit.toLocaleString()}
                        </span>
                      </div>
                      <div
                        style={{
                          height: '7px',
                          borderRadius: '999px',
                          background: 'var(--nov-bg-0)',
                          border: '1px solid var(--nov-border)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${aggPct}%`,
                            height: '100%',
                            background:
                              rb.totalRuleTokens > rb.aggregateTokenLimit
                                ? 'var(--nov-danger)'
                                : rb.totalRuleTokens >= rb.aggregateTokenLimit * 0.8
                                  ? 'var(--nov-warn)'
                                  : 'var(--nov-success)',
                            transition: 'width 180ms ease',
                          }}
                        />
                      </div>
                    </div>

                    {rb.offendingFiles.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '2px' }}>
                        {rb.offendingFiles.slice(0, 4).map((f) => (
                          <div
                            key={f.path}
                            style={{ fontSize: '11px', color: rbColor, fontFamily: 'var(--nov-font-mono)' }}
                          >
                            • {f.path} ({(f.bytes / 1024).toFixed(1)} KB, ~{f.estimatedTokens} tok)
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

              {state.audit.toolBudget && (() => {
                const tb = state.audit.toolBudget;
                const barWidth = Math.min(100, Math.max(0, tb.usagePercent));
                const tbColor = getStatusColor(tb.status);
                const tbBg = getStatusSoftBg(tb.status);
                return (
                  <div className="nov-p-item" style={{ gap: '8px' }}>
                    <div className="nov-p-row">
                      <strong style={{ fontSize: '12.5px' }}>{ops.toolBudgetTitle}</strong>
                      <span
                        className="nov-badge"
                        style={{ color: tbColor, background: tbBg, borderColor: tbColor }}
                      >
                        {tb.estimatedTotalTools} / {tb.hardLimit} ({tb.usagePercent}%)
                      </span>
                    </div>

                    <div
                      style={{
                        height: '10px',
                        borderRadius: '999px',
                        background: 'var(--nov-bg-0)',
                        border: '1px solid var(--nov-border)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${barWidth}%`,
                          height: '100%',
                          background: tbColor,
                          transition: 'width 180ms ease',
                        }}
                      />
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '8px',
                        fontSize: '11.5px',
                        color: 'var(--nov-text-1)',
                      }}
                    >
                      <span className="nov-badge is-accent">
                        {t(ops.agyNovToolsBadge, { n: tb.agyNovTools })}
                      </span>
                      <span className="nov-badge">
                        {t(ops.externalMcpBadge, { n: tb.estimatedExternalTools })} (
                        {tb.externalServersCount})
                      </span>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          <div className="nov-p-stat-grid">
            <div className="nov-p-stat">
              <div className="nov-p-stat-label">{ops.healthScoreLabel}</div>
              <div
                className="nov-p-stat-val"
                style={{
                  color:
                    state.audit.healthScore >= 80
                      ? 'var(--nov-success)'
                      : state.audit.healthScore >= 60
                        ? 'var(--nov-warn)'
                        : 'var(--nov-danger)',
                }}
              >
                {t(ops.scoreBadge, { score: state.audit.healthScore })}
              </div>
            </div>
            {typeof state.audit.securityScore === 'number' && (
              <div className="nov-p-stat">
                <div className="nov-p-stat-label">{ops.securityScoreLabel}</div>
                <div
                  className="nov-p-stat-val"
                  style={{
                    color: getStatusColor(mapSecurityScoreToStatus(state.audit.securityScore)),
                  }}
                >
                  {t(ops.scoreBadge, { score: state.audit.securityScore })}
                </div>
              </div>
            )}
            <div className="nov-p-stat">
              <div className="nov-p-stat-label">{dict.ops.auditEstTokens}</div>
              <div className="nov-p-stat-val">~{state.audit.summary.totalEstimatedTokens}</div>
            </div>
            <div className="nov-p-stat">
              <div className="nov-p-stat-label">{dict.ops.auditAssets}</div>
              <div className="nov-p-stat-val">{state.audit.summary.assetCount}</div>
            </div>
            <div className="nov-p-stat">
              <div className="nov-p-stat-label">{dict.ops.auditStorage}</div>
              <div className="nov-p-stat-val">
                {(state.audit.storage.totalBytes / 1024).toFixed(1)} KB
              </div>
            </div>
          </div>

          {typeof state.audit.securityScore === 'number' &&
            Array.isArray(state.audit.securityFindings) && (() => {
              const secScore = state.audit.securityScore;
              const secFindings = state.audit.securityFindings;
              const scoreStatus = mapSecurityScoreToStatus(secScore);
              const scoreColor = getStatusColor(scoreStatus);
              const scoreBg = getStatusSoftBg(scoreStatus);
              const highCount = secFindings.filter((f) => f.severity === 'high').length;
              const medCount = secFindings.filter((f) => f.severity === 'medium').length;
              const lowCount = secFindings.filter((f) => f.severity === 'low').length;
              return (
                <div className="nov-p-item" style={{ gap: '8px' }}>
                  <div className="nov-p-row">
                    <strong style={{ fontSize: '12.5px' }}>
                      {ops.staticSecurityTitle} ({secFindings.length})
                    </strong>
                    <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                      <span
                        className="nov-badge"
                        style={{ color: scoreColor, background: scoreBg, borderColor: scoreColor }}
                      >
                        {t(ops.scoreBadge, { score: secScore })}
                      </span>
                      {highCount > 0 && (
                        <span
                          className="nov-badge"
                          style={{
                            color: 'var(--nov-danger)',
                            background: 'var(--nov-danger-soft)',
                            borderColor: 'var(--nov-danger)',
                          }}
                        >
                          {t(ops.severityHighCount, { n: highCount })}
                        </span>
                      )}
                      {medCount > 0 && (
                        <span
                          className="nov-badge"
                          style={{
                            color: 'var(--nov-warn)',
                            background: 'var(--nov-warn-soft)',
                            borderColor: 'var(--nov-warn)',
                          }}
                        >
                          {t(ops.severityMedCount, { n: medCount })}
                        </span>
                      )}
                      {lowCount > 0 && (
                        <span
                          className="nov-badge"
                          style={{
                            color: 'var(--nov-accent)',
                            background: 'var(--nov-accent-soft)',
                            borderColor: 'var(--nov-accent)',
                          }}
                        >
                          {t(ops.severityLowCount, { n: lowCount })}
                        </span>
                      )}
                    </div>
                  </div>

                  {secFindings.length > 0 ? (
                    <div className="nov-p-list">
                      {secFindings.map((f) => {
                        const sevStatus = mapSecuritySeverityToStatus(f.severity);
                        const color = getStatusColor(sevStatus);
                        const bg = getStatusSoftBg(sevStatus);
                        return (
                          <div key={f.id} className="nov-p-item" style={{ gap: '4px' }}>
                            <div className="nov-p-row" style={{ fontSize: '12px' }}>
                              <span
                                style={{
                                  display: 'inline-flex',
                                  flexWrap: 'wrap',
                                  alignItems: 'center',
                                  gap: '6px',
                                }}
                              >
                                <span
                                  className="nov-badge"
                                  style={{ color, background: bg, borderColor: color }}
                                >
                                  {f.severity === 'high'
                                    ? dict.panels.review.severityHigh
                                    : f.severity === 'medium'
                                      ? dict.panels.review.severityMed
                                      : dict.panels.review.severityLow}
                                </span>
                                <span className="nov-badge is-accent">{f.category}</span>
                                <code>{f.file}</code>
                              </span>
                            </div>
                            <strong style={{ fontSize: '12px' }}>{f.title}</strong>
                            <span style={{ fontSize: '12px', color: 'var(--nov-text-1)' }}>
                              {f.summary}
                            </span>
                            <span style={{ fontSize: '11.5px', color: 'var(--nov-text-2)' }}>
                              {ops.remediationLabel}: {f.remediation}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <span style={{ fontSize: '12px', color: 'var(--nov-success)' }}>
                      {ops.securityCleanNote}
                    </span>
                  )}
                </div>
              );
            })()}

          {state.audit.migrationPreview && (() => {
            const mp = state.audit.migrationPreview;
            const savedTokens =
              typeof mp.estimatedSavedTokens === 'number'
                ? mp.estimatedSavedTokens
                : Math.ceil(mp.reclaimableBytes / 4);
            const totalTokens = Math.ceil(mp.totalBytes / 4);
            return (
              <div className="nov-p-item" style={{ gap: '8px' }}>
                <div className="nov-p-row">
                  <strong style={{ fontSize: '12.5px' }}>
                    {ops.dedupPreviewTitle} ({mp.totalFiles})
                  </strong>
                  <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                    <span className="nov-badge">{ops.readOnlyPreviewBadge}</span>
                    {mp.reclaimableBytes > 0 && (
                      <span
                        className="nov-badge"
                        style={{
                          color: 'var(--nov-success)',
                          background: 'var(--nov-success-soft)',
                          borderColor: 'var(--nov-success)',
                        }}
                      >
                        {t(ops.dedupSaveBadge, { tokens: savedTokens })} ·{' '}
                        {(mp.reclaimableBytes / 1024).toFixed(1)} KB ({mp.estimatedSavingsPercent}%)
                      </span>
                    )}
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '8px',
                    fontSize: '11.5px',
                    color: 'var(--nov-text-1)',
                  }}
                >
                  <span className="nov-badge">
                    {ops.dedupFilesLabel}: {mp.totalFiles}
                  </span>
                  <span className="nov-badge">
                    {ops.dedupTotalLabel}: {(mp.totalBytes / 1024).toFixed(1)} KB (~{totalTokens} tok)
                  </span>
                  <span className="nov-badge is-accent">
                    {ops.dedupReclaimableLabel}: {(mp.reclaimableBytes / 1024).toFixed(1)} KB (~
                    {savedTokens} tok · {mp.estimatedSavingsPercent}%)
                  </span>
                </div>

                {mp.entries.length > 0 ? (
                  <div style={{ overflowX: 'auto' }}>
                    <table
                      style={{
                        width: '100%',
                        borderCollapse: 'collapse',
                        fontSize: '11.5px',
                        textAlign: 'left',
                      }}
                    >
                      <thead>
                        <tr style={{ borderBottom: '1px solid var(--nov-border)', color: 'var(--nov-text-2)' }}>
                          <th style={{ padding: '6px 8px' }}>{ops.dedupColClient}</th>
                          <th style={{ padding: '6px 8px' }}>{ops.dedupColSource}</th>
                          <th style={{ padding: '6px 8px' }}>{ops.dedupColSizeTok}</th>
                          <th style={{ padding: '6px 8px' }}>{ops.dedupColOverlap}</th>
                          <th style={{ padding: '6px 8px' }}>{ops.dedupColTarget}</th>
                          <th style={{ padding: '6px 8px' }}>{ops.dedupColAction}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {mp.entries.map((entry) => {
                          const actionStatus = mapMigrationActionToStatus(entry.action);
                          const actionColor = getStatusColor(actionStatus);
                          const actionBg = getStatusSoftBg(actionStatus);
                          return (
                            <tr
                              key={`${entry.client}-${entry.sourcePath}`}
                              style={{ borderBottom: '1px solid var(--nov-border)' }}
                            >
                              <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>
                                <span className="nov-badge is-accent">{entry.client}</span>
                              </td>
                              <td style={{ padding: '6px 8px' }}>
                                <code>{entry.sourcePath}</code>
                              </td>
                              <td
                                style={{
                                  padding: '6px 8px',
                                  whiteSpace: 'nowrap',
                                  fontFamily: 'var(--nov-font-mono)',
                                }}
                              >
                                {(entry.bytes / 1024).toFixed(1)} KB · ~{entry.estimatedTokens}
                              </td>
                              <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                  <span style={{ fontFamily: 'var(--nov-font-mono)' }}>
                                    {entry.duplicatePercent}%
                                  </span>
                                  <span style={{ color: 'var(--nov-text-2)', fontSize: '11px' }}>
                                    ({entry.duplicateLines}/{entry.totalLines}L)
                                  </span>
                                </div>
                              </td>
                              <td style={{ padding: '6px 8px' }}>
                                <code>{entry.recommendedTarget}</code>
                              </td>
                              <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>
                                <span
                                  className="nov-badge"
                                  style={{
                                    color: actionColor,
                                    background: actionBg,
                                    borderColor: actionColor,
                                  }}
                                >
                                  {entry.action}
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <span style={{ fontSize: '12px', color: 'var(--nov-text-2)' }}>
                    {ops.dedupEmptyNote}
                  </span>
                )}
              </div>
            );
          })()}

          {Array.isArray(state.audit.mcpHealthFindings) && (
            <>
              <strong style={{ fontSize: '12px' }}>
                {ops.mcpHealthTitle} ({state.audit.mcpHealthFindings.length})
              </strong>
              {state.audit.mcpHealthFindings.length > 0 ? (
                <div className="nov-p-list">
                  {state.audit.mcpHealthFindings.map((f, idx) => {
                    const color = getStatusColor(f.severity);
                    const bg = getStatusSoftBg(f.severity);
                    return (
                      <div key={`${f.file}-${f.serverName ?? 'global'}-${idx}`} className="nov-p-item">
                        <div className="nov-p-row" style={{ fontSize: '12px' }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                            <span
                              className="nov-badge"
                              style={{ color, background: bg, borderColor: color }}
                            >
                              {f.severity.toUpperCase()}
                            </span>
                            <code>{f.file}</code>
                            {f.serverName && <span className="nov-badge">{f.serverName}</span>}
                          </span>
                        </div>
                        <span style={{ fontSize: '12px', color: 'var(--nov-text-1)' }}>{f.message}</span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="nov-p-item" style={{ fontSize: '12px', color: 'var(--nov-success)' }}>
                  {ops.mcpHealthyNote}
                </div>
              )}
            </>
          )}

          {state.audit.teamPreset && (() => {
            const tp = state.audit.teamPreset;
            const statusType: 'ok' | 'warn' | 'error' = !tp.found
              ? 'ok'
              : !tp.valid
                ? 'error'
                : tp.warnings.length > 0
                  ? 'warn'
                  : 'ok';
            const badgeColor = getStatusColor(statusType);
            const badgeBg = getStatusSoftBg(statusType);
            return (
              <div className="nov-p-item" style={{ gap: '8px' }}>
                <div className="nov-p-row">
                  <strong style={{ fontSize: '12.5px' }}>{ops.teamPresetTitle}</strong>
                  {!tp.found ? (
                    <span className="nov-badge">{dict.common.optional}</span>
                  ) : (
                    <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                      <span
                        className="nov-badge"
                        style={{ color: badgeColor, background: badgeBg, borderColor: badgeColor }}
                      >
                        {tp.valid ? ops.teamPresetValid : ops.teamPresetInvalid}
                      </span>
                      {tp.warnings.length > 0 && (
                        <span
                          className="nov-badge"
                          style={{
                            color: 'var(--nov-warn)',
                            background: 'var(--nov-warn-soft)',
                            borderColor: 'var(--nov-warn)',
                          }}
                        >
                          {ops.teamPresetWarnings}: {tp.warnings.length}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {!tp.found ? (
                  <span style={{ fontSize: '12px', color: 'var(--nov-text-2)' }}>
                    {ops.teamPresetMissing}
                  </span>
                ) : (
                  <>
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '6px',
                        fontSize: '11.5px',
                      }}
                    >
                      {tp.preset && (
                        <span className="nov-badge is-accent">
                          {ops.teamPresetPresetLabel}: {tp.preset}
                        </span>
                      )}
                      {tp.enableModules.length > 0 && (
                        <span className="nov-badge">
                          {ops.teamPresetModulesLabel}: {tp.enableModules.join(', ')}
                        </span>
                      )}
                      <span className="nov-badge">
                        {ops.teamPresetVerifyCmdsLabel}: {tp.verifyCommands.length}
                      </span>
                      {tp.specTemplatesCount > 0 && (
                        <span className="nov-badge">
                          {ops.teamPresetSpecTemplatesLabel}: {tp.specTemplatesCount}
                        </span>
                      )}
                    </div>

                    {tp.errors.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        {tp.errors.map((errMsg, idx) => (
                          <div
                            key={`tp-err-${idx}`}
                            style={{ fontSize: '11.5px', color: 'var(--nov-danger)' }}
                          >
                            • {errMsg}
                          </div>
                        ))}
                      </div>
                    )}

                    {tp.warnings.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <strong style={{ fontSize: '11.5px', color: 'var(--nov-warn)' }}>
                          {ops.teamPresetWarnings} ({tp.warnings.length})
                        </strong>
                        {tp.warnings.map((warnMsg, idx) => (
                          <div
                            key={`tp-warn-${idx}`}
                            style={{ fontSize: '11.5px', color: 'var(--nov-warn)' }}
                          >
                            • {warnMsg}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })()}

          {Array.isArray(state.audit.crossClientFindings) && (
            <div className="nov-p-item" style={{ gap: '8px' }}>
              <div className="nov-p-row">
                <strong style={{ fontSize: '12.5px' }}>
                  {ops.crossClientTitle} ({state.audit.crossClientFindings.length})
                </strong>
              </div>
              {state.audit.crossClientFindings.length > 0 ? (
                <div className="nov-p-list">
                  {state.audit.crossClientFindings.map((f, idx) => {
                    const color = getStatusColor(f.severity);
                    const bg = getStatusSoftBg(f.severity);
                    return (
                      <div key={`${f.code}-${f.file}-${idx}`} className="nov-p-item" style={{ gap: '4px' }}>
                        <div className="nov-p-row" style={{ fontSize: '12px' }}>
                          <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' }}>
                            <span
                              className="nov-badge"
                              style={{ color, background: bg, borderColor: color }}
                            >
                              {f.severity.toUpperCase()}
                            </span>
                            <span className="nov-badge is-accent">{f.client}</span>
                            <code>{f.file}</code>
                          </span>
                        </div>
                        <span style={{ fontSize: '12px', color: 'var(--nov-text-1)' }}>{f.message}</span>
                        {f.suggestion && (
                          <span style={{ fontSize: '11.5px', color: 'var(--nov-text-2)' }}>
                            {f.suggestion}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <span style={{ fontSize: '12px', color: 'var(--nov-success)' }}>
                  {ops.crossClientEmpty}
                </span>
              )}
            </div>
          )}

          <strong style={{ fontSize: '12px' }}>{dict.ops.auditAssets}</strong>
          <div className="nov-p-list">
            {state.audit.assets.map((a) => (
              <div key={a.relPath} className="nov-p-row" style={{ fontSize: '12px' }}>
                <span>
                  <span className="nov-badge">{a.kind}</span> <code>{a.relPath}</code>
                </span>
                <span style={{ color: 'var(--nov-text-2)' }}>
                  ~{a.estimatedTokens} tok · {a.lineCount}L
                </span>
              </div>
            ))}
          </div>

          {state.audit.recommendations.length > 0 && (
            <>
              <strong style={{ fontSize: '12px' }}>{dict.ops.auditFindings}</strong>
              <div className="nov-p-list">
                {state.audit.recommendations.map((r, i) => (
                  <div key={i} className="nov-p-item">
                    <strong>{r.title}</strong>
                    <span style={{ fontSize: '12px', color: 'var(--nov-text-1)' }}>{r.detail}</span>
                  </div>
                ))}
              </div>
            </>
          )}
            </>
          )}
        </section>
      )}
    </div>
  );
};
