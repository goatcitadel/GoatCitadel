import { createContext } from "react";

/** Portals live outside the retained Chat DOM. Remove them when its Activity hides. */
export const SheetVisibility = createContext(true);
