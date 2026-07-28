const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const https = require('https');
const path = require('path');

const FFMPEG_DOWNLOAD_PAGE = 'https://ffmpeg.org/download.html';
const FFMPEG_DOWNLOAD_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';


function getLocalFfmpegRoot() {
  return path.join(app.getPath('userData'), 'ffmpeg');
}

function findFileSync(dir, fileName, depth = 5) {
  if (depth < 0 || !fs.existsSync(dir)) {
    return null;
  }

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase()) {
      return fullPath;
    }
    if (entry.isDirectory()) {
      const found = findFileSync(fullPath, fileName, depth - 1);
      if (found) {
        return found;
      }
    }
  }

  return null;
}

function resolveFfmpegCommand() {
  const explicit = process.env.DECKCHECK_FFMPEG_PATH;
  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }

  const localExe = findFileSync(getLocalFfmpegRoot(), 'ffmpeg.exe');
  if (localExe) {
    return localExe;
  }

  if (app.isPackaged) {
    const packagedExe = path.join(process.resourcesPath, 'ffmpeg.exe');
    if (fs.existsSync(packagedExe)) {
      return packagedExe;
    }
  }

  return 'ffmpeg';
}

function getBackendEnv() {
  const env = { ...process.env };
  const ffmpeg = resolveFfmpegCommand();
  if (ffmpeg !== 'ffmpeg') {
    env.DECKCHECK_FFMPEG_PATH = ffmpeg;
  }
  return env;
}

function hasFfmpeg() {
  return new Promise((resolve) => {
    const child = spawn(resolveFfmpegCommand(), ['-version'], {
      windowsHide: true,
      shell: false
    });

    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

function createInstallProgressWindow(parentWindow) {
  const progressWindow = new BrowserWindow({
    width: 460,
    height: 210,
    parent: parentWindow,
    modal: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    title: 'Installing FFmpeg',
    backgroundColor: '#111827',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const html = [
    '<!doctype html>',
    '<html><head><meta charset="utf-8">',
    '<style>',
    ':root { color-scheme: dark; }',
    'body { margin: 0; padding: 24px; background: #111827; color: #f8fafc; font-family: "Segoe UI", sans-serif; }',
    'h1 { margin: 0 0 10px; font-size: 18px; font-weight: 650; }',
    'p { margin: 0 0 18px; color: #cbd5e1; font-size: 13px; line-height: 1.45; }',
    '.bar { width: 100%; height: 14px; overflow: hidden; border-radius: 999px; background: #334155; }',
    '.fill { height: 100%; width: 0%; border-radius: inherit; background: #38bdf8; transition: width 160ms ease; }',
    '.meta { display: flex; justify-content: space-between; gap: 16px; margin-top: 10px; color: #94a3b8; font-size: 12px; }',
    '</style></head><body>',
    '<h1 id="title">Installing FFmpeg</h1>',
    '<p id="detail">Preparing download...</p>',
    '<div class="bar"><div id="fill" class="fill"></div></div>',
    '<div class="meta"><span id="phase">Starting</span><span id="percent">0%</span></div>',
    '<script>',
    'window.updateInstallProgress = function (state) {',
    'document.getElementById("title").textContent = state.title || "Installing FFmpeg";',
    'document.getElementById("detail").textContent = state.detail || "";',
    'document.getElementById("phase").textContent = state.phase || "";',
    'if (typeof state.percent === "number") {',
    'document.getElementById("fill").style.width = Math.max(0, Math.min(100, state.percent)) + "%";',
    'document.getElementById("percent").textContent = Math.round(state.percent) + "%";',
    '} else {',
    'document.getElementById("fill").style.width = "100%";',
    'document.getElementById("percent").textContent = "";',
    '}',
    '};',
    '</script></body></html>'
  ].join('');

  progressWindow.setMenu(null);
  progressWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  return progressWindow;
}

function updateInstallProgress(progressWindow, state) {
  if (!progressWindow || progressWindow.isDestroyed()) {
    return;
  }

  if (typeof state.percent === 'number') {
    progressWindow.setProgressBar(state.percent / 100);
  } else {
    progressWindow.setProgressBar(2);
  }

  progressWindow.webContents.executeJavaScript(
    'window.updateInstallProgress(' + JSON.stringify(state) + ')'
  ).catch(() => {});
}

function downloadFile(url, destination, onProgress, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        if (!response.headers.location || redirectCount > 5) {
          reject(new Error('FFmpeg download redirected too many times.'));
          return;
        }
        const nextUrl = new URL(response.headers.location, url).toString();
        downloadFile(nextUrl, destination, onProgress, redirectCount + 1).then(resolve, reject);
        return;
      }

      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error('FFmpeg download failed with HTTP ' + response.statusCode + '.'));
        return;
      }

      const totalBytes = Number(response.headers['content-length']) || 0;
      let receivedBytes = 0;
      const file = fs.createWriteStream(destination);

      response.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (totalBytes > 0 && onProgress) {
          onProgress({ receivedBytes, totalBytes, percent: (receivedBytes / totalBytes) * 100 });
        }
      });

      response.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', reject);
    });

    request.on('error', reject);
  });
}

async function expandArchive(zipPath, destination) {
  const scriptPath = path.join(app.getPath('userData'), 'expand-ffmpeg.ps1');
  const script = [
    'param(',
    '  [Parameter(Mandatory=$true)][string]$ZipPath,',
    '  [Parameter(Mandatory=$true)][string]$DestinationPath',
    ')',
    'Expand-Archive -LiteralPath $ZipPath -DestinationPath $DestinationPath -Force'
  ].join('\n');

  await fs.promises.writeFile(scriptPath, script, 'utf8');

  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      zipPath,
      destination
    ], {
      windowsHide: true,
      shell: false
    });

    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderr.trim() || 'Archive extraction failed with code ' + code + '.'));
      }
    });
  });
}

async function installFfmpeg(parentWindow) {
  const installRoot = getLocalFfmpegRoot();
  const cacheDir = path.join(app.getPath('userData'), 'downloads');
  const zipPath = path.join(cacheDir, 'ffmpeg-release-essentials.zip');
  const tempExtractRoot = path.join(cacheDir, 'ffmpeg-extract');
  const progressWindow = createInstallProgressWindow(parentWindow);

  try {
    await fs.promises.mkdir(cacheDir, { recursive: true });
    await fs.promises.rm(tempExtractRoot, { recursive: true, force: true });
    await fs.promises.mkdir(tempExtractRoot, { recursive: true });

    updateInstallProgress(progressWindow, {
      title: 'Installing FFmpeg',
      detail: 'Downloading the Windows essentials build from gyan.dev...',
      phase: 'Downloading',
      percent: 0
    });

    await downloadFile(FFMPEG_DOWNLOAD_URL, zipPath, ({ receivedBytes, totalBytes, percent }) => {
      updateInstallProgress(progressWindow, {
        title: 'Installing FFmpeg',
        detail: (receivedBytes / 1024 / 1024).toFixed(1) + ' MB of ' + (totalBytes / 1024 / 1024).toFixed(1) + ' MB downloaded',
        phase: 'Downloading',
        percent
      });
    });

    updateInstallProgress(progressWindow, {
      title: 'Installing FFmpeg',
      detail: 'Extracting FFmpeg locally. This can take a minute...',
      phase: 'Extracting',
      percent: null
    });

    await expandArchive(zipPath, tempExtractRoot);

    const ffmpeg = findFileSync(tempExtractRoot, 'ffmpeg.exe');
    if (!ffmpeg) {
      throw new Error('FFmpeg was downloaded, but ffmpeg.exe was not found in the archive.');
    }

    await fs.promises.rm(installRoot, { recursive: true, force: true });
    await fs.promises.mkdir(path.dirname(installRoot), { recursive: true });
    await fs.promises.rename(tempExtractRoot, installRoot);
    await fs.promises.rm(zipPath, { force: true });

    updateInstallProgress(progressWindow, {
      title: 'FFmpeg installed',
      detail: 'FFmpeg is ready for Re-encode WAVs.',
      phase: 'Complete',
      percent: 100
    });

    await new Promise((resolve) => setTimeout(resolve, 600));
    if (!progressWindow.isDestroyed()) {
      progressWindow.setProgressBar(-1);
      progressWindow.destroy();
    }

    return findFileSync(installRoot, 'ffmpeg.exe');
  } catch (error) {
    if (!progressWindow.isDestroyed()) {
      progressWindow.setProgressBar(-1);
      progressWindow.destroy();
    }
    throw error;
  }
}

async function promptForFfmpegIfMissing(parentWindow) {
  if (await hasFfmpeg()) {
    return;
  }

  const result = await dialog.showMessageBox(parentWindow, {
    type: 'warning',
    title: 'FFmpeg is required for re-encoding',
    message: 'FFmpeg was not found on this computer.',
    detail: 'DeckCheck can still scan your files, but the Re-encode WAVs feature needs FFmpeg to create compatible WAV copies. The local install downloads the Windows essentials build from gyan.dev, about 110 MB, into DeckCheck app data. Install it locally now?',
    buttons: ['Install locally', 'Open download page', 'Not now'],
    defaultId: 0,
    cancelId: 2,
    noLink: true
  });

  if (result.response === 0) {
    try {
      const ffmpeg = await installFfmpeg(parentWindow);
      await dialog.showMessageBox(parentWindow, {
        type: 'info',
        title: 'FFmpeg installed',
        message: 'FFmpeg is ready for Re-encode WAVs.',
        detail: ffmpeg,
        buttons: ['OK'],
        noLink: true
      });
    } catch (error) {
      await dialog.showMessageBox(parentWindow, {
        type: 'error',
        title: 'FFmpeg install failed',
        message: 'DeckCheck could not install FFmpeg automatically.',
        detail: error.message || String(error),
        buttons: ['OK'],
        noLink: true
      });
    }
  } else if (result.response === 1) {
    await shell.openExternal(FFMPEG_DOWNLOAD_PAGE);
  }
}

const DEVICE_NAMES = [
  'CDJ-3000X',
  'CDJ-3000',
  'CDJ-2000NXS2',
  'XDJ-1000MK2',
  'XDJ-700',
  'CDJ-2000NXS',
  'XDJ-1000'
];

function createWindow() {
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1200,
    minHeight: 760,
    backgroundColor: '#0b1020',
    title: 'DeckCheck',
    titleBarStyle: 'hidden', // or 'hiddenInset' on macOS
    frame: false,            // removes native frame entirely
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  win.loadFile(path.join(__dirname, 'index.html'));

  win.webContents.once('did-finish-load', () => {
    promptForFfmpegIfMissing(win).catch((error) => {
      console.error('FFmpeg check failed:', error);
    });
  });

  // Handle window controls
  ipcMain.on('minimize-window', () => {
    win.minimize();
  });

  ipcMain.on('close-window', () => {
    win.close();
  });

  // Optional: maximize/unmaximize
  ipcMain.on('maximize-window', () => {
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });
}

function resolveBackendCommand() {
  const explicit = process.env.BOOTHUNREADY_BACKEND_PATH;
  if (explicit && fs.existsSync(explicit)) {
    return { command: explicit, args: [] };
  }

  if (app.isPackaged) {
    const packagedExe = path.join(process.resourcesPath, 'deckcheck.exe');
    if (fs.existsSync(packagedExe)) {
      return { command: packagedExe, args: [] };
    }

    throw new Error(
      'Packaged backend not found. Rebuild with `npm run dist` after compiling the Rust release binary.'
    );
  }

  const debugExe = path.resolve(__dirname, '..', 'target', 'debug', 'deckcheck.exe');
  const debugUnix = path.resolve(__dirname, '..', 'target', 'debug', 'deckcheck');
  if (fs.existsSync(debugExe)) {
    return { command: debugExe, args: [] };
  }
  if (fs.existsSync(debugUnix)) {
    return { command: debugUnix, args: [] };
  }

  return { command: 'cargo', args: ['run', '--quiet', '--'] };
}

function runBackendScan(folderPath, deviceName) {
  return new Promise((resolve, reject) => {
    const backend = resolveBackendCommand();
    const args = backend.args.concat(['--path', folderPath]);
    if (deviceName) {
      args.push('--device', deviceName);
    }

    const child = spawn(backend.command, args, {
      cwd: path.resolve(__dirname, '..'),
      windowsHide: true,
      shell: false,
      env: getBackendEnv()
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Backend exited with code ${code}`));
        return;
      }

      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`Failed to parse backend JSON: ${error.message}\n${stdout}\n${stderr}`));
      }
    });
  });
}

function runBackendScanXml(xmlPath, deviceName) {
  return new Promise((resolve, reject) => {
    const backend = resolveBackendCommand();
    const args = backend.args.concat(['--xml', xmlPath]);
    if (deviceName) {
      args.push('--device', deviceName);
    }

    const child = spawn(backend.command, args, {
      cwd: path.resolve(__dirname, '..'),
      windowsHide: true,
      shell: false,
      env: getBackendEnv()
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Backend exited with code ${code}`));
        return;
      }

      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`Failed to parse backend JSON: ${error.message}\n${stdout}\n${stderr}`));
      }
    });
  });
}


ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory']
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  return result.filePaths[0];
});

ipcMain.handle('get-devices', async () => DEVICE_NAMES);

ipcMain.handle('run-scan', async (_event, folderPath, deviceName) => {
  return runBackendScan(folderPath, deviceName || null);
});

ipcMain.handle('select-xml', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'rekordbox XML', extensions: ['xml'] }]
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  return result.filePaths[0];
});

ipcMain.handle('run-xml-scan', async (_event, xmlPath, deviceName) => {
  return runBackendScanXml(xmlPath, deviceName || null);
});

ipcMain.handle('reencode-files', async (_event, filePaths) => {
  if (!(await hasFfmpeg())) {
    throw new Error('FFmpeg is required for Re-encode WAVs. Install FFmpeg, then try again.');
  }

  return new Promise((resolve, reject) => {
    const backend = resolveBackendCommand();
    const args = backend.args.concat(['--reencode', ...filePaths]);

    const child = spawn(backend.command, args, {
      cwd: path.resolve(__dirname, '..'),
      windowsHide: true,
      shell: false,
      env: getBackendEnv()
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Re-encode failed with code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`Failed to parse re-encode result: ${error.message}\n${stdout}\n${stderr}`));
      }
    });
  });
});


app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});