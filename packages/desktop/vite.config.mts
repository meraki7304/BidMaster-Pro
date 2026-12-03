import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Electron 打包后以 file:// 加载，资源必须用相对路径（绝对 /assets 会解析到文件系统根）
  base: './',
  root: 'renderer',
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './renderer/src'),
    },
  },
  server: {
    port: 5173,
    host: '0.0.0.0',
    watch: {
      // Windows 下编辑器原子保存会产生加锁的 .tmp 临时文件，fs.watch 碰到会抛 EBUSY 致命错误
      ignored: ['**/*.tmp', '**/*.tmpdir/**', '**/*.tmp/**'],
    },
    proxy: {
      '/api': {
        target: process.env.BMP_API_PROXY_TARGET || 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, './dist'),
    emptyOutDir: true,
  },
});
