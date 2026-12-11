import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { ChevronDown, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/** The one card surface used across the panel. */
export const cardSurface =
  "rounded-2xl border border-slate-200 bg-white shadow-card";

type CardProps = React.HTMLAttributes<HTMLDivElement> & { asChild?: boolean };

export function Card({ asChild, className, ...props }: CardProps) {
  const Comp = asChild ? Slot : "div";
  return <Comp className={cn(cardSurface, className)} {...props} />;
}

export type CardHeadingProps = {
  icon?: LucideIcon;
  title: React.ReactNode;
  description?: React.ReactNode;
};

function CardHeading({ icon: Icon, title, description }: CardHeadingProps) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      {Icon ? (
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-panel-50 text-panel-600">
          <Icon className="h-5 w-5" aria-hidden="true" />
        </span>
      ) : null}
      <div className="min-w-0">
        <h3 className="font-bold text-ink">{title}</h3>
        {description ? (
          <p className="text-sm text-slate-500">{description}</p>
        ) : null}
      </div>
    </div>
  );
}

/** Tinted title bar at the top of a card, with optional trailing actions. */
export function CardHeader({
  actions,
  className,
  ...heading
}: CardHeadingProps & { actions?: React.ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-t-2xl border-b border-slate-100 bg-slate-50/60 px-5 py-4 sm:px-6",
        className,
      )}
    >
      <CardHeading {...heading} />
      {actions ? (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}

export function CardBody({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("p-5 sm:p-6", className)} {...props} />;
}

/** Action bar under a card body; place it in a card with `overflow-hidden`. */
export function CardFooter({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-end gap-3 border-t border-slate-100 bg-slate-50/60 px-5 py-4 sm:px-6",
        className,
      )}
      {...props}
    />
  );
}

/**
 * A card whose header toggles its content. Works without JavaScript, so it
 * can render from server components.
 */
export function CollapsibleCard({
  id,
  defaultOpen = false,
  className,
  children,
  ...heading
}: CardHeadingProps & {
  id?: string;
  defaultOpen?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <details
      id={id}
      open={defaultOpen || undefined}
      className={cn(
        cardSurface,
        "group scroll-mt-24 overflow-hidden",
        className,
      )}
    >
      <summary className="flex cursor-pointer list-none items-center gap-3 px-5 py-4 transition-colors hover:bg-slate-50/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-panel-500/40 group-open:border-b group-open:border-slate-100 group-open:bg-slate-50/60 sm:px-6 [&::-webkit-details-marker]:hidden">
        <CardHeading {...heading} />
        <ChevronDown
          aria-hidden="true"
          className="h-5 w-5 shrink-0 text-slate-400 transition-transform group-open:rotate-180"
        />
      </summary>
      <div>{children}</div>
    </details>
  );
}

/** A titled part of a card that holds several related settings blocks. */
export function CardSection({
  id,
  icon: Icon,
  title,
  description,
  actions,
  className,
  children,
}: CardHeadingProps & {
  id?: string;
  actions?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      className={cn(
        "scroll-mt-24 border-t border-slate-100 first:border-t-0",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5 sm:px-6 sm:pt-6">
        <div className="min-w-0">
          <h4 className="flex items-center gap-2 font-semibold text-ink">
            {Icon ? (
              <Icon className="h-4 w-4 text-panel-600" aria-hidden="true" />
            ) : null}
            {title}
          </h4>
          {description ? (
            <p className="mt-0.5 text-sm text-slate-500">{description}</p>
          ) : null}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}
