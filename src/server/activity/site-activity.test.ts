import { describe, expect, it } from "vitest";
import {
  describeDomainOperation,
  describeSiteOperation,
  listActivity,
  maskSecrets,
  recordActivity,
  withActivity,
} from "./site-activity";
import type { PanelActor } from "@/server/auth/site-access";

const actor = (authentication: PanelActor["authentication"] = "session") =>
  ({ user: { username: "mukut" }, authentication }) as unknown as PanelActor;

describe("website activity", () => {
  it("describes changes in one line and skips reads", () => {
    expect(describeSiteOperation("file-manager", { action: "upload", path: "/htdocs/app/", name: "logo.png", content: "secret-bytes" })).toEqual({ kind: "files", action: "file-manager.upload", summary: "Uploaded /htdocs/app/logo.png" });
    expect(describeSiteOperation("file-manager", { action: "list", path: "/" })).toBeNull();
    expect(describeSiteOperation("logs", { action: "read", name: "x" })).toBeNull();
    expect(describeSiteOperation("certificates", { action: "lets-encrypt" })?.kind).toBe("ssl");
    expect(describeSiteOperation("terminal", { action: "exec", command: "npm run build", cwd: "/home/a/htdocs" })).toMatchObject({ kind: "terminal", summary: "Ran a command in /home/a/htdocs", command: "npm run build" });
    expect(describeSiteOperation("databases", { action: "add", name: "shop", username: "shop_user", password: "hunter2" })?.summary).toBe("Created database shop with user shop_user");
    expect(JSON.stringify(describeSiteOperation("env", { action: "upsert", key: "API_KEY", value: "abc" }))).not.toContain("abc");
    expect(describeDomainOperation({ action: "add-alias", domain: "shop.example.com", includeWww: true })).toMatchObject({ kind: "domains", summary: "Added domain shop.example.com (with www)" });
    expect(describeDomainOperation({ action: "issue-ssl", domains: ["a.example", "b.example"] })).toMatchObject({ kind: "ssl", summary: "Requested SSL for a.example, b.example" });
  });

  it("masks recognisable secrets in commands", () => {
    expect(maskSecrets("mysql -u root -phunter2 shop")).toBe("mysql -u root -p*** shop");
    expect(maskSecrets("DB_PASSWORD=abc123 npm start")).toBe("DB_PASSWORD=*** npm start");
    expect(maskSecrets("curl -H 'Authorization: Bearer abc.def' https://u:pw@example.com/x --token xyz")).toBe("curl -H 'Authorization: Bearer ***' https://u:***@example.com/x --token ***");
    expect(maskSecrets("git push https://github.com/x ghp_abcdefghijklmnop1234")).toBe("git push https://github.com/x ghp-***");
    expect(maskSecrets("ls -la /var/www")).toBe("ls -la /var/www");
  });

  it("records successes and failures and shows each account only its websites", async () => {
    const before = (await listActivity("all")).cursor;
    await withActivity(actor("mcp"), "Shop.Example.com", { kind: "files", action: "file-manager.delete", summary: "Deleted /a" }, async () => 1);
    await expect(withActivity(actor(), "other.example", { kind: "ssl", action: "certificates.lets-encrypt", summary: "Requested" }, async () => { throw new Error("DNS does not point here"); })).rejects.toThrow();
    await recordActivity(null, null, { kind: "server", action: "panel.update", summary: "Started a Panelavo update" }, "success");

    const all = await listActivity("all", { after: before });
    expect(all.entries.map((item) => [item.site, item.channel, item.result])).toEqual([
      ["shop.example.com", "ai", "success"],
      ["other.example", "browser", "failure"],
      [null, "system", "success"],
    ]);
    expect(all.entries[1]!.error).toBe("DNS does not point here");
    const mine = await listActivity(new Set(["shop.example.com"]), { after: before });
    expect(mine.entries.map((item) => item.summary)).toEqual(["Deleted /a"]);
    expect(mine.cursor).toBe(all.cursor);
    expect((await listActivity("all", { after: all.cursor })).entries).toEqual([]);
    expect((await listActivity("all", { after: all.cursor + 1000 })).entries.length).toBeGreaterThan(0);
  });
});
