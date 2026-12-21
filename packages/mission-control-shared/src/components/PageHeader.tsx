import type { ReactNode } from "react";
import { PageChrome } from "./PageChrome";

interface PageHeaderProps {
  title: string;
  subtitle?: ReactNode;
  hint?: ReactNode;
  actions?: ReactNode;
  className?: string;
  variant?: "hero" | "section";
  density?: "standard" | "compact";
  forceVisible?: boolean;
}

export function PageHeader({
  title,
  subtitle,
  hint,
  actions,
  className,
  variant = "section",
  density = "compact",
  forceVisible = false,
}: PageHeaderProps) {
  return (
    <PageChrome
      title={title}
      subtitle={subtitle}
      hint={hint}
      actions={actions}
      className={className}
      density={density}
      hideWhenEmbedded={!forceVisible}
      variant={variant}
    />
  );
}
