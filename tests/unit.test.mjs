import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_SERVER_CUSTOM_NAME_LENGTH,
  normalizeServerInput,
  normalizeServerCustomName,
  resolveServerDisplayLabel,
  matchesOriginPattern,
  matchesConfiguredServer,
  backfillLegacyServers,
  isSafeHttpUrl,
  stripUrlCredentialsAndQuery,
  saveCustomServer
} from '../shared/servers.js';
import {
  ACCENT_PRESETS,
  normalizeHex,
  resolveAccentTokens,
  resolveThemeName
} from '../shared/accents.js';
import {
  isBrowserReservedShortcut,
  resolvePopupShortcuts,
  serializeKeyEvent,
  formatShortcutLabel,
  formatSeekStepLabel,
  formatSeekStepPhrase,
  resolveStepOption,
  SEEK_STEP_OPTIONS,
  DEFAULT_SEEK_STEP,
  VOLUME_STEP_OPTIONS,
  DEFAULT_VOLUME_STEP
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

  it('deduplicates same-origin custom servers in saveCustomServer while keeping distinct ports separate', async () => {
    const prevChrome = globalThis.chrome;
    const syncState = { customServers: [], customOrigins: [] };
    globalThis.chrome = {
      storage: {
        sync: {
          get: async (defaults) => ({ ...defaults, ...syncState }),
          set: async (patch) => Object.assign(syncState, patch)
        }
      }
    };
    try {
      await saveCustomServer(normalizeServerInput('http://192.168.1.50:32400'));
      const second = await saveCustomServer(normalizeServerInput('http://192.168.1.50:32400/web'));
      assert.equal(second.updated, true);
      assert.equal(syncState.customServers.length, 1);
      assert.equal(syncState.customServers[0].displayUrl, 'http://192.168.1.50:32400/web');

      const otherPort = await saveCustomServer(normalizeServerInput('http://192.168.1.50:8096/web'));
      assert.equal(otherPort.added, true);
      assert.equal(syncState.customServers.length, 2);

      // Updating an existing server preserves customName unless overridden
      syncState.customServers[0].customName = 'Home NAS';
      const refreshed = await saveCustomServer(normalizeServerInput('http://192.168.1.50:32400/web/index.html'));
      assert.equal(refreshed.updated, true);
      assert.equal(syncState.customServers[0].customName, 'Home NAS');
    } finally {
      globalThis.chrome = prevChrome;
    }
  });

  it('normalizes custom server names and resolves built-in, custom, port-isolated, and legacy labels', () => {
    assert.equal(normalizeServerCustomName('  Home   NAS \n '), 'Home NAS');
    assert.equal(normalizeServerCustomName('   '), '');
    assert.equal(normalizeServerCustomName(null), '');
    assert.equal(
      normalizeServerCustomName('A'.repeat(MAX_SERVER_CUSTOM_NAME_LENGTH + 15)).length,
      MAX_SERVER_CUSTOM_NAME_LENGTH
    );

    const config = {
      builtinServerName: 'Cloud Plex',
      customServers: [
        {
          id: 'srv_1',
          pattern: 'http://192.168.4.99/*',
          displayUrl: 'http://192.168.4.99:32400/web/index.html',
          customName: 'Home NAS'
        },
        {
          id: 'srv_2',
          pattern: 'http://192.168.4.99/*',
          displayUrl: 'http://192.168.4.99:8096/web'
        }
      ],
      customOrigins: ['http://10.0.0.8/*']
    };

    assert.equal(resolveServerDisplayLabel('https://app.plex.tv/desktop/#!/', config), 'Cloud Plex');
    assert.equal(resolveServerDisplayLabel('https://app.plex.tv/desktop/#!/', {}), 'app.plex.tv');
    assert.equal(
      resolveServerDisplayLabel('http://192.168.4.99:32400/web/index.html#!/', config),
      'Home NAS'
    );
    assert.equal(
      resolveServerDisplayLabel('http://192.168.4.99:8096/web', config),
      '192.168.4.99:8096'
    );
    assert.equal(resolveServerDisplayLabel('http://10.0.0.8:32400/web', config), '10.0.0.8:32400');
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

  it('preserves explicit empty bindings, validates step options, and formats seek step labels', () => {
    const resolved = resolvePopupShortcuts({ playPause: '', volumeUp: 'KeyU' });
    assert.equal(resolved.playPause, '');
    assert.equal(resolved.volumeUp, 'KeyU');
    assert.equal(resolved.next, 'KeyD');

    assert.equal(resolveStepOption(10, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP), 10);
    assert.equal(resolveStepOption(60, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP), 60);
    assert.equal(resolveStepOption(120, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP), 120);
    assert.equal(resolveStepOption(180, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP), 180);
    assert.equal(resolveStepOption(99, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP), DEFAULT_SEEK_STEP);

    assert.equal(resolveStepOption(1, VOLUME_STEP_OPTIONS, DEFAULT_VOLUME_STEP), 1);
    assert.equal(resolveStepOption(15, VOLUME_STEP_OPTIONS, DEFAULT_VOLUME_STEP), 15);
    assert.equal(resolveStepOption(20, VOLUME_STEP_OPTIONS, DEFAULT_VOLUME_STEP), 20);
    assert.equal(resolveStepOption(25, VOLUME_STEP_OPTIONS, DEFAULT_VOLUME_STEP), 25);
    assert.equal(resolveStepOption(33, VOLUME_STEP_OPTIONS, DEFAULT_VOLUME_STEP), DEFAULT_VOLUME_STEP);

    assert.equal(formatSeekStepLabel(15), '15s');
    assert.equal(formatSeekStepLabel(60), '1m');
    assert.equal(formatSeekStepLabel(120), '2m');
    assert.equal(formatSeekStepLabel(180), '3m');
    assert.equal(formatSeekStepPhrase(15), '15 seconds');
    assert.equal(formatSeekStepPhrase(60), '1 minute');
    assert.equal(formatSeekStepPhrase(120), '2 minutes');
    assert.equal(formatSeekStepPhrase(180), '3 minutes');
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
    assert.equal(resolved.highlightUnknownTracks, false);
    assert.equal(resolveStoredPrefs({ highlightUnknownTracks: true }).highlightUnknownTracks, true);
    assert.equal(resolveStoredPrefs({ highlightUnknownTracks: 'yes' }).highlightUnknownTracks, false);
  });

  it('builds schema v2 exports with date-stamped filenames and migrates v1/partial imports safely', () => {
    const fixedDate = new Date(2026, 11, 8, 13, 5, 0);
    assert.equal(formatExportFilename(fixedDate), 'playkeys-settings-2026-12-08.json');

    const exported = buildExportPayload({
      popupBackground: 'aura',
      progressBarStyle: 'squiggle',
      accentColor: 'cyan',
      highlightUnknownTracks: true,
      builtinServerName: 'Cloud Plex',
      customServers: [
        { id: 'srv_1', pattern: 'http://192.168.1.50/*', displayName: '192.168.1.50:32400', displayUrl: 'http://192.168.1.50:32400/web', customName: 'Home NAS', enabled: true }
      ]
    }, fixedDate);
    assert.equal(exported.schemaVersion, SETTINGS_SCHEMA_VERSION);
    assert.equal(exported.settings.popupBackground, 'blur');
    assert.equal(exported.settings.progressBarStyle, 'wave');
    assert.equal(exported.settings.accentColor, 'cyan');
    assert.equal(exported.settings.highlightUnknownTracks, true);
    assert.equal(exported.settings.builtinServerName, 'Cloud Plex');
    assert.equal(exported.settings.customServers[0].customName, 'Home NAS');

    const legacyExport = buildExportPayload({
      customServers: [],
      customOrigins: ['http://10.0.0.5/*']
    }, fixedDate);
    assert.equal(legacyExport.settings.customServers.length, 1);
    assert.equal(legacyExport.settings.customServers[0].pattern, 'http://10.0.0.5/*');

    const v1Import = parseAndMigrateImport(JSON.stringify({
      schemaVersion: 1,
      settings: {
        popupBackground: 'aura',
        progressBarStyle: 'squiggle',
        highlightUnknownTracks: true,
        builtinServerName: '  My Plex Web  ',
        retiredOptionFromFuture: 'ignored',
        customServers: [{ id: 'srv_1', displayUrl: '192.168.1.50:32400/web', customName: '  Living Room  ' }],
        defaultLaunchServerId: 'deleted_server_id'
      }
    }));
    assert.equal(v1Import.nextSync.popupBackground, 'blur');
    assert.equal(v1Import.nextSync.progressBarStyle, 'wave');
    assert.equal(v1Import.nextSync.highlightUnknownTracks, true);
    assert.equal(v1Import.nextSync.builtinServerName, 'My Plex Web');
    assert.equal(v1Import.nextSync.customServers[0].customName, 'Living Room');
    assert.equal('retiredOptionFromFuture' in v1Import.nextSync, false);
    assert.equal(v1Import.nextSync.defaultLaunchServerId, 'builtin');
    assert.deepEqual(v1Import.candidateOrigins, ['http://192.168.1.50/*']);

    const dedupImport = parseAndMigrateImport(JSON.stringify({
      schemaVersion: 2,
      settings: {
        customServers: [
          { id: 's1', displayUrl: 'http://192.168.1.50:32400' },
          { id: 's2', displayUrl: 'http://192.168.1.50:32400/web' },
          { id: 's3', displayUrl: 'http://192.168.1.50:8096/web' }
        ]
      }
    }));
    assert.equal(dedupImport.nextSync.customServers.length, 2);
    assert.deepEqual(
      dedupImport.nextSync.customServers.map((s) => s.displayUrl),
      ['http://192.168.1.50:32400', 'http://192.168.1.50:8096/web']
    );

    assert.throws(
      () => parseAndMigrateImport(JSON.stringify({ unrelated: true })),
      /No recognized Playkeys settings/
    );
  });
});

describe('background/background.js sender gating & toggle_popup', () => {
  it('accepts extension flyout, popout window, and options tab senders while rejecting web content scripts', async () => {
    const prevChrome = globalThis.chrome;
    const messageListeners = [];
    const commandListeners = [];
    const tabActivatedListeners = [];
    const tabUpdatedListeners = [];
    const permissionAddedListeners = [];
    const extId = 'playkeys-test-id';

    let mockContexts = [];
    let mockNormalWindows = [];
    let mockPopupWindows = [];
    let mockLastFocused = null;
    let mockTabsById = new Map();
    const syncStore = {};
    const sessionStore = {};
    const sentMessages = [];
    const windowUpdates = [];
    const windowCreates = [];
    const windowRemoves = [];
    const localStorageWrites = [];
    const openPopupCalls = [];
    const tabMessages = [];
    const badgeIconUpdates = [];
    const badgeTextUpdates = [];

    globalThis.chrome = {
      runtime: {
        id: extId,
        getURL: (path = '') => `chrome-extension://${extId}/${path}`,
        getContexts: async () => mockContexts,
        sendMessage: async (msg) => {
          sentMessages.push(msg);
        },
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} }
      },
      storage: {
        onChanged: { addListener: () => {} },
        sync: {
          get: async (d) => ({ ...(typeof d === 'object' && d ? d : {}), ...syncStore }),
          set: async (patch) => {
            Object.assign(syncStore, patch || {});
          }
        },
        local: {
          get: async () => ({}),
          set: async (data) => {
            localStorageWrites.push(data);
          }
        },
        session: {
          get: async (d) => ({ ...(typeof d === 'object' && d ? d : {}), ...sessionStore }),
          set: async (patch) => {
            Object.assign(sessionStore, patch || {});
          },
          remove: async (keys) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete sessionStore[k];
            }
          }
        }
      },
      permissions: {
        onAdded: { addListener: (fn) => permissionAddedListeners.push(fn) },
        onRemoved: { addListener: () => {} },
        contains: async () => false
      },
      commands: { onCommand: { addListener: (fn) => commandListeners.push(fn) } },
      tabs: {
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: (fn) => tabUpdatedListeners.push(fn) },
        onActivated: { addListener: (fn) => tabActivatedListeners.push(fn) },
        get: async (id) => mockTabsById.get(id) || null,
        query: async () => Array.from(mockTabsById.values()),
        sendMessage: async (tabId, msg) => {
          tabMessages.push({ tabId, msg });
          if (msg?.action === 'getState') {
            return { hasMedia: false, isPlaying: false, isPaused: true };
          }
          return { success: true };
        }
      },
      windows: {
        WINDOW_ID_NONE: -1,
        getAll: async (opts = {}) => {
          if (opts.windowTypes?.includes('popup')) return mockPopupWindows;
          return mockNormalWindows;
        },
        getLastFocused: async () => mockLastFocused,
        create: async (opts) => {
          windowCreates.push(opts);
          return { id: null };
        },
        update: async (id, opts) => {
          windowUpdates.push({ id, opts });
        },
        remove: async (id) => {
          windowRemoves.push(id);
        }
      },
      action: {
        setIcon: async (opts) => {
          badgeIconUpdates.push(opts);
        },
        setBadgeText: async (opts) => {
          badgeTextUpdates.push(opts);
        },
        setTitle: async () => {},
        openPopup: async (opts) => {
          openPopupCalls.push(opts);
        }
      },
      scripting: { getRegisteredContentScripts: async () => [], registerContentScripts: async () => {} }
    };

    try {
      await import('../background/background.js');
      assert.equal(messageListeners.length, 1);
      assert.equal(commandListeners.length, 1);
      assert.equal(tabActivatedListeners.length, 1);
      const onMessage = messageListeners[0];
      const onCommand = commandListeners[0];
      const onTabActivated = tabActivatedListeners[0];
      const onTabUpdated = tabUpdatedListeners[0];
      const onPermissionsAdded = permissionAddedListeners[0];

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
        'DOCK_POPOUT_TO_FLYOUT',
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

      // toggle_popup: closes open toolbar flyout without touching popout windows
      mockContexts = [{ contextType: 'POPUP', documentUrl: `chrome-extension://${extId}/popup/popup.html` }];
      await onCommand('toggle_popup');
      assert.deepEqual(sentMessages, [{ type: 'CLOSE_TOOLBAR_POPUP' }]);
      assert.equal(openPopupCalls.length, 0);

      // toggle_popup: opens flyout on focused normal window without calling windows.update
      sentMessages.length = 0;
      mockContexts = [{ contextType: 'POPUP', documentUrl: `chrome-extension://${extId}/popup/popup.html?popout=1` }];
      mockNormalWindows = [{ id: 10, focused: true, state: 'normal' }];
      mockLastFocused = mockNormalWindows[0];
      await onCommand('toggle_popup');
      assert.equal(sentMessages.length, 0);
      assert.equal(windowUpdates.length, 0);
      assert.deepEqual(openPopupCalls, [{ windowId: 10 }]);

      // toggle_popup: focuses visible (non-minimized) unfocused window and opens flyout
      openPopupCalls.length = 0;
      mockContexts = [];
      mockNormalWindows = [{ id: 11, focused: false, state: 'maximized' }];
      mockLastFocused = mockNormalWindows[0];
      await onCommand('toggle_popup');
      assert.deepEqual(windowUpdates, [{ id: 11, opts: { focused: true } }]);
      assert.deepEqual(openPopupCalls, [{ windowId: 11 }]);

      // toggle_popup: ignores when all normal Chrome windows are minimized
      windowUpdates.length = 0;
      openPopupCalls.length = 0;
      mockNormalWindows = [{ id: 12, focused: false, state: 'minimized' }];
      mockLastFocused = mockNormalWindows[0];
      await onCommand('toggle_popup');
      assert.equal(windowUpdates.length, 0);
      assert.equal(openPopupCalls.length, 0);

      // toggle_popout: creates standalone popout window when absent
      windowCreates.length = 0;
      windowUpdates.length = 0;
      mockPopupWindows = [];
      await onCommand('toggle_popout');
      assert.equal(windowCreates.length, 1);
      assert.equal(windowCreates[0].type, 'popup');
      assert.equal(windowCreates[0].width, 386);
      assert.equal(windowCreates[0].height, 588);
      assert.equal(windowCreates[0].url, `chrome-extension://${extId}/popup/popup.html?popout=1`);

      // toggle_popout: restores minimized popout window instead of closing it
      windowUpdates.length = 0;
      mockPopupWindows = [
        {
          id: 77,
          state: 'minimized',
          tabs: [{ url: `chrome-extension://${extId}/popup/popup.html?popout=1` }]
        }
      ];
      await onCommand('toggle_popout');
      assert.deepEqual(windowUpdates, [{ id: 77, opts: { state: 'normal', focused: true } }]);
      assert.equal(windowRemoves.length, 0);

      // toggle_popout: saves bounds and closes open popout window
      mockPopupWindows = [
        {
          id: 77,
          state: 'normal',
          width: 390,
          height: 620,
          left: 120,
          top: 80,
          tabs: [{ url: `chrome-extension://${extId}/popup/popup.html?popout=1` }]
        }
      ];
      await onCommand('toggle_popout');
      assert.deepEqual(localStorageWrites, [
        { popoutBounds: { width: 390, height: 620, left: 120, top: 80 } }
      ]);
      assert.deepEqual(windowRemoves, [77]);

      // DOCK_POPOUT_TO_FLYOUT: saves bounds, closes popout window, and opens toolbar flyout
      localStorageWrites.length = 0;
      windowRemoves.length = 0;
      windowUpdates.length = 0;
      openPopupCalls.length = 0;
      mockNormalWindows = [{ id: 15, focused: false, state: 'normal' }];
      mockLastFocused = mockNormalWindows[0];
      mockPopupWindows = [
        {
          id: 88,
          state: 'normal',
          width: 410,
          height: 640,
          left: 100,
          top: 60,
          tabs: [{ url: `chrome-extension://${extId}/popup/popup.html?popout=1` }]
        }
      ];
      const dockRes = await sendToListener({ type: 'DOCK_POPOUT_TO_FLYOUT' }, popoutSender);
      assert.equal(dockRes.asyncHandled, true);
      assert.deepEqual(localStorageWrites, [
        { popoutBounds: { width: 410, height: 640, left: 100, top: 60 } }
      ]);
      assert.deepEqual(windowRemoves, [88]);
      assert.deepEqual(windowUpdates, [{ id: 15, opts: { focused: true } }]);
      assert.deepEqual(openPopupCalls, [{ windowId: 15 }]);

      // DOCK_POPOUT_TO_FLYOUT: keeps popout window open if no visible normal window exists
      windowRemoves.length = 0;
      openPopupCalls.length = 0;
      mockNormalWindows = [{ id: 16, focused: false, state: 'minimized' }];
      mockLastFocused = mockNormalWindows[0];
      const blockedDockRes = await sendToListener({ type: 'DOCK_POPOUT_TO_FLYOUT' }, popoutSender);
      assert.equal(blockedDockRes.response.success, false);
      assert.equal(blockedDockRes.response.reopenedFlyout, false);
      assert.equal(windowRemoves.length, 0);
      assert.equal(openPopupCalls.length, 0);

      // Pinned discarded tab is cleared and active live Plex tab is selected instead; tabs.onActivated updates focus
      mockTabsById = new Map([
        [201, { id: 201, url: 'https://app.plex.tv/desktop/#!/', title: 'Plex 1', discarded: true, active: false, windowId: 15 }],
        [202, { id: 202, url: 'https://app.plex.tv/desktop/#!/', title: 'Plex 2', discarded: false, active: true, windowId: 15 }],
        [203, { id: 203, url: 'https://app.plex.tv/desktop/#!/', title: 'Plex 3', discarded: false, active: false, windowId: 15 }]
      ]);
      await sendToListener(
        { type: 'PLEX_STATE_UPDATE', state: { hasMedia: true, isPlaying: true, title: 'Playing Song' } },
        { id: extId, url: 'https://app.plex.tv/desktop/#!/', tab: mockTabsById.get(202) }
      );
      await sendToListener({ type: 'SET_PINNED_PLEX_TAB', tabId: 201 }, flyoutSender);
      const activeAfterDiscard = await sendToListener({ type: 'GET_ACTIVE_PLEX_TAB' }, flyoutSender);
      assert.equal(activeAfterDiscard.response.tab.id, 202);
      assert.equal(activeAfterDiscard.response.pinnedTabId, null);

      // stop_playback immediately marks cached state isStopped and sets toolbar icon back to idle
      badgeIconUpdates.length = 0;
      await onCommand('stop_playback');
      assert.ok(tabMessages.some((m) => m.tabId === 202 && m.msg.action === 'stop'));
      const stoppedState = await sendToListener({ type: 'GET_ACTIVE_PLEX_TAB' }, flyoutSender);
      assert.equal(stoppedState.response.state.isStopped, true);
      assert.equal(badgeIconUpdates[badgeIconUpdates.length - 1].path[16], '/icons/icon16.png');

      // tabs.onActivated shifts Priority 3 focus between idle Plex tabs
      await sendToListener(
        { type: 'PLEX_STATE_UPDATE', state: { hasMedia: false, isPlaying: false, isPaused: true } },
        { id: extId, url: 'https://app.plex.tv/desktop/#!/', tab: mockTabsById.get(202) }
      );
      await sendToListener(
        { type: 'PLEX_STATE_UPDATE', state: { hasMedia: false, isPlaying: false, isPaused: true } },
        { id: extId, url: 'https://app.plex.tv/desktop/#!/', tab: mockTabsById.get(203) }
      );
      await onTabActivated({ tabId: 203 });
      await new Promise((r) => setTimeout(r, 10));
      const focusedRes = await sendToListener({ type: 'GET_ACTIVE_PLEX_TAB' }, flyoutSender);
      assert.equal(focusedRes.response.tab.id, 203);

      // tabs.onUpdated discarded=true clears pinned tab state and notifies UI views
      await sendToListener({ type: 'SET_PINNED_PLEX_TAB', tabId: 203 }, flyoutSender);
      sentMessages.length = 0;
      await onTabUpdated(203, { discarded: true }, mockTabsById.get(203));
      assert.equal(sessionStore.pinnedPlexTabId, null);
      assert.ok(sentMessages.some((m) => m.type === 'PLEX_TABS_CHANGED'));

      // permissions.onAdded completes pendingQuickConnectServer even if flyout closed during prompt
      sessionStore.pendingQuickConnectServer = {
        pattern: 'http://192.168.1.77/*',
        displayName: '192.168.1.77:32400',
        displayUrl: 'http://192.168.1.77:32400/web',
        timestamp: Date.now()
      };
      sentMessages.length = 0;
      await onPermissionsAdded({ origins: ['http://192.168.1.77/*'] });
      assert.equal(sessionStore.pendingQuickConnectServer, undefined);
      assert.equal(syncStore.customServers?.length, 1);
      assert.equal(syncStore.customServers[0].pattern, 'http://192.168.1.77/*');
      assert.ok(sentMessages.some((m) => m.type === 'PLEX_TABS_CHANGED'));
    } finally {
      globalThis.chrome = prevChrome;
    }
  });
});

describe('content/main-bridge.js playQueueItem & Redux/DOM resilience', () => {
  it('finds Redux store past deep sibling trees, matches by ratingKey after metadata refresh, and reconciles windowed queues', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const dispatched = [];
    const postedMessages = [];
    const messageListeners = [];

    const store = {
      getState: () => ({
        ui: {
          audioVideoPlayer: {
            serverEntityID: 'server--abc',
            playQueue: {
              playQueueID: 77,
              playQueueTotalCount: 20010,
              playQueueSelectedItemID: 1001,
              playQueueSelectedItemOffset: 0,
              playQueueShuffled: true,
              playQueueItems: ['pqi--1001', 'pqi--1002']
            }
          }
        },
        entities: {
          servers: {
            'server--abc': { uri: 'https://plex.example.test', accessToken: 'tok123' }
          },
          playQueueItems: {
            'pqi--1001': { playQueueItemID: 1001, metadataItem: 'meta--1' },
            'pqi--1002': { playQueueItemID: 1002, metadataItem: 'meta--2' }
          },
          metadataItems: {
            'meta--1': { ratingKey: '501', title: 'Track One', originalTitle: 'Artist A', parentTitle: 'Album A', duration: 180000, type: 'track' },
            'meta--2': { ratingKey: '502', title: 'Refreshed Title', originalTitle: 'Refreshed Artist', parentTitle: 'Album B', duration: 200000, type: 'track' }
          }
        }
      }),
      dispatch: (action) => dispatched.push(action)
    };

    // Build a fiber tree where the first sibling subtree has 350 nodes before <Provider store={store}>
    let heavySibling = { memoizedProps: {}, child: null, sibling: null, return: null };
    let cur = heavySibling;
    for (let i = 0; i < 350; i += 1) {
      const next = { memoizedProps: {}, child: null, sibling: null, return: null };
      cur.child = next;
      cur = next;
    }
    const providerFiber = { memoizedProps: { store }, child: null, sibling: null, return: null };
    const rootFiber = { memoizedProps: {}, child: providerFiber, sibling: heavySibling, return: null };
    const plexEl = { __reactContainer$test: rootFiber, firstElementChild: null };

    const win = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: {
        mediaSession: {
          metadata: null,
          setActionHandler: () => {}
        }
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          MediaContainer: {
            playQueueID: 77,
            playQueuePlaylistTitle: 'All Music',
            playQueueTotalCount: 20010,
            playQueueSelectedItemID: 1001,
            playQueueSelectedItemOffset: 0,
            playQueueShuffled: true,
            Metadata: [
              { playQueueItemID: 1001, ratingKey: '501', title: 'Track One', originalTitle: 'Artist A', parentTitle: 'Album A', duration: 180000, type: 'track' },
              { playQueueItemID: 1002, ratingKey: '502', title: 'Refreshed Title', originalTitle: 'Refreshed Artist', parentTitle: 'Album B', duration: 200000, type: 'track' },
              { playQueueItemID: 1003, ratingKey: '503', title: 'Window Edge Item', originalTitle: 'Artist C', parentTitle: 'Album C', duration: 210000, type: 'track' }
            ]
          }
        })
      }),
      addEventListener: (type, fn) => {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedMessages.push(data)
    };

    const doc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: () => [],
      querySelector: (sel) => (sel === '#plex' ? plexEl : null)
    };

    const context = {
      window: win,
      document: doc,
      Element: { prototype: { setPointerCapture: () => {}, releasePointerCapture: () => {}, hasPointerCapture: () => false } },
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      MouseEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      XMLHttpRequest: { prototype: { open: () => {}, send: () => {} } },
      URL,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(bridgeCode, context);
    const onMsg = messageListeners[0];
    assert.equal(typeof onMsg, 'function');

    const sendBridge = (action, value, requestId) =>
      onMsg({
        source: win,
        data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action, value, requestId }
      });

    // 1. refreshQueue reconciles server response with Redux items so unplayable edge item 1003 is not surfaced
    await sendBridge('refreshQueue', false, 'req-refresh');
    const refreshResp = postedMessages.find((m) => m.requestId === 'req-refresh');
    assert.equal(refreshResp.handled, true);
    assert.deepEqual(
      refreshResp.result.items.map((it) => it.playQueueItemID),
      [1001, 1002]
    );
    assert.equal(refreshResp.result.playQueueTitle, 'All Music');

    // 2. playQueueItem matches by ratingKey even if playQueueItemID was negative and title changed after metadata refresh
    await sendBridge(
      'playQueueItem',
      { playQueueItemID: -2, ratingKey: '502', title: 'Unknown Track', artist: '', index: 1 },
      'req-play'
    );
    const playResp = postedMessages.find((m) => m.requestId === 'req-play');
    assert.equal(playResp.handled, true);
    assert.deepEqual(JSON.parse(JSON.stringify(dispatched)), [
      { type: 'ui/player/playQueue/playItemByIndex', payload: { playerType: 'audioVideo', index: 1 } }
    ]);
  });

  it('DOM fallback selects visible player Play Queue button, dispatches scroll events, and does not minimize open Full Player', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const postedMessages = [];
    const messageListeners = [];
    const clicks = [];
    const dispatchedEvents = [];

    let queueOpened = false;

    const makeBtn = (name, visible = true, extra = {}) => ({
      tagName: 'BUTTON',
      offsetWidth: visible ? 32 : 0,
      offsetHeight: visible ? 32 : 0,
      getClientRects: () => (visible ? [{ left: 10, top: 10, width: 32, height: 32 }] : []),
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 32, height: 32 }),
      getAttribute: (attr) => (attr === 'aria-label' ? name : ''),
      dispatchEvent: () => true,
      click: () => {
        clicks.push(name);
        if (name === 'player-queue') queueOpened = true;
      },
      ...extra
    });

    const hiddenUnrelatedBtn = makeBtn('unrelated-hidden', false);
    const playerQueueBtn = makeBtn('player-queue', true);
    const minimizeBtn = makeBtn('minimize-player', true);
    const rowPlayBtn = makeBtn('Play Target Song', true);

    // Wrap the row fiber 32 hops deep to verify 40-hop fiber traversal works
    let deepRowFiber = {
      memoizedProps: { item: { playQueueItemID: 9999, ratingKey: 'rk-9999', title: 'Target Song' } },
      return: null
    };
    for (let h = 0; h < 32; h += 1) {
      deepRowFiber = { memoizedProps: {}, return: deepRowFiber };
    }

    const rowEl = {
      textContent: 'Target Song Artist X 3:20',
      scrollIntoView: () => {},
      querySelector: (sel) => {
        if (sel.includes('playButton')) return rowPlayBtn;
        if (sel === 'a') return { textContent: 'Target Song' };
        return null;
      },
      __reactFiber$row: deepRowFiber
    };
    rowPlayBtn.parentElement = rowEl;

    const topDummyBtn = makeBtn('Play First Song', true);
    const topDummyEl = {
      textContent: 'First Song Artist 0 2:10',
      scrollIntoView: () => {},
      querySelector: (sel) => {
        if (sel.includes('playButton')) return topDummyBtn;
        if (sel === 'a') return { textContent: 'First Song' };
        return null;
      }
    };
    topDummyBtn.parentElement = topDummyEl;

    const scrollerEl = {
      scrollTop: 0,
      scrollHeight: 1200,
      clientHeight: 300,
      dispatchEvent: (ev) => {
        dispatchedEvents.push(ev.type);
        return true;
      },
      querySelectorAll: () => {
        if (!queueOpened) return [];
        return scrollerEl.scrollTop >= 600 ? [rowPlayBtn] : [topDummyBtn];
      }
    };

    const playerControlsEl = {
      querySelectorAll: (sel) => (sel.includes('playQueue') || sel.includes('Play Queue') ? [playerQueueBtn] : []),
      querySelector: () => null
    };
    const fullPlayerEl = {
      querySelector: () => null,
      querySelectorAll: () => []
    };

    const win = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: {
        mediaSession: {
          metadata: { title: 'Target Song' },
          setActionHandler: () => {}
        }
      },
      addEventListener: (type, fn) => {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedMessages.push(data)
    };

    const doc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: (sel) => {
        if (sel.includes('PlayerControls-')) return [playerControlsEl];
        if (sel.includes('playQueue') || sel.includes('Play Queue')) return [hiddenUnrelatedBtn, playerQueueBtn];
        return [];
      },
      querySelector: (sel) => {
        if (sel.includes('AudioVideoPlayQueue-content-')) return queueOpened ? scrollerEl : null;
        if (sel.includes('Player-fullPlayerContainer-')) return fullPlayerEl;
        if (sel.includes('Minimize Player')) return minimizeBtn;
        return null;
      }
    };

    const context = {
      window: win,
      document: doc,
      Element: { prototype: { setPointerCapture: () => {}, releasePointerCapture: () => {}, hasPointerCapture: () => false } },
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      MouseEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      XMLHttpRequest: { prototype: { open: () => {}, send: () => {} } },
      URL,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(bridgeCode, context);
    const onMsg = messageListeners[0];
    await onMsg({
      source: win,
      data: {
        source: 'PLAYKEYS_CONTENT_SCRIPT',
        action: 'playQueueItem',
        value: { playQueueItemID: 9999, ratingKey: 'rk-9999', title: 'Target Song', artist: 'Artist X', index: 30 },
        requestId: 'req-dom'
      }
    });

    const resp = postedMessages.find((m) => m.requestId === 'req-dom');
    assert.equal(resp.handled, true);
    assert.ok(clicks.includes('player-queue'));
    assert.ok(clicks.includes('Play Target Song'));
    assert.equal(clicks.includes('unrelated-hidden'), false);
    assert.equal(clicks.includes('minimize-player'), false);
    assert.ok(dispatchedEvents.includes('scroll'));
  });

  it('DOM fallback finds minimize button inside Full Player even when PlayerControls precedes it in DOM', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const postedMessages = [];
    const messageListeners = [];
    const clicks = [];
    let queueOpened = false;

    const makeBtn = (name) => ({
      tagName: 'BUTTON',
      offsetWidth: 32,
      offsetHeight: 32,
      getClientRects: () => [{ left: 10, top: 10, width: 32, height: 32 }],
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 32, height: 32 }),
      getAttribute: (attr) => (attr === 'aria-label' ? name : ''),
      dispatchEvent: () => true,
      click: () => {
        clicks.push(name);
        if (name === 'Play Queue') queueOpened = true;
      }
    });

    const openQueueBtn = makeBtn('Play Queue');
    const minimizeBtn = makeBtn('Minimize Player');
    const rowPlayBtn = makeBtn('Play Song One');
    const rowEl = {
      textContent: 'Song One Artist 2:00',
      scrollIntoView: () => {},
      querySelector: (sel) => (sel.includes('playButton') ? rowPlayBtn : sel === 'a' ? { textContent: 'Song One' } : null)
    };
    rowPlayBtn.parentElement = rowEl;

    const scrollerEl = {
      scrollTop: 0,
      scrollHeight: 200,
      clientHeight: 200,
      dispatchEvent: () => true,
      querySelectorAll: () => (queueOpened ? [rowPlayBtn] : [])
    };

    const miniControlsEl = {
      querySelectorAll: (sel) => (sel.includes('Play Queue') ? [openQueueBtn] : []),
      querySelector: () => null
    };
    const fullPlayerEl = {
      querySelector: (sel) => (sel.includes('Minimize Player') ? minimizeBtn : null),
      querySelectorAll: () => []
    };

    const win = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: { mediaSession: { metadata: { title: 'Song One' }, setActionHandler: () => {} } },
      addEventListener: (type, fn) => {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedMessages.push(data)
    };

    const doc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: (sel) => {
        if (sel.includes('PlayerControls-')) return [miniControlsEl];
        if (sel.includes('Play Queue')) return [openQueueBtn];
        return [];
      },
      querySelector: (sel) => {
        if (sel.includes('AudioVideoPlayQueue-content-')) return queueOpened ? scrollerEl : null;
        if (sel.includes('Player-fullPlayerContainer-') && sel.includes('PlayerControls-')) return miniControlsEl;
        if (sel.includes('Player-fullPlayerContainer-')) return queueOpened ? fullPlayerEl : null;
        if (sel.includes('PlayerContainer-')) return miniControlsEl;
        return null;
      }
    };

    const context = {
      window: win,
      document: doc,
      Element: { prototype: { setPointerCapture: () => {}, releasePointerCapture: () => {}, hasPointerCapture: () => false } },
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      MouseEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      XMLHttpRequest: { prototype: { open: () => {}, send: () => {} } },
      URL,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(bridgeCode, context);
    await messageListeners[0]({
      source: win,
      data: {
        source: 'PLAYKEYS_CONTENT_SCRIPT',
        action: 'playQueueItem',
        value: { title: 'Song One', index: 0 },
        requestId: 'req-min'
      }
    });

    const resp = postedMessages.find((m) => m.requestId === 'req-min');
    assert.equal(resp.handled, true);
    assert.ok(clicks.includes('Play Queue'));
    assert.ok(clicks.includes('Play Song One'));
    assert.ok(clicks.includes('Minimize Player'));
  });

  it('clears pendingQueueSelection on next, falls back to Redux when mediaSession metadata is null, and scopes pointer capture spoofing', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const postedMessages = [];
    const messageListeners = [];
    const nativeCaptureCalls = [];
    const spoofedCaptureCalls = [];
    let selectedId = 1001;

    const store = {
      getState: () => ({
        ui: {
          audioVideoPlayer: {
            serverEntityID: 'server--1',
            playQueue: {
              playQueueID: 12,
              playQueueSelectedItemID: selectedId,
              playQueueItems: ['pqi--1001', 'pqi--1002']
            }
          }
        },
        entities: {
          servers: { 'server--1': { uri: 'https://plex.example.test', accessToken: 'tok' } },
          playQueueItems: {
            'pqi--1001': { playQueueItemID: 1001, metadataItem: 'm--1' },
            'pqi--1002': { playQueueItemID: 1002, metadataItem: 'm--2' }
          },
          metadataItems: {
            'm--1': { ratingKey: '1', title: 'Fallback Song', originalTitle: 'Fallback Artist', parentTitle: 'Fallback Album', duration: 150000, type: 'track', thumb: '/thumb/1' },
            'm--2': { ratingKey: '2', title: 'Next Song', originalTitle: 'Next Artist', parentTitle: 'Fallback Album', duration: 150000, type: 'track', thumb: '/thumb/2' }
          }
        }
      }),
      dispatch: () => {}
    };

    const dispatchedSliderEvents = [];
    const sliderThumb = { getAttribute: () => '0' };
    const sliderRoot = {
      getBoundingClientRect: () => ({ left: 10, top: 0, width: 100, height: 20 }),
      contains: (node) => node === sliderThumb,
      dispatchEvent: (ev) => {
        dispatchedSliderEvents.push(ev);
        sliderRoot.setPointerCapture(1);
        unrelatedEl.setPointerCapture(2);
        return true;
      }
    };
    const unrelatedEl = {};
    const ratingContainer = {
      querySelector: (sel) => (sel.includes('ltr') ? sliderRoot : sel.includes('slider') ? sliderThumb : null)
    };
    const plexRoot = { __reactContainer$1: { memoizedProps: { store }, child: null, sibling: null, return: null }, firstElementChild: null };
    const playingMedia = { paused: false, ended: false, readyState: 4, currentTime: 12 };

    const win = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: {
        mediaSession: {
          metadata: null,
          setActionHandler: () => {}
        }
      },
      addEventListener: (type, fn) => {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedMessages.push(data)
    };

    const doc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: (sel) => (sel === 'video, audio' ? [playingMedia] : []),
      querySelector: (sel) => {
        if (sel === '#plex') return plexRoot;
        if (sel.includes('ratingContainer')) return ratingContainer;
        return null;
      }
    };

    function FakeElement() {}
    FakeElement.prototype = {
      setPointerCapture(id) {
        nativeCaptureCalls.push({ el: this, id });
      },
      releasePointerCapture() {},
      hasPointerCapture() {
        return false;
      }
    };
    Object.setPrototypeOf(sliderRoot, FakeElement.prototype);
    Object.setPrototypeOf(unrelatedEl, FakeElement.prototype);

    const context = {
      window: win,
      document: doc,
      Element: FakeElement,
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      MouseEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      XMLHttpRequest: { prototype: { open: () => {}, send: () => {} } },
      URL,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(bridgeCode, context);
    const onMsg = messageListeners[0];
    win.navigator.mediaSession.setActionHandler('nexttrack', () => {
      spoofedCaptureCalls.push('nexttrack');
    });

    // 1. Metadata falls back to Redux during active playback even if mediaSession.metadata is null
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'syncBridge', requestId: 'req-sync' }
    });
    const metaMsg = postedMessages.findLast((m) => m.type === 'METADATA_UPDATE');
    assert.equal(metaMsg.data.title, 'Fallback Song');
    assert.equal(metaMsg.data.artist, 'Fallback Artist');

    // 2. Selecting queue item then triggering 'next' clears pendingQueueSelection so /:timeline updates selectedItemID
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'refreshQueue', value: false, requestId: 'req-q' }
    });
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'playQueueItem', value: { playQueueItemID: 1001, index: 0 }, requestId: 'req-pqi' }
    });
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'next', requestId: 'req-next' }
    });
    win.__PLAYKEYS_ON_NET_PAYLOAD__('https://plex.example.test/:/timeline?playQueueItemID=1002', null);
    const qMsgs = postedMessages.filter((m) => m.type === 'QUEUE_UPDATE');
    assert.equal(qMsgs[qMsgs.length - 1].data.selectedItemID, 1002);

    // 3. setRating spoofs sliderRoot pointer capture without intercepting unrelatedEl.setPointerCapture
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'setRating', value: 8, requestId: 'req-rate' }
    });
    assert.equal(nativeCaptureCalls.some((c) => c.el === unrelatedEl && c.id === 2), true);
    assert.equal(nativeCaptureCalls.some((c) => c.el === sliderRoot), false);

    // 4. setRating(0) targets left of sliderRoot rect.left to clear stars cleanly
    dispatchedSliderEvents.length = 0;
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'setRating', value: 0, requestId: 'req-unrate' }
    });
    const moveEv = dispatchedSliderEvents.find((ev) => ev.type === 'pointermove');
    assert.ok(moveEv && moveEv.clientX < 10, `Expected clientX < 10 for unrating, got ${moveEv?.clientX}`);
  });

  it('extracts Redux audio quality before /playQueues fetch and prefers fresher mediaSession title over stale queue selection', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const postedMessages = [];
    const messageListeners = [];

    const store = {
      getState: () => ({
        ui: {
          audioVideoPlayer: {
            serverEntityID: 'server--1',
            playQueue: {
              playQueueID: 55,
              playQueueSelectedItemID: 1001,
              playQueueItems: ['pqi--1001', 'pqi--1002']
            }
          }
        },
        entities: {
          servers: { 'server--1': { uri: 'https://plex.example.test', accessToken: 'tok' } },
          playQueueItems: {
            'pqi--1001': { playQueueItemID: 1001, metadataItem: 'm--1' },
            'pqi--1002': { playQueueItemID: 1002, metadataItem: 'm--2' }
          },
          metadataItems: {
            'm--1': { ratingKey: '1', title: 'Old Track', originalTitle: 'Old Artist', parentTitle: 'Old Album', duration: 180000, type: 'track', media: ['med--1'] },
            'm--2': { ratingKey: '2', title: 'Fresh Track', originalTitle: 'Fresh Artist', parentTitle: 'Fresh Album', duration: 200000, type: 'track', media: ['med--2'] }
          },
          media: {
            'med--1': { bitrate: 320, audioCodec: 'mp3', parts: ['part--1'] },
            'med--2': { bitrate: 2900, audioCodec: 'flac', parts: ['part--2'] }
          },
          mediaParts: {
            'part--1': { streams: ['st--1'] },
            'part--2': { streams: ['st--2'] }
          },
          mediaStreams: {
            'st--1': { streamType: 2, selected: true, codec: 'mp3', bitrate: 320 },
            'st--2': { streamType: 2, selected: true, codec: 'flac', bitrate: 2900, bitDepth: 24, samplingRate: 96000 }
          }
        }
      }),
      dispatch: () => {}
    };

    const plexRoot = { __reactContainer$1: { memoizedProps: { store }, child: null, sibling: null, return: null }, firstElementChild: null };
    const win = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: {
        mediaSession: {
          metadata: { title: 'Brand New Unsynced Track', artist: 'New Artist', album: 'New Album', artwork: [] },
          setActionHandler: () => {}
        }
      },
      addEventListener: (type, fn) => {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedMessages.push(data)
    };
    const doc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: () => [],
      querySelector: (sel) => (sel === '#plex' ? plexRoot : null)
    };
    const context = {
      window: win,
      document: doc,
      Element: { prototype: { setPointerCapture: () => {}, releasePointerCapture: () => {}, hasPointerCapture: () => false } },
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      MouseEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      XMLHttpRequest: { prototype: { open: () => {}, send: () => {} } },
      URL,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(bridgeCode, context);
    const onMsg = messageListeners[0];

    // 1. Stale Redux/queue selectedItemID (1001 = Old Track) must not overwrite fresher mediaSession title
    const staleMetaMsg = postedMessages.findLast((m) => m.type === 'METADATA_UPDATE');
    assert.equal(staleMetaMsg.data.title, 'Brand New Unsynced Track');
    assert.equal(staleMetaMsg.data.audioCodec, '');

    // 2. When mediaSession switches to Fresh Track matching item 1002 in Redux (via title hint or syncBridge),
    // full lossless specs are extracted from Redux entities even with zero /playQueues network calls
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'syncBridge', requestId: 'req-seed' }
    });
    win.navigator.mediaSession.metadata.title = 'Fresh Track';
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'syncBridge', requestId: 'req-fresh' }
    });
    const freshMetaMsg = postedMessages.findLast((m) => m.type === 'METADATA_UPDATE');
    assert.equal(freshMetaMsg.data.title, 'Fresh Track');
    assert.equal(freshMetaMsg.data.audioCodec, 'FLAC');
    assert.equal(freshMetaMsg.data.bitDepth, 24);
    assert.equal(freshMetaMsg.data.samplingRate, 96000);
    assert.equal(freshMetaMsg.data.bitrate, 2900);
    const qMsg = postedMessages.findLast((m) => m.type === 'QUEUE_UPDATE');
    assert.equal(qMsg.data.items.length, 2);
  });

  it('syncs Play Queue from Redux after next/previous when /:/timeline is delayed without overriding newer /:/timeline updates', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const postedMessages = [];
    const messageListeners = [];
    let selectedId = 1001;
    let currentTrackTitle = 'Song One';

    const store = {
      getState: () => ({
        ui: {
          audioVideoPlayer: {
            serverEntityID: 'server--1',
            playQueue: {
              playQueueID: 77,
              playQueueSelectedItemID: selectedId,
              playQueueItems: ['pqi--1001', 'pqi--1002', 'pqi--1003']
            }
          }
        },
        entities: {
          servers: { 'server--1': { uri: 'https://plex.example.test', accessToken: 'tok' } },
          playQueueItems: {
            'pqi--1001': { playQueueItemID: 1001, metadataItem: 'm--1' },
            'pqi--1002': { playQueueItemID: 1002, metadataItem: 'm--2' },
            'pqi--1003': { playQueueItemID: 1003, metadataItem: 'm--3' }
          },
          metadataItems: {
            'm--1': { ratingKey: '1', title: 'Song One', originalTitle: 'Artist A', parentTitle: 'Album A', duration: 180000, type: 'track', media: [] },
            'm--2': { ratingKey: '2', title: 'Song Two', originalTitle: 'Artist A', parentTitle: 'Album A', duration: 190000, type: 'track', media: [] },
            'm--3': { ratingKey: '3', title: 'Song Three', originalTitle: 'Artist A', parentTitle: 'Album A', duration: 200000, type: 'track', media: [] }
          }
        }
      }),
      dispatch: () => {}
    };

    const plexRoot = { __reactContainer$1: { memoizedProps: { store }, child: null, sibling: null, return: null }, firstElementChild: null };
    const mediaSessionHandlers = new Map();
    const win = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: {
        mediaSession: {
          metadata: { title: currentTrackTitle, artist: 'Artist A', album: 'Album A', artwork: [] },
          setActionHandler: (name, fn) => mediaSessionHandlers.set(name, fn)
        }
      },
      addEventListener: (type, fn) => {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedMessages.push(data)
    };
    const doc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: (sel) => (sel === 'video, audio' ? [{ paused: false, ended: false, readyState: 4, currentTime: 5 }] : []),
      querySelector: (sel) => (sel === '#plex' ? plexRoot : null)
    };

    const context = {
      window: win,
      document: doc,
      Element: function FakeEl() {},
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class {},
      MouseEvent: class {},
      XMLHttpRequest: { prototype: { open: () => {}, send: () => {} } },
      URL,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(bridgeCode, context);
    const onMsg = messageListeners[0];
    win.navigator.mediaSession.setActionHandler('nexttrack', () => {
      selectedId = 1002;
      currentTrackTitle = 'Song Two';
      win.navigator.mediaSession.metadata.title = currentTrackTitle;
    });
    win.navigator.mediaSession.setActionHandler('previoustrack', () => {});

    // Seed initial queue via Redux
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'refreshQueue', value: false, requestId: 'req-seed-q' }
    });
    assert.equal(postedMessages.findLast((m) => m.type === 'QUEUE_UPDATE').data.selectedItemID, 1001);

    // 1. Trigger 'next' when Redux advances to 1002 but no /:/timeline request arrives -> fallback syncs QUEUE_UPDATE to 1002
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'next', requestId: 'req-next-fallback' }
    });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(postedMessages.findLast((m) => m.type === 'QUEUE_UPDATE').data.selectedItemID, 1002);

    // 2. Trigger 'previous' where /:/timeline arrives immediately with 1003 while Redux remains stale at 1002 -> timer must NOT revert 1003
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'previous', requestId: 'req-prev-timeline' }
    });
    win.__PLAYKEYS_ON_NET_PAYLOAD__('https://plex.example.test/:/timeline?playQueueItemID=1003', null);
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(postedMessages.findLast((m) => m.type === 'QUEUE_UPDATE').data.selectedItemID, 1003);
    win.__PLAYKEYS_BRIDGE_DISABLED__ = true;
  });

  it('floors millisecond queue durations to whole seconds across /playQueues, Redux, and DOM fallback (matching player/Plex Web)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const postedMessages = [];
    const messageListeners = [];

    const store = {
      getState: () => ({
        ui: {
          audioVideoPlayer: {
            serverEntityID: 'server--1',
            playQueue: {
              playQueueID: 88,
              playQueueSelectedItemID: 2001,
              playQueueItems: ['pqi--2001', 'pqi--2002', 'pqi--2003']
            }
          }
        },
        entities: {
          servers: { 'server--1': { uri: 'https://plex.example.test', accessToken: 'tok' } },
          playQueueItems: {
            'pqi--2001': { playQueueItemID: 2001, metadataItem: 'm--1' },
            'pqi--2002': { playQueueItemID: 2002, metadataItem: 'm--2' },
            'pqi--2003': { playQueueItemID: 2003, metadataItem: 'm--3' }
          },
          metadataItems: {
            'm--1': { ratingKey: '11', title: 'The Bravery', originalTitle: 'supercell', parentTitle: 'The Bravery', duration: 366750, type: 'track', media: [] },
            'm--2': { ratingKey: '12', title: 'Half Second', originalTitle: 'Artist', parentTitle: 'Album', duration: 180500, type: 'track', media: [] },
            'm--3': { ratingKey: '13', title: 'Media Fallback', originalTitle: 'Artist', parentTitle: 'Album', type: 'track', media: ['med--3'] }
          },
          media: {
            'med--3': { duration: 245999, parts: [] }
          }
        }
      }),
      dispatch: () => {}
    };

    const makeDomRow = (title, text, fiberDurationMs = null) => {
      const playBtn = {
        tagName: 'BUTTON',
        getAttribute: () => `Play ${title}`
      };
      const row = {
        textContent: text,
        querySelectorAll: (sel) => (sel === 'a' ? [{ textContent: title }] : []),
        querySelector: (sel) => {
          if (sel.includes('playButton')) return playBtn;
          if (sel === 'a') return { textContent: title };
          return null;
        },
        __reactFiber$row: fiberDurationMs !== null
          ? { memoizedProps: { item: { playQueueItemID: 3001, ratingKey: '99', title, duration: fiberDurationMs } }, return: null }
          : null
      };
      playBtn.parentElement = row;
      return { row, playBtn };
    };

    const domRow1 = makeDomRow('The Bravery', 'The Bravery supercell 6:06', 366750);
    const domRow2 = makeDomRow('Long Mix', 'Long Mix DJ 1:23:45', null);
    const domScroller = {
      querySelectorAll: (sel) => (sel.includes('playButton') ? [domRow1.playBtn, domRow2.playBtn] : [])
    };

    const plexRoot = { __reactContainer$1: { memoizedProps: { store }, child: null, sibling: null, return: null }, firstElementChild: null };
    const win = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: { mediaSession: { metadata: null, setActionHandler: () => {} } },
      addEventListener: (type, fn) => {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedMessages.push(data)
    };
    const doc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: () => [],
      querySelector: (sel) => (sel === '#plex' ? plexRoot : null)
    };

    const context = {
      window: win,
      document: doc,
      Element: function FakeEl() {},
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class {},
      MouseEvent: class {},
      XMLHttpRequest: { prototype: { open: () => {}, send: () => {} } },
      URL,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(bridgeCode, context);
    const onMsg = messageListeners[0];

    // 1. Redux queue path floors sub-second ms (366750 -> 366, 180500 -> 180, media fallback 245999 -> 245)
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'refreshQueue', value: false, requestId: 'req-redux-dur' }
    });
    const reduxResp = postedMessages.find((m) => m.requestId === 'req-redux-dur');
    assert.deepEqual(
      reduxResp.result.items.map((it) => it.duration),
      [366, 180, 245]
    );

    // 2. /playQueues network JSON path also floors sub-second ms
    win.__PLAYKEYS_ON_NET_PAYLOAD__('https://plex.example.test/playQueues/88?X-Plex-Token=tok', {
      MediaContainer: {
        playQueueID: 88,
        playQueueSelectedItemID: 2001,
        Metadata: [
          { playQueueItemID: 2001, ratingKey: '11', title: 'The Bravery', duration: 366750, type: 'track' },
          { playQueueItemID: 2002, ratingKey: '12', title: 'Half Second', duration: 180500, type: 'track' },
          { playQueueItemID: 2003, ratingKey: '13', title: 'Media Fallback', duration: 245999, type: 'track' }
        ]
      }
    });
    const netQueue = postedMessages.findLast((m) => m.type === 'QUEUE_UPDATE').data;
    assert.deepEqual(
      netQueue.items.map((it) => it.duration),
      [366, 180, 245]
    );

    // 3. DOM scraping fallback floors fiberItem.duration and parses h:mm:ss text durations
    win.__PLAYKEYS_BRIDGE_DISABLED__ = true;
    const postedDom = [];
    const domListeners = [];
    const domWin = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: { mediaSession: { metadata: null, setActionHandler: () => {} } },
      addEventListener: (type, fn) => {
        if (type === 'message') domListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedDom.push(data)
    };
    const domDoc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: () => [],
      querySelector: (sel) => (sel.includes('AudioVideoPlayQueue-content-') ? domScroller : null)
    };
    const domContext = {
      ...context,
      window: domWin,
      document: domDoc
    };
    domWin.window = domWin;
    vm.runInNewContext(bridgeCode, domContext);
    await domListeners[0]({
      source: domWin,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'refreshQueue', value: false, requestId: 'req-dom-dur' }
    });
    const domResp = postedDom.find((m) => m.requestId === 'req-dom-dur');
    assert.deepEqual(
      Array.from(domResp.result.items, (it) => it.duration),
      [366, 5025]
    );
    domWin.__PLAYKEYS_BRIDGE_DISABLED__ = true;
  });

  it('prevents out-of-order /:/timeline, state=stopped, and stale /playQueues refreshes from jumping selection back during prev/next switches', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const postedMessages = [];
    const messageListeners = [];
    let reduxSelectedId = 1003;
    let serverSelectedId = 1003;
    let currentTitle = 'Love Trap Muchu';

    const store = {
      getState: () => ({
        ui: {
          audioVideoPlayer: {
            serverEntityID: 'server--1',
            playQueue: {
              playQueueID: 99,
              playQueueSelectedItemID: reduxSelectedId,
              playQueueItems: ['pqi--1001', 'pqi--1002', 'pqi--1003']
            }
          }
        },
        entities: {
          servers: { 'server--1': { uri: 'https://plex.example.test', accessToken: 'tok' } },
          playQueueItems: {
            'pqi--1001': { playQueueItemID: 1001, metadataItem: 'm--1' },
            'pqi--1002': { playQueueItemID: 1002, metadataItem: 'm--2' },
            'pqi--1003': { playQueueItemID: 1003, metadataItem: 'm--3' }
          },
          metadataItems: {
            'm--1': { ratingKey: '1', title: 'Madara', originalTitle: 'REIRIE', parentTitle: 'Album', duration: 197000, type: 'track' },
            'm--2': { ratingKey: '2', title: 'Stairway Generation', originalTitle: 'Base Ball Bear', parentTitle: 'Album', duration: 214000, type: 'track' },
            'm--3': { ratingKey: '3', title: 'Love Trap Muchu', originalTitle: 'MAISONdes', parentTitle: 'Album', duration: 205000, type: 'track' }
          }
        }
      }),
      dispatch: () => {}
    };

    const plexRoot = { __reactContainer$1: { memoizedProps: { store }, child: null, sibling: null, return: null }, firstElementChild: null };
    const mediaSessionHandlers = new Map();
    const deferredInFlightResolvers = [];

    const win = {
      location: { origin: 'https://app.plex.tv', hash: '' },
      navigator: {
        mediaSession: {
          metadata: { title: currentTitle, artist: 'MAISONdes', album: 'Album', artwork: [] },
          setActionHandler: (name, fn) => mediaSessionHandlers.set(name, fn)
        }
      },
      fetch: (url) => {
        if (String(url).includes('/:/timeline')) {
          return new Promise((resolve) => {
            deferredInFlightResolvers.push(() => resolve({ ok: true }));
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({
            MediaContainer: {
              playQueueID: 99,
              playQueueSelectedItemID: serverSelectedId,
              playQueueSelectedItemOffset: serverSelectedId === 1002 ? 1 : 2,
              Metadata: [
                { playQueueItemID: 1001, ratingKey: '1', title: 'Madara', originalTitle: 'REIRIE', parentTitle: 'Album', duration: 197000, type: 'track' },
                { playQueueItemID: 1002, ratingKey: '2', title: 'Stairway Generation', originalTitle: 'Base Ball Bear', parentTitle: 'Album', duration: 214000, type: 'track' },
                { playQueueItemID: 1003, ratingKey: '3', title: 'Love Trap Muchu', originalTitle: 'MAISONdes', parentTitle: 'Album', duration: 205000, type: 'track' }
              ]
            }
          })
        });
      },
      addEventListener: (type, fn) => {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      postMessage: (data) => postedMessages.push(data)
    };

    const doc = {
      hidden: false,
      head: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      getElementById: () => null,
      querySelectorAll: (sel) => (sel === 'video, audio' ? [{ paused: false, ended: false, readyState: 4, currentTime: 2 }] : []),
      querySelector: (sel) => (sel === '#plex' ? plexRoot : null)
    };

    const context = {
      window: win,
      document: doc,
      Element: function FakeEl() {},
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class {},
      MouseEvent: class {},
      XMLHttpRequest: { prototype: { open: () => {}, send: () => {} } },
      URL,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(bridgeCode, context);
    const onMsg = messageListeners[0];
    win.navigator.mediaSession.setActionHandler('previoustrack', () => {
      currentTitle = 'Stairway Generation';
      win.navigator.mediaSession.metadata.title = currentTitle;
    });
    win.navigator.mediaSession.setActionHandler('nexttrack', () => {
      reduxSelectedId = 1003;
      serverSelectedId = 1003;
      currentTitle = 'Love Trap Muchu';
      win.navigator.mediaSession.metadata.title = currentTitle;
    });

    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'refreshQueue', value: false, requestId: 'req-seed' }
    });
    assert.equal(postedMessages.findLast((m) => m.type === 'QUEUE_UPDATE').data.selectedItemID, 1003);

    // Start an in-flight /:/timeline heartbeat for 1003 BEFORE pressing previous
    const oldHeartbeatPromise = win.fetch('https://plex.example.test/:/timeline?state=playing&playQueueItemID=1003&X-Plex-Token=tok');

    // Trigger previous -> transitions via /:/timeline to 1002 while Redux & server still lag at 1003
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'previous', requestId: 'req-prev' }
    });
    const stopOldPromise = win.fetch('https://plex.example.test/:/timeline?state=stopped&playQueueItemID=1003&X-Plex-Token=tok');
    const playNewPromise = win.fetch('https://plex.example.test/:/timeline?state=playing&playQueueItemID=1002&X-Plex-Token=tok');

    // Complete new track timeline first, then resolve stale old heartbeat & outgoing stopped timeline
    deferredInFlightResolvers[2]();
    await playNewPromise;
    deferredInFlightResolvers[0]();
    await oldHeartbeatPromise;
    deferredInFlightResolvers[1]();
    await stopOldPromise;

    assert.equal(postedMessages.findLast((m) => m.type === 'QUEUE_UPDATE').data.selectedItemID, 1002);

    // Wait past scheduleTrackCommandQueueSync (200ms) + scheduleQueueRefresh (350ms) while Redux & server still return stale 1003
    await new Promise((r) => setTimeout(r, 420));
    const qUpdatesAfterPrev = postedMessages.filter((m) => m.type === 'QUEUE_UPDATE').map((m) => m.data.selectedItemID);
    assert.equal(qUpdatesAfterPrev[qUpdatesAfterPrev.length - 1], 1002);
    assert.equal(qUpdatesAfterPrev.slice(1).includes(1003), false, `Selection jumped back to 1003: ${JSON.stringify(qUpdatesAfterPrev)}`);

    // Now switch back via 'next' (1002 -> 1003) and verify old transition lock clears cleanly
    await onMsg({
      source: win,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'next', requestId: 'req-next' }
    });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(postedMessages.findLast((m) => m.type === 'QUEUE_UPDATE').data.selectedItemID, 1003);
    win.__PLAYKEYS_BRIDGE_DISABLED__ = true;
  });
});

describe('content/content.js authorization, fallbacks & seek accumulation', () => {
  async function loadContentScript({ authorized = true, media = null, buttons = {} } = {}) {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const code = fs.readFileSync(path.resolve('content/content.js'), 'utf8');

    const runtimeListeners = [];
    const windowListeners = new Map();
    const sentRuntimeMessages = [];
    const postedWindowMessages = [];
    let observerDisconnected = false;

    const doc = {
      querySelectorAll: (sel) => (sel === 'video, audio' && media ? [media] : []),
      querySelector: (sel) => {
        if (sel === '#plex') return { nodeType: 1 };
        for (const [key, btn] of Object.entries(buttons)) {
          if (sel.toLowerCase().includes(key.toLowerCase())) return btn;
        }
        return null;
      }
    };

    const win = {
      location: { origin: 'https://app.plex.tv', href: 'https://app.plex.tv/desktop/#!/' },
      addEventListener: (type, fn) => {
        const list = windowListeners.get(type) || [];
        list.push(fn);
        windowListeners.set(type, list);
      },
      removeEventListener: (type, fn) => {
        const list = windowListeners.get(type) || [];
        windowListeners.set(type, list.filter((f) => f !== fn));
      },
      postMessage: (data) => postedWindowMessages.push(data)
    };

    const chromeMock = {
      runtime: {
        id: 'playkeys-test-id',
        onMessage: {
          addListener: (fn) => runtimeListeners.push(fn),
          removeListener: (fn) => {
            const idx = runtimeListeners.indexOf(fn);
            if (idx !== -1) runtimeListeners.splice(idx, 1);
          }
        },
        sendMessage: async (msg) => {
          sentRuntimeMessages.push(msg);
          if (msg?.type === 'VERIFY_PLEX_TAB') {
            return { authorized };
          }
          return { received: true };
        }
      }
    };

    const context = {
      window: win,
      document: doc,
      chrome: chromeMock,
      crypto: { randomUUID: () => `uuid-${postedWindowMessages.length + 1}` },
      MutationObserver: class {
        observe() {}
        disconnect() {
          observerDisconnected = true;
        }
      },
      Event: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      MouseEvent: class { constructor(type, init = {}) { this.type = type; this.clientX = init.clientX; } },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      console
    };
    win.window = win;

    vm.runInNewContext(code, context);
    return {
      win,
      runtimeListeners,
      windowListeners,
      sentRuntimeMessages,
      postedWindowMessages,
      isObserverDisconnected: () => observerDisconnected
    };
  }

  it('tears down and disables bridge when VERIFY_PLEX_TAB rejects authorization', async () => {
    const env = await loadContentScript({ authorized: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.runtimeListeners.length, 0);
    assert.equal(
      env.postedWindowMessages.some((m) => m.action === '__disableBridge__'),
      true
    );
  });

  it('falls back to HTML5 media, accumulates rapid seekBy steps, and marks stop as isStopped', async () => {
    let clickCount = 0;
    const media = {
      paused: true,
      ended: false,
      muted: false,
      volume: 0.8,
      readyState: 4,
      currentTime: 20,
      duration: 200,
      currentSrc: 'blob:https://app.plex.tv/123',
      closest: () => ({}),
      addEventListener: () => {},
      removeEventListener: () => {},
      play: async () => {
        clickCount += 1;
        media.paused = false;
      },
      pause: () => {
        media.paused = true;
      }
    };

    const env = await loadContentScript({ authorized: true, media });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.runtimeListeners.length, 1);
    const onRuntimeMsg = env.runtimeListeners[0];

    const callAction = (action, value) =>
      new Promise((resolve) => {
        const ret = onRuntimeMsg({ action, value }, {}, resolve);
        if (ret !== true) {
          // synchronous response already sent
        }
      });

    // Bridge has no responder -> dispatchToBridge times out after 600ms -> falls back to HTML5 media.play()
    const playRes = await callAction('playPause');
    assert.equal(playRes.success, true);
    assert.equal(playRes.method, 'html5-media');
    assert.equal(clickCount, 1);
    assert.equal(media.paused, false);

    // Rapid seekBy calls accumulate using pendingSeekTarget even before media.currentTime settles
    const seek1 = await callAction('seekBy', 15);
    assert.equal(seek1.currentTime, 35);
    const seek2 = await callAction('seekBy', 15);
    assert.equal(seek2.currentTime, 50);

    // Rapid volumeUp calls accumulate using pendingVolumeTarget before media.volume settles
    const vol1 = await callAction('volumeUp', 0.05);
    assert.equal(vol1.volume, 0.85);
    const vol2 = await callAction('volumeUp', 0.05);
    assert.equal(vol2.volume, 0.9);
    const vol3 = await callAction('volumeDown', 0.1);
    assert.equal(vol3.volume, 0.8);

    // Stop marks isStopped: true in getState
    await callAction('stop');
    const stateAfterStop = await callAction('getState');
    assert.equal(stateAfterStop.isStopped, true);
    assert.equal(stateAfterStop.isPlaying, false);
  });
});

describe('Audit regression guards (v1.8.0)', () => {
  it('sanitizes whitespace, oversized, and duplicate imported server IDs in shared/prefs.js', () => {
    const oversizedId = `id_${'x'.repeat(120)}`;
    const parsed = parseAndMigrateImport(JSON.stringify({
      schemaVersion: 2,
      settings: {
        customServers: [
          { id: '  dup_id  ', displayUrl: 'http://192.168.1.10:32400/web' },
          { id: 'dup_id', displayUrl: 'http://192.168.1.11:32400/web' },
          { id: '   ', displayUrl: 'http://192.168.1.12:32400/web' },
          { id: oversizedId, displayUrl: 'http://192.168.1.13:32400/web' }
        ]
      }
    }));
    const ids = parsed.nextSync.customServers.map((s) => s.id);
    assert.equal(ids.length, 4);
    assert.equal(ids[0], 'dup_id');
    assert.notEqual(ids[1], 'dup_id');
    assert.ok(ids[2].startsWith('srv_'));
    assert.equal(ids[3].length, 80);
    assert.equal(new Set(ids).size, 4);
  });

  it('keeps content.js playPause from matching Play Queue / Playlist buttons and recovers on BFCache pageshow', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const contentCode = fs.readFileSync(path.resolve('content/content.js'), 'utf8');

    const sentRuntimeMsgs = [];
    const postedWindowMsgs = [];
    const windowListeners = new Map();
    const clickLog = [];

    const makeBtn = (label) => ({
      tagName: 'BUTTON',
      dataset: {},
      className: '',
      classList: { contains: () => false },
      offsetParent: {},
      offsetWidth: 32,
      offsetHeight: 32,
      getAttribute: (name) => (name === 'aria-label' ? label : null),
      getClientRects: () => [{ width: 32, height: 32 }],
      checkVisibility: () => true,
      matches: (sel) => {
        if (sel.includes('aria-label="Play"')) return label === 'Play';
        if (sel.includes('aria-label^="Play "')) {
          return /^Play /i.test(label) && !/Queue|Playlist|Autoplay/i.test(label);
        }
        return false;
      },
      querySelector: () => null,
      dispatchEvent: () => true,
      click: () => clickLog.push(label),
      focus: () => {}
    });

    const playQueueBtn = makeBtn('Play Queue');
    const playlistBtn = makeBtn('Play Playlist');
    const realPlayBtn = makeBtn('Play');
    let onRuntimeMsg = null;

    const sandbox = {
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      Promise,
      Date,
      Math,
      Number,
      Boolean,
      Array,
      Map,
      Set,
      Object,
      URL,
      Element: class {},
      MutationObserver: class { observe() {} disconnect() {} },
      Event: class { constructor(type) { this.type = type; } },
      MouseEvent: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type) { this.type = type; } },
      navigator: { mediaSession: { metadata: null } },
      location: { href: 'https://app.plex.tv/desktop/#!/', origin: 'https://app.plex.tv' },
      document: {
        body: { innerText: '' },
        documentElement: {},
        querySelector: () => null,
        querySelectorAll: (sel) => {
          if (sel === 'video, audio' || sel === '[class*="PlayerControls-"], [class*="PlayerContainer-"]') return [];
          return [playQueueBtn, playlistBtn, realPlayBtn];
        }
      },
      chrome: {
        runtime: {
          id: 'test-ext',
          onMessage: { addListener: (fn) => { onRuntimeMsg = fn; } },
          sendMessage: async (msg) => {
            sentRuntimeMsgs.push(msg);
            if (msg.type === 'VERIFY_PLEX_TAB') return { authorized: true };
            return { received: true };
          }
        }
      }
    };
    sandbox.window = {
      location: sandbox.location,
      navigator: sandbox.navigator,
      document: sandbox.document,
      addEventListener: (ev, fn) => {
        const list = windowListeners.get(ev) || [];
        list.push(fn);
        windowListeners.set(ev, list);
      },
      removeEventListener: (ev, fn) => {
        windowListeners.set(ev, (windowListeners.get(ev) || []).filter((f) => f !== fn));
      },
      postMessage: (msg) => postedWindowMsgs.push(msg)
    };
    vm.runInNewContext(contentCode, sandbox);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(onRuntimeMsg);

    const res = await new Promise((resolve) => onRuntimeMsg({ action: 'playPause' }, {}, resolve));
    assert.equal(res.success, true);
    assert.deepEqual(clickLog, ['Play']);

    sentRuntimeMsgs.length = 0;
    postedWindowMsgs.length = 0;
    for (const fn of windowListeners.get('pageshow') || []) {
      fn({ persisted: true });
    }
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(postedWindowMsgs.some((m) => m.action === 'syncBridge'));
    assert.ok(sentRuntimeMsgs.some((m) => m.type === 'PLEX_STATE_UPDATE'));
  });

  it('guards main-bridge epoch sync across upgrades, cross-server token isolation, active playQueueID, and non-muted 0% volume', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const posted = [];
    const volClicks = [];
    const activeMedia = {
      paused: false,
      ended: false,
      muted: false,
      readyState: 4,
      currentTime: 5,
      duration: 100,
      volume: 0
    };
    const volBtn = {
      getAttribute: (n) => (n === 'aria-label' ? 'Mute' : null),
      click: () => volClicks.push('mute-clicked')
    };
    const slider = {
      className: { baseVal: '' },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 10 }),
      querySelector: () => ({ getAttribute: (n) => (n === 'aria-valuenow' ? '0' : null) }),
      dispatchEvent: () => true,
      setPointerCapture: () => {},
      releasePointerCapture: () => {}
    };

    const reduxState = {
      ui: {
        audioVideoPlayer: {
          serverEntityID: 'server--A',
          playQueue: { playQueueID: 55, playQueueSelectedItemID: 101, playQueueItems: [] }
        }
      },
      entities: {
        servers: {
          'server--A': { uri: 'http://server-a:32400', accessToken: 'TOKEN_A', machineIdentifier: 'A' },
          'server--B': { uri: 'http://server-b:32400', accessToken: 'TOKEN_B', machineIdentifier: 'B' }
        },
        playQueueItems: {},
        metadataItems: {},
        media: {},
        mediaParts: {},
        mediaStreams: {}
      }
    };
    const store = { getState: () => reduxState, dispatch: () => {} };
    const plexEl = { __reactFiber$1: { memoizedProps: { store }, return: null, child: null, sibling: null } };

    const msgListeners = [];
    const origFetchCalls = [];
    const sandbox = {
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      Promise,
      Date,
      Math,
      Number,
      Boolean,
      String,
      Array,
      Map,
      Set,
      Object,
      JSON,
      URL,
      parseFloat,
      parseInt,
      encodeURIComponent,
      navigator: { mediaSession: { metadata: null, setActionHandler: () => {} } },
      location: { href: 'https://app.plex.tv/desktop/#!/', origin: 'https://app.plex.tv', hash: '#!/server/other' },
      document: {
        body: {},
        getElementById: () => null,
        querySelector: (sel) => {
          if (sel === '#plex') return plexEl;
          if (sel.includes('volumeSlider')) return slider;
          if (sel.includes('volumeButton')) return volBtn;
          return null;
        },
        querySelectorAll: (sel) => (sel === 'video, audio' ? [activeMedia] : [])
      },
      PointerEvent: class { constructor(type) { this.type = type; } },
      MouseEvent: class { constructor(type) { this.type = type; } },
      Element: class { setPointerCapture() {} releasePointerCapture() {} },
      XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
      fetch: async (url) => {
        origFetchCalls.push(url);
        return {
          ok: true,
          clone() { return this; },
          json: async () => ({
            MediaContainer: {
              playQueueID: url.includes('/playQueues/999') ? 999 : 55,
              playQueueSelectedItemID: 101,
              playQueueTotalCount: 1,
              Metadata: [{ playQueueItemID: 101, ratingKey: '1', title: url.includes('/playQueues/999') ? 'WRONG QUEUE' : 'ACTIVE QUEUE' }]
            }
          })
        };
      }
    };
    sandbox.window = {
      location: sandbox.location,
      navigator: sandbox.navigator,
      document: sandbox.document,
      fetch: sandbox.fetch,
      XMLHttpRequest: sandbox.XMLHttpRequest,
      addEventListener: (ev, fn) => { if (ev === 'message') msgListeners.push(fn); },
      removeEventListener: () => {},
      postMessage: (msg) => posted.push(msg)
    };

    vm.runInNewContext(bridgeCode, sandbox);
    assert.ok(sandbox.window.__PLAYKEYS_BRIDGE_STATE__);
    const sharedState = sandbox.window.__PLAYKEYS_BRIDGE_STATE__;

    // Simulate a bridged fetch capturing Server A token and active playQueue 55
    await sandbox.window.fetch('http://server-a:32400/playQueues/55?own=1&X-Plex-Token=TOKEN_A');
    await new Promise((r) => setTimeout(r, 20));

    // Background GET for a different queue (999) must NOT overwrite active queue 55
    const beforeCount = posted.filter((m) => m.type === 'QUEUE_UPDATE').length;
    await sandbox.window.fetch('http://server-a:32400/playQueues/999?own=1&X-Plex-Token=TOKEN_A');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(posted.filter((m) => m.type === 'QUEUE_UPDATE').length, beforeCount);

    // Switch Redux server to B (without accessToken) -> must NOT pair Server B origin with TOKEN_A
    reduxState.entities.servers['server--B'].accessToken = '';
    reduxState.ui.audioVideoPlayer.serverEntityID = 'server--B';
    sandbox.window.__PLAYKEYS_ON_NET_PAYLOAD__(
      'http://server-b:32400/playQueues/55?own=1',
      { MediaContainer: { playQueueID: 55, playQueueSelectedItemID: 101, Metadata: [{ playQueueItemID: 101, title: 'B Track', thumb: '/thumb/b' }] } },
      { method: 'GET' }
    );
    const latestQueueMsg = [...posted].reverse().find((m) => m.type === 'QUEUE_UPDATE');
    assert.ok(!(latestQueueMsg?.data?.items?.[0]?.artworkUrl || '').includes('TOKEN_A'));

    // Re-inject with a bumped version: shared epochs stay synced
    const bumpedCode = bridgeCode.replace(/const BRIDGE_VERSION = \d+;/, 'const BRIDGE_VERSION = 999;');
    vm.runInNewContext(bumpedCode, sandbox);
    assert.equal(sandbox.window.__PLAYKEYS_BRIDGE_STATE__, sharedState);
    const prevSeq = sharedState.timelineDispatchSeq;
    await sandbox.window.fetch('http://server-b:32400/:/timeline?playQueueItemID=101&state=playing');
    assert.equal(sharedState.timelineDispatchSeq, prevSeq + 1);

    // Non-muted video at 0% volume (aria-valuenow="0") must NOT click mute toggle button
    const onMsg = msgListeners[msgListeners.length - 1];
    await onMsg({ source: sandbox.window, data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'setVolume', value: 0.5, requestId: 'v1' } });
    assert.equal(volClicks.length, 0);
  });

  it('persists cleared dead tabs, matches pendingUrl popouts, and clears revoked tabs on permissions.onRemoved', async () => {
    const prevChrome = globalThis.chrome;
    const extId = 'playkeys-reg-test';
    const messageListeners = [];
    const commandListeners = [];
    const permRemovedListeners = [];
    const sessionStore = {
      sessionTabStates: {
        901: { hasMedia: true, isPlaying: true, title: 'Revoked Track' },
        902: { hasMedia: true, isPlaying: true, title: 'Dead Tab Track' }
      },
      lastActivePlexTabId: 901,
      pinnedPlexTabId: 901
    };
    const syncStore = {
      customServers: [{ id: 's1', pattern: 'http://192.168.1.90/*', displayUrl: 'http://192.168.1.90:32400/web', enabled: true }],
      customOrigins: ['http://192.168.1.90/*'],
      builtinServerEnabled: true
    };
    let granted = true;
    let sessionSets = 0;
    const windowUpdates = [];
    const windowCreates = [];
    const mockTabs = new Map([
      [901, { id: 901, url: 'http://192.168.1.90:32400/web', title: 'Local Plex', discarded: false }]
    ]);
    const mockPopupWindows = [
      { id: 555, state: 'normal', tabs: [{ url: '', pendingUrl: `chrome-extension://${extId}/popup/popup.html?popout=1` }] }
    ];

    globalThis.chrome = {
      runtime: {
        id: extId,
        getURL: (p = '') => `chrome-extension://${extId}/${p}`,
        getContexts: async () => [],
        sendMessage: async () => {},
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} }
      },
      storage: {
        onChanged: { addListener: () => {} },
        sync: {
          get: async (d) => ({ ...(typeof d === 'object' && d ? d : {}), ...syncStore }),
          set: async (p) => Object.assign(syncStore, p)
        },
        local: { get: async () => ({}), set: async () => {} },
        session: {
          get: async (d) => ({ ...(typeof d === 'object' && d ? d : {}), ...sessionStore }),
          set: async (p) => { sessionSets += 1; Object.assign(sessionStore, p); },
          remove: async (k) => { for (const key of Array.isArray(k) ? k : [k]) delete sessionStore[key]; }
        }
      },
      permissions: {
        onAdded: { addListener: () => {} },
        onRemoved: { addListener: (fn) => permRemovedListeners.push(fn) },
        contains: async () => granted
      },
      commands: { onCommand: { addListener: (fn) => commandListeners.push(fn) } },
      tabs: {
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: () => {} },
        onActivated: { addListener: () => {} },
        get: async (id) => mockTabs.get(id) || null,
        query: async () => Array.from(mockTabs.values()),
        sendMessage: async () => ({ success: true })
      },
      windows: {
        WINDOW_ID_NONE: -1,
        getAll: async (opts = {}) => (opts.windowTypes?.includes('popup') ? mockPopupWindows : []),
        getLastFocused: async () => null,
        create: async (opts) => { windowCreates.push(opts); return { id: 999 }; },
        update: async (id, opts) => { windowUpdates.push({ id, opts }); },
        remove: async () => {}
      },
      action: { setIcon: async () => {}, setBadgeText: async () => {}, setTitle: async () => {}, openPopup: async () => {} },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        unregisterContentScripts: async () => {},
        updateContentScripts: async () => {}
      }
    };

    try {
      await import(`../background/background.js?reg=${Date.now()}`);
      const onMessage = messageListeners[0];
      const onPermRemoved = permRemovedListeners[0];
      const flyoutSender = { id: extId, url: `chrome-extension://${extId}/popup/popup.html` };

      // OPEN_POPOUT_WINDOW reuses window matching pendingUrl instead of creating duplicate
      const openRes = await new Promise((resolve) => onMessage({ type: 'OPEN_POPOUT_WINDOW' }, flyoutSender, resolve));
      assert.equal(openRes.reused, true);
      assert.equal(windowCreates.length, 0);
      assert.equal(windowUpdates.length, 1);

      // permissions.onRemoved clears revoked tab 901 and persists updated session state
      granted = false;
      const beforeSets = sessionSets;
      await onPermRemoved({ origins: ['http://192.168.1.90/*'] });
      assert.equal(sessionStore.sessionTabStates?.[901], undefined);
      assert.equal(sessionStore.sessionTabStates?.[902], undefined);
      assert.equal(sessionStore.pinnedPlexTabId, null);
      assert.ok(sessionSets > beforeSets);
    } finally {
      globalThis.chrome = prevChrome;
    }
  });
});

describe('Audit regression guards (v1.8.1)', () => {
  it('rejects wildcard hostnames and port 0, strips control/bidi chars safely, and fails closed on malformed displayUrl', () => {
    assert.throws(() => normalizeServerInput('http://*/web'), /Wildcard/i);
    assert.throws(() => normalizeServerInput('https://*/*'), /Wildcard/i);
    assert.throws(() => normalizeServerInput('http://*.com/web'), /Wildcard/i);
    assert.throws(() => normalizeServerInput('http://localhost:0/web'), /Port 0/i);

    assert.equal(normalizeServerCustomName('foo\u0000\u0007\u001b\u202Ebar\u200Bbaz'), 'foo bar baz');
    const emojiTrunc = normalizeServerCustomName('a'.repeat(47) + '🎵');
    assert.equal(Array.from(emojiTrunc).length, 48);
    assert.ok(emojiTrunc.endsWith('🎵'));

    assert.equal(
      matchesConfiguredServer('http://192.168.1.10:8080/app', {
        pattern: 'http://192.168.1.10/*',
        displayUrl: 'not-a-valid-url'
      }),
      false
    );
    assert.equal(matchesOriginPattern('http://host.local/a/b', 'http://host.local/*******a'), false);
    assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
    assert.equal(isSafeHttpUrl('data:image/svg+xml,<svg/>'), false);
    assert.equal(isSafeHttpUrl('https://app.plex.tv/photo/:/transcode?url=1'), true);
    assert.equal(stripUrlCredentialsAndQuery('https://user:pass@plex.local:32400/web?X-Plex-Token=secret#top'), 'https://plex.local:32400/web');
  });

  it('meets WCAG AA (>= 4.5:1) contrast on all preset buttons and extreme custom accents', () => {
    const hexToRgbLocal = (h) => ({
      r: parseInt(h.slice(1, 3), 16),
      g: parseInt(h.slice(3, 5), 16),
      b: parseInt(h.slice(5, 7), 16)
    });
    const lum = (hex) => {
      const { r, g, b } = hexToRgbLocal(hex);
      const f = (c) => {
        c /= 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const cr = (a, b) => {
      const l1 = Math.max(lum(a), lum(b));
      const l2 = Math.min(lum(a), lum(b));
      return (l1 + 0.05) / (l2 + 0.05);
    };

    for (const p of ACCENT_PRESETS) {
      for (const theme of ['dark', 'light']) {
        const tokens = resolveAccentTokens(p.id, '#f43f5e', theme);
        assert.ok(cr(tokens.accent, tokens.contrast) >= 4.5, `${p.id}/${theme} contrast < 4.5: ${cr(tokens.accent, tokens.contrast).toFixed(2)}`);
      }
    }
    const darkBlack = resolveAccentTokens('custom', '#000000', 'dark');
    assert.ok(cr(darkBlack.accent, '#1b1d22') >= 4.5, `custom #000000 on dark card < 4.5: ${darkBlack.accent}`);
    assert.ok(cr(darkBlack.accent, darkBlack.contrast) >= 4.5);

    const lightGreen = resolveAccentTokens('custom', '#00ff00', 'light');
    assert.ok(cr(lightGreen.accent, '#f4f5f7') >= 4.5, `custom #00ff00 on light surface < 4.5: ${lightGreen.accent}`);
    assert.ok(cr(lightGreen.accent, lightGreen.contrast) >= 4.5);
  });

  it('guards prototype lookups, malformed imports, sync quotas, media-format edge cases, and shortcut validation', () => {
    assert.equal(findLegacySyncMigrations({ popupBackground: 'toString', progressBarStyle: 'constructor' }), null);
    assert.equal(formatAudioCodec('constructor'), 'CONSTRUCTOR');
    assert.equal(formatShortcutLabel('Shift+constructor'), 'Shift + constructor');

    const malformed = parseAndMigrateImport(
      JSON.stringify({
        popupTheme: 'light',
        customAccentHex: 'not-a-hex',
        seekStepSeconds: null,
        volumeStepPercent: 'bad',
        customServers: [
          { pattern: 123 },
          { id: '__proto__', displayUrl: 'http://192.168.1.50:32400/web' }
        ],
        customOrigins: ['http://192.168.1.60:32400/*']
      })
    );
    assert.equal(malformed.nextSync.popupTheme, 'light');
    assert.equal(malformed.nextSync.customAccentHex, undefined);
    assert.equal(malformed.nextSync.seekStepSeconds, undefined);
    assert.equal(malformed.nextSync.volumeStepPercent, undefined);
    assert.equal(malformed.nextSync.customServers.length, 2);
    assert.notEqual(malformed.nextSync.customServers[0].id, '__proto__');

    assert.throws(() => parseAndMigrateImport('{"settings":null,"popupTheme":"dark"}'), /Invalid settings/i);

    assert.equal(isLosslessAudioCodec('truehd'), true);
    assert.equal(isLosslessAudioCodec('dts-hd ma'), true);
    const pill = buildQualityPillParts({
      hasMedia: true,
      videoCodec: '   ',
      audioCodec: 'flac',
      bitDepth: 24,
      samplingRate: 96000,
      bitrate: -1,
      audioBitrate: 1500
    });
    assert.deepEqual(pill.leftParts, ['24-bit', '96 kHz']);
    assert.deepEqual(pill.rightParts, ['FLAC', '1500 kbps']);

    assert.equal(serializeKeyEvent({ code: 'KeyA', isComposing: true }), null);
    assert.equal(serializeKeyEvent({ code: 'KeyA', keyCode: 229 }), null);
    assert.equal(isBrowserReservedShortcut('Ctrl+KeyW'), true);
    const dedup = resolvePopupShortcuts({ playPause: 'KeyX', next: 'KeyX', previous: 'not valid!!' });
    assert.equal(dedup.playPause, 'KeyX');
    assert.equal(dedup.next, '');
    assert.equal(dedup.previous, '');
  });

  it('handles in-memory handoff snapshots, strips X-Plex-Token from session storage, and rejects dead explicit targetTabId', async () => {
    const prevChrome = globalThis.chrome;
    const extId = 'test-ext-v181';
    const messageListeners = [];
    let sessionStore = {};
    const sentToTabs = [];

    globalThis.chrome = {
      runtime: {
        id: extId,
        getURL: (p = '') => `chrome-extension://${extId}/${p}`,
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
        sendMessage: async () => {}
      },
      commands: { onCommand: { addListener: () => {} } },
      permissions: {
        contains: async () => true,
        onAdded: { addListener: () => {} },
        onRemoved: { addListener: () => {} }
      },
      storage: {
        sync: {
          get: async (d) => ({ ...d, customServers: [], customOrigins: [], builtinServerEnabled: true }),
          set: async () => {}
        },
        session: {
          get: async (d) => ({ ...d, ...sessionStore }),
          set: async (patch) => {
            sessionStore = { ...sessionStore, ...patch };
          }
        },
        local: { get: async (d) => ({ ...d }), set: async () => {} },
        onChanged: { addListener: () => {} }
      },
      tabs: {
        query: async () => [{ id: 501, url: 'https://app.plex.tv/desktop', title: 'Plex', active: true, windowId: 1 }],
        get: async (id) => (id === 501 ? { id: 501, url: 'https://app.plex.tv/desktop', title: 'Plex' } : null),
        sendMessage: async (id, msg) => {
          sentToTabs.push({ id, msg });
          return { success: true };
        },
        onRemoved: { addListener: () => {} },
        onActivated: { addListener: () => {} },
        onUpdated: { addListener: () => {} }
      },
      windows: {
        getLastFocused: async () => ({ id: 1, state: 'normal' }),
        onFocusChanged: { addListener: () => {} }
      },
      action: { setIcon: async () => {}, setBadgeText: async () => {}, setTitle: async () => {} },
      scripting: { getRegisteredContentScripts: async () => [] }
    };

    try {
      await import(`../background/background.js?v181=${Date.now()}`);
      const onMessage = messageListeners[0];
      const extSender = { id: extId, url: `chrome-extension://${extId}/popup/popup.html` };
      const plexSender = { id: extId, frameId: 0, tab: { id: 501, url: 'https://app.plex.tv/desktop' } };

      await new Promise((resolve) =>
        onMessage(
          {
            type: 'PLEX_STATE_UPDATE',
            state: {
              hasMedia: true,
              isPlaying: true,
              title: 'Song',
              artworkUrl: 'https://plex.local:32400/photo?url=1&X-Plex-Token=SECRET123'
            }
          },
          plexSender,
          resolve
        )
      );
      const savedArt = sessionStore.sessionTabStates?.['501']?.artworkUrl || '';
      assert.equal(savedArt.includes('SECRET123'), false, `X-Plex-Token leaked into session storage: ${savedArt}`);

      // Explicit dead targetTabId must NOT fall back to tab 501
      const deadRes = await new Promise((resolve) =>
        onMessage({ type: 'EXECUTE_PLAYER_ACTION', action: 'stop', tabId: 9999 }, extSender, resolve)
      );
      assert.equal(deadRes.success, false);
      assert.equal(sentToTabs.some((t) => t.id === 501 && t.msg.action === 'stop'), false);

      // In-memory handoff is target-scoped and consumed once
      await new Promise((resolve) =>
        onMessage({ type: 'SAVE_POPOUT_HANDOFF', target: 'popout', snapshot: { marker: 42 } }, extSender, resolve)
      );
      const wrongTarget = await new Promise((resolve) =>
        onMessage({ type: 'TAKE_POPOUT_HANDOFF', target: 'flyout' }, extSender, resolve)
      );
      assert.equal(wrongTarget.snapshot, null);
      const rightTarget = await new Promise((resolve) =>
        onMessage({ type: 'TAKE_POPOUT_HANDOFF', target: 'popout' }, extSender, resolve)
      );
      assert.deepEqual(rightTarget.snapshot, { marker: 42 });
      const secondTake = await new Promise((resolve) =>
        onMessage({ type: 'TAKE_POPOUT_HANDOFF', target: 'popout' }, extSender, resolve)
      );
      assert.equal(secondTake.snapshot, null);
    } finally {
      globalThis.chrome = prevChrome;
    }
  });
});

describe('Audit regression guards (2026-12-25)', () => {
  it('enforces sync quota on saveCustomServer updates, path boundaries, C1/BOM stripping, boolean import rejection, and Infinity media-formatters', async () => {
    assert.equal(normalizeServerCustomName('Home\u0085\uFEFFNAS'), 'Home NAS');

    const boundaryCfg = {
      customServers: [
        {
          id: 'srv_root',
          pattern: 'http://192.168.1.50/*',
          displayUrl: 'http://192.168.1.50:32400',
          customName: 'Root Plex'
        },
        {
          id: 'srv_web',
          pattern: 'http://192.168.1.50/*',
          displayUrl: 'http://192.168.1.50:32400/web',
          customName: 'Plex Web Local'
        }
      ]
    };
    assert.equal(resolveServerDisplayLabel('http://192.168.1.50:32400/web/index.html', boundaryCfg), 'Plex Web Local');
    assert.equal(resolveServerDisplayLabel('http://192.168.1.50:32400/web2', boundaryCfg), 'Root Plex');

    const boolImport = parseAndMigrateImport(
      JSON.stringify({ popupTheme: 'dark', volumeStepPercent: true, seekStepSeconds: false })
    );
    assert.equal(boolImport.nextSync.volumeStepPercent, undefined);
    assert.equal(boolImport.nextSync.seekStepSeconds, undefined);

    assert.equal(formatResolution(Infinity), '');
    assert.equal(formatChannels(Infinity), '');
    assert.equal(formatBitDepth(Infinity), '');
    assert.equal(formatSamplingRate(Infinity), '');
    assert.equal(formatBitrate(Infinity), '');
    assert.equal(formatBitrate(-Infinity), '');

    const prevChrome = globalThis.chrome;
    const syncState = {
      customServers: [
        {
          id: 'srv_1',
          pattern: 'http://192.168.1.50/*',
          displayName: '192.168.1.50:32400',
          displayUrl: 'http://192.168.1.50:32400/web',
          customName: 'A'.repeat(40),
          enabled: true
        },
        ...Array.from({ length: 24 }, (_, idx) => ({
          id: `srv_pad_${idx}`,
          pattern: `http://10.0.0.${idx + 1}/*`,
          displayName: `10.0.0.${idx + 1}:32400`,
          displayUrl: `http://10.0.0.${idx + 1}:32400/${'p'.repeat(210)}`,
          enabled: true
        }))
      ],
      customOrigins: ['http://192.168.1.50/*']
    };
    globalThis.chrome = {
      storage: {
        sync: {
          get: async (defaults) => ({ ...defaults, ...syncState }),
          set: async (patch) => Object.assign(syncState, patch)
        }
      }
    };
    try {
      await assert.rejects(
        () => saveCustomServer(normalizeServerInput(`http://192.168.1.50:32400/${'x'.repeat(1800)}`)),
        /sync storage size limit/i
      );
    } finally {
      globalThis.chrome = prevChrome;
    }
  });

  it('sanitizes background getState snapshots, clamps queue IDs, and keeps active playing tab from paused updates', async () => {
    const prevChrome = globalThis.chrome;
    const extId = 'test-ext-audit-2026';
    const messageListeners = [];
    const sessionStore = {};
    const mockTabs = new Map([
      [601, { id: 601, url: 'https://app.plex.tv/desktop', title: 'Playing Tab', active: true, windowId: 1 }],
      [602, { id: 602, url: 'https://app.plex.tv/desktop', title: 'Paused Tab', active: false, windowId: 1 }]
    ]);

    globalThis.chrome = {
      runtime: {
        id: extId,
        getURL: (p = '') => `chrome-extension://${extId}/${p}`,
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
        sendMessage: async () => {}
      },
      commands: { onCommand: { addListener: () => {} } },
      permissions: {
        contains: async () => true,
        onAdded: { addListener: () => {} },
        onRemoved: { addListener: () => {} }
      },
      storage: {
        sync: {
          get: async (d) => ({ ...d, customServers: [], customOrigins: [], builtinServerEnabled: true }),
          set: async () => {}
        },
        session: {
          get: async (d) => ({ ...d, ...sessionStore }),
          set: async (patch) => Object.assign(sessionStore, patch)
        },
        local: { get: async (d) => ({ ...d }), set: async () => {} },
        onChanged: { addListener: () => {} }
      },
      tabs: {
        query: async () => Array.from(mockTabs.values()),
        get: async (id) => mockTabs.get(id) || null,
        sendMessage: async () => ({
          hasMedia: true,
          isPlaying: true,
          title: 'Live Track',
          artworkUrl: 'javascript:alert(1)',
          playQueueID: { huge: 'obj' },
          playQueueItemID: -2
        }),
        onRemoved: { addListener: () => {} },
        onActivated: { addListener: () => {} },
        onUpdated: { addListener: () => {} }
      },
      windows: {
        getLastFocused: async () => ({ id: 1, state: 'normal' }),
        onFocusChanged: { addListener: () => {} }
      },
      action: { setIcon: async () => {}, setBadgeText: async () => {}, setTitle: async () => {} },
      scripting: { getRegisteredContentScripts: async () => [] }
    };

    try {
      await import(`../background/background.js?audit2026=${Date.now()}`);
      const onMessage = messageListeners[0];
      const extSender = { id: extId, url: `chrome-extension://${extId}/popup/popup.html` };
      const playingSender = { id: extId, frameId: 0, tab: mockTabs.get(601) };
      const pausedSender = { id: extId, frameId: 0, tab: mockTabs.get(602) };

      await new Promise((resolve) =>
        onMessage(
          {
            type: 'PLEX_STATE_UPDATE',
            state: {
              hasMedia: true,
              isPlaying: true,
              title: 'Playing Song',
              playQueueID: 'x'.repeat(100),
              playQueueItemID: -3
            }
          },
          playingSender,
          resolve
        )
      );
      assert.equal(sessionStore.lastActivePlexTabId, 601);
      assert.equal(sessionStore.sessionTabStates['601'].playQueueID, null);
      assert.equal(sessionStore.sessionTabStates['601'].playQueueItemID, -3);

      // Paused background tab update must NOT steal lastActivePlexTabId while 601 is playing
      await new Promise((resolve) =>
        onMessage(
          {
            type: 'PLEX_STATE_UPDATE',
            state: { hasMedia: true, isPlaying: false, isPaused: true, title: 'Paused Song' }
          },
          pausedSender,
          resolve
        )
      );
      assert.equal(sessionStore.lastActivePlexTabId, 601);

      // forceFresh getState response is sanitized before caching in tabStates
      const freshRes = await new Promise((resolve) =>
        onMessage({ type: 'GET_ACTIVE_PLEX_TAB', forceFresh: true }, extSender, resolve)
      );
      assert.equal(freshRes.state.artworkUrl, '');
      assert.equal(freshRes.state.playQueueID, null);
      assert.equal(freshRes.state.playQueueItemID, -2);
    } finally {
      globalThis.chrome = prevChrome;
    }
  });

  it('isolates credentials across inactive playQueues, keeps lastQueueUrl token-free, prefers entity ID on ratingKey match, and rejects NaN volume', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const bridgeCode = fs.readFileSync(path.resolve('content/main-bridge.js'), 'utf8');

    const posted = [];
    const fetchHeaders = [];
    const msgListeners = [];
    const reduxState = {
      ui: {
        audioVideoPlayer: {
          serverEntityID: 'server--A',
          playQueue: {
            playQueueID: 55,
            playQueueSelectedItemID: 1001,
            playQueueItems: ['pqi--1001', 'pqi--1002']
          }
        }
      },
      entities: {
        servers: { 'server--A': { uri: 'http://server-a:32400', accessToken: 'TOKEN_A' } },
        playQueueItems: {
          'pqi--1001': { playQueueItemID: 1001, metadataItem: 'm--1' },
          'pqi--1002': { playQueueItemID: 1002, metadataItem: 'm--2' }
        },
        metadataItems: {
          'm--1': { ratingKey: '10', title: 'Track 1', type: 'track', duration: 100000 },
          'm--2': { ratingKey: '20', title: 'Track 2', type: 'track', duration: 100000 }
        }
      }
    };
    const store = { getState: () => reduxState, dispatch: () => {} };
    const plexEl = { __reactFiber$1: { memoizedProps: { store }, return: null, child: null, sibling: null } };

    const sandbox = {
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      Promise, Date, Math, Number, Boolean, String, Array, Map, Set, Object, JSON, URL,
      parseFloat, parseInt, encodeURIComponent,
      navigator: { mediaSession: { metadata: null, setActionHandler: () => {} } },
      location: { href: 'https://app.plex.tv/desktop/#!/', origin: 'https://app.plex.tv', hash: '' },
      document: {
        body: {},
        getElementById: () => null,
        querySelector: (sel) => (sel === '#plex' ? plexEl : null),
        querySelectorAll: () => []
      },
      PointerEvent: class { constructor(type) { this.type = type; } },
      MouseEvent: class { constructor(type) { this.type = type; } },
      Element: class { setPointerCapture() {} releasePointerCapture() {} },
      XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
      fetch: async (url, init = {}) => {
        fetchHeaders.push({ url, headers: init.headers || {} });
        return {
          ok: true,
          clone() { return this; },
          json: async () => ({
            MediaContainer: {
              playQueueID: 55,
              playQueueSelectedItemID: 1001,
              Metadata: [{ playQueueItemID: 1001, ratingKey: '10', title: 'Track 1' }]
            }
          })
        };
      }
    };
    sandbox.window = {
      location: sandbox.location,
      navigator: sandbox.navigator,
      document: sandbox.document,
      fetch: sandbox.fetch,
      XMLHttpRequest: sandbox.XMLHttpRequest,
      addEventListener: (ev, fn) => { if (ev === 'message') msgListeners.push(fn); },
      removeEventListener: () => {},
      postMessage: (msg) => posted.push(msg)
    };

    vm.runInNewContext(bridgeCode, sandbox);
    const onMsg = msgListeners[0];

    // Seed Server A token on active playQueue 55
    await sandbox.window.__PLAYKEYS_ON_NET_PAYLOAD__(
      'http://server-a:32400/playQueues/55?own=1&X-Plex-Token=TOKEN_A',
      { MediaContainer: { playQueueID: 55, playQueueSelectedItemID: 1001, Metadata: [{ playQueueItemID: 1001, ratingKey: '10', title: 'Track 1', thumb: '/t/1' }] } },
      { method: 'GET' }
    );

    // Inactive playQueue 999 on Server B with TOKEN_B must NOT overwrite Server A's token/lastQueueUrl
    sandbox.window.__PLAYKEYS_ON_NET_PAYLOAD__(
      'http://server-b:32400/playQueues/999?own=1&X-Plex-Token=TOKEN_B',
      { MediaContainer: { playQueueID: 999, playQueueSelectedItemID: 999, Metadata: [{ playQueueItemID: 999, title: 'Other' }] } },
      { method: 'GET' }
    );
    await onMsg({ source: sandbox.window, data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'refreshQueue', value: false, requestId: 'rq1' } });
    assert.equal(fetchHeaders[fetchHeaders.length - 1].url.includes('server-a:32400/playQueues/55'), true);
    assert.equal(fetchHeaders[fetchHeaders.length - 1].url.includes('TOKEN_A'), false);
    assert.equal(fetchHeaders[fetchHeaders.length - 1].headers['X-Plex-Token'], 'TOKEN_A');

    // playQueueItemViaRedux uses entity ID 1002 when stale targetId 9999 misses and ratingKey '20' matches
    await onMsg({
      source: sandbox.window,
      data: {
        source: 'PLAYKEYS_CONTENT_SCRIPT',
        action: 'playQueueItem',
        value: { playQueueItemID: 9999, ratingKey: '20', title: 'Track 2', index: 1 },
        requestId: 'pq-rk'
      }
    });
    const pqResp = posted.find((m) => m.requestId === 'pq-rk');
    assert.equal(pqResp.handled, true);
    assert.equal(pqResp.result.selectedItemID, 1002);

    // setVolume(NaN) returns handled: false instead of muting to 0
    await onMsg({
      source: sandbox.window,
      data: { source: 'PLAYKEYS_CONTENT_SCRIPT', action: 'setVolume', value: NaN, requestId: 'v-nan' }
    });
    assert.equal(posted.find((m) => m.requestId === 'v-nan').handled, false);
  });

  it('guards content.js prototype actions, exposes queue IDs in getState, and excludes Player/Playback/AirPlay labels', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const contentCode = fs.readFileSync(path.resolve('content/content.js'), 'utf8');

    let onRuntimeMsg = null;
    const windowListeners = new Map();
    const clickLog = [];

    const makeBtn = (label) => ({
      tagName: 'BUTTON',
      dataset: {},
      className: '',
      classList: { contains: () => false },
      offsetParent: {},
      offsetWidth: 32,
      offsetHeight: 32,
      getAttribute: (name) => (name === 'aria-label' ? label : null),
      getClientRects: () => [{ width: 32, height: 32 }],
      checkVisibility: () => true,
      matches: (sel) => {
        if (sel.includes('aria-label="Play"')) return label === 'Play';
        if (sel.includes('aria-label^="Play "')) {
          return /^Play /i.test(label) && !/Queue|Playlist|Autoplay|Player|Playback|AirPlay/i.test(label);
        }
        return false;
      },
      querySelector: () => null,
      dispatchEvent: () => true,
      click: () => clickLog.push(label),
      focus: () => {}
    });

    const decoyButtons = [
      makeBtn('Expand Player'),
      makeBtn('Minimize Player'),
      makeBtn('Playback Settings'),
      makeBtn('AirPlay'),
      makeBtn('Play')
    ];

    const sandbox = {
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      Promise, Date, Math, Number, Boolean, Array, Map, Set, Object, URL,
      Element: class {},
      MutationObserver: class { observe() {} disconnect() {} },
      Event: class { constructor(type) { this.type = type; } },
      MouseEvent: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type) { this.type = type; } },
      navigator: { mediaSession: { metadata: null } },
      location: { href: 'https://app.plex.tv/desktop/#!/', origin: 'https://app.plex.tv' },
      document: {
        body: { innerText: '' },
        documentElement: {},
        querySelector: () => null,
        querySelectorAll: (sel) => {
          if (sel === 'video, audio' || sel === '[class*="PlayerControls-"], [class*="PlayerContainer-"]') return [];
          return decoyButtons;
        }
      },
      chrome: {
        runtime: {
          id: 'test-ext',
          onMessage: { addListener: (fn) => { onRuntimeMsg = fn; } },
          sendMessage: async (msg) => {
            if (msg.type === 'VERIFY_PLEX_TAB') return { authorized: true };
            return { received: true };
          }
        }
      }
    };
    sandbox.window = {
      location: sandbox.location,
      navigator: sandbox.navigator,
      document: sandbox.document,
      addEventListener: (ev, fn) => {
        const list = windowListeners.get(ev) || [];
        list.push(fn);
        windowListeners.set(ev, list);
      },
      removeEventListener: () => {},
      postMessage: () => {}
    };

    vm.runInNewContext(contentCode, sandbox);
    await new Promise((r) => setTimeout(r, 20));

    // Prototype action key must be rejected as unknown
    const protoRes = await new Promise((resolve) => onRuntimeMsg({ action: 'toString' }, {}, resolve));
    assert.equal(protoRes.success, false);
    assert.match(protoRes.error, /Unknown action/i);

    // QUEUE_UPDATE hydrates playQueueID, playQueueItemID, and ratingKey into getState
    for (const fn of windowListeners.get('message') || []) {
      fn({
        source: sandbox.window,
        origin: 'https://app.plex.tv',
        data: {
          source: 'PLAYKEYS_PAGE_BRIDGE',
          type: 'QUEUE_UPDATE',
          data: {
            playQueueID: 42,
            selectedItemID: 702,
            items: [{ playQueueItemID: 702, ratingKey: 'rk-702', title: 'Unknown Track' }]
          }
        }
      });
    }
    const state = await new Promise((resolve) => onRuntimeMsg({ action: 'getState' }, {}, resolve));
    assert.equal(state.playQueueID, 42);
    assert.equal(state.playQueueItemID, 702);
    assert.equal(state.ratingKey, 'rk-702');

    // Play button resolution skips Expand Player / Minimize Player / Playback Settings / AirPlay
    const playRes = await new Promise((resolve) => onRuntimeMsg({ action: 'playPause' }, {}, resolve));
    assert.equal(playRes.success, true);
    assert.deepEqual(clickLog, ['Play']);
  });
});
