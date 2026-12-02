import { defineConfig } from 'vite';

const apiPort = Number(process.env.PORT || 8899);

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: false,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
