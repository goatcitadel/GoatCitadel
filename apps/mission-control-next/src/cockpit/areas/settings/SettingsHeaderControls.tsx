import { useEffect, useRef } from "react";
import { ListChecks, Search, X } from "lucide-react";
import { isModifiedClick } from "../../lib/modified-click";
import { HeaderActionLabel } from "../../ui/HeaderAction";
import { IconButton } from "../../ui/IconButton";
import { SectionPicker } from "../../ui/SectionPicker";
import { cockpitInputClass } from "../../ui/input-class";
import { settingsEntryKey, type SettingsIndexEntry, type SettingsIndexPage } from "./settings-index";

export function SettingsSearchField({
  query,
  onChange,
  className,
}: {
  query: string;
  onChange: (query: string) => void;
  className: string;
}) {
  return (
    <label className={`relative flex min-w-0 items-center ${className}`}>
      <Search aria-hidden="true" className="pointer-events-none absolute left-3 size-4 text-fg-muted" />
      <span className="sr-only">Search settings</span>
      <input
        type="search"
        value={query}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Search settings"
        className={`${cockpitInputClass} w-full pl-9`}
      />
    </label>
  );
}

/** The phone's opened search: the field takes the pickers' row, and focus, until it is closed. */
export function SettingsPhoneSearch({
  query,
  onChange,
  onClose,
}: {
  query: string;
  onChange: (query: string) => void;
  onClose: () => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => row.current?.querySelector("input")?.focus({ preventScroll: true }), []);
  return (
    <div
      ref={row}
      className="flex w-full items-center gap-1"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}
    >
      {/* "Close search" also clears, so the browser's own clear button would be a second cross. */}
      <SettingsSearchField
        query={query}
        onChange={onChange}
        className="flex-1 [&_input::-webkit-search-cancel-button]:appearance-none"
      />
      <IconButton
        label="Close search"
        icon={<X aria-hidden="true" className="size-5" />}
        className="size-11 shrink-0"
        onClick={onClose}
      />
    </div>
  );
}

/** The phone's picker for the sections of a Settings page, in place of a second row of tabs. */
export function SettingsSectionPicker({
  page,
  value,
  onChange,
}: {
  page: SettingsIndexPage;
  value: string;
  onChange: (entry: SettingsIndexEntry) => void;
}) {
  const sections = page.entries.filter((entry) => entry.discoverable);
  if (sections.length <= 1) return null;
  return (
    <SectionPicker
      label={`${page.label} sections`}
      options={sections.map((entry) => ({
        value: settingsEntryKey(entry),
        label: `${entry.tabLabel ?? entry.label}${entry.releaseStatus === "experimental" ? " · Experimental" : ""}`,
      }))}
      value={value}
      onChange={(next) => {
        const entry = sections.find((item) => settingsEntryKey(item) === next);
        if (entry) onChange(entry);
      }}
      className="min-w-0 max-w-32 shrink-0"
    />
  );
}

export function GetStartedLink({ phone, navigate }: { phone: boolean; navigate: (href: string) => void }) {
  return (
    <a
      href="/settings/first-run"
      onClick={(event) => {
        if (isModifiedClick(event)) return;
        event.preventDefault();
        navigate("/settings/first-run");
      }}
      className={
        phone
          ? "inline-flex shrink-0 rounded-md text-fg-secondary hover:bg-sunken hover:text-fg"
          : "inline-flex min-h-9 items-center rounded-md bg-accent px-3.5 text-base font-medium text-accent-ink hover:bg-accent-hover"
      }
    >
      <HeaderActionLabel icon={ListChecks} label="Get started" />
    </a>
  );
}
