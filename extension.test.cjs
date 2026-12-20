const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const script = readFileSync(join(__dirname, 'content.js'), 'utf8');

function player(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const video = Object.assign(new EventTarget(), {
    currentTime: 1417.1, duration: 1461.468, readyState: 2, isConnected: true,
    paused: false, seeking: false, ended: false, completions: 0,
    pause() { this.paused = true; },
    emit(type) { this.dispatchEvent(new Event(type)); }
  });
  video.addEventListener('ended', () => video.completions++);
  const window = Object.assign(new EventTarget(), {
    location: { hostname: 'plyr.animex.one' }, setTimeout, clearTimeout
  });
  const document = Object.assign(new EventTarget(), {
    querySelectorAll: selector => selector === 'video' ? [video] : []
  });
  vm.runInNewContext(script, {
    window, document, Event, MutationObserver: class { observe() {} }
  });
  return video;
}

test('23:37 stall signals completion once after three seconds', t => {
  const video = player(t);
  video.emit('waiting');
  t.mock.timers.tick(2999);
  video.emit('waiting');
  assert.equal(video.completions, 0);
  t.mock.timers.tick(1);
  assert.equal(video.paused, true);
  t.mock.timers.tick(3000);
  assert.equal(video.completions, 1);
});

test('network stalls and earlier buffering leave playback alone', t => {
  const video = player(t);
  video.emit('stalled');
  t.mock.timers.tick(3000);
  video.currentTime = 1400;
  video.emit('waiting');
  t.mock.timers.tick(3000);
  assert.equal(video.completions, 0);
});

test('player events cancel a pending completion', t => {
  const video = player(t);
  for (const event of ['playing', 'pause', 'seeking', 'emptied', 'loadstart']) {
    video.emit('waiting');
    video.emit(event);
    t.mock.timers.tick(3000);
    assert.equal(video.completions, 0, event);
  }
});

test('rechecks progress, buffer and player attachment before completion', t => {
  const video = player(t);
  for (const change of [{ currentTime: 1418 }, { readyState: 3 }, { isConnected: false }]) {
    video.readyState = 2;
    video.emit('waiting');
    Object.assign(video, change);
    t.mock.timers.tick(3000);
    assert.equal(video.completions, 0);
  }
});

function createStorage() {
  const store = new Map();
  return {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => { store.set(key, String(value)); }
  };
}

function zenPlayer(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const posted = [];
  const video = Object.assign(new EventTarget(), {
    currentTime: 1417.1, duration: 1461.468, readyState: 2, isConnected: true,
    paused: false, seeking: false, ended: false, volume: 1,
    pause() { this.paused = true; },
    emit(type) { this.dispatchEvent(new Event(type)); }
  });
  let fsTargetRequests = 0;
  const artPlayer = {
    requestFullscreen() {
      fsTargetRequests++;
      document.fullscreenElement = artPlayer;
      return Promise.resolve();
    }
  };
  const sessionStorage = createStorage();
  if (options.initialFullscreen) {
    sessionStorage.setItem('animex-qol-player-fullscreen-v1', '1');
  }
  const parent = {
    postMessage(data, origin) { posted.push({ data, origin }); }
  };
  const window = Object.assign(new EventTarget(), {
    location: { hostname: 'flixcloud.cc', ancestorOrigins: ['https://animex.one'] },
    parent,
    localStorage: createStorage(),
    sessionStorage,
    setTimeout,
    clearTimeout
  });
  const document = Object.assign(new EventTarget(), {
    referrer: 'https://animex.one/',
    fullscreenElement: null,
    querySelector: selector => {
      if (selector === '.art-video-player') return artPlayer;
      if (selector === 'video') return video;
      return null;
    },
    querySelectorAll: selector => selector === 'video' ? [video] : []
  });
  vm.runInNewContext(script, {
    window,
    document,
    Event,
    Element: class {},
    performance: { now: () => 0 },
    MutationObserver: class { observe() {} }
  });
  return { video, posted, document, getFsRequests: () => fsTargetRequests };
}

test('Zen player posts ended event once to AnimeX when video ends', t => {
  const { video, posted } = zenPlayer(t);
  video.emit('ended');
  video.emit('ended');

  const animexEnded = posted.filter(m => m.data && m.data.event === 'ended');
  const qolEnded = posted.filter(m => m.data && m.data.source === 'animex-qol' && m.data.type === 'ended');
  assert.equal(animexEnded.length, 1);
  assert.equal(animexEnded[0].origin, 'https://animex.one');
  assert.equal(qolEnded.length, 1);

  // Replaying resets the guard so a subsequent completion notifies again.
  video.emit('playing');
  video.emit('ended');
  assert.equal(posted.filter(m => m.data && m.data.event === 'ended').length, 2);
});

test('Zen player end-of-episode stall triggers ended postMessage to AnimeX', t => {
  const { video, posted } = zenPlayer(t);
  video.emit('waiting');
  t.mock.timers.tick(3000);

  assert.equal(video.paused, true);
  assert.equal(posted.filter(m => m.data && m.data.event === 'ended').length, 1);
});

test('Zen player restores native fullscreen onto ArtPlayer container', t => {
  const { getFsRequests } = zenPlayer(t, { initialFullscreen: true });
  t.mock.timers.tick(0);
  assert.equal(getFsRequests(), 1);
});

function hostPage(t, initialSrc) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const attrs = new Set();
  const runtimeCommands = [];
  const runtimeListeners = [];
  const frameMessages = [];
  let currentFrame = null;

  function makeFrame(src) {
    const frame = Object.assign(new EventTarget(), {
      src,
      contentWindow: {
        postMessage(data, origin) { frameMessages.push({ src: frame.src, data, origin }); }
      }
    });
    return frame;
  }

  currentFrame = initialSrc ? makeFrame(initialSrc) : null;

  const region = {
    querySelectorAll: selector => selector === 'iframe' && currentFrame ? [currentFrame] : [],
    requestFullscreen: () => Promise.reject(new Error('no gesture'))
  };

  const window = Object.assign(new EventTarget(), {
    location: {
      hostname: 'animex.one',
      pathname: '/watch/seitokai-yakuindomo-ova-10119-episode-1',
      href: 'https://animex.one/watch/seitokai-yakuindomo-ova-10119-episode-1'
    },
    localStorage: createStorage(),
    sessionStorage: createStorage(),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  window.top = window;

  const document = Object.assign(new EventTarget(), {
    documentElement: {
      toggleAttribute(name, force) {
        if (force) attrs.add(name);
        else attrs.delete(name);
      }
    },
    querySelector: selector => selector === '#watch-player-region' ? region : null,
    querySelectorAll: selector => selector === 'iframe' && currentFrame ? [currentFrame] : []
  });

  const chrome = {
    runtime: {
      sendMessage(message, cb) {
        runtimeCommands.push(message);
        if (cb) cb({ active: message.active });
      },
      onMessage: {
        addListener(fn) { runtimeListeners.push(fn); }
      }
    }
  };

  class FakeMessageEvent extends Event {
    constructor(type, init = {}) {
      super(type);
      this.data = init.data;
      this.origin = init.origin;
      this.source = init.source;
    }
  }

  vm.runInNewContext(script, {
    window,
    document,
    chrome,
    URL,
    Event,
    MessageEvent: FakeMessageEvent,
    MutationObserver: class { observe() {} }
  });

  return {
    window,
    attrs,
    runtimeCommands,
    frameMessages,
    getFrame: () => currentFrame,
    setFrame(src) {
      currentFrame = src ? makeFrame(src) : null;
      return currentFrame;
    },
    sendFromFrame(data, origin = 'https://flixcloud.cc') {
      window.dispatchEvent(new FakeMessageEvent('message', {
        data,
        origin,
        source: currentFrame.contentWindow
      }));
    },
    sendFromBackground(message) {
      for (const fn of runtimeListeners) fn(message);
    }
  };
}

test('Host page keeps fullscreen active across Zen episode transition', t => {
  const host = hostPage(t, 'https://flixcloud.cc/e/ep1?v=1&autoPlay=true');

  // Enter fullscreen from Zen iframe.
  host.sendFromFrame({ source: 'animex-qol', version: 1, type: 'fullscreen', active: true });
  assert.equal(host.attrs.has('data-animex-qol-fullscreen'), true);
  assert.equal(host.runtimeCommands.at(-1).active, true);

  // Episode 1 ends; AnimeX unmounts the iframe temporarily while loading ep2.
  host.sendFromFrame({ source: 'animex-qol', version: 1, type: 'ended' });
  host.setFrame(null);
  t.mock.timers.tick(250);

  // Chrome exits DOM fullscreen and background notifies window-fullscreen-state: false.
  host.sendFromBackground({ source: 'animex-qol', type: 'window-fullscreen-state', active: false });

  // Host must stay fullscreen and re-request browser window fullscreen.
  assert.equal(host.attrs.has('data-animex-qol-fullscreen'), true);
  assert.equal(host.runtimeCommands.filter(c => c.active === true).length, 2);

  // Episode 2 iframe mounts and receives restore with fullscreen: true.
  host.setFrame('https://flixcloud.cc/e/ep2?v=1&autoPlay=true');
  t.mock.timers.tick(250);

  const restoreEp2 = host.frameMessages.find(
    m => m.src.includes('/e/ep2') && m.data.type === 'restore' && m.data.fullscreen === true
  );
  assert.ok(restoreEp2, 'expected restore message with fullscreen=true for episode 2');
  assert.equal(restoreEp2.origin, 'https://flixcloud.cc');
});

test('Host page bridges playerStatus Ended fallback once without duplicating ended', t => {
  const host = hostPage(t, 'https://other-zen-host.example/e/ep1');
  const relayed = [];
  host.window.addEventListener('message', event => {
    if (event.data && event.data.event === 'ended') relayed.push(event);
  });

  // FlixCloud sends playerStatus: "Ended" twice without event: "ended".
  host.sendFromFrame({ playerStatus: 'Ended' }, 'https://other-zen-host.example');
  host.sendFromFrame({ playerStatus: 'Ended' }, 'https://other-zen-host.example');
  t.mock.timers.tick(200);

  assert.equal(relayed.length, 1);
  assert.equal(relayed[0].origin, 'https://other-zen-host.example');
  assert.equal(relayed[0].source, host.getFrame().contentWindow);
});

test('Host page does not double-relay when Zen iframe already sends event ended', t => {
  const host = hostPage(t, 'https://flixcloud.cc/e/ep1');
  const relayed = [];
  host.window.addEventListener('message', event => {
    if (event.data && event.data.event === 'ended') relayed.push(event);
  });

  host.sendFromFrame({ playerStatus: 'Ended' }, 'https://flixcloud.cc');
  host.sendFromFrame({ event: 'ended' }, 'https://flixcloud.cc');
  t.mock.timers.tick(200);

  assert.equal(relayed.length, 1);
});
