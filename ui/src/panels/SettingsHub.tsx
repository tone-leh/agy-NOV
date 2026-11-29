import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LOCALE_NATIVE_LABELS,
  MAX_MCP_TOOL_BUDGET,
  MODULE_CATALOG,
  MODULE_DOMAIN_IDS,
  MODULE_IDS,
  PRESET_IDS,
  UI_LOCALE_IDS,
  type ModuleDomainId,
  type ModuleId,
  type NovLocale,
  type NovStartupView,
  type PresetId,
  type ResolvedUiLocale,
} from '../../../src/core/catalog.js';
import type {
  NovBridge,
  NovConfigSnapshot,
  NovFeedSummary,
  NovHubStatePayload,
  SanitizedConfigExportPayload,
} from '../bridge.js';
import { useNovI18n } from '../i18n/index.js';

export interface SettingsHubProps {
  bridge: NovBridge;
  snapshot: NovConfigSnapshot;
  busyKey: string | null;
  initialExpandedModule?: ModuleId | null;
  onToggleModule: (moduleId: ModuleId, enabled: boolean) => Promise<void> | void;
  onApplyPreset: (preset: PresetId) => Promise<void> | void;
  onChangeLocale: (locale: NovLocale) => Promise<void> | void;
  onChangeStartupView: (startupView: NovStartupView) => Promise<void> | void;
  onOpenModule: (moduleId: ModuleId) => void;
  onSnapshotReplaced?: (snapshot: NovConfigSnapshot) => void;
  onNotify?: (message: string) => void;
}

type GuardDecision = 'allow' | 'ask' | 'force_ask' | 'deny';
type GuardPermissionMode = 'readonly-audit' | 'balanced-dev' | 'strict-gate';

interface GuardDrawerData {
  policy: {
    enabled: boolean;
    permissionMode?: GuardPermissionMode;
    protectEnvAndKeys: GuardDecision;
    blockSecretWrites: GuardDecision;
    blockDestructiveCommands: GuardDecision;
    askOnNetworkPipes?: GuardDecision;
    autoSnapshotBeforeEdit: boolean;
  };
  stats?: {
    totalSnapshots?: number;
    blockedCount?: number;
    secretCatches?: number;
  };
}

interface TurboHotspotSummaryItem {
  commandPrefix: string;
  count: number;
  estimatedWasteTokens?: number;
}

interface TurboDrawerData {
  autoRtk: boolean;
  updatedAt?: string;
  hotspotsCount: number;
  hotspots: TurboHotspotSummaryItem[];
}

interface VerifyDrawerData {
  policy: {
    enforceOnStop: boolean;
    autoRunOnStop: boolean;
    blockEmptyWrites: boolean;
    maxConsecutiveBlocks: number;
    commands?: Array<{ id?: string; executable?: string; enabled?: boolean }>;
  };
  stats?: {
    totalRuns?: number;
    passedRuns?: number;
    failedRuns?: number;
    blockedStops?: number;
  };
}

interface SpecDrawerData {
  activeSpecId: string | null;
  activeSpec: {
    id: string;
    title: string;
    status: 'draft' | 'approved' | 'completed' | 'archived';
    enforcePlanBeforeWrite: boolean;
    requireUiApproval: boolean;
    tasks?: Array<{ status?: string }>;
  } | null;
  writeLockActive: boolean;
  specs?: Array<{ id: string }>;
}

interface RadarDrawerData {
  prefs: {
    desktopNotify: boolean;
    soundChime: boolean;
    stallMinutes: number;
  };
  counts?: {
    total?: number;
    running?: number;
    awaiting_approval?: number;
    stalled?: number;
  };
}

interface RemoteDrawerData {
  moduleEnabled?: boolean;
  running?: boolean;
  host?: string;
  port?: number;
  publicBaseUrl?: string;
  channels?: Array<{ id: string; enabled: boolean; configured: boolean }>;
  status?: {
    running?: boolean;
    connectedClients?: number;
    pendingApprovals?: number;
    remoteApprovalEnabled?: boolean;
    notifyOnStop?: boolean;
  };
}

const CONFIGURABLE_STRATEGY_MODULES = new Set<ModuleId>([
  'guard',
  'turbo',
  'verify',
  'spec',
  'radar',
  'remote',
]);

const STRATEGY_SEARCH_HINTS: Partial<Record<ModuleId, string>> = {
  guard: 'secret key env command snapshot firewall policy permissionMode readonly-audit balanced-dev strict-gate',
  turbo: 'autoRtk rtk compact-run overwrite hotspot compression token',
  verify: 'stop hook enforceOnStop autoRunOnStop blockEmptyWrites maxConsecutiveBlocks gate',
  spec: 'write lock enforcePlanBeforeWrite requireUiApproval approval draft dag',
  radar: 'chime sound notify desktopNotify stallMinutes threshold alert',
  remote: 'gateway port pwa approval notifyOnStop isolation network',
};

interface SettingsV08LocaleLabels {
  guardPermissionModeLabel: string;
  guardModes: Record<GuardPermissionMode, string>;
  turboAutoRtkLabel: string;
  turboAutoRtkOnBadge: string;
  turboAutoRtkOffBadge: string;
  turboHotspotsBadge: string;
  turboHotspotsEmpty: string;
  turboSafetyHint: string;
}

const SETTINGS_V08_LABELS: Record<ResolvedUiLocale, SettingsV08LocaleLabels> = {
  en: {
    guardPermissionModeLabel: 'Permission Mode',
    guardModes: {
      'readonly-audit': 'Read-Only Audit (block file edits & risky commands)',
      'balanced-dev': 'Balanced Dev (recommended)',
      'strict-gate': 'Strict Approval (confirm every edit & command)',
    },
    turboAutoRtkLabel: 'Auto-compact noisy command output',
    turboAutoRtkOnBadge: 'Auto-compact: ON',
    turboAutoRtkOffBadge: 'Auto-compact: OFF',
    turboHotspotsBadge: 'Verbose commands: {n}',
    turboHotspotsEmpty: 'No verbose test, build, or Git commands seen yet.',
    turboSafetyHint:
      'Off by default. When enabled, only allowlisted single read-only Git, test, and build commands are compacted automatically; chained shell commands are skipped and full error tails stay intact on failure.',
  },
  'zh-CN': {
    guardPermissionModeLabel: '权限级别',
    guardModes: {
      'readonly-audit': '只读模式（禁止修改文件与高危命令）',
      'balanced-dev': '日常开发（推荐）',
      'strict-gate': '严格确认（每次改文件与执行命令前询问）',
    },
    turboAutoRtkLabel: '自动精简冗长命令输出',
    turboAutoRtkOnBadge: '自动精简：开启',
    turboAutoRtkOffBadge: '自动精简：关闭',
    turboHotspotsBadge: '高频刷屏命令：{n}',
    turboHotspotsEmpty: '暂未遇到输出冗长的测试、构建或 Git 命令。',
    turboSafetyHint:
      '默认关闭。开启后仅对白名单内的单条只读 Git、测试与构建命令自动精简输出；包含管道或拼接符号的命令会自动跳过，命令报错时完整保留末尾错误信息。',
  },
  'zh-TW': {
    guardPermissionModeLabel: '權限級別',
    guardModes: {
      'readonly-audit': '唯讀模式（禁止修改檔案與高風險指令）',
      'balanced-dev': '日常開發（推薦）',
      'strict-gate': '嚴格確認（每次修改檔案與執行指令前詢問）',
    },
    turboAutoRtkLabel: '自動精簡冗長指令輸出',
    turboAutoRtkOnBadge: '自動精簡：開啟',
    turboAutoRtkOffBadge: '自動精簡：關閉',
    turboHotspotsBadge: '高頻冗長指令：{n}',
    turboHotspotsEmpty: '尚未遇到輸出冗長的測試、建置或 Git 指令。',
    turboSafetyHint:
      '預設關閉。開啟後僅對白名單內的單條唯讀 Git、測試與建置指令自動精簡輸出；含管線或串接符號的指令會自動略過，發生錯誤時完整保留尾段錯誤訊息。',
  },
  ja: {
    guardPermissionModeLabel: '権限レベル',
    guardModes: {
      'readonly-audit': '読み取り専用（編集と危険コマンドを拒否）',
      'balanced-dev': '通常開発（推奨）',
      'strict-gate': '厳格確認（編集・コマンド実行ごとに確認）',
    },
    turboAutoRtkLabel: '冗長なコマンド出力を自動要約',
    turboAutoRtkOnBadge: '自動要約：オン',
    turboAutoRtkOffBadge: '自動要約：オフ',
    turboHotspotsBadge: '長文出力コマンド：{n}',
    turboHotspotsEmpty: '出力の長いテスト・ビルド・Git コマンドはまだありません。',
    turboSafetyHint:
      '初期状態はオフです。オンにすると許可リストの単一読み取り Git・テスト・ビルド出力のみ自動で短くします。連結コマンドは対象外で、エラー時は末尾のログをそのまま残します。',
  },
  ko: {
    guardPermissionModeLabel: '권한 수준',
    guardModes: {
      'readonly-audit': '읽기 전용(파일 수정·위험 명령 차단)',
      'balanced-dev': '일반 개발(권장)',
      'strict-gate': '엄격 확인(수정·명령마다 확인)',
    },
    turboAutoRtkLabel: '긴 명령 출력 자동 요약',
    turboAutoRtkOnBadge: '자동 요약: 켜짐',
    turboAutoRtkOffBadge: '자동 요약: 꺼짐',
    turboHotspotsBadge: '출력 긴 명령: {n}',
    turboHotspotsEmpty: '아직 출력이 긴 테스트·빌드·Git 명령이 없습니다.',
    turboSafetyHint:
      '기본값은 꺼짐입니다. 켜면 허용된 단일 읽기 Git·테스트·빌드 출력만 자동으로 줄입니다. 연결된 명령은 건너뛰며, 실패 시 마지막 오류 로그는 그대로 유지합니다.',
  },
  es: {
    guardPermissionModeLabel: 'Nivel de permisos',
    guardModes: {
      'readonly-audit': 'Solo lectura (bloquea ediciones y comandos riesgosos)',
      'balanced-dev': 'Desarrollo normal (recomendado)',
      'strict-gate': 'Confirmación estricta (preguntar en cada edición y comando)',
    },
    turboAutoRtkLabel: 'Resumir salidas largas automáticamente',
    turboAutoRtkOnBadge: 'Resumen auto: SÍ',
    turboAutoRtkOffBadge: 'Resumen auto: NO',
    turboHotspotsBadge: 'Comandos extensos: {n}',
    turboHotspotsEmpty: 'Aún no se detectan comandos largos de pruebas, compilación o Git.',
    turboSafetyHint:
      'Desactivado por defecto. Al activarlo, solo resume comandos únicos permitidos de Git solo lectura, pruebas y compilación; omite comandos encadenados y conserva el final del error si falla.',
  },
  fr: {
    guardPermissionModeLabel: 'Niveau de permissions',
    guardModes: {
      'readonly-audit': 'Lecture seule (bloque les éditions et commandes risquées)',
      'balanced-dev': 'Développement courant (recommandé)',
      'strict-gate': 'Confirmation stricte (demander à chaque édition et commande)',
    },
    turboAutoRtkLabel: 'Alléger automatiquement les sorties longues',
    turboAutoRtkOnBadge: 'Allègement auto : OUI',
    turboAutoRtkOffBadge: 'Allègement auto : NON',
    turboHotspotsBadge: 'Commandes verbeuses : {n}',
    turboHotspotsEmpty: 'Aucune commande longue de test, build ou Git détectée pour l’instant.',
    turboSafetyHint:
      'Désactivé par défaut. Une fois activé, seules les commandes simples autorisées (Git lecture seule, tests, build) sont condensées ; les commandes chaînées sont ignorées et la fin des erreurs reste complète en cas d’échec.',
  },
  de: {
    guardPermissionModeLabel: 'Berechtigungsstufe',
    guardModes: {
      'readonly-audit': 'Nur lesen (blockiert Änderungen und riskante Befehle)',
      'balanced-dev': 'Standardentwicklung (empfohlen)',
      'strict-gate': 'Strenge Freigabe (jede Änderung und jeden Befehl bestätigen)',
    },
    turboAutoRtkLabel: 'Lange Befehlsausgaben automatisch kürzen',
    turboAutoRtkOnBadge: 'Auto-Kürzung: AN',
    turboAutoRtkOffBadge: 'Auto-Kürzung: AUS',
    turboHotspotsBadge: 'Ausführliche Befehle: {n}',
    turboHotspotsEmpty: 'Bisher wurden keine langen Test-, Build- oder Git-Befehle beobachtet.',
    turboSafetyHint:
      'Standardmäßig aus. Wenn aktiviert, werden nur freigegebene einzelne Nur-Lese-Git-, Test- und Build-Befehle gekürzt; verkettete Befehle bleiben unverändert und Fehlerenden bleiben bei Abbruch erhalten.',
  },
};

export type IdleSlotReasonKey =
  | 'remoteNotRunning'
  | 'toolboxOnDemand'
  | 'specIdle'
  | 'verifyIdle'
  | 'worktreeOnDemand'
  | 'memEmpty'
  | 'turboIdle'
  | 'radarIdle';

export interface IdleSlotCandidate {
  moduleId: ModuleId;
  toolCount: number;
  reasonKey: IdleSlotReasonKey;
}

interface SettingsV10IdleLocaleLabels {
  title: string;
  subtitle: string;
  slotsUsageBadge: string;
  reclaimBadge: string;
  projectedBadge: string;
  allLean: string;
  disableBtn: string;
  reasons: Record<IdleSlotReasonKey, string>;
}

const SETTINGS_V10_IDLE_LABELS: Record<ResolvedUiLocale, SettingsV10IdleLocaleLabels> = {
  en: {
    title: 'Unused Module Check',
    subtitle:
      'Review enabled optional modules against the 100-tool limit. Turn off unused ones to keep the workspace fast.',
    slotsUsageBadge: 'Active tools: {used} / {limit}',
    reclaimBadge: 'Can free {n} tools',
    projectedBadge: 'After cleanup: {next} / {limit}',
    allLean: 'Looks clean — no unused optional modules found.',
    disableBtn: 'Turn Off',
    reasons: {
      remoteNotRunning: 'Enabled while the local remote service is stopped',
      toolboxOnDemand: 'Optional utility currently enabled',
      specIdle: 'No active plan or tasks yet',
      verifyIdle: 'No check runs recorded yet',
      worktreeOnDemand: 'Git worktree tools on standby',
      memEmpty: 'No saved project memories yet',
      turboIdle: 'No compacted outputs recorded yet',
      radarIdle: 'No active sessions tracked yet',
    },
  },
  'zh-CN': {
    title: '闲置模块清理建议',
    subtitle:
      '对照 100 个工具上限检查当前已开启的可选模块，关掉暂时用不到的模块可让助手更轻快。',
    slotsUsageBadge: '当前启用：{used} / {limit}',
    reclaimBadge: '可释放 {n} 个工具',
    projectedBadge: '清理后：{next} / {limit}',
    allLean: '配置很精简，没有发现闲置的可选模块。',
    disableBtn: '关闭',
    reasons: {
      remoteNotRunning: '已开启，本地远程服务当前未启动',
      toolboxOnDemand: '按需使用的辅助工具当前处于开启状态',
      specIdle: '当前还没有进行中的规格或任务',
      verifyIdle: '暂未运行过验收检查',
      worktreeOnDemand: '多分支工作区工具当前处于待命状态',
      memEmpty: '暂未保存任何项目记忆',
      turboIdle: '暂未产生输出精简记录',
      radarIdle: '当前没有活跃会话',
    },
  },
  'zh-TW': {
    title: '閒置模組清理建議',
    subtitle:
      '對照 100 個工具上限檢查目前已開啟的可選模組，關掉暫時用不到的模組可讓助手更輕快。',
    slotsUsageBadge: '目前啟用：{used} / {limit}',
    reclaimBadge: '可釋放 {n} 個工具',
    projectedBadge: '清理後：{next} / {limit}',
    allLean: '配置相當精簡，未發現閒置的可選模組。',
    disableBtn: '關閉',
    reasons: {
      remoteNotRunning: '已開啟，本機遠端服務目前未啟動',
      toolboxOnDemand: '隨需使用的輔助工具目前處於開啟狀態',
      specIdle: '目前尚無進行中的規格或任務',
      verifyIdle: '尚未執行過驗收檢查',
      worktreeOnDemand: '多分支工作區工具目前處於待命狀態',
      memEmpty: '尚未儲存任何專案記憶',
      turboIdle: '尚未產生輸出精簡紀錄',
      radarIdle: '目前沒有活躍工作階段',
    },
  },
  ja: {
    title: '未使用モジュールの整理',
    subtitle:
      '上限 100 ツールに対して有効な任意モジュールを確認します。使っていない機能をオフにすると軽快になります。',
    slotsUsageBadge: '使用中：{used} / {limit}',
    reclaimBadge: '{n} ツール削減可能',
    projectedBadge: '整理後：{next} / {limit}',
    allLean: '十分に整理されており、未使用の任意モジュールはありません。',
    disableBtn: 'オフにする',
    reasons: {
      remoteNotRunning: 'オンになっていますがローカルのリモートサービスが停止中です',
      toolboxOnDemand: '必要なときだけ使う補助モジュールがオンです',
      specIdle: '進行中の仕様やタスクがありません',
      verifyIdle: '検証チェックの実行履歴がありません',
      worktreeOnDemand: '並列 Worktree ツールが待機中です',
      memEmpty: '保存されたプロジェクト記憶がまだありません',
      turboIdle: '出力要約の実行履歴がまだありません',
      radarIdle: '追跡中のアクティブなセッションがありません',
    },
  },
  ko: {
    title: '미사용 모듈 정리 제안',
    subtitle:
      '최대 100개 도구 한도 기준으로 켜진 선택 모듈을 점검합니다. 당장 쓰지 않는 모듈을 끄면 더 가볍게 동작합니다.',
    slotsUsageBadge: '사용 중: {used} / {limit}',
    reclaimBadge: '도구 {n}개 절약 가능',
    projectedBadge: '정리 후: {next} / {limit}',
    allLean: '구성이 간결합니다. 쓰지 않는 선택 모듈이 없습니다.',
    disableBtn: '끄기',
    reasons: {
      remoteNotRunning: '켜져 있지만 로컬 원격 서비스가 중지 상태입니다',
      toolboxOnDemand: '필요할 때만 쓰는 보조 모듈이 켜져 있습니다',
      specIdle: '진행 중인 스펙이나 작업이 없습니다',
      verifyIdle: '아직 실행된 검증 기록이 없습니다',
      worktreeOnDemand: '병렬 Worktree 도구가 대기 중입니다',
      memEmpty: '저장된 프로젝트 기억이 아직 없습니다',
      turboIdle: '출력 요약 기록이 아직 없습니다',
      radarIdle: '추적 중인 활성 세션이 없습니다',
    },
  },
  es: {
    title: 'Revisión de módulos sin uso',
    subtitle:
      'Revisa los módulos opcionales activos frente al límite de 100 herramientas. Desactiva los que no uses para mantener todo ágil.',
    slotsUsageBadge: 'En uso: {used} / {limit}',
    reclaimBadge: 'Libera {n} herramientas',
    projectedBadge: 'Tras limpiar: {next} / {limit}',
    allLean: 'Todo está ligero: no hay módulos opcionales sin uso.',
    disableBtn: 'Desactivar',
    reasons: {
      remoteNotRunning: 'Activado, aunque el servicio remoto local está detenido',
      toolboxOnDemand: 'Utilidad opcional activada en espera',
      specIdle: 'Aún no hay planes ni tareas activas',
      verifyIdle: 'Todavía no hay verificaciones ejecutadas',
      worktreeOnDemand: 'Herramientas de worktree en espera',
      memEmpty: 'Aún no hay memorias del proyecto guardadas',
      turboIdle: 'Aún no se han resumido salidas',
      radarIdle: 'Sin sesiones activas en seguimiento',
    },
  },
  fr: {
    title: 'Modules inutilisés',
    subtitle:
      'Vérifie les modules optionnels actifs face à la limite de 100 outils. Désactivez ceux qui ne servent pas pour garder l’espace fluide.',
    slotsUsageBadge: 'Actifs : {used} / {limit}',
    reclaimBadge: '{n} outils libérables',
    projectedBadge: 'Après tri : {next} / {limit}',
    allLean: 'Configuration sobre : aucun module optionnel inutilisé.',
    disableBtn: 'Désactiver',
    reasons: {
      remoteNotRunning: 'Activé alors que le service distant local est arrêté',
      toolboxOnDemand: 'Utilitaire optionnel activé en veille',
      specIdle: 'Aucun plan ni tâche en cours',
      verifyIdle: 'Aucune vérification lancée pour l’instant',
      worktreeOnDemand: 'Outils Worktree en veille',
      memEmpty: 'Aucune mémoire de projet enregistrée',
      turboIdle: 'Aucune sortie condensée pour le moment',
      radarIdle: 'Aucune session active suivie',
    },
  },
  de: {
    title: 'Ungenutzte Module prüfen',
    subtitle:
      'Prüft aktivierte Zusatzmodule gegen das Limit von 100 Werkzeugen. Deaktiviere ungenutzte Module für ein schlankes Setup.',
    slotsUsageBadge: 'Aktiv: {used} / {limit}',
    reclaimBadge: '{n} Werkzeuge frei',
    projectedBadge: 'Danach: {next} / {limit}',
    allLean: 'Schlankes Setup – keine ungenutzten Zusatzmodule gefunden.',
    disableBtn: 'Ausschalten',
    reasons: {
      remoteNotRunning: 'Aktiviert, während der lokale Remote-Dienst gestoppt ist',
      toolboxOnDemand: 'Optionales Hilfsmodul ist im Bereitschaftsmodus aktiv',
      specIdle: 'Noch kein aktiver Plan und keine offenen Aufgaben',
      verifyIdle: 'Noch keine Prüfläufe ausgeführt',
      worktreeOnDemand: 'Worktree-Werkzeuge stehen im Bereitschaftsmodus',
      memEmpty: 'Noch keine Projekt-Erinnerungen gespeichert',
      turboIdle: 'Noch keine Ausgaben gekürzt',
      radarIdle: 'Keine aktiven Sitzungen erfasst',
    },
  },
};

export function shouldCancelDrawerRequest(
  activeDrawerModule: ModuleId | null,
  targetModuleId: ModuleId,
): boolean {
  return activeDrawerModule !== null && activeDrawerModule === targetModuleId;
}

export function computeIdleSlotCandidates(
  modules: Record<ModuleId, boolean>,
  feedSummary: NovFeedSummary | undefined,
  remoteRunning: boolean,
): IdleSlotCandidate[] {
  const candidates: IdleSlotCandidate[] = [];
  const pushIfEnabled = (modId: ModuleId, reasonKey: IdleSlotReasonKey): void => {
    if (!modules[modId]) return;
    candidates.push({
      moduleId: modId,
      toolCount: MODULE_CATALOG[modId].modelToolNames.length,
      reasonKey,
    });
  };

  if (modules.remote && !remoteRunning && feedSummary?.remote?.running !== true) {
    pushIfEnabled('remote', 'remoteNotRunning');
  }
  if (modules.studio) {
    pushIfEnabled('studio', 'toolboxOnDemand');
  }
  if (modules.canvas) {
    pushIfEnabled('canvas', 'toolboxOnDemand');
  }
  if (modules.spec) {
    const spec = feedSummary?.spec;
    const hasActiveSpec = Boolean(
      spec?.activeSpecId ||
        spec?.title ||
        spec?.status ||
        (spec?.totalTasks ?? 0) > 0 ||
        (spec?.specsCount ?? 0) > 0,
    );
    if (!hasActiveSpec) {
      pushIfEnabled('spec', 'specIdle');
    }
  }
  if (modules.verify) {
    const verify = feedSummary?.verify;
    const hasVerifyHistory = Boolean(
      (verify?.lastStatus && verify.lastStatus !== 'idle') ||
        (verify?.totalRuns ?? 0) > 0 ||
        (verify?.passedRuns ?? 0) > 0 ||
        (verify?.failedRuns ?? 0) > 0 ||
        (verify?.blockedStops ?? 0) > 0 ||
        (verify?.dirtyFilesCount ?? 0) > 0 ||
        (verify?.enabledCommandsCount ?? 0) > 0,
    );
    if (!hasVerifyHistory) {
      pushIfEnabled('verify', 'verifyIdle');
    }
  }
  if (modules.worktree) {
    pushIfEnabled('worktree', 'worktreeOnDemand');
  }
  if (modules.mem) {
    const memCount = feedSummary?.mem?.totalMemories ?? feedSummary?.mem?.total ?? 0;
    if (memCount <= 0) {
      pushIfEnabled('mem', 'memEmpty');
    }
  }
  if (modules.ops) {
    pushIfEnabled('ops', 'toolboxOnDemand');
  }
  if (modules.turbo) {
    // Only mark turbo idle when numeric usage counters exist on the snapshot and all equal zero
    const turbo = feedSummary?.turbo;
    const hasUsageTelemetry =
      turbo !== undefined &&
      (typeof turbo.totalSavedTokens === 'number' ||
        typeof turbo.savedTokens === 'number' ||
        typeof turbo.compactionCount === 'number');
    const saved = turbo?.totalSavedTokens ?? turbo?.savedTokens ?? 0;
    const compactions = turbo?.compactionCount ?? 0;
    if (hasUsageTelemetry && saved <= 0 && compactions <= 0) {
      pushIfEnabled('turbo', 'turboIdle');
    }
  }
  if (modules.radar) {
    const radar = feedSummary?.radar;
    const activeActivity =
      (radar?.runningCount ?? radar?.running ?? 0) +
      (radar?.awaitingCount ?? radar?.awaitingApproval ?? radar?.awaiting_approval ?? 0) +
      (radar?.stalledCount ?? radar?.stalled ?? 0) +
      (radar?.unreadCount ?? radar?.unread ?? 0);
    const knownTotal =
      typeof radar?.observedSessionCount === 'number'
        ? radar.observedSessionCount
        : typeof radar?.total === 'number'
          ? radar.total
          : undefined;
    if (activeActivity <= 0 && knownTotal !== undefined && knownTotal <= 0) {
      pushIfEnabled('radar', 'radarIdle');
    }
  }

  return candidates.sort((a, b) => b.toolCount - a.toolCount);
}

function getBudgetTone(exposed: number, limit: number): 'is-safe' | 'is-warn' | 'is-danger' {
  const ratio = limit > 0 ? (exposed / limit) * 100 : 0;
  if (ratio >= 85) return 'is-danger';
  if (ratio >= 60) return 'is-warn';
  return 'is-safe';
}

function unwrapGuardData(raw: unknown): GuardDrawerData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const target =
    obj.state && typeof obj.state === 'object' ? (obj.state as Record<string, unknown>) : obj;
  if (target.policy && typeof target.policy === 'object') {
    return {
      policy: target.policy as GuardDrawerData['policy'],
      stats: target.stats as GuardDrawerData['stats'],
    };
  }
  return null;
}

function unwrapVerifyData(raw: unknown): VerifyDrawerData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const target =
    obj.state && typeof obj.state === 'object' ? (obj.state as Record<string, unknown>) : obj;
  if (target.policy && typeof target.policy === 'object') {
    return {
      policy: target.policy as VerifyDrawerData['policy'],
      stats: target.stats as VerifyDrawerData['stats'],
    };
  }
  return null;
}

function unwrapSpecData(raw: unknown): SpecDrawerData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const target =
    obj.state && typeof obj.state === 'object' ? (obj.state as Record<string, unknown>) : obj;
  if ('activeSpec' in target || 'writeLockActive' in target) {
    return {
      activeSpecId: typeof target.activeSpecId === 'string' ? target.activeSpecId : null,
      activeSpec: (target.activeSpec as SpecDrawerData['activeSpec']) ?? null,
      writeLockActive: Boolean(target.writeLockActive),
      specs: Array.isArray(target.specs) ? (target.specs as SpecDrawerData['specs']) : [],
    };
  }
  return null;
}

function unwrapRadarData(raw: unknown): RadarDrawerData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const target =
    obj.board && typeof obj.board === 'object' ? (obj.board as Record<string, unknown>) : obj;
  if (target.prefs && typeof target.prefs === 'object') {
    return {
      prefs: target.prefs as RadarDrawerData['prefs'],
      counts: target.counts as RadarDrawerData['counts'],
    };
  }
  return null;
}

function unwrapTurboPrefsData(raw: unknown): TurboDrawerData {
  const fallback: TurboDrawerData = {
    autoRtk: false,
    hotspotsCount: 0,
    hotspots: [],
  };
  if (!raw || typeof raw !== 'object') return fallback;
  const obj = raw as Record<string, unknown>;
  const target =
    obj.state && typeof obj.state === 'object' ? (obj.state as Record<string, unknown>) : obj;
  const prefsObj =
    target.prefs && typeof target.prefs === 'object'
      ? (target.prefs as Record<string, unknown>)
      : target;
  const autoRtk = prefsObj.autoRtk === true;
  const updatedAt = typeof prefsObj.updatedAt === 'string' ? prefsObj.updatedAt : undefined;

  const rawHotspots = Array.isArray(target.hotspots)
    ? target.hotspots
    : Array.isArray(obj.hotspots)
      ? obj.hotspots
      : [];
  const hotspots: TurboHotspotSummaryItem[] = [];
  for (const item of rawHotspots) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.commandPrefix !== 'string' || !rec.commandPrefix.trim()) continue;
    const count = Number(rec.count);
    hotspots.push({
      commandPrefix: rec.commandPrefix.trim(),
      count: Number.isFinite(count) && count > 0 ? Math.floor(count) : 1,
      estimatedWasteTokens:
        typeof rec.estimatedWasteTokens === 'number' && Number.isFinite(rec.estimatedWasteTokens)
          ? Math.max(0, Math.floor(rec.estimatedWasteTokens))
          : undefined,
    });
  }

  const explicitCount = Number(target.hotspotsCount ?? obj.hotspotsCount);
  const hotspotsCount =
    Number.isFinite(explicitCount) && explicitCount >= 0
      ? Math.max(Math.floor(explicitCount), hotspots.length)
      : hotspots.length;

  return {
    autoRtk,
    updatedAt,
    hotspotsCount,
    hotspots,
  };
}

export const SettingsHub: React.FC<SettingsHubProps> = ({
  bridge,
  snapshot,
  busyKey,
  initialExpandedModule = null,
  onToggleModule,
  onApplyPreset,
  onChangeLocale,
  onChangeStartupView,
  onOpenModule,
  onSnapshotReplaced,
  onNotify,
}) => {
  const { locale, dict, prefLocale, t } = useNovI18n();
  const sh = dict.settingsHub;
  const v08 = SETTINGS_V08_LABELS[locale] ?? SETTINGS_V08_LABELS.en;
  const v10 = SETTINGS_V10_IDLE_LABELS[locale] ?? SETTINGS_V10_IDLE_LABELS.en;

  const [searchQuery, setSearchQuery] = useState('');
  const [hubState, setHubState] = useState<NovHubStatePayload | null>(null);

  // S3 Accordion state — at most one enabled module expanded at any time
  const [expandedModuleId, setExpandedModuleId] = useState<ModuleId | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [drawerSaving, setDrawerSaving] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const drawerReqSeqRef = useRef(0);
  const drawerIntentSeqRef = useRef(0);
  const activeDrawerModuleRef = useRef<ModuleId | null>(null);
  const modulesEnabledRef = useRef(snapshot.config.modules);
  modulesEnabledRef.current = snapshot.config.modules;

  const [guardData, setGuardData] = useState<GuardDrawerData | null>(null);
  const [turboData, setTurboData] = useState<TurboDrawerData | null>(null);
  const [verifyData, setVerifyData] = useState<VerifyDrawerData | null>(null);
  const [specData, setSpecData] = useState<SpecDrawerData | null>(null);
  const [radarData, setRadarData] = useState<RadarDrawerData | null>(null);
  const [remoteData, setRemoteData] = useState<RemoteDrawerData | null>(null);
  const [remotePortDraft, setRemotePortDraft] = useState<string>('');

  // S4 Governance state
  const [exportedPayload, setExportedPayload] = useState<SanitizedConfigExportPayload | null>(null);
  const [exportCopied, setExportCopied] = useState(false);
  const [importText, setImportText] = useState('');
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccessMsg, setImportSuccessMsg] = useState<string | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [govBusy, setGovBusy] = useState(false);

  const loadHubSnapshot = useCallback(async () => {
    try {
      const payload = await bridge.getHubState();
      setHubState(payload);
    } catch {
      setHubState(null);
    }
  }, [bridge]);

  useEffect(() => {
    void loadHubSnapshot();
  }, [loadHubSnapshot, snapshot.enabledCount, snapshot.config.updatedAt]);

  // Collapse drawer immediately if the expanded module is disabled externally
  useEffect(() => {
    if (expandedModuleId && !snapshot.config.modules[expandedModuleId]) {
      drawerIntentSeqRef.current += 1;
      if (shouldCancelDrawerRequest(activeDrawerModuleRef.current, expandedModuleId)) {
        activeDrawerModuleRef.current = null;
        drawerReqSeqRef.current += 1;
        setDrawerLoading(false);
      }
      setExpandedModuleId(null);
      setDrawerError(null);
    }
  }, [expandedModuleId, snapshot.config.modules]);

  const loadDrawerForModule = useCallback(
    async (modId: ModuleId) => {
      if (!CONFIGURABLE_STRATEGY_MODULES.has(modId) || !modulesEnabledRef.current[modId]) {
        return;
      }
      activeDrawerModuleRef.current = modId;
      const seq = ++drawerReqSeqRef.current;
      setDrawerLoading(true);
      setDrawerError(null);
      try {
        if (modId === 'guard') {
          const raw = await bridge.callTool('app_guard_get_state', {});
          if (
            seq !== drawerReqSeqRef.current ||
            activeDrawerModuleRef.current !== modId ||
            !modulesEnabledRef.current[modId]
          ) {
            return;
          }
          setGuardData(unwrapGuardData(raw));
        } else if (modId === 'turbo') {
          const raw = await bridge.callTool('app_turbo_get_prefs', {});
          if (
            seq !== drawerReqSeqRef.current ||
            activeDrawerModuleRef.current !== modId ||
            !modulesEnabledRef.current[modId]
          ) {
            return;
          }
          setTurboData(unwrapTurboPrefsData(raw));
        } else if (modId === 'verify') {
          const raw = await bridge.callTool('app_verify_get_state', {});
          if (
            seq !== drawerReqSeqRef.current ||
            activeDrawerModuleRef.current !== modId ||
            !modulesEnabledRef.current[modId]
          ) {
            return;
          }
          setVerifyData(unwrapVerifyData(raw));
        } else if (modId === 'spec') {
          const raw = await bridge.callTool('app_spec_get_state', {});
          if (
            seq !== drawerReqSeqRef.current ||
            activeDrawerModuleRef.current !== modId ||
            !modulesEnabledRef.current[modId]
          ) {
            return;
          }
          setSpecData(unwrapSpecData(raw));
        } else if (modId === 'radar') {
          const raw = await bridge.callTool('app_radar_get_board', {});
          if (
            seq !== drawerReqSeqRef.current ||
            activeDrawerModuleRef.current !== modId ||
            !modulesEnabledRef.current[modId]
          ) {
            return;
          }
          setRadarData(unwrapRadarData(raw));
        } else if (modId === 'remote') {
          const raw = (await bridge.callTool('app_remote_get_hub_state', {})) as RemoteDrawerData;
          if (
            seq !== drawerReqSeqRef.current ||
            activeDrawerModuleRef.current !== modId ||
            !modulesEnabledRef.current[modId]
          ) {
            return;
          }
          setRemoteData(raw);
          setRemotePortDraft(typeof raw?.port === 'number' ? String(raw.port) : '');
        }
      } catch (err) {
        if (
          seq !== drawerReqSeqRef.current ||
          activeDrawerModuleRef.current !== modId ||
          !modulesEnabledRef.current[modId]
        ) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        setDrawerError(t(sh.drawerLoadFailed, { error: msg }));
      } finally {
        if (seq === drawerReqSeqRef.current) {
          setDrawerLoading(false);
        }
      }
    },
    [bridge, sh.drawerLoadFailed, t],
  );

  // Honor deep-link focus from business module panels (e.g. SpecPanel strategy button)
  useEffect(() => {
    if (initialExpandedModule && snapshot.config.modules[initialExpandedModule]) {
      drawerIntentSeqRef.current += 1;
      activeDrawerModuleRef.current = initialExpandedModule;
      setExpandedModuleId(initialExpandedModule);
      setDrawerError(null);
      void loadDrawerForModule(initialExpandedModule);
    }
  }, [initialExpandedModule, snapshot.config.modules, loadDrawerForModule]);

  const handleToggleDrawer = (modId: ModuleId) => {
    if (!snapshot.config.modules[modId]) return;
    drawerIntentSeqRef.current += 1;
    if (expandedModuleId === modId) {
      if (shouldCancelDrawerRequest(activeDrawerModuleRef.current, modId)) {
        activeDrawerModuleRef.current = null;
        drawerReqSeqRef.current += 1;
        setDrawerLoading(false);
      }
      setExpandedModuleId(null);
      setDrawerError(null);
      return;
    }
    activeDrawerModuleRef.current = modId;
    setExpandedModuleId(modId);
    setDrawerError(null);
    void loadDrawerForModule(modId);
  };

  const handleSwitchToggle = async (modId: ModuleId, nextEnabled: boolean) => {
    const switchIntentSeq = ++drawerIntentSeqRef.current;
    modulesEnabledRef.current = { ...modulesEnabledRef.current, [modId]: nextEnabled };
    if (!nextEnabled) {
      if (
        shouldCancelDrawerRequest(activeDrawerModuleRef.current, modId) ||
        expandedModuleId === modId
      ) {
        activeDrawerModuleRef.current = null;
        drawerReqSeqRef.current += 1;
        setDrawerLoading(false);
        setExpandedModuleId(null);
        setDrawerError(null);
      }
    }
    await onToggleModule(modId, nextEnabled);
    if (
      nextEnabled &&
      modulesEnabledRef.current[modId] &&
      switchIntentSeq === drawerIntentSeqRef.current
    ) {
      activeDrawerModuleRef.current = modId;
      setExpandedModuleId(modId);
      setDrawerError(null);
      void loadDrawerForModule(modId);
    }
  };

  // S3 Strategy mutation handlers
  const updateGuardPolicy = async (patch: Record<string, unknown>) => {
    setDrawerSaving(true);
    setDrawerError(null);
    try {
      const raw = await bridge.callTool('app_guard_update_policy', patch);
      const next = unwrapGuardData(raw);
      if (next) setGuardData(next);
      onNotify?.(`${dict.modules.guard.shortLabel}: ${dict.common.save}`);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrawerSaving(false);
    }
  };

  const updateTurboPrefs = async (patch: { autoRtk: boolean }) => {
    setDrawerSaving(true);
    setDrawerError(null);
    try {
      const raw = await bridge.callTool('app_turbo_update_prefs', patch);
      const parsed = unwrapTurboPrefsData(raw);
      setTurboData((prev) => ({
        autoRtk: typeof parsed.autoRtk === 'boolean' ? parsed.autoRtk : patch.autoRtk,
        updatedAt: parsed.updatedAt ?? prev?.updatedAt,
        hotspots: parsed.hotspots.length > 0 ? parsed.hotspots : (prev?.hotspots ?? []),
        hotspotsCount:
          parsed.hotspotsCount > 0 ? parsed.hotspotsCount : (prev?.hotspotsCount ?? 0),
      }));
      onNotify?.(`${dict.modules.turbo.shortLabel}: ${dict.common.save}`);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrawerSaving(false);
    }
  };

  const updateVerifyPolicy = async (patch: Record<string, unknown>) => {
    setDrawerSaving(true);
    setDrawerError(null);
    try {
      const raw = await bridge.callTool('app_verify_save_policy', patch);
      const next = unwrapVerifyData(raw);
      if (next) setVerifyData(next);
      onNotify?.(`${dict.modules.verify.shortLabel}: ${dict.common.save}`);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrawerSaving(false);
    }
  };

  const updateSpecGuardrails = async (patch: {
    enforcePlanBeforeWrite?: boolean;
    requireUiApproval?: boolean;
  }) => {
    const activeSpec = specData?.activeSpec;
    if (!activeSpec) return;
    setDrawerSaving(true);
    setDrawerError(null);
    try {
      const raw = await bridge.callTool('app_spec_set_status', {
        specId: activeSpec.id,
        status: activeSpec.status,
        ...patch,
      });
      const next = unwrapSpecData(raw);
      if (next) setSpecData(next);
      onNotify?.(`${dict.modules.spec.shortLabel}: ${dict.common.save}`);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrawerSaving(false);
    }
  };

  const updateRadarPrefs = async (patch: {
    desktopNotify?: boolean;
    soundChime?: boolean;
    stallMinutes?: number;
  }) => {
    setDrawerSaving(true);
    setDrawerError(null);
    try {
      const raw = await bridge.callTool('app_radar_update_prefs', patch);
      const next = unwrapRadarData(raw);
      if (next) setRadarData(next);
      onNotify?.(`${dict.modules.radar.shortLabel}: ${dict.common.save}`);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrawerSaving(false);
    }
  };

  const updateRemoteSettings = async (patch: {
    remoteApprovalEnabled?: boolean;
    notifyOnStop?: boolean;
    port?: number;
  }) => {
    setDrawerSaving(true);
    setDrawerError(null);
    try {
      const raw = (await bridge.callTool(
        'app_remote_update_settings',
        patch,
      )) as RemoteDrawerData;
      setRemoteData(raw);
      if (typeof raw?.port === 'number') setRemotePortDraft(String(raw.port));
      onNotify?.(`${dict.modules.remote.shortLabel}: ${dict.common.save}`);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrawerSaving(false);
    }
  };

  // S4 Governance handlers
  const handleExportConfig = async () => {
    setGovBusy(true);
    setExportCopied(false);
    try {
      const exported = await bridge.exportConfig();
      setExportedPayload(exported);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err));
    } finally {
      setGovBusy(false);
    }
  };

  const handleCopyExport = async () => {
    if (!exportedPayload) return;
    try {
      await navigator.clipboard?.writeText(JSON.stringify(exportedPayload, null, 2));
      setExportCopied(true);
      onNotify?.(dict.common.copied);
    } catch {
      // clipboard unavailable
    }
  };

  const handleImportConfig = async () => {
    if (!importText.trim()) return;
    setGovBusy(true);
    setImportError(null);
    setImportSuccessMsg(null);
    setImportWarnings([]);
    try {
      const res = await bridge.importConfig(importText);
      setImportWarnings(Array.isArray(res.warnings) ? res.warnings : []);
      setImportSuccessMsg(sh.importSuccess);
      if (res.snapshot) {
        onSnapshotReplaced?.(res.snapshot);
      }
      onNotify?.(sh.importSuccess);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setGovBusy(false);
    }
  };

  const handleConfirmReset = async () => {
    setGovBusy(true);
    try {
      const next = await bridge.resetConfig();
      setConfirmingReset(false);
      setExpandedModuleId(null);
      onSnapshotReplaced?.(next);
      onNotify?.(sh.resetSuccess);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err));
    } finally {
      setGovBusy(false);
    }
  };

  // Live search filtering across S1-S4
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredDomains = useMemo(() => {
    return MODULE_DOMAIN_IDS.map((domainId: ModuleDomainId) => {
      const domainMeta = dict.domains[domainId];
      const domainMatches =
        !normalizedQuery ||
        domainId.includes(normalizedQuery) ||
        domainMeta.label.toLowerCase().includes(normalizedQuery) ||
        domainMeta.description.toLowerCase().includes(normalizedQuery);

      const modules = MODULE_IDS.filter((modId) => {
        if (MODULE_CATALOG[modId].domain !== domainId) return false;
        if (!normalizedQuery || domainMatches) return true;
        const mText = dict.modules[modId];
        const mMeta = MODULE_CATALOG[modId];
        const hint = STRATEGY_SEARCH_HINTS[modId] ?? '';
        const haystack = [
          modId,
          mText.name,
          mText.shortLabel,
          mText.tagline,
          mText.description,
          ...mMeta.modelToolNames,
          hint,
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(normalizedQuery);
      });

      return { domainId, modules };
    }).filter((group) => group.modules.length > 0);
  }, [dict.domains, dict.modules, normalizedQuery]);

  const advancedMatchesQuery = useMemo(() => {
    if (!normalizedQuery) return true;
    const advHaystack = [
      sh.advancedTitle,
      sh.advancedSub,
      sh.teamPresetSection,
      sh.exportBtn,
      sh.importBtn,
      sh.resetBtn,
      sh.dualStarSection,
      v10.title,
      v10.subtitle,
      'json export import reset team feed-snapshot.json agy-nov.json backup restore idle slot budget reclaim',
    ]
      .join(' ')
      .toLowerCase();
    return advHaystack.includes(normalizedQuery);
  }, [normalizedQuery, sh, v10.subtitle, v10.title]);

  const totalVisibleModules = filteredDomains.reduce((sum, g) => sum + g.modules.length, 0);
  const noSearchHits = Boolean(normalizedQuery) && totalVisibleModules === 0 && !advancedMatchesQuery;

  const exposedTools = snapshot.exposedModelTools;
  const budgetLimit = hubState?.feed?.toolBudgetLimit ?? MAX_MCP_TOOL_BUDGET;
  const budgetPercent = Math.min(100, Math.round((exposedTools / Math.max(1, budgetLimit)) * 100));
  const budgetTone = getBudgetTone(exposedTools, budgetLimit);
  const currentStartupView: NovStartupView = snapshot.config.startupView ?? 'hub';

  const idleCandidates = useMemo(
    () =>
      computeIdleSlotCandidates(
        snapshot.config.modules,
        hubState?.feed?.summary,
        Boolean(snapshot.remoteRunning),
      ),
    [snapshot.config.modules, hubState?.feed?.summary, snapshot.remoteRunning],
  );
  const reclaimableTools = useMemo(
    () => idleCandidates.reduce((sum, item) => sum + item.toolCount, 0),
    [idleCandidates],
  );
  const projectedTools = Math.max(0, exposedTools - reclaimableTools);

  const feedSummary = hubState?.feed?.summary ?? {};
  const feedPath =
    hubState?.feed?.paths?.feedSnapshotPath ??
    hubState?.feed?.paths?.feedPath ??
    (hubState?.feed?.paths?.feedFile
      ? `<dataDir>/${hubState.feed.paths.feedFile}`
      : '<dataDir>/feed-snapshot.json');
  const feedSynced = Boolean(
    hubState?.feed &&
      (hubState.feed.feedExists ||
        hubState.feed.generatedAt ||
        hubState.feed.updatedAt ||
        hubState.feed.paths?.feedFile ||
        hubState.feed.paths?.feedSnapshotPath),
  );
  const teamPreset = hubState?.teamPreset ?? null;

  const renderStrategyDrawer = (modId: ModuleId): React.ReactNode => {
    const meta = MODULE_CATALOG[modId];
    const modText = dict.modules[modId];
    const isConfigurable = CONFIGURABLE_STRATEGY_MODULES.has(modId);

    const needsSetupGuide = (() => {
      if (modId === 'remote') {
        if (remoteData) {
          const h = (remoteData.host || '127.0.0.1').trim().toLowerCase();
          const hasPublic = Boolean(remoteData.publicBaseUrl?.trim());
          const enabledCh = (remoteData.channels ?? []).filter((c) => c.enabled).length;
          const isLocalOnly = !hasPublic && (!h || h === '127.0.0.1' || h === 'localhost' || h === '::1');
          return isLocalOnly && enabledCh === 0;
        }
        return feedSummary.remote?.setupState !== 'ready';
      }
      if (modId === 'verify') {
        if (verifyData) {
          return (
            (verifyData.policy.commands ?? []).filter(
              (cmd) => cmd.enabled !== false && (cmd.executable ?? '').trim().length > 0,
            ).length === 0
          );
        }
        return (feedSummary.verify?.enabledCommandsCount ?? 0) === 0;
      }
      if (modId === 'spec') {
        if (specData) {
          return !specData.activeSpec && (specData.specs?.length ?? 0) === 0;
        }
        return !feedSummary.spec?.activeSpecId && (feedSummary.spec?.specsCount ?? 0) === 0;
      }
      if (modId === 'mem') {
        return (feedSummary.mem?.totalMemories ?? feedSummary.mem?.total ?? 0) === 0;
      }
      if (modId === 'radar') {
        if (radarData) {
          return typeof radarData.counts?.total === 'number' && radarData.counts.total === 0;
        }
        const observed =
          typeof feedSummary.radar?.observedSessionCount === 'number'
            ? feedSummary.radar.observedSessionCount
            : typeof feedSummary.radar?.total === 'number'
              ? feedSummary.radar.total
              : undefined;
        return observed === 0;
      }
      return false;
    })();

    const setupGuideBanner = (
      <div className="nov-drawer-guide" role="note">
        <span className="nov-drawer-guide-tag">
          {needsSetupGuide ? sh.justEnabledHint : sh.readyStatusHint}
        </span>
        <span className="nov-drawer-guide-text">{modText.setupHint}</span>
      </div>
    );

    if (drawerLoading && isConfigurable) {
      return (
        <div className="nov-drawer" aria-label={`${modText.name} ${sh.strategyTitle}`}>
          <div className="nov-drawer-head">
            <strong className="nov-drawer-title">
              {sh.strategyTitle} · {modText.shortLabel}
            </strong>
            <button
              type="button"
              className="nov-open-btn"
              onClick={() => onOpenModule(modId)}
            >
              {sh.openFullPanelBtn}
            </button>
          </div>
          {setupGuideBanner}
          <span className="nov-muted">{dict.common.loading}</span>
        </div>
      );
    }

    return (
      <div className="nov-drawer" aria-label={`${modText.name} ${sh.strategyTitle}`}>
        <div className="nov-drawer-head">
          <strong className="nov-drawer-title">
            {sh.strategyTitle} · {modText.shortLabel}
          </strong>
          <button
            type="button"
            className="nov-open-btn"
            onClick={() => onOpenModule(modId)}
          >
            {sh.openFullPanelBtn}
          </button>
        </div>

        {setupGuideBanner}

        {drawerError && <div className="nov-drawer-error">{drawerError}</div>}

        {modId === 'guard' && guardData && (
          <div className="nov-drawer-grid">
            <label className="nov-drawer-field">
              <span>{v08.guardPermissionModeLabel}</span>
              <select
                className="nov-p-select"
                aria-label={v08.guardPermissionModeLabel}
                value={guardData.policy.permissionMode ?? 'balanced-dev'}
                disabled={drawerSaving}
                onChange={(e) =>
                  void updateGuardPolicy({
                    permissionMode: e.target.value as GuardPermissionMode,
                  })
                }
              >
                <option value="readonly-audit">{v08.guardModes['readonly-audit']}</option>
                <option value="balanced-dev">{v08.guardModes['balanced-dev']}</option>
                <option value="strict-gate">{v08.guardModes['strict-gate']}</option>
              </select>
            </label>

            <label className="nov-drawer-field">
              <span>{sh.guardEnvKeysLabel}</span>
              <select
                className="nov-p-select"
                value={guardData.policy.protectEnvAndKeys}
                disabled={drawerSaving}
                onChange={(e) =>
                  void updateGuardPolicy({ protectEnvAndKeys: e.target.value as GuardDecision })
                }
              >
                <option value="deny">
                  {sh.guardDecisionDeny} — {dict.panels.guard.blocked}
                </option>
                <option value="ask">
                  {sh.guardDecisionAsk} — {dict.panels.guard.ask}
                </option>
                <option value="allow">
                  {sh.guardDecisionAllow} — {dict.panels.guard.safe}
                </option>
              </select>
            </label>

            <label className="nov-drawer-field">
              <span>{sh.guardSecretWriteLabel}</span>
              <select
                className="nov-p-select"
                value={guardData.policy.blockSecretWrites}
                disabled={drawerSaving}
                onChange={(e) =>
                  void updateGuardPolicy({ blockSecretWrites: e.target.value as GuardDecision })
                }
              >
                <option value="deny">
                  {sh.guardDecisionDeny} — {dict.panels.guard.blocked}
                </option>
                <option value="ask">
                  {sh.guardDecisionAsk} — {dict.panels.guard.ask}
                </option>
                <option value="allow">
                  {sh.guardDecisionAllow} — {dict.panels.guard.safe}
                </option>
              </select>
            </label>

            <label className="nov-drawer-field">
              <span>{sh.guardShellFirewallLabel}</span>
              <select
                className="nov-p-select"
                value={guardData.policy.blockDestructiveCommands}
                disabled={drawerSaving}
                onChange={(e) =>
                  void updateGuardPolicy({
                    blockDestructiveCommands: e.target.value as GuardDecision,
                  })
                }
              >
                <option value="deny">
                  {sh.guardDecisionDeny} — {dict.panels.guard.blocked}
                </option>
                <option value="ask">
                  {sh.guardDecisionAsk} — {dict.panels.guard.ask}
                </option>
                <option value="allow">
                  {sh.guardDecisionAllow} — {dict.panels.guard.safe}
                </option>
              </select>
            </label>

            <div className="nov-drawer-toggle-row">
              <span>{sh.guardAutoSnapshotLabel}</span>
              <button
                type="button"
                role="switch"
                aria-checked={guardData.policy.autoSnapshotBeforeEdit}
                className="nov-switch"
                disabled={drawerSaving}
                onClick={() =>
                  void updateGuardPolicy({
                    autoSnapshotBeforeEdit: !guardData.policy.autoSnapshotBeforeEdit,
                  })
                }
              >
                <span className="nov-switch-thumb" />
              </button>
            </div>
          </div>
        )}

        {modId === 'turbo' && turboData && (
          <div className="nov-drawer-stack">
            <div className="nov-card-tags">
              <span className={`nov-badge ${turboData.autoRtk ? 'is-accent' : 'is-offline'}`}>
                {turboData.autoRtk ? v08.turboAutoRtkOnBadge : v08.turboAutoRtkOffBadge}
              </span>
              <span className="nov-badge">
                {t(v08.turboHotspotsBadge, { n: turboData.hotspotsCount })}
              </span>
              {typeof (feedSummary.turbo?.totalSavedTokens ?? feedSummary.turbo?.savedTokens) ===
                'number' && (
                <span className="nov-badge is-accent">
                  ~{feedSummary.turbo?.totalSavedTokens ?? feedSummary.turbo?.savedTokens} tok
                </span>
              )}
            </div>

            <div className="nov-drawer-grid">
              <div className="nov-drawer-toggle-row">
                <span>{v08.turboAutoRtkLabel}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={turboData.autoRtk}
                  aria-label={v08.turboAutoRtkLabel}
                  className="nov-switch"
                  disabled={drawerSaving}
                  onClick={() =>
                    void updateTurboPrefs({ autoRtk: !turboData.autoRtk })
                  }
                >
                  <span className="nov-switch-thumb" />
                </button>
              </div>
            </div>

            {turboData.hotspots.length > 0 ? (
              <div className="nov-card-tags">
                {turboData.hotspots.slice(0, 3).map((item) => (
                  <span key={item.commandPrefix} className="nov-badge nov-mono">
                    {item.commandPrefix} ×{item.count}
                  </span>
                ))}
              </div>
            ) : (
              <div className="nov-muted">{v08.turboHotspotsEmpty}</div>
            )}

            <div className="nov-muted">{v08.turboSafetyHint}</div>
          </div>
        )}

        {modId === 'verify' && verifyData && (() => {
          const enabledCommandsCount = (verifyData.policy.commands ?? []).filter(
            (cmd) => cmd.enabled !== false && (cmd.executable ?? '').trim().length > 0,
          ).length;
          return (
            <div className="nov-drawer-stack">
              <div className="nov-card-tags">
                <span
                  className={`nov-badge ${enabledCommandsCount > 0 ? 'is-offline' : 'is-network'}`}
                >
                  {t(sh.verifyEnabledCountBadge, { n: enabledCommandsCount })}
                </span>
              </div>
              {enabledCommandsCount === 0 && (
                <div className="nov-setup-callout is-warn">
                  <div className="nov-setup-callout-text">{sh.verifyNeedsSetupHint}</div>
                  <div className="nov-setup-callout-actions">
                    <button
                      type="button"
                      className="nov-p-btn is-primary"
                      onClick={() => onOpenModule('verify')}
                    >
                      {sh.verifyOpenGuideBtn}
                    </button>
                  </div>
                </div>
              )}
              <div className="nov-drawer-grid">
                <div className="nov-drawer-toggle-row">
                  <span>{dict.panels.verify.enforceOnStop}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={verifyData.policy.enforceOnStop}
                    className="nov-switch"
                    disabled={drawerSaving}
                    onClick={() =>
                      void updateVerifyPolicy({ enforceOnStop: !verifyData.policy.enforceOnStop })
                    }
                  >
                    <span className="nov-switch-thumb" />
                  </button>
                </div>

                <div className="nov-drawer-toggle-row">
                  <span>{dict.panels.verify.autoRunOnStop}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={verifyData.policy.autoRunOnStop}
                    className="nov-switch"
                    disabled={drawerSaving}
                    onClick={() =>
                      void updateVerifyPolicy({ autoRunOnStop: !verifyData.policy.autoRunOnStop })
                    }
                  >
                    <span className="nov-switch-thumb" />
                  </button>
                </div>

                <div className="nov-drawer-toggle-row">
                  <span>{dict.panels.verify.blockEmptyWrites}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={verifyData.policy.blockEmptyWrites}
                    className="nov-switch"
                    disabled={drawerSaving}
                    onClick={() =>
                      void updateVerifyPolicy({
                        blockEmptyWrites: !verifyData.policy.blockEmptyWrites,
                      })
                    }
                  >
                    <span className="nov-switch-thumb" />
                  </button>
                </div>

                <label className="nov-drawer-field">
                  <span>{dict.panels.verify.maxBlocks} (1–10)</span>
                  <input
                    type="number"
                    className="nov-p-input"
                    min={1}
                    max={10}
                    value={verifyData.policy.maxConsecutiveBlocks}
                    disabled={drawerSaving}
                    onChange={(e) => {
                      const val = Math.max(1, Math.min(10, Math.floor(Number(e.target.value) || 1)));
                      void updateVerifyPolicy({ maxConsecutiveBlocks: val });
                    }}
                  />
                </label>
              </div>
            </div>
          );
        })()}

        {modId === 'spec' && specData && (
          <div className="nov-drawer-stack">
            {!specData.activeSpec ? (
              (specData.specs?.length ?? 0) === 0 ? (
                <div className="nov-setup-callout">
                  <div className="nov-setup-callout-text">{sh.specNeedsSetupHint}</div>
                  <div className="nov-setup-callout-actions">
                    <button
                      type="button"
                      className="nov-p-btn is-primary"
                      onClick={() => {
                        const text = dict.panels.spec.aiDraftPromptText;
                        const copyLegacy = (): boolean => {
                          try {
                            const textarea = document.createElement('textarea');
                            textarea.value = text;
                            textarea.style.position = 'fixed';
                            textarea.style.opacity = '0';
                            document.body.appendChild(textarea);
                            textarea.select();
                            const ok = document.execCommand('copy');
                            document.body.removeChild(textarea);
                            return ok;
                          } catch {
                            return false;
                          }
                        };
                        if (navigator.clipboard?.writeText) {
                          void navigator.clipboard
                            .writeText(text)
                            .then(() => onNotify?.(dict.common.toastPromptCopied))
                            .catch(() =>
                              onNotify?.(copyLegacy() ? dict.common.toastPromptCopied : text),
                            );
                        } else {
                          onNotify?.(copyLegacy() ? dict.common.toastPromptCopied : text);
                        }
                      }}
                    >
                      {sh.specCopyPromptBtn}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="nov-setup-callout">
                  <div className="nov-setup-callout-text">{dict.modules.spec.setupHint}</div>
                  <div className="nov-setup-callout-actions">
                    <button
                      type="button"
                      className="nov-p-btn is-primary"
                      onClick={() => onOpenModule('spec')}
                    >
                      {sh.openFullPanelBtn}
                    </button>
                  </div>
                </div>
              )
            ) : (
              <>
                <div className="nov-p-row">
                  <span className="nov-mono">{specData.activeSpec.title}</span>
                  <span
                    className={`nov-badge ${specData.writeLockActive ? 'is-network' : 'is-offline'}`}
                  >
                    {specData.writeLockActive
                      ? dict.panels.spec.writeLockOn
                      : dict.panels.spec.writeLockOff}
                  </span>
                </div>
                <div className="nov-drawer-grid">
                  <div className="nov-drawer-toggle-row">
                    <span>{dict.panels.spec.enforceLockLabel}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={specData.activeSpec.enforcePlanBeforeWrite}
                      className="nov-switch"
                      disabled={drawerSaving}
                      onClick={() =>
                        void updateSpecGuardrails({
                          enforcePlanBeforeWrite: !specData.activeSpec!.enforcePlanBeforeWrite,
                        })
                      }
                    >
                      <span className="nov-switch-thumb" />
                    </button>
                  </div>

                  <div className="nov-drawer-toggle-row">
                    <span>{dict.panels.spec.requireUiApprovalLabel}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={specData.activeSpec.requireUiApproval}
                      className="nov-switch"
                      disabled={drawerSaving}
                      onClick={() =>
                        void updateSpecGuardrails({
                          requireUiApproval: !specData.activeSpec!.requireUiApproval,
                        })
                      }
                    >
                      <span className="nov-switch-thumb" />
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {modId === 'radar' && radarData && (
          <div className="nov-drawer-stack">
            {typeof radarData.counts?.total === 'number' && radarData.counts.total === 0 && (
              <div className="nov-setup-callout">
                <div className="nov-setup-callout-text">{sh.radarZeroSessionsHint}</div>
                <div className="nov-setup-callout-actions">
                  <button
                    type="button"
                    className="nov-p-btn is-primary"
                    onClick={() => onOpenModule('radar')}
                  >
                    {sh.openFullPanelBtn}
                  </button>
                </div>
              </div>
            )}
            <div className="nov-drawer-grid">
              <div className="nov-drawer-toggle-row">
                <span>{dict.radar.soundChime}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={radarData.prefs.soundChime}
                  className="nov-switch"
                  disabled={drawerSaving}
                  onClick={() =>
                    void updateRadarPrefs({ soundChime: !radarData.prefs.soundChime })
                  }
                >
                  <span className="nov-switch-thumb" />
                </button>
              </div>

              <div className="nov-drawer-toggle-row">
                <span>{dict.radar.desktopNotify}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={radarData.prefs.desktopNotify}
                  className="nov-switch"
                  disabled={drawerSaving}
                  onClick={() =>
                    void updateRadarPrefs({ desktopNotify: !radarData.prefs.desktopNotify })
                  }
                >
                  <span className="nov-switch-thumb" />
                </button>
              </div>

              <label className="nov-drawer-field">
                <span>{dict.radar.stallThreshold} (1–120)</span>
                <input
                  type="number"
                  className="nov-p-input"
                  min={1}
                  max={120}
                  value={radarData.prefs.stallMinutes}
                  disabled={drawerSaving}
                  onChange={(e) => {
                    const val = Math.max(1, Math.min(120, Math.floor(Number(e.target.value) || 5)));
                    void updateRadarPrefs({ stallMinutes: val });
                  }}
                />
              </label>
            </div>
          </div>
        )}

        {modId === 'remote' &&
          remoteData &&
          (() => {
            const remoteHost = (remoteData.host || '127.0.0.1').trim().toLowerCase();
            const hasPublicUrl = Boolean(remoteData.publicBaseUrl?.trim());
            const remoteMode: 'local' | 'lan' | 'public' = hasPublicUrl
              ? 'public'
              : !remoteHost ||
                  remoteHost === '127.0.0.1' ||
                  remoteHost === 'localhost' ||
                  remoteHost === '::1'
                ? 'local'
                : 'lan';
            const remoteModeBadge =
              remoteMode === 'public'
                ? sh.remoteModePublicBadge
                : remoteMode === 'lan'
                  ? sh.remoteModeLanBadge
                  : sh.remoteModeLocalBadge;
            const enabledChannels = (remoteData.channels ?? []).filter((c) => c.enabled).length;
            const needsInitialSetup = remoteMode === 'local' && enabledChannels === 0;

            return (
              <div className="nov-drawer-stack">
                <div className="nov-card-tags">
                  <span className={`nov-badge ${remoteData.running ? 'is-network' : 'is-offline'}`}>
                    {remoteData.running ? dict.statusGatewayRunning : dict.common.disabled}
                  </span>
                  <span
                    className={`nov-badge ${
                      remoteMode === 'public'
                        ? 'is-network'
                        : remoteMode === 'lan'
                          ? 'is-accent'
                          : ''
                    }`}
                  >
                    {remoteModeBadge}
                  </span>
                  <span className="nov-badge">
                    {remoteData.host || '127.0.0.1'}:{remoteData.port ?? 0}
                  </span>
                  <span className="nov-badge">
                    PWA: {remoteData.status?.connectedClients ?? 0}
                  </span>
                  <span className="nov-badge">IM: {enabledChannels}</span>
                </div>

                {needsInitialSetup && (
                  <div className="nov-remote-setup-callout" role="status">
                    <span className="nov-remote-setup-text">{sh.remoteNeedsSetupHint}</span>
                    <button
                      type="button"
                      className="nov-p-btn is-primary"
                      onClick={() => onOpenModule('remote')}
                    >
                      {sh.remoteOpenGuideBtn}
                    </button>
                  </div>
                )}

                <div className="nov-drawer-grid">
                  <div className="nov-drawer-toggle-row">
                    <span>{sh.remoteApprovalGateLabel}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(remoteData.status?.remoteApprovalEnabled)}
                      className="nov-switch"
                      disabled={drawerSaving}
                      onClick={() =>
                        void updateRemoteSettings({
                          remoteApprovalEnabled: !remoteData.status?.remoteApprovalEnabled,
                        })
                      }
                    >
                      <span className="nov-switch-thumb" />
                    </button>
                  </div>

                  <div className="nov-drawer-toggle-row">
                    <span>{sh.remoteStopAlertsLabel}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(remoteData.status?.notifyOnStop)}
                      className="nov-switch"
                      disabled={drawerSaving}
                      onClick={() =>
                        void updateRemoteSettings({
                          notifyOnStop: !remoteData.status?.notifyOnStop,
                        })
                      }
                    >
                      <span className="nov-switch-thumb" />
                    </button>
                  </div>

                  <div className="nov-drawer-field">
                    <span>{sh.remoteGatewayPortLabel} (0–65535)</span>
                    <div className="nov-inline-input-row">
                      <input
                        type="number"
                        className="nov-p-input"
                        min={0}
                        max={65535}
                        value={remotePortDraft}
                        disabled={drawerSaving}
                        onChange={(e) => setRemotePortDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="nov-p-btn"
                        disabled={drawerSaving}
                        onClick={() => {
                          const parsed = Number(remotePortDraft);
                          if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
                            void updateRemoteSettings({ port: parsed });
                          }
                        }}
                      >
                        {dict.common.save}
                      </button>
                    </div>
                  </div>
                </div>
                <div className="nov-muted">{dict.panels.remote.liveStreamHint}</div>
              </div>
            );
          })()}

        {!CONFIGURABLE_STRATEGY_MODULES.has(modId) && (
          <div className="nov-drawer-stack">
            <p className="nov-drawer-desc">{modText.description}</p>
            <div className="nov-card-tags">
              <span className="nov-badge is-offline">{dict.badgeOffline}</span>
              <span className="nov-badge">
                {t(dict.badgeToolsCount, { n: meta.modelToolNames.length })}
              </span>
              <span className="nov-badge">
                {meta.hooks.length > 0
                  ? t(dict.badgeHooks, { hooks: meta.hooks.join(', ') })
                  : dict.badgeNoHooks}
              </span>
              {modId === 'mem' &&
                typeof (feedSummary.mem?.totalMemories ?? feedSummary.mem?.total) === 'number' && (
                  <span className="nov-badge is-accent">
                    {feedSummary.mem?.totalMemories ?? feedSummary.mem?.total} ·{' '}
                    {dict.hub.staleMemBadge}:{' '}
                    {feedSummary.mem?.staleCount ??
                      feedSummary.mem?.stale ??
                      feedSummary.mem?.drifted ??
                      0}
                  </span>
                )}
              {modId === 'xray' &&
                typeof (feedSummary.xray?.peakContextTokens ?? feedSummary.xray?.totalTokens) ===
                  'number' && (
                  <span className="nov-badge is-accent">
                    {feedSummary.xray?.peakContextTokens ?? feedSummary.xray?.totalTokens} tok
                    {typeof feedSummary.xray?.estimatedCostUsd === 'number' &&
                    feedSummary.xray.estimatedCostUsd > 0
                      ? ` · $${feedSummary.xray.estimatedCostUsd.toFixed(2)}`
                      : ''}
                  </span>
                )}
            </div>
            {modId === 'mem' &&
              (feedSummary.mem?.totalMemories ?? feedSummary.mem?.total ?? 0) === 0 && (
                <div className="nov-setup-callout">
                  <div className="nov-setup-callout-text">{sh.memNeedsSetupHint}</div>
                </div>
              )}
            {modId === 'worktree' && (
              <div className="nov-setup-callout">
                <div className="nov-setup-callout-text">{sh.worktreeDrawerHint}</div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="nov-settings-page">
      {/* S1: Global Mode, Live Search, Presets & Tool Budget */}
      <section className="nov-p-card nov-settings-s1" aria-label={sh.title}>
        <div className="nov-p-row">
          <div>
            <h2 className="nov-hero-title">{sh.title}</h2>
            <p className="nov-hero-sub">{sh.subtitle}</p>
          </div>
        </div>

        {/* Live Search across S1-S4 */}
        <div className="nov-search-wrap">
          <input
            type="search"
            className="nov-p-input"
            aria-label={sh.searchPlaceholder}
            placeholder={sh.searchPlaceholder}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="nov-p-btn"
              onClick={() => setSearchQuery('')}
            >
              {sh.searchClear}
            </button>
          )}
        </div>

        {/* 5 Presets */}
        <div className="nov-presets-bar" aria-label={dict.presetsLabel}>
          <span className="nov-presets-label">{dict.presetsLabel}</span>
          {PRESET_IDS.map((pid) => {
            const def = dict.presets[pid];
            const active = snapshot.config.preset === pid;
            return (
              <button
                key={pid}
                type="button"
                className={`nov-preset-btn ${active ? 'is-active' : ''}`}
                title={def.description}
                disabled={busyKey !== null}
                onClick={() => void onApplyPreset(pid)}
              >
                {def.label}
              </button>
            );
          })}
          {snapshot.config.preset === 'custom' && (
            <span className="nov-badge">{dict.customSelection}</span>
          )}
        </div>

        {/* MCP Tool Slot Budget Progress Bar */}
        <div className="nov-budget-block">
          <div className="nov-p-row">
            <span className="nov-budget-label">
              {dict.nav.toolBudgetLabel}:{' '}
              <strong>
                {exposedTools} / {budgetLimit}
              </strong>{' '}
              ({snapshot.enabledCount}/{snapshot.totalModules || MODULE_IDS.length}{' '}
              {dict.metricModules})
            </span>
            <span className={`nov-badge ${budgetTone === 'is-safe' ? 'is-offline' : budgetTone === 'is-warn' ? 'is-network' : 'is-danger'}`}>
              {budgetPercent}%
            </span>
          </div>
          <div
            className="nov-budget-meter"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={budgetLimit}
            aria-valuenow={exposedTools}
            aria-label={dict.nav.toolBudgetLabel}
          >
            <div
              className={`nov-budget-fill ${budgetTone}`}
              style={{ width: `${budgetPercent}%` }}
            />
          </div>
        </div>

        {/* Language & Startup View Row */}
        <div className="nov-s1-controls">
          <label className="nov-s1-control-group">
            <span className="nov-s1-label">{dict.langToggleTitle}</span>
            <select
              className="nov-p-select"
              aria-label={dict.langToggleTitle}
              value={prefLocale}
              disabled={busyKey === 'locale'}
              onChange={(e) => void onChangeLocale(e.target.value as NovLocale)}
            >
              <option value="auto">{dict.langAutoOption}</option>
              {UI_LOCALE_IDS.map((loc) => (
                <option key={loc} value={loc}>
                  {LOCALE_NATIVE_LABELS[loc]}
                </option>
              ))}
            </select>
          </label>

          <div className="nov-s1-control-group">
            <span className="nov-s1-label">{sh.startupViewLabel}</span>
            <div className="nov-segmented" role="group" aria-label={sh.startupViewLabel}>
              <button
                type="button"
                className={`nov-seg-btn ${currentStartupView === 'hub' ? 'is-active' : ''}`}
                disabled={busyKey === 'startupView'}
                onClick={() => void onChangeStartupView('hub')}
              >
                {sh.startupHub}
              </button>
              <button
                type="button"
                className={`nov-seg-btn ${currentStartupView === 'last' ? 'is-active' : ''}`}
                disabled={busyKey === 'startupView'}
                onClick={() => void onChangeStartupView('last')}
              >
                {sh.startupLast}
              </button>
            </div>
          </div>
        </div>
      </section>

      {noSearchHits && (
        <div className="nov-p-card">
          <div className="nov-muted">{sh.searchNoHits}</div>
        </div>
      )}

      {/* S2 & S3: 4 Domain Groups — Sole Module Switch Source + On-Demand Strategy Drawer */}
      {filteredDomains.map(({ domainId, modules }) => {
        const domainText = dict.domains[domainId];
        const enabledInDomain = modules.filter((id) => snapshot.config.modules[id]).length;
        return (
          <section
            key={domainId}
            className="nov-domain-group"
            aria-label={domainText.label}
          >
            <div className="nov-category-heading">
              <div className="nov-domain-title-row">
                <h3>{domainText.label}</h3>
                <span className="nov-badge is-accent">{domainText.tierLabel}</span>
                <span className="nov-badge">
                  {enabledInDomain}/{modules.length}
                </span>
              </div>
              <span>{domainText.description}</span>
            </div>

            <div className="nov-module-rows">
              {modules.map((modId) => {
                const meta = MODULE_CATALOG[modId];
                const text = dict.modules[modId];
                const enabled = Boolean(snapshot.config.modules[modId]);
                const isBusy = busyKey === modId || busyKey === 'preset';
                const isExpanded = enabled && expandedModuleId === modId;
                const tierBadgeClass =
                  meta.isolationTier === 'offline' ? 'is-offline' : 'is-network';
                const tierBadgeText =
                  meta.isolationTier === 'offline' ? dict.badgeOffline : dict.badgeOptInNet;

                return (
                  <article
                    key={modId}
                    className={`nov-module-row-card ${enabled ? 'is-enabled' : 'is-disabled'}`}
                  >
                    <div className="nov-module-row-main">
                      <div className="nov-module-row-info">
                        <div className="nov-module-row-title-line">
                          <strong className="nov-module-row-name">{text.name}</strong>
                          <span className={`nov-badge ${tierBadgeClass}`}>{tierBadgeText}</span>
                          <span className="nov-badge">
                            {t(dict.badgeToolsCount, { n: meta.modelToolNames.length })}
                          </span>
                        </div>
                        <p className="nov-module-row-tagline">{text.tagline}</p>
                      </div>

                      <div className="nov-module-row-actions">
                        {/* Strictly on-demand: only show Configure trigger when module is ON */}
                        {enabled && (
                          <button
                            type="button"
                            className={`nov-open-btn ${isExpanded ? 'is-active' : ''}`}
                            aria-expanded={isExpanded}
                            onClick={() => handleToggleDrawer(modId)}
                          >
                            {isExpanded ? sh.collapseBtn : sh.configureBtn}
                          </button>
                        )}
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          aria-label={t(sh.toggleModuleAria, { name: text.name })}
                          className="nov-switch"
                          disabled={isBusy}
                          onClick={() => void handleSwitchToggle(modId, !enabled)}
                        >
                          <span className="nov-switch-thumb" />
                        </button>
                      </div>
                    </div>

                    {/* S3: Lazy-loaded strategy drawer rendered only for the active expanded ON module */}
                    {isExpanded && renderStrategyDrawer(modId)}
                  </article>
                );
              })}
            </div>
          </section>
        );
      })}

      {/* S4: Advanced & Team Governance (collapsed by default via <details>) */}
      {advancedMatchesQuery && (
        <details
          className="nov-advanced-details"
          open={Boolean(normalizedQuery) && advancedMatchesQuery}
        >
          <summary className="nov-advanced-summary">
            <div>
              <strong>{sh.advancedTitle}</strong>
              <div className="nov-muted">{sh.advancedSub}</div>
            </div>
          </summary>

          <div className="nov-advanced-body">
            {/* Export / Import Sanitized JSON */}
            <div className="nov-p-item">
              <div className="nov-p-row">
                <strong>
                  {sh.exportBtn} / {sh.importBtn}
                </strong>
                <div className="nov-inline-input-row">
                  <button
                    type="button"
                    className="nov-p-btn"
                    disabled={govBusy}
                    onClick={() => void handleExportConfig()}
                  >
                    {sh.exportBtn}
                  </button>
                  {exportedPayload && (
                    <button
                      type="button"
                      className="nov-p-btn"
                      onClick={() => void handleCopyExport()}
                    >
                      {exportCopied ? dict.common.copied : dict.common.copy}
                    </button>
                  )}
                </div>
              </div>
              <div className="nov-muted">{sh.safetyNotice}</div>

              {exportedPayload && (
                <pre className="nov-p-pre">
                  {JSON.stringify(exportedPayload, null, 2)}
                </pre>
              )}

              <textarea
                className="nov-p-textarea"
                rows={4}
                placeholder={sh.importPlaceholder}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
              />
              <div className="nov-p-row">
                <button
                  type="button"
                  className="nov-p-btn is-primary"
                  disabled={govBusy || !importText.trim()}
                  onClick={() => void handleImportConfig()}
                >
                  {sh.importApplyBtn}
                </button>
                {importSuccessMsg && (
                  <span className="nov-badge is-offline">{importSuccessMsg}</span>
                )}
                {importError && <span className="nov-badge is-danger">{importError}</span>}
              </div>

              {importWarnings.length > 0 && (
                <ul className="nov-warning-list">
                  {importWarnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}
            </div>

            {/* Team Preset Status (.agy-nov.json) */}
            <div className="nov-p-item">
              <div className="nov-p-row">
                <strong>{sh.teamPresetSection}</strong>
                {teamPreset?.found ? (
                  <span className={`nov-badge ${teamPreset.valid ? 'is-offline' : 'is-danger'}`}>
                    {teamPreset.valid ? dict.ops.teamPresetValid : dict.common.invalid}
                    {teamPreset.preset ? ` · ${teamPreset.preset}` : ''}
                  </span>
                ) : (
                  <span className="nov-badge">{dict.ops.teamPresetMissing}</span>
                )}
              </div>
              {teamPreset?.warnings && teamPreset.warnings.length > 0 && (
                <ul className="nov-warning-list">
                  {teamPreset.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}
            </div>

            {/* Tool-Slot Idle Advisor (Read-only budget & idle module audit) */}
            <div className="nov-p-item" aria-label={v10.title}>
              <div className="nov-p-row">
                <strong>{v10.title}</strong>
                <div className="nov-card-tags">
                  <span
                    className={`nov-badge ${budgetTone === 'is-safe' ? 'is-offline' : budgetTone === 'is-warn' ? 'is-network' : 'is-danger'}`}
                  >
                    {t(v10.slotsUsageBadge, { used: exposedTools, limit: budgetLimit })}
                  </span>
                  {reclaimableTools > 0 && (
                    <>
                      <span className="nov-badge is-accent">
                        {t(v10.reclaimBadge, { n: reclaimableTools })}
                      </span>
                      <span className="nov-badge">
                        {t(v10.projectedBadge, { next: projectedTools, limit: budgetLimit })}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div className="nov-muted">{v10.subtitle}</div>
              {idleCandidates.length === 0 ? (
                <div className="nov-card-tags">
                  <span className="nov-badge is-offline">{v10.allLean}</span>
                </div>
              ) : (
                <div className="nov-p-list">
                  {idleCandidates.map((item) => {
                    const modText = dict.modules[item.moduleId];
                    const isItemBusy = busyKey === item.moduleId || busyKey === 'preset';
                    return (
                      <div key={item.moduleId} className="nov-p-row">
                        <div>
                          <div className="nov-card-tags">
                            <strong>{modText.name}</strong>
                            <span className="nov-badge">
                              {t(dict.badgeToolsCount, { n: item.toolCount })}
                            </span>
                          </div>
                          <div className="nov-muted">{v10.reasons[item.reasonKey]}</div>
                        </div>
                        <button
                          type="button"
                          className="nov-p-btn"
                          aria-label={`${v10.disableBtn} ${modText.name}`}
                          disabled={isItemBusy || busyKey !== null}
                          onClick={() => void handleSwitchToggle(item.moduleId, false)}
                        >
                          {v10.disableBtn}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Dual-Star Feed Snapshot Contract & Slot Hint */}
            <div className="nov-p-item">
              <div className="nov-p-row">
                <strong>{sh.dualStarSection}</strong>
                <span className={`nov-badge ${feedSynced ? 'is-offline' : ''}`}>
                  {feedSynced ? sh.feedReady : sh.feedMissing}
                </span>
              </div>
              <div className="nov-mono nov-path-line">{feedPath}</div>
              <div className="nov-muted">{sh.idleSlotHint}</div>
            </div>

            {/* Inline Two-Step Reset Confirmation (zero window.confirm / window.alert) */}
            <div className="nov-p-item">
              <div className="nov-p-row">
                <strong>{sh.resetBtn}</strong>
                {!confirmingReset ? (
                  <button
                    type="button"
                    className="nov-p-btn is-danger"
                    disabled={govBusy}
                    onClick={() => setConfirmingReset(true)}
                  >
                    {sh.resetBtn}
                  </button>
                ) : (
                  <div className="nov-confirm-inline">
                    <button
                      type="button"
                      className="nov-p-btn is-danger"
                      disabled={govBusy}
                      onClick={() => void handleConfirmReset()}
                    >
                      {sh.resetConfirmBtn}
                    </button>
                    <button
                      type="button"
                      className="nov-p-btn"
                      disabled={govBusy}
                      onClick={() => setConfirmingReset(false)}
                    >
                      {sh.resetCancelBtn}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </details>
      )}
    </div>
  );
};
