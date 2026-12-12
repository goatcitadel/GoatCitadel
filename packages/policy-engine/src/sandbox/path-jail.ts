import fs from "node:fs";
import path from "node:path";

const MAX_SYMLINK_HOPS = 40;

export interface ReadPathAccessDecision {
  resolvedPath: string;
  withinRoots: boolean;
}

/** Assert the target is inside the jail; returns the target resolved through its closest existing ancestor. */
export function assertWritePathInJail(targetPath: string, writeJailRoots: string[]): string {
  const { resolved: resolvedTarget } = resolvePathViaExistingAncestor(targetPath, {
    roots: writeJailRoots,
    scope: "write jail",
  });
  assertWithinRoots(resolvedTarget, writeJailRoots, "write jail");
  return resolvedTarget;
}

export function assertReadPathAllowed(targetPath: string, writeJailRoots: string[], readOnlyRoots: string[]): void {
  const access = resolveReadPathAccess(targetPath, writeJailRoots, readOnlyRoots);
  if (!access.withinRoots) {
    throw new Error(`Path is outside read allowlist: ${access.resolvedPath}`);
  }
}

export function assertExistingPathRealpathAllowed(
  targetPath: string,
  writeJailRoots: string[],
  readOnlyRoots: string[],
): void {
  const resolvedTarget = fs.realpathSync.native(path.resolve(targetPath));
  assertWithinRoots(resolvedTarget, [...writeJailRoots, ...readOnlyRoots], "read allowlist");
}

export function resolveReadPathAccess(
  targetPath: string,
  writeJailRoots: string[],
  readOnlyRoots: string[],
): ReadPathAccessDecision {
  const { resolved: resolvedPath } = resolvePathViaExistingAncestor(targetPath);
  return {
    resolvedPath,
    withinRoots: isWithinAnyRoot(resolvedPath, [...writeJailRoots, ...readOnlyRoots]),
  };
}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === "") {
    return true;
  }
  if (path.isAbsolute(rel)) {
    return false;
  }
  return !rel.split(/[\\/]+/u).includes("..");
}

export function isWithinAnyRoot(target: string, roots: string[]): boolean {
  return roots.some((root) =>
    normalizedRootsForComparison(root).some((normalizedRoot) => isWithin(normalizedRoot, target)),
  );
}

function matchingLexicalRoots(target: string, roots: string[]): string[] {
  return roots.map((root) => path.resolve(root)).filter((root) => isWithin(root, target));
}

function normalizedRootsForComparison(root: string): string[] {
  const resolvedRoot = path.resolve(root);
  try {
    const realRoot = fs.realpathSync.native(resolvedRoot);
    return realRoot === resolvedRoot ? [resolvedRoot] : [resolvedRoot, realRoot];
  } catch {
    return [resolvedRoot];
  }
}

function assertWithinRoots(target: string, roots: string[], scope: string): void {
  const allowed = isWithinAnyRoot(target, roots);
  if (!allowed) {
    throw new Error(`Path is outside ${scope}: ${target}`);
  }
}

/** Share canonical targets and the unexpanded suffix between approval previews and execution. */
export function resolvePathViaExistingAncestor(
  targetPath: string,
  rootGuard?: { roots: string[]; scope: string },
): { resolved: string; missingTail?: string } {
  let absoluteTarget = path.resolve(targetPath);
  const lexicalRoots = rootGuard ? matchingLexicalRoots(absoluteTarget, rootGuard.roots) : [];

  // Resolve symlinks for the closest existing ancestor so read/write checks
  // cannot escape via links inside an otherwise allowed directory.
  let probe = absoluteTarget;
  let symlinkHops = 0;
  while (true) {
    // A dangling symlink fails existsSync, so without this the walk would step past it to an
    // in-jail parent while a later write follows the link out of the jail. Follow it lexically.
    const link = fs.lstatSync(probe, { throwIfNoEntry: false });
    if (link?.isSymbolicLink() && !fs.existsSync(probe)) {
      symlinkHops += 1;
      if (symlinkHops > MAX_SYMLINK_HOPS) {
        throw new Error(`Path traverses too many symbolic links: ${targetPath}`);
      }
      // Relative link targets resolve against the link's real directory, not its written parent.
      absoluteTarget = path.resolve(
        fs.realpathSync.native(path.dirname(probe)),
        fs.readlinkSync(probe),
        path.relative(probe, absoluteTarget),
      );
      probe = absoluteTarget;
      continue;
    }
    if (fs.existsSync(probe)) {
      const realExisting = fs.realpathSync.native(probe);
      if (rootGuard) {
        if (!isWithinAnyRoot(realExisting, rootGuard.roots) && canCreateMissingJailRoot(probe, lexicalRoots)) {
          if (!sameFilesystemPath(realExisting, probe)) {
            throw new Error(`Path is outside ${rootGuard.scope}: ${realExisting}`);
          }
          return { resolved: absoluteTarget, missingTail: path.relative(probe, absoluteTarget) };
        }
        assertWithinRoots(realExisting, rootGuard.roots, rootGuard.scope);
      }
      if (probe === absoluteTarget) {
        return { resolved: realExisting, missingTail: "" };
      }
      const relativeTail = path.relative(probe, absoluteTarget);
      const resolvedPath = path.resolve(realExisting, relativeTail);
      if (rootGuard) {
        assertWithinRoots(resolvedPath, rootGuard.roots, rootGuard.scope);
      }
      return { resolved: resolvedPath, missingTail: relativeTail };
    }

    const parent = path.dirname(probe);
    if (parent === probe) {
      break;
    }
    probe = parent;
  }

  if (rootGuard) {
    assertWithinRoots(absoluteTarget, rootGuard.roots, rootGuard.scope);
  }
  // There is no canonical ancestor (for example, an unavailable drive).
  return { resolved: absoluteTarget };
}

function canCreateMissingJailRoot(existingAncestor: string, lexicalRoots: string[]): boolean {
  return lexicalRoots.some((root) => !isWithin(root, existingAncestor) && isWithin(existingAncestor, root));
}

function sameFilesystemPath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.normalize(path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}
