import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/** Placeholder shown where a list or panel has nothing to show yet. */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "rounded-xl border border-dashed border-slate-300 px-4 py-7 text-center",
        Icon && "py-10",
        className,
      )}
    >
      {Icon ? (
        <span className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-2xl bg-panel-50 text-panel-600">
          <Icon className="h-6 w-6" aria-hidden="true" />
        </span>
      ) : null}
      <p
        className={cn(
          "text-sm text-slate-500",
          (Icon || description) && "font-semibold text-ink",
        )}
      >
        {title}
      </p>
      {description ? (
        <p className="mx-auto mt-1 max-w-md text-sm leading-6 text-slate-500">
          {description}
        </p>
      ) : null}
      {action ? (
        <div className="mt-4 flex flex-wrap justify-center gap-3">{action}</div>
      ) : null}
    </div>
  );
}
