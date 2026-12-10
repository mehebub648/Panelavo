import type { Metadata } from "next";
import { getPanelPublicDomain } from "@/server/sites/panel-self";

export function getPanelMetadata(): Metadata {
  const name = process.env.NEXT_PUBLIC_APP_NAME?.trim() || "Panelavo";
  const domain = getPanelPublicDomain();
  const origin = domain ? `https://${domain}` : "http://localhost:10443";
  const description = "Secure server and website management with Panelavo.";
  const image = {
    url: "/branding/social-preview.png?v=199",
    width: 1200,
    height: 630,
    alt: "Panelavo — Your servers. Your control.",
  };
  return {
    metadataBase: new URL(origin),
    applicationName: name,
    title: { default: name, template: `%s · ${name}` },
    description,
    manifest: "/site.webmanifest?v=199",
    icons: {
      icon: [
        { url: "/favicon.ico?v=199", sizes: "16x16 32x32 48x48", type: "image/x-icon" },
        { url: "/branding/favicon.svg?v=199", sizes: "any", type: "image/svg+xml" },
      ],
      apple: [{ url: "/branding/apple-touch-icon.png?v=199", sizes: "180x180", type: "image/png" }],
    },
    appleWebApp: { title: name, capable: true, statusBarStyle: "default" },
    openGraph: { type: "website", siteName: "Panelavo", title: "Panelavo", description, images: [image] },
    twitter: { card: "summary_large_image", title: "Panelavo", description, images: [image] },
    robots: { index: false, follow: false },
  };
}
