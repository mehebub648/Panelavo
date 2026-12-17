"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CheckCircle2,
  Globe2,
  LoaderCircle,
  Lock,
  Plus,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { isApexDomain } from "@/lib/domains";
import {
  DEFAULT_WWW_CANONICAL,
  effectiveWwwCanonical,
  type WwwCanonicalMode,
} from "@/lib/www-canonical";
import { normalizeDomain } from "@/schemas/sites";

type Meta = {
  id: number;
  category: string;
  aliases: string[];
  block: "none" | "error" | "redirect";
  redirectTo?: string;
  wwwCanonical?: Record<string, "apex" | "www" | "both">;
  wwwRedirects?: string[];
};
type DnsEntry = {
  name: string;
  ip: string | null;
  ips?: string[];
  pointed: boolean;
  publicIps?: string[];
  publicResolved?: boolean;
  managed?: boolean;
  originVerified?: boolean;
  proxied?: boolean;
  chain?: string[];
  providerError?: string;
};
type Data = {
  meta: Meta | null;
  serverIp: string;
  dns: DnsEntry[];
  warnings?: string[];
};

function dnsReadiness(entry: DnsEntry | undefined) {
  if (!entry) return "DNS status unavailable";
  if (entry.pointed)
    return entry.proxied
      ? "Cloudflare proxy · origin verified"
      : "Points directly here";
  if (entry.providerError) return `${entry.providerError} Retry in a moment.`;
  if (entry.originVerified && !entry.publicResolved)
    return "Origin is correct; waiting for public DNS";
  if (entry.originVerified)
    return "Origin is correct; public DNS points elsewhere";
  return entry.ip ? `Points to ${entry.ip}` : "No public DNS record";
}

export function DomainsManager({
  domain,
  canWrite,
}: {
  domain: string;
  canWrite: boolean;
}) {
  const router = useRouter();
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<string>("");
  const [pendingDns, setPendingDns] = useState<string[]>([]);
  const [aliasDraft, setAliasDraft] = useState("");
  const [preferredAddress, setPreferredAddress] =
    useState<WwwCanonicalMode>(DEFAULT_WWW_CANONICAL);
  const [includeWwwChoice, setIncludeWwwChoice] = useState<boolean | null>(
    null,
  );
  const [confirm, setConfirm] = useState<{
    title: string;
    message: string;
    onConfirm: () => void;
  } | null>(null);

  const base = `/api/sites/${encodeURIComponent(domain)}/domains`;

  const refresh = useCallback(async () => {
    setLoadError("");
    try {
      const result = await fetch(base, { cache: "no-store" }).then((r) =>
        r.json(),
      );
      if (!result.success)
        throw new Error(
          result.error?.message || "Domain settings could not be loaded.",
        );
      setData(result.data);
      setPendingDns((current) =>
        current.filter((name) =>
          (result.data as Data).dns.some(
            (entry) => entry.name === name && !entry.pointed,
          ),
        ),
      );
      return true;
    } catch (reason) {
      setLoadError(
        reason instanceof Error
          ? reason.message
          : "Domain settings could not be loaded.",
      );
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function checkDns() {
    setBusy("check-dns");
    try {
      if (await refresh())
        toast.success(
          "DNS status checked. No DNS records or certificates changed.",
        );
    } finally {
      setBusy("");
    }
  }

  async function act(
    body: Record<string, unknown>,
    key: string,
    success: string,
  ) {
    setBusy(key);
    try {
      const response = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!result.success)
        throw new Error(
          result.error?.message || "The change could not be applied.",
        );
      setData(result.data);
      for (const warning of (result.data.warnings as string[] | undefined) ??
        [])
        toast.warning(warning, { duration: 12000 });
      toast.success(success);
      router.refresh();
    } catch (reason) {
      toast.error(
        reason instanceof Error
          ? reason.message
          : "The change could not be applied.",
      );
    } finally {
      setBusy("");
    }
  }

  async function pointDns(targetDomain: string, currentIp: string | null) {
    setBusy(`dns-${targetDomain}`);
    try {
      // 1. Check DNS status to get zone and credential
      const getRes = await fetch(
        `/api/sites/${encodeURIComponent(targetDomain)}/dns`,
      ).then((r) => r.json());
      if (!getRes.success) throw new Error("Could not check DNS status.");

      const status = getRes.data;
      if (!status.zoneId || !status.credentialId) {
        throw new Error("No connected Cloudflare zone found for this domain.");
      }

      const doPoint = async (replace = false) => {
        setBusy(`dns-${targetDomain}`);
        try {
          const postRes = await fetch(
            `/api/sites/${encodeURIComponent(targetDomain)}/dns`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                zoneId: status.zoneId,
                credentialId: status.credentialId,
                replace,
                proxied: false,
              }),
            },
          );
          const postResult = await postRes.json();
          if (!postResult.success)
            throw new Error(
              postResult.error?.message || "Failed to update DNS",
            );

          setPendingDns((current) =>
            Array.from(new Set([...current, targetDomain])),
          );
          toast.success("DNS record saved. Checking public DNS…");
          await refresh();
        } catch (reason) {
          toast.error(
            reason instanceof Error ? reason.message : "Failed to update DNS",
          );
        } finally {
          setBusy("");
        }
      };

      if (currentIp && currentIp !== status.serverIp) {
        setConfirm({
          title: "Replace DNS Record",
          message: `An A record already points to ${currentIp}. Do you want to replace it to point to this server (${status.serverIp})?`,
          onConfirm: () => {
            setConfirm(null);
            void doPoint(true);
          },
        });
      } else {
        await doPoint(false);
      }
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to update DNS");
    } finally {
      setBusy("");
    }
  }

  if (loading)
    return (
      <div className="h-72 animate-pulse rounded-2xl border border-slate-200 bg-white" />
    );

  if (loadError && !data)
    return (
      <div className="rounded-2xl border border-red-200 bg-red-50 p-6 text-sm text-red-800">
        <p className="flex items-center gap-2 font-semibold">
          <TriangleAlert className="h-5 w-5" /> Domain settings unavailable
        </p>
        <p className="mt-2">{loadError}</p>
        <Button
          className="mt-4"
          size="sm"
          variant="outline"
          onClick={() => {
            setLoading(true);
            void refresh();
          }}
        >
          <RefreshCw className="h-4 w-4" /> Retry
        </Button>
      </div>
    );

  const meta = data?.meta ?? null;
  const dnsFor = (name: string) =>
    data?.dns.find((entry) => entry.name === name);
  const normalizedAliasDraft = normalizeDomain(aliasDraft);
  const canOfferWww =
    normalizedAliasDraft.length > 0 &&
    normalizedAliasDraft.includes(".") &&
    !normalizedAliasDraft.startsWith("www.");
  const includeWww =
    canOfferWww && (includeWwwChoice ?? isApexDomain(normalizedAliasDraft));

  if (!meta)
    return (
      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-800">
        <p className="flex items-center gap-2 font-semibold">
          <TriangleAlert className="h-5 w-5" /> No domain metadata
        </p>
        <p className="mt-2">
          This website was created outside the panel&apos;s id scheme, so alias
          and system-domain management is not available for it.
        </p>
      </div>
    );

  const systemDns = dnsFor(domain);
  return (
    <div className="w-full space-y-5">
      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <span>{loadError}</span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== ""}
            onClick={() => void checkDns()}
          >
            <RefreshCw className="h-4 w-4" /> Retry
          </Button>
        </div>
      )}
      {/* Alias domains */}
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-card">
        <div className="flex items-center gap-3 border-b border-slate-100 bg-slate-50/60 px-5 py-4 sm:px-6">
          <span className="grid h-10 w-10 place-items-center rounded-xl bg-emerald-50 text-emerald-600">
            <Plus className="h-5 w-5" />
          </span>
          <div>
            <h3 className="font-bold">Your domains</h3>
            <p className="text-sm text-slate-500">
              Customer-facing domains served by this website as aliases.
            </p>
          </div>
        </div>
        <div className="space-y-4 p-5 sm:p-6">
          {canWrite && (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                const alias = normalizedAliasDraft;
                if (!alias) return;
                setAliasDraft("");
                setIncludeWwwChoice(null);
                void act(
                  {
                    action: "add-alias",
                    domain: alias,
                    includeWww,
                    ...(includeWww ? { preferredAddress } : {}),
                  },
                  "add",
                  includeWww
                    ? `${alias} and www.${alias} added`
                    : `${alias} added`,
                );
              }}
            >
              <div className="flex gap-2">
                <Input
                  value={aliasDraft}
                  onChange={(event) => {
                    setAliasDraft(event.target.value);
                    setIncludeWwwChoice(null);
                  }}
                  placeholder="example.com"
                  autoComplete="off"
                />
                <Button
                  type="submit"
                  disabled={busy !== "" || !aliasDraft.trim()}
                >
                  {busy === "add" ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                  ) : (
                    <Plus className="h-4 w-4" />
                  )}
                  Add domain
                </Button>
              </div>
              {canOfferWww && (
                <label className="flex items-start gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 accent-panel-600"
                    checked={includeWww}
                    onChange={(event) =>
                      setIncludeWwwChoice(event.target.checked)
                    }
                  />
                  <span>
                    Also serve <b>www.{normalizedAliasDraft}</b>. Panelavo will
                    configure DNS and SSL for both addresses.
                  </span>
                </label>
              )}
              {canOfferWww && includeWww && (
                <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
                  <span>Preferred address</span>
                  <Select
                    
                    aria-label="Preferred address for the new domain"
                    className="w-full sm:w-auto sm:min-w-64"
                    value={preferredAddress}
                    onChange={(event) =>
                      setPreferredAddress(event.target.value as WwwCanonicalMode)
                    }
                  >
                    <option value="apex">Redirect www to the bare domain</option>
                    <option value="www">Redirect the bare domain to www</option>
                    <option value="both">Keep both addresses</option>
                  </Select>
                </div>
              )}
            </form>
          )}
          {meta.aliases.length === 0 ? (
            <p className="rounded-xl bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">
              No domains added yet — the website is reachable on its system
              domain.
            </p>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-xl border border-slate-100">
              {meta.aliases.map((alias) => {
                const dns = dnsFor(alias);
                return (
                  <li
                    key={alias}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
                  >
                    <span className="break-all font-medium text-slate-800">
                      {alias}
                    </span>
                    <span className="flex items-center gap-2">
                      {dns?.pointed ? (
                        <span className="flex items-center gap-1.5 text-emerald-600">
                          <CheckCircle2 className="h-4 w-4" />
                          {dnsReadiness(dns)}
                        </span>
                      ) : (
                        <div className="flex items-center gap-3">
                          <span className="flex items-center gap-1.5 text-amber-600">
                            <TriangleAlert className="h-4 w-4" />
                            {pendingDns.includes(alias) && !dns?.providerError
                              ? "DNS record saved — waiting for verification"
                              : dnsReadiness(dns)}
                          </span>
                          {canWrite && !dns?.providerError && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 border-amber-200 text-xs text-amber-700 hover:bg-amber-50"
                              disabled={busy !== ""}
                              onClick={() => pointDns(alias, dns?.ip ?? null)}
                            >
                              {busy === `dns-${alias}` ? (
                                <LoaderCircle className="mr-1.5 h-3 w-3 animate-spin" />
                              ) : null}
                              Point to this server
                            </Button>
                          )}
                        </div>
                      )}
                      {canWrite && (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Remove ${alias}`}
                          disabled={busy !== ""}
                          onClick={() =>
                            setConfirm({
                              title: "Remove domain",
                              message: `Stop serving ${alias} from this website? DNS records at your provider will not be changed.`,
                              onConfirm: () => {
                                setConfirm(null);
                                void act(
                                  { action: "remove-alias", domain: alias },
                                  `remove-${alias}`,
                                  `${alias} removed`,
                                );
                              },
                            })
                          }
                        >
                          {busy === `remove-${alias}` ? (
                            <LoaderCircle className="h-4 w-4 animate-spin" />
                          ) : (
                            <Trash2 className="h-4 w-4 text-red-500" />
                          )}
                        </Button>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {/* System domain */}
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-card">
        <div className="flex items-center gap-3 border-b border-slate-100 bg-slate-50/60 px-5 py-4 sm:px-6">
          <span className="grid h-10 w-10 place-items-center rounded-xl bg-panel-50 text-panel-600">
            <Globe2 className="h-5 w-5" />
          </span>
          <div>
            <h3 className="font-bold">System domain</h3>
            <p className="text-sm text-slate-500">
              Site id {meta.id} · category {meta.category}
            </p>
          </div>
        </div>
        <div className="space-y-4 p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 px-4 py-3 text-sm">
            <b className="break-all">{domain}</b>
            {systemDns?.pointed ? (
              <span className="flex items-center gap-1.5 font-medium text-emerald-600">
                <CheckCircle2 className="h-4 w-4" />
                {dnsReadiness(systemDns)}
              </span>
            ) : (
              <span className="flex items-center gap-1.5 font-medium text-amber-600">
                <TriangleAlert className="h-4 w-4" />
                {dnsReadiness(systemDns)}
              </span>
            )}
          </div>
          <div>
            <Label htmlFor="blockMode">
              When someone opens the system domain
            </Label>
            <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
              <Select
                id="blockMode"
                value={meta.block}
                disabled={!canWrite || busy !== ""}
                onChange={(event) => {
                  const block = event.target.value as Meta["block"];
                  void act(
                    { action: "set-block", block, redirectTo: meta.redirectTo },
                    "block",
                    "System domain behavior saved",
                  );
                }}
                className="sm:max-w-xs"
              >
                <option value="none">Serve the website normally</option>
                <option value="error" disabled={!meta.aliases.length}>
                  Block with an error (403)
                </option>
                <option value="redirect" disabled={!meta.aliases.length}>
                  Redirect to one of your domains
                </option>
              </Select>
              {meta.block === "redirect" && (
                <Select
                  aria-label="Redirect target"
                  value={meta.redirectTo ?? meta.aliases[0] ?? ""}
                  disabled={!canWrite || busy !== ""}
                  onChange={(event) =>
                    void act(
                      {
                        action: "set-block",
                        block: "redirect",
                        redirectTo: event.target.value,
                      },
                      "block",
                      "Redirect target saved",
                    )
                  }
                  className="sm:max-w-xs"
                >
                  {meta.aliases.map((alias) => (
                    <option key={alias} value={alias}>
                      {alias}
                    </option>
                  ))}
                </Select>
              )}
            </div>
            <p className="mt-1.5 text-xs text-slate-400">
              {meta.aliases.length
                ? "Blocking only affects the system domain — your own domains keep working."
                : "Add one of your own domains below to enable blocking or redirecting."}
            </p>
          </div>
        </div>
      </section>

      {/* SSL */}
      {meta.aliases
        .filter(
          (name) =>
            !name.startsWith("www.") && meta.aliases.includes(`www.${name}`),
        )
        .map((name) => (
          <section
            key={name}
            className="rounded-2xl border border-slate-200 bg-white p-5 shadow-card sm:p-6"
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <span>
                <span className="block font-bold">
                  Preferred public address
                </span>
                <span className="mt-1 block text-sm text-slate-500">
                  Choose the address visitors should keep. Redirects preserve
                  the page path and query. Both addresses remain secured.
                </span>
              </span>
              <Select
                aria-label={`Preferred address for ${name}`}
                className="w-full sm:w-auto sm:min-w-64"
                value={effectiveWwwCanonical(meta)[name] ?? "both"}
                disabled={!canWrite || busy !== ""}
                onChange={(event) =>
                  void act(
                    {
                      action: "set-www-canonical",
                      domain: name,
                      mode: event.target.value,
                    },
                    `www-${name}`,
                    "Preferred address updated",
                  )
                }
              >
                <option value="apex">Use {name}</option>
                <option value="www">Use www.{name}</option>
                <option value="both">Keep both addresses</option>
              </Select>
            </div>
          </section>
        ))}
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-card">
        <div className="flex items-center gap-3 border-b border-slate-100 bg-slate-50/60 px-5 py-4 sm:px-6">
          <span className="grid h-10 w-10 place-items-center rounded-xl bg-violet-50 text-violet-600">
            <Lock className="h-5 w-5" />
          </span>
          <div>
            <h3 className="font-bold">HTTPS readiness</h3>
            <p className="text-sm text-slate-500">
              Check every served address and update one trusted certificate.
            </p>
          </div>
        </div>
        <div className="space-y-4 p-5 sm:p-6">
          <div className="rounded-xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
            Panelavo includes the system domain and every address listed above
            that points to this server. Addresses still waiting for DNS remain
            attached and are reported clearly.
          </div>
          {pendingDns.some((name) => dnsFor(name)?.pointed === false) && (
            <p role="status" className="text-sm text-amber-700">
              DNS records saved — waiting for verification. Use Check DNS status
              to check again.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              disabled={busy !== ""}
              onClick={() => void checkDns()}
            >
              {busy === "check-dns" ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              Check DNS status
            </Button>
            {canWrite && (
              <Button
                disabled={busy !== ""}
                onClick={() =>
                  void act(
                    { action: "ensure-ssl" },
                    "ensure-ssl",
                    "DNS and HTTPS setup finished — review any warnings",
                  )
                }
              >
                {busy === "ensure-ssl" ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                ) : (
                  <Lock className="h-4 w-4" />
                )}
                Configure DNS &amp; HTTPS
              </Button>
            )}
          </div>
          <p className="text-sm text-slate-500">
            Check DNS status only reads the current DNS configuration. Configure
            DNS &amp; HTTPS can create missing records in connected Cloudflare
            zones and issue or update the certificate for ready addresses.
            Existing DNS conflicts require a separate change. Certificate
            issuance can take up to a minute.
          </p>
        </div>
      </section>

      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          message={confirm.message}
          onConfirm={confirm.onConfirm}
          onCancel={() => setConfirm(null)}
        />
      )}
    </div>
  );
}
