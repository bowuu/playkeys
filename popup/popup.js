/**
 * Playkeys - Popup Controller
 * Manages UI updates, user interactions, timeline scrubbing,
 * track ratings (5-star half/whole & thumbs), quick server authorization,
 * and player control dispatching.
 */

import { normalizeServerInput, saveCustomServer } from '../shared/servers.js';
import {
  DEFAULT_ACCENT_ID,
  DEFAULT_CUSTOM_HEX,
  VALID_ACCENT_IDS,
  applyAccentToRoot,
  normalizeHex
} from '../shared/accents.js';

const STAR_FULL_PATH =
  'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z';
const STAR_HALF_PATH =
  'M12 2L9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27Z';

document.addEventListener('DOMContentLoaded', () => {
  // DOM References
  const playerCard = document.getElementById('playerCard');
  const emptyState = document.getElementById('emptyState');
  const headerConnectionControl = document.getElementById('headerConnectionControl');
  const connectionBadge = document.getElementById('connectionBadge');
  const connectionChevron = document.getElementById('connectionChevron');
  const tabSwitcherPopover = document.getElementById('tabSwitcherPopover');
  const popoutBtn = document.getElementById('popoutBtn');
  const isPopoutWindow = new URLSearchParams(window.location.search).get('popout') === '1';
  if (isPopoutWindow) {
    document.body.classList.add('popout-window');
    if (popoutBtn) popoutBtn.classList.add('hidden');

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
  const qualityPill = document.getElementById('qualityPill');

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
  const seekSquiggleSvg = document.getElementById('seekSquiggleSvg');
  const squiggleUnplayed = document.getElementById('squiggleUnplayed');
  const squigglePlayed = document.getElementById('squigglePlayed');
  const squiggleThumb = document.getElementById('squiggleThumb');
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
  const headerVolumeControl = document.getElementById('headerVolumeControl');
  const btnVolumeTrigger = document.getElementById('btnVolumeTrigger');
  const iconTriggerVolHigh = document.getElementById('iconTriggerVolHigh');
  const iconTriggerVolWaveMid = document.getElementById('iconTriggerVolWaveMid');
  const iconTriggerVolWaveHigh = document.getElementById('iconTriggerVolWaveHigh');
  const iconTriggerVolMuted = document.getElementById('iconTriggerVolMuted');
  const volumePopover = document.getElementById('volumePopover');
  const volumeSlider = document.getElementById('volumeSlider');
  const volumePercent = document.getElementById('volumePercent');

  // Empty State Actions
  const openPlexWebBtn = document.getElementById('openPlexWebBtn');
  const openOptionsBtn = document.getElementById('openOptionsBtn');

  // View Tabs & Play Queue
  const tabBtnPlayer = document.getElementById('tabBtnPlayer');
  const tabBtnQueue = document.getElementById('tabBtnQueue');
  const queueCountBadge = document.getElementById('queueCountBadge');
  const tabPlayerPanel = document.getElementById('tabPlayerPanel');
  const tabQueuePanel = document.getElementById('tabQueuePanel');
  const queueTitle = document.getElementById('queueTitle');
  const queueMeta = document.getElementById('queueMeta');
  const btnRefreshQueue = document.getElementById('btnRefreshQueue');
  const queueList = document.getElementById('queueList');
  const queueEmpty = document.getElementById('queueEmpty');
  const btnLoadQueue = document.getElementById('btnLoadQueue');

  // State Tracking
  let activeTab = null;
  let currentState = null;
  let detectedTab = null;
  let availablePlexTabs = [];
  let isUserScrubbing = false;
  let isUserAdjustingVolume = false;
  let volumeLockUntil = 0;
  let lastVolumeSendAt = 0;
  let pendingVolumeTimer = null;
  let lastArtworkUrl = '';
  let ratingMode = 'half_stars';
  let progressBarStyle = 'squiggle';
  let popupTheme = 'dark';
  let accentColor = DEFAULT_ACCENT_ID;
  let customAccentHex = DEFAULT_CUSTOM_HEX;
  let popupBackground = 'aura';
  const systemDarkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  let hoverRating = null;
  let activeViewTab = 'player';
  let currentQueue = null;
  let lastRenderedQueueKey = '';
  let lastRenderedItemsKey = '';
  let seekPercent = 0;
  let seekWrapperWidth = 0;
  let seekWrapperHeight = 22;
  let showRemainingTime = false;
  let playbackAnchorTime = 0;
  let playbackAnchorPerf = 0;
  let playbackDuration = 0;
  let lastTimelineKey = '';
  let lastTimelineTimestamp = 0;
  let wasActivelyPlaying = false;
  let seekCommitAt = 0;
  let interpAnimId = null;
  let lastInterpPaint = 0;
  let squiggleAmpFactor = 0;
  let squiggleTargetAmp = 0;
  let squiggleAnimId = null;
  let squiggleAnimStart = 0;
  let squiggleAnimFrom = 0;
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
    starRatingRow.setAttribute('aria-valuetext', val > 0 ? `${formatRatingLabel(val)} stars` : 'Unrated');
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
    const hasQuality = Boolean(qualityPill && qualityPill.textContent);
    const canShowRating = ratingMode !== 'off' && Boolean(state && state.canRate);

    playerCard.classList.toggle('compact-panel', !canShowRating && !hasQuality);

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
    currentTimeEl.textContent = formatTime(curTime);
    if (showRemainingTime && dur > 0) {
      const remaining = Math.max(0, dur - curTime);
      totalDurationEl.textContent = `-${formatTime(remaining)}`;
    } else {
      totalDurationEl.textContent = formatTime(dur);
    }
  }

  function stopTimelineInterpolation() {
    if (interpAnimId !== null) {
      cancelAnimationFrame(interpAnimId);
      interpAnimId = null;
    }
  }

  function startTimelineInterpolation() {
    if (interpAnimId !== null) return;
    lastInterpPaint = 0;

    const tick = (now) => {
      if (!currentState || !currentState.isPlaying || playbackDuration <= 0 || isUserScrubbing) {
        interpAnimId = null;
        return;
      }

      if (now - lastInterpPaint >= 100) {
        lastInterpPaint = now;
        const elapsed = Math.max(0, (now - playbackAnchorPerf) / 1000);
        const interpTime = Math.min(playbackDuration, playbackAnchorTime + elapsed);
        renderTimeLabels(interpTime, playbackDuration);

        seekPercent = (interpTime / playbackDuration) * 100;
        seekBar.value = seekPercent;
        updateSliderFill(seekBar, seekPercent);
        if (progressBarStyle === 'squiggle') {
          drawSquiggleSeek();
        }
      }

      interpAnimId = requestAnimationFrame(tick);
    };

    interpAnimId = requestAnimationFrame(tick);
  }

  const toggleRemainingTime = () => {
    showRemainingTime = !showRemainingTime;
    const dur = currentState?.duration || 0;
    const cur = isUserScrubbing
      ? (seekPercent / 100) * dur
      : currentState?.isPlaying && dur > 0
        ? Math.min(dur, playbackAnchorTime + Math.max(0, (performance.now() - playbackAnchorPerf) / 1000))
        : currentState?.currentTime || 0;
    renderTimeLabels(cur, dur);
  };

  totalDurationEl.addEventListener('click', toggleRemainingTime);
  totalDurationEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleRemainingTime();
    }
  });

  /**
   * Update visual slider background gradient
   */
  function updateSliderFill(slider, percent, fillColor = 'var(--accent)', emptyColor = 'var(--bg-hover)') {
    const p = Math.max(0, Math.min(100, percent));
    const dir = slider === volumeSlider ? 'to top' : 'to right';
    slider.style.background = `linear-gradient(${dir}, ${fillColor} 0%, ${fillColor} ${p}%, ${emptyColor} ${p}%, ${emptyColor} 100%)`;
  }

  /**
   * Render the wavy squiggle progress SVG
   */
  function drawSquiggleSeek() {
    if (progressBarStyle !== 'squiggle' || !seekSquiggleSvg || !seekBarWrapper) return;

    const w = seekWrapperWidth || seekBarWrapper.clientWidth;
    const h = seekWrapperHeight || seekBarWrapper.clientHeight || 22;
    if (w <= 12 || h <= 0) return;

    seekSquiggleSvg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const cy = h / 2;
    const thumbW = 5;
    const thumbH = 17;
    const pad = 5;
    const gap = 6;
    const span = Math.max(0, w - pad * 2);
    const clampedPercent = Math.max(0, Math.min(100, seekPercent));
    const thumbX = pad + (clampedPercent / 100) * span;

    squiggleThumb.setAttribute('x', (thumbX - thumbW / 2).toFixed(2));
    squiggleThumb.setAttribute('y', (cy - thumbH / 2).toFixed(2));

    const unplayedStart = thumbX + gap;
    const unplayedEnd = w - pad;
    if (unplayedStart < unplayedEnd - 0.5) {
      squiggleUnplayed.setAttribute('x1', unplayedStart.toFixed(2));
      squiggleUnplayed.setAttribute('y1', cy.toFixed(2));
      squiggleUnplayed.setAttribute('x2', unplayedEnd.toFixed(2));
      squiggleUnplayed.setAttribute('y2', cy.toFixed(2));
      squiggleUnplayed.style.display = '';
    } else {
      squiggleUnplayed.style.display = 'none';
    }

    const playedEnd = thumbX - gap;
    if (playedEnd <= pad + 0.5) {
      squigglePlayed.style.display = 'none';
      return;
    }

    const maxAmp = 3.75;
    const amp = maxAmp * squiggleAmpFactor;
    squigglePlayed.style.display = '';

    if (amp < 0.05) {
      squigglePlayed.setAttribute(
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
    squigglePlayed.setAttribute('d', parts.join(' '));
  }

  /**
   * Smoothly animate squiggle wave amplitude between playing (1) and paused (0)
   */
  function setSquigglePlaying(isPlaying) {
    const nextTarget = isPlaying ? 1 : 0;
    if (nextTarget === squiggleTargetAmp && squiggleAnimId === null) {
      return;
    }
    squiggleTargetAmp = nextTarget;

    if (progressBarStyle !== 'squiggle' || prefersReducedMotion.matches) {
      if (squiggleAnimId !== null) {
        cancelAnimationFrame(squiggleAnimId);
        squiggleAnimId = null;
      }
      squiggleAmpFactor = nextTarget;
      drawSquiggleSeek();
      return;
    }

    if (squiggleAnimId !== null) {
      cancelAnimationFrame(squiggleAnimId);
      squiggleAnimId = null;
    }

    squiggleAnimFrom = squiggleAmpFactor;
    squiggleAnimStart = performance.now();
    const durationMs = 260;

    const stepFrame = (now) => {
      const t = Math.min(1, (now - squiggleAnimStart) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      squiggleAmpFactor = squiggleAnimFrom + (squiggleTargetAmp - squiggleAnimFrom) * eased;
      drawSquiggleSeek();

      if (t < 1) {
        squiggleAnimId = requestAnimationFrame(stepFrame);
      } else {
        squiggleAnimId = null;
        squiggleAmpFactor = squiggleTargetAmp;
        drawSquiggleSeek();
      }
    };

    squiggleAnimId = requestAnimationFrame(stepFrame);
  }

  function getResolvedTheme() {
    return popupTheme === 'auto' ? (systemDarkQuery.matches ? 'dark' : 'light') : popupTheme;
  }

  /**
   * Apply popup theme (auto, dark, light, black)
   */
  function applyPopupTheme(theme) {
    popupTheme = ['auto', 'dark', 'light', 'black'].includes(theme) ? theme : 'dark';
    const resolved = getResolvedTheme();
    document.documentElement.dataset.theme = resolved;
    applyAccentToRoot(accentColor, customAccentHex, resolved);
  }

  /**
   * Apply popup background style (aura, gradient, solid)
   */
  function applyPopupBackground(background) {
    popupBackground = ['aura', 'gradient', 'solid', 'spotlight'].includes(background) ? background : 'aura';
    document.body.dataset.background = popupBackground;
  }

  /**
   * Toggle between Classic Flat, Wavy Squiggle, Minimal, and Classic Dot progress bar modes
   */
  function applyProgressBarStyle(style) {
    progressBarStyle = ['flat', 'squiggle', 'minimal', 'dot'].includes(style) ? style : 'squiggle';
    const isSquiggle = progressBarStyle === 'squiggle';
    const isMinimal = progressBarStyle === 'minimal';
    const isDot = progressBarStyle === 'dot';
    seekBarWrapper.classList.toggle('squiggle-mode', isSquiggle);
    seekBarWrapper.classList.toggle('minimal-mode', isMinimal);
    seekBarWrapper.classList.toggle('dot-mode', isDot);
    seekSquiggleSvg.classList.toggle('hidden', !isSquiggle);

    if (isSquiggle) {
      const shouldWave = Boolean(
        currentState && currentState.isPlaying && currentState.hasMedia && currentState.duration > 0
      );
      squiggleTargetAmp = shouldWave ? 1 : 0;
      squiggleAmpFactor = squiggleTargetAmp;
      if (squiggleAnimId !== null) {
        cancelAnimationFrame(squiggleAnimId);
        squiggleAnimId = null;
      }
      drawSquiggleSeek();
    } else if (squiggleAnimId !== null) {
      cancelAnimationFrame(squiggleAnimId);
      squiggleAnimId = null;
    }
  }

  /**
   * Update artwork only when URL changes to avoid flicker/repeated loads
   */
  function updateArtwork(artworkUrl) {
    const nextUrl = artworkUrl || '';
    if (!nextUrl) {
      lastArtworkUrl = '';
      trackArtwork.removeAttribute('src');
      if (trackArtworkGlow) trackArtworkGlow.removeAttribute('src');
      showArtworkPlaceholder();
      return;
    }

    if (nextUrl === lastArtworkUrl) return;
    lastArtworkUrl = nextUrl;

    trackArtwork.onload = () => {
      trackArtwork.classList.remove('hidden');
      if (trackArtworkGlow) trackArtworkGlow.classList.remove('hidden');
      artworkPlaceholder.classList.add('hidden');
    };
    trackArtwork.onerror = () => {
      showArtworkPlaceholder();
    };
    trackArtwork.src = nextUrl;
    if (trackArtworkGlow) trackArtworkGlow.src = nextUrl;
  }

  /**
   * Measure and apply ping-pong bounce animation if a metadata line overflows
   */
  function updateMetaBounce(el) {
    if (!el) return;
    const inner = el.querySelector('.meta-scroll-inner');
    if (!inner) return;
    const text = el.dataset.metaText || '';

    el.classList.remove('is-bouncing');
    el.style.removeProperty('--bounce-distance');
    el.style.removeProperty('--bounce-duration');

    if (!text || el.clientWidth <= 0) return;
    const overflow = Math.ceil(inner.scrollWidth - el.clientWidth);
    if (overflow > 2) {
      const durationSec = Math.max(6, Math.min(18, 4 + overflow / 28));
      el.style.setProperty('--bounce-distance', `-${overflow}px`);
      el.style.setProperty('--bounce-duration', `${durationSec.toFixed(2)}s`);
      el.classList.add('is-bouncing');
    }
  }

  function refreshAllMetaBounces() {
    updateMetaBounce(trackTitle);
    updateMetaBounce(trackArtist);
    updateMetaBounce(trackAlbum);
  }

  /**
   * Render state into UI
   */
  function renderState(tab, state, unconfigured, plexTabs = null) {
    const prevTabId = activeTab?.id ?? null;
    activeTab = tab;
    currentState = state;
    detectedTab = unconfigured;
    if (Array.isArray(plexTabs)) {
      availablePlexTabs = plexTabs;
    }

    if (prevTabId !== null && (!tab || tab.id !== prevTabId)) {
      currentQueue = null;
      lastRenderedQueueKey = '';
      lastRenderedItemsKey = '';
      if (tab) {
        loadQueue(false);
      } else {
        renderQueue(null);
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
      lastTimelineKey = '';
      lastTimelineTimestamp = 0;
      wasActivelyPlaying = false;
      stopTimelineInterpolation();
      playerCard.classList.add('hidden');
      emptyState.classList.remove('hidden');

      connectionBadge.className = 'connection-badge disconnected';
      connectionBadge.querySelector('.status-label').textContent = 'Offline';
      if (connectionChevron) connectionChevron.classList.add('hidden');
      if (tabSwitcherPopover) tabSwitcherPopover.classList.add('hidden');
      connectionBadge.setAttribute('aria-expanded', 'false');
      return;
    }

    playerCard.classList.remove('hidden');
    emptyState.classList.add('hidden');

    let hostDisplay = 'Plex Web';
    try {
      const url = new URL(tab.url);
      hostDisplay = url.port ? `${url.hostname}:${url.port}` : url.hostname.replace('www.', '');
    } catch {
      // fallback
    }

    const canSwitchTabs = availablePlexTabs.length > 1;
    connectionBadge.className = 'connection-badge connected is-switchable';
    connectionBadge.querySelector('.status-label').textContent = hostDisplay;
    connectionBadge.title = canSwitchTabs
      ? `${hostDisplay} — Click to switch Plex tab`
      : `${hostDisplay} — Click to focus Plex tab`;
    if (connectionChevron) {
      connectionChevron.classList.toggle('hidden', !canSwitchTabs);
    }
    if (!canSwitchTabs && tabSwitcherPopover && !tabSwitcherPopover.classList.contains('hidden')) {
      tabSwitcherPopover.classList.add('hidden');
      connectionBadge.classList.remove('active');
      connectionBadge.setAttribute('aria-expanded', 'false');
    }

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
      updateMetaBounce(el);
    };

    if (!state) {
      lastTimelineKey = '';
      lastTimelineTimestamp = 0;
      wasActivelyPlaying = false;
      setMetaLine(trackTitle, 'Plex Connected');
      setMetaLine(trackArtist, 'Waiting for media to play...');
      setMetaLine(trackAlbum, '');
      trackTitle.classList.remove('is-clickable');
      trackArtist.classList.remove('is-clickable');
      trackAlbum.classList.remove('is-clickable');
      trackTitle.removeAttribute('role');
      trackTitle.removeAttribute('tabindex');
      trackArtist.removeAttribute('role');
      trackArtist.removeAttribute('tabindex');
      trackAlbum.removeAttribute('role');
      trackAlbum.removeAttribute('tabindex');
      if (qualityPill) qualityPill.textContent = '';
      if (qualityPillRow) qualityPillRow.classList.add('hidden');
      updateArtwork('');
      renderRating(null);
      renderTimeLabels(0, 0);
      seekPercent = 0;
      seekBar.value = 0;
      updateSliderFill(seekBar, 0);
      btnShuffle.classList.remove('active');
      btnShuffle.setAttribute('aria-pressed', 'false');
      btnRepeat.classList.remove('active');
      btnRepeat.setAttribute('aria-pressed', 'false');
      repeatOneGlyph.classList.add('hidden');
      stopTimelineInterpolation();
      setSquigglePlaying(false);
      drawSquiggleSeek();
      return;
    }

    setMetaLine(trackTitle, state.title || (state.hasMedia ? 'Plex Playback' : 'Idle'));
    setMetaLine(trackArtist, state.artist || (state.isPlaying ? 'Now Playing' : 'Plex Player'));
    setMetaLine(trackAlbum, state.album || '');

    const canNavArtist = Boolean(state.hasMedia && state.artist);
    const canNavAlbum = Boolean(state.hasMedia && state.album);
    trackTitle.classList.toggle('is-clickable', canNavAlbum);
    trackArtist.classList.toggle('is-clickable', canNavArtist);
    trackAlbum.classList.toggle('is-clickable', canNavAlbum);
    if (canNavAlbum) {
      trackTitle.setAttribute('role', 'button');
      trackTitle.setAttribute('tabindex', '0');
    } else {
      trackTitle.removeAttribute('role');
      trackTitle.removeAttribute('tabindex');
    }
    if (canNavArtist) {
      trackArtist.setAttribute('role', 'button');
      trackArtist.setAttribute('tabindex', '0');
    } else {
      trackArtist.removeAttribute('role');
      trackArtist.removeAttribute('tabindex');
    }
    if (canNavAlbum) {
      trackAlbum.setAttribute('role', 'button');
      trackAlbum.setAttribute('tabindex', '0');
    } else {
      trackAlbum.removeAttribute('role');
      trackAlbum.removeAttribute('tabindex');
    }

    const qualityParts = [];
    if (state.hasMedia) {
      if (state.videoCodec && state.audioCodec) {
        qualityParts.push(state.videoCodec, state.audioCodec);
      } else {
        if (state.audioCodec) qualityParts.push(state.audioCodec);
        if (state.bitrate > 0) qualityParts.push(`${state.bitrate} kbps`);
      }
    }
    const qualityText = qualityParts.join(' \u2022 ');
    if (qualityPill && qualityPillRow) {
      qualityPill.textContent = qualityText;
      qualityPillRow.classList.toggle('hidden', !qualityText);
    }

    updateArtwork(state.artworkUrl);
    renderRating(state);

    if (state.isPlaying) {
      iconPlay.classList.add('hidden');
      iconPause.classList.remove('hidden');
    } else {
      iconPlay.classList.remove('hidden');
      iconPause.classList.add('hidden');
    }

    const curTime = state.currentTime || 0;
    const dur = state.duration || 0;
    const isActivelyPlaying = Boolean(state.isPlaying && state.hasMedia && dur > 0);
    const timelineKey = `${tab.id}|${state.title || ''}|${state.artist || ''}|${dur}`;
    const sameTrack = timelineKey === lastTimelineKey;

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
            updateSliderFill(seekBar, seekPercent);
          } else {
            seekPercent = 0;
            seekBar.value = 0;
            updateSliderFill(seekBar, 0);
          }
        }
      }

      lastTimelineKey = timelineKey;
      wasActivelyPlaying = isActivelyPlaying;
    }

    setSquigglePlaying(isActivelyPlaying);
    if (progressBarStyle === 'squiggle') {
      drawSquiggleSeek();
    }

    const isShuffle = Boolean(state.isShuffle);
    btnShuffle.classList.toggle('active', isShuffle);
    btnShuffle.setAttribute('aria-pressed', String(isShuffle));

    const isRepeatActive = state.repeatMode === 'one' || state.repeatMode === 'all';
    btnRepeat.setAttribute('aria-pressed', String(isRepeatActive));
    btnRepeat.classList.toggle('active', isRepeatActive);
    repeatOneGlyph.classList.toggle('hidden', state.repeatMode !== 'one');

    if (!isUserAdjustingVolume && Date.now() >= volumeLockUntil) {
      const volPercent = Math.round((state.volume ?? 1) * 100);
      const isMuted = !!state.isMuted || volPercent === 0;
      syncVolumeIcons(isMuted, volPercent);
      btnMute.setAttribute('aria-pressed', String(isMuted));

      if (isMuted) {
        volumeSlider.value = 0;
        volumePercent.textContent = '0%';
        updateSliderFill(volumeSlider, 0);
      } else {
        volumeSlider.value = volPercent;
        volumePercent.textContent = `${volPercent}%`;
        updateSliderFill(volumeSlider, volPercent);
      }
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
        value
      });
    } catch (err) {
      console.warn('[Playkeys Popup] Action send error:', err);
      return null;
    }
  }

  /**
   * Fetch active tab and state
   */
  async function refreshActiveTab() {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_PLEX_TAB' });
      if (response) {
        renderState(response.tab, response.state, response.unconfiguredTab, response.plexTabs);
      } else {
        renderState(null, null, null);
      }
    } catch {
      renderState(null, null, null);
    }
  }

  /**
   * Compute star rating (1..10) from pointer X coordinate over starRatingRow
   */
  function getStarValueFromPointer(event) {
    const rect = starRatingRow.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    if (ratingMode === 'whole_stars') {
      return Math.max(1, Math.min(5, Math.ceil(ratio * 5))) * 2;
    }
    return Math.max(1, Math.min(10, Math.ceil(ratio * 10)));
  }

  async function commitRating(nextRating) {
    if (currentState) {
      currentState.userRating = nextRating;
      renderRating(currentState);
    }
    await sendPlayerAction('setRating', nextRating);
    setTimeout(refreshActiveTab, 180);
  }

  starRatingRow.addEventListener('mousemove', (e) => {
    hoverRating = getStarValueFromPointer(e);
    renderRating(currentState);
  });

  starRatingRow.addEventListener('mouseleave', () => {
    hoverRating = null;
    renderRating(currentState);
  });

  starRatingRow.addEventListener('click', (e) => {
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

  // Handle Timeline Scrubbing
  seekBar.addEventListener('pointerdown', () => {
    isUserScrubbing = true;
    seekBarWrapper.classList.add('scrubbing');
  });

  seekBar.addEventListener('input', () => {
    isUserScrubbing = true;
    seekPercent = parseFloat(seekBar.value) || 0;
    updateSliderFill(seekBar, seekPercent);
    drawSquiggleSeek();

    if (currentState && currentState.duration > 0) {
      const scrubSeconds = (seekPercent / 100) * currentState.duration;
      renderTimeLabels(scrubSeconds, currentState.duration);
    }
  });

  const endScrubbing = async () => {
    if (isUserScrubbing) {
      isUserScrubbing = false;
      seekBarWrapper.classList.remove('scrubbing');
      if (currentState && currentState.duration > 0) {
        const percent = parseFloat(seekBar.value);
        const targetSeconds = (percent / 100) * currentState.duration;
        seekCommitAt = Date.now();
        playbackAnchorTime = targetSeconds;
        playbackAnchorPerf = performance.now();
        playbackDuration = currentState.duration;
        currentState.currentTime = targetSeconds;
        await sendPlayerAction('seek', targetSeconds);
      }
    }
  };

  window.addEventListener('pointerup', endScrubbing);
  window.addEventListener('pointercancel', endScrubbing);
  window.addEventListener('mouseup', endScrubbing);
  window.addEventListener('touchend', endScrubbing);
  window.addEventListener('blur', endScrubbing);

  // Handle Controls Click Events
  async function dispatchAndRefresh(action, delayMs = 180) {
    await sendPlayerAction(action);
    setTimeout(refreshActiveTab, delayMs);
  }

  btnPlayPause.addEventListener('click', async () => {
    if (currentState && currentState.hasMedia) {
      if (currentState.isPlaying && currentState.duration > 0) {
        currentState.currentTime = Math.min(
          currentState.duration,
          playbackAnchorTime + Math.max(0, (performance.now() - playbackAnchorPerf) / 1000)
        );
      }
      currentState.isPlaying = !currentState.isPlaying;
      currentState.isPaused = !currentState.isPlaying;
      renderState(activeTab, currentState, detectedTab);
    }
    await dispatchAndRefresh('playPause', 160);
  });

  btnNext.addEventListener('click', () => dispatchAndRefresh('next', 250));
  btnPrev.addEventListener('click', () => dispatchAndRefresh('previous', 250));
  btnShuffle.addEventListener('click', () => dispatchAndRefresh('toggleShuffle', 200));
  btnRepeat.addEventListener('click', () => dispatchAndRefresh('toggleRepeat', 200));
  btnMute.addEventListener('click', () => dispatchAndRefresh('toggleMute', 150));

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
      btnVolumeTrigger.title = showMuted ? 'Volume (Muted)' : `Volume (${volPercent}%)`;
    }
  }

  volumeSlider.addEventListener('input', () => {
    isUserAdjustingVolume = true;
    volumeLockUntil = Date.now() + 450;
    const val = parseInt(volumeSlider.value, 10);
    volumePercent.textContent = `${val}%`;
    updateSliderFill(volumeSlider, val);
    syncVolumeIcons(val === 0, val);
    scheduleVolumeSend(val);
  });

  const endVolumeAdjust = async () => {
    if (isUserAdjustingVolume) {
      isUserAdjustingVolume = false;
      volumeLockUntil = Date.now() + 450;
      clearTimeout(pendingVolumeTimer);
      const val = parseInt(volumeSlider.value, 10);
      await sendPlayerAction('setVolume', val / 100);
      setTimeout(refreshActiveTab, 120);
    }
  };

  window.addEventListener('pointerup', endVolumeAdjust);
  window.addEventListener('pointercancel', endVolumeAdjust);
  window.addEventListener('mouseup', endVolumeAdjust);
  window.addEventListener('touchend', endVolumeAdjust);
  window.addEventListener('blur', endVolumeAdjust);

  // Quick One-Click Connect for Detected Local Server
  btnGrantDetected.addEventListener('click', async () => {
    if (!detectedTab || !detectedTab.url) return;

    try {
      const normalized = normalizeServerInput(detectedTab.url);
      const granted = await chrome.permissions.request({
        origins: [normalized.pattern]
      });

      if (granted) {
        await saveCustomServer(normalized);
        await chrome.runtime.sendMessage({ type: 'SYNC_CUSTOM_ORIGINS' });
        unconfiguredBanner.classList.add('hidden');
        await refreshActiveTab();
      }
    } catch (err) {
      console.warn('[Playkeys Popup] Quick grant error:', err);
    }
  });

  // Header Connection Tab-Switcher Popover
  if (headerConnectionControl && connectionBadge && tabSwitcherPopover) {
    const renderTabSwitcherList = () => {
      tabSwitcherPopover.innerHTML = '';
      availablePlexTabs.forEach((t) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `tab-switcher-item${activeTab && activeTab.id === t.id ? ' active' : ''}`;
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', String(Boolean(activeTab && activeTab.id === t.id)));

        const dot = document.createElement('span');
        dot.className = `tab-switcher-dot${t.isPlaying ? ' playing' : t.hasMedia ? ' paused' : ''}`;

        const textWrap = document.createElement('span');
        textWrap.className = 'tab-switcher-text';

        let host = 'Plex Web';
        try {
          const u = new URL(t.url);
          host = u.port ? `${u.hostname}:${u.port}` : u.hostname.replace('www.', '');
        } catch {
          // fallback
        }

        const primary = document.createElement('span');
        primary.className = 'tab-switcher-primary';
        primary.textContent = t.trackTitle || host;

        const secondary = document.createElement('span');
        secondary.className = 'tab-switcher-secondary';
        secondary.textContent = t.trackTitle ? `${host}${t.artist ? ` • ${t.artist}` : ''}` : t.title;

        textWrap.appendChild(primary);
        textWrap.appendChild(secondary);
        btn.appendChild(dot);
        btn.appendChild(textWrap);

        if (activeTab && activeTab.id === t.id) {
          const check = document.createElement('span');
          check.className = 'tab-switcher-check';
          check.textContent = '✓';
          btn.appendChild(check);
        }

        btn.addEventListener('click', async () => {
          setTabSwitcherOpen(false);
          if (activeTab && t.id === activeTab.id) {
            chrome.runtime.sendMessage({ type: 'FOCUS_PLEX_TAB', tabId: t.id });
            return;
          }
          await chrome.runtime.sendMessage({ type: 'SET_PINNED_PLEX_TAB', tabId: t.id });
          refreshActiveTab();
        });

        tabSwitcherPopover.appendChild(btn);
      });
    };

    const setTabSwitcherOpen = (open) => {
      if (open && availablePlexTabs.length <= 1) return;
      if (open) {
        renderTabSwitcherList();
        if (volumePopover && !volumePopover.classList.contains('hidden')) {
          volumePopover.classList.add('hidden');
          btnVolumeTrigger.classList.remove('active');
          btnVolumeTrigger.setAttribute('aria-expanded', 'false');
        }
      }
      tabSwitcherPopover.classList.toggle('hidden', !open);
      connectionBadge.classList.toggle('active', open);
      connectionBadge.setAttribute('aria-expanded', String(open));
    };

    connectionBadge.addEventListener('click', (e) => {
      if (availablePlexTabs.length <= 1) {
        if (activeTab && activeTab.id) {
          chrome.runtime.sendMessage({ type: 'FOCUS_PLEX_TAB', tabId: activeTab.id });
        }
        return;
      }
      e.stopPropagation();
      const isOpen = !tabSwitcherPopover.classList.contains('hidden');
      setTabSwitcherOpen(!isOpen);
    });

    document.addEventListener('click', (e) => {
      if (!headerConnectionControl.contains(e.target)) {
        setTabSwitcherOpen(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !tabSwitcherPopover.classList.contains('hidden')) {
        const wasFocusedInside = headerConnectionControl.contains(document.activeElement);
        setTabSwitcherOpen(false);
        if (wasFocusedInside) {
          connectionBadge.focus();
        }
      }
    });
  }

  // Header Volume Popover toggle & outside-click dismiss
  if (btnVolumeTrigger && volumePopover && headerVolumeControl) {
    const setVolumePopoverOpen = (open) => {
      volumePopover.classList.toggle('hidden', !open);
      btnVolumeTrigger.classList.toggle('active', open);
      btnVolumeTrigger.setAttribute('aria-expanded', String(open));
    };

    btnVolumeTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = !volumePopover.classList.contains('hidden');
      setVolumePopoverOpen(!isOpen);
    });

    document.addEventListener('click', (e) => {
      if (!headerVolumeControl.contains(e.target)) {
        setVolumePopoverOpen(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !volumePopover.classList.contains('hidden')) {
        const wasFocusedInside = headerVolumeControl.contains(document.activeElement);
        setVolumePopoverOpen(false);
        if (wasFocusedInside) {
          btnVolumeTrigger.focus();
        }
      }
    });
  }

  // Top Bar Actions
  const bindMetaNavigation = (el, action, getValue) => {
    if (!el) return;
    const trigger = async () => {
      if (!el.classList.contains('is-clickable')) return;
      const value = getValue();
      if (!value) return;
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

  bindMetaNavigation(trackTitle, 'navigateAlbum', () => currentState?.album || '');
  bindMetaNavigation(trackArtist, 'navigateArtist', () => currentState?.artist || '');
  bindMetaNavigation(trackAlbum, 'navigateAlbum', () => currentState?.album || '');

  if (popoutBtn) {
    popoutBtn.addEventListener('click', async () => {
      try {
        const contentHeight = Math.ceil(document.body.getBoundingClientRect().height) || 520;
        const res = await chrome.runtime.sendMessage({
          type: 'OPEN_POPOUT_WINDOW',
          height: contentHeight + 38
        });
        if (res?.success) {
          window.close();
        }
      } catch (err) {
        console.warn('[Playkeys Popup] Failed to open popout window:', err);
      }
    });
  }

  optionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
  openOptionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());

  openPlexWebBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://app.plex.tv/desktop' });
    window.close();
  });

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

  /**
   * Switch between Player and Queue tabs
   */
  function switchViewTab(tabName) {
    activeViewTab = tabName === 'queue' ? 'queue' : 'player';
    const isQueue = activeViewTab === 'queue';

    if (isQueue && !tabPlayerPanel.classList.contains('hidden') && tabPlayerPanel.offsetHeight > 0) {
      playerCard.style.setProperty('--queue-panel-height', `${tabPlayerPanel.offsetHeight}px`);
    }

    tabBtnPlayer.classList.toggle('active', !isQueue);
    tabBtnPlayer.setAttribute('aria-selected', String(!isQueue));
    tabBtnPlayer.setAttribute('tabindex', isQueue ? '-1' : '0');
    tabBtnQueue.classList.toggle('active', isQueue);
    tabBtnQueue.setAttribute('aria-selected', String(isQueue));
    tabBtnQueue.setAttribute('tabindex', isQueue ? '0' : '-1');

    tabPlayerPanel.classList.toggle('hidden', isQueue);
    tabQueuePanel.classList.toggle('hidden', !isQueue);

    if (isQueue && activeTab) {
      loadQueue(false);
    } else if (!isQueue) {
      refreshAllMetaBounces();
    }
  }

  /**
   * Render Play Queue list into the Queue tab
   */
  function renderQueue(queue) {
    currentQueue = queue || null;

    if (!queue || !Array.isArray(queue.items) || queue.items.length === 0) {
      queueCountBadge.classList.add('hidden');
      queueTitle.textContent = 'Play Queue';
      queueMeta.textContent = 'No active queue loaded';
      queueList.innerHTML = '';
      queueList.classList.add('hidden');
      queueEmpty.classList.remove('hidden');
      lastRenderedQueueKey = '';
      lastRenderedItemsKey = '';
      return;
    }

    const totalCount = queue.totalCount || queue.items.length;
    queueCountBadge.textContent = totalCount > 999 ? '999+' : String(totalCount);
    queueCountBadge.classList.remove('hidden');

    queueTitle.textContent = queue.playQueueTitle || 'Play Queue';
    queueMeta.textContent = `${totalCount.toLocaleString()} item${totalCount === 1 ? '' : 's'}${queue.shuffled ? ' • Shuffled' : ''}`;

    queueEmpty.classList.add('hidden');
    queueList.classList.remove('hidden');

    const itemsKey = queue.items.map((i) => i.playQueueItemID).join(',');
    const renderKey = `${queue.playQueueID}:${queue.selectedItemID}:${itemsKey}`;
    if (renderKey === lastRenderedQueueKey) return;
    const isInitialRender = !lastRenderedQueueKey;
    const itemsChanged = Boolean(lastRenderedItemsKey) && lastRenderedItemsKey !== itemsKey;
    const prevScrollTop = queueList.scrollTop;
    const prevTargetEl =
      itemsChanged && queue.selectedItemID !== null
        ? queueList.querySelector(`[data-item-id="${CSS.escape(String(queue.selectedItemID))}"]`)
        : null;
    const prevVisualOffset = prevTargetEl ? prevTargetEl.offsetTop - prevScrollTop : null;
    lastRenderedQueueKey = renderKey;
    lastRenderedItemsKey = itemsKey;

    queueList.innerHTML = '';
    const fragment = document.createDocumentFragment();

    queue.items.forEach((item, index) => {
      const isSelected =
        queue.selectedItemID !== null &&
        Number(item.playQueueItemID) === Number(queue.selectedItemID);

      const rowBtn = document.createElement('button');
      rowBtn.type = 'button';
      rowBtn.className = `queue-item${isSelected ? ' active' : ''}`;
      rowBtn.dataset.itemId = String(item.playQueueItemID);
      if (isSelected) {
        rowBtn.setAttribute('aria-current', 'true');
      }

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'queue-thumb';
      if (item.artworkUrl) {
        const img = document.createElement('img');
        img.src = item.artworkUrl;
        img.alt = '';
        img.loading = 'lazy';
        img.onerror = () => {
          thumbWrap.replaceChildren(createMusicNoteSvg());
        };
        thumbWrap.appendChild(img);
      } else {
        thumbWrap.appendChild(createMusicNoteSvg());
      }

      const info = document.createElement('div');
      info.className = 'queue-item-info';

      const titleEl = document.createElement('span');
      titleEl.className = 'queue-item-title';
      titleEl.textContent = item.title || 'Unknown Track';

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

      rowBtn.addEventListener('click', async () => {
        rowBtn.disabled = true;
        const res = await sendPlayerAction('playQueueItem', {
          playQueueItemID: item.playQueueItemID,
          title: item.title,
          artist: item.artist,
          album: item.album,
          index
        });
        rowBtn.disabled = false;

        if (res?.success) {
          if (res.queue) {
            renderQueue(res.queue);
          } else if (currentQueue) {
            currentQueue.selectedItemID = item.playQueueItemID;
            renderQueue(currentQueue);
          }
          setTimeout(() => {
            refreshActiveTab();
          }, 350);
        } else {
          console.warn('[Playkeys Popup] Failed to switch queue item:', res?.error || item.title);
          loadQueue(true);
        }
      });

      fragment.appendChild(rowBtn);
    });

    queueList.appendChild(fragment);

    const activeRow = queueList.querySelector('.queue-item.active');
    if (isInitialRender) {
      if (activeRow) {
        activeRow.scrollIntoView({ block: 'nearest' });
      }
    } else if (itemsChanged) {
      if (activeRow && prevVisualOffset !== null) {
        queueList.scrollTop = Math.max(0, activeRow.offsetTop - prevVisualOffset);
      } else if (activeRow) {
        activeRow.scrollIntoView({ block: 'nearest' });
      }
    } else {
      queueList.scrollTop = prevScrollTop;
    }
  }

  /**
   * Fetch Play Queue from the active Plex tab
   */
  async function loadQueue(allowDomPeek = false) {
    if (!activeTab) return;
    const action = allowDomPeek ? 'refreshQueue' : 'getQueue';
    const res = await sendPlayerAction(action, allowDomPeek ? true : null);
    if (res?.queue) {
      renderQueue(res.queue);
    } else if (!allowDomPeek && !currentQueue) {
      const refreshed = await sendPlayerAction('refreshQueue', false);
      if (refreshed?.queue) {
        renderQueue(refreshed.queue);
      }
    }
  }

  tabBtnPlayer.addEventListener('click', () => switchViewTab('player'));
  tabBtnQueue.addEventListener('click', () => switchViewTab('queue'));
  [tabBtnPlayer, tabBtnQueue].forEach((tabBtn) => {
    tabBtn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const nextTab = tabBtn === tabBtnPlayer ? 'queue' : 'player';
        switchViewTab(nextTab);
        (nextTab === 'queue' ? tabBtnQueue : tabBtnPlayer).focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        switchViewTab('player');
        tabBtnPlayer.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        switchViewTab('queue');
        tabBtnQueue.focus();
      }
    });
  });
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

  // Real-time state & queue listeners from content scripts
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!message) return;

    if (message.type === 'PLEX_QUEUE_UPDATE') {
      if (!sender.tab || !activeTab || sender.tab.id === activeTab.id) {
        renderQueue(message.queue || null);
      }
      return;
    }

    if (message.type !== 'PLEX_STATE_UPDATE') return;

    if (sender.tab && activeTab && sender.tab.id === activeTab.id && message.state) {
      renderState(activeTab, message.state, detectedTab);
    } else {
      refreshActiveTab();
    }
  });

  // Sync customization preference changes immediately
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.popupTheme) {
      applyPopupTheme(changes.popupTheme.newValue);
    }
    if (changes.accentColor || changes.customAccentHex) {
      if (changes.accentColor) {
        const nextAccent = changes.accentColor.newValue;
        accentColor = VALID_ACCENT_IDS.has(nextAccent) ? nextAccent : DEFAULT_ACCENT_ID;
      }
      if (changes.customAccentHex) {
        customAccentHex = normalizeHex(changes.customAccentHex.newValue, DEFAULT_CUSTOM_HEX);
      }
      applyAccentToRoot(accentColor, customAccentHex, getResolvedTheme());
    }
    if (changes.popupBackground) {
      applyPopupBackground(changes.popupBackground.newValue);
    }
    if (changes.ratingMode) {
      ratingMode = changes.ratingMode.newValue || 'half_stars';
      renderRating(currentState);
    }
    if (changes.progressBarStyle) {
      applyProgressBarStyle(changes.progressBarStyle.newValue);
    }
  });

  systemDarkQuery.addEventListener('change', () => {
    if (popupTheme === 'auto') {
      applyPopupTheme('auto');
    }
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
            drawSquiggleSeek();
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

  // Initialization
  initStarSlots();
  chrome.storage.sync
    .get({
      popupTheme: 'dark',
      accentColor: DEFAULT_ACCENT_ID,
      customAccentHex: DEFAULT_CUSTOM_HEX,
      popupBackground: 'aura',
      ratingMode: 'half_stars',
      progressBarStyle: 'squiggle'
    })
    .then((data) => {
      accentColor = VALID_ACCENT_IDS.has(data.accentColor) ? data.accentColor : DEFAULT_ACCENT_ID;
      customAccentHex = normalizeHex(data.customAccentHex, DEFAULT_CUSTOM_HEX);
      applyPopupTheme(data.popupTheme);
      applyPopupBackground(data.popupBackground);
      ratingMode = data.ratingMode || 'half_stars';
      renderRating(currentState);
      applyProgressBarStyle(data.progressBarStyle);
    })
    .catch(() => {});

  setInterval(refreshActiveTab, 1000);
  refreshActiveTab().then(() => loadQueue(false));
});
