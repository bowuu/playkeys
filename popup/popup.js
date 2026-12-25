/**
 * Playkeys - Popup Controller
 * Manages UI updates, user interactions, timeline scrubbing,
 * track ratings (5-star half/whole & thumbs), quick server authorization,
 * and player control dispatching.
 */

import {
  backfillLegacyServers,
  formatHostDisplay,
  getPatternPermissionMap,
  isSafeHttpUrl,
  normalizeServerCustomName,
  normalizeServerInput,
  resolveServerDisplayLabel,
  saveCustomServer
} from '../shared/servers.js';
import {
  DEFAULT_ACCENT_ID,
  DEFAULT_CUSTOM_HEX,
  VALID_ACCENT_IDS,
  applyAccentToRoot,
  normalizeHex,
  persistThemeCache as persistSharedThemeCache
} from '../shared/accents.js';
import { buildQualityPillParts } from '../shared/media-format.js';
import { STAR_FULL_PATH, STAR_HALF_PATH } from '../shared/ui-constants.js';
import {
  DEFAULT_POPUP_SHORTCUTS,
  DEFAULT_SEEK_STEP,
  DEFAULT_VOLUME_STEP,
  SEEK_STEP_OPTIONS,
  VOLUME_STEP_OPTIONS,
  resolvePopupShortcuts,
  resolveStepOption,
  serializeKeyEvent
} from '../shared/shortcuts.js';
import {
  DEFAULT_HIGHLIGHT_UNKNOWN_TRACKS,
  DEFAULT_PROGRESS_STYLE,
  DEFAULT_RATING_MODE,
  DEFAULT_THEME_ID,
  EXPORT_PREF_DEFAULTS,
  normalizeBackgroundStyle,
  normalizeProgressStyle,
  normalizeRatingMode,
  normalizeThemeStyle,
  resolveStoredPrefs
} from '../shared/prefs.js';

document.addEventListener('DOMContentLoaded', () => {
  // DOM References
  const playerCard = document.getElementById('playerCard');
  const emptyState = document.getElementById('emptyState');
  const headerConnectionControl = document.getElementById('headerConnectionControl');
  const connectionPillGroup = document.getElementById('connectionPillGroup');
  const connectionBadge = document.getElementById('connectionBadge');
  const pinnedBadgeIcon = document.getElementById('pinnedBadgeIcon');
  const btnTabSwitcher = document.getElementById('btnTabSwitcher');
  const tabSwitcherPopover = document.getElementById('tabSwitcherPopover');
  const popupToast = document.getElementById('popupToast');
  let popupToastTimer = null;

  const showPopupToast = (message, durationMs = 3000) => {
    if (!popupToast || !message) return;
    popupToast.textContent = message;
    popupToast.classList.remove('hidden');
    clearTimeout(popupToastTimer);
    popupToastTimer = setTimeout(() => {
      popupToast.classList.add('hidden');
    }, durationMs);
  };

  const sanitizeArtworkUrl = (rawUrl) => (isSafeHttpUrl(rawUrl) ? rawUrl.trim() : '');
  const FLYOUT_DEFAULT_WIDTH = 370;
  const FLYOUT_DEFAULT_HEIGHT = 550;
  const FLYOUT_FRAME_DELTA_W = 16;
  const FLYOUT_FRAME_DELTA_H = 38;
  const POPOUT_DEFAULT_SIZE_TOLERANCE = 6;
  const popoutBtn = document.getElementById('popoutBtn');
  const unpopoutBtn = document.getElementById('unpopoutBtn');
  const resetPopoutSizeBtn = document.getElementById('resetPopoutSizeBtn');
  const isPopoutWindow = new URLSearchParams(window.location.search).get('popout') === '1';
  if (isPopoutWindow) {
    document.body.classList.add('popout-window');
    if (popoutBtn) popoutBtn.classList.add('hidden');
    if (unpopoutBtn) unpopoutBtn.classList.remove('hidden');

    const isPopoutAtDefaultSize = () =>
      Math.abs(window.innerWidth - FLYOUT_DEFAULT_WIDTH) <= POPOUT_DEFAULT_SIZE_TOLERANCE &&
      Math.abs(window.innerHeight - FLYOUT_DEFAULT_HEIGHT) <= POPOUT_DEFAULT_SIZE_TOLERANCE;

    const updateResetPopoutSizeVisibility = () => {
      if (!resetPopoutSizeBtn) return;
      resetPopoutSizeBtn.classList.toggle('hidden', isPopoutAtDefaultSize());
    };
    updateResetPopoutSizeVisibility();

    let lastSavedBoundsKey = '';
    const savePopoutBounds = async (overrideBounds = null, { checkWindowState = false } = {}) => {
      try {
        if (!chrome.storage?.local) return;
        if (checkWindowState && chrome.windows?.getCurrent) {
          const win = await chrome.windows.getCurrent().catch(() => null);
          if (win?.state && win.state !== 'normal') return;
        }
        const width = Number.isFinite(overrideBounds?.width) ? Math.round(overrideBounds.width) : window.outerWidth;
        const height = Number.isFinite(overrideBounds?.height) ? Math.round(overrideBounds.height) : window.outerHeight;
        if (width < 200 || height < 140) return;
        const rawLeft = Number.isFinite(window.screenX) ? Math.round(window.screenX) : null;
        const rawTop = Number.isFinite(window.screenY) ? Math.round(window.screenY) : null;
        const hasValidCoords =
          rawLeft !== null && rawTop !== null && rawLeft > -10000 && rawTop > -10000 && rawLeft < 10000 && rawTop < 10000;
        const left = hasValidCoords ? rawLeft : null;
        const top = hasValidCoords ? rawTop : null;
        const key = `${width}|${height}|${left}|${top}`;
        if (!overrideBounds && key === lastSavedBoundsKey) return;
        lastSavedBoundsKey = key;
        await chrome.storage.local.set({ popoutBounds: { width, height, left, top } });
      } catch {
        // Ignore storage errors
      }
    };

    let popoutSaveTimer = null;
    let popoutBounceRaf = null;
    const handlePopoutResize = () => {
      updateResetPopoutSizeVisibility();
      if (typeof syncPopoutSplitView === 'function') syncPopoutSplitView();
      if (popoutBounceRaf !== null) cancelAnimationFrame(popoutBounceRaf);
      popoutBounceRaf = requestAnimationFrame(() => {
        popoutBounceRaf = null;
        refreshAllMetaBounces();
        if (typeof renderQueueVirtualWindow === 'function' && isQueuePanelVisible()) {
          renderQueueVirtualWindow(false);
        }
      });
      clearTimeout(popoutSaveTimer);
      popoutSaveTimer = setTimeout(() => {
        popoutSaveTimer = null;
        savePopoutBounds(null, { checkWindowState: true });
      }, 250);
    };
    window.addEventListener('blur', () => {
      if (popoutSaveTimer) {
        clearTimeout(popoutSaveTimer);
        popoutSaveTimer = null;
        savePopoutBounds(null, { checkWindowState: true });
      }
    });
    window.addEventListener('pagehide', () => {
      if (popoutSaveTimer) {
        clearTimeout(popoutSaveTimer);
        popoutSaveTimer = null;
        savePopoutBounds(null, { checkWindowState: false });
      }
    });
    window.addEventListener('load', () => {
      window.addEventListener('resize', handlePopoutResize);
    });

    const getPopoutFrameDelta = () => {
      const rawW =
        Number.isFinite(window.outerWidth) && Number.isFinite(window.innerWidth)
          ? window.outerWidth - window.innerWidth
          : NaN;
      const rawH =
        Number.isFinite(window.outerHeight) && Number.isFinite(window.innerHeight)
          ? window.outerHeight - window.innerHeight
          : NaN;
      const frameW = Number.isFinite(rawW) && rawW >= 0 && rawW <= 48 ? rawW : FLYOUT_FRAME_DELTA_W;
      const frameH = Number.isFinite(rawH) && rawH >= 16 && rawH <= 96 ? rawH : FLYOUT_FRAME_DELTA_H;
      return { frameW, frameH };
    };

    if (resetPopoutSizeBtn) {
      resetPopoutSizeBtn.addEventListener('click', async () => {
        if (!chrome.windows?.getCurrent || !chrome.windows?.update) return;
        try {
          const win = await chrome.windows.getCurrent();
          if (!win?.id) return;
          if (win.state && win.state !== 'normal') {
            await chrome.windows.update(win.id, { state: 'normal' });
            await new Promise((resolve) => setTimeout(resolve, 60));
          }
          const { frameW, frameH } = getPopoutFrameDelta();
          const targetWidth = Math.round(FLYOUT_DEFAULT_WIDTH + frameW);
          const targetHeight = Math.round(FLYOUT_DEFAULT_HEIGHT + frameH);
          await chrome.windows.update(win.id, {
            state: 'normal',
            width: targetWidth,
            height: targetHeight
          });
          clearTimeout(popoutSaveTimer);
          savePopoutBounds({ width: targetWidth, height: targetHeight });
          updateResetPopoutSizeVisibility();
        } catch (err) {
          console.warn('[Playkeys Popup] Failed to reset popout window size:', err);
        }
      });
    }

    // Re-commit popout favicons after initial window creation so Windows taskbar binds ICON_BIG on cold starts
    window.addEventListener(
      'load',
      () => {
        const preload = new Image();
        preload.src = '../icons/icon48.png';
        const refreshFavicons = () => {
          setTimeout(() => {
            document.querySelectorAll('link[rel="icon"]').forEach((link) => {
              const baseHref = (link.getAttribute('href') || '').split('?')[0];
              if (!baseHref) return;
              const next = link.cloneNode(true);
              next.setAttribute('href', `${baseHref}?popout=1`);
              link.replaceWith(next);
            });
          }, 180);
        };
        if (typeof preload.decode === 'function') {
          preload.decode().then(refreshFavicons).catch(refreshFavicons);
        } else {
          refreshFavicons();
        }
      },
      { once: true }
    );
  }
  const optionsBtn = document.getElementById('optionsBtn');

  // Detected Unconfigured Server Banner
  const unconfiguredBanner = document.getElementById('unconfiguredBanner');
  const detectedServerUrl = document.getElementById('detectedServerUrl');
  const btnGrantDetected = document.getElementById('btnGrantDetected');

  // Track Metadata
  const trackArtwork = document.getElementById('trackArtwork');
  const trackArtworkGlow = document.getElementById('trackArtworkGlow');
  const artworkPlaceholder = document.getElementById('artworkPlaceholder');
  const trackTitle = document.getElementById('trackTitle');
  const trackArtist = document.getElementById('trackArtist');
  const trackAlbum = document.getElementById('trackAlbum');
  const qualityPillRow = document.getElementById('qualityPillRow');
  const qualityPillVideo = document.getElementById('qualityPillVideo');
  const qualityPillAudio = document.getElementById('qualityPillAudio');

  // Rating Controls
  const ratingSection = document.getElementById('ratingSection');
  const starRatingRow = document.getElementById('starRatingRow');
  const thumbsRatingRow = document.getElementById('thumbsRatingRow');
  const btnThumbDown = document.getElementById('btnThumbDown');
  const btnThumbUp = document.getElementById('btnThumbUp');

  // Timeline
  const currentTimeEl = document.getElementById('currentTime');
  const totalDurationEl = document.getElementById('totalDuration');
  const seekBarWrapper = document.getElementById('seekBarWrapper');
  const seekWaveSvg = document.getElementById('seekWaveSvg');
  const waveUnplayed = document.getElementById('waveUnplayed');
  const wavePlayed = document.getElementById('wavePlayed');
  const waveThumb = document.getElementById('waveThumb');
  const seekBar = document.getElementById('seekBar');

  // Controls
  const btnShuffle = document.getElementById('btnShuffle');
  const btnPrev = document.getElementById('btnPrev');
  const btnPlayPause = document.getElementById('btnPlayPause');
  const iconPlay = document.getElementById('iconPlay');
  const iconPause = document.getElementById('iconPause');
  const btnNext = document.getElementById('btnNext');
  const btnRepeat = document.getElementById('btnRepeat');
  const repeatOneGlyph = document.getElementById('repeatOneGlyph');

  // Volume
  const btnMute = document.getElementById('btnMute');
  const iconVolHigh = document.getElementById('iconVolHigh');
  const iconVolWaveMid = document.getElementById('iconVolWaveMid');
  const iconVolWaveHigh = document.getElementById('iconVolWaveHigh');
  const iconVolMuted = document.getElementById('iconVolMuted');
  const volumeControl = document.getElementById('volumeControl');
  const btnVolumeTrigger = document.getElementById('btnVolumeTrigger');
  const iconTriggerVolHigh = document.getElementById('iconTriggerVolHigh');
  const iconTriggerVolWaveMid = document.getElementById('iconTriggerVolWaveMid');
  const iconTriggerVolWaveHigh = document.getElementById('iconTriggerVolWaveHigh');
  const iconTriggerVolMuted = document.getElementById('iconTriggerVolMuted');
  const volumePopover = document.getElementById('volumePopover');
  const volumeSlider = document.getElementById('volumeSlider');
  const volumePercent = document.getElementById('volumePercent');

  // Empty State Actions
  const launchSplitGroup = document.getElementById('launchSplitGroup');
  const openPlexWebBtn = document.getElementById('openPlexWebBtn');
  const btnLaunchMenu = document.getElementById('btnLaunchMenu');
  const launchServerPopover = document.getElementById('launchServerPopover');
  const openOptionsBtn = document.getElementById('openOptionsBtn');

  // View Switching & Play Queue
  const btnQueue = document.getElementById('btnQueue');
  const tabPlayerPanel = document.getElementById('tabPlayerPanel');
  const tabQueuePanel = document.getElementById('tabQueuePanel');
  const queueTitle = document.getElementById('queueTitle');
  const queueMeta = document.getElementById('queueMeta');
  const btnLocateQueue = document.getElementById('btnLocateQueue');
  const btnToggleQueueFilter = document.getElementById('btnToggleQueueFilter');
  const queueFilterRow = document.getElementById('queueFilterRow');
  const queueFilterInput = document.getElementById('queueFilterInput');
  const btnRefreshQueue = document.getElementById('btnRefreshQueue');
  const queueList = document.getElementById('queueList');
  const queueFilterEmpty = document.getElementById('queueFilterEmpty');
  const queueEmpty = document.getElementById('queueEmpty');
  const btnLoadQueue = document.getElementById('btnLoadQueue');

  // State Tracking
  let activeTab = null;
  let currentState = null;
  let detectedTab = null;
  let availablePlexTabs = [];
  let pinnedTabId = null;
  let serverDisplayConfig = {
    customServers: [],
    customOrigins: [],
    builtinServerName: ''
  };
  let launchableServers = [
    { id: 'builtin', name: 'Plex Web', hasCustomName: false, host: 'app.plex.tv', url: 'https://app.plex.tv/desktop' }
  ];
  let defaultLaunchServer = launchableServers[0];
  let launchableServersReady = Promise.resolve();

  function getServerDisplayLabel(url) {
    return resolveServerDisplayLabel(url, serverDisplayConfig);
  }
  let isUserScrubbing = false;
  let isPointerScrubbing = false;
  let lastPointerScrubEndAt = 0;
  let isUserAdjustingVolume = false;
  let isPointerAdjustingVolume = false;
  let volumeLockUntil = 0;
  let lastVolumeSendAt = 0;
  let pendingVolumeTimer = null;
  let lastArtworkUrl = '';
  let ratingMode = DEFAULT_RATING_MODE;
  let progressBarStyle = DEFAULT_PROGRESS_STYLE;
  let popupTheme = DEFAULT_THEME_ID;
  let accentColor = DEFAULT_ACCENT_ID;
  let customAccentHex = DEFAULT_CUSTOM_HEX;
  let popupBackground = normalizeBackgroundStyle();
  let popupShortcuts = { ...DEFAULT_POPUP_SHORTCUTS };
  let seekStepSeconds = DEFAULT_SEEK_STEP;
  let volumeStepPercent = DEFAULT_VOLUME_STEP;
  let highlightUnknownTracks = DEFAULT_HIGHLIGHT_UNKNOWN_TRACKS;
  const systemDarkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  let hoverRating = null;
  let activeViewTab = 'player';
  let currentQueue = null;
  let pendingQueueRender = false;
  let queueFilterQuery = '';
  let lastRenderedQueueKey = '';
  let lastRenderedItemsKey = '';
  let lastRenderedPlayQueueId = null;
  let lastRenderedSelectedItemID = null;
  let lastRenderedHighlightUnknown = highlightUnknownTracks;
  let lastAutoScrollTargetId = null;
  let lastAutoScrollAt = 0;
  let hasReceivedLiveState = false;
  let queueLoadPromise = null;
  let queueLoadTabId = null;
  let seekPercent = 0;
  let seekWrapperWidth = 0;
  let seekWrapperHeight = 20;
  let lastWaveViewBox = '';
  let lastCurrentTimeText = '';
  let lastTotalDurationText = '';
  let showRemainingTime = false;
  let playbackAnchorTime = 0;
  let playbackAnchorPerf = 0;
  let playbackDuration = 0;
  let lastTimelineKey = '';
  let lastTimelineTimestamp = 0;
  let wasActivelyPlaying = false;
  let seekCommitAt = 0;
  let actionRefreshLockUntil = 0;
  let actionRefreshLockSeq = 0;
  let interpAnimId = null;
  let waveAmpFactor = 0;
  let waveTargetAmp = 0;
  let waveAnimId = null;
  let waveAnimStart = 0;
  let waveAnimFrom = 0;
  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  /**
   * Build the 5 star slots inside starRatingRow once
   */
  function initStarSlots() {
    const svgNS = 'http://www.w3.org/2000/svg';
    starRatingRow.innerHTML = '';
    for (let i = 0; i < 5; i += 1) {
      const slot = document.createElement('span');
      slot.className = 'star-slot';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('width', '18');
      svg.setAttribute('height', '18');

      const bgPath = document.createElementNS(svgNS, 'path');
      bgPath.setAttribute('class', 'star-bg');
      bgPath.setAttribute('d', STAR_FULL_PATH);

      const fgPath = document.createElementNS(svgNS, 'path');
      fgPath.setAttribute('class', 'star-fg');
      fgPath.setAttribute('d', '');

      svg.appendChild(bgPath);
      svg.appendChild(fgPath);
      slot.appendChild(svg);
      starRatingRow.appendChild(slot);
    }
  }

  /**
   * Paint star SVGs and label for a 0..10 rating value
   */
  function paintStars(value) {
    const val = Math.max(0, Math.min(10, Math.round(value || 0)));
    const slots = starRatingRow.querySelectorAll('.star-slot');
    slots.forEach((slot, idx) => {
      const fg = slot.querySelector('.star-fg');
      const fullThreshold = (idx + 1) * 2;
      const halfThreshold = fullThreshold - 1;
      if (val >= fullThreshold) {
        fg.setAttribute('d', STAR_FULL_PATH);
      } else if (val === halfThreshold) {
        fg.setAttribute('d', STAR_HALF_PATH);
      } else {
        fg.setAttribute('d', '');
      }
    });
    starRatingRow.setAttribute('aria-valuenow', String(val));
    const stars = val / 2;
    const starsText = Number.isInteger(stars) ? String(stars) : stars.toFixed(1);
    starRatingRow.setAttribute('aria-valuetext', val > 0 ? `${starsText} out of 5 stars` : 'Unrated');
  }

  /**
   * Format rating label text for display
   */
  function formatRatingLabel(val) {
    if (!val || val <= 0) return 'Unrated';
    if (ratingMode === 'thumbs') {
      if (val >= 7) return 'Liked';
      if (val <= 4) return 'Disliked';
      return `${(val / 2).toFixed(val % 2 ? 1 : 0)} / 5`;
    }
    const stars = val / 2;
    return `${Number.isInteger(stars) ? stars : stars.toFixed(1)} / 5`;
  }

  /**
   * Render rating section visibility and controls
   */
  function renderRating(state) {
    const canShowRating = ratingMode !== 'off' && Boolean(state && state.canRate);

    if (!canShowRating) {
      ratingSection.classList.add('hidden');
      starRatingRow.classList.add('hidden');
      thumbsRatingRow.classList.add('hidden');
      return;
    }

    ratingSection.classList.remove('hidden');

    const actualVal = Number.isFinite(state.userRating) ? state.userRating : 0;
    const displayVal = hoverRating !== null ? hoverRating : actualVal;

    if (ratingMode === 'thumbs') {
      starRatingRow.classList.add('hidden');
      thumbsRatingRow.classList.remove('hidden');
      const isLiked = actualVal >= 7;
      const isDisliked = actualVal >= 1 && actualVal <= 4;
      btnThumbUp.classList.toggle('active', isLiked);
      btnThumbUp.setAttribute('aria-pressed', String(isLiked));
      btnThumbDown.classList.toggle('active', isDisliked);
      btnThumbDown.setAttribute('aria-pressed', String(isDisliked));
    } else {
      thumbsRatingRow.classList.add('hidden');
      starRatingRow.classList.remove('hidden');
      paintStars(displayVal);
    }
  }

  /**
   * Format seconds to m:ss or h:mm:ss
   */
  function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '0:00';
    const s = Math.floor(seconds);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;

    const pad = (n) => n.toString().padStart(2, '0');
    if (hrs > 0) {
      return `${hrs}:${pad(mins)}:${pad(secs)}`;
    }
    return `${mins}:${pad(secs)}`;
  }

  /**
   * Render current time and total/remaining duration labels
   */
  function renderTimeLabels(curTime, dur) {
    const nextCur = formatTime(curTime);
    if (nextCur !== lastCurrentTimeText) {
      lastCurrentTimeText = nextCur;
      currentTimeEl.textContent = nextCur;
    }
    const nextDur =
      showRemainingTime && dur > 0
        ? `-${formatTime(Math.max(0, dur - curTime))}`
        : formatTime(dur);
    if (nextDur !== lastTotalDurationText) {
      lastTotalDurationText = nextDur;
      totalDurationEl.textContent = nextDur;
    }
  }

  function stopTimelineInterpolation() {
    if (interpAnimId !== null) {
      clearInterval(interpAnimId);
      interpAnimId = null;
    }
  }

  function startTimelineInterpolation() {
    if (interpAnimId !== null || prefersReducedMotion.matches) return;

    const tick = () => {
      if (!currentState || !currentState.isPlaying || playbackDuration <= 0 || isUserScrubbing) {
        stopTimelineInterpolation();
        return;
      }

      const now = performance.now();
      const elapsed = Math.max(0, (now - playbackAnchorPerf) / 1000);
      const interpTime = Math.min(playbackDuration, playbackAnchorTime + elapsed);
      renderTimeLabels(interpTime, playbackDuration);

      seekPercent = (interpTime / playbackDuration) * 100;
      seekBar.value = seekPercent;
      seekBar.setAttribute('aria-valuetext', `${formatTime(interpTime)} of ${formatTime(playbackDuration)}`);
      updateSliderFill(seekBar, seekPercent);
      if (progressBarStyle === 'wave') {
        drawWaveSeek();
      }
    };

    interpAnimId = setInterval(tick, 100);
  }

  const toggleRemainingTime = () => {
    showRemainingTime = !showRemainingTime;
    totalDurationEl.setAttribute('aria-pressed', String(showRemainingTime));
    const dur = currentState?.duration || 0;
    const cur = isUserScrubbing
      ? (seekPercent / 100) * dur
      : currentState?.isPlaying && dur > 0
        ? Math.min(dur, playbackAnchorTime + Math.max(0, (performance.now() - playbackAnchorPerf) / 1000))
        : currentState?.currentTime || 0;
    renderTimeLabels(cur, dur);
  };

  totalDurationEl.addEventListener('click', toggleRemainingTime);

  /**
   * Update visual slider background gradient
   */
  function updateSliderFill(slider, percent, fillColor = 'var(--accent)', emptyColor = 'var(--ui-muted)') {
    const p = Math.max(0, Math.min(100, percent));
    if (slider === seekBar && progressBarStyle === 'minimal' && seekBarWrapper) {
      seekBarWrapper.style.setProperty('--seek-pct', `${p}%`);
      return;
    }
    const dir = slider === volumeSlider ? 'to top' : 'to right';
    slider.style.background = `linear-gradient(${dir}, ${fillColor} 0%, ${fillColor} ${p}%, ${emptyColor} ${p}%, ${emptyColor} 100%)`;
  }

  /**
   * Render the wave progress SVG
   */
  function drawWaveSeek() {
    if (progressBarStyle !== 'wave' || !seekWaveSvg || !seekBarWrapper) return;

    const w = seekWrapperWidth || seekBarWrapper.clientWidth;
    const h = seekWrapperHeight || seekBarWrapper.clientHeight || 22;
    if (w <= 12 || h <= 0) return;

    const nextViewBox = `0 0 ${w} ${h}`;
    if (nextViewBox !== lastWaveViewBox) {
      lastWaveViewBox = nextViewBox;
      seekWaveSvg.setAttribute('viewBox', nextViewBox);
    }

    const cy = h / 2;
    const thumbW = 5;
    const thumbH = 17;
    const pad = 5;
    const gap = 6;
    const span = Math.max(0, w - pad * 2);
    const clampedPercent = Math.max(0, Math.min(100, seekPercent));
    const thumbX = pad + (clampedPercent / 100) * span;

    waveThumb.setAttribute('x', (thumbX - thumbW / 2).toFixed(2));
    waveThumb.setAttribute('y', (cy - thumbH / 2).toFixed(2));

    const unplayedStart = thumbX + gap;
    const unplayedEnd = w - pad;
    if (unplayedStart < unplayedEnd - 0.5) {
      waveUnplayed.setAttribute('x1', unplayedStart.toFixed(2));
      waveUnplayed.setAttribute('y1', cy.toFixed(2));
      waveUnplayed.setAttribute('x2', unplayedEnd.toFixed(2));
      waveUnplayed.setAttribute('y2', cy.toFixed(2));
      waveUnplayed.style.display = '';
    } else {
      waveUnplayed.style.display = 'none';
    }

    const playedEnd = thumbX - gap;
    if (playedEnd <= pad + 0.5) {
      wavePlayed.style.display = 'none';
      return;
    }

    const maxAmp = 3.75;
    const amp = maxAmp * waveAmpFactor;
    wavePlayed.style.display = '';

    if (amp < 0.05) {
      wavePlayed.setAttribute(
        'd',
        `M ${pad.toFixed(2)} ${cy.toFixed(2)} L ${playedEnd.toFixed(2)} ${cy.toFixed(2)}`
      );
      return;
    }

    const wavelength = 36;
    const k = (2 * Math.PI) / wavelength;
    const step = 1.5;
    const parts = [`M ${pad.toFixed(2)} ${cy.toFixed(2)}`];

    for (let x = pad + step; x < playedEnd; x += step) {
      const dx = x - pad;
      // Smaller SVG Y is visually upward: start at center (0), rise (+1), return to 0, dip (-1)
      const y = cy - amp * Math.sin(k * dx);
      parts.push(`L ${x.toFixed(2)} ${y.toFixed(2)}`);
    }

    const endY = cy - amp * Math.sin(k * (playedEnd - pad));
    parts.push(`L ${playedEnd.toFixed(2)} ${endY.toFixed(2)}`);
    wavePlayed.setAttribute('d', parts.join(' '));
  }

  /**
   * Smoothly animate wave amplitude between playing (1) and paused (0)
   */
  function setWavePlaying(isPlaying) {
    const nextTarget = isPlaying ? 1 : 0;
    if (nextTarget === waveTargetAmp && waveAnimId === null) {
      return;
    }
    waveTargetAmp = nextTarget;

    if (progressBarStyle !== 'wave' || prefersReducedMotion.matches) {
      if (waveAnimId !== null) {
        cancelAnimationFrame(waveAnimId);
        waveAnimId = null;
      }
      waveAmpFactor = nextTarget;
      drawWaveSeek();
      return;
    }

    if (waveAnimId !== null) {
      cancelAnimationFrame(waveAnimId);
      waveAnimId = null;
    }

    waveAnimFrom = waveAmpFactor;
    waveAnimStart = performance.now();
    const durationMs = 260;

    const stepFrame = (now) => {
      const t = Math.min(1, (now - waveAnimStart) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      waveAmpFactor = waveAnimFrom + (waveTargetAmp - waveAnimFrom) * eased;
      drawWaveSeek();

      if (t < 1) {
        waveAnimId = requestAnimationFrame(stepFrame);
      } else {
        waveAnimId = null;
        waveAmpFactor = waveTargetAmp;
        drawWaveSeek();
      }
    };

    waveAnimId = requestAnimationFrame(stepFrame);
  }

  function getResolvedTheme() {
    return popupTheme === 'auto' ? (systemDarkQuery.matches ? 'dark' : 'light') : popupTheme;
  }

  function persistThemeCache() {
    persistSharedThemeCache(
      { popupTheme, popupBackground, accentColor, customAccentHex },
      systemDarkQuery.matches
    );
  }

  /**
   * Apply popup theme (auto, dark, light, black)
   */
  function applyPopupTheme(theme) {
    popupTheme = normalizeThemeStyle(theme);
    const resolved = getResolvedTheme();
    document.documentElement.dataset.theme = resolved;
    applyAccentToRoot(accentColor, customAccentHex, resolved);
    persistThemeCache();
  }

  /**
   * Apply popup background style (blur, spotlight, gradient, solid)
   */
  function applyPopupBackground(background) {
    popupBackground = normalizeBackgroundStyle(background);
    document.documentElement.dataset.background = popupBackground;
    persistThemeCache();
  }

  /**
   * Toggle between Wave Bar, Classic Flat, Minimal Bar, and Classic Dot progress bar modes
   */
  let lastAppliedProgressStyle = '';

  function applyProgressBarStyle(style) {
    progressBarStyle = normalizeProgressStyle(style);
    const isWave = progressBarStyle === 'wave';
    const isMinimal = progressBarStyle === 'minimal';
    const isDot = progressBarStyle === 'dot';
    const styleChanged = lastAppliedProgressStyle !== progressBarStyle;
    lastAppliedProgressStyle = progressBarStyle;

    // Snap slider dimensions cleanly across mode switches instead of animating height
    if (styleChanged) {
      seekBar.style.transition = 'none';
    }
    seekBarWrapper.classList.toggle('wave-mode', isWave);
    seekBarWrapper.classList.toggle('minimal-mode', isMinimal);
    seekBarWrapper.classList.toggle('dot-mode', isDot);
    seekWaveSvg.classList.toggle('hidden', !isWave);
    if (styleChanged) {
      requestAnimationFrame(() => {
        seekBar.style.transition = '';
      });
    }

    if (isWave) {
      const shouldWave = Boolean(
        currentState && currentState.isPlaying && currentState.hasMedia && currentState.duration > 0
      );
      waveTargetAmp = shouldWave ? 1 : 0;
      waveAmpFactor = waveTargetAmp;
      if (waveAnimId !== null) {
        cancelAnimationFrame(waveAnimId);
        waveAnimId = null;
      }
      drawWaveSeek();
    } else {
      if (waveAnimId !== null) {
        cancelAnimationFrame(waveAnimId);
        waveAnimId = null;
      }
      updateSliderFill(seekBar, seekPercent);
    }
  }

  /**
   * Update artwork only when URL changes to avoid flicker/repeated loads
   */
  let lastArtworkFailedUrl = '';
  let lastArtworkFailedAt = 0;

  function updateArtwork(artworkUrl) {
    const nextUrl = sanitizeArtworkUrl(artworkUrl);
    if (!nextUrl) {
      lastArtworkUrl = '';
      lastArtworkFailedUrl = '';
      trackArtwork.removeAttribute('src');
      if (trackArtworkGlow) trackArtworkGlow.removeAttribute('src');
      showArtworkPlaceholder();
      return;
    }

    if (
      nextUrl === lastArtworkUrl &&
      !(nextUrl === lastArtworkFailedUrl && Date.now() - lastArtworkFailedAt >= 5000)
    ) {
      return;
    }
    lastArtworkUrl = nextUrl;
    lastArtworkFailedUrl = '';

    trackArtwork.onload = () => {
      if (lastArtworkUrl !== nextUrl) return;
      lastArtworkFailedUrl = '';
      trackArtwork.classList.remove('hidden');
      if (trackArtworkGlow) trackArtworkGlow.classList.remove('hidden');
      artworkPlaceholder.classList.add('hidden');
    };
    trackArtwork.onerror = () => {
      if (lastArtworkUrl !== nextUrl) return;
      lastArtworkFailedUrl = nextUrl;
      lastArtworkFailedAt = Date.now();
      showArtworkPlaceholder();
    };
    trackArtwork.src = nextUrl;
    if (trackArtworkGlow) trackArtworkGlow.src = nextUrl;
  }

  /**
   * Stop and reset any active ping-pong scroll animation on a metadata line
   */
  function stopMetaBounce(el) {
    if (!el) return;
    if (el._bounceAnim) {
      el._bounceAnim.cancel();
      el._bounceAnim = null;
    }
    el._bounceText = '';
    el._bounceScrollDist = 0;
    el.classList.remove('is-bouncing');
  }

  /**
   * Measure and apply constant-speed ping-pong scroll animation if a metadata line overflows
   * while playing (or while hovered during pause).
   */
  function updateMetaBounce(el) {
    if (!el) return;
    const inner = el.querySelector('.meta-scroll-inner');
    if (!inner) return;
    const text = el.dataset.metaText || '';
    const isPlaying = Boolean(currentState && currentState.isPlaying);
    const isHovered = Boolean(el._metaHovered || el.matches?.(':hover'));

    if (!text || el.clientWidth <= 0 || prefersReducedMotion.matches || (!isPlaying && !isHovered)) {
      stopMetaBounce(el);
      return;
    }

    const cs = getComputedStyle(el);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const visibleWidth = el.clientWidth - padX;
    if (visibleWidth <= 0) {
      stopMetaBounce(el);
      return;
    }
    const rawOverflow = Math.ceil(inner.scrollWidth - visibleWidth);
    if (rawOverflow <= 2) {
      stopMetaBounce(el);
      return;
    }

    if (
      el._bounceAnim &&
      el._bounceText === text &&
      el._bounceScrollDist === rawOverflow &&
      el.classList.contains('is-bouncing')
    ) {
      return;
    }

    stopMetaBounce(el);
    el.classList.add('is-bouncing');
    el._bounceText = text;
    el._bounceScrollDist = rawOverflow;

    const scrollDist = rawOverflow;
    const speedPxPerSec = 32;
    const pauseMs = 2400;
    const hoverStartDelayMs = 250;
    const travelMs = Math.max(1000, Math.round((scrollDist / speedPxPerSec) * 1000));
    const totalMs = pauseMs * 2 + travelMs * 2;

    if (typeof inner.animate === 'function') {
      el._bounceAnim = inner.animate(
        [
          { transform: 'translateX(0px)', offset: 0 },
          { transform: 'translateX(0px)', offset: pauseMs / totalMs },
          { transform: `translateX(-${scrollDist}px)`, offset: (pauseMs + travelMs) / totalMs },
          { transform: `translateX(-${scrollDist}px)`, offset: (pauseMs * 2 + travelMs) / totalMs },
          { transform: 'translateX(0px)', offset: 1 }
        ],
        {
          duration: totalMs,
          iterations: Infinity,
          easing: 'linear'
        }
      );
      if (!isPlaying && isHovered && 'currentTime' in el._bounceAnim) {
        el._bounceAnim.currentTime = Math.max(0, pauseMs - hoverStartDelayMs);
      }
    }
  }

  function refreshAllMetaBounces() {
    updateMetaBounce(trackTitle);
    updateMetaBounce(trackArtist);
    updateMetaBounce(trackAlbum);
  }

  function stopAllMetaBounces() {
    stopMetaBounce(trackTitle);
    stopMetaBounce(trackArtist);
    stopMetaBounce(trackAlbum);
  }

  function setPillFields(pillEl, parts = []) {
    pillEl.replaceChildren();
    for (const part of parts) {
      const span = document.createElement('span');
      span.className = 'quality-field';
      span.textContent = part;
      pillEl.appendChild(span);
    }
    pillEl.classList.toggle('hidden', parts.length === 0);
  }

  function renderQualityPill(videoParts = [], audioParts = []) {
    if (!qualityPillRow || !qualityPillVideo || !qualityPillAudio) return;
    setPillFields(qualityPillVideo, videoParts);
    setPillFields(qualityPillAudio, audioParts);
    qualityPillRow.classList.toggle('hidden', videoParts.length === 0 && audioParts.length === 0);
  }

  function setMetaNavAttrs(el, enabled, label = '') {
    if (!el) return;
    el.classList.toggle('is-clickable', Boolean(enabled));
    if (enabled) {
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.setAttribute('aria-label', label);
    } else {
      el.removeAttribute('role');
      el.removeAttribute('tabindex');
      el.removeAttribute('aria-label');
    }
  }

  let setTabSwitcherOpen = () => {};
  let refreshTabSwitcherIfOpen = () => {};
  let setVolumePopoverOpen = () => {};
  let setLaunchMenuOpen = () => {};

  function renderHeaderConnection() {
    if (!activeTab) return;
    const hostDisplay = formatHostDisplay(activeTab.url);
    const serverLabel = getServerDisplayLabel(activeTab.url);
    const isPinnedTab = Boolean(pinnedTabId !== null && pinnedTabId === activeTab.id);

    const canSwitchTabs = availablePlexTabs.length > 1;
    if (connectionPillGroup) {
      connectionPillGroup.className = `connection-pill-group connected${canSwitchTabs ? ' has-switcher' : ''}`;
    }
    connectionBadge.className = 'connection-badge is-focusable';
    connectionBadge.querySelector('.status-label').textContent = serverLabel;
    if (pinnedBadgeIcon) pinnedBadgeIcon.classList.toggle('hidden', !isPinnedTab);
    const hostSummary = serverLabel !== hostDisplay ? `${serverLabel} (${hostDisplay})` : hostDisplay;
    connectionBadge.title = isPinnedTab
      ? `${hostSummary} (Pinned) — Focus active Plex tab`
      : `${hostSummary} — Focus active Plex tab`;
    if (btnTabSwitcher) {
      btnTabSwitcher.classList.toggle('hidden', !canSwitchTabs);
    }
    if (!canSwitchTabs && tabSwitcherPopover && !tabSwitcherPopover.classList.contains('hidden')) {
      tabSwitcherPopover.classList.add('hidden');
      if (btnTabSwitcher) {
        btnTabSwitcher.classList.remove('active');
        btnTabSwitcher.setAttribute('aria-expanded', 'false');
      }
    }
  }

  /**
   * Render state into UI
   */
  function renderState(tab, state, unconfigured, plexTabs = null, nextPinnedTabId = undefined) {
    document.documentElement.classList.remove('is-hydrating');
    const prevTabId = activeTab?.id ?? null;
    activeTab = tab;
    currentState = state;
    detectedTab = unconfigured;
    if (Array.isArray(plexTabs)) {
      availablePlexTabs = plexTabs;
    }
    if (nextPinnedTabId !== undefined) {
      pinnedTabId = Number.isInteger(nextPinnedTabId) ? nextPinnedTabId : null;
    }

    const nextTabId = tab?.id ?? null;
    if (prevTabId !== nextTabId) {
      if (prevTabId !== null) {
        currentQueue = null;
        pendingQueueRender = false;
        lastRenderedQueueKey = '';
        lastRenderedItemsKey = '';
        lastRenderedPlayQueueId = null;
        lastRenderedSelectedItemID = null;
        lastAutoScrollTargetId = null;
        lastAutoScrollAt = 0;
        if (queueFilterQuery || (queueFilterInput && queueFilterInput.value)) {
          queueFilterQuery = '';
          if (queueFilterInput) queueFilterInput.value = '';
          if (queueFilterRow) queueFilterRow.classList.add('hidden');
          if (btnToggleQueueFilter) {
            btnToggleQueueFilter.classList.remove('active');
            btnToggleQueueFilter.setAttribute('aria-expanded', 'false');
          }
        }
        renderQueue(null);
      }
      if (tab && isQueuePanelVisible()) {
        syncVisibleQueue();
      }
    }

    if (unconfigured && !tab) {
      unconfiguredBanner.classList.remove('hidden');
      try {
        const u = new URL(unconfigured.url);
        detectedServerUrl.textContent = u.origin;
      } catch {
        detectedServerUrl.textContent = unconfigured.url;
      }
    } else {
      unconfiguredBanner.classList.add('hidden');
    }

    if (!tab) {
      clearTimeout(pendingVolumeTimer);
      pendingVolumeTimer = null;
      seekCommitAt = 0;
      lastTimelineKey = '';
      lastTimelineTimestamp = 0;
      wasActivelyPlaying = false;
      stopTimelineInterpolation();
      stopAllMetaBounces();
      updateArtwork('');
      setVolumePopoverOpen(false);
      playerCard.classList.add('hidden');
      emptyState.classList.remove('hidden');

      if (connectionPillGroup) connectionPillGroup.className = 'connection-pill-group disconnected';
      connectionBadge.className = 'connection-badge';
      connectionBadge.disabled = true;
      connectionBadge.title = 'Offline';
      connectionBadge.querySelector('.status-label').textContent = 'Offline';
      if (pinnedBadgeIcon) pinnedBadgeIcon.classList.add('hidden');
      if (btnTabSwitcher) {
        btnTabSwitcher.classList.add('hidden');
        btnTabSwitcher.classList.remove('active');
        btnTabSwitcher.setAttribute('aria-expanded', 'false');
      }
      if (tabSwitcherPopover) tabSwitcherPopover.classList.add('hidden');
      return;
    }

    connectionBadge.disabled = false;
    setLaunchMenuOpen(false);
    playerCard.classList.remove('hidden');
    emptyState.classList.add('hidden');

    renderHeaderConnection();

    /**
     * Update a metadata line and enable ping-pong bounce only when it overflows.
     * Skips DOM/animation resets when the text has not changed.
     */
    const setMetaLine = (el, text) => {
      if (!el) return;
      const nextText = text || '';
      if (el.dataset.metaText === nextText) return;
      el.dataset.metaText = nextText;

      const inner = el.querySelector('.meta-scroll-inner');
      if (!inner) {
        el.textContent = nextText;
        return;
      }

      inner.textContent = nextText;
    };

    if (!state) {
      clearTimeout(pendingVolumeTimer);
      pendingVolumeTimer = null;
      seekCommitAt = 0;
      lastTimelineKey = '';
      lastTimelineTimestamp = 0;
      wasActivelyPlaying = false;
      setMetaLine(trackTitle, 'Plex Connected');
      setMetaLine(trackArtist, 'Waiting for media to play...');
      setMetaLine(trackAlbum, '');
      refreshAllMetaBounces();
      setMetaNavAttrs(trackTitle, false);
      setMetaNavAttrs(trackArtist, false);
      setMetaNavAttrs(trackAlbum, false);
      if (qualityPillRow) renderQualityPill([], []);
      updateArtwork('');
      renderRating(null);
      renderTimeLabels(0, 0);
      seekPercent = 0;
      seekBar.value = 0;
      seekBar.setAttribute('aria-valuetext', '0:00 of 0:00');
      updateSliderFill(seekBar, 0);
      iconPlay.classList.remove('hidden');
      iconPause.classList.add('hidden');
      btnPlayPause.setAttribute('aria-label', 'Play');
      btnShuffle.classList.remove('active');
      btnShuffle.setAttribute('aria-pressed', 'false');
      btnRepeat.classList.remove('active');
      btnRepeat.setAttribute('aria-pressed', 'false');
      btnRepeat.setAttribute('aria-label', 'Repeat: Off');
      btnRepeat.title = 'Repeat: Off';
      repeatOneGlyph.classList.add('hidden');
      applyVolumeUi(100, false);
      stopTimelineInterpolation();
      setWavePlaying(false);
      drawWaveSeek();
      return;
    }

    setMetaLine(trackTitle, state.title || (state.hasMedia ? 'Plex Playback' : 'Idle'));
    setMetaLine(trackArtist, state.artist || (state.isPlaying ? 'Now Playing' : 'Plex Player'));
    setMetaLine(trackAlbum, state.album || '');
    refreshAllMetaBounces();

    const isMovie =
      state.mediaType === 'movie' || (state.mediaType === 'video' && !state.album);
    const isEpisode = state.mediaType === 'episode';
    const canNavTitle = Boolean(state.hasMedia && (isMovie ? state.title : state.album));
    const canNavArtist = Boolean(state.hasMedia && !isMovie && state.artist);
    const canNavAlbum = Boolean(state.hasMedia && !isMovie && state.album);

    const titleNavLabel = isMovie
      ? `View movie: ${state.title}`
      : isEpisode
        ? `View season: ${state.album}`
        : `View album: ${state.album}`;
    const artistNavLabel = isEpisode ? `View show: ${state.artist}` : `View artist: ${state.artist}`;
    const albumNavLabel = isEpisode ? `View season: ${state.album}` : `View album: ${state.album}`;

    setMetaNavAttrs(trackTitle, canNavTitle, titleNavLabel);
    setMetaNavAttrs(trackArtist, canNavArtist, artistNavLabel);
    setMetaNavAttrs(trackAlbum, canNavAlbum, albumNavLabel);

    const { leftParts, rightParts } = buildQualityPillParts(state);
    renderQualityPill(leftParts, rightParts);

    updateArtwork(state.artworkUrl);
    renderRating(state);

    if (state.isPlaying) {
      iconPlay.classList.add('hidden');
      iconPause.classList.remove('hidden');
      btnPlayPause.setAttribute('aria-label', 'Pause');
    } else {
      iconPlay.classList.remove('hidden');
      iconPause.classList.add('hidden');
      btnPlayPause.setAttribute('aria-label', 'Play');
    }

    const curTime = state.currentTime || 0;
    const dur = state.duration || 0;
    const isActivelyPlaying = Boolean(state.isPlaying && state.hasMedia && dur > 0);
    const timelineKey = `${tab.id}|${state.playQueueItemID ?? ''}|${state.ratingKey || ''}|${state.title || ''}|${state.artist || ''}|${state.album || ''}|${dur}`;
    const sameTrack = timelineKey === lastTimelineKey;
    if (!sameTrack) {
      seekCommitAt = 0;
    }

    if (!isUserScrubbing) {
      const ignoringPreSeekSnapshot =
        seekCommitAt > 0 &&
        Date.now() - seekCommitAt < 1000 &&
        (!state.timestamp || state.timestamp < seekCommitAt);

      if (!ignoringPreSeekSnapshot) {
        if (isActivelyPlaying) {
          const ageSec = state.timestamp
            ? Math.max(0, Math.min(2.0, (Date.now() - state.timestamp) / 1000))
            : 0;
          const liveTime = Math.min(dur, curTime + ageSec);
          const currentInterp =
            sameTrack && wasActivelyPlaying
              ? Math.min(
                  dur,
                  playbackAnchorTime + Math.max(0, (performance.now() - playbackAnchorPerf) / 1000)
                )
              : liveTime;

          const isStaleRepeat =
            sameTrack &&
            wasActivelyPlaying &&
            Boolean(state.timestamp) &&
            state.timestamp <= lastTimelineTimestamp;
          const isMinorBackwardDrift =
            sameTrack &&
            wasActivelyPlaying &&
            liveTime < currentInterp &&
            currentInterp - liveTime < 1.1;

          if (!isStaleRepeat && !isMinorBackwardDrift) {
            playbackAnchorTime = liveTime;
            playbackAnchorPerf = performance.now();
            playbackDuration = dur;
            renderTimeLabels(liveTime, dur);
            seekPercent = (liveTime / dur) * 100;
            seekBar.value = seekPercent;
            seekBar.setAttribute('aria-valuetext', `${formatTime(liveTime)} of ${formatTime(dur)}`);
            updateSliderFill(seekBar, seekPercent);
          }

          if (state.timestamp && state.timestamp > lastTimelineTimestamp) {
            lastTimelineTimestamp = state.timestamp;
          }

          if (!prefersReducedMotion.matches) {
            startTimelineInterpolation();
          } else {
            stopTimelineInterpolation();
          }
        } else {
          stopTimelineInterpolation();
          playbackAnchorTime = curTime;
          playbackAnchorPerf = performance.now();
          playbackDuration = dur;
          lastTimelineTimestamp = state.timestamp || 0;

          renderTimeLabels(curTime, dur);

          if (dur > 0) {
            seekPercent = (curTime / dur) * 100;
            seekBar.value = seekPercent;
            seekBar.setAttribute('aria-valuetext', `${formatTime(curTime)} of ${formatTime(dur)}`);
            updateSliderFill(seekBar, seekPercent);
          } else {
            seekPercent = 0;
            seekBar.value = 0;
            seekBar.setAttribute('aria-valuetext', '0:00 of 0:00');
            updateSliderFill(seekBar, 0);
          }
        }
      }

      lastTimelineKey = timelineKey;
      wasActivelyPlaying = isActivelyPlaying;
    }

    setWavePlaying(isActivelyPlaying);
    if (progressBarStyle === 'wave') {
      drawWaveSeek();
    }

    const isShuffle = Boolean(state.isShuffle);
    btnShuffle.classList.toggle('active', isShuffle);
    btnShuffle.setAttribute('aria-pressed', String(isShuffle));

    const isRepeatActive = state.repeatMode === 'one' || state.repeatMode === 'all';
    const repeatLabel =
      state.repeatMode === 'one' ? 'Repeat: One' : state.repeatMode === 'all' ? 'Repeat: All' : 'Repeat: Off';
    btnRepeat.setAttribute('aria-pressed', String(isRepeatActive));
    btnRepeat.setAttribute('aria-label', repeatLabel);
    btnRepeat.title = repeatLabel;
    btnRepeat.classList.toggle('active', isRepeatActive);
    repeatOneGlyph.classList.toggle('hidden', state.repeatMode !== 'one');

    if (!isUserAdjustingVolume && Date.now() >= volumeLockUntil) {
      const volPercent = Math.round((state.volume ?? 1) * 100);
      const isMuted = !!state.isMuted || volPercent === 0;
      applyVolumeUi(volPercent, isMuted);
    }
  }

  function showArtworkPlaceholder() {
    trackArtwork.classList.add('hidden');
    if (trackArtworkGlow) trackArtworkGlow.classList.add('hidden');
    artworkPlaceholder.classList.remove('hidden');
  }

  /**
   * Dispatch action to background worker
   */
  async function sendPlayerAction(action, value = null) {
    try {
      return await chrome.runtime.sendMessage({
        type: 'EXECUTE_PLAYER_ACTION',
        action,
        value,
        tabId: activeTab?.id ?? null
      });
    } catch (err) {
      console.warn('[Playkeys Popup] Action send error:', err);
      return null;
    }
  }

  /**
   * Fetch active tab and state (with a brief retry on transient SW wake-up errors)
   */
  async function refreshActiveTab(forceFresh = false, { skipWaitForServers = false } = {}) {
    const fetchActiveTab = async () => {
      try {
        return await chrome.runtime.sendMessage({
          type: 'GET_ACTIVE_PLEX_TAB',
          forceFresh
        });
      } catch {
        return null;
      }
    };

    const waitList = skipWaitForServers
      ? [fetchActiveTab(), popoutSplitReady]
      : [fetchActiveTab(), popoutSplitReady, launchableServersReady];
    let [response] = await Promise.all(waitList);
    if (!response) {
      await new Promise((r) => setTimeout(r, 60));
      response = await fetchActiveTab();
    }

    if (response) {
      hasReceivedLiveState = true;
      renderState(
        response.tab,
        response.state,
        response.unconfiguredTab,
        response.plexTabs,
        response.pinnedTabId
      );
    } else {
      hasReceivedLiveState = true;
      renderState(null, null, null, null, null);
    }
  }

  /**
   * Compute star rating (0..10) from pointer X coordinate over starRatingRow.
   * When allowZeroLeft is enabled (during pointer drags), moving left of the 1st star returns 0 (unrated).
   */
  function getStarValueFromPointer(event, { allowZeroLeft = false, isDrag = false } = {}) {
    const rect = starRatingRow.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    if (allowZeroLeft && (isDrag ? event.clientX <= rect.left : event.clientX < rect.left)) {
      return 0;
    }
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    if (ratingMode === 'whole_stars') {
      return Math.max(1, Math.min(5, Math.ceil(ratio * 5))) * 2;
    }
    return Math.max(1, Math.min(10, Math.ceil(ratio * 10)));
  }

  function beginActionRefreshLock(durationMs) {
    actionRefreshLockSeq += 1;
    actionRefreshLockUntil = Date.now() + durationMs;
    return actionRefreshLockSeq;
  }

  function scheduleActionRefreshUnlock(lockToken, delayMs) {
    setTimeout(() => {
      if (lockToken !== actionRefreshLockSeq) return;
      actionRefreshLockUntil = 0;
      refreshActiveTab(true);
    }, delayMs);
  }

  async function commitRating(nextRating) {
    const lockToken = beginActionRefreshLock(600);
    if (currentState) {
      currentState.userRating = nextRating;
      renderRating(currentState);
    }
    try {
      await sendPlayerAction('setRating', nextRating);
    } finally {
      scheduleActionRefreshUnlock(lockToken, 220);
    }
  }

  let isDraggingRating = false;
  let activeRatingPointerId = null;
  let ratingDragStartX = 0;
  let ratingDidDrag = false;
  let suppressNextRatingClick = false;

  starRatingRow.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (!currentState?.canRate) return;
    suppressNextRatingClick = false;
    isDraggingRating = true;
    activeRatingPointerId = Number.isFinite(e.pointerId) ? e.pointerId : null;
    ratingDragStartX = e.clientX;
    ratingDidDrag = false;
    try {
      starRatingRow.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic pointer events without active pointerId
    }
    const nextHover = getStarValueFromPointer(e, { allowZeroLeft: true, isDrag: false });
    if (nextHover !== hoverRating) {
      hoverRating = nextHover;
      renderRating(currentState);
    }
  });

  const handleRatingPointerMove = (e) => {
    if (!isDraggingRating) return;
    if (activeRatingPointerId !== null && Number.isFinite(e.pointerId) && e.pointerId !== activeRatingPointerId) return;
    if (!ratingDidDrag && Math.abs(e.clientX - ratingDragStartX) >= 3) {
      ratingDidDrag = true;
    }
    const nextHover = getStarValueFromPointer(e, { allowZeroLeft: true, isDrag: ratingDidDrag });
    if (nextHover !== hoverRating) {
      hoverRating = nextHover;
      renderRating(currentState);
    }
  };

  const endRatingDrag = (e, commit) => {
    if (!isDraggingRating) return;
    if (e && activeRatingPointerId !== null && Number.isFinite(e.pointerId) && e.pointerId !== activeRatingPointerId) return;
    isDraggingRating = false;
    activeRatingPointerId = null;
    if (e && Number.isFinite(e.pointerId)) {
      try {
        if (starRatingRow.hasPointerCapture?.(e.pointerId)) {
          starRatingRow.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore capture release errors
      }
    }
    const didDrag = ratingDidDrag;
    ratingDidDrag = false;
    hoverRating = null;
    if (commit && e) {
      const picked = getStarValueFromPointer(e, { allowZeroLeft: true, isDrag: didDrag });
      const current = currentState?.userRating || 0;
      const nextRating = !didDrag && picked === current ? 0 : picked;
      suppressNextRatingClick = true;
      commitRating(nextRating);
    } else {
      renderRating(currentState);
    }
  };

  window.addEventListener('pointermove', handleRatingPointerMove);
  window.addEventListener('pointerup', (e) => endRatingDrag(e, true));
  window.addEventListener('pointercancel', (e) => endRatingDrag(e, false));
  window.addEventListener('blur', () => endRatingDrag(null, false));

  starRatingRow.addEventListener('mousemove', (e) => {
    if (isDraggingRating) return;
    const nextHover = getStarValueFromPointer(e);
    if (nextHover !== hoverRating) {
      hoverRating = nextHover;
      renderRating(currentState);
    }
  });

  starRatingRow.addEventListener('mouseleave', () => {
    if (isDraggingRating) return;
    hoverRating = null;
    renderRating(currentState);
  });

  starRatingRow.addEventListener('click', (e) => {
    if (suppressNextRatingClick) {
      suppressNextRatingClick = false;
      return;
    }
    if (!currentState?.canRate) return;
    const picked = getStarValueFromPointer(e);
    const current = currentState?.userRating || 0;
    const nextRating = picked === current ? 0 : picked;
    hoverRating = null;
    commitRating(nextRating);
  });

  starRatingRow.addEventListener('keydown', (e) => {
    if (!currentState?.canRate) return;
    const step = ratingMode === 'whole_stars' ? 2 : 1;
    const current = currentState.userRating || 0;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      commitRating(Math.min(10, current + step));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      commitRating(Math.max(0, current - step));
    } else if (e.key === 'Home') {
      e.preventDefault();
      commitRating(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      commitRating(10);
    }
  });

  btnThumbUp.addEventListener('click', () => {
    const current = currentState?.userRating || 0;
    commitRating(current >= 7 ? 0 : 10);
  });

  btnThumbDown.addEventListener('click', () => {
    const current = currentState?.userRating || 0;
    commitRating(current >= 1 && current <= 4 ? 0 : 2);
  });

  // Handle Timeline Scrubbing (pointer drag + keyboard arrows)
  const commitSeekPercent = async (percentValue) => {
    if (!currentState || currentState.duration <= 0) return;
    const targetSeconds = (percentValue / 100) * currentState.duration;
    seekCommitAt = Date.now();
    playbackAnchorTime = targetSeconds;
    playbackAnchorPerf = performance.now();
    playbackDuration = currentState.duration;
    currentState.currentTime = targetSeconds;
    await sendPlayerAction('seek', targetSeconds);
  };

  let keyboardScrubTimer = null;
  let preDragSeekPercent = 0;
  let preDragVolumePercent = 100;
  let preDragVolumeMuted = false;

  seekBar.addEventListener('pointerdown', () => {
    preDragSeekPercent = seekPercent;
    isPointerScrubbing = true;
    isUserScrubbing = true;
    seekBarWrapper.classList.add('scrubbing');
  });

  seekBar.addEventListener('input', () => {
    if (isPointerScrubbing) {
      isUserScrubbing = true;
    } else {
      isUserScrubbing = true;
      clearTimeout(keyboardScrubTimer);
      keyboardScrubTimer = setTimeout(() => {
        isUserScrubbing = false;
      }, 350);
    }
    seekPercent = parseFloat(seekBar.value) || 0;
    updateSliderFill(seekBar, seekPercent);
    drawWaveSeek();

    if (currentState && currentState.duration > 0) {
      const scrubSeconds = (seekPercent / 100) * currentState.duration;
      renderTimeLabels(scrubSeconds, currentState.duration);
      seekBar.setAttribute('aria-valuetext', `${formatTime(scrubSeconds)} of ${formatTime(currentState.duration)}`);
    }
  });

  seekBar.addEventListener('change', async () => {
    if (!isPointerScrubbing && performance.now() - lastPointerScrubEndAt > 120) {
      clearTimeout(keyboardScrubTimer);
      isUserScrubbing = false;
      await commitSeekPercent(parseFloat(seekBar.value) || 0);
    }
  });

  const endScrubbing = async (commit = true) => {
    if (isPointerScrubbing || isUserScrubbing) {
      clearTimeout(keyboardScrubTimer);
      lastPointerScrubEndAt = performance.now();
      isPointerScrubbing = false;
      isUserScrubbing = false;
      seekBarWrapper.classList.remove('scrubbing');
      if (commit) {
        await commitSeekPercent(parseFloat(seekBar.value) || 0);
      } else {
        seekPercent = preDragSeekPercent;
        seekBar.value = seekPercent;
        updateSliderFill(seekBar, seekPercent);
        drawWaveSeek();
        if (currentState?.duration > 0) {
          renderTimeLabels((seekPercent / 100) * currentState.duration, currentState.duration);
        }
      }
    }
  };

  const handleGlobalDragEnd = () => {
    endScrubbing(true);
    endVolumeAdjust(true);
  };
  const handleGlobalDragCancel = () => {
    endScrubbing(false);
    endVolumeAdjust(false);
  };

  window.addEventListener('pointerup', handleGlobalDragEnd);
  window.addEventListener('pointercancel', handleGlobalDragCancel);
  window.addEventListener('blur', handleGlobalDragCancel);

  // Handle Controls Click Events
  async function dispatchAndRefresh(action, delayMs = 180, value = null) {
    const lockToken = beginActionRefreshLock(900);
    try {
      await sendPlayerAction(action, value);
    } finally {
      scheduleActionRefreshUnlock(lockToken, delayMs);
    }
  }

  btnPlayPause.addEventListener('click', async () => {
    if (currentState && currentState.hasMedia) {
      if (currentState.isPlaying && currentState.duration > 0) {
        currentState.currentTime = Math.min(
          currentState.duration,
          playbackAnchorTime + Math.max(0, (performance.now() - playbackAnchorPerf) / 1000)
        );
      }
      currentState.timestamp = Date.now();
      currentState.isPlaying = !currentState.isPlaying;
      currentState.isPaused = !currentState.isPlaying;
      renderState(activeTab, currentState, detectedTab);
    }
    await dispatchAndRefresh('playPause', 160);
  });

  const triggerToggleShuffle = () => {
    if (currentState && currentState.hasMedia) {
      currentState.isShuffle = !currentState.isShuffle;
      btnShuffle.classList.toggle('active', currentState.isShuffle);
      btnShuffle.setAttribute('aria-pressed', String(currentState.isShuffle));
    }
    return dispatchAndRefresh('toggleShuffle', 200);
  };

  const triggerToggleMute = () => {
    clearTimeout(pendingVolumeTimer);
    pendingVolumeTimer = null;
    if (currentState) {
      const volPercent = Math.round((currentState.volume ?? 1) * 100);
      const nextMuted = !currentState.isMuted;
      currentState.isMuted = nextMuted;
      volumeLockUntil = Date.now() + 450;
      applyVolumeUi(volPercent, nextMuted || volPercent === 0);
    }
    return dispatchAndRefresh('toggleMute', 150);
  };

  btnNext.addEventListener('click', () => dispatchAndRefresh('next', 250));
  btnPrev.addEventListener('click', () => dispatchAndRefresh('previous', 250));
  btnShuffle.addEventListener('click', triggerToggleShuffle);
  btnRepeat.addEventListener('click', () => dispatchAndRefresh('toggleRepeat', 200));
  btnMute.addEventListener('click', triggerToggleMute);

  // Throttled Volume Slider with drag guard & post-release lock
  function scheduleVolumeSend(val) {
    const now = Date.now();
    volumeLockUntil = now + 450;
    const elapsed = now - lastVolumeSendAt;
    if (elapsed >= 80) {
      lastVolumeSendAt = now;
      sendPlayerAction('setVolume', val / 100);
    } else {
      clearTimeout(pendingVolumeTimer);
      pendingVolumeTimer = setTimeout(() => {
        lastVolumeSendAt = Date.now();
        volumeLockUntil = lastVolumeSendAt + 450;
        sendPlayerAction('setVolume', val / 100);
      }, 80 - elapsed);
    }
  }

  volumeSlider.addEventListener('pointerdown', () => {
    preDragVolumePercent = Math.round((currentState?.volume ?? 1) * 100);
    preDragVolumeMuted = Boolean(currentState?.isMuted);
    isPointerAdjustingVolume = true;
    isUserAdjustingVolume = true;
    volumeLockUntil = Date.now() + 450;
  });

  function syncVolumeIcons(isMuted, volPercent = 100) {
    const showMuted = isMuted || volPercent <= 0;
    const showMidWave = !showMuted && volPercent > 33;
    const showHighWave = !showMuted && volPercent > 67;

    iconVolHigh.classList.toggle('hidden', showMuted);
    iconVolMuted.classList.toggle('hidden', !showMuted);
    if (iconVolWaveMid) iconVolWaveMid.classList.toggle('hidden', !showMidWave);
    if (iconVolWaveHigh) iconVolWaveHigh.classList.toggle('hidden', !showHighWave);

    if (iconTriggerVolHigh && iconTriggerVolMuted) {
      iconTriggerVolHigh.classList.toggle('hidden', showMuted);
      iconTriggerVolMuted.classList.toggle('hidden', !showMuted);
      if (iconTriggerVolWaveMid) iconTriggerVolWaveMid.classList.toggle('hidden', !showMidWave);
      if (iconTriggerVolWaveHigh) iconTriggerVolWaveHigh.classList.toggle('hidden', !showHighWave);
    }

    if (btnVolumeTrigger) {
      const volLabel = showMuted ? 'Volume (Muted)' : `Volume (${volPercent}%)`;
      btnVolumeTrigger.title = volLabel;
      btnVolumeTrigger.setAttribute('aria-label', volLabel);
    }
  }

  function applyVolumeUi(volPercent, isMuted) {
    const clamped = Math.max(0, Math.min(100, Math.round(volPercent)));
    const showMuted = Boolean(isMuted) || clamped === 0;
    syncVolumeIcons(showMuted, clamped);
    btnMute.setAttribute('aria-pressed', String(showMuted));

    const displayVal = showMuted ? 0 : clamped;
    volumeSlider.value = displayVal;
    volumeSlider.setAttribute('aria-valuetext', showMuted ? 'Muted' : `${displayVal}%`);
    volumePercent.textContent = `${displayVal}%`;
    updateSliderFill(volumeSlider, displayVal);
  }

  volumeSlider.addEventListener('input', () => {
    if (isPointerAdjustingVolume) {
      isUserAdjustingVolume = true;
    }
    volumeLockUntil = Date.now() + 450;
    const val = parseInt(volumeSlider.value, 10);
    if (currentState) {
      currentState.volume = val / 100;
      if (val > 0) currentState.isMuted = false;
    }
    applyVolumeUi(val, val === 0);
    scheduleVolumeSend(val);
  });

  volumeSlider.addEventListener('change', () => {
    if (!isPointerAdjustingVolume) {
      isUserAdjustingVolume = false;
      volumeLockUntil = Date.now() + 450;
    }
  });

  const endVolumeAdjust = async (commit = true) => {
    if (isPointerAdjustingVolume || isUserAdjustingVolume) {
      isPointerAdjustingVolume = false;
      isUserAdjustingVolume = false;
      clearTimeout(pendingVolumeTimer);
      pendingVolumeTimer = null;
      if (!commit) {
        if (currentState) {
          currentState.volume = preDragVolumePercent / 100;
          currentState.isMuted = preDragVolumeMuted;
        }
        applyVolumeUi(preDragVolumePercent, preDragVolumeMuted);
        return;
      }
      const lockToken = beginActionRefreshLock(500);
      volumeLockUntil = Date.now() + 450;
      const val = parseInt(volumeSlider.value, 10);
      try {
        await sendPlayerAction('setVolume', val / 100);
      } finally {
        scheduleActionRefreshUnlock(lockToken, 120);
      }
    }
  };

  // Volume drag end handled by shared handleGlobalDragEnd listener above

  // Quick One-Click Connect for Detected Local Server
  btnGrantDetected.addEventListener('click', async () => {
    if (!detectedTab || !detectedTab.url || btnGrantDetected.disabled) return;
    btnGrantDetected.disabled = true;

    try {
      const normalized = normalizeServerInput(detectedTab.url);
      if (chrome.storage?.session?.set) {
        await chrome.storage.session
          .set({
            pendingQuickConnectServer: {
              ...normalized,
              timestamp: Date.now()
            }
          })
          .catch(() => {});
      }
      const granted = await chrome.permissions.request({
        origins: [normalized.pattern]
      });

      if (granted) {
        if (chrome.storage?.session?.get) {
          // Wait briefly for background permissions.onAdded (sole writer) to finish saving
          await new Promise((r) => setTimeout(r, 120));
          const stored = await chrome.storage.session.get({ pendingQuickConnectServer: null }).catch(() => null);
          if (stored?.pendingQuickConnectServer?.pattern === normalized.pattern) {
            await chrome.storage.session.remove('pendingQuickConnectServer').catch(() => {});
            await saveCustomServer(normalized);
            await chrome.runtime.sendMessage({ type: 'SYNC_CUSTOM_ORIGINS' });
          }
        } else {
          await saveCustomServer(normalized);
          await chrome.runtime.sendMessage({ type: 'SYNC_CUSTOM_ORIGINS' });
        }
        unconfiguredBanner.classList.add('hidden');
        launchableServersReady = loadLaunchableServers();
        await launchableServersReady;
        await refreshActiveTab();
      } else {
        await chrome.storage?.session?.remove?.('pendingQuickConnectServer')?.catch?.(() => {});
        showPopupToast('Origin permission was not granted.');
      }
    } catch (err) {
      await chrome.storage?.session?.remove?.('pendingQuickConnectServer')?.catch?.(() => {});
      showPopupToast(err?.message || 'Could not connect to detected Plex server.');
      console.warn('[Playkeys Popup] Quick grant error:', err);
    } finally {
      btnGrantDetected.disabled = false;
    }
  });

  // Header & Bottom Popovers Mutual Exclusion Helpers

  /**
   * Bind shared popover behavior: toggle, optional menu arrow/home/end keyboard nav, Tab/Escape/outside-click close
   */
  function bindMenuPopover({
    container,
    triggerBtn,
    popover,
    itemSelector,
    canOpen = () => true,
    onBeforeOpen = null,
    toggleActiveClass = false,
    focusSelector = null,
    handleMenuKeys = true
  }) {
    if (!container || !triggerBtn || !popover) return () => {};

    const setOpen = (open) => {
      if (open && !canOpen()) return;
      if (open && onBeforeOpen) onBeforeOpen();
      popover.classList.toggle('hidden', !open);
      if (toggleActiveClass) triggerBtn.classList.toggle('active', open);
      triggerBtn.setAttribute('aria-expanded', String(open));
      if (open && itemSelector) {
        const focusTarget =
          (focusSelector && popover.querySelector(focusSelector)) ||
          popover.querySelector(itemSelector);
        if (focusTarget) focusTarget.focus();
      }
    };

    if (handleMenuKeys && itemSelector) {
      popover.addEventListener('keydown', (e) => {
        const items = Array.from(popover.querySelectorAll(itemSelector));
        if (!items.length) return;
        const curIdx = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          items[(curIdx + 1 + items.length) % items.length].focus();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          items[(curIdx - 1 + items.length) % items.length].focus();
        } else if (e.key === 'Home') {
          e.preventDefault();
          items[0].focus();
        } else if (e.key === 'End') {
          e.preventDefault();
          items[items.length - 1].focus();
        }
      });
    }

    container.addEventListener('focusout', (e) => {
      if (popover.classList.contains('hidden')) return;
      const nextFocused = e.relatedTarget;
      if (nextFocused && container.contains(nextFocused)) return;
      setOpen(false);
    });

    triggerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = !popover.classList.contains('hidden');
      setOpen(!isOpen);
    });

    document.addEventListener('click', (e) => {
      if (!container.contains(e.target)) {
        setOpen(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !popover.classList.contains('hidden')) {
        e.preventDefault();
        e.stopPropagation();
        const wasFocusedInside = container.contains(document.activeElement);
        setOpen(false);
        if (wasFocusedInside) {
          triggerBtn.focus();
        }
      }
    });

    return setOpen;
  }

  // Header Connection Split Control: Badge focuses active tab; Caret switches applet tab
  if (headerConnectionControl && connectionBadge && btnTabSwitcher && tabSwitcherPopover) {
    const renderTabSwitcherList = () => {
      const focusedTabId = document.activeElement?.dataset?.tabId || null;
      tabSwitcherPopover.innerHTML = '';
      availablePlexTabs.forEach((t) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.tabId = String(t.id);
        btn.className = `tab-switcher-item${activeTab && activeTab.id === t.id ? ' active' : ''}`;
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', String(Boolean(activeTab && activeTab.id === t.id)));

        const dot = document.createElement('span');
        const statusLabel = t.isPlaying ? 'Playing' : t.hasMedia ? 'Paused' : 'Idle';
        dot.className = `tab-switcher-dot${t.isPlaying ? ' playing' : t.hasMedia ? ' paused' : ''}`;
        dot.title = statusLabel;
        btn.title = `${statusLabel} • Switch Playkeys control to this tab`;

        const textWrap = document.createElement('span');
        textWrap.className = 'tab-switcher-text';

        const host = formatHostDisplay(t.url);
        const serverLabel = getServerDisplayLabel(t.url);

        const primary = document.createElement('span');
        primary.className = 'tab-switcher-primary';
        primary.textContent = t.trackTitle || serverLabel;

        const secondary = document.createElement('span');
        secondary.className = 'tab-switcher-secondary';
        secondary.textContent = t.trackTitle
          ? `${serverLabel}${t.artist ? ` • ${t.artist}` : ''}`
          : serverLabel !== host
            ? `${host} • ${t.title}`
            : t.title;

        textWrap.appendChild(primary);
        textWrap.appendChild(secondary);
        btn.appendChild(dot);
        btn.appendChild(textWrap);

        if (activeTab && activeTab.id === t.id) {
          const check = document.createElement('span');
          check.className = 'tab-switcher-check';
          check.setAttribute('aria-hidden', 'true');
          check.textContent = '✓';
          btn.appendChild(check);
        }

        btn.addEventListener('click', async () => {
          setTabSwitcherOpen(false);
          if (activeTab && t.id === activeTab.id) {
            return;
          }
          try {
            const res = await chrome.runtime.sendMessage({ type: 'SET_PINNED_PLEX_TAB', tabId: t.id });
            if (res?.success === false) {
              showPopupToast('Could not switch to that Plex tab.');
              return;
            }
            await refreshActiveTab(true);
          } catch {
            showPopupToast('Could not switch to that Plex tab.');
          }
        });

        tabSwitcherPopover.appendChild(btn);
      });

      if (pinnedTabId !== null && availablePlexTabs.some((t) => t.id === pinnedTabId)) {
        const divider = document.createElement('div');
        divider.className = 'tab-switcher-divider';
        divider.setAttribute('role', 'separator');
        tabSwitcherPopover.appendChild(divider);

        const autoBtn = document.createElement('button');
        autoBtn.type = 'button';
        autoBtn.className = 'tab-switcher-item tab-switcher-reset';
        autoBtn.setAttribute('role', 'menuitem');
        autoBtn.textContent = 'Auto-select active tab';
        autoBtn.addEventListener('click', async () => {
          setTabSwitcherOpen(false);
          try {
            const res = await chrome.runtime.sendMessage({ type: 'SET_PINNED_PLEX_TAB', tabId: null });
            if (res?.success === false) {
              showPopupToast('Could not reset pinned tab.');
              return;
            }
            await refreshActiveTab(true);
          } catch {
            showPopupToast('Could not reset pinned tab.');
          }
        });
        tabSwitcherPopover.appendChild(autoBtn);
      }
      if (focusedTabId) {
        const match = tabSwitcherPopover.querySelector(`[data-tab-id="${CSS.escape(focusedTabId)}"]`);
        if (match) match.focus();
      }
    };

    refreshTabSwitcherIfOpen = () => {
      if (!tabSwitcherPopover.classList.contains('hidden')) {
        renderTabSwitcherList();
      }
    };

    setTabSwitcherOpen = bindMenuPopover({
      container: headerConnectionControl,
      triggerBtn: btnTabSwitcher,
      popover: tabSwitcherPopover,
      itemSelector: '.tab-switcher-item',
      canOpen: () => availablePlexTabs.length > 1,
      toggleActiveClass: true,
      focusSelector: '.tab-switcher-item.active',
      onBeforeOpen: () => {
        renderTabSwitcherList();
        setVolumePopoverOpen(false);
      }
    });

    connectionBadge.addEventListener('click', () => {
      setTabSwitcherOpen(false);
      if (activeTab && activeTab.id) {
        chrome.runtime.sendMessage({ type: 'FOCUS_PLEX_TAB', tabId: activeTab.id });
      }
    });
  }

  // Bottom Volume Popover toggle & outside-click dismiss
  if (btnVolumeTrigger && volumePopover && volumeControl) {
    setVolumePopoverOpen = bindMenuPopover({
      container: volumeControl,
      triggerBtn: btnVolumeTrigger,
      popover: volumePopover,
      itemSelector: null,
      toggleActiveClass: true,
      handleMenuKeys: false,
      onBeforeOpen: () => {
        setTabSwitcherOpen(false);
      }
    });
  }

  // Top Bar Actions
  const bindMetaNavigation = (el, getAction, getValue) => {
    if (!el) return;
    const trigger = async () => {
      if (!el.classList.contains('is-clickable')) return;
      const action = typeof getAction === 'function' ? getAction() : getAction;
      const value = getValue();
      if (!action || !value) return;
      await sendPlayerAction(action, value);
      if (activeTab && activeTab.id) {
        await chrome.runtime.sendMessage({
          type: 'FOCUS_PLEX_TAB',
          tabId: activeTab.id,
          preserveWindowOrder: isPopoutWindow
        });
      }
    };
    el.addEventListener('click', trigger);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        trigger();
      }
    });
  };

  bindMetaNavigation(
    trackTitle,
    () =>
      currentState?.mediaType === 'movie' ||
      (currentState?.mediaType === 'video' && !currentState?.album)
        ? 'navigateMovie'
        : 'navigateAlbum',
    () =>
      currentState?.mediaType === 'movie' ||
      (currentState?.mediaType === 'video' && !currentState?.album)
        ? currentState?.title || ''
        : currentState?.album || ''
  );
  bindMetaNavigation(trackArtist, 'navigateArtist', () => currentState?.artist || '');
  bindMetaNavigation(trackAlbum, 'navigateAlbum', () => currentState?.album || '');

  async function writePopoutHandoffSnapshot(target) {
    try {
      await chrome.runtime.sendMessage({
        type: 'SAVE_POPOUT_HANDOFF',
        target,
        snapshot: {
          tab: activeTab,
          state: currentState,
          detectedTab,
          plexTabs: availablePlexTabs,
          pinnedTabId,
          serverDisplayConfig,
          ratingMode,
          progressBarStyle
        }
      });
    } catch {
      // Ignore handoff errors
    }
  }

  function clearPopoutHandoffSnapshot() {
    chrome.runtime.sendMessage({ type: 'CLEAR_POPOUT_HANDOFF' }).catch(() => {});
  }

  if (popoutBtn) {
    popoutBtn.addEventListener('click', async () => {
      try {
        await writePopoutHandoffSnapshot('popout');
        const rect = document.body.getBoundingClientRect();
        const contentWidth = Math.ceil(rect.width) || FLYOUT_DEFAULT_WIDTH;
        const contentHeight = Math.ceil(rect.height) || FLYOUT_DEFAULT_HEIGHT;
        const res = await chrome.runtime.sendMessage({
          type: 'OPEN_POPOUT_WINDOW',
          width: contentWidth + FLYOUT_FRAME_DELTA_W,
          height: contentHeight + FLYOUT_FRAME_DELTA_H
        });
        if (!res?.success || res?.reused) {
          clearPopoutHandoffSnapshot();
        }
        if (res?.success) {
          window.close();
        }
      } catch (err) {
        clearPopoutHandoffSnapshot();
        showPopupToast('Could not open popout window.');
        console.warn('[Playkeys Popup] Failed to open popout window:', err);
      }
    });
  }

  if (unpopoutBtn) {
    unpopoutBtn.addEventListener('click', async () => {
      try {
        await writePopoutHandoffSnapshot('flyout');
        const res = await chrome.runtime.sendMessage({ type: 'DOCK_POPOUT_TO_FLYOUT' });
        if (!res?.success) {
          clearPopoutHandoffSnapshot();
          if (res?.reopenedFlyout === true) {
            window.close();
          } else {
            showPopupToast('Could not dock back to toolbar popup.');
          }
        }
      } catch (err) {
        clearPopoutHandoffSnapshot();
        showPopupToast('Could not return to toolbar popup.');
        console.warn('[Playkeys Popup] Failed to return to toolbar popup:', err);
      }
    });
  }

  optionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
  openOptionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());

  function openPlexServerUrl(url) {
    if (!url || !/^https?:\/\//i.test(url)) return;
    chrome.tabs.create({ url });
    if (!isPopoutWindow) {
      window.close();
    }
  }

  function renderLaunchServers() {
    if (!openPlexWebBtn) return;
    const isBuiltin = defaultLaunchServer.id === 'builtin';
    openPlexWebBtn.textContent = defaultLaunchServer.hasCustomName
      ? `Open ${defaultLaunchServer.name}`
      : isBuiltin
        ? 'Open Plex Web'
        : 'Open Custom Plex';
    openPlexWebBtn.title = `Open ${defaultLaunchServer.url}`;

    const hasMenu = launchableServers.length > 1;
    if (launchSplitGroup) launchSplitGroup.classList.toggle('has-menu', hasMenu);
    if (btnLaunchMenu) btnLaunchMenu.classList.toggle('hidden', !hasMenu);

    if (!launchServerPopover) return;
    launchServerPopover.replaceChildren();
    if (!hasMenu) {
      setLaunchMenuOpen(false);
      return;
    }

    for (const srv of launchableServers) {
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'launch-server-item';
      itemBtn.setAttribute('role', 'menuitem');

      const textWrap = document.createElement('span');
      textWrap.className = 'launch-server-item-text';

      const nameEl = document.createElement('span');
      nameEl.className = 'launch-server-item-name';
      nameEl.textContent = srv.name;

      const urlEl = document.createElement('span');
      urlEl.className = 'launch-server-item-url';
      urlEl.textContent = srv.host;

      textWrap.appendChild(nameEl);
      textWrap.appendChild(urlEl);
      itemBtn.appendChild(textWrap);

      if (srv.id === defaultLaunchServer.id) {
        const pill = document.createElement('span');
        pill.className = 'launch-server-default-pill';
        pill.textContent = 'Default';
        itemBtn.appendChild(pill);
      }

      itemBtn.addEventListener('click', () => {
        setLaunchMenuOpen(false);
        openPlexServerUrl(srv.url);
      });

      launchServerPopover.appendChild(itemBtn);
    }
  }

  async function loadLaunchableServers() {
    const fallbackBuiltin = {
      id: 'builtin',
      name: 'Plex Web',
      hasCustomName: false,
      host: 'app.plex.tv',
      url: 'https://app.plex.tv/desktop'
    };

    try {
      const data = await chrome.storage.sync.get({
        customServers: [],
        customOrigins: [],
        builtinServerEnabled: true,
        builtinServerName: '',
        defaultLaunchServerId: 'builtin'
      });
      serverDisplayConfig = {
        customServers: Array.isArray(data.customServers) ? data.customServers : [],
        customOrigins: Array.isArray(data.customOrigins) ? data.customOrigins : [],
        builtinServerName: normalizeServerCustomName(data.builtinServerName)
      };

      const builtinCustomName = serverDisplayConfig.builtinServerName;
      const builtin = {
        ...fallbackBuiltin,
        name: builtinCustomName || 'Plex Web',
        hasCustomName: Boolean(builtinCustomName)
      };
      const builtinEnabled = data.builtinServerEnabled !== false;
      const customList = backfillLegacyServers(serverDisplayConfig.customServers, serverDisplayConfig.customOrigins);
      const enabledServers = customList.filter((srv) => srv?.pattern && srv.enabled !== false);
      const permMap = await getPatternPermissionMap(enabledServers);
      const authorized = [];

      for (const srv of enabledServers) {
        if (!permMap.get(srv.pattern)) continue;
        const launchUrl = srv.displayUrl || srv.pattern.replace(/\*$/, '');
        if (!/^https?:\/\//i.test(launchUrl)) continue;
        const customName = normalizeServerCustomName(srv.customName);
        authorized.push({
          id: srv.id || srv.pattern,
          name: customName || srv.displayName || formatHostDisplay(launchUrl),
          hasCustomName: Boolean(customName),
          host: formatHostDisplay(launchUrl),
          url: launchUrl
        });
      }

      const combined = builtinEnabled ? [builtin, ...authorized] : authorized;
      launchableServers = combined.length > 0 ? combined : [fallbackBuiltin];
      defaultLaunchServer =
        launchableServers.find((s) => s.id === data.defaultLaunchServerId) || launchableServers[0];
    } catch {
      launchableServers = [fallbackBuiltin];
      defaultLaunchServer = fallbackBuiltin;
    }

    renderLaunchServers();
    if (activeTab) {
      renderHeaderConnection();
      refreshTabSwitcherIfOpen();
    }
  }

  openPlexWebBtn.addEventListener('click', () => {
    setLaunchMenuOpen(false);
    openPlexServerUrl(defaultLaunchServer.url);
  });

  if (btnLaunchMenu && launchServerPopover && launchSplitGroup) {
    setLaunchMenuOpen = bindMenuPopover({
      container: launchSplitGroup,
      triggerBtn: btnLaunchMenu,
      popover: launchServerPopover,
      itemSelector: '.launch-server-item',
      canOpen: () => launchableServers.length > 1
    });
  }

  function createMusicNoteSvg() {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'currentColor');
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute(
      'd',
      'M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z'
    );
    svg.appendChild(path);
    return svg;
  }

  const POPOUT_SPLIT_MIN_WIDTH = 820;
  const POPOUT_SPLIT_MIN_HEIGHT = 480;
  const POPOUT_SPLIT_QUEUE_STORAGE_KEY = 'popoutSplitQueueOpen';
  let popoutSplitQueueOpen = true;
  let popoutSplitQueueTouched = false;
  let prevPopoutSplitEligible = false;
  let popoutSplitReady = Promise.resolve();

  const isPopoutSplitEligible = () =>
    isPopoutWindow &&
    window.innerWidth >= POPOUT_SPLIT_MIN_WIDTH &&
    window.innerHeight >= POPOUT_SPLIT_MIN_HEIGHT;

  const isPopoutSplitMode = () => isPopoutSplitEligible() && popoutSplitQueueOpen;

  const isQueuePanelVisible = () =>
    Boolean(activeTab) && (isPopoutSplitMode() || (!isPopoutSplitEligible() && activeViewTab === 'queue'));

  function syncVisibleQueue() {
    if (!isQueuePanelVisible()) return;
    if (pendingQueueRender) {
      pendingQueueRender = false;
      renderQueue(currentQueue);
    } else if (!currentQueue) {
      loadQueue(false);
    }
  }

  function persistPopoutSplitQueueOpen(nextOpen) {
    if (!chrome.storage?.local) return;
    chrome.storage.local.set({ [POPOUT_SPLIT_QUEUE_STORAGE_KEY]: Boolean(nextOpen) }).catch(() => {});
  }

  /**
   * Synchronize dual-pane player + queue visibility for wide desktop popout sizes
   */
  function syncPopoutSplitView() {
    const splitEligible = isPopoutSplitEligible();
    if (splitEligible && !prevPopoutSplitEligible && activeViewTab === 'queue') {
      popoutSplitQueueOpen = true;
      activeViewTab = 'player';
      persistPopoutSplitQueueOpen(true);
    }
    prevPopoutSplitEligible = splitEligible;

    const split = splitEligible && popoutSplitQueueOpen;
    document.body.classList.toggle('popout-split-view', split);
    if (splitEligible) {
      tabPlayerPanel.classList.remove('hidden');
      tabQueuePanel.classList.toggle('hidden', !split);
      if (btnQueue) {
        btnQueue.classList.toggle('active', split);
        btnQueue.setAttribute('aria-pressed', String(split));
        btnQueue.title = split ? 'Hide Play Queue' : 'Play Queue';
      }
      if (split) {
        syncVisibleQueue();
      }
    } else {
      const isQueue = activeViewTab === 'queue';
      tabPlayerPanel.classList.toggle('hidden', isQueue);
      tabQueuePanel.classList.toggle('hidden', !isQueue);
      if (btnQueue) {
        btnQueue.classList.toggle('active', isQueue);
        btnQueue.setAttribute('aria-pressed', String(isQueue));
        btnQueue.title = isQueue ? 'Back to Player' : 'Play Queue';
      }
    }
  }

  /**
   * Switch between Player and Queue views
   */
  function switchViewTab(tabName) {
    if (isPopoutSplitEligible()) {
      const nextOpen = tabName === 'queue';
      popoutSplitQueueTouched = true;
      popoutSplitQueueOpen = nextOpen;
      activeViewTab = 'player';
      syncPopoutSplitView();
      persistPopoutSplitQueueOpen(nextOpen);
      if (!nextOpen) {
        refreshAllMetaBounces();
      }
      return;
    }

    activeViewTab = tabName === 'queue' ? 'queue' : 'player';
    const isQueue = activeViewTab === 'queue';

    if (isQueue && !isPopoutWindow && !tabPlayerPanel.classList.contains('hidden')) {
      const playerHeight = Math.round(document.body.getBoundingClientRect().height);
      if (playerHeight > 0) {
        document.documentElement.style.setProperty('--queue-body-height', `${playerHeight}px`);
      }
    }

    syncPopoutSplitView();

    if (isQueue && activeTab) {
      if (pendingQueueRender) {
        pendingQueueRender = false;
        renderQueue(currentQueue);
      } else {
        loadQueue(false);
      }
    } else if (!isQueue) {
      refreshAllMetaBounces();
    }
  }

  if (isPopoutWindow) {
    popoutSplitReady = (async () => {
      try {
        if (chrome.storage?.local) {
          const stored = await chrome.storage.local.get({ [POPOUT_SPLIT_QUEUE_STORAGE_KEY]: true });
          if (!popoutSplitQueueTouched) {
            popoutSplitQueueOpen = stored[POPOUT_SPLIT_QUEUE_STORAGE_KEY] !== false;
          }
        }
      } catch {
        // Ignore storage errors and keep default split queue state
      }
      syncPopoutSplitView();
    })();
  }

  function formatDurationSummary(totalSeconds) {
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '';
    const mins = Math.round(totalSeconds / 60);
    if (mins < 60) return `${Math.max(1, mins)}m`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  }

  /**
   * Update queue meta subtitle with optional filtered count & total duration
   */
  function updateQueueMetaText(visibleCount = null) {
    if (!currentQueue || !Array.isArray(currentQueue.items) || currentQueue.items.length === 0) {
      queueMeta.textContent = 'No active queue loaded';
      return;
    }
    const totalCount = currentQueue.totalCount || currentQueue.items.length;
    const isWindowed = currentQueue.items.length < totalCount;
    const totalSeconds = isWindowed
      ? 0
      : currentQueue.items.reduce((sum, it) => sum + (Number(it.duration) || 0), 0);
    const durationSuffix = !isWindowed && totalSeconds > 0 ? ` • ${formatDurationSummary(totalSeconds)}` : '';
    const sliceSuffix = isWindowed ? ` (${currentQueue.items.length.toLocaleString()} loaded)` : '';
    const shuffledSuffix = currentQueue.shuffled ? ' • Shuffled' : '';
    if (visibleCount !== null && queueFilterQuery.trim()) {
      queueMeta.textContent = `${visibleCount.toLocaleString()} of ${totalCount.toLocaleString()} item${totalCount === 1 ? '' : 's'}${shuffledSuffix}`;
    } else {
      queueMeta.textContent = `${totalCount.toLocaleString()} item${totalCount === 1 ? '' : 's'}${durationSuffix}${sliceSuffix}${shuffledSuffix}`;
    }
  }

  // Fixed-height virtualized queue rendering
  const QUEUE_ROW_HEIGHT = 48;
  const QUEUE_ROW_GAP = 4;
  const QUEUE_ROW_PITCH = QUEUE_ROW_HEIGHT + QUEUE_ROW_GAP;
  const QUEUE_OVERSCAN = 6;
  let queueVirtualEntries = [];
  let queueVirtualSpacer = null;
  let queueRenderedRange = { start: -1, end: -1 };
  let queueSelectedIdForVirtual = null;
  let queueLoadSeq = 0;
  let queueFilterDebounceTimer = null;

  if (queueList) {
    // Single capturing error handler replaces per-row img.onerror closures
    queueList.addEventListener(
      'error',
      (e) => {
        const target = e.target;
        if (target instanceof HTMLImageElement && target.parentElement?.classList.contains('queue-thumb')) {
          target.parentElement.replaceChildren(createMusicNoteSvg());
        }
      },
      true
    );
    queueList.addEventListener('scroll', () => {
      renderQueueVirtualWindow(false);
    }, { passive: true });
  }

  function ensureQueueSpacer() {
    if (!queueList) return null;
    if (!queueVirtualSpacer || !queueList.contains(queueVirtualSpacer)) {
      queueVirtualSpacer = document.createElement('div');
      queueVirtualSpacer.className = 'queue-virtual-spacer';
      queueList.innerHTML = '';
      queueList.appendChild(queueVirtualSpacer);
    }
    return queueVirtualSpacer;
  }

  function computeFilteredQueueEntries() {
    if (!currentQueue || !Array.isArray(currentQueue.items)) return [];
    const q = queueFilterQuery.trim().toLowerCase();
    const out = [];
    for (let i = 0; i < currentQueue.items.length; i += 1) {
      const item = currentQueue.items[i];
      if (q) {
        const hay = `${item.title || 'Unknown Track'} ${item.artist || ''} ${item.album || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push({ item, index: i });
    }
    return out;
  }

  function renderQueueVirtualWindow(force = false) {
    if (!queueList || !queueVirtualEntries) return;
    const total = queueVirtualEntries.length;
    if (total === 0) return;
    const spacer = ensureQueueSpacer();
    if (!spacer) return;
    const totalHeight = Math.max(QUEUE_ROW_HEIGHT, total * QUEUE_ROW_PITCH - QUEUE_ROW_GAP);
    spacer.style.height = `${totalHeight}px`;

    const viewHeight = queueList.clientHeight > 0 ? queueList.clientHeight : 440;
    const scrollTop = queueList.scrollTop || 0;
    const start = Math.max(0, Math.floor(scrollTop / QUEUE_ROW_PITCH) - QUEUE_OVERSCAN);
    const end = Math.min(total - 1, Math.ceil((scrollTop + viewHeight) / QUEUE_ROW_PITCH) + QUEUE_OVERSCAN);

    if (!force && start === queueRenderedRange.start && end === queueRenderedRange.end) {
      return;
    }
    queueRenderedRange = { start, end };

    const fragment = document.createDocumentFragment();
    for (let vIdx = start; vIdx <= end; vIdx += 1) {
      const { item, index } = queueVirtualEntries[vIdx];
      const row = buildQueueRowElement(item, index, queueSelectedIdForVirtual);
      row.style.transform = `translateY(${vIdx * QUEUE_ROW_PITCH}px)`;
      fragment.appendChild(row);
    }
    spacer.replaceChildren(fragment);
  }

  function applyQueueFilter() {
    if (!queueList) return;
    const q = queueFilterQuery.trim().toLowerCase();
    queueVirtualEntries = computeFilteredQueueEntries();
    const visibleCount = queueVirtualEntries.length;
    const hasItems = Boolean(currentQueue?.items?.length);
    const showFilterEmpty = Boolean(q) && visibleCount === 0 && hasItems;
    queueList.classList.toggle('hidden', showFilterEmpty || !hasItems);
    if (queueFilterEmpty) {
      queueFilterEmpty.classList.toggle('hidden', !showFilterEmpty);
    }
    updateQueueMetaText(q ? visibleCount : null);
    queueRenderedRange = { start: -1, end: -1 };
    if (hasItems && visibleCount > 0) {
      renderQueueVirtualWindow(true);
    } else if (queueVirtualSpacer) {
      queueVirtualSpacer.replaceChildren();
      queueVirtualSpacer.style.height = '0px';
    }
  }

  function buildQueueRowElement(item, index, selectedItemID) {
    const isSelected =
      selectedItemID !== null &&
      selectedItemID !== undefined &&
      Number(item.playQueueItemID) === Number(selectedItemID);

    const isUnknownTrack =
      highlightUnknownTracks &&
      (!item.title || item.title.trim().toLowerCase() === 'unknown track');

    const rowBtn = document.createElement('button');
    rowBtn.type = 'button';
    rowBtn.className = `queue-item${isSelected ? ' active' : ''}${isUnknownTrack ? ' is-unknown-track' : ''}`;
    rowBtn.dataset.itemId = String(item.playQueueItemID);
    rowBtn.dataset.itemIndex = String(index);
    if (isSelected) {
      rowBtn.setAttribute('aria-current', 'true');
    }

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'queue-thumb';
    const safeThumbUrl = sanitizeArtworkUrl(item.artworkUrl);
    if (safeThumbUrl) {
      const img = document.createElement('img');
      img.src = safeThumbUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      thumbWrap.appendChild(img);
    } else {
      thumbWrap.appendChild(createMusicNoteSvg());
    }

    const info = document.createElement('div');
    info.className = 'queue-item-info';

    const titleEl = document.createElement('span');
    titleEl.className = 'queue-item-title';
    if (isUnknownTrack) {
      titleEl.setAttribute('aria-label', 'Warning: Unknown Track');
      const warnLeft = document.createElement('span');
      warnLeft.setAttribute('aria-hidden', 'true');
      warnLeft.textContent = '🚨⚠️ ';
      const warnText = document.createElement('span');
      warnText.textContent = 'UNKNOWN TRACK';
      const warnRight = document.createElement('span');
      warnRight.setAttribute('aria-hidden', 'true');
      warnRight.textContent = ' ⚠️🚨';
      titleEl.append(warnLeft, warnText, warnRight);
    } else {
      titleEl.textContent = item.title || 'Unknown Track';
    }

    const artistEl = document.createElement('span');
    artistEl.className = 'queue-item-artist';
    artistEl.textContent = item.artist || item.album || '';

    info.appendChild(titleEl);
    if (artistEl.textContent) info.appendChild(artistEl);

    const durEl = document.createElement('span');
    durEl.className = 'queue-item-duration';
    durEl.textContent = item.duration > 0 ? formatTime(item.duration) : '';

    rowBtn.appendChild(thumbWrap);
    rowBtn.appendChild(info);
    if (durEl.textContent) rowBtn.appendChild(durEl);
    return rowBtn;
  }

  /**
   * Render Play Queue list into the Queue tab (virtualized for large queues)
   */
  function normalizeQueueItemId(itemId) {
    return itemId !== null && itemId !== undefined ? String(itemId) : null;
  }

  function scrollActiveQueueRowIntoView({
    smooth = true,
    block = 'center',
    clearFilter = false,
  } = {}) {
    if (!queueList || !currentQueue?.items?.length) return null;
    const targetId = normalizeQueueItemId(currentQueue.selectedItemID);
    if (!targetId) return null;

    let vIdx = queueVirtualEntries.findIndex(
      ({ item }) => normalizeQueueItemId(item.playQueueItemID) === targetId
    );
    if (vIdx === -1) {
      if (!clearFilter || !queueFilterQuery.trim()) return null;
      if (queueFilterInput) {
        queueFilterQuery = '';
        queueFilterInput.value = '';
      }
      applyQueueFilter();
      vIdx = queueVirtualEntries.findIndex(
        ({ item }) => normalizeQueueItemId(item.playQueueItemID) === targetId
      );
      if (vIdx === -1) return null;
    }

    const viewHeight = queueList.clientHeight > 0 ? queueList.clientHeight : 440;
    const rowTop = vIdx * QUEUE_ROW_PITCH;
    const desiredTop =
      block === 'center'
        ? Math.max(0, rowTop - (viewHeight - QUEUE_ROW_HEIGHT) / 2)
        : rowTop;

    const useSmooth = smooth && !prefersReducedMotion.matches;
    if (useSmooth) {
      lastAutoScrollTargetId = targetId;
      lastAutoScrollAt = Date.now();
    }
    if (typeof queueList.scrollTo === 'function') {
      queueList.scrollTo({ top: desiredTop, behavior: useSmooth ? 'smooth' : 'auto' });
    } else {
      queueList.scrollTop = desiredTop;
    }
    renderQueueVirtualWindow(false);
    return queueList.querySelector(`.queue-item[data-item-id="${CSS.escape(targetId)}"]`);
  }

  function renderQueue(queue) {
    pendingQueueRender = false;
    currentQueue = queue || null;

    if (!queue || !Array.isArray(queue.items) || queue.items.length === 0) {
      queueVirtualEntries = [];
      queueRenderedRange = { start: -1, end: -1 };
      queueSelectedIdForVirtual = null;
      queueTitle.textContent = 'Play Queue';
      updateQueueMetaText();
      if (btnLocateQueue) btnLocateQueue.classList.add('hidden');
      if (queueFilterEmpty) queueFilterEmpty.classList.add('hidden');
      if (queueFilterRow && !queueFilterRow.classList.contains('hidden')) {
        queueFilterRow.classList.add('hidden');
        btnToggleQueueFilter?.classList.remove('active');
        btnToggleQueueFilter?.setAttribute('aria-expanded', 'false');
        queueFilterQuery = '';
        if (queueFilterInput) queueFilterInput.value = '';
      }
      queueList.innerHTML = '';
      queueVirtualSpacer = null;
      queueList.classList.add('hidden');
      queueEmpty.classList.remove('hidden');
      lastRenderedQueueKey = '';
      lastRenderedItemsKey = '';
      lastRenderedPlayQueueId = null;
      lastRenderedSelectedItemID = null;
      lastAutoScrollTargetId = null;
      lastAutoScrollAt = 0;
      return;
    }

    queueTitle.textContent = queue.playQueueTitle || 'Play Queue';
    updateQueueMetaText();
    if (btnLocateQueue) {
      btnLocateQueue.classList.toggle('hidden', queue.selectedItemID === null || queue.selectedItemID === undefined);
    }

    queueEmpty.classList.add('hidden');
    queueList.classList.remove('hidden');

    // Hash structural item fields excluding X-Plex-Token so we never retain tokens in memory
    const itemsKey = queue.items
      .map((i) => {
        const artKey =
          typeof i.artworkUrl === 'string'
            ? i.artworkUrl.replace(/([?&])X-Plex-Token=[^&]*(&?)/gi, (_, sep, trailing) =>
                trailing ? sep : ''
              )
            : '';
        return `${i.playQueueItemID}|${i.title || ''}|${i.artist || ''}|${i.album || ''}|${i.duration || 0}|${artKey}`;
      })
      .join('\n');
    const renderKey = `${queue.playQueueID}:${queue.selectedItemID}:${highlightUnknownTracks ? 1 : 0}:${itemsKey}`;
    if (renderKey === lastRenderedQueueKey) {
      if (queueFilterQuery) applyQueueFilter();
      return;
    }

    const nextSelectedId = normalizeQueueItemId(queue.selectedItemID);
    const selectionChanged = nextSelectedId !== lastRenderedSelectedItemID;
    const isFiltering = Boolean(queueFilterQuery.trim());
    const isInitialRender = !lastRenderedQueueKey;
    const isNewPlayQueue = lastRenderedPlayQueueId !== null && queue.playQueueID !== lastRenderedPlayQueueId;
    const itemsChanged = Boolean(lastRenderedItemsKey) && lastRenderedItemsKey !== itemsKey;
    const prevScrollTop = queueList.scrollTop || 0;
    const prevVIdx =
      itemsChanged && nextSelectedId !== null
        ? queueVirtualEntries.findIndex(
            ({ item }) => normalizeQueueItemId(item.playQueueItemID) === nextSelectedId
          )
        : -1;
    const prevVisualOffset =
      prevVIdx !== -1 ? prevVIdx * QUEUE_ROW_PITCH - prevScrollTop : null;
    const isContinuingAutoScroll =
      !selectionChanged &&
      !isFiltering &&
      nextSelectedId !== null &&
      lastAutoScrollTargetId === nextSelectedId &&
      Date.now() - lastAutoScrollAt < 700;

    queueSelectedIdForVirtual = queue.selectedItemID;

    // Fast path: only selected item changed
    if (
      lastRenderedItemsKey &&
      itemsKey === lastRenderedItemsKey &&
      queue.playQueueID === lastRenderedPlayQueueId &&
      lastRenderedHighlightUnknown === highlightUnknownTracks &&
      queueVirtualEntries.length > 0
    ) {
      lastRenderedQueueKey = renderKey;
      lastRenderedSelectedItemID = nextSelectedId;
      renderQueueVirtualWindow(true);
      if (selectionChanged && !isFiltering) {
        scrollActiveQueueRowIntoView({ block: 'center', smooth: true });
      }
      return;
    }

    lastRenderedQueueKey = renderKey;
    lastRenderedItemsKey = itemsKey;
    lastRenderedPlayQueueId = queue.playQueueID;
    lastRenderedHighlightUnknown = highlightUnknownTracks;
    lastRenderedSelectedItemID = nextSelectedId;

    applyQueueFilter();
    if (!isFiltering && (isInitialRender || isNewPlayQueue || selectionChanged)) {
      scrollActiveQueueRowIntoView({
        block: 'center',
        smooth: !isInitialRender && !isNewPlayQueue
      });
    } else if (!isFiltering && itemsChanged) {
      const newVIdx =
        nextSelectedId !== null
          ? queueVirtualEntries.findIndex(
              ({ item }) => normalizeQueueItemId(item.playQueueItemID) === nextSelectedId
            )
          : -1;
      if (newVIdx !== -1 && prevVisualOffset !== null) {
        queueList.scrollTop = Math.max(0, newVIdx * QUEUE_ROW_PITCH - prevVisualOffset);
        renderQueueVirtualWindow(false);
      }
      if (isContinuingAutoScroll && newVIdx !== -1) {
        scrollActiveQueueRowIntoView({
          block: 'center',
          smooth: true
        });
      } else if (newVIdx !== -1 && prevVisualOffset === null) {
        scrollActiveQueueRowIntoView({ block: 'center', smooth: false });
      }
    }
  }

  let queueSwitchInFlight = false;

  queueList.addEventListener('click', async (e) => {
    const rowBtn = e.target.closest('.queue-item');
    if (!rowBtn || rowBtn.disabled || queueSwitchInFlight || !currentQueue?.items) return;
    const targetItemId = Number(rowBtn.dataset.itemId);
    const index = Number(rowBtn.dataset.itemIndex);
    let item = null;
    if (Number.isFinite(targetItemId) && targetItemId > 0) {
      item = currentQueue.items.find((it) => Number(it.playQueueItemID) === targetItemId) || null;
    }
    if (!item && Number.isInteger(index)) {
      item = currentQueue.items[index] || null;
    }
    if (!item) return;

    queueSwitchInFlight = true;
    rowBtn.disabled = true;
    queueList.setAttribute('aria-busy', 'true');
    const lockToken = beginActionRefreshLock(2500);
    let res = null;
    try {
      res = await sendPlayerAction('playQueueItem', {
        playQueueItemID: item.playQueueItemID,
        ratingKey: item.ratingKey || '',
        title: item.title,
        artist: item.artist,
        album: item.album,
        index
      });
    } finally {
      queueSwitchInFlight = false;
      rowBtn.disabled = false;
      queueList.removeAttribute('aria-busy');
    }

    if (res?.success) {
      if (res.queue) {
        renderQueue(res.queue);
      } else if (currentQueue) {
        currentQueue.selectedItemID = item.playQueueItemID;
        renderQueue(currentQueue);
      }
      scheduleActionRefreshUnlock(lockToken, 350);
    } else {
      if (lockToken === actionRefreshLockSeq) {
        actionRefreshLockUntil = 0;
      }
      showPopupToast('Could not switch queue item.');
      console.warn('[Playkeys Popup] Failed to switch queue item:', res?.error || item.title);
      loadQueue(true);
    }
  });

  /**
   * Fetch Play Queue from the active Plex tab (sequence-guarded against concurrent wipes)
   */
  async function loadQueue(allowDomPeek = false) {
    if (!activeTab) return;
    const targetTabId = activeTab.id;
    if (!allowDomPeek && queueLoadPromise && queueLoadTabId === targetTabId) {
      return queueLoadPromise;
    }

    const seq = ++queueLoadSeq;
    const job = (async () => {
      const action = allowDomPeek ? 'refreshQueue' : 'getQueue';
      const res = await sendPlayerAction(action, allowDomPeek ? true : null);
      if (seq !== queueLoadSeq || activeTab?.id !== targetTabId) return;
      if (res?.queue) {
        renderQueue(res.queue);
        return;
      }
      if (!allowDomPeek) {
        const refreshed = await sendPlayerAction('refreshQueue', false);
        if (seq !== queueLoadSeq || activeTab?.id !== targetTabId) return;
        if (refreshed?.queue) {
          renderQueue(refreshed.queue);
          return;
        }
      }
      if (!res && allowDomPeek) {
        showPopupToast('Could not load Play Queue from Plex.');
      }
      renderQueue(null);
    })().finally(() => {
      if (queueLoadPromise === job) {
        queueLoadPromise = null;
        queueLoadTabId = null;
      }
    });

    if (!allowDomPeek) {
      queueLoadPromise = job;
      queueLoadTabId = targetTabId;
    }
    return job;
  }

  if (btnQueue) {
    btnQueue.addEventListener('click', () => {
      if (isPopoutSplitEligible()) {
        switchViewTab(isPopoutSplitMode() ? 'player' : 'queue');
      } else {
        switchViewTab(activeViewTab === 'queue' ? 'player' : 'queue');
      }
    });
  }

  if (btnLocateQueue) {
    btnLocateQueue.addEventListener('click', () => {
      scrollActiveQueueRowIntoView({
        block: 'center',
        smooth: true,
        clearFilter: true,
      });
    });
  }

  if (btnToggleQueueFilter && queueFilterRow && queueFilterInput) {
    btnToggleQueueFilter.addEventListener('click', () => {
      const isOpen = !queueFilterRow.classList.contains('hidden');
      if (isOpen) {
        queueFilterRow.classList.add('hidden');
        btnToggleQueueFilter.classList.remove('active');
        btnToggleQueueFilter.setAttribute('aria-expanded', 'false');
        queueFilterQuery = '';
        queueFilterInput.value = '';
        applyQueueFilter();
      } else {
        queueFilterRow.classList.remove('hidden');
        btnToggleQueueFilter.classList.add('active');
        btnToggleQueueFilter.setAttribute('aria-expanded', 'true');
        queueFilterInput.focus();
      }
    });

    queueFilterInput.addEventListener('input', () => {
      queueFilterQuery = queueFilterInput.value || '';
      clearTimeout(queueFilterDebounceTimer);
      if ((currentQueue?.items?.length || 0) <= 200) {
        applyQueueFilter();
      } else {
        queueFilterDebounceTimer = setTimeout(() => {
          applyQueueFilter();
        }, 60);
      }
    });

    queueFilterInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        queueFilterQuery = '';
        queueFilterInput.value = '';
        applyQueueFilter();
        queueFilterRow.classList.add('hidden');
        btnToggleQueueFilter.classList.remove('active');
        btnToggleQueueFilter.setAttribute('aria-expanded', 'false');
        btnToggleQueueFilter.focus();
      }
    });
  }

  btnRefreshQueue.addEventListener('click', async () => {
    btnRefreshQueue.disabled = true;
    btnRefreshQueue.classList.add('spinning');
    lastRenderedQueueKey = '';
    const minSpin = new Promise((r) => setTimeout(r, 300));
    try {
      await Promise.all([loadQueue(true), minSpin]);
    } finally {
      btnRefreshQueue.classList.remove('spinning');
      btnRefreshQueue.disabled = false;
    }
  });
  btnLoadQueue.addEventListener('click', () => loadQueue(true));

  // Customizable WASD-Centered In-Focus Popup Shortcuts
  const optimisticVolumeBy = (deltaPercent) => {
    clearTimeout(pendingVolumeTimer);
    pendingVolumeTimer = null;
    if (currentState) {
      const basePercent = Math.round((currentState.volume ?? 1) * 100);
      const nextPercent = Math.max(0, Math.min(100, basePercent + deltaPercent));
      currentState.volume = nextPercent / 100;
      if (nextPercent > 0) {
        currentState.isMuted = false;
      }
      volumeLockUntil = Date.now() + 450;
      applyVolumeUi(nextPercent, nextPercent === 0);
    }
    const action = deltaPercent >= 0 ? 'volumeUp' : 'volumeDown';
    dispatchAndRefresh(action, 160, Math.abs(deltaPercent) / 100);
  };
  const optimisticSeekBy = (deltaSeconds) => {
    const dur = currentState?.duration || 0;
    if (dur > 0 && currentState) {
      const baseTime = currentState.isPlaying
        ? Math.min(dur, playbackAnchorTime + Math.max(0, (performance.now() - playbackAnchorPerf) / 1000))
        : currentState.currentTime || 0;
      const nextTime = Math.max(0, Math.min(dur, baseTime + deltaSeconds));
      seekCommitAt = Date.now();
      playbackAnchorTime = nextTime;
      playbackAnchorPerf = performance.now();
      playbackDuration = dur;
      currentState.currentTime = nextTime;
      renderTimeLabels(nextTime, dur);
      seekPercent = (nextTime / dur) * 100;
      seekBar.value = seekPercent;
      updateSliderFill(seekBar, seekPercent);
      drawWaveSeek();
    }
    dispatchAndRefresh('seekBy', 180, deltaSeconds);
  };

  document.addEventListener('keydown', (e) => {
    if (!activeTab || e.defaultPrevented || e.repeat || e.isComposing || e.keyCode === 229) return;
    const target = e.target instanceof Element ? e.target : null;
    if (
      target &&
      (target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        (target.tagName === 'INPUT' && target.type !== 'range') ||
        target.isContentEditable ||
        target.closest('[role="menu"]'))
    ) {
      return;
    }

    const combo = serializeKeyEvent(e);
    if (!combo) return;

    const matchedEntry = Object.entries(popupShortcuts).find(([, binding]) => binding && binding === combo);
    if (matchedEntry) {
      const [actionId] = matchedEntry;
      // Allow Space/Enter to activate focused buttons, tabs, or links (keep Space for Play/Pause on range sliders)
      if (
        (e.code === 'Space' &&
          target &&
          target.closest('button, a, [role="button"], [role="tab"], [role="menuitemradio"]')) ||
        (e.code === 'Enter' &&
          target &&
          target.closest(
            'button, a, [role="button"], [role="tab"], [role="menuitemradio"], [role="slider"], input[type="range"]'
          ))
      ) {
        return;
      }
      // Allow arrow keys to operate range sliders, rating slider, and tablist naturally
      if (
        e.code.startsWith('Arrow') &&
        target &&
        target.closest('input[type="range"], [role="slider"], [role="tablist"], [role="menu"]')
      ) {
        return;
      }

      e.preventDefault();
      switch (actionId) {
        case 'playPause':
          btnPlayPause.click();
          break;
        case 'next':
          dispatchAndRefresh('next', 250);
          break;
        case 'previous':
          dispatchAndRefresh('previous', 250);
          break;
        case 'volumeUp':
          optimisticVolumeBy(volumeStepPercent);
          break;
        case 'volumeDown':
          optimisticVolumeBy(-volumeStepPercent);
          break;
        case 'toggleMute':
          triggerToggleMute();
          break;
        case 'toggleShuffle':
          triggerToggleShuffle();
          break;
        case 'toggleRepeat':
          dispatchAndRefresh('toggleRepeat', 200);
          break;
        case 'seekForward':
          optimisticSeekBy(seekStepSeconds);
          break;
        case 'seekBack':
          optimisticSeekBy(-seekStepSeconds);
          break;
      }
      return;
    }

    // Quick 1-5 star ratings (when not rebound, typing, shifted, or adjusting a slider)
    if (
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      !e.metaKey &&
      /^Digit([1-5])$/.test(e.code) &&
      target?.type !== 'range'
    ) {
      if (currentState?.canRate && ratingMode !== 'off') {
        const stars = parseInt(e.code.slice(5), 10);
        if (ratingMode === 'thumbs') {
          if (stars === 1) {
            e.preventDefault();
            commitRating(currentState.userRating >= 1 && currentState.userRating <= 4 ? 0 : 2);
          } else if (stars === 5) {
            e.preventDefault();
            commitRating(currentState.userRating >= 7 ? 0 : 10);
          }
          return;
        }
        e.preventDefault();
        const val = stars * 2;
        commitRating(currentState.userRating === val ? 0 : val);
      }
    }
  });

  // Real-time state & queue listeners from content scripts
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!message) return;
    if (sender.frameId && sender.frameId !== 0) return;

    if (message.type === 'CLOSE_TOOLBAR_POPUP') {
      if (!isPopoutWindow && (!sender?.id || sender.id === chrome.runtime.id)) {
        window.close();
      }
      return;
    }

    if (message.type === 'PLEX_TABS_CHANGED') {
      refreshActiveTab(true);
      return;
    }

    if (message.type === 'PLEX_QUEUE_CHANGED') {
      if (sender.tab && activeTab && sender.tab.id === activeTab.id) {
        if (isQueuePanelVisible()) {
          loadQueue(false);
        } else {
          currentQueue = null;
          pendingQueueRender = true;
        }
      }
      return;
    }

    if (message.type === 'PLEX_QUEUE_UPDATE') {
      if (sender.tab && activeTab && sender.tab.id === activeTab.id) {
        if (isQueuePanelVisible()) {
          renderQueue(message.queue || null);
        } else {
          currentQueue = message.queue || null;
          pendingQueueRender = true;
        }
      }
      return;
    }

    if (message.type !== 'PLEX_STATE_UPDATE') return;

    if (Date.now() < actionRefreshLockUntil) {
      return;
    }

    if (sender.tab && activeTab && sender.tab.id === activeTab.id && message.state) {
      hasReceivedLiveState = true;
      renderState(activeTab, message.state, detectedTab);
    } else {
      refreshActiveTab();
    }
  });

  // Sync customization preference changes immediately
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    const themeChanged = Boolean(changes.popupTheme);
    const accentChanged = Boolean(changes.accentColor || changes.customAccentHex);
    if (accentChanged) {
      if (changes.accentColor) {
        const nextAccent = changes.accentColor.newValue;
        accentColor = VALID_ACCENT_IDS.has(nextAccent) ? nextAccent : DEFAULT_ACCENT_ID;
      }
      if (changes.customAccentHex) {
        customAccentHex = normalizeHex(changes.customAccentHex.newValue, DEFAULT_CUSTOM_HEX);
      }
    }
    if (themeChanged) {
      applyPopupTheme(changes.popupTheme.newValue);
    } else if (accentChanged) {
      applyAccentToRoot(accentColor, customAccentHex, getResolvedTheme());
      persistThemeCache();
    }
    if (changes.popupBackground) {
      applyPopupBackground(changes.popupBackground.newValue);
    }
    if (changes.ratingMode) {
      ratingMode = normalizeRatingMode(changes.ratingMode.newValue);
      renderRating(currentState);
    }
    if (changes.progressBarStyle) {
      applyProgressBarStyle(changes.progressBarStyle.newValue);
    }
    if (changes.popupShortcuts) {
      popupShortcuts = resolvePopupShortcuts(changes.popupShortcuts.newValue);
    }
    if (changes.seekStepSeconds) {
      seekStepSeconds = resolveStepOption(
        changes.seekStepSeconds.newValue,
        SEEK_STEP_OPTIONS,
        DEFAULT_SEEK_STEP
      );
    }
    if (changes.volumeStepPercent) {
      volumeStepPercent = resolveStepOption(
        changes.volumeStepPercent.newValue,
        VOLUME_STEP_OPTIONS,
        DEFAULT_VOLUME_STEP
      );
    }
    if (changes.highlightUnknownTracks) {
      highlightUnknownTracks = Boolean(changes.highlightUnknownTracks.newValue);
      if (currentQueue) {
        lastRenderedQueueKey = '';
        lastRenderedItemsKey = '';
        if (isQueuePanelVisible()) {
          renderQueue(currentQueue);
        } else {
          pendingQueueRender = true;
        }
      }
    }
    if (
      changes.customServers ||
      changes.customOrigins ||
      changes.builtinServerName ||
      changes.defaultLaunchServerId ||
      changes.builtinServerEnabled
    ) {
      launchableServersReady = loadLaunchableServers();
    }
  });

  systemDarkQuery.addEventListener('change', () => {
    if (popupTheme === 'auto') {
      applyPopupTheme('auto');
    }
  });

  if (typeof prefersReducedMotion.addEventListener === 'function') {
    prefersReducedMotion.addEventListener('change', () => {
      refreshAllMetaBounces();
      if (prefersReducedMotion.matches) {
        stopTimelineInterpolation();
        setWavePlaying(false);
      } else if (currentState?.isPlaying && currentState.duration > 0) {
        startTimelineInterpolation();
        setWavePlaying(true);
      }
    });
  }

  [trackTitle, trackArtist, trackAlbum].forEach((el) => {
    if (!el) return;
    el.addEventListener('mouseenter', () => {
      el._metaHovered = true;
      updateMetaBounce(el);
    });
    el.addEventListener('mouseleave', () => {
      el._metaHovered = false;
      updateMetaBounce(el);
    });
  });

  if (typeof ResizeObserver === 'function') {
    if (seekBarWrapper) {
      const seekResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const nextW = entry.contentRect.width;
          const nextH = entry.contentRect.height;
          if (nextW > 0 && (nextW !== seekWrapperWidth || nextH !== seekWrapperHeight)) {
            seekWrapperWidth = nextW;
            seekWrapperHeight = nextH;
            drawWaveSeek();
          }
        }
      });
      seekResizeObserver.observe(seekBarWrapper);
    }

    const metaDetailsEl = document.querySelector('.meta-details');
    if (metaDetailsEl) {
      let lastMetaWidth = 0;
      const metaResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const nextW = Math.round(entry.contentRect.width);
          if (nextW > 0 && nextW !== lastMetaWidth) {
            lastMetaWidth = nextW;
            refreshAllMetaBounces();
          }
        }
      });
      metaResizeObserver.observe(metaDetailsEl);
    }
  }

  // Initialization: request ephemeral in-memory handoff snapshot from background SW (zero disk token storage)
  initStarSlots();
  const applyPopoutHandoff = async () => {
    if (hasReceivedLiveState) return;
    try {
      const target = isPopoutWindow ? 'popout' : 'flyout';
      const res = await chrome.runtime.sendMessage({ type: 'TAKE_POPOUT_HANDOFF', target });
      const snap = res?.snapshot;
      if (hasReceivedLiveState || !snap || typeof snap !== 'object') return;
      if (snap.serverDisplayConfig && typeof snap.serverDisplayConfig === 'object') {
        serverDisplayConfig = {
          customServers: Array.isArray(snap.serverDisplayConfig.customServers)
            ? snap.serverDisplayConfig.customServers
            : [],
          customOrigins: Array.isArray(snap.serverDisplayConfig.customOrigins)
            ? snap.serverDisplayConfig.customOrigins
            : [],
          builtinServerName: normalizeServerCustomName(snap.serverDisplayConfig.builtinServerName)
        };
      }
      if (snap.ratingMode) {
        ratingMode = normalizeRatingMode(snap.ratingMode);
      }
      renderState(
        snap.tab || null,
        snap.state || null,
        snap.detectedTab || null,
        Array.isArray(snap.plexTabs) ? snap.plexTabs : null,
        snap.pinnedTabId
      );
      if (snap.progressBarStyle) {
        applyProgressBarStyle(snap.progressBarStyle);
      }
    } catch {
      // Ignore handoff errors
    }
  };
  if (isPopoutWindow) {
    popoutSplitReady.then(applyPopoutHandoff);
  } else {
    applyPopoutHandoff();
  }
  chrome.storage.sync
    .get({ ...EXPORT_PREF_DEFAULTS, customOrigins: [] })
    .then((data) => {
      const prefs = resolveStoredPrefs(data);
      accentColor = prefs.accentColor;
      customAccentHex = prefs.customAccentHex;
      popupShortcuts = prefs.popupShortcuts;
      seekStepSeconds = prefs.seekStepSeconds;
      volumeStepPercent = prefs.volumeStepPercent;
      applyPopupTheme(prefs.popupTheme);
      applyPopupBackground(prefs.popupBackground);
      ratingMode = prefs.ratingMode;
      highlightUnknownTracks = prefs.highlightUnknownTracks;
      if (currentQueue) {
        lastRenderedQueueKey = '';
        lastRenderedItemsKey = '';
        if (isQueuePanelVisible()) {
          renderQueue(currentQueue);
        } else {
          pendingQueueRender = true;
        }
      }
      renderRating(currentState);
      applyProgressBarStyle(prefs.progressBarStyle);
    })
    .catch(() => {});

  launchableServersReady = loadLaunchableServers();
  setInterval(() => {
    if (!document.hidden && Date.now() >= actionRefreshLockUntil) {
      refreshActiveTab(true);
    }
  }, 5000);
  // First paint immediately with cached background state (do not block on permissions.contains), then refresh live
  refreshActiveTab(false, { skipWaitForServers: true }).then(() => {
    syncVisibleQueue();
    refreshActiveTab(true);
  });
});
