#!/usr/bin/env node
/*
 * Cockpit semantics guard (UI audit 2026-10-14, workstream D). Keeps four fixed problems from coming back:
 * 1. EmptyState stays silent, Callout respects its announcement control, and neither prints "Problem:"-style prefixes.
 * 2. The number of live regions (role=status/alert, aria-live) in cockpit source only goes down. Static or polled
 *    content must not be announced; lower LIVE_REGION_BUDGET when the count drops.
 * 3. Layer-level stacking (z-40 and above) lives only in the files that own a layer, so menus and tooltips stay
 *    above dialogs (scale: z-40 scrims, z-50 dialogs, z-60 popovers, z-70 toasts and the skip link).
 * 4. A cockpit link that intercepts clicks must leave modified clicks (new tab, middle click) to the browser via
 *    isModifiedClick. Files that predate the rule are listed and may only leave the list.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cockpitRoot = path.join(repoRoot, "apps", "mission-control-next", "src", "cockpit");

// 892: Web & Search settings (#464) added five outcome and error callouts (allowlist, connection check, key actions,
// key status load), which announce.
// 893: the Capabilities Connectors tab announces the one outcome that replaces its whole page, a first read that failed.
// 894: a connector panel announces why its switch or Remove did not happen (one alert, shared by both).
// 895: a connector panel announces why a change to what asks first did not happen.
// 896: Channel setup page status line (SetupSteps).
// 897: a connector install's status line (InstallStatus), one per panel, which reads out each step the install or a
// saved server's sign-in and connect reaches.
// 898: the Capabilities Tools tab announces the one outcome that replaces its whole page, a first read that failed.
// 899: a tool group's switch announces the note under it (what on and off mean, or that the change waits in Inbox).
// 900: a tool group's switch announces why a change did not happen. A group shown twice announces in one place only.
// 901: the Capabilities Skills tab announces the one outcome that replaces its whole page, a first read that failed.
// 902: a skill row announces that its change is waiting for approval, once, when the change was asked for there.
// 903: a skill row announces why a change did not happen. A skill shown twice announces in one place only.
// 904: a skill panel's switch announces the note under it (what on and paused mean, or that the change waits).
// 905: a skill panel's switch announces why a change did not happen, under the same one-place rule.
// 906: the Skills tab's Discover view announces the one outcome that replaces its list, a read or search that failed.
// 907: Library's skill-packs panel went (-1, its notice callout); a skill's install panel announces its progress line
// and why a check or step stopped (+2). The Git address field's refusal uses Field's own alert.
// 900: the add-on screens went (-7): AddonsSettings had six live regions and AddonEvidence one. Capability packs stay.
// 898: the plugin setup guidance went (-2): its unsupported-version note and its copy-sample status line.
// 904: Chat's Code Mode request row announces its one status line (Running code…, then the outcome), why a read it
// needs failed (the request, Code Mode readiness), why a click was not sent, and why Keep as a tool did not save (+5);
// its loading lines are not announced. A code_mode.run approval in Chat says why Approve waits, as Inbox does (+1).
// 905: the Capabilities Plugins tab announces the one outcome that replaces its whole page, a first read that failed.
// 907: a plugin's install panel announces its progress line and why a check, the install or a skill's step stopped
// (+2). The source form's refusal and a signing secret's rule use Field's own alert.
// 909: a plugin's uninstall announces its progress line and why a request was refused or its plan ended (+2, one
//   place: the plugin panel, or a stopped install's panel, never both).
// 895: the capability packs page went (-14): PortablePacksSettings had eight live regions, PortablePackSetup four and
//   PackPlanControls two. Plugins replace it.
// 896: the task detail's deliverable form announces its one outcome (recorded, or why it was not), in one element.
// 899: Scripts adds one consolidated load/save/error outcome and on-demand preview and source-run outcomes.
// 903: Canvas announces pin and widget load failures (document fetch or frame startup), and draft insertion refusal.
// The document and frame loading messages remain visible without announcements.
// 909: Settings › Memory search announces why its status read or a model download failed, a checksum or local server
// failure (one each), the allowlist step's outcome and the re-index progress sentence (+6). Its loading line and
// polled match-mode line are not announced.
// 908: count announcing elements once and exclude explicit aria-live="off".
// The Subagents capability guidance is static status text and no longer announces.
// 908: Chat's learned-skill notice announces why Undo or Switch on did not happen. Its title is not announced.
// 909: Settings › Advanced announces the spoken-reply voice's install and sample outcomes in one element.
// 910: Chat announces each change of the hands-free talk strip (listening, working, speaking, waiting, blocked).
// 911: the errand page shown from another device announces why a press, move or hand back was refused, since focus stays
// on the page. The live page's own read error and the held-time readout are not announced.
// 910: Work only points to the Inbox's decisions, so its separate "Checking for changes" announcement went away.
// 913: the "Which saved lesson does this replace?" choice announces why the saved lessons could not be read and that a
// choice is missing, and a saved lesson's row announces why it was not forgotten (+3). The "Lesson changed" and "Lesson
// forgotten" notice takes focus instead, and the edit form's refusal uses Field's own alert.
// 914: Chat announces why the desktop app's Talk shortcut did not start Talk, since the key is pressed in another program.
// 919: Prompt packs announces what an action did, why it did not, a prompt's result when its run ends, the score your
// ratings add up to, and that a review was written for an earlier answer (+5). The Classic page it replaces was not
// counted here. Its loading line, progress count and saved run errors are not announced.
// 920: Start with Windows announces its one outcome, a change Windows didn't allow or the app didn't answer (+1).
// 921: Chat's plan limit notice announces why its later retry was not set or cancelled (+1).
// 922: Chat announces why a conversation could not be shortened (+1). A success takes focus instead.
// 923: a waiting update says when its running work changes, when it could not check, and when it is about to install.
// 924: first run says when the memory search model could not be downloaded or used, since setup has moved on by then.
// 926: Chat announces that it could not check on its background helpers, and why stopping one failed (+2).
// 927: first run says when the memory search model starts downloading and when it is in use (+1); not its progress.
// 929: a chat's goal announces when it starts, pauses or finishes, and why a change to it was refused (+2). What it has
// used is read on a timer and stays silent.
// 933: a comparison you judge announces when there is something to judge, and why it could not be started, read, saved,
// stopped or deleted (+5). How many answers are in is read on a timer and stays silent.
// 934: a Citadel meant for local models announces why the rule that keeps chats on this computer was not added (+1).
// 935: Chat says once that another chat has begun to work on the same thing (+1).
// 941: Your work announces why it couldn't be read or saved, that it changed elsewhere and that it was saved (+4). A tool's
// full output announces why it couldn't be read or saved as a file (+2).
// 943: a project's code review announces how it is going and how it ended, and why a step with it failed (+2).
// 945: a skill's tests announce how they stand after a run, that suggestions came, and why something didn't work (+2).
// 949: the Agents area announces that an agent was saved, copied or archived, why it wasn't, what to fix first, and that
// it changed elsewhere (+4, after the old Library agent pages went). Its loading lines and secondary reads are silent.
// 955: Agents › Testing announces how a running test stands, and why a run, a step on it, a saved test, a saved test's
// removal or a model's opinion didn't work (+6). Its out-of-date note follows polling and is silent.
// 953: one shared line says why an action in Agents › Testing, Activity, Templates, import, export or drafting didn't
// work (-2).
export const LIVE_REGION_BUDGET = 953;

const NON_LIVE_PRIMITIVES = ["ui/EmptyState.tsx", "ui/Callout.tsx"];
const BANNED_PREFIXES = /["'`>](Problem|Attention|Information|Error): /;

export const LAYER_OWNERS = new Set([
  "ui/DialogRuntime.tsx",
  "ui/SheetDrawerRuntime.tsx",
  "ui/DeferredOverlayStatus.tsx",
  "ui/Menu.tsx",
  "ui/MenuRuntime.tsx",
  "ui/Popover.tsx",
  "ui/PopoverRuntime.tsx",
  "ui/Tooltip.tsx",
  "areas/chat/ChatModelOptionsPopover.tsx",
  "app/CockpitShell.tsx",
  "app/use-cockpit-shell-switch.tsx",
]);
const LAYER_CLASS = /(?:^|[\s"'`:])z-([4-9]\d|\d{3,})(?=[\s"'`]|$)/;

// Files that intercepted link clicks before this guard existed. Remove entries as they adopt isModifiedClick.
export const MODIFIED_CLICK_BASELINE = new Set([
  "areas/library/CapabilitySettings.tsx",
  "areas/settings/FirstRunVerification.tsx",
  "areas/settings/LocalAiSettings.tsx",
  "areas/settings/ProviderCatalogSettings.tsx",
  "areas/settings/SafetyCatalogSummary.tsx",
  "areas/settings/SettingsArea.tsx",
  "areas/settings/TrustPolicySettings.tsx",
  "areas/system/HealthLocalRuntimeActions.tsx",
  "areas/work/WorkRunDetail.tsx",
  "areas/work/WorkTaskDetail.tsx",
  "ui/ClassicOwnerLink.tsx",
]);

function cockpitSource(contents) {
  return ts.createSourceFile("cockpit.tsx", contents, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function walkSyntax(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walkSyntax(child, visit));
}

function jsxAttribute(node, name) {
  return node.attributes.properties.find(
    (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === name,
  );
}

function attributeValue(attribute) {
  const value = attribute?.initializer;
  return value && ts.isJsxExpression(value) ? value.expression : value;
}

function isLiteral(node, value) {
  return Boolean(node && ts.isStringLiteralLike(node) && node.text === value);
}

function unwrapExpression(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node))
  )
    node = node.expression;
  return node;
}

function hasAnnouncingRole(expression) {
  const node = unwrapExpression(expression);
  if (!node) return false;
  if (isLiteral(node, "status") || isLiteral(node, "alert")) return true;
  if (ts.isConditionalExpression(node)) return hasAnnouncingRole(node.whenTrue) || hasAnnouncingRole(node.whenFalse);
  if (!ts.isBinaryExpression(node)) return false;
  const operator = node.operatorToken.kind;
  if (operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.CommaToken)
    return hasAnnouncingRole(node.right);
  if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken)
    return hasAnnouncingRole(node.left) || hasAnnouncingRole(node.right);
  return false;
}

/** Count an announcing JSX element once. Dynamic aria-live values may announce. */
export function countLiveRegions(contents) {
  if (!/(?:aria-live|role)\s*=|<Callout\b/.test(contents)) return 0;
  let count = 0;
  walkSyntax(cockpitSource(contents), (node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const ariaLive = unwrapExpression(attributeValue(jsxAttribute(node, "aria-live")));
    if (isLiteral(ariaLive, "off")) return;
    const role = attributeValue(jsxAttribute(node, "role"));
    const announces = unwrapExpression(attributeValue(jsxAttribute(node, "announce")));
    const callout = node.tagName.getText() === "Callout" && announces?.kind !== ts.SyntaxKind.FalseKeyword;
    if (ariaLive || hasAnnouncingRole(role) || callout) count++;
  });
  return count;
}

/*
 * Exact ratchets (a count above the budget fails, below it asks for a lower budget):
 * - label-in-name: an aria-label that doesn't start with the element's literal visible text, or with the text of the
 *   <label> wrapping the control (WCAG 2.5.3; DESIGN: accessible names start with the visible text).
 * - aria-label-no-role: aria-label on a div, span or p with no role; screen readers ignore it.
 * - phone-input-size: a text input without cockpitInputClass whose base text is under 16px, so iOS zooms on focus.
 */
export const SEMANTIC_RATCHETS = {
  "label-in-name": { budget: 0, help: "start the aria-label with the visible text, or drop it" },
  "aria-label-no-role": { budget: 0, help: "give the element a role (group, region…) or drop the aria-label" },
  "phone-input-size": { budget: 0, help: "use cockpitInputClass, or text-md with sm:text-sm" },
};

const normalizeLabel = (text) => text.trim().replace(/\s+/g, " ").toLowerCase();
const starts = (label, text) => normalizeLabel(label).startsWith(normalizeLabel(text));

export function countSemanticRatchets(relativePath, contents) {
  if (!relativePath.endsWith(".tsx")) return {};
  const counts = {};
  const add = (id, hits) => {
    if (hits) counts[id] = (counts[id] ?? 0) + hits;
  };
  if (/aria-label|<(?:input|select|textarea)\b/.test(contents)) {
    walkSyntax(cockpitSource(contents), (node) => {
      if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
      const tag = node.tagName.getText();
      if (hasMismatchedLabel(node, tag)) add("label-in-name", 1);
      if (/^(div|span|p)$/.test(tag) && jsxAttribute(node, "aria-label") && !jsxAttribute(node, "role")) {
        add("aria-label-no-role", 1);
      }
      if (isTextControl(tag) && hasSmallPhoneText(node)) add("phone-input-size", 1);
    });
  }
  return counts;
}

function isTextControl(tag) {
  return /^(input|select|textarea)$/.test(tag);
}

function visibleLiteral(child) {
  if (!child) return undefined;
  if (ts.isJsxText(child)) return child.text;
  if (!ts.isJsxExpression(child)) return undefined;
  const value = unwrapExpression(child.expression);
  return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

function literalVisibleChildren(children) {
  return children
    .map((child) => {
      if (!ts.isJsxElement(child)) return visibleLiteral(child) ?? "";
      const opening = child.openingElement;
      const hidden = unwrapExpression(attributeValue(jsxAttribute(opening, "aria-hidden")));
      if (
        isLiteral(hidden, "true") ||
        hidden?.kind === ts.SyntaxKind.TrueKeyword ||
        opening.tagName.getText() === "kbd"
      )
        return "";
      return literalVisibleChildren(child.children);
    })
    .join("");
}

function hasMismatchedLabel(node, tag) {
  const label = unwrapExpression(attributeValue(jsxAttribute(node, "aria-label")));
  if (!label || !ts.isStringLiteralLike(label)) return false;
  const element = ts.isJsxOpeningElement(node) ? node.parent : node;
  let text;
  if (/^(button|a|summary|Button|NativeOwnerLink)$/.test(tag) && ts.isJsxElement(element)) {
    text = literalVisibleChildren(element.children);
  } else if (
    isTextControl(tag) &&
    ts.isJsxElement(element.parent) &&
    element.parent.openingElement.tagName.getText() === "label"
  ) {
    const siblings = element.parent.children;
    const position = siblings.indexOf(element);
    const before = literalVisibleChildren(siblings.slice(0, position));
    const after = siblings.slice(position + 1);
    // Additional elements after an existing label can hold help text. Adjacent text still belongs to the label.
    text = before + (before.trim() ? after.map(visibleLiteral).join("") : literalVisibleChildren(after));
  }
  return Boolean(text?.trim() && !starts(label.text, text));
}

// iOS zooms focused text controls whose font size is below 16px.
function hasSmallPhoneText(node) {
  const type = unwrapExpression(attributeValue(jsxAttribute(node, "type")));
  if (type && ts.isStringLiteralLike(type) && /^(checkbox|radio|hidden|file|range|color)$/.test(type.text))
    return false;
  const classes = unwrapExpression(attributeValue(jsxAttribute(node, "className")));
  if (!classes || classes.getText().includes("cockpitInputClass")) return false;
  return classExpressionMatches(classes, (literal) => /(?:^|\s)text-(?:xs|sm)(?=\s|$)/.test(literal));
}

function alwaysAnnounces(expression, announcingValues) {
  const node = unwrapExpression(expression);
  if (!node) return false;
  if (ts.isStringLiteralLike(node)) return announcingValues.includes(node.text);
  return (
    ts.isConditionalExpression(node) &&
    alwaysAnnounces(node.whenTrue, announcingValues) &&
    alwaysAnnounces(node.whenFalse, announcingValues)
  );
}

function hasUnconditionalCalloutAnnouncement(contents) {
  let found = false;
  walkSyntax(cockpitSource(contents), (node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    if (isLiteral(unwrapExpression(attributeValue(jsxAttribute(node, "aria-live"))), "off")) return;
    found ||=
      alwaysAnnounces(attributeValue(jsxAttribute(node, "role")), ["alert", "status"]) ||
      alwaysAnnounces(attributeValue(jsxAttribute(node, "aria-live")), ["polite", "assertive"]);
  });
  return found;
}

function classExpressionMatches(expression, matches) {
  const node = unwrapExpression(expression);
  if (!node) return false;
  if (ts.isStringLiteralLike(node)) return matches(node.text);
  if (ts.isTemplateExpression(node)) {
    return (
      [node.head, ...node.templateSpans.map((span) => span.literal)].some((part) => matches(part.text)) ||
      node.templateSpans.some((span) => classExpressionMatches(span.expression, matches))
    );
  }
  if (ts.isConditionalExpression(node))
    return classExpressionMatches(node.whenTrue, matches) || classExpressionMatches(node.whenFalse, matches);
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    return (
      (operator === ts.SyntaxKind.AmpersandAmpersandToken && classExpressionMatches(node.right, matches)) ||
      ((operator === ts.SyntaxKind.BarBarToken ||
        operator === ts.SyntaxKind.QuestionQuestionToken ||
        operator === ts.SyntaxKind.PlusToken) &&
        (classExpressionMatches(node.left, matches) || classExpressionMatches(node.right, matches)))
    );
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.some((item) => classExpressionMatches(item, matches));
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.some(
      (property) =>
        ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.name) && matches(property.name.text),
    );
  }
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    /^(cn|clsx|classnames)$/.test(node.expression.text) &&
    node.arguments.some((argument) => classExpressionMatches(argument, matches))
  );
}

function layerClassLines(contents) {
  if (!contents.includes("z-") || !contents.includes("className")) return [];
  const source = cockpitSource(contents);
  const lines = [];
  walkSyntax(source, (node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const className = jsxAttribute(node, "className");
    if (classExpressionMatches(attributeValue(className), (literal) => LAYER_CLASS.test(literal)))
      lines.push(source.getLineAndCharacterOfPosition(className.getStart(source)).line + 1);
  });
  return lines;
}

export function checkFile(relativePath, contents) {
  const findings = [];
  if (NON_LIVE_PRIMITIVES.includes(relativePath)) {
    if (relativePath === "ui/EmptyState.tsx" && countLiveRegions(contents) > 0)
      findings.push(`${relativePath}: EmptyState must not be a live region`);
    if (relativePath === "ui/Callout.tsx" && hasUnconditionalCalloutAnnouncement(contents))
      findings.push(`${relativePath}: Callout must respect its announcement control`);
    if (BANNED_PREFIXES.test(contents)) findings.push(`${relativePath}: no "Problem:"-style prefixes`);
  }
  if (!LAYER_OWNERS.has(relativePath)) {
    for (const line of layerClassLines(contents))
      findings.push(`${relativePath}:${line}: layer z-index outside a layer owner`);
  }
  if (!MODIFIED_CLICK_BASELINE.has(relativePath)) {
    for (const line of findUnguardedLinkHandlers(contents))
      findings.push(`${relativePath}:${line}: intercepts clicks on a link without isModifiedClick`);
  }
  return findings;
}

function cancelsClick(node, eventName) {
  if (!node || ts.isFunctionLike(node)) return false;
  if (ts.isBlock(node)) return cancelsInBlock(node, eventName);
  if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
    const test = ts.isIfStatement(node) ? node.expression : node.condition;
    const condition = modifiedClickCondition(test, eventName);
    if (condition !== undefined) {
      const thenBranch = ts.isIfStatement(node) ? node.thenStatement : node.whenTrue;
      const elseBranch = ts.isIfStatement(node) ? node.elseStatement : node.whenFalse;
      return cancelsClick(condition ? thenBranch : elseBranch, eventName);
    }
  }
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.BarBarToken) {
      const left = modifiedClickCondition(node.left, eventName);
      if (
        (operator === ts.SyntaxKind.AmpersandAmpersandToken && left === false) ||
        (operator === ts.SyntaxKind.BarBarToken && left === true)
      )
        return false;
    }
  }
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "preventDefault" &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === eventName
  )
    return true;
  return Boolean(ts.forEachChild(node, (child) => cancelsClick(child, eventName) || undefined));
}

function modifiedClickCondition(condition, eventName) {
  if (!eventName) return undefined;
  if (ts.isParenthesizedExpression(condition)) return modifiedClickCondition(condition.expression, eventName);
  if (ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken) {
    const operand = modifiedClickCondition(condition.operand, eventName);
    return operand === undefined ? undefined : !operand;
  }
  if (
    !ts.isCallExpression(condition) ||
    !ts.isIdentifier(condition.expression) ||
    condition.expression.text !== "isModifiedClick" ||
    condition.arguments[0]?.getText() !== eventName
  )
    return undefined;
  return true;
}

function leavesModifiedClicks(statement, eventName) {
  if (!statement) return false;
  if (ts.isReturnStatement(statement)) return true;
  if (ts.isBlock(statement)) return statement.statements.some((child) => leavesModifiedClicks(child, eventName));
  if (!ts.isIfStatement(statement)) return false;
  const condition = modifiedClickCondition(statement.expression, eventName);
  if (condition === undefined) return false;
  return leavesModifiedClicks(condition ? statement.thenStatement : statement.elseStatement, eventName);
}

function cancelsInBlock(block, eventName) {
  for (const statement of block.statements) {
    if (cancelsClick(statement, eventName)) return true;
    if (leavesModifiedClicks(statement, eventName)) return false;
  }
  return false;
}

function hasUnguardedCancellation(handler) {
  return cancelsClick(handler.body, handler.parameters[0]?.name.getText());
}

function bindingScope(declaration) {
  const functionScoped =
    ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.BlockScoped) === 0;
  for (let scope = declaration.parent; scope; scope = scope.parent) {
    if (ts.isSourceFile(scope) || ts.isFunctionLike(scope)) return scope;
    if (
      !functionScoped &&
      (ts.isBlock(scope) ||
        ts.isForStatement(scope) ||
        ts.isForOfStatement(scope) ||
        ts.isForInStatement(scope) ||
        ts.isCaseBlock(scope))
    )
      return scope;
  }
}

function resolveNamedHandler(identifier, bindings) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    const declarations = bindings.get(scope);
    if (declarations?.has(identifier.text)) return declarations.get(identifier.text);
  }
}

function handlerFunction(expression) {
  const node = unwrapExpression(expression);
  if (!node) return undefined;
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  const isCallback = ts.isIdentifier(callee)
    ? callee.text === "useCallback"
    : ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "React" &&
      callee.name.text === "useCallback";
  return isCallback ? handlerFunction(node.arguments[0]) : undefined;
}

/** Inspects actual handler statements, including named and inline click handlers. */
export function findUnguardedLinkHandlers(contents) {
  if (!contents.includes("preventDefault") || !contents.includes("onClick")) return [];
  const source = cockpitSource(contents);
  const bindings = new Map();
  const links = [];
  walkSyntax(source, (node) => {
    const named = ts.isFunctionDeclaration(node)
      ? node
      : ts.isVariableDeclaration(node)
        ? handlerFunction(node.initializer)
        : undefined;
    if (
      (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      const scope = bindingScope(node);
      const declarations = bindings.get(scope) ?? new Map();
      declarations.set(node.name.text, named);
      bindings.set(scope, declarations);
    }
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && jsxAttribute(node, "href")) {
      const click = jsxAttribute(node, "onClick");
      if (click) links.push(click);
    }
  });
  return links.flatMap((link) => {
    const expression = unwrapExpression(attributeValue(link));
    if (!expression) return [];
    const handler = ts.isIdentifier(expression)
      ? resolveNamedHandler(expression, bindings)
      : handlerFunction(expression);
    return handler && hasUnguardedCancellation(handler)
      ? [source.getLineAndCharacterOfPosition(link.getStart(source)).line + 1]
      : [];
  });
}

async function walk(dir) {
  // A directory that cannot be read must fail the guard, not pass silently.
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const groups = await Promise.all(
    entries.map((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
    }),
  );
  return groups.flat();
}

async function main() {
  const files = await walk(cockpitRoot);
  const findings = [];
  let liveRegions = 0;
  const stale = [];
  const ratchets = {};
  const ratchetFiles = {};
  for (const file of files) {
    const relative = path.relative(cockpitRoot, file).split(path.sep).join("/");
    const contents = await fs.readFile(file, "utf8");
    liveRegions += countLiveRegions(contents);
    findings.push(...checkFile(relative, contents));
    if (MODIFIED_CLICK_BASELINE.has(relative) && findUnguardedLinkHandlers(contents).length === 0) stale.push(relative);
    for (const [id, count] of Object.entries(countSemanticRatchets(relative, contents))) {
      ratchets[id] = (ratchets[id] ?? 0) + count;
      (ratchetFiles[id] ??= []).push(`${relative} (${count})`);
    }
  }
  for (const [id, rule] of Object.entries(SEMANTIC_RATCHETS)) {
    const count = ratchets[id] ?? 0;
    if (count > rule.budget)
      findings.push(`${id}: ${count} uses, budget ${rule.budget}; ${rule.help}: ${ratchetFiles[id].join(", ")}`);
    else if (count < rule.budget) findings.push(`${id}: ${count} uses is below the budget of ${rule.budget}; lower it`);
  }
  if (liveRegions > LIVE_REGION_BUDGET)
    findings.push(
      `live regions grew to ${liveRegions} (budget ${LIVE_REGION_BUDGET}); announce outcomes, not static or polled text`,
    );
  // An exact ratchet: when the count drops, the same change lowers the budget so the slack cannot be reused.
  if (liveRegions < LIVE_REGION_BUDGET)
    findings.push(
      `live regions dropped to ${liveRegions}: lower LIVE_REGION_BUDGET from ${LIVE_REGION_BUDGET} to ${liveRegions}`,
    );
  for (const relative of stale)
    findings.push(`${relative} has no unguarded link handlers: remove it from MODIFIED_CLICK_BASELINE`);
  if (findings.length) {
    console.error("[cockpit-semantics] violations:");
    for (const finding of findings) console.error(`- ${finding}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[cockpit-semantics] ${files.length} cockpit files pass; ${liveRegions} live regions`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
