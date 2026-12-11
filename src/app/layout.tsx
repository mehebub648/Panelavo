import { Suspense } from "react";
import type { Viewport } from "next";
import { connection } from "next/server";
import { Toaster } from "sonner";
import { NavigationLoading } from "@/components/layout/navigation-loading";
import { getPanelMetadata } from "@/server/branding";
import "./globals.css";

export async function generateMetadata() {
  await connection();
  return getPanelMetadata();
}

export const viewport: Viewport = { themeColor: "#17689f" };

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <Suspense fallback={null}>
          <NavigationLoading />
        </Suspense>
        {children}
        <Toaster position="bottom-right" richColors closeButton />
      </body>
    </html>
  );
}
