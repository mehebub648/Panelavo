"use client";

import React, { useState } from "react";
import { Download, ExternalLink, LoaderCircle } from "lucide-react";
import {
  connectApps,
  textParts,
  type ConnectApp,
  type ConnectStep,
} from "../../../apps/registry/connect-apps.mjs";
import { Button } from "@/components/ui/button";
import { CopyValue } from "@/components/ui/copy-value";
import { cn } from "@/lib/utils";

function StepText({ text }: { text: string }) {
  return (
    <>
      {textParts(text).map((part, index) =>
        part.kind === "bold" ? (
          <b key={index} className="text-slate-800">
            {part.text}
          </b>
        ) : part.kind === "code" ? (
          <code
            key={index}
            className="rounded bg-slate-100 px-1 py-0.5 text-[0.85em] text-slate-700"
          >
            {part.text}
          </code>
        ) : (
          part.text
        ),
      )}
    </>
  );
}

type PluginDownload = {
  onDownload: (client: NonNullable<ConnectStep["download"]>["client"]) => void;
  busy: boolean;
};

function Steps({
  app,
  download,
}: {
  app: ConnectApp;
  download?: PluginDownload;
}) {
  return (
    <>
      <ol className="space-y-5">
        {app.steps.map((step, index) => (
          <li key={step.text} className="flex gap-3">
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-panel-100 text-xs font-bold text-panel-700">
              {index + 1}
            </span>
            <div className="min-w-0 flex-1 pt-0.5 text-sm leading-6 text-slate-600">
              <p>
                <StepText text={step.text} />
              </p>
              {step.link ? (
                <Button asChild className="mt-3">
                  <a
                    href={step.link.href}
                    target={
                      step.link.href.startsWith("https:") ? "_blank" : undefined
                    }
                    rel="noopener noreferrer"
                  >
                    {step.link.label}
                    <ExternalLink className="h-4 w-4" aria-hidden="true" />
                  </a>
                </Button>
              ) : null}
              {step.download && download ? (
                <Button
                  type="button"
                  className="mt-3"
                  disabled={download.busy}
                  onClick={() => download.onDownload(step.download!.client)}
                >
                  {download.busy ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                  ) : (
                    <Download className="h-4 w-4" aria-hidden="true" />
                  )}
                  {step.download.label}
                </Button>
              ) : null}
              {step.copy ? (
                <CopyValue
                  value={step.copy}
                  className="mt-2 w-full justify-between rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-700 hover:border-panel-300"
                >
                  <span className="whitespace-pre-wrap break-all">
                    {step.copy}
                  </span>
                </CopyValue>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      {app.note ? (
        <p className="mt-5 text-xs leading-5 text-slate-500">
          <StepText text={app.note} />
        </p>
      ) : null}
    </>
  );
}

/** Pick an AI app, then follow its few steps. With `download` the plugin comes first. */
export function ConnectApps({
  url,
  download,
}: {
  url: string;
  download?: PluginDownload;
}) {
  const apps = connectApps(url, { plugin: Boolean(download) });
  const [selected, setSelected] = useState(apps[0].id);
  const app = apps.find((item) => item.id === selected) ?? apps[0];
  return (
    <div className="grid gap-6 p-5 sm:p-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <div
        role="group"
        aria-label="Your AI app"
        className="grid grid-cols-2 content-start gap-2 lg:grid-cols-1"
      >
        {apps.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={item.id === app.id}
            onClick={() => setSelected(item.id)}
            className={cn(
              "rounded-xl border px-3.5 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-panel-500",
              item.id === app.id
                ? "border-panel-500 bg-panel-50"
                : "border-slate-200 bg-white hover:border-panel-300",
            )}
          >
            <span className="block text-sm font-semibold text-slate-800">
              {item.name}
            </span>
            <span className="block text-xs text-slate-500">{item.hint}</span>
          </button>
        ))}
      </div>
      <section aria-label={`Connect ${app.name}`} className="min-w-0">
        <h4 className="mb-4 font-semibold text-ink">Connect {app.name}</h4>
        <Steps app={app} download={download} />
      </section>
    </div>
  );
}
