import { useLayoutEffect, useRef } from "react";
import { Button, type ButtonProps } from "../../../ui/Button";
import { restoreFocusAfterClose } from "../../../ui/focus-return";

/** For a button that can go away while the keyboard is on it, which then goes on in its group or section, or at the page's title. */
export function useFocusHandover() {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const own = button.current;
    return () => {
      if (own && own === document.activeElement) restoreFocusAfterClose(null, own.closest("[role='group'], section"));
    };
  }, []);
  return button;
}

/** A button that goes away once it has worked. */
export function HandoverButton(props: ButtonProps) {
  return <Button ref={useFocusHandover()} {...props} />;
}
