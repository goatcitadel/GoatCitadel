/** Controls that use Escape themselves. Checkboxes, radios and button-like inputs do not, so Escape still closes. */
export const ESCAPE_OWNERS =
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"], [type="range"], [type="color"], [type="file"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="menu"], [role="listbox"], [role="combobox"]';
/** The docked or overlay panel (its header and body), or the body inside the phone sheet or expanded dialog. */
export const INSPECTOR_SURFACE = '[data-inspector-mode], [data-inspector-body="true"]';
