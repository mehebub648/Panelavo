"use client";

import { useEffect, useState } from "react";
import { ArrowRightLeft, LoaderCircle } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { CopyValue } from "@/components/ui/copy-value";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { apiFetch } from "@/lib/api";
import { SITE_TYPE_LABELS, formatBytes, formatRelative } from "@/lib/format";
import { usePolling } from "@/lib/use-polling";
import type { MoveCheck, MoveFinding } from "@/server/moves/check";
import type { IncomingMove } from "@/server/moves/service";

const LEVELS: Record<MoveFinding["level"], { label: string; tone: BadgeTone }> =
  {
    blocker: { label: "Must fix", tone: "danger" },
    warning: { label: "Check", tone: "warning" },
    info: { label: "Note", tone: "info" },
  };

/** New server's side: move codes, and whether each offered website can move here. */
export function ReceiveSites({ initialMoves }: { initialMoves: IncomingMove[] }) {
  const [moves, setMoves] = useState(initialMoves);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  usePolling(
    async () => setMoves(await apiFetch<IncomingMove[]>("/api/site-moves")),
    moves.some((move) => !move.offer),
    { intervalMs: 5_000, maxIntervalMs: 30_000, backoff: 1.3 },
  );

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The request failed.");
    } finally {
      setBusy(false);
    }
  }
  const create = () =>
    run(async () => {
      const move = await apiFetch<IncomingMove>("/api/site-moves", { body: {} });
      setMoves((current) => [move, ...current]);
    });
  const remove = (id: string) =>
    run(async () => {
      await apiFetch(`/api/site-moves/${id}`, { method: "DELETE", body: {} });
      setMoves((current) => current.filter((move) => move.id !== id));
    });

  return (
    <div className="w-full space-y-5">
      <PageHeader
        title="Receive a website"
        description="Check whether a website from another Panelavo server can move here. This check copies nothing and changes neither website nor server."
        actions={
          <Button type="button" disabled={busy} onClick={() => void create()}>
            Create move code
          </Button>
        }
      />
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {moves.length === 0 && (
        <EmptyState
          icon={ArrowRightLeft}
          title="No website is waiting"
          description="Create a move code, then paste it on the old server under the website's Settings, in Move to another server."
        />
      )}
      {moves.map((move) =>
        move.offer ? (
          <OfferedSite
            key={`${move.id}:${move.offer.receivedAt}`}
            move={move}
            offer={move.offer}
            busy={busy}
            onRemove={() => void remove(move.id)}
          />
        ) : (
          <Card key={move.id}>
            <CardHeader
              title="Waiting for a website"
              description={`Created ${formatRelative(move.createdAt)}. The code works for 24 hours and for one website.`}
              actions={
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void remove(move.id)}
                >
                  Remove
                </Button>
              }
            />
            <CardBody className="space-y-3 text-sm text-slate-600">
              <p>
                On the old server, open the website&apos;s <strong>Settings</strong>
                , then <strong>Move to another server</strong>, and paste this code:
              </p>
              <CopyValue
                value={move.code ?? ""}
                className="break-all font-mono text-xs text-ink"
              >
                {move.code}
              </CopyValue>
            </CardBody>
          </Card>
        ),
      )}
    </div>
  );
}

function OfferedSite({
  move,
  offer,
  busy,
  onRemove,
}: {
  move: IncomingMove;
  offer: NonNullable<IncomingMove["offer"]>;
  busy: boolean;
  onRemove: () => void;
}) {
  const [check, setCheck] = useState<MoveCheck>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const { inventory } = offer;

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<MoveCheck>(`/api/site-moves/${move.id}`, {
      signal: controller.signal,
    })
      .then(setCheck)
      .catch((reason) => {
        if (!controller.signal.aborted)
          setError(
            reason instanceof Error ? reason.message : "The check failed.",
          );
      });
    return () => controller.abort();
  }, [move.id, attempt]);

  function again() {
    setCheck(undefined);
    setError("");
    setAttempt((value) => value + 1);
  }

  return (
    <Card>
      <CardHeader
        className="break-words [&>div:first-child]:basis-60"
        title={inventory.label || inventory.domain}
        description={`${SITE_TYPE_LABELS[inventory.type]} website ${inventory.domain}, sent by ${offer.origin} ${formatRelative(offer.receivedAt)}`}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={busy || (!check && !error)}
              onClick={again}
            >
              Check again
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onRemove}
            >
              Remove
            </Button>
          </>
        }
      />
      <CardBody className="space-y-5 text-sm text-slate-600">
        <p>
          The old server must show the match code{" "}
          <strong className="font-mono text-ink">{offer.matchCode}</strong>. If it
          shows another one, remove this website.
        </p>
        {error ? (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        ) : !check ? (
          <p role="status" className="flex items-center gap-2">
            <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
            Checking this server…
          </p>
        ) : (
          <>
            <p className="font-semibold text-ink">
              {check.ready
                ? "No blockers found. Copying websites is not available yet; it comes in a later version."
                : "This website cannot move here yet."}
            </p>
            {check.findings.length > 0 && (
              <ul className="space-y-3">
                {check.findings.map((finding) => (
                  <li
                    key={finding.title}
                    className="flex flex-col items-start gap-2 sm:flex-row"
                  >
                    <Badge
                      tone={LEVELS[finding.level].tone}
                      className="shrink-0 sm:w-20 sm:justify-center"
                    >
                      {LEVELS[finding.level].label}
                    </Badge>
                    <div className="min-w-0 break-words">
                      <p className="font-semibold text-ink">{finding.title}</p>
                      <p>{finding.detail}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <div className="grid gap-5 sm:grid-cols-2">
              <Items title="Would move" items={check.moves} />
              <Items title="Set up again afterwards" items={check.setUpAgain} />
            </div>
            {check.requiredBytes !== null && (
              <p>
                Needs up to {formatBytes(check.requiredBytes)} here, counting old
                backups and caches in the site&apos;s home folder.
              </p>
            )}
          </>
        )}
      </CardBody>
    </Card>
  );
}

function Items({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <h4 className="font-semibold text-ink">{title}</h4>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}
