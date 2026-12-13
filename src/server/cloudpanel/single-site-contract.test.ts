import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("single-site read contract", () => {
  it("grants exactly the authority of the site list", async () => {
    const bridge = await readFile(
      join(process.cwd(), "scripts", "cloudpanel-bridge.php"),
      "utf8",
    );
    const list = bridge.slice(
      bridge.indexOf("        case 'sites':"),
      bridge.indexOf("        case 'site':"),
    );
    const single = bridge.slice(
      bridge.indexOf("        case 'site':"),
      bridge.indexOf("        case 'users':"),
    );
    const roles =
      "in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true)";
    expect(list).toContain(roles);
    expect(single).toContain(roles);
    // Everyone else only finds their own assigned websites.
    expect(single).toContain("foreach ($user->getSites() as $assigned)");
    expect(single).toContain("publicSite($found)");
  });
});
