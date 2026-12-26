const fs = require('node:fs');
const path = require('node:path');

function supportsUpdates(app, resourcesPath, executable, env) {
  return app.isPackaged && process.platform === 'win32' &&
    !env.PORTABLE_EXECUTABLE_FILE &&
    !process.argv.some(argument => argument.startsWith('--user-data-dir')) &&
    fs.existsSync(path.join(resourcesPath, 'app-update.yml')) &&
    fs.existsSync(path.join(path.dirname(executable), 'Uninstall Lipi AI.exe'));
}

function createUpdateController(updater, publish) {
  let state = { status: 'idle' };
  let pending;
  const change = (status, details = {}) => {
    state = { status, ...details };
    publish(state);
  };

  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.on('update-available', ({ version }) => change('downloading', { version }));
  updater.on('update-not-available', () => change('current'));
  updater.on('update-downloaded', ({ version }) => change('ready', { version }));
  updater.on('error', error => {
    console.warn('[Updates]', error.message);
    if (state.status !== 'ready') change('error');
  });

  const check = () => {
    if (pending || state.status === 'ready' || state.status === 'downloading') return pending || Promise.resolve(state);
    change('checking');
    pending = Promise.resolve().then(() => updater.checkForUpdates()).then(result => {
      if (result?.downloadPromise) return result.downloadPromise;
      if (state.status === 'checking') change('current');
    }).catch(error => {
      console.warn('[Updates]', error.message);
      if (state.status !== 'ready') change('error');
    }).then(() => state).finally(() => { pending = null; });
    return pending;
  };

  setTimeout(check, 30_000).unref();
  setInterval(check, 6 * 60 * 60 * 1000).unref();
  return { check, status: () => state };
}

module.exports = { createUpdateController, supportsUpdates };
