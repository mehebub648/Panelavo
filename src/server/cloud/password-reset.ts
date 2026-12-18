import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { link, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

// A Panelavo Cloud password reset requested on this server. Root or the panel
// user runs scripts/panelavo-cloud-password-reset <username>, which writes the
// SHA-256 of a one-time code here; Panelavo Cloud then asks this panel to redeem
// the code before it changes the password of that account (and only of an
// account that has this server connected). The code works once and for 15 minutes.
const FILE = "cloud-password-reset.json";
const CODE = /^[0-9a-f]{64}$/;
const USERNAME = /^[a-z0-9][a-z0-9._@+-]{2,63}$/;

const directory = () =>
  process.env.PANEL_DATA_DIR || join(process.cwd(), ".data");

type ResetRequest = { username: string; codeHash: string; expiresAt: number };

function parse(raw: string): ResetRequest | null {
  try {
    const value = JSON.parse(raw) as Partial<ResetRequest>;
    return typeof value.username === "string" &&
      typeof value.codeHash === "string" &&
      CODE.test(value.codeHash) &&
      Number.isFinite(value.expiresAt)
      ? (value as ResetRequest)
      : null;
  } catch {
    return null;
  }
}

/** True once, for the code and username the reset command printed. */
export async function redeemCloudPasswordReset(
  username: unknown,
  code: unknown,
  now = Date.now(),
) {
  if (
    typeof username !== "string" ||
    typeof code !== "string" ||
    !USERNAME.test(username) ||
    !CODE.test(code)
  )
    return false;
  const file = join(directory(), FILE);
  // Claim the request by renaming it, so two calls cannot both redeem it.
  const claimed = join(directory(), `.${FILE}.${randomUUID()}.claim`);
  try {
    await rename(file, claimed);
  } catch {
    return false;
  }
  const request = parse(await readFile(claimed, "utf8").catch(() => ""));
  const expired = !request || request.expiresAt <= now;
  const matches =
    !expired &&
    request.username === username &&
    timingSafeEqual(
      Buffer.from(createHash("sha256").update(code).digest("hex")),
      Buffer.from(request.codeHash),
    );
  if (!matches && !expired) {
    // A wrong guess leaves the request in place, unless a newer one replaced it.
    await link(claimed, file).catch(() => undefined);
  }
  await unlink(claimed).catch(() => undefined);
  return matches;
}
