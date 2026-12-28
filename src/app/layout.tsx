import type { Metadata } from 'next';
import { Geist, Geist_Mono } from 'next/font/google';
import type { ReactNode } from 'react';
import './globals.css';

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
});

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
});

export const metadata: Metadata = {
  title: 'EVAL.STUDIO — Monochrome Precision Workbench',
  description:
    'Human-in-the-loop Data & Eval Studio with deterministic checks, structured rubric judging, fail-closed escalation, and immutable audit telemetry.',
};

interface RootLayoutProps {
  children: ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`}>
      <body className="min-h-screen bg-void text-text-primary font-sans antialiased selection:bg-text-peak selection:text-void">
        {children}
      </body>
    </html>
  );
}
