import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import extract from 'extract-zip';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { app } from 'electron';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getFfmpegDownloadConfig(platform, arch) {
  if (platform === 'win32') {
    return {
      archiveType: 'zip',
      files: [
        {
          url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip',
          archiveName: 'ffmpeg.zip',
        },
      ],
    };
  }
  if (platform === 'linux') {
    const linuxTarget = arch === 'arm64' ? 'linuxarm64' : 'linux64';
    return {
      archiveType: 'tar.xz',
      files: [
        {
          url: `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-${linuxTarget}-lgpl.tar.xz`,
          archiveName: 'ffmpeg.tar.xz',
        },
      ],
    };
  }
  if (platform === 'darwin') {
    return {
      archiveType: 'zip',
      files: [
        {
          target: 'ffmpeg',
          url: 'https://evermeet.cx/ffmpeg/getrelease/zip',
          archiveName: 'ffmpeg.zip',
        },
        {
          target: 'ffprobe',
          url: 'https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip',
          archiveName: 'ffprobe.zip',
        },
      ],
    };
  }
  return null;
}

function isNonEmptyFile(filePath, requireExecutable = true) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    // On Windows, skip zero-byte/WindowsApps execution alias stubs
    if (process.platform === 'win32' && filePath.toLowerCase().includes('\\microsoft\\windowsapps\\')) {
      return false;
    }
    if (requireExecutable && process.platform !== 'win32' && (stat.mode & 0o111) === 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function findFileRecursive(dir, filename, maxDepth = 5, currentDepth = 0, requireExecutable = true) {
  if (!dir || currentDepth > maxDepth || !fs.existsSync(dir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(fullPath, filename, maxDepth, currentDepth + 1, requireExecutable);
      if (found) return found;
    } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase() === filename.toLowerCase()) {
      if (isNonEmptyFile(fullPath, requireExecutable)) return fullPath;
    }
  }
  return null;
}

function getSystemSearchDirs() {
  const seen = new Set();
  const dirs = [];
  const addDir = (dirPath) => {
    if (!dirPath) return;
    const cleaned = dirPath.trim().replace(/^"(.*)"$/, '$1');
    if (!cleaned) return;
    const key = process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(cleaned);
    }
  };

  // 1. Existing system PATH directories
  const pathEnv = process.env.PATH || '';
  for (const entry of pathEnv.split(path.delimiter)) {
    addDir(entry);
  }

  // 2. Common OS install directories (useful when GUI apps don't inherit shell PATH)
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || '';
    const programData = process.env.ProgramData || 'C:\\ProgramData';
    const homeDir = os.homedir();

    addDir('C:\\ffmpeg\\bin');
    addDir('C:\\ffmpeg');
    addDir(path.join(programFiles, 'ffmpeg', 'bin'));
    addDir(path.join(programFilesX86, 'ffmpeg', 'bin'));
    if (localAppData) {
      addDir(path.join(localAppData, 'Microsoft', 'WinGet', 'Links'));
      addDir(path.join(localAppData, 'Programs', 'ffmpeg', 'bin'));

      // Check WinGet Packages subfolders matching *ffmpeg*
      const wingetPkgs = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
      try {
        if (fs.existsSync(wingetPkgs)) {
          for (const pkg of fs.readdirSync(wingetPkgs, { withFileTypes: true })) {
            if (pkg.isDirectory() && pkg.name.toLowerCase().includes('ffmpeg')) {
              const foundBin = findFileRecursive(path.join(wingetPkgs, pkg.name), 'ffmpeg.exe', 3);
              if (foundBin) addDir(path.dirname(foundBin));
            }
          }
        }
      } catch {
        // Ignore permission/read errors in WinGet Packages
      }
    }
    addDir(path.join(programData, 'chocolatey', 'bin'));
    addDir(path.join(homeDir, 'scoop', 'shims'));
    addDir(path.join(homeDir, 'scoop', 'apps', 'ffmpeg', 'current', 'bin'));
  } else if (process.platform === 'darwin') {
    addDir('/opt/homebrew/bin');
    addDir('/usr/local/bin');
    addDir('/opt/local/bin');
    addDir('/usr/bin');
    addDir(path.join(os.homedir(), '.local', 'bin'));
  } else {
    addDir('/usr/local/bin');
    addDir('/usr/bin');
    addDir('/bin');
    addDir('/snap/bin');
    addDir(path.join(os.homedir(), '.local', 'bin'));
    addDir('/var/lib/flatpak/exports/bin');
  }

  return dirs;
}

function findPairInDirs(dirs, exeName, probeName) {
  let firstFfmpeg = null;
  let firstFfprobe = null;

  for (const dir of dirs) {
    const ffmpegCandidate = path.join(dir, exeName);
    const ffprobeCandidate = path.join(dir, probeName);
    const hasFfmpeg = isNonEmptyFile(ffmpegCandidate);
    const hasFfprobe = isNonEmptyFile(ffprobeCandidate);

    // Prefer a matching ffmpeg + ffprobe pair in the exact same directory
    if (hasFfmpeg && hasFfprobe) {
      return { ffmpegPath: ffmpegCandidate, ffprobePath: ffprobeCandidate };
    }
    if (hasFfmpeg && !firstFfmpeg) firstFfmpeg = ffmpegCandidate;
    if (hasFfprobe && !firstFfprobe) firstFfprobe = ffprobeCandidate;
  }

  return { ffmpegPath: firstFfmpeg, ffprobePath: firstFfprobe };
}

function ensureExecutable(filePath) {
  if (process.platform !== 'win32' && fs.existsSync(filePath)) {
    fs.chmodSync(filePath, 0o755);
  }
}

function finalizeExtractedBinary(binDir, binaryName, targetPath, requireExecutable = false) {
  const foundPath = isNonEmptyFile(targetPath, requireExecutable)
    ? targetPath
    : findFileRecursive(binDir, binaryName, 5, 0, requireExecutable);
  if (!foundPath) return null;
  if (foundPath !== targetPath) {
    fs.copyFileSync(foundPath, targetPath);
  }
  ensureExecutable(targetPath);
  return isNonEmptyFile(targetPath) ? targetPath : null;
}

async function downloadFile(url, destPath, label, splashWindow) {
  const response = await axios({
    method: 'GET',
    url,
    responseType: 'stream',
  });

  const totalLength = Number(response.headers['content-length']) || 0;
  let downloaded = 0;

  const writer = fs.createWriteStream(destPath);

  return new Promise((resolve, reject) => {
    const cleanupAndReject = (err) => {
      try {
        writer.destroy();
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
      } catch {
        // Ignore cleanup errors
      }
      reject(err);
    };

    response.data.on('data', (chunk) => {
      downloaded += chunk.length;
      if (totalLength > 0) {
        const percent = Math.round((downloaded / totalLength) * 100);
        splashWindow?.webContents?.send('download-status', `Downloading ${label}... ${percent}%`);
      }
    });

    response.data.on('error', cleanupAndReject);
    writer.on('error', cleanupAndReject);
    writer.on('finish', resolve);

    response.data.pipe(writer);
  });
}

function cleanupSubdirectories(binDir) {
  const entries = fs.readdirSync(binDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      try {
        fs.rmSync(path.join(binDir, entry.name), { recursive: true, force: true });
      } catch (e) {
        console.warn('Cleanup warning:', e);
      }
    }
  }
}

export async function ensureDependencies(splashWindow) {
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const probeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  const binDir = path.join(app.getPath('userData'), 'bin');

  splashWindow?.webContents?.send('download-status', 'Checking PC for existing FFmpeg...');

  // 1. Check the user's PC first (system PATH + common install directories)
  const systemDirs = getSystemSearchDirs();
  const pcMatch = findPairInDirs(systemDirs, exeName, probeName);
  if (pcMatch.ffmpegPath && pcMatch.ffprobePath) {
    splashWindow?.webContents?.send('download-status', 'Existing FFmpeg found on PC.');
    return pcMatch;
  }

  // 2. Check ShapCut's persistent userData/bin cache (preserved across reinstalls/updates)
  const cachedFfmpeg = path.join(binDir, exeName);
  const cachedProbe = path.join(binDir, probeName);
  if (isNonEmptyFile(cachedFfmpeg) && isNonEmptyFile(cachedProbe)) {
    splashWindow?.webContents?.send('download-status', 'Cached FFmpeg verified.');
    return { ffmpegPath: cachedFfmpeg, ffprobePath: cachedProbe };
  }

  // Restore from an extracted subfolder in userData/bin if an earlier run left one
  if (fs.existsSync(binDir)) {
    try {
      finalizeExtractedBinary(binDir, exeName, cachedFfmpeg, false);
      finalizeExtractedBinary(binDir, probeName, cachedProbe, false);
    } catch (err) {
      console.warn('Failed to restore from subfolder:', err);
    }

    if (isNonEmptyFile(cachedFfmpeg) && isNonEmptyFile(cachedProbe)) {
      splashWindow?.webContents?.send('download-status', 'FFmpeg restored from cache.');
      return { ffmpegPath: cachedFfmpeg, ffprobePath: cachedProbe };
    }
  }

  // 3. Check local dev / custom bundled directories
  const localDirs = [
    path.join(__dirname, '..', 'build', 'backend'),
    path.resolve(__dirname, '..', '..', 'backend', 'bin'),
  ];
  if (app.isPackaged) {
    localDirs.push(path.join(process.resourcesPath, 'backend'));
    localDirs.push(path.dirname(process.execPath));
  }

  const localMatch = findPairInDirs(localDirs, exeName, probeName);
  if (localMatch.ffmpegPath && localMatch.ffprobePath) {
    splashWindow?.webContents?.send('download-status', 'Local FFmpeg verified.');
    return localMatch;
  }

  // Combine partial findings across tiers (e.g. ffmpeg on PATH + ffprobe in AppData)
  let resolvedFfmpeg = pcMatch.ffmpegPath || (isNonEmptyFile(cachedFfmpeg) ? cachedFfmpeg : null) || localMatch.ffmpegPath;
  let resolvedProbe = pcMatch.ffprobePath || (isNonEmptyFile(cachedProbe) ? cachedProbe : null) || localMatch.ffprobePath;

  if (resolvedFfmpeg && resolvedProbe) {
    splashWindow?.webContents?.send('download-status', 'Existing FFmpeg verified.');
    return { ffmpegPath: resolvedFfmpeg, ffprobePath: resolvedProbe };
  }

  // 4. Download only if FFmpeg or FFprobe was not found anywhere on the PC
  fs.mkdirSync(binDir, { recursive: true });
  splashWindow?.webContents?.send('download-status', 'FFmpeg not found on PC. Downloading (one-time setup)...');

  const downloadConfig = getFfmpegDownloadConfig(process.platform, process.arch);
  if (!downloadConfig) {
    throw new Error(`Platform ${process.platform} is not currently supported for auto-download.`);
  }

  try {
    for (const item of downloadConfig.files) {
      // On macOS, skip downloading whichever binary is already present on the PC/cache
      if (item.target === 'ffmpeg' && resolvedFfmpeg) continue;
      if (item.target === 'ffprobe' && resolvedProbe) continue;

      const archivePath = path.join(binDir, item.archiveName);
      const label = item.target ? item.target : 'FFmpeg';

      await downloadFile(item.url, archivePath, label, splashWindow);
      splashWindow?.webContents?.send('download-status', `Extracting ${label}...`);

      if (downloadConfig.archiveType === 'zip') {
        await extract(archivePath, { dir: binDir });
      } else if (downloadConfig.archiveType === 'tar.xz') {
        await execFileAsync('tar', ['-xf', archivePath, '-C', binDir]);
      }

      if (fs.existsSync(archivePath)) {
        fs.unlinkSync(archivePath);
      }

      if (!item.target || item.target === 'ffmpeg') {
        finalizeExtractedBinary(binDir, exeName, cachedFfmpeg, false);
      }
      if (!item.target || item.target === 'ffprobe') {
        finalizeExtractedBinary(binDir, probeName, cachedProbe, false);
      }

      cleanupSubdirectories(binDir);
    }

    resolvedFfmpeg = resolvedFfmpeg || (isNonEmptyFile(cachedFfmpeg) ? cachedFfmpeg : null);
    resolvedProbe = resolvedProbe || (isNonEmptyFile(cachedProbe) ? cachedProbe : null);

    if (!resolvedFfmpeg || !resolvedProbe) {
      throw new Error('FFmpeg binaries could not be verified after extraction.');
    }

    splashWindow?.webContents?.send('download-status', 'FFmpeg ready.');
    return { ffmpegPath: resolvedFfmpeg, ffprobePath: resolvedProbe };
  } catch (error) {
    splashWindow?.webContents?.send('download-error', `FFmpeg setup error: ${error.message}`);
    throw error;
  }
}
