const withPWA = require("@ducanh2912/next-pwa").default({
  dest: "public",
  register: false,
  skipWaiting: true,
  disable: process.env.NODE_ENV === "development",
  fallbacks: {
    document: "/offline", // Serve our artistic offline page when a route is not cached
  },
  publicExcludes: [
    "!noprecache/**/*",
    "!assets/mascot/**/*",
    "!images/id-*",
    "!founders/**/*",
    "!college/**/*",
  ],
  workboxOptions: {
    disableDevLogs: true,
    exclude: [
      /\/assets\/mascot\//,
      /\/images\/id-/,
      /\/founders\//,
      /\/college\//,
      /\.map$/,
    ],
  },
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  skipTrailingSlashRedirect: true,
  compiler: {
    removeConsole: process.env.NODE_ENV === "production" ? { exclude: ["error"] } : false,
  },
  experimental: {
    optimizePackageImports: [
      'lucide-react',
      '@tabler/icons-react',
      'react-icons',
      'date-fns',
      'recharts',
      'framer-motion',
      'lodash',
    ],
  },
  images: {
    unoptimized: true,
    formats: ['image/avif', 'image/webp'],
    remotePatterns: [
      { protocol: "https", hostname: "files.edgestore.dev", pathname: "/**" },
      { protocol: "https", hostname: "*.esfiles.dev", pathname: "/**" },
      { protocol: "https", hostname: "**.esfiles.dev", pathname: "/**" },
      { protocol: "https", hostname: "p-*.esfiles.dev", pathname: "/**" },
      { protocol: "https", hostname: "p-ddj8hqro2s49n4.esfiles.dev", pathname: "/**" },
      { protocol: "https", hostname: "lh3.googleusercontent.com", pathname: "/**" },
      { protocol: "https", hostname: "avatars.githubusercontent.com", pathname: "/**" },
      { protocol: "https", hostname: "images.unsplash.com", pathname: "/**" },
      { protocol: "https", hostname: "plus.unsplash.com", pathname: "/**" },
    ],
  },
  transpilePackages: ['geist'],
  cacheLife: {
    layout: {
      stale: 3600, // 1 hour
      revalidate: 60, // 1 minute
      expire: 86400, // 1 day
    },
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains; preload' },
          { key: 'X-XSS-Protection', value: '1; mode=block' },
          {
            key: 'Content-Security-Policy',
            value: "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https://clerk.com https://*.clerk.com https://js.stripe.com https://cdn.jsdelivr.net https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' blob: data: https:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' https: wss:; frame-src 'self' https://js.stripe.com https://challenges.cloudflare.com;"
          }
        ],
      },
    ];
  },
};

module.exports = withPWA(nextConfig);

// Sentry configuration (direct browser reporting; tunnelRoute removed to save Vercel Serverless CPU)
const { withSentryConfig } = require("@sentry/nextjs/config");

const sentryOptions = {
  org: "dan-richie",
  project: "javascript-nextjs",

  sourcemaps: {
    disable: true,
  },

  silent: !process.env.CI,
  widenClientFileUpload: true,

  webpack: {
    automaticVercelMonitors: false,
    treeshake: {
      removeDebugLogging: true,
    },
  },

  dryRun: true,
};

const hasSentryToken = !!process.env.SENTRY_AUTH_TOKEN;

module.exports = hasSentryToken
  ? withSentryConfig(module.exports, sentryOptions)
  : module.exports;
