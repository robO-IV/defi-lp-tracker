import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'node:path'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const cgKey = env.VITE_COINGECKO_API_KEY

  return {
    plugins: [vue()],
    build: {
      rollupOptions: {
        input: {
          main: resolve(__dirname, 'index.html'),
          history: resolve(__dirname, 'history.html'),
        },
      },
    },
    server: {
      proxy: {
        '/cg-api': {
          target: 'https://api.coingecko.com/api/v3',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/cg-api/, ''),
          configure: (proxy) => {
            // inject the API key server-side on every forwarded request
            proxy.on('proxyReq', (proxyReq) => {
              if (cgKey) proxyReq.setHeader('x-cg-demo-api-key', cgKey)
            })
          },
        },
        '/dexpaprika': {
          target: 'https://api.dexpaprika.com',
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/dexpaprika/, ''),
        },
        '/kingdom': {
          target: 'https://gateway.kingdomsubgraph.com',
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/kingdom/, ''),
        }
      },
    },
  }
})