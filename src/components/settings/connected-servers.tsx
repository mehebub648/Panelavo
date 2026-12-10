"use client";

import React, { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CardBody } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";

type Connection = {
  id: string;
  label: string;
  origin: string;
  status: string;
  fullAccess: boolean;
};
type Connections = { outgoing: Connection[]; incoming: Connection[] };
type Direction = keyof Connections;

async function update(apiBase: string, input: unknown) {
  const response = await fetch(`${apiBase}/api/connections`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  if (!result.success)
    throw new Error(
      result.error?.message || "The connection could not be updated.",
    );
  return result.data;
}

export function ConnectedServers({ apiBase = "" }: { apiBase?: string }) {
  const [connections, setConnections] = useState<Connections>({
    outgoing: [],
    incoming: [],
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [disconnecting, setDisconnecting] = useState<{
    connection: Connection;
    direction: Direction;
  } | null>(null);
  const load = useCallback(async () => {
    const response = await fetch(`${apiBase}/api/connections`, {
      cache: "no-store",
    });
    const result = await response.json();
    if (!result.success)
      throw new Error(
        result.error?.message || "Connections could not be loaded.",
      );
    setConnections(result.data);
    if (!apiBase)
      window.dispatchEvent(new Event("panelavo-connections-changed"));
  }, [apiBase]);
  useEffect(() => {
    void load().catch((reason) => setError(reason.message));
  }, [load]);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Connection failed.");
    } finally {
      setBusy(false);
    }
  }
  const empty = !connections.outgoing.length && !connections.incoming.length;
  return (
    <CardBody className="space-y-6">
      <div
        role="note"
        className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
      >
        <p className="font-semibold">Connecting new servers here is retired.</p>
        <p className="mt-1">
          Existing connections keep working until a later release removes them.
          To manage several servers with one sign-in, connect each server to
          your Panelavo Cloud account (Settings → Panelavo Cloud account), then
          use Switch server in the sidebar.
        </p>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
      {empty ? (
        <EmptyState title="No servers are connected." />
      ) : (
        (["outgoing", "incoming"] as const).map(
          (direction) =>
            connections[direction].length > 0 && (
              <div key={direction} className="space-y-3">
                <h4 className="text-sm font-semibold">
                  {direction === "outgoing"
                    ? "Servers you can switch to"
                    : "Servers allowed to manage this server"}
                </h4>
                {connections[direction].map((connection) => (
                  <ConnectionRow
                    key={connection.id}
                    connection={connection}
                    busy={busy}
                    onSave={(nickname) =>
                      void run(async () => {
                        await update(apiBase, {
                          action: "rename",
                          id: connection.id,
                          nickname,
                        });
                        await load();
                      })
                    }
                    onDisconnect={() =>
                      setDisconnecting({ connection, direction })
                    }
                  />
                ))}
              </div>
            ),
        )
      )}
      {disconnecting && (
        <ConfirmDialog
          title="Disconnect server"
          message={`This removes the connection with ${disconnecting.connection.label}. Websites and services do not change. New token connections are retired, so it cannot be connected again here.`}
          confirmText="Disconnect"
          confirmationPhrase="DISCONNECT SERVER"
          onCancel={() => setDisconnecting(null)}
          onConfirm={() => {
            const { connection, direction } = disconnecting;
            setDisconnecting(null);
            void run(async () => {
              await update(apiBase, {
                action: "disconnect",
                id: connection.id,
                direction,
                confirmation: "DISCONNECT SERVER",
              });
              await load();
              toast.success("Server disconnected");
            });
          }}
        />
      )}
    </CardBody>
  );
}

function ConnectionRow({
  connection,
  busy,
  onSave,
  onDisconnect,
}: {
  connection: Connection;
  busy: boolean;
  onSave: (value: string) => void;
  onDisconnect: () => void;
}) {
  const [nickname, setNickname] = useState(connection.label);
  return (
    <div className="rounded-xl border border-slate-200 p-3">
      <div className="flex flex-wrap gap-2">
        <Input
          aria-label={`Nickname for ${connection.origin}`}
          value={nickname}
          onChange={(event) => setNickname(event.target.value)}
          maxLength={100}
          className="min-w-0 flex-1"
        />
        <Button
          variant="outline"
          size="sm"
          disabled={busy || nickname === connection.label}
          onClick={() => onSave(nickname)}
        >
          Save name
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={onDisconnect}
        >
          Disconnect
        </Button>
      </div>
      <p className="mt-2 break-all text-xs text-slate-500">
        {connection.origin} · {connection.status}
      </p>
      {!connection.fullAccess && (
        <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Limited connection from an older release. It can no longer be
          upgraded; manage this server through Panelavo Cloud instead.
        </p>
      )}
    </div>
  );
}
