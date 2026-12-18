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
