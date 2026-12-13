"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle, Save } from "lucide-react";
import { toast } from "sonner";
import { CardBody, CardFooter } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ServerProfile } from "@/server/settings/store";

export function ServerIdentityManager({
  initialProfile,
  serverIp,
}: {
  initialProfile: ServerProfile;
  serverIp: string;
}) {
  const router = useRouter();
  const [value, setValue] = useState(initialProfile);
  const [busy, setBusy] = useState(false);
  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const response = await fetch("/api/settings/server", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          nickname: value.nickname,
          expiresOn: value.expiresOn,
          location: value.location,
        }),
      });
      const result = await response.json();
      if (!result.success)
        throw new Error(
          result.error?.message || "Server settings could not be saved.",
        );
      setValue(result.data);
      toast.success("Server settings saved");
      router.refresh();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Server settings could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={save}>
      <CardBody className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <Label htmlFor="server-nickname">Server nickname</Label>
          <Input
            id="server-nickname"
            maxLength={60}
            placeholder={value.cloudLabel || "Production EU"}
            value={value.nickname}
            onChange={(event) =>
              setValue({ ...value, nickname: event.target.value })
            }
            className="mt-1.5"
          />
          <p className="mt-1.5 text-xs text-slate-500">
            Shown at the top of every page so you always know which server you are in.
            {value.cloudLabel
              ? ` Leave it empty to use the Panelavo Cloud label, “${value.cloudLabel}”.`
              : " Leave it empty to use this server's label in Panelavo Cloud."}
          </p>
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="server-location">Location</Label>
          <Input
            id="server-location"
            maxLength={120}
            placeholder={value.cloudLocation || "Frankfurt, Germany"}
            value={value.location}
            onChange={(event) =>
              setValue({ ...value, location: event.target.value })
            }
            className="mt-1.5"
          />
          <p className="mt-1.5 text-xs text-slate-500">
            Where the server physically is.
            {value.cloudLocation
              ? ` Leave it empty to use Panelavo Cloud's estimate from the IP address, “${value.cloudLocation}”.`
              : " Leave it empty to use Panelavo Cloud's estimate from the IP address once this server is connected there."}
          </p>
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="server-expiry">Server expiry date</Label>
          <div className="mt-1.5 flex flex-wrap gap-2">
            <Input
              id="server-expiry"
              type="date"
              value={value.expiresOn}
              onChange={(event) =>
                setValue({ ...value, expiresOn: event.target.value })
              }
              className="w-auto"
            />
            {value.expiresOn ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => setValue({ ...value, expiresOn: "" })}
              >
                Clear
              </Button>
            ) : null}
          </div>
          <p className="mt-1.5 text-xs text-slate-500">
            The last day this server is paid for. The dashboard counts down to
            it, warns in the last 60 days and alerts in the last 14. Move it
            when you renew.
          </p>
        </div>
        <div>
          <p className="text-sm font-semibold text-slate-700">Server IP</p>
          <p className="mt-1 font-mono text-sm text-slate-600">
            {serverIp || "Unknown"}
          </p>
        </div>
      </CardBody>
      <CardFooter>
        <Button type="submit" disabled={busy}>
          {busy ? (
            <LoaderCircle className="h-4 w-4 animate-spin" />
          ) : (
            <Save className="h-4 w-4" />
          )}
          Save
        </Button>
      </CardFooter>
    </form>
  );
}
