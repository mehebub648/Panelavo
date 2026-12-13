import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("PM2 daemon contract", () => {
  it("never starts a site user's PM2 daemon just to read its process list", async () => {
    const bridge = await readFile(
      join(process.cwd(), "scripts", "cloudpanel-bridge.php"),
      "utf8",
    );
    const helper = bridge.slice(
      bridge.indexOf("function sitePm2DaemonRunning("),
      bridge.indexOf("function operationsState("),
    );
    // Found in /proc by the site UID; no path inside the site home is read.
    expect(helper).toContain("glob('/proc/[0-9]*')");
    expect(helper).toContain("'God Daemon'");
    expect(helper).not.toContain("/home/");

    const reads = bridge.split("runSiteCommand($site, ['pm2', 'jlist']");
    expect(reads).toHaveLength(3);
    // Each read sits behind the running-daemon check.
    expect(reads[0].slice(-600)).toContain("$pm2Running");
    expect(reads[1].slice(-400)).toContain("$state['pm2Running']");
    expect(reads[1]).toContain("$state['_pm2List']");
    expect(bridge).toContain(
      "$state['_rootlessEnv'], $state['_pm2List']);",
    );
  });
});
