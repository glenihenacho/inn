/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  serverExternalPackages: ['pg'],
  // The parent company's address only receives Stripe's events. Anything else goes to the app itself.
  async redirects() {
    const has = [{ type: 'host', value: 'pay.closedcaptions.vip' }];
    const to = { has, destination: 'https://www.innuendo.cc', permanent: false };
    return [{ source: '/', ...to }, { source: '/:path((?!webhook$).+)', ...to }];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(self "https://js.stripe.com")' },
        ],
      },
    ];
  },
};

export default nextConfig;
