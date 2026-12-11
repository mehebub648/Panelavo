import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { AppError } from "@/server/cloudpanel/errors";
import { fail, ok } from "@/server/http";
import { clientKey, rateLimit } from "@/server/security/request";
import { answerAddressProof } from "@/server/settings/panel-address";

const MAX_BODY_BYTES = 1024;

// Public: during an address change the panel posts here through the proposed
// address. Only the challenge it just issued gets an answer.
async function handlePOST(request: NextRequest) {
  try {
    rateLimit(`panel-address-proof:${clientKey(request)}`, 30, 60_000);
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES)
      throw new AppError("INVALID_REQUEST", "The request is too large.", 413);
    const body = await request.text();
    if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES)
      throw new AppError("INVALID_REQUEST", "The request is too large.", 413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new AppError("INVALID_REQUEST", "The request is not valid JSON.", 400);
    }
    const input = z
      .object({ challenge: z.string().min(40).max(100) })
      .strict()
      .parse(parsed);
    return ok(answerAddressProof(input.challenge));
  } catch (error) {
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
