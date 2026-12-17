import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  // Base para URLs absolutas de og:image (en Vercel, el dominio de producción).
  metadataBase: new URL(
    process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "http://localhost:3000",
  ),
  title: { default: "PWA: Tablero de Agentes de Compra", template: "%s · PWA Compras" },
  description: "Gestión de Compra mediante Agentes con IA",
  openGraph: {
    title: "PWA: Tablero de Agentes de Compra",
    description: "Gestión de Compra mediante Agentes con IA",
    locale: "es_AR",
    type: "website",
    images: [{ url: "/pwa-og.jpg", width: 500, height: 500, alt: "PWA · Tus aliados en Compras" }],
  },
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="es-AR" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="min-h-full bg-slate-100 text-slate-900">{children}</body>
    </html>
  );
}
