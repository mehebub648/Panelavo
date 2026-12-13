import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("database gateway reconciliation contract", () => {
  it("does not reload Nginx or rewrite ProxySQL for unchanged endpoints", async () => {
    const bridge = await readFile(
      join(process.cwd(), "scripts", "cloudpanel-bridge.php"),
      "utf8",
    );
    const stream = bridge.slice(
      bridge.indexOf("function writeDatabaseGatewayStream("),
      bridge.indexOf("function publicDatabaseGatewayEndpoint("),
    );
    expect(stream.indexOf("if ($previous === $content) return;")).toBeLessThan(
      stream.indexOf("'reload', 'nginx'"),
    );
    expect(stream).toContain("if ($previous === null) return;");
    const proxy = bridge.slice(
      bridge.indexOf("function configureDatabaseGatewayProxy("),
    );
    expect(proxy.indexOf("runtime_mysql_users")).toBeLessThan(
      proxy.indexOf("DELETE FROM mysql_users"),
    );
  });
});
