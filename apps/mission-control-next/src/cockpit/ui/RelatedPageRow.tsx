import { ChevronRight } from "lucide-react";
import { NativeOwnerLink } from "./NativeOwnerLink";

/** The list `RelatedPageRow` rows sit in. */
export const RELATED_PAGES_LIST = "divide-y divide-line-subtle border-y border-line-subtle";

/** A page that belongs to the tab it is listed on: its name, what it holds and, where known, its state. */
export function RelatedPageRow({
  href,
  scope,
  name,
  about,
  state,
}: {
  href: string;
  scope: unknown;
  name: string;
  about?: string;
  state?: string;
}) {
  return (
    <li>
      <NativeOwnerLink
        href={href}
        scope={scope}
        className="group flex min-h-13 w-full items-center gap-3 py-2 text-sm text-fg hover:no-underline sm:min-h-11"
      >
        <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-3">
          <span className="font-semibold group-hover:underline sm:min-w-35 sm:shrink-0">{name}</span>
          <span className="hidden min-w-0 flex-1 text-fg-secondary sm:block">{about}</span>
          {state ? <span className="text-xs text-fg-muted sm:shrink-0">{state}</span> : null}
        </span>
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
      </NativeOwnerLink>
    </li>
  );
}
