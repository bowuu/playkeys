import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeServerInput,
  matchesOriginPattern,
  matchesConfiguredServer,
  backfillLegacyServers
} from '../shared/servers.js';
import {
  normalizeHex,
  resolveAccentTokens,
  resolveThemeName
} from '../shared/accents.js';
import {
  resolvePopupShortcuts,
  serializeKeyEvent,
  formatShortcutLabel,
  resolveStepOption,
  SEEK_STEP_OPTIONS,
  DEFAULT_SEEK_STEP
} from '../shared/shortcuts.js';
import {
  isLosslessAudioCodec,
  formatVideoCodec,
  formatAudioCodec,
  formatResolution,
  formatChannels,
  formatBitDepth,
  formatSamplingRate,
  formatBitrate,
  buildQualityPillParts
} from '../shared/media-format.js';
import {
  SETTINGS_SCHEMA_VERSION,
  buildExportPayload,
  findLegacySyncMigrations,
  formatExportFilename,
  normalizeBackgroundStyle,
  normalizeProgressStyle,
  parseAndMigrateImport,
  resolveStoredPrefs
} from '../shared/prefs.js';

describe('shared/servers.js', () => {
  it('normalizes host URLs and rejects IPv6 literals', () => {
    const res = normalizeServerInput('192.168.1.50:32400/web');
    assert.equal(res.pattern, 'http://192.168.1.50/*');
    assert.equal(res.displayName, '192.168.1.50:32400');
    assert.equal(res.displayUrl, 'http://192.168.1.50:32400/web');

    assert.throws(() => normalizeServerInput('http://[::1]:32400'), /IPv6/);
    assert.throws(() => normalizeServerInput('ftp://plex.local'), /Only http and https/);
  });

  it('enforces port isolation in matchesConfiguredServer', () => {
    const srv = {
      pattern: 'http://192.168.1.50/*',
      displayUrl: 'http://192.168.1.50:32400/web'
    };
    assert.equal(matchesOriginPattern('http://192.168.1.50:8080/', srv.pattern), true);
    assert.equal(matchesConfiguredServer('http://192.168.1.50:32400/web/index.html', srv), true);
    assert.equal(matchesConfiguredServer('http://192.168.1.50:8080/', srv), false);
    assert.equal(matchesConfiguredServer('https://192.168.1.50:32400/web', srv), false);
  });

  it('backfills legacy customOrigins entries cleanly without duplicating', () => {
    const existing = [
      { id: 'srv_1', pattern: 'http://10.0.0.5/*', displayUrl: 'http://10.0.0.5:32400' }
    ];
    const merged = backfillLegacyServers(existing, ['http://10.0.0.5/*', 'http://localhost/*']);
    assert.equal(merged.length, 2);
    assert.equal(merged[1].pattern, 'http://localhost/*');
    assert.equal(merged[1].id, 'legacy_http://localhost/*');
  });
});

describe('shared/accents.js', () => {
  it('normalizes short and full hex values', () => {
    assert.equal(normalizeHex('#AbC'), '#aabbcc');
    assert.equal(normalizeHex('invalid', '#123456'), '#123456');
  });

  it('maintains readable contrast on extreme custom accents', () => {
    const lightYellow = resolveAccentTokens('custom', '#fef08a', 'light');
    assert.notEqual(lightYellow.accent, '#fef08a');
    assert.equal(lightYellow.contrast, '#ffffff');

    const oledBlack = resolveAccentTokens('custom', '#050505', 'black');
    assert.notEqual(oledBlack.accent, '#050505');
  });

  it('resolves auto theme against system preference', () => {
    assert.equal(resolveThemeName('auto', true), 'dark');
    assert.equal(resolveThemeName('auto', false), 'light');
    assert.equal(resolveThemeName('black', false), 'black');
  });
});

describe('shared/shortcuts.js', () => {
  it('serializes and formats key combinations', () => {
    assert.equal(serializeKeyEvent({ code: 'ShiftLeft', shiftKey: true }), null);
    assert.equal(
      serializeKeyEvent({ code: 'ArrowLeft', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false }),
      'Shift+ArrowLeft'
    );
    assert.equal(formatShortcutLabel('Shift+ArrowLeft'), 'Shift + ←');
    assert.equal(formatShortcutLabel('KeyW'), 'W');
  });

  it('preserves explicit empty bindings and validates step options', () => {
    const resolved = resolvePopupShortcuts({ playPause: '', volumeUp: 'KeyU' });
    assert.equal(resolved.playPause, '');
    assert.equal(resolved.volumeUp, 'KeyU');
    assert.equal(resolved.next, 'KeyD');

    assert.equal(resolveStepOption(10, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP), 10);
    assert.equal(resolveStepOption(99, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP), DEFAULT_SEEK_STEP);
  });
});

describe('shared/media-format.js', () => {
  it('formats canonical codec, resolution, channel, and audio unit labels', () => {
    assert.equal(formatVideoCodec('H264'), 'H.264');
    assert.equal(formatVideoCodec('h265'), 'HEVC');
    assert.equal(formatVideoCodec('av1'), 'AV1');
    assert.equal(formatAudioCodec('eac3'), 'E-AC-3');
    assert.equal(formatAudioCodec('ac3'), 'AC-3');
    assert.equal(formatAudioCodec('opus'), 'Opus');
    assert.equal(formatAudioCodec('truehd'), 'TrueHD');
    assert.equal(formatAudioCodec('dca-ma'), 'DTS-HD MA');
    assert.equal(formatResolution(1080), '1080p');
    assert.equal(formatResolution(2160), '4K');
    assert.equal(formatChannels(8), '7.1');
    assert.equal(formatChannels(6), '5.1');
    assert.equal(formatChannels(2), '2.0 ch');
    assert.equal(formatChannels(1), 'Mono');
    assert.equal(formatBitDepth(24), '24-bit');
    assert.equal(formatSamplingRate(44100), '44.1 kHz');
    assert.equal(formatSamplingRate(96000), '96 kHz');
    assert.equal(formatSamplingRate(2822400), '2.82 MHz');
    assert.equal(formatBitrate(274), '274 kbps');
    assert.equal(formatBitrate(2900), '2900 kbps');
    assert.equal(formatBitrate(12400), '12.4 Mbps');
  });

  it('builds split lossless pills, compact lossy pills, and channel-aware video pills', () => {
    assert.equal(isLosslessAudioCodec('FLAC'), true);
    assert.equal(isLosslessAudioCodec('ALAC'), true);
    assert.equal(isLosslessAudioCodec('MP3'), false);

    assert.deepEqual(
      buildQualityPillParts({
        hasMedia: true,
        audioCodec: 'FLAC',
        bitDepth: 24,
        samplingRate: 96000,
        bitrate: 2900
      }),
      {
        leftParts: ['24-bit', '96 kHz'],
        rightParts: ['FLAC', '2900 kbps']
      }
    );

    assert.deepEqual(
      buildQualityPillParts({
        hasMedia: true,
        audioCodec: 'OPUS',
        bitDepth: 16,
        samplingRate: 48000,
        bitrate: 192
      }),
      {
        leftParts: [],
        rightParts: ['Opus', '192 kbps']
      }
    );

    assert.deepEqual(
      buildQualityPillParts({
        hasMedia: true,
        videoCodec: 'h264',
        videoHeight: 1080,
        audioCodec: 'aac',
        channels: 2,
        audioBitrate: 128
      }),
      {
        leftParts: ['H.264', '1080p'],
        rightParts: ['AAC', '2.0 ch', '128 kbps']
      }
    );

    assert.deepEqual(
      buildQualityPillParts({
        hasMedia: true,
        videoCodec: 'hevc',
        videoHeight: 2160,
        audioCodec: 'truehd',
        channels: 8,
        audioBitrate: 4200,
        bitDepth: 24,
        samplingRate: 48000
      }),
      {
        leftParts: ['HEVC', '4K'],
        rightParts: ['TrueHD', '7.1', '4200 kbps']
      }
    );
  });
});

describe('shared/prefs.js', () => {
  it('migrates legacy aura and squiggle values to blur and wave baseline', () => {
    assert.equal(normalizeBackgroundStyle('aura'), 'blur');
    assert.equal(normalizeBackgroundStyle('spotlight'), 'spotlight');
    assert.equal(normalizeProgressStyle('squiggle'), 'wave');
    assert.equal(normalizeProgressStyle('minimal'), 'minimal');

    const legacyRaw = {
      popupTheme: 'dark',
      popupBackground: 'aura',
      progressBarStyle: 'squiggle'
    };
    const patch = findLegacySyncMigrations(legacyRaw);
    assert.deepEqual(patch, {
      popupBackground: 'blur',
      progressBarStyle: 'wave'
    });
    assert.equal(findLegacySyncMigrations({ popupBackground: 'blur', progressBarStyle: 'wave' }), null);

    const resolved = resolveStoredPrefs(legacyRaw);
    assert.equal(resolved.popupBackground, 'blur');
    assert.equal(resolved.progressBarStyle, 'wave');
  });

  it('builds schema v2 exports with date-stamped filenames and migrates v1/partial imports safely', () => {
    const fixedDate = new Date(2026, 11, 8, 13, 5, 0);
    assert.equal(formatExportFilename(fixedDate), 'playkeys-settings-2026-12-08.json');

    const exported = buildExportPayload({
      popupBackground: 'aura',
      progressBarStyle: 'squiggle',
      accentColor: 'cyan',
      customServers: [
        { id: 'srv_1', pattern: 'http://192.168.1.50/*', displayName: '192.168.1.50:32400', displayUrl: 'http://192.168.1.50:32400/web', enabled: true }
      ]
    }, fixedDate);
    assert.equal(exported.schemaVersion, SETTINGS_SCHEMA_VERSION);
    assert.equal(exported.settings.popupBackground, 'blur');
    assert.equal(exported.settings.progressBarStyle, 'wave');
    assert.equal(exported.settings.accentColor, 'cyan');

    const v1Import = parseAndMigrateImport(JSON.stringify({
      schemaVersion: 1,
      settings: {
        popupBackground: 'aura',
        progressBarStyle: 'squiggle',
        retiredOptionFromFuture: 'ignored',
        customServers: [{ id: 'srv_1', displayUrl: '192.168.1.50:32400/web' }],
        defaultLaunchServerId: 'deleted_server_id'
      }
    }));
    assert.equal(v1Import.nextSync.popupBackground, 'blur');
    assert.equal(v1Import.nextSync.progressBarStyle, 'wave');
    assert.equal('retiredOptionFromFuture' in v1Import.nextSync, false);
    assert.equal(v1Import.nextSync.defaultLaunchServerId, 'builtin');
    assert.deepEqual(v1Import.candidateOrigins, ['http://192.168.1.50/*']);

    assert.throws(
      () => parseAndMigrateImport(JSON.stringify({ unrelated: true })),
      /No recognized Playkeys settings/
    );
  });
});

describe('background/background.js sender gating', () => {
  it('accepts extension flyout, popout window, and options tab senders while rejecting web content scripts', async () => {
    const prevChrome = globalThis.chrome;
    const messageListeners = [];
    const extId = 'playkeys-test-id';
    globalThis.chrome = {
      runtime: {
        id: extId,
        getURL: (path = '') => `chrome-extension://${extId}/${path}`,
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} }
      },
      storage: {
        onChanged: { addListener: () => {} },
        sync: { get: async () => ({}), set: async () => {} },
        local: { get: async () => ({}) },
        session: { get: async () => ({}), set: async () => {} }
      },
      permissions: {
        onAdded: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        contains: async () => false
      },
      commands: { onCommand: { addListener: () => {} } },
      tabs: { onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} }, query: async () => [] },
      windows: { getAll: async () => [], create: async () => ({ id: null }), update: async () => {} },
      action: { setIcon: async () => {}, setBadgeText: async () => {}, setTitle: async () => {} },
      scripting: { getRegisteredContentScripts: async () => [], registerContentScripts: async () => {} }
    };

    try {
      await import('../background/background.js');
      assert.equal(messageListeners.length, 1);
      const onMessage = messageListeners[0];

      const sendToListener = (msg, sender) =>
        new Promise((resolve) => {
          let settled = false;
          const ret = onMessage(msg, sender, (response) => {
            if (!settled) {
              settled = true;
              resolve({ asyncHandled: ret === true, response });
            }
          });
          if (ret !== true && !settled) {
            settled = true;
            resolve({ asyncHandled: false, response: undefined });
          }
        });

      const flyoutSender = {
        id: extId,
        url: `chrome-extension://${extId}/popup/popup.html`
      };
      const popoutSender = {
        id: extId,
        url: `chrome-extension://${extId}/popup/popup.html?popout=1`,
        tab: { id: 50, url: `chrome-extension://${extId}/popup/popup.html?popout=1` }
      };
      const optionsSender = {
        id: extId,
        url: `chrome-extension://${extId}/options/options.html`,
        tab: { id: 51, url: `chrome-extension://${extId}/options/options.html` }
      };
      const contentScriptSender = {
        id: extId,
        url: 'https://app.plex.tv/desktop/#!/',
        tab: { id: 101, url: 'https://app.plex.tv/desktop/#!/' }
      };
      const iframeContentSender = {
        id: extId,
        url: 'about:blank',
        tab: { id: 101, url: 'https://app.plex.tv/desktop/#!/' }
      };
      const foreignSender = {
        id: 'other-extension-id',
        url: 'chrome-extension://other-extension-id/popup.html'
      };

      const extOnlyTypes = [
        'GET_ACTIVE_PLEX_TAB',
        'SET_PINNED_PLEX_TAB',
        'EXECUTE_PLAYER_ACTION',
        'FOCUS_PLEX_TAB',
        'OPEN_POPOUT_WINDOW',
        'SYNC_CUSTOM_ORIGINS'
      ];

      for (const type of extOnlyTypes) {
        const flyoutRes = await sendToListener({ type }, flyoutSender);
        assert.equal(flyoutRes.asyncHandled, true, `flyout ${type}`);

        const popoutRes = await sendToListener({ type }, popoutSender);
        assert.equal(popoutRes.asyncHandled, true, `popout ${type}`);

        const optionsRes = await sendToListener({ type }, optionsSender);
        assert.equal(optionsRes.asyncHandled, true, `options ${type}`);

        const contentRes = await sendToListener({ type }, contentScriptSender);
        assert.equal(contentRes.asyncHandled, false, `content ${type}`);

        const iframeRes = await sendToListener({ type }, iframeContentSender);
        assert.equal(iframeRes.asyncHandled, false, `iframe ${type}`);

        const foreignRes = await sendToListener({ type }, foreignSender);
        assert.equal(foreignRes.asyncHandled, false, `foreign ${type}`);
      }
    } finally {
      globalThis.chrome = prevChrome;
    }
  });
});
