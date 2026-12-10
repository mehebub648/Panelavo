import {
  Activity,
  BadgeInfo,
  Bot,
  Cloud,
  Globe2,
  Info,
  ScrollText,
  Settings,
  Shield,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { FleetSection } from "@/lib/fleet-navigation";
import type { PanelRole } from "@/types/cloudpanel";

type Audience = "everyone" | "elevated" | "super-admin";

export type NavItem = {
  /** Also the `?tab=` section on a connected server's pages. */
  key: FleetSection;
  href: string;
  label: string;
  title: string;
  description?: string;
  icon: LucideIcon;
  audience: Audience;
};

export type NavGroup = { label?: string; items: NavItem[] };
export type PageMeta = { title: string; description?: string };

const websites: NavItem = {
  key: "websites",
  href: "/sites",
  label: "Websites",
  title: "Websites",
  description: "Manage your server websites",
  icon: Globe2,
  audience: "everyone",
};

/** Sidebar navigation, grouped by what the pages are about. */
export const navigation: NavGroup[] = [
  {
    items: [
      websites,
      {
        key: "domains",
        href: "/domains",
        label: "Cloudflare DNS",
        title: "Cloudflare DNS",
        description: "Connect Cloudflare and manage your domains' records",
        icon: Cloud,
        audience: "everyone",
      },
      {
        key: "ai-access",
        href: "/ai-access",
        label: "AI access",
        title: "AI access",
        description: "Connect an assistant to the websites you can access",
        icon: Bot,
        audience: "everyone",
      },
    ],
  },
  {
    label: "Server",
    items: [
      {
        key: "resources",
        href: "/resources",
        label: "Resources",
        title: "Server resources",
        description: "CPU, memory, disk and per-website usage",
        icon: Activity,
        audience: "elevated",
      },
      {
        key: "information",
        href: "/information",
        label: "Information",
        title: "Server information",
        description: "Network, hardware, operating system and installed software",
        icon: Info,
        audience: "elevated",
      },
      {
        key: "vpn",
        href: "/vpn",
        label: "VPN",
        title: "WireGuard VPN",
        description: "Private, full-tunnel internet access from this server",
        icon: Shield,
        audience: "super-admin",
      },
    ],
  },
  {
    label: "Administration",
    items: [
      {
        key: "users",
        href: "/users",
        label: "Users",
        title: "User management",
        description: "Accounts, roles and website access",
        icon: Users,
        audience: "super-admin",
      },
      {
        key: "audit",
        href: "/audit",
        label: "Audit",
        title: "Audit trail",
        description: "Who changed what on this panel",
        icon: ScrollText,
        audience: "super-admin",
      },
      {
        key: "settings",
        href: "/settings",
        label: "Settings",
        title: "Panel settings",
        description: "Updates, security, notifications and panel address",
        icon: Settings,
        audience: "super-admin",
      },
    ],
  },
];

/** Shown below the main navigation for every user. */
export const aboutItem: NavItem = {
  key: "about",
  href: "/about",
  label: "About",
  title: "About panelavo",
  description: "Product details and project notices",
  icon: BadgeInfo,
  audience: "everyone",
};

function canSee(role: PanelRole | undefined, audience: Audience) {
  if (audience === "everyone") return true;
  if (audience === "elevated")
    return role === "super-admin" || role === "manager";
  return role === "super-admin";
}

/** The navigation groups this role may see; empty groups are dropped. */
export function visibleNavigation(role: PanelRole | undefined): NavGroup[] {
  return navigation
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => canSee(role, item.audience)),
    }))
    .filter((group) => group.items.length > 0);
}

const allItems = [...navigation.flatMap((group) => group.items), aboutItem];

const otherPages: { path: string; meta: PageMeta }[] = [
  { path: "/profile", meta: { title: "My profile" } },
  { path: "/switch-server", meta: { title: "Switch server" } },
  { path: "/fleet", meta: { title: "Fleet" } },
];

/**
 * Header title and description for a panel path. Connected-server pages
 * (`/servers/<id>...`) use the same titles as the local ones; their root
 * page picks its section from the `?tab=` value.
 */
export function pageMeta(pathname: string, tab?: FleetSection): PageMeta {
  const remote = pathname.match(/^\/servers\/[^/]+/);
  const path = remote ? pathname.slice(remote[0].length) || "/" : pathname;
  if (/^\/sites\/new\/?$/.test(path)) return { title: "Add website" };
  if (/^\/sites\/[^/]+/.test(path))
    return {
      title: "Website workspace",
      description: "Configure and maintain your website",
    };
  if (remote && path === "/" && tab) {
    const item = allItems.find((candidate) => candidate.key === tab);
    return item
      ? { title: item.title, description: item.description }
      : { title: tab[0].toUpperCase() + tab.slice(1) };
  }
  const item = allItems.find(
    (candidate) =>
      path === candidate.href || path.startsWith(`${candidate.href}/`),
  );
  if (item) return { title: item.title, description: item.description };
  const other = otherPages.find(
    (page) => path === page.path || path.startsWith(`${page.path}/`),
  );
  return (
    other?.meta ?? { title: websites.title, description: websites.description }
  );
}
