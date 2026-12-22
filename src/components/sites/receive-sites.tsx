"use client";

import { useState } from "react";
import { ArrowRightLeft, LoaderCircle } from "lucide-react";
import { ReceivedMove } from "@/components/sites/received-move";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { CopyValue } from "@/components/ui/copy-value";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/ui/page-header";
import { apiFetch } from "@/lib/api";
import { SITE_TYPE_LABELS, formatRelative } from "@/lib/format";
import { usePolling } from "@/lib/use-polling";
import type { IncomingMove } from "@/server/moves/service";

export type MoveCardProps = {
  move: IncomingMove;
  busy: boolean;
  /** Carries out a step; resolves to false when it was refused. */
  onStep: (body: Record<string, unknown>) => Promise<boolean>;
  onRemove: () => void;
};

/** New server's side: move codes, and every step of each move. */
export function ReceiveSites({ initialMoves }: { initialMoves: IncomingMove[] }) {
  const [moves, setMoves] = useState(initialMoves);
  const [busy, setBusy] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});

  usePolling(
    async () => {
      const next = await apiFetch<IncomingMove[]>("/api/site-moves");
      setMoves(next);
      return next.some((item) => item.move?.busy);
    },
    moves.some(
      ({ offer, move }) =>
        !offer || (move && !["cancelled", "closed"].includes(move.state)),
    ),
    { intervalMs: 3_000, maxIntervalMs: 20_000, backoff: 1.3 },
  );

  async function run(key: string, action: () => Promise<void>) {
    setBusy(key);
    setErrors((current) => ({ ...current, [key]: "" }));
    try {
      await action();
      return true;
    } catch (reason) {
      setErrors((current) => ({
        ...current,
        [key]: reason instanceof Error ? reason.message : "The request failed.",
      }));
      return false;
    } finally {
      setBusy("");
    }
  }
  const create = () =>
    run("new", async () => {
      const move = await apiFetch<IncomingMove>("/api/site-moves", { body: {} });
      setMoves((current) => [move, ...current]);
    });
  const remove = (id: string) =>
    run(id, async () => {
      await apiFetch(`/api/site-moves/${id}`, { method: "DELETE", body: {} });
      setMoves((current) => current.filter((move) => move.id !== id));
    });
  const step = (id: string) => (body: Record<string, unknown>) =>
    run(id, async () => {
      const next = await apiFetch<IncomingMove>(`/api/site-moves/${id}`, {
        body,
      });
      setMoves((current) =>
        current.map((move) => (move.id === id ? next : move)),
      );
    });

  return (
    <div className="w-full space-y-5">
      <PageHeader
        title="Receive a website"
        description="Move a website here from another Panelavo server, with its files, databases, passwords and settings. It keeps running there until you switch it."
        actions={
          <Button
            type="button"
            disabled={busy !== ""}
            onClick={() => void create()}
          >
            Create move code
          </Button>
        }
      />
      {errors.new && (
        <p role="alert" className="text-sm text-red-700">
          {errors.new}
        </p>
      )}
      {moves.length === 0 && (
        <EmptyState
          icon={ArrowRightLeft}
          title="No website is waiting"
          description="Create a move code, then paste it on the old server under the website's Settings, in Move to another server."
        />
      )}
      {moves.map((move) => {
        const props: MoveCardProps = {
          move,
          busy: busy !== "",
          onStep: step(move.id),
          onRemove: () => void remove(move.id),
        };
        return (
          <Card key={move.id}>
            {!move.offer ? (
              <WaitingCode {...props} />
            ) : move.move ? (
              <ReceivedMove {...props} offer={move.offer} root={move.move} />
            ) : (
              <OfferedMove {...props} offer={move.offer} />
            )}
            {errors[move.id] && (
              <p role="alert" className="px-5 pb-5 text-sm text-red-700 sm:px-6">
                {errors[move.id]}
              </p>
            )}
          </Card>
        );
      })}
    </div>
  );
}

function WaitingCode({ move, busy, onRemove }: MoveCardProps) {
  return (
    <>
      <CardHeader
        title="Waiting for a website"
        description={`Created ${formatRelative(move.createdAt)}. The code works for 24 hours and for one website.`}
        actions={
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onRemove}
          >
            Remove
          </Button>
        }
      />
      <CardBody className="space-y-3 text-sm text-slate-600">
        <p>
          On the old server, open the website&apos;s <strong>Settings</strong>, then{" "}
          <strong>Move to another server</strong>, and paste this code:
        </p>
        <CopyValue
          value={move.code ?? ""}
          className="break-all font-mono text-xs text-ink"
        >
          {move.code}
        </CopyValue>
      </CardBody>
    </>
  );
}

/** A website that was offered; the match code proves which server offered it. */
function OfferedMove({
  offer,
  busy,
  onStep,
  onRemove,
}: MoveCardProps & { offer: NonNullable<IncomingMove["offer"]> }) {
  const [code, setCode] = useState("");
  const { website } = offer;
  const endpoints = website.websites.length - 1;
  return (
    <>
      <CardHeader
        className="break-words [&>div:first-child]:basis-60"
        title={website.label || website.aliases[0] || website.domain}
        description={`${SITE_TYPE_LABELS[website.type]} website${endpoints ? ` with ${endpoints} project endpoint${endpoints === 1 ? "" : "s"}` : ""}, offered by ${offer.origin} (${offer.address}) ${formatRelative(offer.receivedAt)}`}
        actions={
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onRemove}
          >
            Remove
          </Button>
        }
      />
      <CardBody>
        <form
          className="space-y-3 text-sm text-slate-600"
          onSubmit={(event) => {
            event.preventDefault();
            void onStep({ action: "begin", matchCode: code });
          }}
        >
          <p>
            The old server shows a match code under the website&apos;s{" "}
            <strong>Settings</strong>, in <strong>Move to another server</strong>.
            Type it here to confirm that both servers are yours. Nothing is copied
            before you have seen the check.
          </p>
          <div className="max-w-sm">
            <Label htmlFor={`match-${offer.receivedAt}`}>Match code</Label>
            <Input
              id={`match-${offer.receivedAt}`}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={60}
              className="mt-1 font-mono uppercase"
            />
          </div>
          <Button type="submit" disabled={busy || !code.trim()}>
            {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
            Connect and check
          </Button>
        </form>
      </CardBody>
    </>
  );
}
