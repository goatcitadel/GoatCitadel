import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RESPONSIVE_BREAKPOINTS } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";

const srcRoot = fileURLToPath(new URL("../../", import.meta.url));

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? cssFiles(full) : name.endsWith(".css") ? [full] : [];
  });
}

describe("Tailwind isolation", () => {
  it("imports Tailwind only from the cockpit stylesheet", () => {
    const importers = cssFiles(srcRoot)
      .filter((file) => readFileSync(file, "utf8").includes('@import "tailwindcss"'))
      .map((file) => path.relative(srcRoot, file).replace(/\\/g, "/"));
    expect(importers).toEqual(["cockpit/styles/cockpit.css"]);
  });

  it("defines both themes and the density variant", () => {
    const css = readFileSync(fileURLToPath(new URL("./cockpit.css", import.meta.url)), "utf8");
    expect(css).toContain('@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));');
    expect(css).toContain('@custom-variant compact (&:where([data-density="compact"], [data-density="compact"] *));');
    expect(css).toMatch(/--text-md:\s*1rem;/);
  });

  it("uses the same pixel boundaries as the shell, independent of browser font size", () => {
    const css = readFileSync(fileURLToPath(new URL("./cockpit.css", import.meta.url)), "utf8");
    const { phone, desktop, wide, large } = RESPONSIVE_BREAKPOINTS;
    for (const [size, pixels] of Object.entries({ sm: phone, md: desktop, lg: wide, xl: large })) {
      expect(css).toContain(`--breakpoint-${size}: ${pixels}px;`);
    }
  });
});
