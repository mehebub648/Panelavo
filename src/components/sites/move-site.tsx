"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowRightLeft, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CardBody, CollapsibleCard } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { CopyValue } from "@/components/ui/copy-value";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { formatRelative } from "@/lib/format";
import { usePolling } from "@/lib/use-polling";
import type { MovePreview, OutgoingMove } from "@/server/moves/service";

const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : "The request failed.";

/** Old server's side: lets another server take this website over. */
export function MoveSite({
  domain,
  defaultOpen = false,
}: {
  domain: string;
  defaultOpen?: boolean;
}) {
  const url = `/api/sites/${encodeURIComponent(domain)}/move`;
  const [move, setMove] = useState<OutgoingMove | null>(null);
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<MovePreview | null>(null);
  const [redis, setRedis] = useState<number[]>([]);
  const [ask, setAsk] = useState<"end" | "restart" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(
    async (signal?: AbortSignal) =>
      setMove(await apiFetch<OutgoingMove | null>(url, { signal })),
    [url],
  );
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch((reason) => {
      if (!controller.signal.aborted) setError(message(reason));
    });
    return () => controller.abort();
  }, [load]);
  const state = move?.move?.state;
  // A move that ended without leaving is over: another one can start.
  const open = move !== null && state !== "closed";
  usePolling(() => load(), open, {
    intervalMs: 5_000,
    maxIntervalMs: 30_000,
    backoff: 1.3,
  });

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }
  const check = () =>
    run(async () => {
      setPreview(
        await apiFetch<MovePreview>(url, {
          body: { action: "preview", code: code.trim() },
        }),
      );
      setRedis([]);
    });
  const send = (body: { code?: string; redis?: number[] }) =>
    run(async () => {
      setMove(
        await apiFetch<OutgoingMove | null>(url, {
          body: { action: "send", ...body },
        }),
      );
      setPreview(null);
      setCode("");
    });
  const end = () =>
    run(async () => {
      setMove(
        await apiFetch<OutgoingMove | null>(url, { method: "DELETE", body: {} }),
      );
      setAsk(null);
    });
  const restart = () =>
    run(async () => {
      setMove(
        await apiFetch<OutgoingMove | null>(url, { body: { action: "restart" } }),
      );
      setAsk(null);
    });
  const spinner = busy && <LoaderCircle className="h-4 w-4 animate-spin" />;

  return (
    <CollapsibleCard
      icon={ArrowRightLeft}
      title="Move to another server"
      description="Move this website with all its files, databases and settings to another Panelavo server."
      defaultOpen={defaultOpen}
    >
      <CardBody className="space-y-4 text-sm text-slate-600">
        {open && move ? (
          <OpenMove
            move={move}
            busy={busy}
            onApprove={() => void send({})}
            onEnd={() => setAsk("end")}
            onRestart={() => setAsk("restart")}
          />
        ) : preview ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <p>
                <strong className="text-ink">{preview.origin}</strong> will be able
                to copy everything of{" "}
                {preview.websites.length === 1
                  ? "this website"
                  : `these ${preview.websites.length} websites`}
                :
              </p>
              <ul className="list-disc space-y-1 pl-5">
                {preview.websites.map((name) => (
                  <li key={name} className="break-all font-medium text-ink">
                    {name}
                  </li>
                ))}
              </ul>
              <p>
                That includes files, databases, passwords, environment values,
                containers, cron jobs and certificates. This website keeps running
                here until you switch it on the new server. Continue only if you
                control that server.
              </p>
            </div>
            {preview.redis.length > 0 && (
              <fieldset className="space-y-2">
                <legend className="font-semibold text-ink">
                  Redis databases of this website
                </legend>
                <p>
                  All websites on this server share one Redis. Choose the databases
                  this website uses, or none if it does not use Redis.
                </p>
                {preview.redis.map((item) => (
                  <label key={item.number} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={redis.includes(item.number)}
                      onChange={(event) =>
                        setRedis((current) =>
                          event.target.checked
                            ? [...current, item.number]
                            : current.filter((number) => number !== item.number),
                        )
                      }
                    />
                    Database {item.number} ({item.keys} key
                    {item.keys === 1 ? "" : "s"})
                  </label>
                ))}
              </fieldset>
            )}
            <div className="flex flex-wrap gap-3">
              <Button
                type="button"
                disabled={busy}
                onClick={() => void send({ code: code.trim(), redis })}
              >
                {spinner}
                Allow access
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setPreview(null)}
              >
                Back
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void check();
            }}
          >
            {move && (
              <div className="space-y-3">
                <p>
                  The last move, to {move.origin}, has ended. This website stayed
                  here. If that move is still open on the new server, you can
                  continue it.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void send({})}
                >
                  Allow access again
                </Button>
              </div>
            )}
            <p>
              On the new server, open <strong>Websites</strong>, choose{" "}
              <strong>Receive a website</strong> and create a move code. Paste it
              here to see what will be shared.
            </p>
            <div>
              <Label htmlFor="move-code">Move code</Label>
              <Input
                id="move-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                maxLength={1000}
                className="mt-1 font-mono"
              />
            </div>
            <Button type="submit" disabled={busy || !code.trim()}>
              {spinner}
              Continue
            </Button>
          </form>
        )}
        {error && (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        )}
      </CardBody>
      {ask === "end" && move && (
        <ConfirmDialog
          title="End access"
          message={
            state === "moved"
              ? `${move.origin} can no longer connect to this server. Visitors who still arrive here are forwarded as before, but you cannot send the website back from there any more.`
              : `${move.origin} can no longer copy this website. The website keeps running here. Remove the unfinished copy on the new server.`
          }
          confirmText="End access"
          busy={busy}
          onConfirm={() => void end()}
          onCancel={() => setAsk(null)}
        />
      )}
      {ask === "restart" && move && (
        <ConfirmDialog
          title="Start the old copy"
          message={`Do this only if ${move.origin} is lost. The website starts here with the data it had when it moved. Everything visitors did on the new server since then is missing here, and both copies run separately from now on.`}
          confirmText="Start here"
          confirmationPhrase={domain}
          busy={busy}
          onConfirm={() => void restart()}
          onCancel={() => setAsk(null)}
        />
      )}
    </CollapsibleCard>
  );
}

function OpenMove({
  move: { origin, sentAt, matchCode, move },
  busy,
  onApprove,
  onEnd,
  onRestart,
}: {
  move: OutgoingMove;
  busy: boolean;
  onApprove: () => void;
  onEnd: () => void;
  onRestart: () => void;
}) {
  const destination = (
    <a
      href={`${origin}/sites/receive`}
      target="_blank"
      rel="noreferrer"
      className="break-all font-semibold text-panel-700 hover:underline"
    >
      {origin}
    </a>
  );
  const problem = move?.error && (
    <p role="alert" className="text-red-700">
      {move.error}
    </p>
  );
  if (move?.state === "moved")
    return (
      <>
        <p>
          This website moved to {destination}
          {move.movedAt ? ` ${formatRelative(move.movedAt * 1000)}` : ""}. Visitors
          who still arrive here are forwarded, so nobody notices the old address.
        </p>
        <p>
          The old files and databases are kept here, stopped. Delete this website
          only after its DNS points to the new server. Behind a proxy such as
          Cloudflare, check the address in the DNS record itself.
        </p>
        {problem}
        <div className="flex flex-wrap gap-3">
          {move.access && (
            <Button type="button" variant="outline" disabled={busy} onClick={onEnd}>
              End access
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onRestart}
          >
            Start it here again
          </Button>
        </div>
      </>
    );
  if (move && move.state !== "granted")
    return (
      <>
        <p role="status" className="flex items-center gap-2">
          <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
          {move.state === "freezing" || move.state === "frozen"
            ? "The website is being switched to the new server. It is offline for a moment."
            : "The website is starting here again."}
        </p>
        {problem}
      </>
    );
  const expired = !move?.access || move.expiresAt * 1000 <= Date.now();
  return (
    <>
      <p>
        {destination} can copy this website since {formatRelative(sentAt)}. The
        website keeps running here meanwhile.
      </p>
      <div>
        <p>Open that page and type this match code there:</p>
        <CopyValue
          value={matchCode}
          className="mt-1 font-mono text-base font-bold text-ink"
        >
          {matchCode}
        </CopyValue>
      </div>
      {expired && (
        <p className="text-amber-800">
          This access has ended. Allow it again to continue the move.
        </p>
      )}
      {problem}
      <div className="flex flex-wrap gap-3">
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onApprove}
        >
          {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
          Allow another 7 days
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={onEnd}>
          End access
        </Button>
      </div>
    </>
  );
}
