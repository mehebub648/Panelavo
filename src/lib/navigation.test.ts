import { describe, expect, it } from "vitest";
import { pageMeta, visibleNavigation } from "./navigation";

describe("panel navigation", () => {
  it("titles local and connected-server pages alike", () => {
    expect(pageMeta("/settings").title).toBe("Panel settings");
    expect(pageMeta("/servers/node-a", "settings").title).toBe(
      "Panel settings",
    );
    expect(pageMeta("/servers/node-a", "domains").title).toBe("Cloudflare DNS");
    expect(pageMeta("/servers/node-a", "updates").title).toBe("Updates");
  });

  it("recognises website pages before the generic list", () => {
    expect(pageMeta("/sites/new").title).toBe("Add website");
    expect(pageMeta("/servers/node-a/sites/new").title).toBe("Add website");
    expect(pageMeta("/sites/shop.example.com/backups").title).toBe(
      "Website workspace",
    );
    expect(pageMeta("/sites").title).toBe("Websites");
    expect(pageMeta("/profile")).toEqual({ title: "My profile" });
    expect(pageMeta("/unknown").title).toBe("Websites");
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
