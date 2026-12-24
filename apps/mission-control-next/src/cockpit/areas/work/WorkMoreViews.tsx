import { useContext } from "react";
import { MoreHorizontal } from "lucide-react";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../ui/Menu";
import { HeaderCompactContext } from "../../ui/HeaderAction";

/** The older Kanban stays reachable at /work/kanban, but no longer sits in the main Work tab row (WK-01). */
export const OLDER_KANBAN_VIEW = { id: "kanban", label: "Older Kanban view", href: "/work/kanban" } as const;

/** WK-01: the Work header's overflow menu for views that are kept but are not part of the main tab row. */
export interface WorkPhoneAction {
  label: string;
  disabled?: boolean;
  onSelect: () => void;
}

/** `phoneActions` are header buttons that fold into this menu below the sm breakpoint so the header stays one row. */
export function WorkMoreViews({ phoneActions = [] }: { phoneActions?: readonly WorkPhoneAction[] }) {
  const { navigate } = useCockpitRoute();
  const compact = useContext(HeaderCompactContext);
  return (
    <Menu>
      <MenuTrigger
        aria-label="More Work views"
        className={
          compact
            ? "inline-flex size-11 shrink-0 items-center justify-center rounded-md text-fg-secondary hover:bg-sunken hover:text-fg"
            : "inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md border border-line px-2 text-sm text-fg-secondary hover:border-accent max-sm:min-h-11"
        }
      >
        <MoreHorizontal aria-hidden="true" className={compact ? "size-5" : "size-4"} />
        {compact ? null : " More"}
      </MenuTrigger>
      <MenuContent align="end">
        {phoneActions.map((action) => (
          <MenuItem
            key={action.label}
            className="min-h-11 sm:hidden"
            disabled={action.disabled}
            onSelect={action.onSelect}
          >
            {action.label}
          </MenuItem>
        ))}
        <MenuItem className="max-sm:min-h-11" onSelect={() => navigate(OLDER_KANBAN_VIEW.href)}>
          {OLDER_KANBAN_VIEW.label}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
