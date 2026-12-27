import { describe, expect, it } from "vitest";
import { coversEarlierCheck, readCommand } from "./chat-finished-work-commands.js";

describe("which checks a command runs", () => {
  it.each([
    ["pnpm test", ["tests"]],
    ["npm run test:unit", ["tests"]],
    ["pnpm --filter @scope/app test", ["tests"]],
    ["npx --yes vitest run src/price.test.ts", ["tests"]],
    ["pnpm exec jest", ["tests"]],
    ["python -m pytest -q", ["tests"]],
    ["py -m unittest", ["tests"]],
    ["uv run pytest", ["tests"]],
    ["node --test", ["tests"]],
    ["cargo test", ["tests"]],
    ["go test ./...", ["tests"]],
    ["dotnet test", ["tests"]],
    ["C:\\tools\\vitest.cmd run", ["tests"]],
    ["pnpm lint", ["lint"]],
    ["npx eslint src --max-warnings 0", ["lint"]],
    ["ruff check .", ["lint"]],
    ["pnpm typecheck", ["types"]],
    ["npx tsc --noEmit -p tsconfig.json", ["types"]],
    ["mypy src", ["types"]],
    ["pnpm build", ["build"]],
    ["npm run build:web", ["build"]],
    ["cargo build --release", ["build"]],
    ['pwsh -NoProfile -Command "pnpm lint && pnpm test"', ["lint", "tests"]],
    ['bash -lc "cd app && CI=1 pnpm test"', ["tests"]],
    ["cmd /c pnpm test", ["tests"]],
    ["npx cross-env CI=1 vitest run", ["tests"]],
    ["make -C app test", ["tests"]],
    ["pnpm vitest run", ["tests"]],
    ["pnpm --filter shop vitest run src/price.test.ts", ["tests"]],
    ["pnpm jest", ["tests"]],
    ["yarn jest", ["tests"]],
    ["npm t", ["tests"]],
    ["npm tst", ["tests"]],
    ["python manage.py test", ["tests"]],
    ["bin/rails test", ["tests"]],
    ["ruby bin/rails test", ["tests"]],
    ["php artisan test", ["tests"]],
    ["composer test", ["tests"]],
    ["composer run-script test", ["tests"]],
    ["npx nx test shop", ["tests"]],
    ["nx run shop:test", ["tests"]],
    ["npx turbo run test", ["tests"]],
    ["turbo lint", ["lint"]],
    ["pnpm eslint .", ["lint"]],
    ["pnpm prettier --check .", ["lint"]],
    ["node scripts/seed.js", []],
    ["python manage.py migrate", []],
    ["node test.js", []],
    ["pnpm dev", []],
    ["git status", []],
    ["pnpm install", []],
    ["cat test/notes.txt", []],
    ["git commit -m 'run pnpm test'", []],
  ])("%s", (command, checks) => {
    expect(readCommand(command).checks).toEqual(checks);
  });

  it.each([
    ["pnpm test", true],
    ['pwsh -Command "pnpm test 2>&1 | Select-Object -Last 20"', true],
    ['pwsh -Command "pnpm test; exit $LASTEXITCODE"', true],
    ['sh -c "cd app; pnpm test"', true],
    ['bash -c "set -o pipefail; pnpm test | tail -5"', true],
    ['bash -c "set -e; pnpm test; echo done"', true],
    ['pwsh -Command "pnpm test; Write-Output done"', false],
    ['bash -c "pnpm test | tail -5"', false],
    ['bash -c "pnpm test || true"', false],
    ['bash -c "pnpm test; echo done"', false],
    ['cmd /c "pnpm test & echo done"', false],
  ])("tells whether the exit code of %s speaks for the check", (command, counts) => {
    expect(readCommand(command)).toMatchObject({ checks: ["tests"], exitCodeCounts: counts });
  });
});

describe("what a command changes", () => {
  it.each([
    "git status",
    "git -C app status",
    "git add -A",
    "git commit -m 'fix price'",
    "git push origin main",
    "rg price src",
    "ls -la",
    "node --version",
    "pnpm test",
    'pwsh -Command "Get-Content src/price.ts | Select-Object -First 5"',
    'bash -c "cat a.txt | grep price > /dev/null 2>&1"',
  ])("%s changes no files", (command) => {
    expect(readCommand(command).changes).toBe("none");
  });

  it.each([
    "git checkout -- src/price.ts",
    "git apply fix.patch",
    "composer install",
    "npm install left-pad",
    "pnpm add zod",
    "rm src/old.ts",
    "npx prettier --write src/price.ts",
    "npx eslint src --fix",
    'bash -c "sed -i s/a/b/ src/price.ts && pnpm test"',
    'pwsh -Command "Set-Content src/price.ts 1"',
    'bash -c "echo 1 > src/price.ts"',
  ])("%s changes files", (command) => {
    expect(readCommand(command).changes).toBe("files");
  });

  it("knows when only a document or a log was written", () => {
    expect(readCommand('bash -c "echo done > notes.md"').changes).toBe("documents");
    expect(readCommand('bash -c "set -o pipefail; pnpm test | tee test.log"')).toMatchObject({
      checks: ["tests"],
      changes: "documents",
      changesAfterCheck: false,
    });
  });

  it("notices files that a script changes after its check", () => {
    expect(readCommand('bash -c "pnpm test && rm src/old.ts"').changesAfterCheck).toBe(true);
    expect(readCommand('bash -c "rm src/old.ts && pnpm test"').changesAfterCheck).toBe(false);
  });

  it.each(["node scripts/generate.js", "make seed", "./deploy.sh", "npx nx serve shop", 'bash -c "unterminated', ""])(
    "does not guess about %s",
    (command) => {
      expect(readCommand(command).changes).toBe("maybe");
    },
  );
});

describe("which files a command takes away", () => {
  it.each([
    ["rm -f docs/summary.md", [{ from: "docs/summary.md" }]],
    ["git rm summary.md", [{ from: "summary.md" }]],
    ["cmd /c del /q summary.md", [{ from: "summary.md" }]],
    ['pwsh -Command "Remove-Item summary.md"', [{ from: "summary.md" }]],
    ["mv summary.md archive.md", [{ from: "summary.md", to: "archive.md" }]],
    [
      "git mv a.md b.md docs/",
      [
        { from: "a.md", to: "docs/" },
        { from: "b.md", to: "docs/" },
      ],
    ],
    ["cmd /c ren summary.md archive.md", [{ from: "summary.md", to: "archive.md" }]],
    [
      'pwsh -Command "Move-Item -Path summary.md -Destination archive.md -ErrorAction Stop"',
      [{ from: "summary.md", to: "archive.md" }],
    ],
    // Made again by the same script.
    ['bash -c "rm docs/summary.md && node report.js > docs/summary.md"', []],
    ['bash -c "node report.js > summary.md && mv summary.md archive.md"', [{ from: "summary.md", to: "archive.md" }]],
    ['bash -c "rm -f report.pdf && python make_report.py"', []],
    ['bash -c "rm -f report.pdf && pnpm build"', []],
    ['bash -c "rm summary.md && ls"', [{ from: "summary.md" }]],
    // A copy of it stays.
    ['bash -c "cp tmp/summary.md docs/ && rm tmp/summary.md"', []],
    ['pwsh -Command "Copy-Item tmp/summary.md docs; Remove-Item tmp/summary.md"', []],
    // The named places come in any order.
    [
      'pwsh -Command "Move-Item -Destination docs/summary.md -Path summary.tmp.md -Force"',
      [{ from: "summary.tmp.md", to: "docs/summary.md" }],
    ],
    ['pwsh -Command "Rename-Item summary.md -NewName archive.md"', [{ from: "summary.md", to: "archive.md" }]],
    // These leave the file where it is, or nobody here knows what they do.
    ["git rm --cached summary.md", []],
    ["git rm -n summary.md", []],
    ["git mv --dry-run summary.md archive.md", []],
    ['pwsh -Command "Remove-Item summary.md -WhatIf"', []],
    ['pwsh -Command "Remove-Item docs/* -Exclude summary.md"', []],
    ["mv -t docs summary.md", []],
    ["cp summary.md archive.md", []],
    ["git add summary.md", []],
    ["cat summary.md", []],
  ])("%s", (command, takesAway) => {
    expect(readCommand(command).takesAway).toEqual(takesAway);
  });
});

describe("which commands print a file", () => {
  it.each([
    ["cat docs/a.md", true],
    ["git show HEAD~1:docs/a.md", true],
    ["sed -n 1,40p docs/a.md", true],
    ['pwsh -Command "Get-Content docs/a.md | Select-Object -First 40"', true],
    ['bash -c "rg price src | head -n 5"', false],
    ["ls docs", false],
    ["git status", false],
    ["pnpm test", false],
  ])("%s", (command, prints) => {
    expect(readCommand(command).printsFile).toBe(prints);
  });
});

describe("which commands answer with exit code 1", () => {
  it.each([
    ["rg -n recieve", "always"],
    ["grep -r recieve src", "always"],
    ["findstr /s recieve *.ts", "always"],
    ["git grep recieve", "always"],
    ["diff a.txt b.txt", "always"],
    ["git diff --exit-code", "always"],
    ["git diff --quiet HEAD", "always"],
    ["npm audit --json", "when it prints"],
    ["pnpm outdated", "when it prints"],
    ['bash -c "cd app && rg -n recieve"', "always"],
    ['pwsh -Command "rg -n recieve src"', "always"],
    // The code can come from another part, or is hidden.
    ['bash -c "node fix.js && rg -n recieve"', undefined],
    ['bash -c "rg -n recieve || node fix.js"', undefined],
    ['bash -c "rg -n recieve | wc -l"', undefined],
    ["git diff", undefined],
    ["cat missing.txt", undefined],
    ["npm install", undefined],
    ["pnpm test", undefined],
    ["node a.js", undefined],
  ])("%s: %s", (command, answers) => {
    expect(readCommand(command).oneIsAnAnswer).toBe(answers);
  });
});

describe("which later check makes up for an earlier one", () => {
  it.each([
    ["pnpm test", "pnpm test", true],
    ["npx vitest run src/price.test.ts", "pnpm test", true],
    ["npx vitest run src/price.test.ts -t rounding", "npx vitest run src/price.test.ts", true],
    ["pnpm test", "npx vitest run --maxWorkers 2", true],
    ["pnpm test", "npx vitest run src/price.test.ts", false],
    ["npx vitest run src/price.test.ts", "npx vitest run src/cart.test.ts", false],
    ["pnpm --filter shop test", "pnpm --filter blog test", false],
    ["pnpm --filter shop test", "pnpm test", true],
    ["pnpm test", "pnpm --filter shop test", false],
    ["pnpm --filter @a/shop test", "pnpm --filter @a/shop --filter @a/blog test", true],
    ["npx vitest run src/price.test.ts src/cart.test.ts", "npx vitest run src/price.test.ts", false],
    ["npx vitest run src/price.test.ts", "npx vitest run src/price.test.ts src/cart.test.ts", true],
    ["npx vitest run src/price.test.ts", "npx vitest run src/price.test.ts -t rounding", false],
    ["npx jest --grep=price.v2", "npx jest --grep=price.v2 src/price.test.ts", false],
    ["npx jest --grep=price.v2", "npx jest", true],
    ["npx nx run shop:test", "npx nx run blog:test", false],
  ])("%s, then %s", (earlier, later, covered) => {
    expect(coversEarlierCheck(readCommand(later).scope, readCommand(earlier).scope)).toBe(covered);
  });
});
