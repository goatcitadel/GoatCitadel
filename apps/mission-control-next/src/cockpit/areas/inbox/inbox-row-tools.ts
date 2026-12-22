/**
 * The tools whose request an Inbox row may decide. Each was read in packages/policy-engine (tool-registry.ts, the
 * executor and the approval preview): when an optional argument is absent it does nothing the row leaves unsaid, such as
 * replacing or deleting a file, sending, publishing, or acting more widely. Any other tool, a new one included, keeps
 * its own review. Git tools stay out: they run in the Gateway's own folder and ignore a `cwd`, so the row could not say
 * which repository they change. Check a tool the same way before adding it. Chat's code request (`code_mode.request`)
 * has its own path.
 */
const CHECKED_TOOLS: ReadonlySet<string> = new Set([
  // One exact program and its arguments; the folder and time limit are shown when given.
  "shell.exec",
  // Reads of the one path or address shown.
  "fs.read",
  "fs.stat",
  "http.get",
  "browser.navigate",
  // Deletes the path shown, and a folder's contents only with "Recursive: true", which is shown.
  "fs.delete",
  // The preview says where it searches and how many results it returns.
  "browser.search",
  // The preview says when the errand asks again; a desktop errand also asks for control on the PC first.
  "browser.errand",
  "desktop.errand",
  // The preview is the exact package script command and its folder.
  "tests.run",
  "lint.run",
  "build.run",
]);

export const isCheckedRowTool = (toolName: string): boolean => CHECKED_TOOLS.has(toolName);
