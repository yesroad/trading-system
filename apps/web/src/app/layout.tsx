import { Space_Grotesk, IBM_Plex_Mono } from 'next/font/google';
import QueryProvider from '@/provider/queryProvider';
import './globals.css';

const headingFont = Space_Grotesk({
  subsets: ['latin'],
  variable: '--font-heading',
  display: 'swap',
});

const monoFont = IBM_Plex_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-mono-accent',
  display: 'swap',
});

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body className={`${headingFont.variable} ${monoFont.variable}`}>
        <QueryProvider>{children}</QueryProvider>
      </body>
    </html>
  );
}
