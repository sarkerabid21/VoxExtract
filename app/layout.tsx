import type { Metadata, Viewport } from 'next';
import { Plus_Jakarta_Sans, DM_Sans, JetBrains_Mono } from 'next/font/google';
import './globals.css';

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['600', '700'],
  variable: '--font-display',
  display: 'swap',
});

const dmSans = DM_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-body',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500'],
  variable: '--font-mono',
  display: 'swap',
});

export const viewport: Viewport = {
  themeColor: '#0f172a',
  width: 'device-width',
  initialScale: 1,
};

export const metadata: Metadata = {
  title: 'VoxExtract — Multilingual Video A-to-Z Transcript Studio',
  description:
    'High-concurrency YouTube and Facebook video speech-to-text extractor supporting Bangla, English, and any global language with full A-to-Z verbatim transcription, bilingual translation, and installable PWA support.',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'VoxExtract',
  },
  icons: {
    icon: '/icon.svg',
    apple: '/apple-touch-icon.png',
  },
  openGraph: {
    title: 'VoxExtract — Multilingual Video A-to-Z Transcript Studio',
    description:
      'High-concurrency YouTube and Facebook video speech-to-text extractor supporting Bangla, English, and any global language with full A-to-Z verbatim transcription, bilingual translation, and installable PWA support.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'VoxExtract — Multilingual Video A-to-Z Transcript Studio',
    description:
      'High-concurrency YouTube and Facebook video speech-to-text extractor supporting Bangla, English, and any global language with full A-to-Z verbatim transcription, bilingual translation, and installable PWA support.',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${plusJakarta.variable} ${dmSans.variable} ${jetbrainsMono.variable}`}
    >
      <body
        suppressHydrationWarning
        className="min-h-screen bg-slate-50 text-slate-900 antialiased selection:bg-sky-500 selection:text-white"
      >
        {children}
      </body>
    </html>
  );
}
