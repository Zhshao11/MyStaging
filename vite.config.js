import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiPort = env.API_PORT || env.PORT || '3002'
  const dedupBaseUrl = env.DEDUP_API_BASE_URL || 'http://127.0.0.1:8000'

  return {
    plugins: [vue()],
    server: {
      allowedHosts: [
        'localhost',
        '127.0.0.1',
        ...(env.VITE_ALLOWED_HOSTS || '').split(',').map(value => value.trim()).filter(Boolean),
      ],
      proxy: {
        '/api': {
          target: `http://127.0.0.1:${apiPort}`,
          changeOrigin: true,
        },
        '/pipeline': {
          target: dedupBaseUrl,
          changeOrigin: true,
        },
      },
    },
  }
})
