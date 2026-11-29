import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MODULE_IDS, type ModuleId, type NovConfig } from '../src/core/catalog.js';
import { applyPresetConfig, getModuleDataDir, setModuleEnabled } from '../src/core/config.js';
import { buildFeedSnapshot, FEED_SNAPSHOT_VERSION, MAX_FEED_SNAPSHOT_BYTES } from '../src/core/feed.js';
import { createNovServer } from '../src/server/index.js';
import { DICTIONARIES, EN_DICT, UI_LOCALE_IDS } from '../ui/src/i18n/index.js';
import { resolveSpecStarterAction } from '../ui/src/modules/spec/SpecCreateModal.js';
import { mergeDetectedVerifyCommands } from '../ui/src/modules/verify/VerifyPanel.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function collectLeafValues(obj: unknown): string[] {
  const values: string[] = [];
  if (!obj || typeof obj !== 'object') return values;
  for (const val of Object.values(obj as Record<string, unknown>)) {
    if (typeof val === 'string') {
      values.push(val);
    } else if (val && typeof val === 'object') {
      values.push(...collectLeafValues(val));
    }
  }
  return values;
}

describe('v1.3.2 Feed Snapshot setupState Contract Across All 13 Modules', () => {
  it('stays zero-write on missing dataDir and emits off/needs_setup/ready setupState accurately', async () => {
    await withTempDir('agy-nov-v132-feed-', async (tmpDir) => {
      const missingDir = path.join(tmpDir, 'nonexistent-data');
      const allOffModules = Object.fromEntries(MODULE_IDS.map((m) => [m, false])) as Record<ModuleId, boolean>;
      const allOffCfg: NovConfig = {
        schemaVersion: 1,
        preset: 'custom',
        modules: allOffModules,
        defaultTab: 'review',
        startupView: 'hub',
        locale: 'en',
        updatedAt: new Date().toISOString(),
      };
      const snapMissing = buildFeedSnapshot(missingDir, allOffCfg);

      assert.equal(fs.existsSync(missingDir), false, 'buildFeedSnapshot must never create missing dataDir');
      assert.equal(snapMissing.schemaVersion, 1);
      assert.equal(snapMissing.version, FEED_SNAPSHOT_VERSION);
      for (const modId of MODULE_IDS) {
        const entry = snapMissing.summary[modId];
        assert.ok(entry, `summary.${modId} must exist`);
        assert.equal(entry.enabled, false);
        assert.equal(entry.setupState, 'off');
      }

      const fullMissingCfg: NovConfig = {
        ...allOffCfg,
        preset: 'full',
        modules: Object.fromEntries(MODULE_IDS.map((m) => [m, true])) as Record<ModuleId, boolean>,
      };
      const snapFullMissing = buildFeedSnapshot(missingDir, fullMissingCfg);
      assert.equal(fs.existsSync(missingDir), false, 'buildFeedSnapshot must stay zero-write even when all modules are enabled');
      assert.equal(snapFullMissing.summary.verify.setupState, 'needs_setup');
      assert.equal(snapFullMissing.summary.spec.setupState, 'needs_setup');
      assert.equal(snapFullMissing.summary.mem.setupState, 'needs_setup');
      assert.equal(snapFullMissing.summary.remote.setupState, 'off', 'remote stays off when gateway process is not running');
      assert.equal(
        buildFeedSnapshot(missingDir, fullMissingCfg, { remoteRunning: true }).summary.remote.setupState,
        'needs_setup',
      );
      assert.equal(fs.existsSync(missingDir), false);
      assert.equal(snapFullMissing.summary.worktree.setupState, 'ready');
      assert.equal(snapFullMissing.summary.turbo.autoRtk, false);

      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const fullCfg = applyPresetConfig(dataDir, 'full');

      // Write an empty/disabled Verify policy + turbo prefs while verifying setup states
      const verifyDir = getModuleDataDir(dataDir, 'verify');
      fs.mkdirSync(verifyDir, { recursive: true });
      fs.writeFileSync(
        path.join(verifyDir, 'state.json'),
        JSON.stringify({
          policy: {
            enforceOnStop: true,
            autoRunOnStop: true,
            blockEmptyWrites: false,
            maxConsecutiveBlocks: 3,
            commands: [
              { id: 'typecheck', label: 'Typecheck', executable: 'npm', args: ['run', 'typecheck'], enabled: false },
            ],
          },
          evidence: [],
        }),
        'utf8',
      );

      const turboDir = getModuleDataDir(dataDir, 'turbo');
      fs.mkdirSync(turboDir, { recursive: true });
      fs.writeFileSync(path.join(turboDir, 'prefs.json'), JSON.stringify({ autoRtk: true }), 'utf8');

      // Seed a secret-like string into remote config to verify read-only summary never echoes credentials
      const remoteDir = getModuleDataDir(dataDir, 'remote');
      fs.mkdirSync(remoteDir, { recursive: true });
      fs.writeFileSync(
        path.join(remoteDir, 'config.json'),
        JSON.stringify({
          host: '127.0.0.1',
          port: 4391,
          botToken: '123456:ULTRA_SECRET_DO_NOT_LEAK',
          channels: [],
        }),
        'utf8',
      );

      const snapInitial = buildFeedSnapshot(dataDir, fullCfg, { remoteRunning: true });
      assert.equal(snapInitial.summary.verify.enabledCommandsCount, 0);
      assert.equal(snapInitial.summary.verify.setupState, 'needs_setup');
      assert.equal(snapInitial.summary.spec.specsCount, 0);
      assert.equal(snapInitial.summary.spec.setupState, 'needs_setup');
      assert.equal(snapInitial.summary.mem.totalMemories, 0);
      assert.equal(snapInitial.summary.mem.setupState, 'needs_setup');
      assert.equal(snapInitial.summary.remote.setupState, 'needs_setup');

      assert.equal(snapInitial.summary.turbo.autoRtk, true);
      assert.equal(snapInitial.summary.turbo.setupState, 'ready');
      for (const readyMod of ['guard', 'xray', 'radar', 'review', 'worktree', 'studio', 'canvas', 'ops'] as const) {
        assert.equal(snapInitial.summary[readyMod].enabled, true);
        assert.equal(snapInitial.summary[readyMod].setupState, 'ready');
      }

      const serializedInitial = JSON.stringify(snapInitial);
      assert.ok(
        Buffer.byteLength(serializedInitial, 'utf8') <= MAX_FEED_SNAPSHOT_BYTES,
        'feed-snapshot.json must stay strictly within 64 KiB cap',
      );
      assert.equal(
        serializedInitial.includes('ULTRA_SECRET_DO_NOT_LEAK'),
        false,
        'feed-snapshot.json must never leak secrets',
      );

      // Now populate active Verify command, Spec document, and Memory item -> transition to 'ready'
      fs.writeFileSync(
        path.join(verifyDir, 'state.json'),
        JSON.stringify({
          policy: {
            enforceOnStop: true,
            autoRunOnStop: true,
            blockEmptyWrites: false,
            maxConsecutiveBlocks: 3,
            commands: [
              { id: 'typecheck', label: 'Typecheck', executable: 'npm', args: ['run', 'typecheck'], enabled: true },
            ],
          },
          evidence: [],
        }),
        'utf8',
      );

      const specDir = getModuleDataDir(dataDir, 'spec');
      fs.mkdirSync(specDir, { recursive: true });
      fs.writeFileSync(
        path.join(specDir, 'state.json'),
        JSON.stringify({
          activeSpecId: 'spec-1',
          specs: [{ id: 'spec-1', title: 'Setup plan', status: 'draft', enforcePlanBeforeWrite: true, tasks: [] }],
        }),
        'utf8',
      );

      const memDir = getModuleDataDir(dataDir, 'mem');
      fs.mkdirSync(memDir, { recursive: true });
      fs.writeFileSync(
        path.join(memDir, 'memories.json'),
        JSON.stringify({
          memories: [{ id: 'mem-1', kind: 'convention', title: 'Rule 1', stale: false }],
        }),
        'utf8',
      );

      const snapReady = buildFeedSnapshot(dataDir, fullCfg, { remoteRunning: true });
      assert.equal(snapReady.summary.verify.enabledCommandsCount, 1);
      assert.equal(snapReady.summary.verify.setupState, 'ready');
      assert.equal(snapReady.summary.spec.specsCount, 1);
      assert.equal(snapReady.summary.spec.setupState, 'ready');
      assert.equal(snapReady.summary.mem.totalMemories, 1);
      assert.equal(snapReady.summary.mem.setupState, 'ready');

      // Disabling turbo restores zero-IO off state immediately
      const turboOffCfg = setModuleEnabled(dataDir, 'turbo', false);
      const snapTurboOff = buildFeedSnapshot(dataDir, turboOffCfg, { remoteRunning: true });
      assert.equal(snapTurboOff.summary.turbo.enabled, false);
      assert.equal(snapTurboOff.summary.turbo.autoRtk, false);
      assert.equal(snapTurboOff.summary.turbo.setupState, 'off');
    });
  });

  it('exposes accurate setupState and auto-detect verify tool over live MCP connection', async () => {
    await withTempDir('agy-nov-v132-mcp-', async (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      const ws = path.join(tmpDir, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(
        path.join(ws, 'package.json'),
        JSON.stringify({ name: 'sample-ws', scripts: { typecheck: 'tsc --noEmit', test: 'node --test' } }),
        'utf8',
      );

      const nov = createNovServer({ dataDir, workspaceRoot: ws, demoMode: false, configPollMs: 0 });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: 'v132-test', version: '1.3.2' },
        {
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            },
          } as Record<string, unknown>,
        },
      );

      await nov.server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        await client.callTool({
          name: 'nov_app_apply_preset',
          arguments: { preset: 'local-all' },
        });
        const hubRes = await client.callTool({
          name: 'nov_app_get_hub_state',
          arguments: {},
        });
        const sc = (hubRes as { structuredContent?: { feed?: { summary?: Record<string, { setupState?: string }> } } }).structuredContent;
        const summary = sc?.feed?.summary;
        assert.ok(summary, 'hub state must return feed summary');
        assert.equal(summary.verify?.setupState, 'needs_setup');
        assert.equal(summary.spec?.setupState, 'needs_setup');
        assert.equal(summary.mem?.setupState, 'needs_setup');
        assert.equal(summary.worktree?.setupState, 'ready');
        assert.equal(summary.remote?.setupState, 'off');

        const detectRes = await client.callTool({
          name: 'app_verify_detect_commands',
          arguments: {},
        });
        const detectSc = (detectRes as { structuredContent?: { detectedStacks?: string[]; recommendations?: unknown[] } }).structuredContent;
        assert.ok(Array.isArray(detectSc?.detectedStacks) && detectSc.detectedStacks.length > 0);
        assert.ok(Array.isArray(detectSc?.recommendations) && detectSc.recommendations.length > 0);
      } finally {
        await nov.dispose();
        await client.close().catch(() => undefined);
      }
    });
  });
});

describe('v1.3.2 Module Onboarding UI, Localized Worktree Labels & Plain Copy Guards', () => {
  it('wires 3-step guides across verify, spec, worktree, mem, studio, settings, and hub without leftover hardcoded English', () => {
    const readUi = (relPath: string): string => fs.readFileSync(path.join(REPO_ROOT, 'ui', 'src', relPath), 'utf8');

    const verifySrc = readUi('modules/verify/VerifyPanel.tsx');
    assert.ok(verifySrc.includes('handleDetectAndEnableAll'), 'VerifyPanel must include one-click detect & enable');
    assert.ok(verifySrc.includes('draftRef.current'), 'VerifyPanel async detect must read latest draftRef');
    assert.ok(verifySrc.includes('vDict.guideTitle') && verifySrc.includes('vDict.commandsEmptyHint'));

    const specDagSrc = readUi('modules/spec/SpecTaskDagView.tsx');
    const specCreateSrc = readUi('modules/spec/SpecCreateModal.tsx');
    assert.ok(specDagSrc.includes('sDict.guideTitle') && specDagSrc.includes('onAskAiDraft'));
    assert.ok(specCreateSrc.includes('sDict.starterFeatureBtn') && specCreateSrc.includes('sDict.starterChangeBtn'));

    const worktreeSrc = readUi('modules/worktree/WorktreePanel.tsx');
    assert.ok(worktreeSrc.includes('wDict.guideTitle') && worktreeSrc.includes('wDict.applyIncludeLabel'));
    const bannedWorktreeHardcoded = [
      'Apply <code>.worktreeinclude</code> whitelist',
      'Blocked (secret policy):',
      'Skipped (invalid):',
      'sensitive blocked',
      'invalid skipped',
      '.worktreeinclude: copied',
    ];
    for (const s of bannedWorktreeHardcoded) {
      assert.equal(worktreeSrc.includes(s), false, `WorktreePanel must localize string: ${s}`);
    }

    const memSrc = readUi('modules/mem/MemPanel.tsx');
    assert.ok(memSrc.includes('memDict.guideTitle') && memSrc.includes('memDict.starterRuleBtn'));

    const studioSrc = readUi('modules/studio/StudioPanel.tsx');
    assert.ok(
      studioSrc.includes('sDict.emptySourcesHint') &&
        studioSrc.includes('sDict.switchToHttpBtn') &&
        studioSrc.includes('sDict.dataIdleHint') &&
        studioSrc.includes('sDict.docsIdleHint') &&
        studioSrc.includes('sDict.httpIdleHint'),
    );

    const settingsSrc = readUi('panels/SettingsHub.tsx');
    assert.ok(
      settingsSrc.includes('sh.verifyNeedsSetupHint') &&
        settingsSrc.includes('sh.specNeedsSetupHint') &&
        settingsSrc.includes('sh.memNeedsSetupHint') &&
        settingsSrc.includes('sh.worktreeDrawerHint'),
    );

    const hubSrc = readUi('panels/HubPanel.tsx');
    assert.ok(
      hubSrc.includes('dict.hub.verifyNeedsSetup') &&
        hubSrc.includes('dict.hub.specNeedsSetup') &&
        hubSrc.includes('dict.hub.memNeedsSetup'),
    );
  });

  it('keeps customized same-ID Verify commands disabled when signatures differ and allocates unique IDs', () => {
    const emptyRes = mergeDetectedVerifyCommands(
      [
        { id: 'typecheck', label: 'Typecheck', executable: 'npm', argsText: 'run typecheck', enabled: false },
      ],
      [],
    );
    assert.equal(emptyRes.activatedExisting, 0);
    assert.equal(emptyRes.newlyAdded, 0);
    assert.equal(emptyRes.mergedCommands[0].enabled, false);

    const customSameIdRes = mergeDetectedVerifyCommands(
      [
        { id: 'typecheck', label: 'Custom TC', executable: 'npm', argsText: 'run typecheck -- --watch', enabled: false },
        { id: 'test', label: 'Test', executable: 'npm', argsText: 'test', enabled: false },
      ],
      [
        { id: 'typecheck', label: 'Typecheck', executable: 'npm', args: ['run', 'typecheck'], timeoutMs: 30_000, reason: 'package.json script' },
        { id: 'test', label: 'Test', executable: 'npm', args: ['test'], timeoutMs: 60_000, reason: 'package.json script' },
      ],
    );
    assert.equal(customSameIdRes.activatedExisting, 1, 'exact signature match enables disabled command');
    assert.equal(customSameIdRes.newlyAdded, 1, 'same-ID different-signature rec adds unique entry');
    const originalCustom = customSameIdRes.mergedCommands.find((c) => c.id === 'typecheck');
    assert.equal(originalCustom?.enabled, false, 'customized same-ID entry must stay disabled');
    assert.equal(originalCustom?.argsText, 'run typecheck -- --watch');
    const addedDetected = customSameIdRes.mergedCommands.find((c) => c.argsText === 'run typecheck');
    assert.ok(addedDetected && addedDetected.id !== 'typecheck', 'newly added rec receives non-colliding ID');
    assert.equal(addedDetected?.enabled, true);
  });

  it('requires two-step confirmation before replacing non-empty Spec drafts via starter templates', () => {
    const emptyClick = resolveSpecStarterAction(false, null, 'feature');
    assert.deepEqual(emptyClick, { nextPending: null, shouldApply: true });

    const firstClick = resolveSpecStarterAction(true, null, 'feature');
    assert.deepEqual(firstClick, { nextPending: 'feature', shouldApply: false });

    const switchClick = resolveSpecStarterAction(true, 'feature', 'change');
    assert.deepEqual(switchClick, { nextPending: 'change', shouldApply: false });

    const confirmClick = resolveSpecStarterAction(true, 'change', 'change');
    assert.deepEqual(confirmClick, { nextPending: null, shouldApply: true });
  });

  it('keeps plain-language copy across all 8 UI dictionaries without banned hype or rhetorical contrast patterns', () => {
    assert.ok(Object.keys(EN_DICT.panels.verify).length > 0);
    for (const locale of UI_LOCALE_IDS) {
      const joined = collectLeafValues(DICTIONARIES[locale]).join('\n');
      assert.equal(/super-workbench|token tax|超级工作台|按需点菜|双星化学反应/i.test(joined), false, `Locale ${locale} must avoid hype jargon`);
      assert.equal(/不是[^。\n]{1,30}而是|並非[^。\n]{1,30}而是|并不是[^。\n]{1,30}而是|与其说[^。\n]{1,30}不如说/u.test(joined), false, `Locale ${locale} must avoid contrastive rhetorical negation`);
    }
  });
});
