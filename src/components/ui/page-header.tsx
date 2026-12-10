import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Title block at the top of a page: its one `h1`. Website sections pass
 * `as="h2"` because the workspace header already names the website.
 */
export function PageHeader({
  title,
  description,
  actions,
  as: Heading = "h1",
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  as?: "h1" | "h2";
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-end justify-between gap-3",
        className,
      )}
    >
      <div className="min-w-0">
        <Heading className="text-2xl font-bold tracking-tight text-ink">
          {title}
        </Heading>
        {description ? (
          <p className="mt-1 max-w-3xl text-sm leading-6 text-slate-500">
            {description}
          </p>
        ) : null}
      </div>
      {actions ? (
        <div className="flex flex-wrap items-center gap-3">{actions}</div>
      ) : null}
    </div>
  );
}
