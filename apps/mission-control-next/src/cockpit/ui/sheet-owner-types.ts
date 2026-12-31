import type { ComponentProps, ReactNode } from "react";
import type { DrawerContent } from "./sheet-drawer-code";

export type SheetOwner = { scope: string };
export type ReloadReview = {
  owner: SheetOwner;
  history: string;
  url: string;
  children: ReactNode;
  trigger: HTMLButtonElement;
};

export type SheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** One action beside the title, such as New in a list. It shows once the sheet itself has loaded. */
  headerAction?: ReactNode;
  children: ReactNode;
  sideOnDesktop?: boolean;
  /** Workspace navigation slides in from the left at every width. */
  navigation?: boolean;
  closeLabel?: string;
  /** Full-screen detail views use a named back button above the title instead of a close icon. */
  backNavigation?: boolean;
  contentClassName?: string;
  onCloseAutoFocus?: ComponentProps<DrawerContent>["onCloseAutoFocus"];
};
