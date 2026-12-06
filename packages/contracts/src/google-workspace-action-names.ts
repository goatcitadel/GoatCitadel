/**
 * The native Google action names, in catalog order. Tool groups read only these names; keeping them apart from
 * the full catalog (descriptions and argument schemas) keeps the catalog out of Mission Control's startup bundle.
 * tool-groups.test.ts checks this list against NATIVE_GOOGLE_ACTIONS.
 */
export const NATIVE_GOOGLE_ACTION_NAMES = [
  "gmail.get_message",
  "gmail.get_thread",
  "gmail.download_attachment",
  "gmail.list_labels",
  "gmail.modify_message",
  "gmail.create_label",
  "gmail.update_label",
  "gmail.list_drafts",
  "gmail.get_draft",
  "gmail.save_draft",
  "gmail.delete_draft",
  "gmail.send_draft",
  "gmail.reply",
  "gmail.forward",
  "calendar.list_calendars",
  "calendar.get_event",
  "calendar.free_busy",
  "calendar.update_event",
  "calendar.delete_event",
] as const;
