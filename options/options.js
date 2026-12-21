/**
 * Playkeys - Options Controller
 * Handles dynamic origin permission requests via chrome.permissions.request,
 * custom server storage, tab navigation, and shortcut settings.
 */

import {
  MAX_SERVER_CUSTOM_NAME_LENGTH,
  backfillLegacyServers,
  getPatternPermissionMap,
  normalizeServerCustomName,
  normalizeServerInput,
  saveCustomServer
} from '../shared/servers.js';
import {
  DEFAULT_ACCENT_ID,
  DEFAULT_CUSTOM_HEX,
  VALID_ACCENT_IDS,
  applyAccentToRoot,
  normalizeHex,
  persistThemeCache,
  resolveAccentTokens,
  resolveThemeName
} from '../shared/accents.js';
import {
  POPUP_SHORTCUT_ACTIONS,
  DEFAULT_POPUP_SHORTCUTS,
  SEEK_STEP_OPTIONS,
  DEFAULT_SEEK_STEP,
  VOLUME_STEP_OPTIONS,
  DEFAULT_VOLUME_STEP,
  resolvePopupShortcuts,
  resolveStepOption,
  serializeKeyEvent,
  formatShortcutLabel,
  formatSeekStepLabel,
  formatSeekStepPhrase
} from '../shared/shortcuts.js';
import {
  DEFAULT_HIGHLIGHT_UNKNOWN_TRACKS,
  DEFAULT_INDICATOR_STYLE,
  DEFAULT_PROGRESS_STYLE,
  DEFAULT_RATING_MODE,
  DEFAULT_THEME_ID,
  EXPORT_PREF_DEFAULTS,
  VALID_BACKGROUNDS,
  VALID_INDICATOR_STYLES,
  VALID_PROGRESS_STYLES,
  VALID_RATING_MODES,
  VALID_THEMES,
  buildExportPayload,
  findLegacySyncMigrations,
  formatExportFilename,
  normalizeBackgroundStyle,
  parseAndMigrateImport,
  resolveStoredPrefs
} from '../shared/prefs.js';

document.addEventListener('DOMContentLoaded', () => {
  // Navigation references
  const navItems = document.querySelectorAll('.nav-item');
  const sections = {
    servers: document.getElementById('section-servers'),
    preferences: document.getElementById('section-preferences'),
    shortcuts: document.getElementById('section-shortcuts'),
    about: document.getElementById('section-about')
  };

  // Preferences references
  const prefsSavedNotice = document.getElementById('prefsSavedNotice');
  const prefsSavedNoticeText = document.getElementById('prefsSavedNoticeText');
  const shortcutsSavedNotice = document.getElementById('shortcutsSavedNotice');
  const shortcutsSavedNoticeText = document.getElementById('shortcutsSavedNoticeText');
  const popupThemeGrid = document.getElementById('popupThemeGrid');
  const popupThemeRadios = document.querySelectorAll('input[name="popupTheme"]');
  const accentColorGrid = document.getElementById('accentColorGrid');
  const accentColorRadios = document.querySelectorAll('input[name="accentColor"]');
  const customAccentSwatch = document.getElementById('customAccentSwatch');
  const customAccentHexEl = document.getElementById('customAccentHex');
  const btnToggleCustomPicker = document.getElementById('btnToggleCustomPicker');
  const customColorPopover = document.getElementById('customColorPopover');
  const colorSvPad = document.getElementById('colorSvPad');
  const colorSvThumb = document.getElementById('colorSvThumb');
  const colorHueSlider = document.getElementById('colorHueSlider');
  const popoverColorPreview = document.getElementById('popoverColorPreview');
  const customAccentHexInput = document.getElementById('customAccentHexInput');
  const btnEyedropper = document.getElementById('btnEyedropper');
  const quickSwatches = document.querySelectorAll('.quick-swatch');
  const popupBackgroundGrid = document.getElementById('popupBackgroundGrid');
  const popupBackgroundRadios = document.querySelectorAll('input[name="popupBackground"]');
  const ratingModeGrid = document.getElementById('ratingModeGrid');
  const ratingModeRadios = document.querySelectorAll('input[name="ratingMode"]');
  const progressBarStyleGrid = document.getElementById('progressBarStyleGrid');
  const progressBarStyleRadios = document.querySelectorAll('input[name="progressBarStyle"]');
  const toolbarIndicatorGrid = document.getElementById('toolbarIndicatorGrid');
  const toolbarIndicatorRadios = document.querySelectorAll('input[name="toolbarIndicatorStyle"]');
  const advancedDiagnosticsCard = document.getElementById('advancedDiagnosticsCard');
  const advancedActiveBadge = document.getElementById('advancedActiveBadge');
  const highlightUnknownTracksToggle = document.getElementById('highlightUnknownTracksToggle');
  const popupShortcutsBody = document.getElementById('popupShortcutsBody');
  const btnResetPopupShortcuts = document.getElementById('btnResetPopupShortcuts');
  const seekStepGrid = document.getElementById('seekStepGrid');
  const seekStepRadios = document.querySelectorAll('input[name="seekStepSeconds"]');
  const volumeStepGrid = document.getElementById('volumeStepGrid');
  const volumeStepRadios = document.querySelectorAll('input[name="volumeStepPercent"]');

  // Live Preview & Backup references
  const sidebarLivePreview = document.getElementById('sidebarLivePreview');
  const livePreviewPhone = document.getElementById('livePreviewPhone');
  const previewConnLabel = document.getElementById('previewConnLabel');
  const previewMetaLabel = document.getElementById('previewMetaLabel');
  const previewRatingRow = document.getElementById('previewRatingRow');
  const previewStars = document.getElementById('previewStars');
  const previewThumbs = document.getElementById('previewThumbs');
  const previewTimeline = document.getElementById('previewTimeline');
  const btnExportSettings = document.getElementById('btnExportSettings');
  const btnImportSettings = document.getElementById('btnImportSettings');
  const importSettingsInput = document.getElementById('importSettingsInput');

  // Server management references
  const addServerForm = document.getElementById('addServerForm');
  const serverUrlInput = document.getElementById('serverUrlInput');
  const originNotice = document.getElementById('originNotice');
  const builtinServerRow = document.getElementById('builtinServerRow');
  const builtinServerToggle = document.getElementById('builtinServerToggle');
  const builtinServerInfo = document.getElementById('builtinServerInfo');
  const builtinServerBadges = document.getElementById('builtinServerBadges');
  const customServerList = document.getElementById('customServerList');
  const serverCountBadge = document.getElementById('serverCountBadge');
  const btnOpenChromeShortcuts = document.getElementById('btnOpenChromeShortcuts');

  let editingServerKey = null;
  let currentBuiltinServerName = '';
  let serverLoadSeq = 0;

  /**
   * Tab Navigation handler (supports URL hash & aria-current)
   */
  function activateTab(tabName) {
    const targetTab = Object.prototype.hasOwnProperty.call(sections, tabName) ? tabName : 'preferences';

    navItems.forEach((nav) => {
      const isMatch = nav.getAttribute('data-tab') === targetTab;
      nav.classList.toggle('active', isMatch);
      if (isMatch) {
        nav.setAttribute('aria-current', 'page');
      } else {
        nav.removeAttribute('aria-current');
      }
    });

    Object.keys(sections).forEach((key) => {
      sections[key].classList.toggle('hidden', key !== targetTab);
    });

    if (sidebarLivePreview) {
      sidebarLivePreview.classList.toggle('hidden', targetTab !== 'preferences');
    }
  }

  navItems.forEach((item) => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      const targetTab = item.getAttribute('data-tab');
      activateTab(targetTab);
      if (history.replaceState) {
        history.replaceState(null, '', `#${targetTab}`);
      }
    });
  });

  window.addEventListener('hashchange', () => {
    const hashTab = window.location.hash.replace(/^#/, '');
    if (hashTab) activateTab(hashTab);
  });

  const initialTab = window.location.hash.replace(/^#/, '');
  if (initialTab) {
    activateTab(initialTab);
  }

  /**
   * Show feedback message
   */
  let noticeTimer = null;
  function showNotice(message, isError = false) {
    originNotice.textContent = message;
    originNotice.className = `feedback-msg ${isError ? 'error' : 'success'}`;
    originNotice.classList.remove('hidden');

    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      originNotice.classList.add('hidden');
    }, 5000);
  }

  function createLaunchDefaultButton(serverId, activeDefaultId) {
    const isDefault = serverId === activeDefaultId;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `launch-default-btn${isDefault ? ' is-default' : ''}`;
    btn.textContent = isDefault ? 'Default Launch' : 'Set Default';
    btn.setAttribute('aria-pressed', String(isDefault));
    btn.title = isDefault
      ? 'Used by the "Open Plex" button when no Plex tab is open'
      : 'Set as default server for "Open Plex" button';
    if (!isDefault) {
      btn.addEventListener('click', async () => {
        try {
          await chrome.storage.sync.set({ defaultLaunchServerId: serverId });
          showNotice('Default launch server updated.');
          await loadServers();
        } catch (err) {
          console.warn('[Playkeys Options] Default launch update error:', err);
        }
      });
    }
    return btn;
  }

  async function getPermissionsById(servers) {
    const permMap = await getPatternPermissionMap(servers);
    const permissionsById = new Map();
    for (const s of servers) {
      permissionsById.set(s.id, Boolean(s.pattern && permMap.get(s.pattern)));
    }
    return permissionsById;
  }

  function resolveActiveServerConfig(servers, permissionsById, builtinEnabled, requestedDefaultId) {
    const enabledCustom = servers.filter((s) => s.enabled !== false && permissionsById.get(s.id));
    let nextBuiltinEnabled = builtinEnabled !== false;
    if (!nextBuiltinEnabled && enabledCustom.length === 0) {
      nextBuiltinEnabled = true;
    }

    const defaultIsValid =
      (requestedDefaultId === 'builtin' && nextBuiltinEnabled) ||
      enabledCustom.some((s) => s.id === requestedDefaultId);

    const nextDefaultId = defaultIsValid
      ? requestedDefaultId
      : nextBuiltinEnabled
        ? 'builtin'
        : enabledCustom[0].id;

    return { nextBuiltinEnabled, nextDefaultId, enabledCustom };
  }

  function createPencilSvg() {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'currentColor');
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute(
      'd',
      'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1.003 1.003 0 0 0 0-1.42l-2.34-2.34a1.003 1.003 0 0 0-1.42 0l-1.83 1.83 3.75 3.75 1.84-1.82z'
    );
    svg.appendChild(path);
    return svg;
  }

  function renderServerInfo({
    infoEl,
    serverKey,
    defaultDisplayName,
    defaultShortLabel,
    customName,
    patternText,
    displayUrlText = '',
    onSave
  }) {
    if (!infoEl) return;
    infoEl.replaceChildren();

    const activeCustomName = normalizeServerCustomName(customName);
    const isEditing = editingServerKey === serverKey;

    if (isEditing) {
      const formEl = document.createElement('form');
      formEl.className = 'server-rename-form';

      const inputEl = document.createElement('input');
      inputEl.type = 'text';
      inputEl.className = 'server-rename-input';
      inputEl.maxLength = MAX_SERVER_CUSTOM_NAME_LENGTH;
      inputEl.value = activeCustomName;
      inputEl.placeholder = `Custom name (default: ${defaultShortLabel})`;
      inputEl.setAttribute('aria-label', `Custom name for ${defaultDisplayName}`);

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'server-rename-btn is-primary';
      saveBtn.textContent = 'Save';

      formEl.appendChild(inputEl);
      formEl.appendChild(saveBtn);

      if (activeCustomName) {
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'server-rename-btn server-rename-reset';
        resetBtn.textContent = 'Reset';
        resetBtn.title = `Reset to ${defaultShortLabel}`;
        resetBtn.addEventListener('click', () => {
          onSave('');
        });
        formEl.appendChild(resetBtn);
      }

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'server-rename-btn server-rename-cancel';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        editingServerKey = null;
        loadServers();
      });
      formEl.appendChild(cancelBtn);

      formEl.addEventListener('submit', (e) => {
        e.preventDefault();
        onSave(inputEl.value);
      });

      inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          editingServerKey = null;
          loadServers();
        }
      });

      infoEl.appendChild(formEl);

      requestAnimationFrame(() => {
        inputEl.focus();
        inputEl.select();
      });
    } else {
      const nameRowEl = document.createElement('div');
      nameRowEl.className = 'server-name-row';

      const nameEl = document.createElement('div');
      nameEl.className = 'server-name';
      nameEl.textContent = activeCustomName || defaultDisplayName;
      nameEl.title = activeCustomName
        ? `${activeCustomName} (Default: ${defaultDisplayName})`
        : defaultDisplayName;

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'btn-rename-server';
      renameBtn.title = `Rename ${activeCustomName || defaultShortLabel}`;
      renameBtn.setAttribute('aria-label', `Rename ${activeCustomName || defaultDisplayName}`);
      renameBtn.appendChild(createPencilSvg());
      renameBtn.addEventListener('click', () => {
        editingServerKey = serverKey;
        loadServers();
      });

      nameRowEl.appendChild(nameEl);
      nameRowEl.appendChild(renameBtn);
      infoEl.appendChild(nameRowEl);
    }

    const patternEl = document.createElement('div');
    patternEl.className = 'server-pattern';
    if (displayUrlText) {
      patternEl.appendChild(document.createTextNode(`${patternText} \u2022 `));
      const urlSpan = document.createElement('span');
      urlSpan.style.opacity = '0.8';
      urlSpan.textContent = displayUrlText;
      patternEl.appendChild(urlSpan);
      patternEl.title = `${patternText} • ${displayUrlText}`;
    } else {
      patternEl.textContent = patternText;
      patternEl.title = patternText;
    }
    infoEl.appendChild(patternEl);
  }

  async function saveBuiltinServerName(rawName) {
    const nextName = normalizeServerCustomName(rawName);
    editingServerKey = null;
    currentBuiltinServerName = nextName;
    try {
      await chrome.storage.sync.set({ builtinServerName: nextName });
      renderLivePreview();
      showNotice(
        nextName ? `Renamed Plex Web to "${nextName}".` : 'Reset Plex Web name to default.'
      );
      await loadServers();
    } catch (err) {
      console.error('[Playkeys Options] Rename built-in server error:', err);
      showNotice(`Error renaming server: ${err.message}`, true);
    }
  }

  async function saveCustomServerName(server, rawName) {
    const nextName = normalizeServerCustomName(rawName);
    editingServerKey = null;
    try {
      const data = await chrome.storage.sync.get({ customServers: [], customOrigins: [] });
      const backfilledServers = backfillLegacyServers(data.customServers, data.customOrigins);
      const updatedServers = backfilledServers.map((s) => {
        const isMatch =
          s.id === server.id ||
          (server.pattern &&
            s.pattern === server.pattern &&
            (!server.displayUrl || s.displayUrl === server.displayUrl));
        if (!isMatch) return s;
        const nextServer = { ...s };
        if (nextName) {
          nextServer.customName = nextName;
        } else {
          delete nextServer.customName;
        }
        return nextServer;
      });
      await chrome.storage.sync.set({ customServers: updatedServers });
      showNotice(
        nextName
          ? `Renamed server to "${nextName}".`
          : `Reset ${server.displayName || 'server'} name to default.`
      );
      await loadServers();
    } catch (err) {
      console.error('[Playkeys Options] Rename custom server error:', err);
      showNotice(`Error renaming server: ${err.message}`, true);
    }
  }

  async function toggleCustomServerEnabled(server, enabled) {
    try {
      const data = await chrome.storage.sync.get({
        customServers: [],
        customOrigins: [],
        builtinServerEnabled: true,
        defaultLaunchServerId: 'builtin'
      });
      const backfilledServers = backfillLegacyServers(data.customServers, data.customOrigins);
      const updatedServers = backfilledServers.map((s) =>
        s.id === server.id ? { ...s, enabled } : s
      );

      const permissionsById = await getPermissionsById(updatedServers);
      const { nextBuiltinEnabled, nextDefaultId } = resolveActiveServerConfig(
        updatedServers,
        permissionsById,
        data.builtinServerEnabled !== false,
        data.defaultLaunchServerId || 'builtin'
      );

      await chrome.storage.sync.set({
        customServers: updatedServers,
        builtinServerEnabled: nextBuiltinEnabled,
        defaultLaunchServerId: nextDefaultId
      });
      await chrome.runtime.sendMessage({ type: 'SYNC_CUSTOM_ORIGINS' });

      const serverLabel = normalizeServerCustomName(server.customName) || server.displayName || server.pattern;
      if (!enabled && nextBuiltinEnabled && data.builtinServerEnabled === false) {
        showNotice(`Disabled ${serverLabel} and re-enabled Plex Web (app.plex.tv).`);
      } else {
        showNotice(`${enabled ? 'Enabled' : 'Disabled'} ${serverLabel}.`);
      }
      await loadServers();
    } catch (err) {
      console.error('[Playkeys Options] Toggle server error:', err);
      showNotice(`Error updating server: ${err.message}`, true);
    }
  }

  if (builtinServerToggle) {
    builtinServerToggle.addEventListener('change', async () => {
      const wantEnabled = builtinServerToggle.checked;
      try {
        const data = await chrome.storage.sync.get({
          customServers: [],
          defaultLaunchServerId: 'builtin'
        });
        const servers = data.customServers || [];
        const permissionsById = await getPermissionsById(servers);

        const requestedDefaultId = data.defaultLaunchServerId || 'builtin';
        const { nextBuiltinEnabled, nextDefaultId } = resolveActiveServerConfig(
          servers,
          permissionsById,
          wantEnabled,
          requestedDefaultId
        );

        await chrome.storage.sync.set({
          builtinServerEnabled: nextBuiltinEnabled,
          defaultLaunchServerId: nextDefaultId
        });
        await chrome.runtime.sendMessage({ type: 'SYNC_CUSTOM_ORIGINS' });

        showNotice(
          nextBuiltinEnabled
            ? 'Enabled Plex Web (app.plex.tv).'
            : 'Disabled Plex Web (app.plex.tv).'
        );
        await loadServers();
      } catch (err) {
        console.error('[Playkeys Options] Built-in toggle error:', err);
        showNotice(`Error updating app.plex.tv: ${err.message}`, true);
      }
    });
  }

  /**
   * Load and render configured servers
   */
  async function loadServers() {
    const loadToken = ++serverLoadSeq;
    try {
      const data = await chrome.storage.sync.get({
        customServers: [],
        customOrigins: [],
        builtinServerEnabled: true,
        builtinServerName: '',
        defaultLaunchServerId: 'builtin'
      });
      if (loadToken !== serverLoadSeq) return;
      const servers = backfillLegacyServers(data.customServers, data.customOrigins);
      const builtinCustomName = normalizeServerCustomName(data.builtinServerName);
      currentBuiltinServerName = builtinCustomName;

      const permissionsById = await getPermissionsById(servers);
      if (loadToken !== serverLoadSeq) return;

      const rawBuiltinEnabled = data.builtinServerEnabled !== false;
      const rawDefaultId = data.defaultLaunchServerId || 'builtin';
      const { nextBuiltinEnabled: builtinEnabled, nextDefaultId: activeDefaultId, enabledCustom } =
        resolveActiveServerConfig(servers, permissionsById, rawBuiltinEnabled, rawDefaultId);

      if (builtinEnabled !== rawBuiltinEnabled || activeDefaultId !== rawDefaultId) {
        await chrome.storage.sync.set({
          builtinServerEnabled: builtinEnabled,
          defaultLaunchServerId: activeDefaultId
        });
      }

      const canDisableBuiltin = activeDefaultId !== 'builtin' && enabledCustom.length > 0;
      const builtinLabel = builtinCustomName || 'Plex Web (app.plex.tv)';
      if (builtinServerRow) {
        builtinServerRow.classList.toggle('is-disabled', !builtinEnabled);
      }
      if (builtinServerToggle) {
        builtinServerToggle.checked = builtinEnabled;
        builtinServerToggle.disabled = builtinEnabled && !canDisableBuiltin;
        builtinServerToggle.setAttribute('aria-label', `Enable ${builtinLabel}`);
        builtinServerToggle.title =
          builtinEnabled && !canDisableBuiltin
            ? 'Set a custom server as Default Launch before disabling app.plex.tv'
            : builtinEnabled
              ? `Disable ${builtinLabel}`
              : `Enable ${builtinLabel}`;
      }

      renderServerInfo({
        infoEl: builtinServerInfo,
        serverKey: 'builtin',
        defaultDisplayName: 'Plex Web (app.plex.tv)',
        defaultShortLabel: 'app.plex.tv',
        customName: builtinCustomName,
        patternText: 'https://app.plex.tv/*',
        onSave: saveBuiltinServerName
      });

      if (builtinServerBadges) {
        builtinServerBadges.replaceChildren();
        const defaultTag = document.createElement('span');
        defaultTag.className = `status-tag ${builtinEnabled ? 'default-tag' : 'disabled-tag'}`;
        defaultTag.textContent = builtinEnabled ? 'Built-in (Scoped)' : 'Disabled';
        builtinServerBadges.appendChild(defaultTag);
        if (builtinEnabled) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'server-open-btn';
          openBtn.textContent = 'Open';
          openBtn.title = 'Open https://app.plex.tv/desktop';
          openBtn.addEventListener('click', () => {
            chrome.tabs.create({ url: 'https://app.plex.tv/desktop' });
          });
          builtinServerBadges.appendChild(openBtn);
        }
        if (builtinEnabled && enabledCustom.length > 0) {
          builtinServerBadges.appendChild(createLaunchDefaultButton('builtin', activeDefaultId));
        }
      }

      const totalCount = servers.length + 1;
      const enabledCount =
        (builtinEnabled ? 1 : 0) + servers.filter((s) => s.enabled !== false).length;
      customServerList.innerHTML = '';
      serverCountBadge.textContent =
        enabledCount === totalCount
          ? `${totalCount} Server${totalCount === 1 ? '' : 's'}`
          : `${enabledCount} / ${totalCount} Enabled`;

      if (servers.length === 0) {
        return;
      }

      for (const server of servers) {
        const hasPermission = Boolean(permissionsById.get(server.id));
        const isEnabled = server.enabled !== false;
        const customName = normalizeServerCustomName(server.customName);
        const defaultDisplayName = server.name || server.displayName || '';
        const serverLabel = customName || server.displayName || server.pattern || 'custom server';

        const itemEl = document.createElement('div');
        itemEl.className = `server-item${isEnabled ? '' : ' is-disabled'}`;

        const mainEl = document.createElement('div');
        mainEl.className = 'server-main';

        const toggleEl = document.createElement('input');
        toggleEl.type = 'checkbox';
        toggleEl.className = 'server-enable-checkbox';
        toggleEl.checked = isEnabled;
        toggleEl.setAttribute('aria-label', `Enable ${serverLabel}`);
        toggleEl.title = isEnabled ? 'Disable this server' : 'Enable this server';
        toggleEl.addEventListener('change', () => {
          toggleCustomServerEnabled(server, toggleEl.checked);
        });

        const infoEl = document.createElement('div');
        infoEl.className = 'server-info';
        renderServerInfo({
          infoEl,
          serverKey: server.id,
          defaultDisplayName,
          defaultShortLabel: server.displayName || server.pattern || 'server',
          customName,
          patternText: server.pattern,
          displayUrlText: server.displayUrl || '',
          onSave: (nextRawName) => saveCustomServerName(server, nextRawName)
        });

        mainEl.appendChild(toggleEl);
        mainEl.appendChild(infoEl);

        const badgesEl = document.createElement('div');
        badgesEl.className = 'server-badges';

        const statusEl = document.createElement('span');
        if (!hasPermission) {
          statusEl.className = 'status-tag default-tag';
          statusEl.textContent = 'Permission Revoked';
        } else if (!isEnabled) {
          statusEl.className = 'status-tag disabled-tag';
          statusEl.textContent = 'Disabled';
        } else {
          statusEl.className = 'status-tag granted-tag';
          statusEl.textContent = 'Authorized';
        }

        badgesEl.appendChild(statusEl);
        if (hasPermission && isEnabled) {
          const launchUrl = server.displayUrl || server.pattern?.replace(/\*$/, '');
          if (launchUrl && /^https?:\/\//i.test(launchUrl)) {
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'server-open-btn';
            openBtn.textContent = 'Open';
            openBtn.title = `Open ${launchUrl}`;
            openBtn.addEventListener('click', () => {
              chrome.tabs.create({ url: launchUrl });
            });
            badgesEl.appendChild(openBtn);
          }
        }
        if (hasPermission && isEnabled && server.id) {
          badgesEl.appendChild(createLaunchDefaultButton(server.id, activeDefaultId));
        }

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'btn-remove';
        removeBtn.dataset.id = server.id || '';
        removeBtn.title = 'Remove server and revoke permission';
        removeBtn.setAttribute('aria-label', `Remove ${serverLabel}`);

        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '16');
        svg.setAttribute('height', '16');
        svg.setAttribute('fill', 'currentColor');
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z');
        svg.appendChild(path);
        removeBtn.appendChild(svg);

        removeBtn.addEventListener('click', () => {
          removeServer(server);
        });

        badgesEl.appendChild(removeBtn);

        itemEl.appendChild(mainEl);
        itemEl.appendChild(badgesEl);
        customServerList.appendChild(itemEl);
      }
    } catch (err) {
      console.error('[Playkeys Options] Error loading servers:', err);
    }
  }

  /**
   * Add Server: Request dynamic origin permission (Principle of Least Privilege)
   */
  addServerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rawUrl = serverUrlInput.value;

    let normalized;
    try {
      normalized = normalizeServerInput(rawUrl);
    } catch (err) {
      showNotice(err.message, true);
      return;
    }

    if (normalized.pattern === 'https://app.plex.tv/*') {
      showNotice('app.plex.tv is already built-in and enabled by default.');
      serverUrlInput.value = '';
      return;
    }

    try {
      const granted = await chrome.permissions.request({
        origins: [normalized.pattern]
      });

      if (!granted) {
        showNotice('Permission request was denied or cancelled.', true);
        return;
      }

      const result = await saveCustomServer(normalized);

      // Always re-sync dynamic content scripts (covers re-granting revoked permissions too)
      await chrome.runtime.sendMessage({ type: 'SYNC_CUSTOM_ORIGINS' });

      serverUrlInput.value = '';
      if (result.updated) {
        showNotice(`Refreshed authorization for ${normalized.pattern}`);
      } else {
        showNotice(`Successfully authorized and added ${normalized.pattern}`);
      }
      await loadServers();
    } catch (err) {
      console.error('[Playkeys Options] Add server failed:', err);
      showNotice(`Error adding server: ${err.message}`, true);
    }
  });

  /**
   * Remove Server & Revoke Dynamic Permissions
   */
  async function removeServer(server) {
    const serverLabel = normalizeServerCustomName(server.customName) || server.name;
    const confirmed = confirm(`Are you sure you want to remove "${serverLabel}" and revoke its origin permissions?`);
    if (!confirmed) return;

    try {
      const data = await chrome.storage.sync.get({
        customServers: [],
        customOrigins: [],
        builtinServerEnabled: true,
        defaultLaunchServerId: 'builtin'
      });
      const filteredServers = (data.customServers || []).filter((s) => s.id !== server.id);
      const patternStillUsed = filteredServers.some((s) => s.pattern === server.pattern);
      const filteredOrigins = patternStillUsed
        ? data.customOrigins || []
        : (data.customOrigins || []).filter((orig) => orig !== server.pattern);

      if (!patternStillUsed) {
        try {
          await chrome.permissions.remove({
            origins: [server.pattern]
          });
        } catch (permErr) {
          console.warn('[Playkeys Options] Permission revoke notice:', permErr);
        }
      }

      const permissionsById = await getPermissionsById(filteredServers);
      const { nextBuiltinEnabled, nextDefaultId } = resolveActiveServerConfig(
        filteredServers,
        permissionsById,
        data.builtinServerEnabled !== false,
        data.defaultLaunchServerId || 'builtin'
      );

      await chrome.storage.sync.set({
        customServers: filteredServers,
        customOrigins: filteredOrigins,
        builtinServerEnabled: nextBuiltinEnabled,
        defaultLaunchServerId: nextDefaultId
      });

      await chrome.runtime.sendMessage({ type: 'SYNC_CUSTOM_ORIGINS' });

      showNotice(`Removed ${normalizeServerCustomName(server.customName) || server.displayName} and revoked origin access.`);
      await loadServers();
    } catch (err) {
      console.error('[Playkeys Options] Remove error:', err);
      showNotice(`Error removing server: ${err.message}`, true);
    }
  }

  /**
   * Open Chrome Shortcuts management page
   */
  btnOpenChromeShortcuts.addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  /**
   * Populate shortcuts table with live keybindings from chrome.commands
   */
  async function loadShortcuts() {
    if (!chrome.commands?.getAll) return;
    try {
      const commands = await chrome.commands.getAll();
      for (const cmd of commands) {
        const row = document.querySelector(`tr[data-command="${CSS.escape(cmd.name)}"]`);
        if (!row) continue;
        const cell = row.querySelector('.shortcut-cell');
        if (!cell) continue;
        cell.replaceChildren();
        if (cmd.shortcut) {
          const kbd = document.createElement('kbd');
          kbd.textContent = cmd.shortcut;
          cell.appendChild(kbd);
        } else {
          const unassigned = document.createElement('span');
          unassigned.className = 'unassigned-key';
          unassigned.textContent = 'Unassigned';
          cell.appendChild(unassigned);
        }
      }
    } catch (err) {
      console.warn('[Playkeys Options] Shortcuts load error:', err);
    }
  }

  // Initial load
  loadServers();
  loadPreferences();
  loadShortcuts();

  window.addEventListener('focus', loadShortcuts);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) loadShortcuts();
  });

  /**
   * Load and bind Popup & Rating Preferences
   */
  let prefsToastTimer = null;
  let shortcutsToastTimer = null;

  function showHeaderToast(noticeEl, textEl, message, isShortcut = false) {
    if (!noticeEl || !textEl) return;
    textEl.textContent = message;
    noticeEl.classList.add('visible');
    noticeEl.setAttribute('aria-hidden', 'false');
    if (isShortcut) {
      clearTimeout(shortcutsToastTimer);
      shortcutsToastTimer = setTimeout(() => {
        noticeEl.classList.remove('visible');
        noticeEl.setAttribute('aria-hidden', 'true');
      }, 2600);
    } else {
      clearTimeout(prefsToastTimer);
      prefsToastTimer = setTimeout(() => {
        noticeEl.classList.remove('visible');
        noticeEl.setAttribute('aria-hidden', 'true');
      }, 2600);
    }
  }

  function showPrefsToast(message) {
    showHeaderToast(prefsSavedNotice, prefsSavedNoticeText, message, false);
  }

  function showShortcutsToast(message) {
    showHeaderToast(shortcutsSavedNotice, shortcutsSavedNoticeText, message, true);
  }

  function highlightSelectedCard(grid, attrName, value) {
    if (!grid) return;
    grid.querySelectorAll('.mode-card, .accent-pill, .step-pill').forEach((card) => {
      card.classList.toggle('selected', card.getAttribute(attrName) === String(value));
    });
  }

  const systemDarkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  let currentTheme = DEFAULT_THEME_ID;
  let currentBackground = normalizeBackgroundStyle();
  let currentRatingMode = DEFAULT_RATING_MODE;
  let currentProgressStyle = DEFAULT_PROGRESS_STYLE;
  let currentPopupShortcuts = { ...DEFAULT_POPUP_SHORTCUTS };
  let currentSeekStep = DEFAULT_SEEK_STEP;
  let currentVolumeStep = DEFAULT_VOLUME_STEP;
  let listeningShortcutActionId = null;
  let currentAccentId = DEFAULT_ACCENT_ID;
  let currentCustomHex = DEFAULT_CUSTOM_HEX;
  let pickerHsv = { h: 350, s: 0.74, v: 0.96 };

  const THEME_LABELS = { auto: 'Auto', dark: 'Dark', light: 'Light', black: 'Black' };
  const BG_LABELS = { blur: 'Blur', spotlight: 'Spotlight', gradient: 'Gradient', solid: 'Solid' };
  const PREVIEW_STAR_FULL = 'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z';
  const PREVIEW_STAR_HALF = 'M12 2L9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27Z';

  function syncThemeCache() {
    persistThemeCache(
      {
        popupTheme: currentTheme,
        popupBackground: currentBackground,
        accentColor: currentAccentId,
        customAccentHex: currentCustomHex
      },
      systemDarkQuery.matches
    );
  }

  function renderLivePreview() {
    if (!livePreviewPhone) return;
    const resolvedTheme = resolveThemeName(currentTheme, systemDarkQuery.matches);
    const tokens = resolveAccentTokens(currentAccentId, currentCustomHex, resolvedTheme);
    livePreviewPhone.dataset.previewTheme = resolvedTheme;
    livePreviewPhone.dataset.previewBackground = currentBackground;
    livePreviewPhone.style.setProperty('--preview-accent', tokens.accent);
    livePreviewPhone.style.setProperty('--preview-accent-hover', tokens.hover);
    livePreviewPhone.style.setProperty('--preview-accent-contrast', tokens.contrast);
    livePreviewPhone.style.setProperty('--preview-accent-glow', tokens.glow);

    if (previewMetaLabel) {
      previewMetaLabel.textContent = `${THEME_LABELS[currentTheme] || 'Dark'} • ${BG_LABELS[currentBackground] || 'Blur'}`;
    }

    if (previewConnLabel) {
      previewConnLabel.textContent = currentBuiltinServerName || 'app.plex.tv';
    }

    if (previewRatingRow && previewStars && previewThumbs) {
      if (currentRatingMode === 'off') {
        previewRatingRow.classList.add('hidden');
      } else {
        previewRatingRow.classList.remove('hidden');
        if (currentRatingMode === 'thumbs') {
          previewStars.classList.add('hidden');
          previewThumbs.classList.remove('hidden');
        } else {
          previewThumbs.classList.add('hidden');
          previewStars.classList.remove('hidden');
          const svgNS = 'http://www.w3.org/2000/svg';
          const score = currentRatingMode === 'whole_stars' ? 8 : 7;
          previewStars.replaceChildren();
          for (let i = 0; i < 5; i += 1) {
            const svg = document.createElementNS(svgNS, 'svg');
            svg.setAttribute('aria-hidden', 'true');
            svg.setAttribute('viewBox', '0 0 24 24');
            svg.setAttribute('width', '14');
            svg.setAttribute('height', '14');
            const bg = document.createElementNS(svgNS, 'path');
            bg.setAttribute('d', PREVIEW_STAR_FULL);
            bg.setAttribute('fill', 'currentColor');
            svg.appendChild(bg);
            const fullThreshold = (i + 1) * 2;
            const halfThreshold = fullThreshold - 1;
            if (score >= fullThreshold || score === halfThreshold) {
              const fg = document.createElementNS(svgNS, 'path');
              fg.setAttribute('d', score >= fullThreshold ? PREVIEW_STAR_FULL : PREVIEW_STAR_HALF);
              fg.setAttribute('fill', tokens.accent);
              svg.appendChild(fg);
            }
            previewStars.appendChild(svg);
          }
        }
      }
    }

    if (previewTimeline) {
      previewTimeline.dataset.style = currentProgressStyle;
    }
  }

  function hexToHsv(hex) {
    const clean = normalizeHex(hex, DEFAULT_CUSTOM_HEX).slice(1);
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h = Math.round(h * 60);
      if (h < 0) h += 360;
    }
    const s = max === 0 ? 0 : d / max;
    const v = max;
    return { h, s, v };
  }

  function hsvToHex(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    const toHex = (n) =>
      Math.max(0, Math.min(255, Math.round((n + m) * 255)))
        .toString(16)
        .padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }

  function applyCardSelection(grid, radios, attrName, value) {
    const strVal = String(value);
    radios.forEach((radio) => {
      radio.checked = radio.value === strVal;
    });
    highlightSelectedCard(grid, attrName, strVal);
  }

  function renderPickerUi(hsv) {
    if (colorSvPad) {
      colorSvPad.style.backgroundColor = `hsl(${hsv.h}, 100%, 50%)`;
      colorSvPad.setAttribute('aria-valuenow', String(Math.round(hsv.v * 100)));
      colorSvPad.setAttribute(
        'aria-valuetext',
        `Saturation ${Math.round(hsv.s * 100)}%, Brightness ${Math.round(hsv.v * 100)}%`
      );
    }
    if (colorSvThumb) {
      colorSvThumb.style.left = `${Math.round(hsv.s * 100)}%`;
      colorSvThumb.style.top = `${Math.round((1 - hsv.v) * 100)}%`;
    }
    if (colorHueSlider) {
      colorHueSlider.value = String(Math.round(hsv.h));
    }
  }

  function syncCustomAccentDisplay(hex, updateHsv = true) {
    const normalized = normalizeHex(hex, DEFAULT_CUSTOM_HEX);
    currentCustomHex = normalized;
    if (updateHsv) {
      pickerHsv = hexToHsv(normalized);
    }
    if (customAccentSwatch) customAccentSwatch.style.background = normalized;
    if (popoverColorPreview) popoverColorPreview.style.background = normalized;
    if (customAccentHexEl) customAccentHexEl.textContent = normalized.toUpperCase();
    if (customAccentHexInput && document.activeElement !== customAccentHexInput) {
      customAccentHexInput.value = normalized.toUpperCase();
    }
    renderPickerUi(pickerHsv);
  }

  function bindCardPreference(grid, radios, attrName, storageKey, validSet, fallback, message, onApply = null) {
    radios.forEach((radio) => {
      radio.addEventListener('change', async () => {
        if (!radio.checked) return;
        const val = validSet.has(radio.value) ? radio.value : fallback;
        highlightSelectedCard(grid, attrName, val);
        if (onApply) onApply(val);
        try {
          await chrome.storage.sync.set({ [storageKey]: val });
          showPrefsToast(message);
        } catch (err) {
          console.warn(`[Playkeys Options] ${storageKey} save error:`, err);
        }
      });
    });
  }

  async function loadPreferences() {
    try {
      const data = await chrome.storage.sync.get(EXPORT_PREF_DEFAULTS);
      const migrationPatch = findLegacySyncMigrations(data);
      if (migrationPatch) {
        chrome.storage.sync.set(migrationPatch).catch(() => {});
      }
      const prefs = resolveStoredPrefs(data);
      const {
        popupTheme: theme,
        accentColor: accentId,
        customAccentHex: customHex,
        popupBackground: background,
        ratingMode: mode,
        progressBarStyle: style,
        toolbarIndicatorStyle: indicator
      } = prefs;

      currentAccentId = accentId;
      currentTheme = theme;
      currentBackground = background;
      currentRatingMode = mode;
      currentProgressStyle = style;
      currentPopupShortcuts = prefs.popupShortcuts;
      currentSeekStep = prefs.seekStepSeconds;
      currentVolumeStep = prefs.volumeStepPercent;
      currentBuiltinServerName = normalizeServerCustomName(data.builtinServerName);
      syncCustomAccentDisplay(customHex);
      applyAccentToRoot(accentId, customHex, 'dark');
      syncThemeCache();
      renderLivePreview();

      applyCardSelection(popupThemeGrid, popupThemeRadios, 'data-theme', theme);
      applyCardSelection(accentColorGrid, accentColorRadios, 'data-accent', accentId);
      applyCardSelection(popupBackgroundGrid, popupBackgroundRadios, 'data-background', background);
      applyCardSelection(ratingModeGrid, ratingModeRadios, 'data-mode', mode);
      applyCardSelection(progressBarStyleGrid, progressBarStyleRadios, 'data-style', style);
      applyCardSelection(toolbarIndicatorGrid, toolbarIndicatorRadios, 'data-indicator', indicator);
      const highlightEnabled = Boolean(prefs.highlightUnknownTracks);
      if (highlightUnknownTracksToggle) {
        highlightUnknownTracksToggle.checked = highlightEnabled;
      }
      if (advancedDiagnosticsCard && highlightEnabled) {
        advancedDiagnosticsCard.open = true;
      }
      syncAdvancedDiagnosticsBadge(highlightEnabled);
      applyCardSelection(seekStepGrid, seekStepRadios, 'data-step', currentSeekStep);
      applyCardSelection(volumeStepGrid, volumeStepRadios, 'data-step', currentVolumeStep);
      updateStepDescriptions();
      renderPopupShortcutsTable();
    } catch (err) {
      console.warn('[Playkeys Options] Preferences load error:', err);
    }
  }

  async function saveCustomAccent(hex) {
    syncThemeCache();
    renderLivePreview();
    try {
      await chrome.storage.sync.set({
        accentColor: 'custom',
        customAccentHex: hex
      });
      showPrefsToast('Custom accent saved.');
    } catch (err) {
      console.warn('[Playkeys Options] customAccentHex save error:', err);
    }
  }

  function previewCustomAccent(hex, updateHsv = true) {
    const normalized = normalizeHex(hex, currentCustomHex);
    currentAccentId = 'custom';
    syncCustomAccentDisplay(normalized, updateHsv);
    applyCardSelection(accentColorGrid, accentColorRadios, 'data-accent', 'custom');
    applyAccentToRoot('custom', normalized, 'dark');
    renderLivePreview();
    return normalized;
  }

  function setCustomPopoverOpen(isOpen) {
    if (!customColorPopover || !btnToggleCustomPicker) return;
    if (isOpen) {
      const wrap = customColorPopover.closest('.custom-accent-wrap');
      const rect = wrap ? wrap.getBoundingClientRect() : null;
      const shouldAlignLeft = Boolean(rect && rect.right < 260);
      customColorPopover.classList.toggle('align-left', shouldAlignLeft);
    }
    customColorPopover.classList.toggle('hidden', !isOpen);
    btnToggleCustomPicker.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  }

  accentColorRadios.forEach((radio) => {
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      const accentId = VALID_ACCENT_IDS.has(radio.value) ? radio.value : DEFAULT_ACCENT_ID;
      currentAccentId = accentId;
      highlightSelectedCard(accentColorGrid, 'data-accent', accentId);
      applyAccentToRoot(accentId, currentCustomHex, 'dark');
      syncThemeCache();
      renderLivePreview();
      if (accentId !== 'custom') {
        setCustomPopoverOpen(false);
      }
      try {
        await chrome.storage.sync.set({
          accentColor: accentId,
          customAccentHex: currentCustomHex
        });
        showPrefsToast('Accent color saved.');
      } catch (err) {
        console.warn('[Playkeys Options] accentColor save error:', err);
      }
    });
  });

  if (btnToggleCustomPicker && customColorPopover) {
    btnToggleCustomPicker.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const willOpen = customColorPopover.classList.contains('hidden');
      setCustomPopoverOpen(willOpen);
    });

    document.addEventListener('click', (e) => {
      if (customColorPopover.classList.contains('hidden')) return;
      if (!(e.target instanceof Element) || !e.target.closest('.custom-accent-wrap')) {
        setCustomPopoverOpen(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !customColorPopover.classList.contains('hidden')) {
        const wasFocusedInside = customColorPopover.contains(document.activeElement);
        setCustomPopoverOpen(false);
        if (wasFocusedInside) {
          btnToggleCustomPicker.focus();
        }
      }
    });
  }

  if (colorSvPad) {
    let draggingSv = false;
    const updateSvFromPointer = (clientX, clientY) => {
      const rect = colorSvPad.getBoundingClientRect();
      const s = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const v = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / rect.height));
      pickerHsv = { ...pickerHsv, s, v };
      const hex = hsvToHex(pickerHsv.h, s, v);
      previewCustomAccent(hex, false);
      return hex;
    };

    colorSvPad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      draggingSv = true;
      colorSvPad.setPointerCapture(e.pointerId);
      updateSvFromPointer(e.clientX, e.clientY);
    });

    colorSvPad.addEventListener('pointermove', (e) => {
      if (!draggingSv) return;
      updateSvFromPointer(e.clientX, e.clientY);
    });

    colorSvPad.addEventListener('pointerup', (e) => {
      if (!draggingSv) return;
      draggingSv = false;
      const hex = updateSvFromPointer(e.clientX, e.clientY);
      saveCustomAccent(hex);
    });

    colorSvPad.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.1 : 0.03;
      let { s, v } = pickerHsv;
      if (e.key === 'ArrowRight') s = Math.min(1, s + step);
      else if (e.key === 'ArrowLeft') s = Math.max(0, s - step);
      else if (e.key === 'ArrowUp') v = Math.min(1, v + step);
      else if (e.key === 'ArrowDown') v = Math.max(0, v - step);
      else return;

      e.preventDefault();
      pickerHsv = { ...pickerHsv, s, v };
      const hex = hsvToHex(pickerHsv.h, s, v);
      previewCustomAccent(hex, false);
      saveCustomAccent(hex);
    });
  }

  if (colorHueSlider) {
    colorHueSlider.addEventListener('input', (e) => {
      const h = Number(e.target.value) || 0;
      pickerHsv = { ...pickerHsv, h };
      const hex = hsvToHex(h, pickerHsv.s, pickerHsv.v);
      previewCustomAccent(hex, false);
    });

    colorHueSlider.addEventListener('change', (e) => {
      const h = Number(e.target.value) || 0;
      pickerHsv = { ...pickerHsv, h };
      const hex = hsvToHex(h, pickerHsv.s, pickerHsv.v);
      previewCustomAccent(hex, false);
      saveCustomAccent(hex);
    });
  }

  quickSwatches.forEach((btn) => {
    btn.addEventListener('click', () => {
      const hex = previewCustomAccent(btn.dataset.hex, true);
      saveCustomAccent(hex);
    });
  });

  if (customAccentHexInput) {
    customAccentHexInput.addEventListener('input', (e) => {
      const raw = e.target.value.trim();
      const withHash = raw.startsWith('#') ? raw : `#${raw}`;
      if (/^#[0-9a-fA-F]{6}$/.test(withHash)) {
        previewCustomAccent(withHash, true);
      }
    });

    customAccentHexInput.addEventListener('change', (e) => {
      const raw = e.target.value.trim();
      const withHash = raw.startsWith('#') ? raw : `#${raw}`;
      const hex = previewCustomAccent(withHash, true);
      customAccentHexInput.value = hex.toUpperCase();
      saveCustomAccent(hex);
    });
  }

  if (btnEyedropper && 'EyeDropper' in window) {
    btnEyedropper.classList.remove('hidden');
    btnEyedropper.addEventListener('click', async () => {
      try {
        const eyeDropper = new window.EyeDropper();
        const result = await eyeDropper.open();
        if (result?.sRGBHex) {
          const hex = previewCustomAccent(result.sRGBHex, true);
          saveCustomAccent(hex);
        }
      } catch (_) {
        // User cancelled eyedropper
      }
    });
  }

  bindCardPreference(popupThemeGrid, popupThemeRadios, 'data-theme', 'popupTheme', VALID_THEMES, DEFAULT_THEME_ID, 'Theme preference saved.', (val) => {
    currentTheme = val;
    syncThemeCache();
    renderLivePreview();
  });
  bindCardPreference(popupBackgroundGrid, popupBackgroundRadios, 'data-background', 'popupBackground', VALID_BACKGROUNDS, normalizeBackgroundStyle(), 'Background style saved.', (val) => {
    currentBackground = val;
    syncThemeCache();
    renderLivePreview();
  });
  bindCardPreference(ratingModeGrid, ratingModeRadios, 'data-mode', 'ratingMode', VALID_RATING_MODES, DEFAULT_RATING_MODE, 'Rating preference saved.', (val) => {
    currentRatingMode = val;
    renderLivePreview();
  });
  bindCardPreference(progressBarStyleGrid, progressBarStyleRadios, 'data-style', 'progressBarStyle', VALID_PROGRESS_STYLES, DEFAULT_PROGRESS_STYLE, 'Progress bar style saved.', (val) => {
    currentProgressStyle = val;
    renderLivePreview();
  });
  bindCardPreference(toolbarIndicatorGrid, toolbarIndicatorRadios, 'data-indicator', 'toolbarIndicatorStyle', VALID_INDICATOR_STYLES, DEFAULT_INDICATOR_STYLE, 'Toolbar indicator saved.');

  function syncAdvancedDiagnosticsBadge(isActive) {
    if (advancedActiveBadge) {
      advancedActiveBadge.classList.toggle('hidden', !isActive);
    }
  }

  if (highlightUnknownTracksToggle) {
    highlightUnknownTracksToggle.addEventListener('change', async () => {
      const enabled = highlightUnknownTracksToggle.checked;
      syncAdvancedDiagnosticsBadge(enabled);
      try {
        await chrome.storage.sync.set({ highlightUnknownTracks: enabled });
        showPrefsToast(enabled ? 'Unknown track highlight enabled.' : 'Unknown track highlight disabled.');
      } catch (err) {
        highlightUnknownTracksToggle.checked = !enabled;
        syncAdvancedDiagnosticsBadge(!enabled);
        console.warn('[Playkeys Options] highlightUnknownTracks save error:', err);
      }
    });
  }

  systemDarkQuery.addEventListener('change', () => {
    if (currentTheme === 'auto') {
      syncThemeCache();
      renderLivePreview();
    }
  });

  if (btnExportSettings) {
    btnExportSettings.addEventListener('click', async () => {
      try {
        const data = await chrome.storage.sync.get({ ...EXPORT_PREF_DEFAULTS, customOrigins: [] });
        const now = new Date();
        const payload = buildExportPayload(data, now);
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = formatExportFilename(now);
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showPrefsToast('Settings exported.');
      } catch (err) {
        console.warn('[Playkeys Options] Export error:', err);
      }
    });
  }

  if (btnImportSettings && importSettingsInput) {
    btnImportSettings.addEventListener('click', () => {
      importSettingsInput.value = '';
      importSettingsInput.click();
    });

    importSettingsInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const rawText = await file.text();
        const { nextSync, candidateOrigins } = parseAndMigrateImport(rawText);

        if (candidateOrigins.length > 0 && chrome.permissions?.request) {
          try {
            await chrome.permissions.request({ origins: candidateOrigins });
          } catch {
            // User may deny; loadServers still reflects actual granted state
          }
        }

        await chrome.storage.sync.set(nextSync);
        await chrome.runtime.sendMessage({ type: 'SYNC_CUSTOM_ORIGINS' }).catch(() => {});
        await Promise.all([loadPreferences(), loadServers()]);
        showPrefsToast('Settings imported.');
      } catch (err) {
        console.warn('[Playkeys Options] Import error:', err);
        showPrefsToast(err?.message === 'No recognized Playkeys settings found in file.'
          ? 'No recognized settings found in file.'
          : 'Invalid settings file.');
      }
    });
  }

  function getVolumeStepDesc(direction) {
    return `${direction === 'up' ? 'Increase' : 'Decrease'} volume by ${currentVolumeStep}%`;
  }

  function getSeekStepDesc(direction, verb = 'Jump') {
    return `${verb} ${direction === 'forward' ? 'forward' : 'back'} ${formatSeekStepPhrase(currentSeekStep)}`;
  }

  function getActionDisplayInfo(action) {
    const seekLabel = formatSeekStepLabel(currentSeekStep);
    const seekPhrase = formatSeekStepPhrase(currentSeekStep);
    switch (action.id) {
      case 'volumeUp':
        return { label: action.label, description: getVolumeStepDesc('up') };
      case 'volumeDown':
        return { label: action.label, description: getVolumeStepDesc('down') };
      case 'seekBack':
        return {
          label: `Seek Back ${seekLabel}`,
          description: `Rewind playback by ${seekPhrase}`
        };
      case 'seekForward':
        return {
          label: `Seek Forward ${seekLabel}`,
          description: `Advance playback by ${seekPhrase}`
        };
      default:
        return { label: action.label, description: action.description };
    }
  }

  function updateStepDescriptions() {
    const updates = [
      ['volume_up', getVolumeStepDesc('up')],
      ['volume_down', getVolumeStepDesc('down')],
      ['seek_forward', getSeekStepDesc('forward')],
      ['seek_backward', getSeekStepDesc('back')]
    ];
    for (const [cmd, desc] of updates) {
      const cell = document.querySelector(`tr[data-command="${cmd}"] .cmd-desc-cell`);
      if (cell) cell.textContent = desc;
    }
  }

  seekStepRadios.forEach((radio) => {
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      currentSeekStep = resolveStepOption(radio.value, SEEK_STEP_OPTIONS, DEFAULT_SEEK_STEP);
      highlightSelectedCard(seekStepGrid, 'data-step', currentSeekStep);
      updateStepDescriptions();
      renderPopupShortcutsTable();
      try {
        await chrome.storage.sync.set({ seekStepSeconds: currentSeekStep });
        showShortcutsToast(`Seek step set to ${formatSeekStepLabel(currentSeekStep)}.`);
      } catch (err) {
        console.warn('[Playkeys Options] seekStepSeconds save error:', err);
      }
    });
  });

  volumeStepRadios.forEach((radio) => {
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      currentVolumeStep = resolveStepOption(radio.value, VOLUME_STEP_OPTIONS, DEFAULT_VOLUME_STEP);
      highlightSelectedCard(volumeStepGrid, 'data-step', currentVolumeStep);
      updateStepDescriptions();
      renderPopupShortcutsTable();
      try {
        await chrome.storage.sync.set({ volumeStepPercent: currentVolumeStep });
        showShortcutsToast(`Volume step set to ${currentVolumeStep}%.`);
      } catch (err) {
        console.warn('[Playkeys Options] volumeStepPercent save error:', err);
      }
    });
  });

  /**
   * Render & Bind Customizable Popup Shortcuts
   */
  function renderPopupShortcutsTable() {
    if (!popupShortcutsBody) return;
    popupShortcutsBody.replaceChildren();

    for (const action of POPUP_SHORTCUT_ACTIONS) {
      const display = getActionDisplayInfo(action);
      const tr = document.createElement('tr');

      const actionTd = document.createElement('td');
      actionTd.className = 'action-cell';
      actionTd.textContent = display.label;

      const keyTd = document.createElement('td');
      const bindBtn = document.createElement('button');
      bindBtn.type = 'button';
      const currentBinding = currentPopupShortcuts[action.id] || '';
      const isListening = listeningShortcutActionId === action.id;
      bindBtn.className = `shortcut-bind-btn${isListening ? ' is-listening' : ''}${!isListening && !currentBinding ? ' is-unassigned' : ''}`;
      bindBtn.textContent = isListening
        ? 'Press key...'
        : currentBinding
          ? formatShortcutLabel(currentBinding)
          : 'Unassigned';
      bindBtn.setAttribute('aria-label', `${display.label} shortcut: ${currentBinding ? formatShortcutLabel(currentBinding) : 'Unassigned'}. Click to change.`);

      bindBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        listeningShortcutActionId = listeningShortcutActionId === action.id ? null : action.id;
        renderPopupShortcutsTable();
        if (listeningShortcutActionId) {
          const activeBtn = popupShortcutsBody.querySelector('.shortcut-bind-btn.is-listening');
          if (activeBtn) activeBtn.focus();
        }
      });

      keyTd.appendChild(bindBtn);

      const descTd = document.createElement('td');
      descTd.textContent = display.description;

      tr.appendChild(actionTd);
      tr.appendChild(keyTd);
      tr.appendChild(descTd);
      popupShortcutsBody.appendChild(tr);
    }
  }

  async function savePopupShortcuts(nextMap, toastMsg = 'Popup shortcut updated.') {
    currentPopupShortcuts = resolvePopupShortcuts(nextMap);
    renderPopupShortcutsTable();
    try {
      await chrome.storage.sync.set({ popupShortcuts: currentPopupShortcuts });
      showShortcutsToast(toastMsg);
    } catch (err) {
      console.warn('[Playkeys Options] popupShortcuts save error:', err);
    }
  }

  document.addEventListener('keydown', (e) => {
    if (!listeningShortcutActionId) return;
    if (e.key === 'Tab') {
      listeningShortcutActionId = null;
      renderPopupShortcutsTable();
      return;
    }
    e.preventDefault();
    e.stopPropagation();

    const targetId = listeningShortcutActionId;
    if (e.key === 'Escape') {
      listeningShortcutActionId = null;
      renderPopupShortcutsTable();
      return;
    }

    if (e.key === 'Backspace' || e.key === 'Delete') {
      listeningShortcutActionId = null;
      savePopupShortcuts({ ...currentPopupShortcuts, [targetId]: '' }, 'Popup shortcut cleared.');
      return;
    }

    const combo = serializeKeyEvent(e);
    if (!combo) return;

    const updated = { ...currentPopupShortcuts };
    let clearedActionLabel = '';
    for (const action of POPUP_SHORTCUT_ACTIONS) {
      if (action.id !== targetId && updated[action.id] === combo) {
        updated[action.id] = '';
        clearedActionLabel = action.label;
      }
    }
    updated[targetId] = combo;
    listeningShortcutActionId = null;
    const msg = clearedActionLabel
      ? `Bound ${formatShortcutLabel(combo)} (cleared ${clearedActionLabel}).`
      : `Bound ${formatShortcutLabel(combo)}.`;
    savePopupShortcuts(updated, msg);
  });

  const cancelShortcutListening = () => {
    if (listeningShortcutActionId) {
      listeningShortcutActionId = null;
      renderPopupShortcutsTable();
    }
  };

  document.addEventListener('click', cancelShortcutListening);
  window.addEventListener('blur', cancelShortcutListening);

  if (btnResetPopupShortcuts) {
    btnResetPopupShortcuts.addEventListener('click', () => {
      listeningShortcutActionId = null;
      savePopupShortcuts({ ...DEFAULT_POPUP_SHORTCUTS }, 'Popup shortcuts reset to WASD defaults.');
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (
      changes.customServers ||
      changes.customOrigins ||
      changes.builtinServerEnabled ||
      changes.builtinServerName ||
      changes.defaultLaunchServerId
    ) {
      if (changes.builtinServerName) {
        currentBuiltinServerName = normalizeServerCustomName(changes.builtinServerName.newValue);
        renderLivePreview();
      }
      if (!editingServerKey) {
        loadServers();
      }
    }
    if (
      !listeningShortcutActionId &&
      (changes.popupTheme ||
        changes.accentColor ||
        changes.customAccentHex ||
        changes.popupBackground ||
        changes.ratingMode ||
        changes.progressBarStyle ||
        changes.toolbarIndicatorStyle ||
        changes.highlightUnknownTracks ||
        changes.popupShortcuts ||
        changes.seekStepSeconds ||
        changes.volumeStepPercent)
    ) {
      loadPreferences();
    }
  });
});
