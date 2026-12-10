"use client";

import { apiFetch } from "@/lib/api";
import { useState } from "react";
import { LoaderCircle, RefreshCw, RotateCcw, Send, Save } from "lucide-react";
import { CardBody } from "@/components/ui/card";
import { toast } from "sonner";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatRelative } from "@/lib/format";
import {
  NOTIFICATION_TOPICS,
  type NotificationTopicId,
} from "@/lib/notification-topics";
import type { NotificationDelivery } from "@/server/notifications/history";

export type PublicNotificationSettings = {
  smtp: {
    enabled: boolean;
    host: string;
    port: number;
    secure: boolean;
    username: string;
    password: string;
    hasPassword: boolean;
    from: string;
    to: string;
  };
  webhook: { enabled: boolean; url: string };
  mutedTopics?: NotificationTopicId[];
} | null;

const TOPIC_GROUPS = ["Websites", "Server", "Security"] as const;

const SEVERITY_TONES: Record<NotificationDelivery["severity"], BadgeTone> = {
  critical: "danger",
  warning: "warning",
  recovery: "success",
  info: "info",
};

const CHANNEL_LABELS = { email: "Email", webhook: "Webhook" } as const;

function hasFailure(delivery: NotificationDelivery) {
  return Object.values(delivery.channels).some(
    (channel) => channel?.status === "failed",
  );
}

export function NotificationManager({
  initialSettings,
  initialDeliveries = [],
  apiBase = "",
}: {
  initialSettings: PublicNotificationSettings;
  initialDeliveries?: NotificationDelivery[];
  apiBase?: string;
}) {
  const [form, setForm] = useState({
    smtp: initialSettings?.smtp ?? {
      enabled: false,
      host: "",
      port: 587,
      secure: false,
      username: "",
      password: "",
      hasPassword: false,
      from: "",
      to: "",
    },
    webhook: initialSettings?.webhook ?? { enabled: false, url: "" },
  });
  const [muted, setMuted] = useState<NotificationTopicId[]>(
    initialSettings?.mutedTopics ?? [],
  );
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [configured, setConfigured] = useState(Boolean(initialSettings));
  const [deliveries, setDeliveries] = useState(initialDeliveries);
  const [historyBusy, setHistoryBusy] = useState<string | null>(null);

  function request(method: "PUT" | "POST", body?: unknown) {
    return apiFetch<{ smtp: { hasPassword: boolean } }>(
      `${apiBase}/api/notifications/settings`,
      { method, body, errorMessage: "Notification operation failed." },
    );
  }
  async function refresh() {
    setHistoryBusy("refresh");
    try {
      const result = await apiFetch<{ deliveries: NotificationDelivery[] }>(
        `${apiBase}/api/notifications/deliveries`,
        { errorMessage: "Could not load the notification history." },
      );
      setDeliveries(result.deliveries);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not load the history.",
      );
    } finally {
      setHistoryBusy(null);
    }
  }
  async function save() {
    setBusy("save");
    try {
      const saved = await request("PUT", {
        smtp: { ...form.smtp, hasPassword: undefined },
        webhook: form.webhook,
        mutedTopics: muted,
      });
      setForm((current) => ({
        ...current,
        smtp: {
          ...current.smtp,
          password: "",
          hasPassword: saved.smtp.hasPassword,
        },
      }));
      setConfigured(true);
      toast.success("Notifications saved");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not save channels.",
      );
    } finally {
      setBusy(null);
    }
  }
  async function test() {
    setBusy("test");
    try {
      await request("POST");
      toast.success("Test notification delivered");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Test delivery failed.",
      );
    } finally {
      setBusy(null);
      void refresh();
    }
  }
  async function retry(id: string) {
    setHistoryBusy(id);
    try {
      const updated = await apiFetch<NotificationDelivery>(
        `${apiBase}/api/notifications/deliveries`,
        {
          body: { id },
          errorMessage: "The notification could not be sent again.",
        },
      );
      setDeliveries((current) =>
        current.map((item) => (item.id === id ? updated : item)),
      );
      if (hasFailure(updated)) toast.error("A channel failed again");
      else toast.success("Notification sent");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The retry failed.");
    } finally {
      setHistoryBusy(null);
    }
  }
  const smtp = (key: string, value: unknown) =>
    setForm((current) => ({
      ...current,
      smtp: { ...current.smtp, [key]: value },
    }));
  const toggleTopic = (id: NotificationTopicId, enabled: boolean) =>
    setMuted((current) =>
      enabled ? current.filter((item) => item !== id) : [...current, id],
    );

  return (
    <CardBody className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            checked={form.smtp.enabled}
            onChange={(event) => smtp("enabled", event.target.checked)}
          />{" "}
          Enable SMTP email
        </label>
        <div>
          <Label>SMTP host</Label>
          <Input
            value={form.smtp.host}
            onChange={(event) => smtp("host", event.target.value)}
          />
        </div>
        <div>
          <Label>Port</Label>
          <Input
            type="number"
            min={1}
            max={65535}
            value={form.smtp.port}
            onChange={(event) => smtp("port", Number(event.target.value))}
          />
        </div>
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            checked={form.smtp.secure}
            onChange={(event) => smtp("secure", event.target.checked)}
          />{" "}
          Implicit TLS
        </label>
        <div>
          <Label>Username</Label>
          <Input
            value={form.smtp.username}
            onChange={(event) => smtp("username", event.target.value)}
          />
        </div>
        <div>
          <Label>Password</Label>
          <Input
            type="password"
            value={form.smtp.password}
            placeholder={
              form.smtp.hasPassword ? "Leave blank to keep existing" : ""
            }
            onChange={(event) => smtp("password", event.target.value)}
          />
        </div>
        <div>
          <Label>From address</Label>
          <Input
            type="email"
            value={form.smtp.from}
            onChange={(event) => smtp("from", event.target.value)}
          />
        </div>
        <div>
          <Label>Recipient</Label>
          <Input
            type="email"
            value={form.smtp.to}
            onChange={(event) => smtp("to", event.target.value)}
          />
        </div>
      </div>
      <div className="grid gap-4 border-t border-slate-100 pt-5 sm:grid-cols-[auto_1fr] sm:items-end">
        <label className="flex h-10 items-center gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            checked={form.webhook.enabled}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                webhook: { ...current.webhook, enabled: event.target.checked },
              }))
            }
          />{" "}
          Enable webhook
        </label>
        <div>
          <Label>HTTPS webhook URL</Label>
          <Input
            type="url"
            value={form.webhook.url}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                webhook: { ...current.webhook, url: event.target.value },
              }))
            }
            placeholder="Slack, Discord, Telegram proxy, or generic receiver"
          />
        </div>
      </div>
      <fieldset className="border-t border-slate-100 pt-5">
        <legend className="sr-only">Alerts</legend>
        <h3 className="text-sm font-semibold text-slate-900">Alerts</h3>
        <p className="mt-0.5 text-xs text-slate-500">
          Choose which events notify the channels above. Test notifications
          always send.
        </p>
        <div className="mt-3 grid gap-4 sm:grid-cols-3">
          {TOPIC_GROUPS.map((group) => (
            <div key={group}>
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                {group}
              </p>
              <ul className="mt-2 space-y-2">
                {NOTIFICATION_TOPICS.filter(
                  (topic) => topic.group === group,
                ).map((topic) => (
                  <li key={topic.id}>
                    <label className="flex items-start gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={!muted.includes(topic.id)}
                        onChange={(event) =>
                          toggleTopic(topic.id, event.target.checked)
                        }
                      />
                      {topic.label}
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button disabled={Boolean(busy)} onClick={() => void save()}>
          {busy === "save" ? (
            <LoaderCircle className="h-4 w-4 animate-spin" />
          ) : (
            <Save className="h-4 w-4" />
          )}
          Save notifications
        </Button>
        <Button
          variant="outline"
          disabled={Boolean(busy) || !configured}
          onClick={() => void test()}
        >
          {busy === "test" ? (
            <LoaderCircle className="h-4 w-4 animate-spin" />
          ) : (
            <Send className="h-4 w-4" />
          )}
          Send test
        </Button>
      </div>
      <section
        aria-labelledby="notification-history-title"
        className="border-t border-slate-100 pt-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3
              id="notification-history-title"
              className="text-sm font-semibold text-slate-900"
            >
              Recent deliveries
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              The newest notifications. A failed channel is tried again after 1
              and 5 minutes.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={historyBusy !== null}
            onClick={() => void refresh()}
          >
            <RefreshCw
              className={`h-4 w-4${historyBusy === "refresh" ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
        </div>
        {deliveries.length === 0 ? (
          <p className="mt-3 text-sm text-slate-500">
            No notifications have been sent yet.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-slate-100 rounded-lg border border-slate-200">
            {deliveries.map((delivery) => (
              <li
                key={delivery.id}
                className="flex flex-col gap-2 p-3 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-900">
                    <Badge tone={SEVERITY_TONES[delivery.severity]}>
                      {delivery.severity}
                    </Badge>
                    <span className="break-words">{delivery.title}</span>
                  </p>
                  <p className="text-xs text-slate-500">
                    {formatRelative(delivery.occurredAt)}
                    {delivery.site ? ` · ${delivery.site}` : ""}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {(["email", "webhook"] as const).map((channel) => {
                      const state = delivery.channels[channel];
                      if (!state) return null;
                      return (
                        <Badge
                          key={channel}
                          tone={state.status === "sent" ? "success" : "danger"}
                        >
                          {CHANNEL_LABELS[channel]}: {state.status}
                          {state.attempts > 1
                            ? ` after ${state.attempts} tries`
                            : ""}
                        </Badge>
                      );
                    })}
                  </div>
                  {(["email", "webhook"] as const).map((channel) => {
                    const state = delivery.channels[channel];
                    return state?.status === "failed" && state.error ? (
                      <p
                        key={channel}
                        className="break-words text-xs text-red-700"
                      >
                        {CHANNEL_LABELS[channel]}: {state.error}
                      </p>
                    ) : null;
                  })}
                </div>
                {hasFailure(delivery) &&
                  (delivery.retryAt ? (
                    <p className="shrink-0 text-xs text-slate-500">
                      Next try {formatRelative(delivery.retryAt)}
                    </p>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      className="shrink-0"
                      disabled={historyBusy !== null}
                      aria-label={`Retry ${delivery.title}`}
                      onClick={() => void retry(delivery.id)}
                    >
                      {historyBusy === delivery.id ? (
                        <LoaderCircle className="h-4 w-4 animate-spin" />
                      ) : (
                        <RotateCcw className="h-4 w-4" />
                      )}
                      Retry
                    </Button>
                  ))}
              </li>
            ))}
          </ul>
        )}
      </section>
    </CardBody>
  );
}
