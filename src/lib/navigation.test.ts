import { describe, expect, it } from "vitest";
import { breadcrumbs, visibleNavigation } from "./navigation";

const trail = (pathname: string, tab?: Parameters<typeof breadcrumbs>[1]) =>
  breadcrumbs(pathname, tab).map((crumb) =>
    crumb.item ? `${crumb.label} →` : crumb.label,
  );

describe("panel navigation", () => {
  it("places grouped pages under their sidebar group", () => {
    expect(trail("/settings")).toEqual(["Administration", "Settings"]);
    expect(trail("/resources")).toEqual(["Server", "Resources"]);
    expect(trail("/domains")).toEqual(["Cloudflare DNS"]);
    expect(trail("/dashboard")).toEqual(["Dashboard"]);
    expect(trail("/about")).toEqual(["About"]);
    expect(trail("/profile")).toEqual(["My profile"]);
    expect(trail("/unknown")).toEqual(["Websites"]);
  });

  it("links pages below Websites back to the list", () => {
    expect(trail("/sites")).toEqual(["Websites"]);
    expect(trail("/sites/new")).toEqual(["Websites →", "Add website"]);
    // The workspace names its website itself; the path has only the
    // system domain.
    expect(trail("/sites/shop.example.com/backups")).toEqual(["Websites →"]);
  });

  it("gives connected-server pages the local trails", () => {
    expect(trail("/servers/node-a", "settings")).toEqual([
      "Administration",
      "Settings",
    ]);
    expect(trail("/servers/node-a", "domains")).toEqual(["Cloudflare DNS"]);
    expect(trail("/servers/node-a", "updates")).toEqual(["Updates"]);
    expect(trail("/servers/node-a/sites/new")).toEqual([
      "Websites →",
      "Add website",
    ]);
  });

  it("drops groups a role cannot use", () => {
    const labels = (role: Parameters<typeof visibleNavigation>[0]) =>
      visibleNavigation(role).map((group) => group.label ?? "main");
    expect(labels("super-admin")).toEqual(["main", "Server", "Administration"]);
    expect(labels("manager")).toEqual(["main", "Server"]);
    expect(labels("user")).toEqual(["main"]);
    expect(labels(undefined)).toEqual(["main"]);
  });
});
