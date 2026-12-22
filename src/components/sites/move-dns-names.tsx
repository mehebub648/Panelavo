"use client";

import { useCallback, useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { apiFetch } from "@/lib/api";
import type { MoveDns, MoveDnsName } from "@/server/moves/dns";

const STATES: Record<MoveDnsName["state"], { label: string; tone: BadgeTone }> =
  {
    done: { label: "Done", tone: "success" },
    old: { label: "Change", tone: "warning" },
    other: { label: "Elsewhere", tone: "warning" },
    missing: { label: "No record", tone: "warning" },
    proxied: { label: "Check", tone: "info" },
  };

/** Which names of the moved website still lead to the server it left. */
export function MoveDnsNames({ id }: { id: string }) {
  const url = `/api/site-moves/${id}/dns`;
  const [dns, setDns] = useState<MoveDns>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [ask, setAsk] = useState<MoveDnsName | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setError("");
      try {
        setDns(await apiFetch<MoveDns>(url, { signal }));
      } catch (reason) {
        if (!signal?.aborted)
          setError(
            reason instanceof Error ? reason.message : "DNS could not be checked.",
          );
      }
    },
    [url],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function point(item: MoveDnsName, confirmed: boolean) {
    setBusy(item.name);
    setError("");
    try {
      setDns(
        await apiFetch<MoveDns>(url, {
          body: {
            name: item.name,
            replace: confirmed && item.state === "other",
            removeIpv6: confirmed && item.ipv6.length > 0,
          },
        }),
      );
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "DNS could not be changed.",
      );
    } finally {
      setBusy("");
      setAsk(null);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold text-ink">
          {dns
            ? `Point the DNS records to ${dns.address}`
            : "Point the DNS records here"}
        </h4>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== ""}
          onClick={() => {
            setBusy("check");
            void load().finally(() => setBusy(""));
          }}
        >
          {busy === "check" && <LoaderCircle className="h-4 w-4 animate-spin" />}
          Check DNS
        </Button>
      </div>
      {!dns && !error && <p role="status">Checking DNS…</p>}
      {dns?.names.length === 0 && (
        <p>This website has no domain of its own, so there is nothing to change.</p>
      )}
      {dns && dns.names.length > 0 && (
        <ul className="divide-y divide-slate-100">
          {dns.names.map((item) => {
            const finished = item.state === "done" && !item.ipv6.length;
            return (
              <li
                key={item.name}
                className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center"
              >
                <Badge
                  tone={finished ? "success" : STATES[item.state].tone}
                  className="shrink-0 self-start sm:self-center"
                >
                  {finished || item.state !== "done"
                    ? STATES[item.state].label
                    : "IPv6"}
                </Badge>
                <div className="min-w-0 flex-1 break-words">
                  <p className="font-medium text-ink">{item.name}</p>
                  {!finished && (
                    <p>
                      {item.problem ??
                        (item.managed
                          ? item.current.length
                            ? `Its A record is ${item.current.join(", ")}.`
                            : "It has no A record."
                          : `${item.current.length ? `It leads to ${item.current.join(", ")}. ` : ""}Set its A record to ${dns.address} at your DNS provider.`)}
                      {item.ipv6.length > 0 &&
                        ` It also has the IPv6 address ${item.ipv6.join(", ")}, which leads elsewhere. Remove that AAAA record.`}
                    </p>
                  )}
                </div>
                {item.managed && !finished && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy !== ""}
                    onClick={() =>
                      item.state === "other" || item.ipv6.length
                        ? setAsk(item)
                        : void point(item, false)
                    }
                  >
                    {busy === item.name && (
                      <LoaderCircle className="h-4 w-4 animate-spin" />
                    )}
                    Change in Cloudflare
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      {ask && dns && (
        <ConfirmDialog
          title={`Change the DNS of ${ask.name}?`}
          message={[
            ask.state === "other"
              ? `Its A record ${ask.current.join(", ")} is replaced with ${dns.address}.`
              : ask.state === "done"
                ? ""
                : `Its A record becomes ${dns.address}.`,
            ask.ipv6.length
              ? `Its IPv6 record ${ask.ipv6.join(", ")} is deleted.`
              : "",
          ]
            .filter(Boolean)
            .join(" ")}
          confirmText="Change DNS"
          busy={busy !== ""}
          onConfirm={() => void point(ask, true)}
          onCancel={() => setAsk(null)}
        />
      )}
    </div>
  );
}
