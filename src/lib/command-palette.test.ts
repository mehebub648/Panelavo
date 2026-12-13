import { Globe2 } from "lucide-react";
import { describe, expect, it, vi } from "vitest";
import {
  paletteResults,
  siteFromPath,
  type PaletteSite,
} from "./command-palette";

const sites: PaletteSite[] = [
  { domain: "shop.example.com" },
  { domain: "blog-7f3a.example.com", meta: { aliases: ["blog.example.org"] } },
  { domain: "api.example.com", meta: { parent: "shop.example.com" } },
];
const pages = [
  { label: "Dashboard", href: "/dashboard", icon: Globe2 },
  { label: "Resources", href: "/resources", group: "Server" },
  { label: "Information", href: "/information", group: "Server" },
  { label: "Settings", href: "/settings", group: "Administration" },
];
const signOut = vi.fn();
const actions = [{ label: "Sign out", run: signOut }];
const search = (query: string, currentDomain?: string) =>
  paletteResults(query, { pages, actions, sites, currentDomain });
const summary = (query: string, currentDomain?: string) =>
  search(query, currentDomain).map((result) =>
    [result.heading, result.label, result.detail ?? "", result.href ?? ""].join(
      " | ",
    ),
  );

describe("command palette results", () => {
  it("lists pages, websites and actions before anything is typed", () => {
    expect(summary("")).toEqual([
      "Pages | Dashboard |  | /dashboard",
      "Pages | Resources |  | /resources",
      "Pages | Information |  | /information",
      "Pages | Settings |  | /settings",
      "Websites | api.example.com | Project endpoint of shop.example.com | /sites/api.example.com/overview",
      "Websites | blog.example.org | blog-7f3a.example.com | /sites/blog-7f3a.example.com/overview",
      "Websites | shop.example.com |  | /sites/shop.example.com/overview",
      "Actions | Sign out |  | ",
    ]);
    expect(search("sign")[0].run).toBe(signOut);
  });

  it("matches every word, including the sidebar group and custom domains", () => {
    expect(summary("server info")).toEqual([
      "Pages | Information |  | /information",
    ]);
    expect(summary("example.org")).toEqual([
      "Websites | blog.example.org | blog-7f3a.example.com | /sites/blog-7f3a.example.com/overview",
    ]);
  });

  it("opens sections of the website being viewed or one the query names", () => {
    expect(summary("files")).toEqual([]);
    // A tab's name lists every section in it.
    expect(summary("advanced vhost", "shop.example.com")).toEqual([
      "Website sections | Vhost | shop.example.com | /sites/shop.example.com/vhost",
    ]);
    expect(summary("files", "shop.example.com")).toEqual([
      "Website sections | Files | shop.example.com | /sites/shop.example.com/file-manager",
    ]);
    expect(summary("blog git", "shop.example.com")).toEqual([
      "Website sections | Git | blog.example.org | /sites/blog-7f3a.example.com/git",
    ]);
    // Section names and URL names match too.
    expect(summary("shop cron")).toEqual([
      "Website sections | Cron jobs | shop.example.com | /sites/shop.example.com/cron-jobs",
    ]);
    expect(summary("shop ssl")).toEqual([
      "Website sections | SSL/TLS | shop.example.com | /sites/shop.example.com/certificates",
    ]);
  });

  it("offers project endpoints only the sections their workspace has", () => {
    expect(summary("api git")).toEqual([]);
    expect(summary("api terminal")).toEqual([]);
    expect(summary("api ssl")).toEqual([
      "Website sections | SSL/TLS | api.example.com | /sites/api.example.com/certificates",
    ]);
  });

  it("puts the website being viewed first", () => {
    expect(summary("settings", "shop.example.com")).toEqual([
      "Website sections | Settings | shop.example.com | /sites/shop.example.com/settings",
      "Pages | Settings |  | /settings",
    ]);
  });
});

describe("siteFromPath", () => {
  it("finds the website a workspace path belongs to", () => {
    expect(siteFromPath("/sites/shop.example.com/overview")).toBe(
      "shop.example.com",
    );
    expect(siteFromPath("/sites/new")).toBeUndefined();
    expect(siteFromPath("/sites")).toBeUndefined();
    expect(siteFromPath("/sites/%E0%A4%A/overview")).toBeUndefined();
  });
});
