import type { NextRequest } from "next/server";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { receiveMoveOffer } from "@/server/moves/service";
import { withRequestScope } from "@/server/request-scope";
import { clientKey, rateLimit } from "@/server/security/request";

const MAX_BODY_BYTES = 128 * 1024;

async function readLimited(request: NextRequest) {
  const tooLarge = () =>
    new AppError("INVALID_REQUEST", "The request is too large.", 413);
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY_BYTES)
    throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader)
    throw new AppError("INVALID_REQUEST", "The request is empty.", 400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
}

// Public: another panel posts a signed website description here. It is only
// accepted for a move code that a Super Admin of this panel created.
async function handlePOST(request: NextRequest) {
  try {
    rateLimit(`site-move-offer:${clientKey(request)}`, 20, 60_000);
    let body: unknown;
    try {
      body = JSON.parse(await readLimited(request));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("INVALID_REQUEST", "The request is not valid JSON.", 400);
    }
    return ok(await receiveMoveOffer(body));
  } catch (error) {
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
