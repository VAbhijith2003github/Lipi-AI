const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { createUpdateController } = require('../electron/updates');

test('downloads one stable update and leaves installation for normal quit', async () => {
  const updater = new EventEmitter();
  const states = [];
  let checks = 0;
  let finish;
  updater.checkForUpdates = async () => {
    checks++;
    updater.emit('update-available', { version: '1.0.3' });
    const downloadPromise = new Promise(resolve => { finish = resolve; });
    return { downloadPromise };
  };
  const controller = createUpdateController(updater, state => states.push(state.status));
  const result = controller.check();
  await Promise.resolve();
  assert.equal(controller.check(), result);
  updater.emit('update-downloaded', { version: '1.0.3' });
  finish();
  assert.deepEqual(await result, { status: 'ready', version: '1.0.3' });
  await controller.check();
  assert.deepEqual(states, ['checking', 'downloading', 'ready']);
  assert.equal(checks, 1);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(updater.allowDowngrade, false);
  assert.equal(updater.allowPrerelease, false);
});

test('a failed check can be retried without restarting the app', async () => {
  const updater = new EventEmitter();
  updater.checkForUpdates = () => Promise.reject(new Error('test network failure'));
  const controller = createUpdateController(updater, () => {});
  assert.equal((await controller.check()).status, 'error');
  updater.checkForUpdates = () => Promise.resolve({});
  assert.equal((await controller.check()).status, 'current');
});

test('an upgraded installation starts the bundled backend even if its legacy backend remains', () => {
  const resourcesPath = path.join('Lipi AI', 'resources');
  const legacy = path.join(resourcesPath, 'lipi-backend', 'lipi-backend.exe');
  const current = path.join(resourcesPath, 'backend', 'lipi-backend', 'lipi-backend.exe');
  const binaries = new Set([legacy, current]);
  const spawned = [];
  const replacements = {
    electron: { app: { isPackaged: true, on() {}, whenReady: () => ({ then() {} }) }, ipcMain: { handle() {} } },
    './updates': {},
    fs: { existsSync: candidate => binaries.has(candidate) },
    child_process: { spawn: candidate => { spawned.push(candidate); return new EventEmitter(); } },
  };
  const script = fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8');
  vm.runInNewContext(`${script}\nstartBackend();`, {
    require: name => replacements[name] || require(name), console, process: { resourcesPath, env: {} },
  });
  assert.deepEqual(spawned, [current]);
});
