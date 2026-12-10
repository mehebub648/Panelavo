import { withRequestScope } from "@/server/request-scope";
import { AppError } from "@/server/cloudpanel/errors";
import { fail } from "@/server/http";

// Fleet enrollment is retired: this server no longer accepts new Nodes.
// Existing connections keep working until Fleet is removed.
async function handlePOST() {
  return fail(
    new AppError(
      "INVALID_REQUEST",
      "This server no longer accepts new Fleet connections. Use Panelavo Cloud to manage several servers.",
      410,
    ),
  );
}

export const POST = withRequestScope(handlePOST);
