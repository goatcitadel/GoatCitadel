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
  children: ReactNode;
  sideOnDesktop?: boolean;
  closeLabel?: string;
  contentClassName?: string;
  onCloseAutoFocus?: ComponentProps<DrawerContent>["onCloseAutoFocus"];
};
