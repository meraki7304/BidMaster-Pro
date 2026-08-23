import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  root: 'renderer',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './renderer/src'),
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
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: path.resolve(__dirname, './dist'),
    emptyOutDir: true,
  },
});
