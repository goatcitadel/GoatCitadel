import { LayoutGrid, List, Search } from "lucide-react";
import { Button } from "../../ui/Button";
import { cockpitInputClass } from "../../ui/input-class";
import { cn } from "../../lib/cn";
import type { AgentFilter, AgentListView, AgentSort } from "./agent-view";

const LAYOUTS = [
  { id: "cards", label: "Cards", Icon: LayoutGrid },
  { id: "list", label: "Compact list", Icon: List },
] as const;

export function AgentToolbar({
  view,
  onChange,
}: {
  view: AgentListView;
  onChange: (change: Partial<AgentListView>) => void;
}) {
  return (
    <div role="search" className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-0 flex-1 basis-48">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fg-muted"
        />
        <input
          type="text"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          maxLength={200}
          aria-label="Search agents"
          placeholder="Search by name or task"
          value={view.search}
          onChange={(event) => onChange({ search: event.target.value })}
          className={cn(cockpitInputClass, "pl-9 placeholder:text-fg-muted")}
        />
      </div>
      <select
        aria-label="Show"
        value={view.filter}
        onChange={(event) => onChange({ filter: event.target.value as AgentFilter })}
        className={cn(cockpitInputClass, "w-auto")}
      >
        <option value="all">All agents</option>
        <option value="custom">Custom</option>
        <option value="builtin">Built in</option>
      </select>
      <select
        aria-label="Sort"
        value={view.sort}
        onChange={(event) => onChange({ sort: event.target.value as AgentSort })}
        className={cn(cockpitInputClass, "w-auto")}
      >
        <option value="recent">Recently used</option>
        <option value="name">Name</option>
        <option value="newest">Newest</option>
      </select>
      <div role="group" aria-label="Layout" className="hidden gap-1 sm:flex">
        {LAYOUTS.map(({ id, label, Icon }) => (
          <Button
            key={id}
            variant="ghost"
            aria-label={label}
            title={label}
            aria-pressed={view.layout === id}
            onClick={() => onChange({ layout: id })}
            className="size-11 border border-transparent p-0 aria-pressed:border-accent aria-pressed:bg-sunken aria-pressed:text-fg"
          >
            <Icon aria-hidden="true" className="size-4" />
          </Button>
        ))}
      </div>
    </div>
  );
}
