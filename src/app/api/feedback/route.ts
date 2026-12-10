import { withRequestScope } from "@/server/request-scope";
import type { NextRequest } from "next/server";
import { requireUser } from "@/server/auth/require-user";
import { panelActorFromSession } from "@/server/auth/site-access";
import { AppError } from "@/server/cloudpanel/errors";
import { reportPanelavoIssue } from "@/server/feedback/report";
import { fail, ok } from "@/server/http";
import { assertWriteRequest } from "@/server/security/request";

const MAX_BODY = 96 * 1024;

async function handlePOST(request: NextRequest) {
  try {
    assertWriteRequest(request);
    const session = await requireUser();
    const reader = request.body?.getReader();
    if (!reader) throw new AppError("INVALID_REQUEST", "A report is required.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY) {
          await reader.cancel();
          throw new AppError(
            "INVALID_REQUEST",
            "The report is too large.",
            413,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    let input: unknown;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new AppError(
        "INVALID_REQUEST",
        "The report must contain valid JSON.",
      );
    }
    return ok(await reportPanelavoIssue(panelActorFromSession(session), input));
  } catch (error) {
    return fail(error);
  }
}

export const POST = withRequestScope(handlePOST);
