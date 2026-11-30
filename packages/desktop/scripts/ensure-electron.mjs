import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD) {
  process.exit(0);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, '..');
const electronDir = path.join(desktopDir, 'node_modules', 'electron');
const electronPkgPath = path.join(electronDir, 'package.json');

if (!fs.existsSync(electronPkgPath)) {
  process.exit(0);
}

const platform = process.env.npm_config_platform || process.platform;
const arch = process.env.npm_config_arch || process.arch;

function getPlatformPath(targetPlatform) {
  switch (targetPlatform) {
    case 'mas':
    case 'darwin':
      return 'Electron.app/Contents/MacOS/Electron';
    case 'freebsd':
    case 'openbsd':
    case 'linux':
      return 'electron';
    case 'win32':
      return 'electron.exe';
    default:
      throw new Error(`Unsupported Electron platform: ${targetPlatform}`);
  }
}

const platformPath = getPlatformPath(platform);
const distDir = process.env.ELECTRON_OVERRIDE_DIST_PATH || path.join(electronDir, 'dist');
const pathTxtFile = path.join(electronDir, 'path.txt');
const versionFile = path.join(distDir, 'version');
const electronPkg = JSON.parse(fs.readFileSync(electronPkgPath, 'utf-8'));

function isElectronReady() {
  try {
    const installedVersion = fs.readFileSync(versionFile, 'utf-8').trim().replace(/^v/, '');
    const recordedPath = fs.readFileSync(pathTxtFile, 'utf-8').trim();
    return (
      installedVersion === electronPkg.version &&
      recordedPath === platformPath &&
      fs.existsSync(path.join(distDir, platformPath))
    );
  } catch {
    return false;
  }
}

if (isElectronReady()) {
  process.exit(0);
}

console.log(
  `[ensure-electron] 检测到 Electron v${electronPkg.version} 二进制未完整解压，正在使用系统解压工具补齐...`,
);

const require = createRequire(path.join(electronDir, 'package.json'));
const { downloadArtifact } = require('@electron/get');
const checksums =
  process.env.electron_use_remote_checksums || process.env.npm_config_electron_use_remote_checksums
    ? undefined
    : require(path.join(electronDir, 'checksums.json'));

const zipPath = await downloadArtifact({
  version: electronPkg.version,
  artifactName: 'electron',
  force: process.env.force_no_cache === 'true',
  cacheRoot: process.env.electron_config_cache,
  checksums,
  platform,
  arch,
});

fs.mkdirSync(distDir, { recursive: true });

let extracted = false;
if (process.platform === 'win32') {
  const tarRes = spawnSync('tar', ['-xf', zipPath, '-C', distDir], { stdio: 'inherit' });
  if (tarRes.status === 0) {
    extracted = true;
  } else {
    const escapedZip = zipPath.replace(/'/g, "''");
    const escapedDist = distDir.replace(/'/g, "''");
    const psRes = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDist}' -Force`,
      ],
      { stdio: 'inherit' },
    );
    if (psRes.status === 0) {
      extracted = true;
    }
  }
} else {
  const unzipRes = spawnSync('unzip', ['-qo', zipPath, '-d', distDir], { stdio: 'inherit' });
  if (unzipRes.status === 0) {
    extracted = true;
  }
}

if (!extracted) {
  console.error(`[ensure-electron] 解压 Electron 压缩包失败: ${zipPath}`);
  process.exit(1);
}

const srcTypeDef = path.join(distDir, 'electron.d.ts');
const targetTypeDef = path.join(electronDir, 'electron.d.ts');
if (fs.existsSync(srcTypeDef)) {
  fs.renameSync(srcTypeDef, targetTypeDef);
}

fs.writeFileSync(pathTxtFile, platformPath, 'utf-8');

if (!isElectronReady()) {
  console.error('[ensure-electron] 解压完成但仍未检测到有效的 Electron 可执行文件');
  process.exit(1);
}

console.log(`[ensure-electron] Electron v${electronPkg.version} 已就绪`);
