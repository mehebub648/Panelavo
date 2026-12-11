"use client";

import React, { useEffect, useId, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Globe2, Search } from "lucide-react";
import { apiFetch } from "@/lib/api";
import {
  paletteResults,
  type PaletteCommand,
  type PaletteResult,
  type PaletteSite,
} from "@/lib/command-palette";
import { cn } from "@/lib/utils";
import { SITE_GROUP_ICONS } from "@/components/sites/site-section-nav";
import { useDialogFocus } from "@/components/ui/use-dialog-focus";

type PaletteProps = {
  onClose: () => void;
  pages: PaletteCommand[];
  actions: PaletteCommand[];
  /** The website being viewed, whose sections match without naming it. */
  currentDomain?: string;
};

/**
 * Ctrl+K / ⌘K search over panel pages, websites and website sections. The
 * website list loads each time the palette opens; the last list stays shown
 * meanwhile.
 */
export function CommandPalette({
  open,
  ...props
}: PaletteProps & { open: boolean }) {
  const [sites, setSites] = useState<PaletteSite[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    apiFetch<{ sites?: PaletteSite[] }>("/api/sites", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then((data) => {
        setSites(Array.isArray(data.sites) ? data.sites : []);
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [open]);
  if (!open || typeof document === "undefined") return null;
  return <PaletteDialog {...props} sites={sites} failed={failed} />;
}

function PaletteDialog({
  onClose,
  pages,
  actions,
  currentDomain,
  sites,
  failed,
}: PaletteProps & { sites: PaletteSite[] | null; failed: boolean }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const dialogRef = useDialogFocus(onClose);
  const results = useMemo(
    () =>
      paletteResults(query, {
        pages,
        actions,
        sites: sites ?? [],
        currentDomain,
      }),
    [query, pages, actions, sites, currentDomain],
  );
  const selected = Math.min(active, results.length - 1);
  const optionId = (index: number) => `${listId}-option-${index}`;
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);
  useEffect(() => {
    document
      .getElementById(`${listId}-option-${selected}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [selected, listId]);
  const choose = (result: PaletteResult) => {
    onClose();
    if (result.run) result.run();
    else if (result.href) router.push(result.href);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!results.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((selected + step + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(results[selected]);
    }
  };
  const headings = [...new Set(results.map((result) => result.heading))];
  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex animate-fade-in items-start justify-center bg-slate-950/40 p-3 pt-[10vh] backdrop-blur-sm duration-200 sm:p-6 sm:pt-[12vh]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Search the panel"
        tabIndex={-1}
        className="flex max-h-[75dvh] w-full max-w-xl animate-zoom-in flex-col overflow-hidden rounded-2xl bg-white shadow-2xl duration-200"
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-slate-100 px-4">
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            role="combobox"
            aria-label="Search pages and websites"
            aria-expanded={results.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={
              results.length ? optionId(selected) : undefined
            }
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Search pages, websites and sections…"
            autoComplete="off"
            spellCheck={false}
            className="h-14 min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-slate-400"
          />
          <kbd className="hidden rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-sans text-[11px] font-medium text-slate-500 sm:block">
            Esc
          </kbd>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          <div id={listId} role="listbox" aria-label="Results">
            {headings.map((heading, headingIndex) => (
              <div
                key={heading}
                role="group"
                aria-labelledby={`${listId}-heading-${headingIndex}`}
              >
                <div
                  id={`${listId}-heading-${headingIndex}`}
                  className="px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400"
                >
                  {heading}
                </div>
                {results.map((result, index) => {
                  if (result.heading !== heading) return null;
                  const Icon =
                    result.icon ??
                    (result.sectionGroup
                      ? SITE_GROUP_ICONS[result.sectionGroup]
                      : Globe2);
                  return (
                    <div
                      key={result.id}
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === selected}
                      onMouseMove={() => setActive(index)}
                      // Keep focus in the search box.
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => choose(result)}
                      className={cn(
                        "flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm",
                        index === selected
                          ? "bg-panel-50 text-panel-700"
                          : "text-slate-700",
                      )}
                    >
                      <Icon
                        className={cn(
                          "h-4 w-4 shrink-0",
                          index === selected
                            ? "text-panel-600"
                            : "text-slate-400",
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {result.label}
                      </span>
                      {result.detail && (
                        <span className="min-w-0 max-w-[50%] truncate text-xs text-slate-400">
                          {result.detail}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          {!results.length && (
            <p className="px-3 py-8 text-center text-sm text-slate-500">
              Nothing matches “{query}”.
            </p>
          )}
          {failed ? (
            <p className="px-3 py-2 text-xs text-red-600">
              Websites could not be loaded.
            </p>
          ) : sites === null ? (
            <p className="px-3 py-2 text-xs text-slate-400">
              Loading websites…
            </p>
          ) : null}
        </div>
        <div className="hidden shrink-0 gap-4 border-t border-slate-100 px-4 py-2 text-[11px] text-slate-400 sm:flex">
          <span>↑ ↓ to move</span>
          <span>Enter to open</span>
          <span>Esc to close</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
