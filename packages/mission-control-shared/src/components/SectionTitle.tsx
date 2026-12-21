import type { ReactNode } from "react";
import { PageChrome } from "./PageChrome";

interface SectionTitleProps {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  density?: "standard" | "compact";
}

export function SectionTitle({ title, subtitle, actions, density = "standard" }: SectionTitleProps) {
  return (
    <PageChrome
      title={title}
      subtitle={subtitle}
      actions={actions}
      className="section-title"
      variant="section"
      density={density}
    />
  );
}
