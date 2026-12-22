"use client";

import { useState } from "react";
import { LoaderCircle } from "lucide-react";
import { MoveDnsNames } from "@/components/sites/move-dns-names";
import type { MoveCardProps } from "@/components/sites/receive-sites";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { apiFetch } from "@/lib/api";
import { formatBytes, formatRelative } from "@/lib/format";
import { LONG_DOWNTIME_SECONDS, formatSeconds } from "@/lib/site-moves";
import type { IncomingMove } from "@/server/moves/service";
import type { IncomingRootMove, RootMoveState } from "@/types/site-moves";

const STATES: Record<RootMoveState, { label: string; tone: BadgeTone }> = {
  prepared: { label: "Connecting", tone: "info" },
  connecting: { label: "Connecting", tone: "info" },
  review: { label: "Checked", tone: "brand" },
  copying: { label: "Copying", tone: "info" },
  ready: { label: "Ready to switch", tone: "success" },
  switching: { label: "Switching", tone: "warning" },
  starting: { label: "Starting here", tone: "warning" },
  moved: { label: "Runs here", tone: "success" },
  returning: { label: "Going back", tone: "warning" },
  cancelling: { label: "Removing the copy", tone: "info" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  closed: { label: "Finished", tone: "neutral" },
};

type Props = MoveCardProps & {
  offer: NonNullable<IncomingMove["offer"]>;
  root: IncomingRootMove;
};
type Question = "switch" | "return" | "cancel" | "close";

/** Everything after both servers were connected. */
export function ReceivedMove(props: Props) {
  const { offer, root, busy, onStep, onRemove } = props;
  const [ask, setAsk] = useState<Question | null>(null);
  const state = STATES[root.state];
  const site = root.websites[0]?.domain ?? offer.website.domain;
  const name = offer.website.label || offer.website.aliases[0] || site;
  const locked = busy || root.busy || root.cancelling;
  const button = (
    label: string,
    onClick: () => void,
    options: { primary?: boolean; disabled?: boolean } = {},
  ) => (
    <Button
      type="button"
      variant={options.primary ? "default" : "outline"}
      disabled={locked || options.disabled}
      onClick={onClick}
    >
      {label}
    </Button>
  );
  const confirm = async (body: Record<string, unknown>) => {
    await onStep(body);
    setAsk(null);
  };

  return (
    <>
      <CardHeader
        className="break-words [&>div:first-child]:basis-60"
        title={name}
        description={`From ${offer.origin} (${offer.address})`}
        actions={<Badge tone={state.tone}>{state.label}</Badge>}
      />
      <CardBody className="space-y-5 text-sm text-slate-600">
        {root.busy && <Progress root={root} />}
        {root.error && (
          <p role="alert" className="break-words text-red-700">
            {root.error}
          </p>
        )}
        {root.state === "review" && root.review && (
          <Review key={root.review.digest} {...props} review={root.review} />
        )}
        {root.state === "review" && !root.review && (
          <div className="flex flex-wrap gap-3">
            {button("Check again", () => void onStep({ action: "check" }), {
              primary: true,
            })}
            {button("Cancel move", () => setAsk("cancel"))}
          </div>
        )}
        {root.state === "copying" && (
          <>
            <p>
              The website keeps running on the old server. You can leave this page.
            </p>
            <Button
              type="button"
              variant="outline"
              disabled={busy || root.cancelling}
              onClick={() => setAsk("cancel")}
            >
              Cancel move
            </Button>
          </>
        )}
        {root.state === "ready" && (
          <>
            {root.returnedAt ? (
              <>
                <p>
                  The website runs on the old server again. What visitors changed
                  here meanwhile stays only in this copy and is replaced when you
                  switch again. Point its DNS back to the old server before you
                  cancel the move, because this server only forwards visitors until
                  then.
                </p>
                <MoveDnsNames id={props.move.id} />
              </>
            ) : (
              <p>
                Everything was copied
                {root.readyAt
                  ? ` ${formatRelative(root.readyAt * 1000)}`
                  : ""}
                . The switch copies only what changed since then.
                {root.estimate
                  ? ` The website will be offline for about ${formatSeconds(root.estimate)}.`
                  : ""}{" "}
                Visitors then reach it here before you change any DNS.
              </p>
            )}
            <div className="flex flex-wrap gap-3">
              {button("Switch now", () => setAsk("switch"), { primary: true })}
              {button(
                "Copy changes again",
                () =>
                  void onStep({
                    action: "copy",
                    digest: root.review?.digest ?? "",
                    agreed: true,
                  }),
                { disabled: !root.review },
              )}
              {button("Cancel move", () => setAsk("cancel"))}
            </div>
          </>
        )}
        {root.state === "moved" && (
          <>
            <p>
              The website runs on this server
              {root.offline !== null
                ? `. It was offline for ${formatSeconds(root.offline)}`
                : ""}
              . The old server forwards visitors who still arrive there, so keep it
              running until every name below points here.
            </p>
            <Report root={root} />
            <MoveDnsNames id={props.move.id} />
            <div className="flex flex-wrap gap-3">
              {button("Finish move", () => setAsk("close"), {
                primary: true,
                disabled: root.panelReady && !root.imported,
              })}
              {button("Go back to the old server", () => setAsk("return"))}
            </div>
            {root.panelReady && !root.imported && (
              <p>
                This panel is still taking over the settings of the website. You
                can finish the move in a moment.
              </p>
            )}
          </>
        )}
        {root.state === "closed" && (
          <>
            <p>
              The move is finished
              {root.closedAt
                ? ` since ${formatRelative(root.closedAt * 1000)}`
                : ""}
              . The website now belongs to this server.
            </p>
            <Report root={root} />
            <MoveDnsNames id={props.move.id} />
            {button("Remove from this list", onRemove)}
          </>
        )}
        {root.state === "cancelled" && (
          <>
            <p>
              The copy was removed from this server. The website runs on the old
              server.
            </p>
            {button("Remove from this list", onRemove)}
          </>
        )}
        <MoveLog id={props.move.id} />
      </CardBody>
      {ask === "switch" && (
        <ConfirmDialog
          title={`Switch ${name} to this server?`}
          message={
            <>
              The website goes offline for{" "}
              {root.estimate
                ? `about ${formatSeconds(root.estimate)}`
                : "a short time"}{" "}
              while the last changes are copied. If anything fails, it starts on the
              old server again.
              {(root.estimate ?? 0) > LONG_DOWNTIME_SECONDS && (
                <strong className="mt-2 block text-amber-800">
                  That is long. Copy the changes again at a quiet time to shorten it.
                </strong>
              )}
            </>
          }
          confirmText="Switch now"
          variant="default"
          busy={busy}
          onConfirm={() =>
            void confirm({
              action: "switch",
              ...((root.estimate ?? 0) > LONG_DOWNTIME_SECONDS
                ? { acceptLongDowntime: true }
                : {}),
            })
          }
          onCancel={() => setAsk(null)}
        />
      )}
      {ask === "return" && (
        <ConfirmDialog
          title="Go back to the old server?"
          message="The website stops here and starts on the old server with the data it had when it moved. Orders, messages, uploads and other changes made here since then are not copied back."
          confirmText="Go back"
          confirmationPhrase={site}
          busy={busy}
          onConfirm={() => void confirm({ action: "return" })}
          onCancel={() => setAsk(null)}
        />
      )}
      {ask === "cancel" && (
        <ConfirmDialog
          title="Cancel this move?"
          message={
            root.returnedAt
              ? "The copy on this server is deleted, with everything visitors changed here. Visitors whose DNS still points here will not reach the website any more."
              : "The unfinished copy on this server is deleted. The website keeps running on the old server."
          }
          confirmText="Cancel move"
          cancelText="Keep"
          busy={busy}
          onConfirm={() => void confirm({ action: "cancel" })}
          onCancel={() => setAsk(null)}
        />
      )}
      {ask === "close" && (
        <ConfirmDialog
          title="Finish this move?"
          message="This server loses its access to the old one, so you cannot go back from here any more. The old server keeps its stopped copy and goes on forwarding visitors until you delete the website there."
          confirmText="Finish move"
          variant="default"
          busy={busy}
          onConfirm={() => void confirm({ action: "close" })}
          onCancel={() => setAsk(null)}
        />
      )}
    </>
  );
}

function Progress({ root }: { root: IncomingRootMove }) {
  const { label, done, total } = root.progress ?? {};
  const share =
    typeof done === "number" && typeof total === "number" && total > 0
      ? Math.min(100, Math.round((done / total) * 100))
      : null;
  return (
    <div className="space-y-2">
      <p role="status" className="flex items-center gap-2 font-medium text-ink">
        <LoaderCircle
          className="h-4 w-4 shrink-0 animate-spin"
          aria-hidden="true"
        />
        {root.cancelling
          ? "Removing the copy…"
          : `${label ?? STATES[root.state].label}${share === null ? "…" : `: ${share}%`}`}
      </p>
      {share !== null && !root.cancelling && (
        <div
          role="progressbar"
          aria-label={label}
          aria-valuenow={share}
          aria-valuemin={0}
          aria-valuemax={100}
          className="h-2 overflow-hidden rounded-full bg-slate-100"
        >
          <div className="h-full bg-panel-500" style={{ width: `${share}%` }} />
        </div>
      )}
    </div>
  );
}

function Review({
  root,
  review,
  busy,
  onStep,
}: Props & { review: NonNullable<IncomingRootMove["review"]> }) {
  const [agreed, setAgreed] = useState(false);
  const { summary } = root;
  const questions = review.notices.some((notice) => notice.ask);
  const blocked = review.blockers.length > 0;
  const changed = root.websites.filter(
    (website) =>
      website.domain !== website.oldDomain ||
      website.user !== website.oldUser ||
      website.ports.some(([old, port]) => old !== port),
  );
  const plural = (count: number, one: string) =>
    `${count} ${one}${count === 1 ? "" : "s"}`;
  return (
    <>
      {summary && (
        <p>
          {[
            `${plural(summary.files, "file")} (${formatBytes(summary.bytes)})`,
            plural(summary.databases.length, "database"),
            summary.containers ? plural(summary.containers, "container") : "",
            summary.cronJobs ? plural(summary.cronJobs, "cron job") : "",
            summary.endpoints.length
              ? plural(summary.endpoints.length, "project endpoint")
              : "",
            summary.panelUsers.length
              ? `${plural(summary.panelUsers.length, "panel user")} (${summary.panelUsers.map((user) => user.userName).join(", ")})`
              : "",
          ]
            .filter(Boolean)
            .join(", ")}
          .
        </p>
      )}
      {changed.length > 0 && (
        <div>
          <h4 className="font-semibold text-ink">Different on this server</h4>
          <ul className="mt-1 list-disc space-y-1 break-words pl-5">
            {changed.map((website) => (
              <li key={website.oldDomain}>
                {[
                  website.domain !== website.oldDomain
                    ? `${website.oldDomain} becomes ${website.domain}`
                    : website.domain,
                  website.user !== website.oldUser
                    ? `user ${website.oldUser} becomes ${website.user}`
                    : "",
                  ...website.ports
                    .filter(([old, port]) => old !== port)
                    .map(([old, port]) => `port ${old} becomes ${port}`),
                ]
                  .filter(Boolean)
                  .join(", ")}
              </li>
            ))}
          </ul>
        </div>
      )}
      {blocked && (
        <Points
          title="Fix these first"
          label="Must fix"
          tone="danger"
          items={review.blockers.map((item) => item.message)}
        />
      )}
      {review.notices.length > 0 && (
        <Points
          title="Read before you copy"
          label="Note"
          tone="warning"
          items={review.notices.map((item) => item.message)}
        />
      )}
      {!blocked && questions && (
        <label className="flex items-start gap-2 font-medium text-ink">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={agreed}
            onChange={(event) => setAgreed(event.target.checked)}
          />
          I have read these points and want to continue.
        </label>
      )}
      <div className="flex flex-wrap gap-3">
        <Button
          type="button"
          disabled={busy || root.busy || blocked || (questions && !agreed)}
          onClick={() =>
            void onStep({
              action: "copy",
              digest: review.digest,
              agreed: agreed || !questions,
            })
          }
        >
          Start copying
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy || root.busy}
          onClick={() => void onStep({ action: "check" })}
        >
          Check again
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy || root.busy}
          onClick={() => void onStep({ action: "cancel" })}
        >
          Cancel move
        </Button>
      </div>
    </>
  );
}

function Points({
  title,
  label,
  tone,
  items,
}: {
  title: string;
  label: string;
  tone: BadgeTone;
  items: string[];
}) {
  return (
    <div>
      <h4 className="font-semibold text-ink">{title}</h4>
      <ul className="mt-2 space-y-2">
        {items.map((item) => (
          <li key={item} className="flex flex-col items-start gap-2 sm:flex-row">
            <Badge tone={tone} className="shrink-0">
              {label}
            </Badge>
            <span className="min-w-0 break-words">{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Report({ root }: { root: IncomingRootMove }) {
  const { problems = [], again = [], unchangedFiles = [] } = root.report ?? {};
  const files = unchangedFiles.filter(
    (file): file is string => typeof file === "string",
  );
  return (
    <>
      {problems.length > 0 && (
        <Points
          title="Needs your attention"
          label="Problem"
          tone="danger"
          items={problems}
        />
      )}
      {files.length > 0 && (
        <details>
          <summary className="cursor-pointer font-semibold text-ink">
            {files.length} file{files.length === 1 ? "" : "s"} may still name the old
            folder
          </summary>
          <ul className="mt-1 list-disc space-y-1 break-all pl-5 font-mono text-xs">
            {files.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </details>
      )}
      <div>
        <h4 className="font-semibold text-ink">Set up again here</h4>
        <ul className="mt-1 list-disc space-y-1 break-words pl-5">
          {again.map((item) => (
            <li key={item}>{item}</li>
          ))}
          <li>
            Deploy tokens, AI access and passkeys belong to the old panel. Create
            them again here if you use them.
          </li>
        </ul>
      </div>
    </>
  );
}

function MoveLog({ id }: { id: string }) {
  const [lines, setLines] = useState<string[]>();
  const [error, setError] = useState("");
  async function load() {
    setError("");
    try {
      setLines(
        (await apiFetch<{ lines: string[] }>(`/api/site-moves/${id}/log`)).lines,
      );
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "The log could not be read.",
      );
    }
  }
  return (
    <details
      onToggle={(event) => {
        if (event.currentTarget.open) void load();
      }}
    >
      <summary className="cursor-pointer text-slate-500">Details</summary>
      {error ? (
        <p role="alert" className="mt-2 text-red-700">
          {error}
        </p>
      ) : (
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-slate-50 p-3 text-xs">
          {lines ? lines.join("\n") || "Nothing yet." : "Loading…"}
        </pre>
      )}
    </details>
  );
}
