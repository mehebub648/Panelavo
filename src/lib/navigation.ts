import {
  Activity,
  BadgeInfo,
  Bot,
  Cloud,
  Globe2,
  Info,
  LayoutDashboard,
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
  icon: LucideIcon;
  audience: Audience;
};

export type NavGroup = { label?: string; items: NavItem[] };

/** One step of the header trail. Crumbs with an `item` link back to it. */
export type Crumb = { label: string; item?: NavItem };

const websites: NavItem = {
  key: "websites",
  href: "/sites",
  label: "Websites",
  icon: Globe2,
  audience: "everyone",
};

const dashboard: NavItem = {
  // A connected server's matching page is its Overview tab.
  key: "overview",
  href: "/dashboard",
  label: "Dashboard",
  icon: LayoutDashboard,
  audience: "everyone",
};

/** Sidebar navigation, grouped by what the pages are about. */
export const navigation: NavGroup[] = [
  {
    items: [
      dashboard,
      websites,
      {
        key: "domains",
        href: "/domains",
        label: "Cloudflare DNS",
        icon: Cloud,
        audience: "everyone",
      },
      {
        key: "ai-access",
        href: "/ai-access",
        label: "AI access",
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
        icon: Activity,
        audience: "elevated",
      },
      {
        key: "information",
        href: "/information",
        label: "Information",
        icon: Info,
        audience: "elevated",
      },
      {
        key: "vpn",
        href: "/vpn",
        label: "VPN",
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
        icon: Users,
        audience: "super-admin",
      },
      {
        key: "audit",
        href: "/audit",
        label: "Audit",
        icon: ScrollText,
        audience: "super-admin",
      },
      {
        key: "settings",
        href: "/settings",
        label: "Settings",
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

const otherPages = [
  { path: "/profile", label: "My profile" },
  { path: "/switch-server", label: "Switch server" },
  { path: "/fleet", label: "Fleet" },
];

const under = (path: string, href: string) =>
  path === href || path.startsWith(`${href}/`);

function trailTo(item: NavItem): Crumb[] {
  const group = navigation.find((candidate) =>
    candidate.items.includes(item),
  )?.label;
  return group
    ? [{ label: group }, { label: item.label }]
    : [{ label: item.label }];
}

/**
 * The header trail for a panel path: the sidebar group, then the page. Pages
 * below Websites link back to it. A website workspace stops there because its
 * own header names the website: the path holds only the system domain, not
 * the custom domain people know the site by. Connected-server pages
 * (`/servers/<id>...`) share the local trails; their root page picks its
 * section from the `?tab=` value.
 */
export function breadcrumbs(pathname: string, tab?: FleetSection): Crumb[] {
  const remote = pathname.match(/^\/servers\/[^/]+/);
  const path = remote ? pathname.slice(remote[0].length) || "/" : pathname;
  if (/^\/sites\/new\/?$/.test(path))
    return [
      { label: websites.label, item: websites },
      { label: "Add website" },
    ];
  if (/^\/sites\/[^/]+/.test(path))
    return [{ label: websites.label, item: websites }];
  if (remote && path === "/" && tab) {
    const item = allItems.find((candidate) => candidate.key === tab);
    return item
      ? trailTo(item)
      : [{ label: tab[0].toUpperCase() + tab.slice(1) }];
  }
  const item = allItems.find((candidate) => under(path, candidate.href));
  if (item) return trailTo(item);
  const other = otherPages.find((page) => under(path, page.path));
  return [{ label: other?.label ?? websites.label }];
}
