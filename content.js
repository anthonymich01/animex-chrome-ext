(() => {
  'use strict';

  const ANMX_PLAYER_HOST = 'plyr.animex.one';
  const HOST_ORIGINS = new Set([
    'https://animex.one',
    'https://www.animex.one'
  ]);
  const ANMX_PLAYER_ORIGIN = `https://${ANMX_PLAYER_HOST}`;
  const MESSAGE_SOURCE = 'animex-qol';
  const TRANSITION_GRACE_MS = 2500;
  const ENDED_FALLBACK_DELAY_MS = 150;

  // These keys are intentionally separate from AnimeX's own player settings.
  const VOLUME_KEY = 'animex-qol-volume-v1';
  const PLAYER_FULLSCREEN_KEY = 'animex-qol-player-fullscreen-v1';
  const HOST_FULLSCREEN_KEY = 'animex-qol-host-fullscreen-v1';

  const hostname = window.location.hostname.toLowerCase();

  function isPlayerHost(host) {
    return (
      host === ANMX_PLAYER_HOST ||
      host === 'flixcloud.cc' ||
      host.endsWith('.flixcloud.cc')
    );
  }

  if (isPlayerHost(hostname)) {
    initPlayer();
  } else if (
    (hostname === 'animex.one' || hostname === 'www.animex.one') &&
    window.top === window
  ) {
    initHostPage();
  }

  function getItem(storage, key) {
    try {
      return storage.getItem(key);
    } catch {
      return null;
    }
  }

  function setItem(storage, key, value) {
    try {
      storage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  function readBoolean(storage, key) {
    const value = getItem(storage, key);
    if (value === '1') return true;
    if (value === '0') return false;
    return null;
  }

  function clampVolume(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string' && value.trim() === '') return null;

    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    return Math.min(1, Math.max(0, number));
  }

  function readSavedVolume() {
    const localVolume = clampVolume(getItem(window.localStorage, VOLUME_KEY));
    if (localVolume !== null) return localVolume;
    return clampVolume(getItem(window.sessionStorage, VOLUME_KEY));
  }

  function getParentOrigin() {
    const candidates = [];

    try {
      if (document.referrer) candidates.push(new URL(document.referrer).origin);
    } catch {
      // Ignore malformed referrers.
    }

    try {
      for (const origin of window.location.ancestorOrigins || []) {
        candidates.push(origin);
      }
    } catch {
      // ancestorOrigins is not available in every browser.
    }

    return candidates.find((origin) => HOST_ORIGINS.has(origin)) || 'https://animex.one';
  }

  function postToHost(message) {
    if (window.parent === window) return;

    try {
      window.parent.postMessage(
        { source: MESSAGE_SOURCE, version: 1, ...message },
        getParentOrigin()
      );
    } catch {
      // A closing/navigating frame can reject postMessage.
    }
  }

  function isHostMessage(event) {
    return (
      HOST_ORIGINS.has(event.origin) &&
      event.source === window.parent &&
      event.data &&
      event.data.source === MESSAGE_SOURCE
    );
  }

  function initPlayer() {
    let savedVolume = readSavedVolume();
    let userInteractionUntil = 0;
    let applyingVolume = 0;
    let leavingPage = false;
    let exitTimer = null;
    let restoreInFlight = false;
    let restoreNeeded = readBoolean(window.sessionStorage, PLAYER_FULLSCREEN_KEY) === true;
    let hadFullscreen = isFullscreen();
    let lastReportedFullscreen = null;

    const attachedVideos = new WeakSet();
    const restoreTimers = new Set();

    function reportFullscreen(active, force = false) {
      if (!force && lastReportedFullscreen === active) return;
      lastReportedFullscreen = active;
      postToHost({ type: 'fullscreen', active });
    }

    function rememberFullscreen(active) {
      setItem(window.sessionStorage, PLAYER_FULLSCREEN_KEY, active ? '1' : '0');
      reportFullscreen(active);
    }

    function isFullscreen() {
      if (document.fullscreenElement || document.webkitFullscreenElement) return true;

      return [...document.querySelectorAll('video')].some(
        (video) => video.webkitDisplayingFullscreen === true
      );
    }

    function clearExitTimer() {
      if (exitTimer !== null) {
        window.clearTimeout(exitTimer);
        exitTimer = null;
      }
    }

    function clearRestoreTimers() {
      for (const timer of restoreTimers) window.clearTimeout(timer);
      restoreTimers.clear();
    }

    function handleFullscreenChange() {
      const active = isFullscreen();

      if (active) {
        clearExitTimer();
        clearRestoreTimers();
        hadFullscreen = true;
        restoreNeeded = false;
        setItem(window.sessionStorage, PLAYER_FULLSCREEN_KEY, '1');
        reportFullscreen(true);
        return;
      }

      // A newly loaded episode starts outside fullscreen, so only handle an
      // exit if this document had actually entered fullscreen.
      if (!hadFullscreen) return;
      hadFullscreen = false;
      clearExitTimer();

      // Navigating an iframe can emit fullscreenchange while its old document
      // is being discarded. Preserve the preference in that case. An explicit
      // Escape/button exit happens while the document is still visible.
      if (leavingPage || document.visibilityState === 'hidden') return;

      exitTimer = window.setTimeout(() => {
        exitTimer = null;
        if (leavingPage || document.visibilityState === 'hidden' || isFullscreen()) return;
        restoreNeeded = false;
        rememberFullscreen(false);
      }, 400);
    }

    function markPageLeaving() {
      leavingPage = true;
      clearExitTimer();
      clearRestoreTimers();
    }

    function getFullscreenTarget() {
      return (
        document.querySelector('media-container') ||
        document.querySelector('.vjs-ejected') ||
        document.querySelector('.art-video-player') ||
        document.querySelector('video')
      );
    }

    async function tryRestoreNativeFullscreen() {
      if (!restoreNeeded || leavingPage || isFullscreen() || restoreInFlight) return;

      const target = getFullscreenTarget();
      if (!target) return;

      const request = target.requestFullscreen || target.webkitRequestFullscreen;
      if (typeof request !== 'function') return;

      restoreInFlight = true;
      try {
        await request.call(target);
      } catch {
        // Some Chrome versions require a user gesture here. The host page and
        // extension window fallbacks keep playback fullscreen in that case.
      } finally {
        restoreInFlight = false;
      }

      if (isFullscreen()) {
        clearRestoreTimers();
        restoreNeeded = false;
        hadFullscreen = true;
        setItem(window.sessionStorage, PLAYER_FULLSCREEN_KEY, '1');
        reportFullscreen(true);
      }
    }

    function scheduleNativeFullscreenRestore() {
      if (!restoreNeeded) return;

      clearRestoreTimers();

      // The video element is created asynchronously by the HLS player. Try at
      // several useful lifecycle points instead of relying on one load event.
      for (const delay of [0, 100, 350, 800, 1500, 3000, 5000]) {
        const timer = window.setTimeout(() => {
          restoreTimers.delete(timer);
          void tryRestoreNativeFullscreen();
        }, delay);
        restoreTimers.add(timer);
      }
    }

    function isVolumeControl(target) {
      return (
        target instanceof Element &&
        target.closest(
          'media-volume-slider, [aria-label="Volume"], [aria-label^="Volume"], .volume-expand, .art-control-volume, .art-volume-panel, .art-volume-slider'
        ) !== null
      );
    }

    function markUserVolumeInteraction(event) {
      const key = typeof event.key === 'string' ? event.key : '';
      const keyboardVolumeChange = key === 'ArrowUp' || key === 'ArrowDown';
      const pointerVolumeChange = isVolumeControl(event.target);

      if (keyboardVolumeChange || pointerVolumeChange) {
        userInteractionUntil = performance.now() + 1000;
      }
    }

    function saveVolume(value) {
      const volume = clampVolume(value);
      if (volume === null) return;

      savedVolume = volume;
      setItem(window.localStorage, VOLUME_KEY, String(volume));
      setItem(window.sessionStorage, VOLUME_KEY, String(volume));
      postToHost({ type: 'volume', volume });
    }

    function applySavedVolume(video) {
      if (savedVolume === null || !video) return;
      if (Math.abs(video.volume - savedVolume) < 0.005) return;

      applyingVolume += 1;
      try {
        video.volume = savedVolume;
      } catch {
        // A media provider may temporarily expose a read-only media element.
      } finally {
        applyingVolume -= 1;
      }
    }

    function saveVolumeFromVideos() {
      if (performance.now() > userInteractionUntil) return;
      const video = document.querySelector('video');
      if (video) saveVolume(video.volume);
    }

    function handleVolumeChange(video) {
      if (applyingVolume > 0) return;

      const volume = clampVolume(video.volume);
      if (volume === null) return;

      if (performance.now() <= userInteractionUntil) {
        saveVolume(volume);
        return;
      }

      // AnimeX sends its global default (normally 100%) to the embedded player
      // whenever a new episode becomes ready. Restore our value rather than
      // treating that programmatic update as a new user preference.
      applySavedVolume(video);
    }

    function watchForEndStall(video) {
      let timer;

      function waitingNearEnd() {
        const remaining = video.duration - video.currentTime;
        return remaining > 0 && remaining <= 60 && video.currentTime > 0 &&
          !video.paused && !video.seeking && !video.ended && video.readyState < 3;
      }

      function cancel() {
        window.clearTimeout(timer);
        timer = undefined;
      }

      // A network stall alone can happen while buffered video is still playing.
      video.addEventListener('waiting', () => {
        if (timer !== undefined || !waitingNearEnd()) return;
        const position = video.currentTime;
        timer = window.setTimeout(() => {
          timer = undefined;
          if (leavingPage || !video.isConnected || video.currentTime !== position ||
              !waitingNearEnd()) return;

          // Let AnimeX handle completion, including its Auto-play next preference.
          video.pause();
          video.dispatchEvent(new Event('ended'));
        }, 3000);
      });

      for (const event of ['playing', 'pause', 'seeking', 'emptied', 'loadstart', 'ended']) {
        video.addEventListener(event, cancel);
      }
    }

    function watchForCompletion(video) {
      if (hostname === ANMX_PLAYER_HOST) return;

      let endedNotified = false;

      function resetEnded() {
        endedNotified = false;
      }

      video.addEventListener('ended', () => {
        if (leavingPage || endedNotified || !video.isConnected) return;
        endedNotified = true;

        // Notify the host extension first so it preserves fullscreen before
        // AnimeX unmounts this iframe to load the next episode.
        postToHost({ type: 'ended' });

        // FlixCloud (Zen) posts { playerStatus: "Ended" }, which AnimeX's
        // embed bridge does not treat as an end event. Send the standard
        // { event: "ended" } payload that AnimeX listens for to trigger
        // Auto-play next.
        if (window.parent !== window) {
          try {
            window.parent.postMessage({ event: 'ended' }, getParentOrigin());
          } catch {
            // A closing/navigating frame can reject postMessage.
          }
        }
      });

      for (const event of ['playing', 'seeking', 'emptied', 'loadstart']) {
        video.addEventListener(event, resetEnded);
      }
    }

    function attachVideo(video) {
      if (attachedVideos.has(video)) return;
      attachedVideos.add(video);

      watchForEndStall(video);
      watchForCompletion(video);
      video.addEventListener('volumechange', () => handleVolumeChange(video));
      for (const eventName of ['loadeddata', 'loadedmetadata', 'canplay', 'playing']) {
        video.addEventListener(eventName, () => {
          applySavedVolume(video);
          void tryRestoreNativeFullscreen();
        });
      }

      applySavedVolume(video);
      void tryRestoreNativeFullscreen();
    }

    function scanVideos() {
      for (const video of document.querySelectorAll('video')) attachVideo(video);
      if (restoreNeeded) void tryRestoreNativeFullscreen();
    }

    function handlePlayerMessage(event) {
      const message = event.data;

      // The embedding page uses this command after every episode is ready.
      // Re-apply after it has reached the media element, even if its own
      // volumechange listener runs first.
      if (
        message &&
        message.source === 'aniembed' &&
        message.type === 'command' &&
        message.name === 'setVolume' &&
        HOST_ORIGINS.has(event.origin) &&
        event.source === window.parent
      ) {
        for (const delay of [0, 50, 250]) {
          window.setTimeout(scanVideos, delay);
        }
        return;
      }

      if (!isHostMessage(event)) return;

      if (message.type === 'restore') {
        const restoredVolume = clampVolume(message.volume);
        if (restoredVolume !== null) {
          savedVolume = restoredVolume;
          setItem(window.localStorage, VOLUME_KEY, String(restoredVolume));
          setItem(window.sessionStorage, VOLUME_KEY, String(restoredVolume));
        }

        if (message.fullscreen === true) {
          restoreNeeded = true;
          setItem(window.sessionStorage, PLAYER_FULLSCREEN_KEY, '1');
          reportFullscreen(true);
          scheduleNativeFullscreenRestore();
        } else if (message.fullscreen === false) {
          restoreNeeded = false;
          hadFullscreen = false;
          clearRestoreTimers();
          setItem(window.sessionStorage, PLAYER_FULLSCREEN_KEY, '0');
          reportFullscreen(false, true);

          if (isFullscreen()) {
            const exit = document.exitFullscreen || document.webkitExitFullscreen;
            if (typeof exit === 'function') {
              try {
                Promise.resolve(exit.call(document)).catch(() => {});
              } catch {
                // The document may already be navigating out of fullscreen.
              }
            }
          }
        }
        scanVideos();
      }
    }

    function handleStorageChange(event) {
      if (event.key !== VOLUME_KEY) return;
      savedVolume = readSavedVolume();
      if (savedVolume !== null) scanVideos();
    }

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('keydown', (event) => {
      // Escape also needs to dismiss the CSS fallback when native fullscreen
      // restoration was blocked by Chrome's user-gesture requirement.
      if (event.key !== 'Escape' || !restoreNeeded || isFullscreen()) return;
      restoreNeeded = false;
      hadFullscreen = false;
      clearRestoreTimers();
      rememberFullscreen(false);
    }, true);
    document.addEventListener('click', (event) => {
      // When keeping fullscreen via the host CSS/window fallback after an
      // episode change, clicking ArtPlayer's fullscreen button should exit
      // fullscreen instead of entering native fullscreen on top of it.
      if (!restoreNeeded || isFullscreen()) return;
      if (
        event.target instanceof Element &&
        event.target.closest('.art-control-fullscreen') !== null
      ) {
        event.preventDefault();
        event.stopPropagation();
        restoreNeeded = false;
        hadFullscreen = false;
        clearRestoreTimers();
        rememberFullscreen(false);
      }
    }, true);
    window.addEventListener('beforeunload', markPageLeaving);
    window.addEventListener('pagehide', markPageLeaving);
    window.addEventListener('message', handlePlayerMessage);
    window.addEventListener('storage', handleStorageChange);

    // Capture the interaction before AnimeX's own handler changes video.volume.
    for (const eventName of ['pointerdown', 'pointermove', 'touchstart', 'wheel', 'keydown']) {
      document.addEventListener(eventName, markUserVolumeInteraction, true);
    }
    for (const eventName of ['input', 'change']) {
      document.addEventListener(
        eventName,
        (event) => {
          if (!isVolumeControl(event.target)) return;
          userInteractionUntil = performance.now() + 1000;
          window.setTimeout(saveVolumeFromVideos, 0);
        },
        true
      );
    }

    const observer = new MutationObserver(scanVideos);
    observer.observe(document.documentElement || document, {
      childList: true,
      subtree: true
    });

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', scanVideos, { once: true });
    } else {
      scanVideos();
    }

    if (restoreNeeded) {
      // Let the host apply its fullscreen state immediately, then try native
      // fullscreen in the new player document.
      reportFullscreen(true, true);
      scheduleNativeFullscreenRestore();
    }
  }

  function initHostPage() {
    const state = {
      active: false,
      wasWatchPage: isWatchPage(),
      lastPathname: window.location.pathname,
      frame: null,
      frameSrc: '',
      frameOrigin: null,
      endedFrameSrc: '',
      endedFallbackTimer: null,
      ignoreFalseUntil: 0,
      navigationTimer: null,
      nativeRequestInFlight: false,
      hostNativeFullscreen: false,
      suppressNativeExit: false,
      windowFullscreenRequested: null,
      observedFrames: new WeakSet()
    };

    state.active = state.wasWatchPage && readBoolean(window.sessionStorage, HOST_FULLSCREEN_KEY) === true;
    applyHostFullscreenAttribute();

    function isWatchPage() {
      return window.location.pathname === '/watch' || window.location.pathname.startsWith('/watch/');
    }

    function getFrameOrigin(frame) {
      if (!frame || !frame.src) return null;
      try {
        const url = new URL(frame.src, window.location.href);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        return url.origin;
      } catch {
        return null;
      }
    }

    function findPlayerFrame() {
      const region = document.querySelector('#watch-player-region');
      if (region) {
        for (const frame of region.querySelectorAll('iframe')) {
          if (getFrameOrigin(frame)) return frame;
        }
      }

      for (const frame of document.querySelectorAll('iframe')) {
        try {
          const url = new URL(frame.src, window.location.href);
          if (isPlayerHost(url.hostname.toLowerCase())) return frame;
        } catch {
          // Ignore an iframe with an invalid or not-yet-populated src.
        }
      }
      return null;
    }

    function armTransitionGrace() {
      if (!state.active) return;
      state.ignoreFalseUntil = Math.max(state.ignoreFalseUntil, Date.now() + TRANSITION_GRACE_MS);
      if (state.navigationTimer !== null) window.clearTimeout(state.navigationTimer);
      state.navigationTimer = window.setTimeout(() => {
        state.navigationTimer = null;
      }, TRANSITION_GRACE_MS);
    }

    function clearEndedFallbackTimer() {
      if (state.endedFallbackTimer !== null) {
        window.clearTimeout(state.endedFallbackTimer);
        state.endedFallbackTimer = null;
      }
    }

    function applyHostFullscreenAttribute() {
      if (!document.documentElement) return;
      document.documentElement.toggleAttribute('data-animex-qol-fullscreen', state.active);
    }

    function getDocumentFullscreenElement() {
      return document.fullscreenElement || document.webkitFullscreenElement || null;
    }

    function getHostFullscreenTarget() {
      return document.querySelector('#watch-player-region');
    }

    function isHostNativeFullscreen() {
      const target = getHostFullscreenTarget();
      return target !== null && getDocumentFullscreenElement() === target;
    }

    function sendWindowFullscreenCommand(active) {
      if (state.windowFullscreenRequested === active) return;
      state.windowFullscreenRequested = active;

      const runtime = typeof chrome !== 'undefined' ? chrome.runtime : null;
      if (!runtime || typeof runtime.sendMessage !== 'function') {
        state.windowFullscreenRequested = null;
        return;
      }

      try {
        runtime.sendMessage(
          { source: MESSAGE_SOURCE, type: 'window-fullscreen', active },
          (response) => {
            const failed = Boolean(runtime.lastError) || (
              active && (!response || response.active !== true)
            );

            if (!failed || !active || !state.active || state.windowFullscreenRequested !== active) {
              return;
            }

            // The service worker can be starting up while the iframe is being
            // restored. Retry once it is available instead of falling back to
            // the browser viewport forever.
            state.windowFullscreenRequested = null;
            window.setTimeout(() => {
              if (state.active && state.windowFullscreenRequested === null) {
                sendWindowFullscreenCommand(true);
              }
            }, 1000);
          }
        );
      } catch {
        state.windowFullscreenRequested = null;
      }
    }

    function exitHostNativeFullscreen() {
      const element = getDocumentFullscreenElement();
      if (!state.hostNativeFullscreen && !element) return;

      state.hostNativeFullscreen = false;
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (typeof exit !== 'function' || !element) return;

      state.suppressNativeExit = true;
      try {
        Promise.resolve(exit.call(document))
          .catch(() => {})
          .finally(() => {
            state.suppressNativeExit = false;
          });
      } catch {
        state.suppressNativeExit = false;
      }
    }

    async function requestHostNativeFullscreen() {
      if (!state.active || state.nativeRequestInFlight || isHostNativeFullscreen()) return;

      const target = getHostFullscreenTarget();
      if (!target) return;

      const request = target.requestFullscreen || target.webkitRequestFullscreen;
      if (typeof request !== 'function') return;

      state.nativeRequestInFlight = true;
      try {
        await request.call(target);
      } catch {
        // A request made after an iframe navigation may not have a transient
        // user gesture. The extension window fullscreen command is the
        // browser-wide fallback for that case.
      } finally {
        state.nativeRequestInFlight = false;
      }

      if (state.active && getDocumentFullscreenElement() === target) {
        state.hostNativeFullscreen = true;
      }
    }

    function handleHostFullscreenChange() {
      const element = getDocumentFullscreenElement();
      const target = getHostFullscreenTarget();

      if (target && element === target) {
        state.hostNativeFullscreen = true;
        return;
      }

      if (state.hostNativeFullscreen && !state.suppressNativeExit) {
        // Keep the preference while an iframe or its host player region is
        // being replaced. An actual browser-window exit is reported by the
        // service worker; the player's own exit button is handled by the
        // player content script.
        state.hostNativeFullscreen = false;
      }
    }

    function setHostFullscreen(active, persist = true) {
      if (active && !isWatchPage()) return;

      const changed = state.active !== active;
      state.active = active;
      if (persist) {
        setItem(window.sessionStorage, HOST_FULLSCREEN_KEY, active ? '1' : '0');
      }
      applyHostFullscreenAttribute();

      if (active) {
        // Try the web API first while any user activation is still available.
        void requestHostNativeFullscreen();
        // chrome.windows.update() is not subject to requestFullscreen's
        // transient-user-activation rule, so it can hide the browser chrome
        // again after the player iframe navigates.
        sendWindowFullscreenCommand(true);
      } else {
        sendWindowFullscreenCommand(false);
        exitHostNativeFullscreen();
      }

      // A restore message can cause the player to report its state back. Only
      // send it when the host state changed; otherwise the two content scripts
      // would keep acknowledging one another indefinitely.
      if (changed) sendRestoreMessage(state.frame || findPlayerFrame());
    }

    function sendRestoreMessage(frame) {
      const targetOrigin = getFrameOrigin(frame);
      if (!frame || !frame.contentWindow || !targetOrigin) return;

      try {
        frame.contentWindow.postMessage(
          {
            source: MESSAGE_SOURCE,
            version: 1,
            type: 'restore',
            fullscreen: state.active,
            volume: readSavedVolume()
          },
          targetOrigin
        );
      } catch {
        // The frame can be between documents during an episode change.
      }
    }

    function watchFrame(frame) {
      if (!frame || state.observedFrames.has(frame)) return;
      state.observedFrames.add(frame);
      frame.addEventListener('load', () => {
        sendRestoreMessage(frame);
        applyHostFullscreenAttribute();
        if (state.active) void requestHostNativeFullscreen();
      });
    }

    function syncFrame() {
      const frame = findPlayerFrame();
      const src = frame ? frame.src : '';
      const origin = getFrameOrigin(frame);
      const changed = frame !== state.frame || src !== state.frameSrc;

      if (changed) {
        if ((state.frame || frame) && state.active) {
          // Ignore the old player's fullscreenchange=false and Chrome's window
          // bounds change while the iframe is moving to the next episode.
          armTransitionGrace();
        }

        clearEndedFallbackTimer();
        if (src !== state.frameSrc) state.endedFrameSrc = '';
        state.frame = frame;
        state.frameSrc = src;
        state.frameOrigin = origin;
        watchFrame(frame);
        sendRestoreMessage(frame);
        if (state.active) void requestHostNativeFullscreen();
      }

      applyHostFullscreenAttribute();
    }

    function updateSiteVolumeSetting(volume) {
      const value = clampVolume(volume);
      if (value === null) return;

      // If AnimeX has already persisted its settings, keep its global setting
      // in sync too. Do not create a partial settings object when it has not.
      const raw = getItem(window.localStorage, 'settings');
      if (!raw) return;

      try {
        const settings = JSON.parse(raw);
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
        settings.volume = value;
        setItem(window.localStorage, 'settings', JSON.stringify(settings));
      } catch {
        // AnimeX may have a transient/invalid settings value; the player key
        // remains the source of truth in that case.
      }
    }

    function parsePlayerPayload(data) {
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          return null;
        }
      }
      return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    }

    function handleMessage(event) {
      const frame = findPlayerFrame();
      const frameSrc = frame ? frame.src : '';
      const frameOrigin = getFrameOrigin(frame);
      if (frame !== state.frame || frameSrc !== state.frameSrc) syncFrame();

      if (!frame || !frameOrigin || event.origin !== frameOrigin || event.source !== frame.contentWindow) {
        return;
      }

      const data = parsePlayerPayload(event.data);
      if (!data) return;

      if (data.source === MESSAGE_SOURCE) {
        if (data.type === 'fullscreen') {
          if (data.active === true) {
            state.ignoreFalseUntil = 0;
            setHostFullscreen(true);
          } else if (data.active === false) {
            if (Date.now() < state.ignoreFalseUntil) return;
            setHostFullscreen(false);
          }
        } else if (data.type === 'volume') {
          const volume = clampVolume(data.volume);
          if (volume === null) return;

          // Keep top-level copies as a fallback for browsers that partition or
          // block storage in the cross-origin player iframe. AnimeX may clear
          // unknown localStorage keys, so sessionStorage is also maintained.
          setItem(window.localStorage, VOLUME_KEY, String(volume));
          setItem(window.sessionStorage, VOLUME_KEY, String(volume));
          updateSiteVolumeSetting(volume);
        } else if (data.type === 'ended') {
          state.endedFrameSrc = frameSrc;
          clearEndedFallbackTimer();
          armTransitionGrace();
        }
        return;
      }

      if (frameOrigin === ANMX_PLAYER_ORIGIN) return;

      const eventName =
        typeof data.event === 'string'
          ? data.event.toLowerCase()
          : typeof data.type === 'string'
            ? data.type.toLowerCase()
            : '';

      if (eventName === 'ended' || eventName === 'complete') {
        state.endedFrameSrc = frameSrc;
        clearEndedFallbackTimer();
        armTransitionGrace();
        return;
      }

      const playerStatus =
        typeof data.playerStatus === 'string' ? data.playerStatus.toLowerCase() : '';

      if (playerStatus === 'ended') {
        armTransitionGrace();
        if (state.endedFrameSrc === frameSrc || state.endedFallbackTimer !== null) return;

        // Fallback for Zen embed hosts where our iframe content script is not
        // injected: relay { playerStatus: "Ended" } as { event: "ended" } if
        // no standard ended event arrives shortly.
        const targetFrame = frame;
        const targetSrc = frameSrc;
        const targetOrigin = frameOrigin;
        state.endedFallbackTimer = window.setTimeout(() => {
          state.endedFallbackTimer = null;
          if (state.endedFrameSrc === targetSrc || state.frameSrc !== targetSrc) return;
          state.endedFrameSrc = targetSrc;
          try {
            window.dispatchEvent(
              new MessageEvent('message', {
                data: { event: 'ended' },
                origin: targetOrigin,
                source: targetFrame.contentWindow
              })
            );
          } catch {
            // Ignore if the frame has already been torn down.
          }
        }, ENDED_FALLBACK_DELAY_MS);
      }
    }

    function handleWindowFullscreenMessage(message) {
      if (
        !message ||
        message.source !== MESSAGE_SOURCE ||
        message.type !== 'window-fullscreen-state' ||
        message.active !== false
      ) {
        return;
      }

      state.windowFullscreenRequested = null;
      if (!state.active) return;

      // When an iframe in native DOM fullscreen is unmounted or navigated to
      // the next episode, Chrome temporarily drops window.state out of
      // fullscreen. Re-enter window fullscreen instead of exiting.
      if (Date.now() < state.ignoreFalseUntil) {
        sendWindowFullscreenCommand(true);
        return;
      }

      setHostFullscreen(false);
    }

    function syncRoute() {
      const watch = isWatchPage();
      const pathname = window.location.pathname;
      if (!watch) {
        if (state.active || readBoolean(window.sessionStorage, HOST_FULLSCREEN_KEY) === true) {
          setHostFullscreen(false);
        }
      } else if (!state.wasWatchPage) {
        setHostFullscreen(readBoolean(window.sessionStorage, HOST_FULLSCREEN_KEY) === true, false);
      } else if (pathname !== state.lastPathname && state.active) {
        armTransitionGrace();
      }
      state.wasWatchPage = watch;
      state.lastPathname = pathname;
      syncFrame();
    }

    document.addEventListener('DOMContentLoaded', syncRoute, { once: true });
    document.addEventListener('fullscreenchange', handleHostFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleHostFullscreenChange);
    document.addEventListener('keydown', (event) => {
      if (
        event.key === 'Escape' &&
        state.active &&
        (state.hostNativeFullscreen || !getDocumentFullscreenElement()) &&
        Date.now() >= state.ignoreFalseUntil
      ) {
        setHostFullscreen(false);
      }
    }, true);
    window.addEventListener('message', handleMessage);
    window.addEventListener('popstate', syncRoute);

    if (typeof chrome !== 'undefined' && chrome.runtime) {
      chrome.runtime.onMessage.addListener(handleWindowFullscreenMessage);
    }

    // AnimeX is an SPA, so the next episode can change the URL and iframe src
    // without re-running this content script.
    if (typeof MutationObserver === 'function' && (document.documentElement || document)) {
      const hostObserver = new MutationObserver(syncFrame);
      hostObserver.observe(document.documentElement || document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src']
      });
    }
    window.setInterval(syncRoute, 250);
    syncFrame();
    if (state.active) {
      sendWindowFullscreenCommand(true);
      void requestHostNativeFullscreen();
    }
  }
})();
