"use client";

import { useEffect, useState } from "react";
import { ArrowRightLeft, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CardBody, CollapsibleCard } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { formatRelative } from "@/lib/format";
import type { OutgoingMove } from "@/server/moves/service";

/** Old server's side: sends this website's description to the new server. */
export function MoveSite({ domain }: { domain: string }) {
  const url = `/api/sites/${encodeURIComponent(domain)}/move`;
  const [move, setMove] = useState<OutgoingMove | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<OutgoingMove | null>(url, { signal: controller.signal })
      .then(setMove)
      .catch(() => undefined);
    return () => controller.abort();
  }, [url]);

  async function run(action: () => Promise<OutgoingMove | null>) {
    setBusy(true);
    setError("");
    try {
      setMove(await action());
      setCode("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The request failed.");
    } finally {
      setBusy(false);
    }
  }
  const send = (body: { code?: string }) =>
    run(() => apiFetch<OutgoingMove | null>(url, { body }));

  return (
    <CollapsibleCard
      icon={ArrowRightLeft}
      title="Move to another server"
      description="Check whether another Panelavo server can take this website."
    >
      <CardBody className="space-y-4 text-sm text-slate-600">
        {move ? (
          <>
            <p>
              Details sent to{" "}
              <a
                href={`${move.origin}/sites/receive`}
                target="_blank"
                rel="noreferrer"
                className="font-semibold text-panel-700 hover:underline"
              >
                {move.origin}
              </a>{" "}
              {formatRelative(move.sentAt)}. Open that page to see the result. It
              must show the match code{" "}
              <strong className="font-mono text-ink">{move.matchCode}</strong>.
            </p>
            <div className="flex flex-wrap gap-3">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void send({})}
              >
                {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
                Send details again
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await apiFetch(url, { method: "DELETE", body: {} });
                    return null;
                  })
                }
              >
                Forget this server
              </Button>
            </div>
          </>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void send({ code: code.trim() });
            }}
          >
            <p>
              On the new server, open <strong>Websites</strong>, choose{" "}
              <strong>Receive a website</strong> and copy its move code. This only
              sends the website&apos;s settings, names and sizes. No files,
              passwords or environment values are sent, and nothing changes here.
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
              {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
              {busy ? "Reading and sending…" : "Send details"}
            </Button>
          </form>
        )}
        {error && (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        )}
      </CardBody>
    </CollapsibleCard>
  );
}
