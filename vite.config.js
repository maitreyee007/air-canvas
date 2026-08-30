import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const isGitHubPages = env.GITHUB_PAGES === 'true'

  return {
    base: isGitHubPages ? '/air-canvas/' : '/',
    plugins: [react()],
  }
})
