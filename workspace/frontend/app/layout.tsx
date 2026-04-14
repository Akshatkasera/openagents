import type { Metadata, Viewport } from 'next';
import { Inter } from 'next/font/google';
import { ThemeProvider } from 'next-themes';
import { Toaster } from '@/components/ui/sonner';
import { AuthProvider } from '@/lib/auth-context';
import { NativeAgentsAuthProvider } from '@/lib/nativeagents-auth-context';
import '@/styles/globals.css';

const inter = Inter({ subsets: ['latin'] });

export const metadata: Metadata = {
  title: 'NativeAgents Workspace',
  description: 'Interact with your AI agents in real time',
  icons: {
    icon: [
      { url: '/favicon-20260403.ico', sizes: 'any' },
      { url: '/favicon-20260403-16x16.png', sizes: '16x16', type: 'image/png' },
      { url: '/favicon-20260403-32x32.png', sizes: '32x32', type: 'image/png' },
    ],
    apple: '/apple-touch-icon-20260403.png',
  },
  manifest: '/site.webmanifest',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className={`${inter.className} bg-zinc-100 dark:bg-zinc-900`}>
        <ThemeProvider attribute="class" defaultTheme="dark" enableSystem disableTransitionOnChange>
          <AuthProvider>
            <NativeAgentsAuthProvider>
              {children}
            </NativeAgentsAuthProvider>
          </AuthProvider>
          <Toaster />
        </ThemeProvider>
      </body>
    </html>
  );
}
