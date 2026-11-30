import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(testsDir, '..');
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

const testFiles = fs
  .readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => path.join(testsDir, name));

if (testFiles.length === 0) {
  console.error('未找到任何 *.test.ts 测试文件');
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidmaster-desktop-tests-'));

try {
  await esbuild.build({
    entryPoints: testFiles,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node26',
    outdir: tmpDir,
    outbase: testsDir,
    outExtension: { '.js': '.cjs' },
    alias: {
      '@': path.join(desktopDir, 'renderer', 'src'),
    },
  });

  const compiledTests = testFiles.map((file) =>
    path.join(tmpDir, path.relative(testsDir, file)).replace(/\.ts$/, '.cjs'),
  );

  const run = spawnSync(process.execPath, ['--test', ...compiledTests], {
    cwd: desktopDir,
    stdio: 'inherit',
  });

  process.exit(run.status ?? 1);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
