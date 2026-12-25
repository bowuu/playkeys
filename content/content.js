/**
 * Playkeys - Content Script (Manifest V3)
 * Resilient multi-tier player controller for Plex Web.
 * Operates in isolated world, coordinates with main-bridge.js,
 * inspects Plex Web DOM, and controls HTML5 media elements.
 */

(() => {
  if (window.__PLAYKEYS_CONTENT_INITIALIZED__) {
    return;
  }
  window.__PLAYKEYS_CONTENT_INITIALIZED__ = true;

  // Cached state & metadata
  let bridgeMetadata = null;
  let bridgeQueue = null;
  let lastBroadcastState = null;
  let attachedMediaElement = null;
  let attachedMediaHandler = null;
  let heartbeatTimer = null;
  let mutationDebounceTimer = null;
  let domObserver = null;
  let manuallyStopped = false;
  let isTornDown = false;
  let scheduledBroadcastTimer = null;
  let pendingSeekTarget = null;
  let pendingSeekExpiresAt = 0;
  let pendingSeekTrackKey = '';
  let pendingVolumeTarget = null;
  let pendingVolumeExpiresAt = 0;
  const pendingBridgeCleanups = new Set();

  const MEDIA_EVENTS = ['play', 'pause', 'volumechange', 'ended', 'loadedmetadata', 'seeked'];
  const postTargetOrigin =
    window.location.origin && window.location.origin !== 'null' ? window.location.origin : '';
  let lastQueueBroadcastKey = '';

  function safePostToBridge(payload) {
    if (!postTargetOrigin) return;
    window.postMessage(payload, postTargetOrigin);
  }

  /**
   * Check whether the extension runtime context is still valid
   */
  function isExtensionContextValid() {
    return typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.id);
  }

  function scheduleBroadcast(delayMs = 150) {
    if (isTornDown) return;
    if (scheduledBroadcastTimer) {
      clearTimeout(scheduledBroadcastTimer);
    }
    scheduledBroadcastTimer = setTimeout(() => {
      scheduledBroadcastTimer = null;
      if (!isTornDown) {
        broadcastState(true);
      }
    }, delayMs);
  }

  /**
   * Tear down timers, observers, and media listeners if extension reloads/unloads
   */
  function teardown() {
    isTornDown = true;
    window.__PLAYKEYS_CONTENT_INITIALIZED__ = false;
    pendingSeekTarget = null;
    pendingSeekExpiresAt = 0;
    pendingVolumeTarget = null;
    pendingVolumeExpiresAt = 0;
    if (scheduledBroadcastTimer) {
      clearTimeout(scheduledBroadcastTimer);
      scheduledBroadcastTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (mutationDebounceTimer) {
      clearTimeout(mutationDebounceTimer);
      mutationDebounceTimer = null;
    }
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    for (const cleanup of pendingBridgeCleanups) {
      try {
        cleanup();
      } catch {
        // Ignore
      }
    }
    pendingBridgeCleanups.clear();
    window.removeEventListener('message', onBridgeMessage);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    if (isExtensionContextValid() && chrome.runtime?.onMessage) {
      try {
        chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      } catch {
        // Ignore
      }
    }
    detachMediaListeners();
  }

  /**
   * Listen for messages from page-context main-bridge.js
   */
  function onBridgeMessage(event) {
    if (
      event.source !== window ||
      !postTargetOrigin ||
      (event.origin && event.origin !== postTargetOrigin) ||
      !event.data ||
      event.data.source !== 'PLAYKEYS_PAGE_BRIDGE'
    ) {
      return;
    }

    if (event.data.type === 'METADATA_UPDATE') {
      const nextMeta = event.data.data || null;
      if (nextMeta?.title && nextMeta.title !== bridgeMetadata?.title) {
        manuallyStopped = false;
        pendingSeekTarget = null;
      }
      bridgeMetadata = nextMeta;
      broadcastState(false);
    } else if (event.data.type === 'QUEUE_UPDATE') {
      bridgeQueue = event.data.data || null;
      const nextKey = `${bridgeQueue?.playQueueID ?? ''}|${bridgeQueue?.selectedItemID ?? ''}|${bridgeQueue?.items?.length ?? 0}`;
      if (nextKey !== lastQueueBroadcastKey && isExtensionContextValid()) {
        lastQueueBroadcastKey = nextKey;
        chrome.runtime
          .sendMessage({
            type: 'PLEX_QUEUE_CHANGED',
            playQueueID: bridgeQueue?.playQueueID ?? null,
            selectedItemID: bridgeQueue?.selectedItemID ?? null
          })
          .catch(() => {});
      }
    }
  }
  /* Listener registered inside startPlayerSync() after tab authorization */

  /**
   * Dispatch action to main-bridge.js and resolve { handled, result }
   */
  function dispatchToBridgeWithResult(action, value = null, timeoutMs = 600) {
    return new Promise((resolve) => {
      const requestId =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : 'req_' + Math.random().toString(36).slice(2, 11);

      let timeoutId = null;
      let settled = false;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        window.removeEventListener('message', responseHandler);
        pendingBridgeCleanups.delete(abortCleanup);
      };

      const abortCleanup = () => {
        cleanup();
        resolve({ handled: false, result: null });
      };

      const responseHandler = (event) => {
        if (
          event.source === window &&
          postTargetOrigin &&
          (!event.origin || event.origin === postTargetOrigin) &&
          event.data &&
          event.data.source === 'PLAYKEYS_PAGE_BRIDGE' &&
          event.data.type === 'ACTION_RESPONSE' &&
          event.data.requestId === requestId
        ) {
          // Ignore negative responses from an older pre-v2 bridge instance if still loaded
          if (!event.data.handled && !event.data.bridgeVersion) {
            return;
          }
          cleanup();
          resolve({
            handled: Boolean(event.data.handled),
            result: event.data.result ?? null
          });
        }
      };

      pendingBridgeCleanups.add(abortCleanup);
      window.addEventListener('message', responseHandler);

      safePostToBridge({
        source: 'PLAYKEYS_CONTENT_SCRIPT',
        action,
        value,
        requestId
      });

      timeoutId = setTimeout(() => {
        abortCleanup();
      }, timeoutMs);
    });
  }

  /**
   * Dispatch action to main-bridge.js
   */
  async function dispatchToBridge(action, value = null, timeoutMs = 600) {
    const res = await dispatchToBridgeWithResult(action, value, timeoutMs);
    return res.handled;
  }

  function isInsidePlayerContainer(media) {
    return Boolean(
      media && media.closest('[class*="PlayerContainer-"], [class*="Player-"], [class*="AudioPlayer"]')
    );
  }

  /**
   * Find active HTML5 audio or video element
   */
  function findActiveMediaElement() {
    const list = Array.from(document.querySelectorAll('video, audio'));
    if (!list.length) return null;

    // 1. Actively playing unmuted media
    const playingUnmuted = list.find((m) => !m.paused && !m.ended && !m.muted && m.currentTime > 0);
    if (playingUnmuted) return playingUnmuted;

    // 2. Playing muted media inside Plex's player container (intentionally muted playback)
    const playingPlayerMuted = list.find(
      (m) => !m.paused && !m.ended && m.currentTime > 0 && isInsidePlayerContainer(m)
    );
    if (playingPlayerMuted) return playingPlayerMuted;

    // 3. Ready/paused media inside player container or with valid duration (avoid muted background trailers)
    const playerReady = list.find(
      (m) => isInsidePlayerContainer(m) && (m.duration > 0 && isFinite(m.duration) || m.readyState > 0)
    );
    if (playerReady) return playerReady;

    const withDuration = list.find((m) => m.duration > 0 && isFinite(m.duration));
    if (withDuration) return withDuration;

    // 4. Other playing media (even muted) if no paused player was found
    const playingAny = list.find((m) => !m.paused && !m.ended && m.currentTime > 0);
    if (playingAny) return playingAny;

    // 5. Media with valid src or readyState
    const activeSrc = list.find((m) => (m.src || m.currentSrc) && m.readyState > 0);
    if (activeSrc) return activeSrc;

    return list[0];
  }

  /**
   * Match control buttons in Plex Web with comprehensive selector patterns
   */
  function findButton(buttonType) {
    const selectorMatrix = {
      playPause: [
        'button[data-testid="playButton"]',
        'button[data-testid="pauseButton"]',
        'button[data-testid="resumeButton"]',
        'button[data-testid="playerPlayButton"]',
        'button[data-testid="playerPauseButton"]',
        'button[aria-label="Play" i]',
        'button[aria-label="Pause" i]',
        'button[aria-label="Resume" i]',
        'button[aria-label^="Play " i]:not([aria-label*="Queue" i]):not([aria-label*="Playlist" i]):not([aria-label*="Autoplay" i]):not([aria-label*="Player" i]):not([aria-label*="Playback" i]):not([aria-label*="AirPlay" i])',
        'button[aria-label^="Pause " i]:not([aria-label*="Queue" i]):not([aria-label*="Playlist" i]):not([aria-label*="Autoplay" i])',
        'button[aria-label^="Resume " i]:not([aria-label*="Queue" i]):not([aria-label*="Playlist" i]):not([aria-label*="Autoplay" i])',
        '[data-testid="player-play-button"]',
        '[data-testid="player-pause-button"]',
        '[class*="playButton"]',
        '[class*="pauseButton"]',
        '[class*="PlayerControls-playButton"]',
        '[class*="PlayerControls-pauseButton"]'
      ],
      play: [
        'button[data-testid="playButton"]',
        'button[data-testid="resumeButton"]',
        'button[data-testid="playerPlayButton"]',
        '[class*="PlayerControls-"] button[aria-label*="Play" i]:not([aria-label*="Queue" i]):not([aria-label*="Playlist" i]):not([aria-label*="Autoplay" i]):not([aria-label*="Player" i]):not([aria-label*="Playback" i]):not([aria-label*="AirPlay" i])',
        'button[aria-label="Play" i]',
        'button[aria-label="Resume" i]'
      ],
      pause: [
        'button[data-testid="pauseButton"]',
        'button[data-testid="playerPauseButton"]',
        '[class*="PlayerControls-"] button[aria-label*="Pause" i]',
        'button[aria-label="Pause" i]'
      ],
      next: [
        'button[data-testid="nextButton"]',
        'button[data-testid="playerNextButton"]',
        'button[aria-label="Next" i]',
        'button[aria-label*="Next" i]:not([aria-label*="Page" i])',
        'button[aria-label*="Skip Forward" i]',
        'button[aria-label*="Step Forward" i]',
        '[data-testid="player-next-button"]',
        '[class*="nextButton"]',
        '[class*="forwardButton"]',
        '[class*="PlayerControls-nextButton"]'
      ],
      previous: [
        'button[data-testid="previousButton"]',
        'button[data-testid="playerPreviousButton"]',
        'button[aria-label="Previous" i]',
        'button[aria-label*="Previous" i]:not([aria-label*="Page" i])',
        'button[aria-label*="Skip Back" i]',
        'button[aria-label*="Step Back" i]',
        '[data-testid="player-previous-button"]',
        '[class*="previousButton"]',
        '[class*="backwardButton"]',
        '[class*="PlayerControls-previousButton"]'
      ],
      stop: [
        'button[data-testid="stopButton"]',
        'button[data-testid="playerStopButton"]',
        'button[aria-label*="Stop" i]',
        '[data-testid="player-stop-button"]',
        '[class*="PlayerControls-stopButton"]'
      ],
      shuffle: [
        'button[data-testid="shuffleButton"]',
        'button[data-testid="playerShuffleButton"]',
        'button[aria-label*="Shuffle" i]',
        '[class*="shuffleButton"]'
      ],
      repeat: [
        'button[data-testid="repeatButton"]',
        'button[data-testid="playerRepeatButton"]',
        'button[aria-label*="Repeat" i]',
        '[class*="repeatButton"]'
      ],
      mute: [
        'button[class*="PlayerControls-volumeButton-"]',
        'button[data-testid="volumeButton"]',
        'button[data-testid="playerVolumeButton"]',
        'button[aria-label*="Mute" i]',
        'button[aria-label*="Unmute" i]',
        '[data-testid="player-volume-button"]'
      ]
    };

    const selectorList = (selectorMatrix[buttonType] || []).join(',');
    if (!selectorList) return null;
    const playerRoots = Array.from(
      document.querySelectorAll('[class*="PlayerControls-"], [class*="PlayerContainer-"]')
    );
    const searchRoots = playerRoots.length > 0 ? [...playerRoots, document] : [document];
    const selectors = selectorMatrix[buttonType] || [];

    for (const root of searchRoots) {
      let candidates;
      try {
        candidates = Array.from(root.querySelectorAll(selectorList));
      } catch {
        continue;
      }
      if (candidates.length === 0) continue;
      for (const sel of selectors) {
        try {
          for (const el of candidates) {
            if (!el.matches(sel)) continue;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
            const visible = typeof el.checkVisibility === 'function'
              ? el.checkVisibility()
              : el.offsetParent !== null || el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
            if (visible) return el;
          }
        } catch {
          // Ignore unsupported selector
        }
      }
    }
    return null;
  }

  /**
   * Dispatch full synthetic event sequence to trigger React's synthetic event listeners
   */
  function simulateClick(element) {
    if (!element) return false;
    try {
      const opts = { bubbles: true, cancelable: true, view: window };
      element.dispatchEvent(new PointerEvent('pointerdown', opts));
      element.dispatchEvent(new MouseEvent('mousedown', opts));
      element.dispatchEvent(new PointerEvent('pointerup', opts));
      element.dispatchEvent(new MouseEvent('mouseup', opts));
      element.click();
      return true;
    } catch {
      try {
        element.click();
        return true;
      } catch (err) {
        console.warn('[Playkeys] Click failed:', err);
        return false;
      }
    }
  }

  /**
   * Extract comprehensive metadata from bridge or active Plex Web player DOM roots
   */
  function extractMetadata(hasActiveMedia = false) {
    let title = '';
    let artist = '';
    let album = '';
    let artworkUrl = '';

    // 1. First priority: High-fidelity metadata from main-bridge (MediaSession)
    if (bridgeMetadata) {
      if (bridgeMetadata.title) title = bridgeMetadata.title.trim();
      if (bridgeMetadata.artist) artist = bridgeMetadata.artist.trim();
      if (bridgeMetadata.album) album = bridgeMetadata.album.trim();
      if (bridgeMetadata.artworkUrl) artworkUrl = bridgeMetadata.artworkUrl;
    }

    // Scope DOM fallbacks strictly to mounted player containers (prevents scraping browse cards on idle pages)
    const playerRoots = Array.from(
      document.querySelectorAll(
        '[class*="PlayerContainer-"], [class*="PlayerControls-"], [class*="AudioPlayer"], [class*="MiniPlayer"]'
      )
    );
    const queryInPlayer = (selectors) => {
      for (const root of playerRoots) {
        for (const sel of selectors) {
          const el = root.querySelector(sel);
          if (el) return el;
        }
      }
      if (hasActiveMedia) {
        for (const sel of selectors) {
          if (sel.includes('player') || sel.includes('Player') || sel.includes('AudioPlayer')) {
            const el = document.querySelector(sel);
            if (el) return el;
          }
        }
      }
      return null;
    };

    // 2. Second priority: Plex Web DOM Title selectors (player-scoped)
    if (!title && (playerRoots.length > 0 || hasActiveMedia)) {
      const el = queryInPlayer([
        '[data-testid="playerMediaTitle"]',
        '[data-testid="playerTitle"]',
        'a[data-testid="playerTitle"]',
        '[class*="PlayerTitle-title"]',
        '[class*="Metadata-title"]',
        '[class*="itemTitle"]',
        '[class*="title-"]',
        '[data-testid="title"]',
        '[data-testid="metadataTitle"]'
      ]);
      if (el && el.textContent.trim()) {
        title = el.textContent.trim();
      }
    }

    // 3. Second priority: Plex Web DOM Subtitle / Artist selectors (player-scoped)
    if (!artist && (playerRoots.length > 0 || hasActiveMedia)) {
      const el = queryInPlayer([
        '[data-testid="playerMediaSubtitle"]',
        '[data-testid="playerSubtitle"]',
        '[class*="ItemSubtitle-subtitle"]',
        '[class*="Metadata-subtitle"]',
        '[class*="itemSubtitle"]',
        '[class*="artist-"]',
        'a[class*="ArtistLink"]',
        '[data-testid="subtitle"]',
        '[data-testid="metadataSubtitle"]'
      ]);
      if (el && el.textContent.trim()) {
        artist = el.textContent.trim();
      }
    }

    // 4. Album / Season (not applicable to standalone movies)
    if (!album && bridgeMetadata?.mediaType !== 'movie' && (playerRoots.length > 0 || hasActiveMedia)) {
      const el = queryInPlayer([
        '[data-testid="playerMediaGrandparentTitle"]',
        '[data-testid="itemGrandparentTitle"]',
        '[data-testid="grandparentTitle"]',
        '[class*="parentTitle"]',
        '[class*="grandparentTitle"]',
        '[class*="ItemGrandparentTitle"]'
      ]);
      if (el && el.textContent.trim()) {
        album = el.textContent.trim();
      }
    }

    // 5. Artwork / Poster (player-scoped)
    if (!artworkUrl && (playerRoots.length > 0 || hasActiveMedia)) {
      const el = queryInPlayer([
        'img[data-testid="playerArtwork"]',
        '[data-testid="playerThumbnail"] img',
        '[class*="PlayerPoster"] img',
        '[class*="MediaPoster"] img',
        '[data-testid="poster"] img',
        '[data-testid="artwork"] img',
        'img'
      ]);
      if (el && el.src && !el.src.includes('data:image/svg')) {
        artworkUrl = el.src;
      }
    }

    return { title, artist, album, artworkUrl };
  }

  /**
   * Determine complete player state
   */
  function getPlayerState() {
    const media = findActiveMediaElement();
    const hasActiveMediaEl = Boolean(
      media && (media.currentSrc || media.src || media.readyState > 0 || media.duration > 0)
    );
    const meta = extractMetadata(hasActiveMediaEl);

    let isPlaying = false;
    let isPaused = true;
    let isEnded = false;
    let currentTime = 0;
    let duration = 0;
    let volume = 1;
    let isMuted = false;

    if (media) {
      isEnded = Boolean(media.ended);
      isPlaying = !media.paused && !isEnded && (media.readyState > 1 || media.currentTime > 0);
      isPaused = media.paused;
      if (isPlaying) manuallyStopped = false;
      currentTime = media.currentTime || 0;
      duration = isFinite(media.duration) ? media.duration : 0;
      volume = media.volume;
      isMuted = media.muted;
    } else {
      // Check pause button presence in UI if media element is unmounted or detached
      const pauseBtn = findButton('pause');
      const playBtn = findButton('play');
      const pauseVisible =
        pauseBtn &&
        (typeof pauseBtn.checkVisibility === 'function'
          ? pauseBtn.checkVisibility()
          : pauseBtn.offsetParent !== null || pauseBtn.getClientRects().length > 0);
      if (pauseVisible && !playBtn) {
        isPlaying = true;
        isPaused = false;
      }
    }

    const hasMedia = !!(hasActiveMediaEl || meta.title || isPlaying);

    // Check Shuffle/Repeat/Rating only when media or player controls exist
    let isShuffle = false;
    let repeatMode = 'off';
    let canRate = false;
    let userRating = null;

    if (hasMedia) {
      const shuffleBtn = findButton('shuffle');
      if (shuffleBtn) {
        isShuffle = (
          shuffleBtn.getAttribute('aria-checked') === 'true' ||
          shuffleBtn.classList.contains('active') ||
          shuffleBtn.getAttribute('data-is-active') === 'true' ||
          (typeof shuffleBtn.className === 'string' && shuffleBtn.className.includes('Active'))
        );
      }

      const repeatBtn = findButton('repeat');
      if (repeatBtn) {
        const ariaLabel = (repeatBtn.getAttribute('aria-label') || '').toLowerCase();
        const testId = (repeatBtn.getAttribute('data-testid') || '').toLowerCase();
        const isRepeatActive =
          repeatBtn.getAttribute('aria-checked') === 'true' ||
          repeatBtn.getAttribute('aria-pressed') === 'true' ||
          repeatBtn.classList.contains('active') ||
          repeatBtn.getAttribute('data-is-active') === 'true' ||
          (typeof repeatBtn.className === 'string' && repeatBtn.className.includes('Active'));
        if (isRepeatActive) {
          const hasOneHint =
            ariaLabel.includes('one') ||
            /\b1\b/.test(ariaLabel) ||
            testId.includes('one') ||
            repeatBtn.dataset.repeatMode === 'one' ||
            Boolean(repeatBtn.querySelector('[data-testid*="one" i], use[href*="one" i]'));
          repeatMode = hasOneHint ? 'one' : 'all';
        }
      }

      // Check Plex Web star rating slider (0..10 scale)
      const ratingSlider = document.querySelector(
        '[class*="PlayerControlsMetadata-ratingContainer"] [role="slider"]'
      );
      canRate = Boolean(ratingSlider);
      if (ratingSlider) {
        const parsedRating = parseInt(ratingSlider.getAttribute('aria-valuenow'), 10);
        userRating = Number.isFinite(parsedRating) ? parsedRating : 0;
      }
    }

    const selectedQueueId = bridgeQueue?.selectedItemID ?? null;
    const selectedQueueItem =
      selectedQueueId !== null && Array.isArray(bridgeQueue?.items)
        ? bridgeQueue.items.find((it) => Number(it.playQueueItemID) === Number(selectedQueueId)) || null
        : null;

    return {
      hasMedia,
      isPlaying,
      isPaused,
      isEnded,
      isStopped: manuallyStopped,
      currentTime,
      duration,
      volume,
      isMuted,
      isShuffle,
      repeatMode,
      canRate,
      userRating,
      mediaType: bridgeMetadata?.mediaType || '',
      title: meta.title || (isPlaying ? 'Plex Playback' : hasMedia ? 'Plex Media' : 'Idle'),
      artist: meta.artist || '',
      album: meta.album || '',
      artworkUrl: meta.artworkUrl || '',
      audioCodec: bridgeMetadata?.audioCodec || '',
      videoCodec: bridgeMetadata?.videoCodec || '',
      bitrate: Number(bridgeMetadata?.bitrate) || 0,
      audioBitrate: Number(bridgeMetadata?.audioBitrate) || 0,
      bitDepth: Number(bridgeMetadata?.bitDepth) || 0,
      samplingRate: Number(bridgeMetadata?.samplingRate) || 0,
      channels: Number(bridgeMetadata?.channels) || 0,
      videoHeight: Number(bridgeMetadata?.videoHeight) || 0,
      playQueueID: bridgeQueue?.playQueueID ?? null,
      playQueueItemID: selectedQueueId,
      ratingKey: selectedQueueItem?.ratingKey ? String(selectedQueueItem.ratingKey) : '',
      timestamp: Date.now()
    };
  }

  /**
   * Broadcast state to background worker and popup
   */
  function broadcastState(forced = false) {
    if (!isExtensionContextValid()) {
      teardown();
      return;
    }

    const state = getPlayerState();

    if (
      !forced &&
      lastBroadcastState &&
      lastBroadcastState.hasMedia === state.hasMedia &&
      lastBroadcastState.isPlaying === state.isPlaying &&
      lastBroadcastState.isPaused === state.isPaused &&
      lastBroadcastState.isEnded === state.isEnded &&
      lastBroadcastState.isStopped === state.isStopped &&
      lastBroadcastState.mediaType === state.mediaType &&
      lastBroadcastState.title === state.title &&
      lastBroadcastState.artist === state.artist &&
      lastBroadcastState.album === state.album &&
      lastBroadcastState.artworkUrl === state.artworkUrl &&
      lastBroadcastState.audioCodec === state.audioCodec &&
      lastBroadcastState.videoCodec === state.videoCodec &&
      lastBroadcastState.bitrate === state.bitrate &&
      lastBroadcastState.audioBitrate === state.audioBitrate &&
      lastBroadcastState.bitDepth === state.bitDepth &&
      lastBroadcastState.samplingRate === state.samplingRate &&
      lastBroadcastState.channels === state.channels &&
      lastBroadcastState.videoHeight === state.videoHeight &&
      lastBroadcastState.playQueueID === state.playQueueID &&
      lastBroadcastState.playQueueItemID === state.playQueueItemID &&
      lastBroadcastState.ratingKey === state.ratingKey &&
      lastBroadcastState.isShuffle === state.isShuffle &&
      lastBroadcastState.repeatMode === state.repeatMode &&
      lastBroadcastState.canRate === state.canRate &&
      lastBroadcastState.userRating === state.userRating &&
      lastBroadcastState.duration === state.duration &&
      Math.abs(lastBroadcastState.currentTime - state.currentTime) < 4.5 &&
      lastBroadcastState.isMuted === state.isMuted &&
      lastBroadcastState.volume === state.volume
    ) {
      return;
    }

    lastBroadcastState = state;

    try {
      chrome.runtime
        .sendMessage({
          type: 'PLEX_STATE_UPDATE',
          state
        })
        .catch(() => {
          // Background worker asleep; safe to ignore
        });
    } catch {
      teardown();
    }
  }

  /**
   * Detach listeners from previously attached media element
   */
  function detachMediaListeners() {
    if (attachedMediaElement && attachedMediaHandler) {
      MEDIA_EVENTS.forEach((evt) => attachedMediaElement.removeEventListener(evt, attachedMediaHandler));
    }
    attachedMediaElement = null;
    attachedMediaHandler = null;
  }

  /**
   * Attach listeners to an HTML5 media element
   */
  function attachMediaListeners(media) {
    if (media === attachedMediaElement) return;
    detachMediaListeners();
    if (!media) return;

    attachedMediaHandler = (evt) => {
      if (evt?.type === 'seeked') {
        pendingSeekTarget = null;
      }
      if (evt?.type === 'volumechange' && pendingVolumeTarget !== null) {
        const currentVol = attachedMediaElement?.volume;
        if (typeof currentVol === 'number' && Math.abs(currentVol - pendingVolumeTarget) <= 0.015) {
          pendingVolumeTarget = null;
        }
      }
      if (evt?.type === 'play') {
        manuallyStopped = false;
      }
      broadcastState(evt?.type === 'seeked' || evt?.type === 'loadedmetadata');
    };
    MEDIA_EVENTS.forEach((evt) => media.addEventListener(evt, attachedMediaHandler, { passive: true }));
    attachedMediaElement = media;
    broadcastState(true);
  }

  /**
   * Set an input element's value in a React-compatible way
   */
  function setNativeInputValue(input, value) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(input, value);
    } else {
      input.value = value;
    }
  }

  /**
   * Read current volume (0..1) from active media element or Plex DOM volume slider
   */
  function getCurrentVolumeLevel() {
    const media = findActiveMediaElement();
    if (media) return media.volume;
    const slider = document.querySelector(
      '[class*="PlayerControls-volumeSlider-"] [role="slider"], [class*="VolumeSlider-slider-"] [role="slider"]'
    );
    if (slider) {
      const val = parseFloat(slider.getAttribute('aria-valuenow'));
      if (Number.isFinite(val)) return Math.max(0, Math.min(1, val / 100));
    }
    return null;
  }

  /**
   * Execute an explicit play or pause transition with verification & fallbacks
   */
  async function runPlayOrPause(shouldPlay) {
    if (shouldPlay) manuallyStopped = false;
    const mediaBefore = findActiveMediaElement();
    const bridgeAction = shouldPlay ? 'play' : 'pause';

    // 1. Try Main-World MediaSession bridge
    const handledByBridge = await dispatchToBridge(bridgeAction);
    if (handledByBridge) {
      if (mediaBefore) {
        let transitionOk = false;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await new Promise((r) => setTimeout(r, 40));
          const mediaAfter = findActiveMediaElement();
          transitionOk = shouldPlay
            ? !mediaAfter || !mediaAfter.paused || Boolean(findButton('pause'))
            : !mediaAfter || mediaAfter.paused;
          if (transitionOk) break;
        }
        if (transitionOk) {
          scheduleBroadcast(120);
          return { success: true, method: 'bridge-mediasession' };
        }
      } else {
        scheduleBroadcast(150);
        return { success: true, method: 'bridge-mediasession' };
      }
    }

    // 2. Try explicit UI Button in Plex DOM
    const primaryBtn = findButton(bridgeAction);
    const oppositeVisible = Boolean(findButton(shouldPlay ? 'pause' : 'play'));
    const targetBtn = primaryBtn || (!oppositeVisible ? findButton('playPause') : null);
    if (targetBtn && simulateClick(targetBtn)) {
      scheduleBroadcast(150);
      return { success: true, method: 'ui-button' };
    }

    // 3. Direct HTML5 Media element fallback
    const media = findActiveMediaElement();
    if (media) {
      try {
        if (shouldPlay && media.paused) {
          await media.play();
        } else if (!shouldPlay && !media.paused) {
          media.pause();
        }
        scheduleBroadcast(150);
        return { success: true, method: 'html5-media' };
      } catch (err) {
        console.warn('[Playkeys] HTML5 media play/pause error:', err);
      }
    }

    return { success: false, error: 'No player found' };
  }

  async function stepVolume(direction, step = 0.05) {
    const base =
      Date.now() < pendingVolumeExpiresAt && pendingVolumeTarget !== null
        ? pendingVolumeTarget
        : getCurrentVolumeLevel();
    if (base === null) return { success: false };

    const parsed = parseFloat(step);
    const delta = Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : 0.05;
    const raw = direction > 0 ? base + delta : base - delta;
    const nextVol = Math.max(0, Math.min(1, Math.round(raw * 100) / 100));
    await actions.setVolume(nextVol);
    return { success: true, volume: nextVol };
  }

  /**
   * Playback Control Actions
   */
  const actions = {
    async playPause() {
      const media = findActiveMediaElement();
      const isCurrentlyPlaying = media ? !media.paused : Boolean(findButton('pause'));
      return runPlayOrPause(!isCurrentlyPlaying);
    },

    async play() {
      return runPlayOrPause(true);
    },

    async pause() {
      return runPlayOrPause(false);
    },

    async next() {
      const handled = await dispatchToBridge('next');
      if (handled) {
        manuallyStopped = false;
        pendingSeekTarget = null;
        scheduleBroadcast(250);
        return { success: true, method: 'bridge-next' };
      }

      const btn = findButton('next');
      if (btn && simulateClick(btn)) {
        manuallyStopped = false;
        pendingSeekTarget = null;
        scheduleBroadcast(250);
        return { success: true, method: 'ui-button' };
      }

      return { success: false, error: 'Next button unavailable' };
    },

    async previous() {
      const handled = await dispatchToBridge('previous');
      if (handled) {
        manuallyStopped = false;
        pendingSeekTarget = null;
        scheduleBroadcast(250);
        return { success: true, method: 'bridge-prev' };
      }

      const btn = findButton('previous');
      if (btn && simulateClick(btn)) {
        manuallyStopped = false;
        pendingSeekTarget = null;
        scheduleBroadcast(250);
        return { success: true, method: 'ui-button' };
      }

      const media = findActiveMediaElement();
      if (media && media.currentTime > 3) {
        media.currentTime = 0;
        pendingSeekTarget = null;
        broadcastState(true);
        return { success: true, method: 'rewind' };
      }

      return { success: false, error: 'Previous button unavailable' };
    },

    async stop() {
      const handled = await dispatchToBridge('stop');
      if (handled) {
        manuallyStopped = true;
        pendingSeekTarget = null;
        scheduleBroadcast(150);
        return { success: true };
      }

      const btn = findButton('stop');
      if (btn && simulateClick(btn)) {
        manuallyStopped = true;
        pendingSeekTarget = null;
        scheduleBroadcast(150);
        return { success: true };
      }

      const media = findActiveMediaElement();
      if (media) {
        manuallyStopped = true;
        pendingSeekTarget = null;
        media.pause();
        media.currentTime = 0;
        broadcastState(true);
        return { success: true };
      }
      return { success: false };
    },

    async volumeUp(step = 0.05) {
      return stepVolume(1, step);
    },

    async volumeDown(step = 0.05) {
      return stepVolume(-1, step);
    },

    toggleMute() {
      const btn = findButton('mute');
      if (btn && simulateClick(btn)) {
        scheduleBroadcast(150);
        return { success: true };
      }

      const media = findActiveMediaElement();
      if (media) {
        media.muted = !media.muted;
        broadcastState(true);
        return { success: true, muted: media.muted };
      }
      return { success: false };
    },

    async setVolume(value) {
      const parsed = parseFloat(value);
      if (!Number.isFinite(parsed)) {
        return { success: false, error: 'Invalid volume value' };
      }
      const target = Math.max(0, Math.min(1, parsed));

      // 1. Try Plex Web's custom VerticalSlider / VolumeSlider via main-bridge so React state persists
      const handledByBridge = await dispatchToBridge('setVolume', target);
      if (handledByBridge) {
        pendingVolumeTarget = target;
        pendingVolumeExpiresAt = Date.now() + 500;
        scheduleBroadcast(80);
        return { success: true, volume: target, method: 'bridge-slider' };
      }

      // 2. Fallback: Direct HTML5 media element & range input
      let applied = false;
      const media = findActiveMediaElement();
      if (media) {
        media.volume = target;
        if (target > 0 && media.muted) media.muted = false;
        applied = true;
      }

      const slider = document.querySelector(
        '[data-testid="volumeSlider"] input, input[type="range"][aria-label*="volume" i], [class*="VolumeSlider"] input'
      );
      if (slider) {
        const maxVal = parseFloat(slider.max);
        const scaled = maxVal > 0 && maxVal <= 1 ? target : Math.round(target * 100);
        setNativeInputValue(slider, String(scaled));
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        applied = true;
      }

      if (!applied) {
        return { success: false, error: 'Volume control unavailable' };
      }

      pendingVolumeTarget = target;
      pendingVolumeExpiresAt = Date.now() + 500;
      broadcastState(true);
      return { success: true, volume: target };
    },

    async seek(seconds) {
      const parsed = parseFloat(seconds);
      if (!Number.isFinite(parsed)) {
        return { success: false, error: 'Invalid seek position' };
      }
      const media = findActiveMediaElement();
      const dur = media && isFinite(media.duration) ? media.duration : 0;
      const rawTarget = Math.max(0, parsed);
      const target = dur > 0 ? Math.min(dur, rawTarget) : rawTarget;
      const state = getPlayerState();
      const trackKey = `${state.title}|${state.duration}`;

      const handled = await dispatchToBridge('seek', target);
      if (handled) {
        pendingSeekTrackKey = trackKey;
        pendingSeekTarget = target;
        pendingSeekExpiresAt = Date.now() + 650;
        scheduleBroadcast(150);
        return { success: true };
      }

      if (media && isFinite(media.duration)) {
        pendingSeekTrackKey = trackKey;
        pendingSeekTarget = target;
        pendingSeekExpiresAt = Date.now() + 650;
        media.currentTime = target;
        broadcastState(true);
        return { success: true, currentTime: media.currentTime };
      }

      return { success: false };
    },

    async seekBy(deltaSeconds) {
      const delta = parseFloat(deltaSeconds);
      if (!Number.isFinite(delta)) {
        return { success: false, error: 'Invalid seek delta' };
      }
      const state = getPlayerState();
      const dur = state.duration || 0;
      const trackKey = `${state.title}|${dur}`;
      const baseCur =
        Date.now() < pendingSeekExpiresAt &&
        pendingSeekTarget !== null &&
        pendingSeekTrackKey === trackKey
          ? pendingSeekTarget
          : state.currentTime || 0;
      const nextTime = dur > 0 ? Math.max(0, Math.min(dur, baseCur + delta)) : Math.max(0, baseCur + delta);
      return actions.seek(nextTime);
    },

    toggleShuffle() {
      const btn = findButton('shuffle');
      if (btn && simulateClick(btn)) {
        scheduleBroadcast(200);
        return { success: true };
      }
      return { success: false };
    },

    toggleRepeat() {
      const btn = findButton('repeat');
      if (btn && simulateClick(btn)) {
        scheduleBroadcast(200);
        return { success: true };
      }
      return { success: false };
    },

    async setRating(value) {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) {
        return { success: false, error: 'Invalid rating value' };
      }
      const target = Math.max(0, Math.min(10, Math.round(parsed)));
      const handled = await dispatchToBridge('setRating', target);
      if (handled) {
        scheduleBroadcast(120);
        return { success: true, userRating: target };
      }
      return { success: false, error: 'Rating widget unavailable' };
    },

    async getQueue() {
      const res = await dispatchToBridgeWithResult('getQueue', null, 800);
      if (res.handled && res.result) {
        bridgeQueue = res.result;
      }
      return { success: Boolean(bridgeQueue), queue: bridgeQueue };
    },

    async refreshQueue(allowDomPeek = false) {
      const res = await dispatchToBridgeWithResult('refreshQueue', Boolean(allowDomPeek), 1500);
      if (res.result) {
        bridgeQueue = res.result;
      }
      return { success: Boolean(bridgeQueue), queue: bridgeQueue };
    },

    async playQueueItem(itemPayload) {
      const res = await dispatchToBridgeWithResult('playQueueItem', itemPayload, 6500);
      if (res.handled) {
        manuallyStopped = false;
        pendingSeekTarget = null;
        scheduleBroadcast(250);
        return { success: true, queue: res.result || bridgeQueue };
      }
      return { success: false, error: 'Could not select queue item' };
    },

    async navigateArtist(text) {
      const handled = await dispatchToBridge('navigateArtist', text);
      return { success: Boolean(handled) };
    },

    async navigateAlbum(text) {
      const handled = await dispatchToBridge('navigateAlbum', text);
      return { success: Boolean(handled) };
    },

    async navigateMovie(text) {
      const handled = await dispatchToBridge('navigateMovie', text);
      return { success: Boolean(handled) };
    },

    getState() {
      return getPlayerState();
    }
  };

  /**
   * Listen for messages from background service worker or popup
   */
  const onRuntimeMessage = (request, sender, sendResponse) => {
    if (!request || !request.action) return;

    if (request.action === 'getState') {
      sendResponse(actions.getState());
      return;
    }

    if (request.action === 'disableIfUnauthorized') {
      teardown();
      safePostToBridge({ source: 'PLAYKEYS_CONTENT_SCRIPT', action: '__disableBridge__' });
      sendResponse({ disabled: true });
      return;
    }

    if (Object.hasOwn(actions, request.action) && typeof actions[request.action] === 'function') {
      Promise.resolve(actions[request.action](request.value))
        .then((res) => sendResponse(res || { success: true }))
        .catch((err) => sendResponse({ success: false, error: err.message }));
      return true;
    }

    sendResponse({ success: false, error: `Unknown action: ${request.action}` });
  };

  /* Runtime listener registered inside startPlayerSync() after tab authorization */

  /**
   * Observe DOM mutations (debounced) for dynamically mounted media or control bars
   */
  function setupDOMObserver() {
    const targetNode = document.querySelector('#plex') || document.body || document.documentElement;
    if (!targetNode) return;

    domObserver = new MutationObserver((mutations) => {
      if (mutationDebounceTimer) return;
      const hasRelevantMutation = mutations.some((m) => {
        if (m.type !== 'attributes' || m.attributeName !== 'aria-valuenow') return true;
        const target = m.target;
        if (!(target instanceof Element)) return false;
        return Boolean(
          target.closest(
            '[class*="Volume" i], [class*="Rating" i], [class*="Star" i], [data-testid*="volume" i], [data-testid*="rating" i]'
          )
        );
      });
      if (!hasRelevantMutation) return;
      mutationDebounceTimer = setTimeout(() => {
        mutationDebounceTimer = null;
        if (!isExtensionContextValid()) {
          teardown();
          return;
        }
        const media = findActiveMediaElement();
        if (media !== attachedMediaElement) {
          attachMediaListeners(media);
        }
        broadcastState();
      }, 220);
    });

    domObserver.observe(targetNode, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'aria-label', 'aria-checked', 'aria-valuenow', 'src', 'data-testid']
    });

    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!isExtensionContextValid()) {
        teardown();
        return;
      }
      const media = findActiveMediaElement();
      if (media && !media.paused) {
        broadcastState();
      }
    }, 2500);
  }

  // Page unload / navigation listener to clear badges without disabling BFCache
  const onPageHide = () => {
    if (!isExtensionContextValid()) return;
    try {
      chrome.runtime.sendMessage({ type: 'PLEX_TAB_CLOSING' }).catch(() => {});
    } catch {
      // Ignore
    }
  };

  const onPageShow = (event) => {
    if (!event?.persisted || isTornDown || !isExtensionContextValid()) return;
    dispatchToBridge('syncBridge', null, 400);
    broadcastState(true);
  };

  function startPlayerSync() {
    window.addEventListener('message', onBridgeMessage);
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    dispatchToBridge('syncBridge', null, 400);
    const initMedia = findActiveMediaElement();
    if (initMedia) {
      attachMediaListeners(initMedia);
    } else {
      broadcastState(true);
    }
    setupDOMObserver();
    console.log('[Playkeys] Enhanced content script active on', (window.location.origin || '') + (window.location.pathname || ''));
  }

  function disableContentAndBridge() {
    teardown();
    safePostToBridge({ source: 'PLAYKEYS_CONTENT_SCRIPT', action: '__disableBridge__' });
  }

  // Initialization: verify server authorization (built-in toggle & port-matched custom hosts) before activating
  const verifyWithRetry = () =>
    chrome.runtime.sendMessage({ type: 'VERIFY_PLEX_TAB' }).catch(() =>
      new Promise((r) => setTimeout(r, 250)).then(() => chrome.runtime.sendMessage({ type: 'VERIFY_PLEX_TAB' }))
    );

  verifyWithRetry()
    .then((res) => {
      if (!res || res.authorized !== true) {
        disableContentAndBridge();
        return;
      }
      startPlayerSync();
    })
    .catch(() => {
      disableContentAndBridge();
    });
})();
