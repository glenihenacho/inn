import './globals.css';

export const metadata = {
  title: 'Collect',
  description: 'Full-screen profiles, one person at a time. Collect the people you want to meet, free.',
  applicationName: 'Collect',
  robots: { index: true, follow: true },
  appleWebApp: { capable: true, title: 'Collect', statusBarStyle: 'black-translucent' },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0b0b0d',
  colorScheme: 'dark',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Inter+Tight:wght@600;700&display=swap"
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
