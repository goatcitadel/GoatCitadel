import type { AgentIcon, AgentTint } from "@goatcitadel/contracts";
import {
  Bot,
  Brain,
  CalendarCheck,
  ChartColumn,
  CodeXml,
  Compass,
  FileText,
  FlaskConical,
  GitPullRequest,
  LifeBuoy,
  Package,
  Palette,
  PenLine,
  Server,
  Shield,
  Telescope,
  type LucideIcon,
} from "lucide-react";
import { cn } from "../../lib/cn";

const ICONS: Readonly<Record<AgentIcon, LucideIcon>> = {
  bot: Bot,
  compass: Compass,
  code: CodeXml,
  flask: FlaskConical,
  telescope: Telescope,
  server: Server,
  package: Package,
  calendar: CalendarCheck,
  brain: Brain,
  shield: Shield,
  file: FileText,
  chart: ChartColumn,
  branch: GitPullRequest,
  support: LifeBuoy,
  pen: PenLine,
  palette: Palette,
};

/** The one place the agent tints are used. */
const TINTS: Readonly<Record<AgentTint, string>> = {
  blue: "bg-tint-blue/14 text-tint-blue",
  indigo: "bg-tint-indigo/14 text-tint-indigo",
  violet: "bg-tint-violet/14 text-tint-violet",
  plum: "bg-tint-plum/14 text-tint-plum",
  slate: "bg-tint-slate/14 text-tint-slate",
  teal: "bg-tint-teal/14 text-tint-teal",
};

/** An agent's icon on its tint. Decoration only: the agent's name is always beside it. */
export function AgentIconTile({
  icon,
  tint,
  small = false,
  className,
}: {
  icon: AgentIcon;
  tint: AgentTint;
  small?: boolean;
  className?: string;
}) {
  // A newer release may have saved an icon or color this one does not know.
  const Icon = ICONS[icon] ?? Bot;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-md",
        TINTS[tint] ?? TINTS.slate,
        small ? "size-7" : "size-10",
        className,
      )}
    >
      <Icon className={small ? "size-4" : "size-5"} />
    </span>
  );
}
