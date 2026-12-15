import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeServerInput,
  matchesOriginPattern,
  matchesConfiguredServer,
  backfillLegacyServers,
  saveCustomServer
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
    } finally {
      globalThis.chrome = prevChrome;
    }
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
      customServers: [
        { id: 'srv_1', pattern: 'http://192.168.1.50/*', displayName: '192.168.1.50:32400', displayUrl: 'http://192.168.1.50:32400/web', enabled: true }
      ]
    }, fixedDate);
    assert.equal(exported.schemaVersion, SETTINGS_SCHEMA_VERSION);
    assert.equal(exported.settings.popupBackground, 'blur');
    assert.equal(exported.settings.progressBarStyle, 'wave');
    assert.equal(exported.settings.accentColor, 'cyan');
    assert.equal(exported.settings.highlightUnknownTracks, true);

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
        retiredOptionFromFuture: 'ignored',
        customServers: [{ id: 'srv_1', displayUrl: '192.168.1.50:32400/web' }],
        defaultLaunchServerId: 'deleted_server_id'
      }
    }));
    assert.equal(v1Import.nextSync.popupBackground, 'blur');
    assert.equal(v1Import.nextSync.progressBarStyle, 'wave');
    assert.equal(v1Import.nextSync.highlightUnknownTracks, true);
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
