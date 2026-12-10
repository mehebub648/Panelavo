import {
  Activity,
  BellRing,
  Cloud,
  LifeBuoy,
  Link2,
  Server,
  ShieldCheck,
  Timer,
} from "lucide-react";
import type { CardHeadingProps } from "@/components/ui/card";

/**
 * Headings for the panel settings blocks. The blocks render content only; the
 * Settings page and the Fleet server workspace frame them with these.
 */
export const settingsSections = {
  cloud: {
    icon: Cloud,
    title: "Panelavo Cloud account",
    description:
      "Connect your account to see and manage this server in Panelavo Cloud.",
  },
  security: {
    icon: ShieldCheck,
    title: "Account security policy",
    description: "Applies to new sessions and future password changes.",
  },
  recovery: {
    icon: LifeBuoy,
    title: "Panel recovery",
    description:
      "Download an encrypted copy of this panel's settings and keys.",
  },
  connections: {
    icon: Server,
    title: "Connected servers",
    description:
      "Manage your servers here with one sign-in. Only Super Admins can connect and switch servers.",
  },
  notifications: {
    icon: BellRing,
    title: "Notification channels",
    description:
      "Panel-wide email and generic webhook delivery for alerts and recoveries.",
  },
  monitoring: {
    icon: Activity,
    title: "Monitoring rules",
    description:
      "Debounced resource thresholds plus certificate and update events.",
  },
  services: {
    icon: Timer,
    title: "Background services",
    description: "Scheduled checks that run inside Panelavo.",
  },
  address: {
    icon: Link2,
    title: "Panel address",
    description: "Move this panel to your own domain.",
  },
} satisfies Record<string, CardHeadingProps>;
