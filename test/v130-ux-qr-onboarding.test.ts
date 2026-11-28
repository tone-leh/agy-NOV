import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyPresetConfig, getModuleDataDir, setModuleEnabled } from '../src/core/config.js';
import {
  buildFeedSnapshot,
  extractRemoteSummaryReadOnly,
  FEED_SNAPSHOT_VERSION,
} from '../src/core/feed.js';
import { createNovServer } from '../src/server/index.js';
import { QrCodeSvg, encodeQrMatrix } from '../ui/src/components/QrCodeSvg.js';
import { DICTIONARIES, EN_DICT, UI_LOCALE_IDS } from '../ui/src/i18n/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function collectLeafKeys(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = v;
    } else if (v && typeof v === 'object') {
      Object.assign(out, collectLeafKeys(v, key));
    }
  }
  return out;
}

function extractPlaceholders(s: string): string[] {
  const matches = s.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return [...matches].sort();
}

describe('v1.3.0 Offline QR Code Generator & SVG Rendering', () => {
  it('encodes LAN, public tunnel, and boundary UTF-8 payloads into valid ISO/IEC 18004 matrices and offline SVGs', () => {
    const samples = [
      { text: 'http://192.168.1.10:4391/m', minSize: 25 },
      { text: 'https://my-devbox.tail12345.ts.net/m?from=agy', minSize: 29 },
      { text: 'https://example.ts.net/' + 'a'.repeat(120), minSize: 45 },
      { text: 'x'.repeat(271), minSize: 57 },
    ];

    for (const sample of samples) {
      const matrix = encodeQrMatrix(sample.text);
      assert.ok(matrix, `Expected QR matrix for ${sample.text.length}-byte payload`);
      const size = matrix.length;
      assert.ok(size >= sample.minSize && (size - 17) % 4 === 0, `Invalid QR dimension: ${size}`);
      for (const row of matrix) {
        assert.equal(row.length, size);
      }

      // Verify all three 7x7 finder pattern centers (3,3), (3, size-4), (size-4, 3) are dark
      assert.equal(matrix[3][3], true);
      assert.equal(matrix[3][size - 4], true);
      assert.equal(matrix[size - 4][3], true);

      // Verify dark module at (size - 8, 8)
      assert.equal(matrix[size - 8][8], true);

      // Verify SVG output stays 100% offline with 4-module white quiet zone and accessible role
      const svg = renderToStaticMarkup(
        React.createElement(QrCodeSvg, {
          value: sample.text,
          size: 148,
          label: 'Mobile Pairing QR',
        }),
      );
      assert.ok(svg.includes('role="img"'));
      assert.ok(svg.includes('aria-label="Mobile Pairing QR"'));
      assert.ok(svg.includes(`viewBox="0 0 ${size + 8} ${size + 8}"`));
      assert.ok(svg.includes('#ffffff'));
      assert.equal(svg.includes('http://') || svg.includes('https://'), false, 'SVG must never embed external URLs');
    }

    assert.equal(encodeQrMatrix(''), null, 'Empty payload returns null');
    assert.equal(encodeQrMatrix('z'.repeat(272)), null, 'Payload above V10 271-byte capacity returns null');
    assert.equal(
      renderToStaticMarkup(React.createElement(QrCodeSvg, { value: '' })),
      '',
      'QrCodeSvg returns empty markup when value cannot be encoded',
    );
  });
});

describe('v1.3.0 Feed Snapshot Remote Setup State & Secret Isolation', () => {
  it('derives bindMode, channel counts, and setupState read-only while leaking zero credentials', async () => {
    await withTempDir('agy-nov-v130-feed-', (tmpDir) => {
      // 1) Disabled remote -> zero directory access, setupState='off'
      const absentDir = path.join(tmpDir, 'absent');
      const offSummary = extractRemoteSummaryReadOnly(absentDir, false);
      assert.deepEqual(offSummary, {
        enabled: false,
        running: false,
        setupState: 'off',
        configuredChannels: 0,
        enabledChannels: 0,
      });
      assert.equal(fs.existsSync(absentDir), false, 'Disabled remote summary must never create directories');

      // 2) Enabled + running on default 127.0.0.1 with 0 enabled channels -> needs_setup
      const dataDir = path.join(tmpDir, 'data');
      applyPresetConfig(dataDir, 'core');
      const cfg = setModuleEnabled(dataDir, 'remote', true);
      const remoteDir = getModuleDataDir(dataDir, 'remote');
      fs.mkdirSync(remoteDir, { recursive: true });
      fs.writeFileSync(
        path.join(remoteDir, 'runtime.json'),
        JSON.stringify({ port: 4391, host: '127.0.0.1', pid: process.pid }),
        'utf8',
      );
      const secretWebhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-xyz-999';
      const secretPin = '839201';
      fs.writeFileSync(
        path.join(remoteDir, 'config.json'),
        JSON.stringify({
          host: '127.0.0.1',
          port: 4391,
          pairingPin: secretPin,
          pairingSecret: 'super-secret-pairing-hex-001122',
          channels: [
            { id: 'feishu', kind: 'feishu', label: 'Feishu', enabled: false, webhookUrl: secretWebhook },
          ],
        }),
        'utf8',
      );

      const snapNeeds = buildFeedSnapshot(dataDir, cfg, { remoteRunning: true });
      assert.equal(snapNeeds.version, FEED_SNAPSHOT_VERSION);
      assert.equal(snapNeeds.summary.remote.bindMode, 'loopback');
      assert.equal(snapNeeds.summary.remote.configuredChannels, 1);
      assert.equal(snapNeeds.summary.remote.enabledChannels, 0);
      assert.equal(snapNeeds.summary.remote.setupState, 'needs_setup');

      const serialized = JSON.stringify(snapNeeds);
      assert.equal(serialized.includes(secretWebhook), false, 'Feed snapshot must never leak webhookUrl');
      assert.equal(serialized.includes(secretPin), false, 'Feed snapshot must never leak pairingPin');
      assert.equal(serialized.includes('super-secret-pairing-hex-001122'), false, 'Feed snapshot must never leak pairingSecret');

      // 3) Switch to LAN 0.0.0.0 -> bindMode='lan', setupState='ready'
      fs.writeFileSync(
        path.join(remoteDir, 'runtime.json'),
        JSON.stringify({ port: 4391, host: '0.0.0.0', pid: process.pid }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(remoteDir, 'config.json'),
        JSON.stringify({ host: '0.0.0.0', port: 4391, channels: [] }),
        'utf8',
      );
      const snapLan = buildFeedSnapshot(dataDir, cfg, { remoteRunning: true });
      assert.equal(snapLan.summary.remote.bindMode, 'lan');
      assert.equal(snapLan.summary.remote.setupState, 'ready');

      // 4) Configure publicBaseUrl -> bindMode='public', setupState='ready'
      fs.writeFileSync(
        path.join(remoteDir, 'config.json'),
        JSON.stringify({
          host: '127.0.0.1',
          port: 4391,
          publicBaseUrl: 'https://devbox.ts.net',
          channels: [],
        }),
        'utf8',
      );
      const snapPub = buildFeedSnapshot(dataDir, cfg, { remoteRunning: true });
      assert.equal(snapPub.summary.remote.bindMode, 'public');
      assert.equal(snapPub.summary.remote.setupState, 'ready');
      assert.equal(JSON.stringify(snapPub).includes('devbox.ts.net'), false, 'Feed snapshot must not echo publicBaseUrl host');
    });
  });
});

describe('v1.3.0 8-Locale 800-Key Human Copy & Onboarding UI Guards', () => {
  it('maintains 800 symmetric keys across all 8 locales with matching placeholders and zero banned AI jargon', () => {
    const enLeaves = collectLeafKeys(EN_DICT);
    const enKeys = Object.keys(enLeaves).sort();
    assert.equal(enKeys.length, 800, `Expected exactly 800 core i18n keys, got ${enKeys.length}`);

    for (const locale of UI_LOCALE_IDS) {
      const leaves = collectLeafKeys(DICTIONARIES[locale]);
      const keys = Object.keys(leaves).sort();
      assert.deepEqual(keys, enKeys, `Locale ${locale} keys must match EN_DICT 100%`);
      for (const k of enKeys) {
        assert.ok(leaves[k].trim().length > 0, `Locale ${locale} key ${k} must be non-empty`);
        assert.deepEqual(
          extractPlaceholders(leaves[k]),
          extractPlaceholders(enLeaves[k]),
          `Locale ${locale} key ${k} placeholders must match EN_DICT`,
        );
      }
    }

    const zhText = Object.values(collectLeafKeys(DICTIONARIES['zh-CN'])).join('\n');
    const bannedJargon = [
      '模块化超级工作台',
      '按需点菜',
      '0 Token 税',
      '双星聚合快照契约',
      '核心护航',
      '工程闭环',
      '隔离外联',
      '洁净分叉',
      '三层渐进披露',
      '工作树编排',
      '规格任务流与 DAG',
    ];
    for (const phrase of bannedJargon) {
      assert.equal(zhText.includes(phrase), false, `zh-CN UI copy must not contain jargon: ${phrase}`);
    }
  });

  it('wires QrCodeSvg, 3-step remote wizard, auto-expand drawer on toggle, and hub setup banner', () => {
    const remoteSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'ui', 'src', 'modules', 'remote', 'RemotePanel.tsx'),
      'utf8',
    );
    assert.ok(remoteSrc.includes('QrCodeSvg'), 'RemotePanel must render offline QrCodeSvg');
    assert.ok(remoteSrc.includes('rm.step1Title') && remoteSrc.includes('rm.step2Title') && remoteSrc.includes('rm.step3Title'));
    assert.ok(remoteSrc.includes('rm.channelStepsTitle') && remoteSrc.includes('rm.channelGuideFeishu'));

    const settingsSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'ui', 'src', 'panels', 'SettingsHub.tsx'),
      'utf8',
    );
    assert.ok(settingsSrc.includes('handleSwitchToggle'), 'SettingsHub must auto-expand drawer when enabling a module');
    assert.ok(settingsSrc.includes('.setupHint'), 'SettingsHub drawer must display module setupHint');
    assert.ok(settingsSrc.includes('sh.remoteNeedsSetupHint'), 'SettingsHub remote drawer must surface setup callout');

    const hubSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'ui', 'src', 'panels', 'HubPanel.tsx'),
      'utf8',
    );
    assert.ok(hubSrc.includes("setupState === 'needs_setup'"), 'HubPanel must surface remote setup banner when needs_setup');
  });

  it('registers nov_open strictly on aux_pane (never occupying the main left sidebar via global entrypoint)', async () => {
    await withTempDir('agy-nov-v131-entrypoints-', async (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      const ws = path.join(tmpDir, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      const nov = createNovServer({ dataDir, workspaceRoot: ws, demoMode: false });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: 'ui-host-client', version: '1.0.0' },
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
        const listed = await client.listTools();
        const novOpen = listed.tools.find((t) => t.name === 'nov_open');
        assert.ok(novOpen, 'nov_open tool must be registered');
        const uiMeta = (novOpen as unknown as {
          _meta?: { 'com.google.antigravity/ui'?: { entrypoints?: Array<{ type: string; title?: string }> } };
        })._meta?.['com.google.antigravity/ui'];
        assert.deepEqual(
          uiMeta?.entrypoints,
          [{ type: 'aux_pane', title: 'agy-NOV' }],
          'nov_open must keep aux_pane only and omit global so it never occupies the top of the main left sidebar',
        );
      } finally {
        await nov.dispose();
        await client.close().catch(() => undefined);
      }
    });
  });
});
