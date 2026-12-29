// The daemon the dev server proxies to; `MPF_API_URL` points it at one on another port.
const apiTarget = (process.env.MPF_API_URL ?? 'http://127.0.0.1:4310').replace(/\/+$/, '')

export default defineNuxtConfig({
  compatibilityDate: '2026-09-01',
  ssr: false,
  modules: ['@pinia/nuxt'],
  devtools: { enabled: false },
  devServer: { port: 4311 },
  css: ['~/assets/main.css', '~/assets/board.css', '~/assets/review.css'],
  runtimeConfig: {
    public: {
      apiBase: '/api/v1',
    },
  },
  nitro: {
    devProxy: {
      // Preserve the browser's Host header so same-origin CSRF checks on the API match Origin.
      '/api': { target: `${apiTarget}/api`, changeOrigin: false },
    },
  },
  app: {
    head: {
      title: 'multiplat-factory',
      htmlAttrs: { lang: 'en' },
      meta: [
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        { name: 'color-scheme', content: 'light dark' },
        { name: 'theme-color', content: '#eef0f3' },
      ],
      link: [
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=B612:ital,wght@0,400;0,700;1,400&family=B612+Mono:wght@400;700&family=Big+Shoulders+Display:wght@500;600;700&family=Familjen+Grotesk:wght@400;500;600;700&display=swap',
        },
      ],
    },
  },
})
