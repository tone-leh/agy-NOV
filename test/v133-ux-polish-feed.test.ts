import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MODULE_IDS, PRESET_DEFINITIONS, type ModuleId, type NovConfig } from '../src/core/catalog.js';
import { applyPresetConfig, getConfigPath, getModuleDataDir, loadOrInitNovConfig, saveNovConfig, setModuleEnabled } from '../src/core/config.js';
import { probeLockPidState, tryWithStrictFileLockSync } from '../src/core/fs-safe.js';
import {
  buildFeedSnapshot,
  FEED_SNAPSHOT_FILENAME,
  FEED_SNAPSHOT_VERSION,
  writeFeedSnapshotIfDataDirExists,
} from '../src/core/feed.js';
import { buildCleanForkPack } from '../src/modules/xray/clean-fork.js';
import { DICTIONARIES, EN_DICT, UI_LOCALE_IDS } from '../ui/src/i18n/index.js';
import { resolveBoundCleanForkPack } from '../ui/src/modules/xray/clean-fork-binding.js';
import { computeIdleSlotCandidates, shouldCancelDrawerRequest } from '../ui/src/panels/SettingsHub.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function readUi(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, 'ui', 'src', relPath), 'utf8');
}

describe('v1.3.3 Dual-Star Feed Contract & High-Frequency Write Coalescing', () => {
  it('emits configUpdatedAt only when config.json exists on disk and preserves semantic-hash write skipping', async () => {
    await withTempDir('agy-nov-v133-config-ts-', (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });

      const inMemoryCfg: NovConfig = {
        schemaVersion: 1,
        preset: 'core',
        modules: { ...PRESET_DEFINITIONS.core.modules },
        defaultTab: 'review',
        startupView: 'hub',
        locale: 'en',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };

      const snapNoConfigFile = buildFeedSnapshot(dataDir, inMemoryCfg);
      assert.equal(snapNoConfigFile.version, FEED_SNAPSHOT_VERSION);
      assert.equal(snapNoConfigFile.configUpdatedAt, undefined);

      // Persist an explicit config.json
      const savedCfg = applyPresetConfig(dataDir, 'core');
      const snapWithConfigFile = buildFeedSnapshot(dataDir, savedCfg);
      assert.equal(snapWithConfigFile.configUpdatedAt, savedCfg.updatedAt);

      const firstWrite = writeFeedSnapshotIfDataDirExists(dataDir, savedCfg);
      assert.equal(firstWrite, true);

      // Subsequent call passing an ephemeral updatedAt in memory must STILL hash-skip when disk config.json is unchanged
      const ephemeralCfg: NovConfig = {
        ...savedCfg,
        updatedAt: '2026-12-31T23:59:59.000Z',
      };
      const secondWrite = writeFeedSnapshotIfDataDirExists(dataDir, ephemeralCfg, { minIntervalMs: 0 });
      assert.equal(secondWrite, false, 'ephemeral updatedAt drift must not defeat semantic-hash skip');

      // Real config write on disk updates configUpdatedAt and writes a fresh snapshot
      const updatedCfg = setModuleEnabled(dataDir, 'spec', true);
      const snapAfterConfigWrite = buildFeedSnapshot(dataDir, updatedCfg);
      assert.equal(snapAfterConfigWrite.configUpdatedAt, updatedCfg.updatedAt);

      const diskSnap = JSON.parse(
        fs.readFileSync(path.join(dataDir, FEED_SNAPSHOT_FILENAME), 'utf8'),
      ) as { configUpdatedAt?: string };
      assert.equal(diskSnap.configUpdatedAt, savedCfg.updatedAt);

      const thirdWrite = writeFeedSnapshotIfDataDirExists(dataDir, updatedCfg, { minIntervalMs: 0 });
      assert.equal(thirdWrite, true);
    });
  });

  it('tracks summary.radar.observedSessionCount from status-capsule or board fallback while staying zero-IO when off', async () => {
    await withTempDir('agy-nov-v133-radar-observed-', (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const radarOnCfg = applyPresetConfig(dataDir, 'full');

      const radarDir = getModuleDataDir(dataDir, 'radar');
      fs.mkdirSync(radarDir, { recursive: true });

      // Neither status-capsule nor board exists -> observedSessionCount omitted
      const snapEmpty = buildFeedSnapshot(dataDir, radarOnCfg);
      assert.equal(snapEmpty.summary.radar.observedSessionCount, undefined);

      // Fallback to board.json when status-capsule.json is absent
      fs.writeFileSync(
        path.join(radarDir, 'board.json'),
        JSON.stringify({
          sessions: {
            'sess-1': { conversationId: 'sess-1', status: 'completed' },
            'sess-2': { conversationId: 'sess-2', status: 'completed' },
          },
        }),
      );
      const snapBoardFallback = buildFeedSnapshot(dataDir, radarOnCfg);
      assert.equal(snapBoardFallback.summary.radar.observedSessionCount, 2);

      // Authoritative status-capsule.json overrides fallback with exact total
      fs.writeFileSync(
        path.join(radarDir, 'status-capsule.json'),
        JSON.stringify({
          counts: {
            total: 4,
            running: 1,
            awaitingApproval: 1,
            stalled: 1,
            unread: 1,
          },
        }),
      );
      const snapCapsule = buildFeedSnapshot(dataDir, radarOnCfg);
      assert.equal(snapCapsule.summary.radar.observedSessionCount, 4);
      assert.equal(snapCapsule.summary.radar.setupState, 'ready');

      // When radar module is turned off, observedSessionCount stays omitted and setupState is off
      const radarOffCfg: NovConfig = {
        ...radarOnCfg,
        modules: { ...radarOnCfg.modules, radar: false },
      };
      const snapRadarOff = buildFeedSnapshot(dataDir, radarOffCfg);
      assert.equal(snapRadarOff.summary.radar.observedSessionCount, undefined);
      assert.equal(snapRadarOff.summary.radar.setupState, 'off');

      // Status capsule without total falls back to board.json session count
      fs.writeFileSync(
        path.join(radarDir, 'status-capsule.json'),
        JSON.stringify({
          counts: { running: 0, awaiting_approval: 0, stalled: 0, unread: 0 },
        }),
      );
      const snapCapsulePartial = buildFeedSnapshot(dataDir, radarOnCfg);
      assert.equal(snapCapsulePartial.summary.radar.observedSessionCount, 2);
    });
  });

  it('rejects invalid config.updatedAt strings and mismatched config snapshots safely', async () => {
    await withTempDir('agy-nov-v133-config-guard-', (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const baseCfg = applyPresetConfig(dataDir, 'core');

      // Writing an in-memory config with different module semantics than disk config must NOT stamp disk configUpdatedAt
      const driftedInMemory: NovConfig = {
        ...baseCfg,
        preset: 'power',
        modules: { ...PRESET_DEFINITIONS.power.modules },
      };
      const snapMismatched = buildFeedSnapshot(dataDir, driftedInMemory);
      assert.equal(snapMismatched.configUpdatedAt, undefined);
      // writeFeedSnapshotIfDataDirExists also aborts to avoid overwriting disk with stale snapshot
      assert.equal(writeFeedSnapshotIfDataDirExists(dataDir, driftedInMemory, { minIntervalMs: 0 }), false);

      // Corrupt, non-ISO, or calendar-invalid updatedAt values (incl. rolled dates like 2026-02-29) must be dropped
      const cfgPath = path.join(dataDir, 'config.json');
      const diskRaw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      for (const badTs of [
        '/Users/alice/secret',
        'not-a-timestamp',
        '2026-99-99T00:00:00Z',
        '2026-02-29T12:00:00.000Z',
        '2026-04-31T12:00:00.000Z',
        'x'.repeat(80),
      ]) {
        fs.writeFileSync(cfgPath, JSON.stringify({ ...diskRaw, updatedAt: badTs }), { mode: 0o600 });
        const snapBad = buildFeedSnapshot(dataDir, baseCfg);
        assert.equal(snapBad.configUpdatedAt, undefined, `must drop invalid updatedAt: ${badTs}`);
      }

      // Valid leap-day ISO timestamp is preserved cleanly when config semantics match
      const leapTs = '2024-02-29T12:00:00.000Z';
      fs.writeFileSync(cfgPath, JSON.stringify({ ...diskRaw, updatedAt: leapTs }), { mode: 0o600 });
      const snapLeap = buildFeedSnapshot(dataDir, baseCfg);
      assert.equal(snapLeap.configUpdatedAt, leapTs);

      // Corrupting/removing config.json causes unreadable/missing status rather than propagating stale configUpdatedAt
      fs.writeFileSync(cfgPath, '{invalid json', { mode: 0o600 });
      assert.equal(buildFeedSnapshot(dataDir, baseCfg).configUpdatedAt, undefined);
      fs.unlinkSync(cfgPath);
      assert.equal(buildFeedSnapshot(dataDir, baseCfg).configUpdatedAt, undefined);
    });
  });

  it('locks corrupt config recovery and avoids overwriting concurrent valid saves across processes', async () => {
    await withTempDir('agy-nov-v133-recover-lock-', async (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const cfgPath = getConfigPath(dataDir);
      fs.writeFileSync(cfgPath, '{corrupted json', { mode: 0o600 });

      // Spawn child process that acquires config.json.lock first, notifies ready while file is STILL corrupt,
      // then atomically writes preset='power' and releases the lock 120ms later while parent blocks in loadOrInitNovConfig().
      const { spawn } = await import('node:child_process');
      const helperScript = `
        const fs = require('node:fs');
        const cfgPath = process.argv[1];
        const lockPath = cfgPath + '.lock';
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), id: 'test-holder' }));
        fs.closeSync(fd);
        process.stdout.write('LOCKED\\n');
        setTimeout(() => {
          const validPayload = {
            schemaVersion: 1,
            preset: 'power',
            modules: ${JSON.stringify(PRESET_DEFINITIONS.power.modules)},
            defaultTab: 'review',
            startupView: 'hub',
            locale: 'en',
            updatedAt: new Date().toISOString()
          };
          const tmp = cfgPath + '.tmp.' + process.pid;
          fs.writeFileSync(tmp, JSON.stringify(validPayload, null, 2) + '\\n', { mode: 0o600 });
          fs.renameSync(tmp, cfgPath);
          try { fs.unlinkSync(lockPath); } catch {}
          process.exit(0);
        }, 120);
      `;
      const child = spawn(process.execPath, ['-e', helperScript, cfgPath], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      await new Promise<void>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (chunk) => {
          buf += String(chunk);
          if (buf.includes('LOCKED\n')) resolve();
        });
        child.once('error', reject);
        child.once('exit', (code) => {
          if (!buf.includes('LOCKED\n')) reject(new Error(`child exited early: ${code}`));
        });
      });

      // config.json is STILL corrupt right now when parent starts recovery -> parent must wait for lock & re-read 'power'
      const recoveredOrPreserved = loadOrInitNovConfig(dataDir);
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      assert.equal(recoveredOrPreserved.preset, 'power');
      assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).preset, 'power');
      assert.equal(saveNovConfig(dataDir, recoveredOrPreserved).preset, 'power');

      // When file remains genuinely corrupt under lock with no external writer, recovery backs it up and restores defaults
      fs.writeFileSync(cfgPath, '{still broken', { mode: 0o600 });
      const fallbackCfg = loadOrInitNovConfig(dataDir);
      assert.equal(fallbackCfg.preset, 'core');
      assert.ok(fs.readdirSync(dataDir).some((n) => n.startsWith('config.json.corrupt.')));
    });
  });

  it('skips corrupt recovery, config saves, and feed commits cleanly when strict lock times out', async () => {
    await withTempDir('agy-nov-v133-strict-timeout-', async (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const cfgPath = getConfigPath(dataDir);
      const rawCorrupt = '{still corrupt while held';
      fs.writeFileSync(cfgPath, rawCorrupt, { mode: 0o600 });

      // Child holds lock for 350ms before replacing config with 'power' and releasing
      const { spawn } = await import('node:child_process');
      const longHolderScript = `
        const fs = require('node:fs');
        const cfgPath = process.argv[1];
        const lockPath = cfgPath + '.lock';
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), id: 'long-holder' }));
        fs.closeSync(fd);
        process.stdout.write('LOCKED\\n');
        setTimeout(() => {
          const validPayload = {
            schemaVersion: 1,
            preset: 'power',
            modules: ${JSON.stringify(PRESET_DEFINITIONS.power.modules)},
            defaultTab: 'review',
            startupView: 'hub',
            locale: 'en',
            updatedAt: new Date().toISOString()
          };
          fs.writeFileSync(cfgPath, JSON.stringify(validPayload, null, 2) + '\\n', { mode: 0o600 });
          try { fs.unlinkSync(lockPath); } catch {}
          process.exit(0);
        }, 350);
      `;
      const child = spawn(process.execPath, ['-e', longHolderScript, cfgPath], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      await new Promise<void>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (chunk) => {
          buf += String(chunk);
          if (buf.includes('LOCKED\n')) resolve();
        });
        child.once('error', reject);
        child.once('exit', (code) => {
          if (!buf.includes('LOCKED\n')) reject(new Error(`holder exited early: ${code}`));
        });
      });

      // Short lockTimeoutMs must time out cleanly WITHOUT backing up or overwriting disk config
      const timedOutCfg = loadOrInitNovConfig(dataDir, { timeoutMs: 80 });
      assert.equal(timedOutCfg.preset, 'core');
      assert.equal(fs.readFileSync(cfgPath, 'utf8'), rawCorrupt);
      assert.equal(
        fs.readdirSync(dataDir).some((n) => n.startsWith('config.json.corrupt.')),
        false,
        'timed-out recovery must NOT rename corrupt file or write defaults',
      );

      // Strict saveNovConfig and conditional writeFeedSnapshotIfDataDirExists must also refuse/skip on lock timeout
      assert.throws(
        () => saveNovConfig(dataDir, { ...timedOutCfg, preset: 'minimal', modules: { ...PRESET_DEFINITIONS.minimal.modules } }, { timeoutMs: 80 }),
        /exclusive lock/i,
      );
      const wroteFeedOnTimeout = writeFeedSnapshotIfDataDirExists(dataDir, timedOutCfg, {
        minIntervalMs: 0,
        lockTimeoutMs: 80,
      });
      assert.equal(wroteFeedOnTimeout, false);
      assert.equal(fs.existsSync(path.join(dataDir, FEED_SNAPSHOT_FILENAME)), false);

      // Once child releases after saving 'power', normal read returns 'power' untouched
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      assert.equal(loadOrInitNovConfig(dataDir).preset, 'power');
    });
  });

  it('never preempts aged strict locks held by live PIDs or missing metadata, and reclaims only dead-PID locks', async () => {
    await withTempDir('agy-nov-v133-aged-live-lock-', async (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const cfgPath = getConfigPath(dataDir);
      const lockPath = `${cfgPath}.lock`;

      // Spawn a live idle child holding lock with aged mtime far older than staleMs=20ms
      const { spawn } = await import('node:child_process');
      const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
        stdio: 'ignore',
      });
      try {
        const livePid = liveChild.pid;
        assert.ok(typeof livePid === 'number' && livePid > 0);
        const past = new Date(Date.now() - 60_000);
        fs.writeFileSync(
          lockPath,
          JSON.stringify({ pid: livePid, ts: past.getTime(), id: 'aged-live-holder' }),
          { mode: 0o600 },
        );
        fs.utimesSync(lockPath, past, past);

        let callbackRan = false;
        const agedLiveOutcome = tryWithStrictFileLockSync(
          cfgPath,
          () => {
            callbackRan = true;
            return 'should-not-run';
          },
          { timeoutMs: 70, staleMs: 20 },
        );
        assert.deepEqual(agedLiveOutcome, { acquired: false, reason: 'timeout' });
        assert.equal(callbackRan, false);
        assert.equal(fs.existsSync(lockPath), true, 'must preserve aged lock belonging to live PID');

        // Aged lock missing confirmable PID metadata must also be preserved in strict mode
        fs.writeFileSync(lockPath, '{}', { mode: 0o600 });
        fs.utimesSync(lockPath, past, past);
        const missingPidOutcome = tryWithStrictFileLockSync(
          cfgPath,
          () => 'should-not-run',
          { timeoutMs: 70, staleMs: 20 },
        );
        assert.deepEqual(missingPidOutcome, { acquired: false, reason: 'timeout' });
        assert.equal(fs.existsSync(lockPath), true, 'must preserve aged lock without dead PID proof');

        // Out-of-range PID (> int32 max) and non-ESRCH probe error (EACCES) must stay 'unknown' and preserve aged lock
        assert.equal(probeLockPidState(2_147_483_648), 'unknown');
        assert.equal(probeLockPidState(0), 'unknown');
        assert.equal(probeLockPidState(process.pid), 'alive');
        fs.writeFileSync(
          lockPath,
          JSON.stringify({ pid: 2_147_483_648, ts: past.getTime(), id: 'overflow-pid' }),
          { mode: 0o600 },
        );
        fs.utimesSync(lockPath, past, past);
        assert.deepEqual(
          tryWithStrictFileLockSync(cfgPath, () => 'should-not-run', { timeoutMs: 70, staleMs: 20 }),
          { acquired: false, reason: 'timeout' },
        );
        assert.equal(fs.existsSync(lockPath), true, 'must preserve aged lock with out-of-range PID');

        const origKill = process.kill.bind(process);
        (process as unknown as { kill: typeof process.kill }).kill = ((_pid: number, _sig?: string | number) => {
          const err = new Error('EACCES mock') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }) as typeof process.kill;
        try {
          assert.equal(probeLockPidState(12345), 'unknown');
          fs.writeFileSync(
            lockPath,
            JSON.stringify({ pid: 12345, ts: past.getTime(), id: 'eacces-pid' }),
            { mode: 0o600 },
          );
          fs.utimesSync(lockPath, past, past);
          assert.deepEqual(
            tryWithStrictFileLockSync(cfgPath, () => 'should-not-run', { timeoutMs: 70, staleMs: 20 }),
            { acquired: false, reason: 'timeout' },
          );
          assert.equal(fs.existsSync(lockPath), true, 'must preserve aged lock on non-ESRCH probe error');
        } finally {
          (process as unknown as { kill: typeof process.kill }).kill = origKill;
        }

        // Also check high-level config/feed callers refuse aged live locks when staleMs would trigger in best-effort mode
        fs.writeFileSync(
          lockPath,
          JSON.stringify({ pid: livePid, ts: past.getTime(), id: 'aged-live-holder' }),
          { mode: 0o600 },
        );
        fs.utimesSync(lockPath, past, past);
        const corruptBody = '{corrupt aged test';
        fs.writeFileSync(cfgPath, corruptBody, { mode: 0o600 });
        assert.equal(loadOrInitNovConfig(dataDir, { timeoutMs: 70, staleMs: 20 }).preset, 'core');
        assert.equal(fs.readFileSync(cfgPath, 'utf8'), corruptBody);
        assert.throws(
          () => saveNovConfig(dataDir, loadOrInitNovConfig(dataDir, { timeoutMs: 40, staleMs: 20 }), { timeoutMs: 40, staleMs: 20 }),
          /exclusive lock/i,
        );
        assert.equal(
          writeFeedSnapshotIfDataDirExists(dataDir, loadOrInitNovConfig(dataDir, { timeoutMs: 40, staleMs: 20 }), {
            minIntervalMs: 0,
            lockTimeoutMs: 40,
          }),
          false,
        );
      } finally {
        liveChild.kill('SIGKILL');
        await new Promise<void>((resolve) => liveChild.once('exit', () => resolve()));
      }

      // Now that liveChild has definitively exited, even a huge staleMs reclaims its confirmed dead-PID lock cleanly
      const past = new Date(Date.now() - 10);
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: liveChild.pid, ts: past.getTime(), id: 'dead-holder' }),
        { mode: 0o600 },
      );
      const deadReclaimOutcome = tryWithStrictFileLockSync(
        cfgPath,
        () => 'reclaimed-dead-pid',
        { timeoutMs: 200, staleMs: 60_000 },
      );
      assert.deepEqual(deadReclaimOutcome, { acquired: true, value: 'reclaimed-dead-pid' });
      assert.equal(fs.existsSync(lockPath), false);
    });
  });
});

describe('v1.3.3 Idle Advisor Precision & First-Run Module Guidance Coverage', () => {
  it('excludes spec/verify/radar/turbo when ready metadata proves real setup or session history', () => {
    const allModules = Object.fromEntries(MODULE_IDS.map((m) => [m, true])) as Record<ModuleId, boolean>;
    const idleWithPartialTelemetry = computeIdleSlotCandidates(
      allModules,
      {
        spec: { specsCount: 2 },
        verify: { enabledCommandsCount: 1, totalRuns: 0 },
        radar: { observedSessionCount: 3, runningCount: 0, awaitingCount: 0, stalledCount: 0, unreadCount: 0 },
        turbo: { autoRtk: false },
      },
      false,
    );
    const ids = idleWithPartialTelemetry.map((c) => c.moduleId);
    assert.equal(ids.includes('spec'), false);
    assert.equal(ids.includes('verify'), false);
    assert.equal(ids.includes('radar'), false);
    assert.equal(ids.includes('turbo'), false);
    assert.equal(ids.includes('mem'), true);

    const idleUnknownRadarAndTurbo = computeIdleSlotCandidates(allModules, {}, false);
    const unknownIds = idleUnknownRadarAndTurbo.map((c) => c.moduleId);
    assert.equal(unknownIds.includes('radar'), false);
    assert.equal(unknownIds.includes('turbo'), false);

    const idleZeroRadarAndTurbo = computeIdleSlotCandidates(
      allModules,
      {
        radar: { observedSessionCount: 0 },
        turbo: { savedTokens: 0, compactionCount: 0 },
      },
      false,
    );
    const zeroIds = idleZeroRadarAndTurbo.map((c) => c.moduleId);
    assert.equal(zeroIds.includes('radar'), true);
    assert.equal(zeroIds.includes('turbo'), true);

    assert.equal(shouldCancelDrawerRequest('radar', 'ops'), false);
    assert.equal(shouldCancelDrawerRequest('radar', 'radar'), true);
    assert.equal(shouldCancelDrawerRequest(null, 'ops'), false);

    const packA = {
      conversationId: 'sess-A',
      promptMarkdown: '# Session A',
      estimatedTokens: 10,
      totalBytes: 11,
      truncated: false,
      sections: { hasHandoff: true, activeSpecTitle: null, readyTasksCount: 0, memAnchorsCount: 0 },
    };
    const packB = {
      ...packA,
      conversationId: 'sess-B',
      promptMarkdown: '# Session B',
    };
    const packUnattributed = {
      promptMarkdown: '# Empty Session',
      estimatedTokens: 8,
      totalBytes: 15,
      truncated: false,
      sections: { hasHandoff: false, activeSpecTitle: null, readyTasksCount: 0, memAnchorsCount: 0 },
    };
    // Session B pack arriving before Session B detail renders must stay hidden while Session A detail is still shown
    assert.equal(resolveBoundCleanForkPack({ sessionId: 'sess-B', seq: 2, pack: packB }, 'sess-A', 1), null);
    // Once Session B detail arrives, Session B pack becomes active
    assert.equal(resolveBoundCleanForkPack({ sessionId: 'sess-B', seq: 2, pack: packB }, 'sess-B', 2), packB);
    // Same-session pack from an older detail generation (seq 1 vs 2) must be rejected
    assert.equal(resolveBoundCleanForkPack({ sessionId: 'sess-A', seq: 1, pack: packA }, 'sess-A', 2), null);
    // Even with matching seq, unattributed pack or pack from another session cannot attach to Session A
    assert.equal(resolveBoundCleanForkPack({ sessionId: null, seq: 1, pack: packUnattributed }, 'sess-A', 1), null);
    assert.equal(resolveBoundCleanForkPack({ sessionId: 'sess-B', seq: 1, pack: packB }, 'sess-A', 1), null);
    // Empty workspace (no active session) matches only unattributed pack from the same seq
    assert.equal(resolveBoundCleanForkPack({ sessionId: null, seq: 1, pack: packUnattributed }, null, 1), packUnattributed);
    assert.equal(resolveBoundCleanForkPack({ sessionId: null, seq: 1, pack: packA }, null, 1), null);

    // Real buildCleanForkPack emits resolved source conversationId when demo session is loaded
    const demoPack = buildCleanForkPack({ rootDataDir: REPO_ROOT, workspaceRoot: REPO_ROOT, demoMode: true });
    assert.ok(typeof demoPack.conversationId === 'string' && demoPack.conversationId.length > 0);
  });

  it('wires SettingsHub race guard, Radar/Ops/Turbo/Canvas onboarding, and Review/Guard/Xray UX fixes cleanly', () => {
    for (const locale of UI_LOCALE_IDS) {
      const d = DICTIONARIES[locale];
      assert.ok(d.settingsHub.readyStatusHint.trim().length > 0);
      assert.ok(d.settingsHub.radarZeroSessionsHint.trim().length > 0);
      assert.ok(d.settingsHub.drawerLoadFailed.includes('{error}'));
      assert.ok(d.radar.syncHostDone.includes('{matched}') && d.radar.syncHostDone.includes('{hostOnly}'));
      assert.ok(d.panels.guard.zeroSnapsHint.includes('{mode}'));
      assert.ok(d.panels.guard.zeroAuditHint.includes('{mode}'));
      assert.equal(EN_DICT.panels.canvas.guideTitle.length > 0, true);
    }

    const settingsSrc = readUi('panels/SettingsHub.tsx');
    assert.ok(settingsSrc.includes('drawerReqSeqRef'));
    assert.ok(settingsSrc.includes('sh.readyStatusHint'));
    assert.ok(settingsSrc.includes('sh.radarZeroSessionsHint'));

    const radarSrc = readUi('modules/radar/RadarPanel.tsx');
    assert.ok(radarSrc.includes('app_radar_reconcile_conversations'));
    assert.ok(radarSrc.includes('dict.radar.syncHostBtn'));
    assert.ok(radarSrc.includes('dict.radar.loadErrorTitle'));
    assert.ok(radarSrc.includes('dict.radar.guideTitle'));

    const opsSrc = readUi('modules/ops/OpsPanel.tsx');
    assert.ok(opsSrc.includes('dict.ops.loadErrorTitle'));
    assert.ok(opsSrc.includes('dict.ops.guideTitle'));
    assert.ok(opsSrc.includes('dict.ops.auditIdleHint'));
    assert.ok(opsSrc.includes("state ? state.prompts.length : '—'"));
    assert.ok(opsSrc.includes("tab === 'audit' && state"));
    assert.ok(opsSrc.includes('loadReqSeqRef'));
    assert.ok(opsSrc.includes('auditReqSeqRef'));
    assert.ok(opsSrc.includes("failedAction === 'audit'"));

    const turboSrc = readUi('modules/turbo/TurboPanel.tsx');
    assert.equal(turboSrc.includes('createNovServer'), false);
    assert.equal(turboSrc.includes('registerTurboModule'), false);
    assert.equal(turboSrc.includes('src/core/catalog.ts'), false);
    assert.ok(turboSrc.includes('dict.turbo.guideTitle'));
    assert.ok(turboSrc.includes('dict.turbo.trySampleLogBtn'));
    assert.ok(turboSrc.includes('dict.turbo.loadErrorTitle'));

    const canvasSrc = readUi('modules/canvas/CanvasPanel.tsx');
    assert.equal(canvasSrc.includes('<code>canvas_publish_artifact</code>'), false);
    assert.equal(canvasSrc.includes('<code>canvas_open_file</code>'), false);
    assert.ok(canvasSrc.includes('c.guideTitle'));
    assert.ok(canvasSrc.includes('c.askCanvasPromptBtn'));

    const reviewSrc = readUi('modules/review/ReviewPanel.tsx');
    assert.ok(reviewSrc.includes('r.cleanGuideHint'));
    assert.ok(reviewSrc.includes('r.tryDemoBtn'));
    assert.ok(reviewSrc.includes('error && !session'));

    const guardSrc = readUi('modules/guard/GuardPanel.tsx');
    assert.ok(guardSrc.includes('g.zeroSnapsHint'));
    assert.ok(guardSrc.includes('g.zeroAuditHint'));

    const xraySrc = readUi('modules/xray/XrayPanel.tsx');
    assert.ok(xraySrc.includes('requestSeqRef'));
  });
});
