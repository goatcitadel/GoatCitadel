// Optional on machines without the x64 MSVC toolchain. An actual build error
// must fail packaging instead of silently shipping a stale accelerator.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function buildQwenHost(outputDir) {
  const programFiles = process.env["ProgramFiles(x86)"];
  if (!programFiles) return false;
  const finder = path.join(programFiles, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!fs.existsSync(finder)) return false;
  const vs = execFileSync(
    finder,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
    ],
    { encoding: "utf8", windowsHide: true },
  ).trim();
  if (!vs) return false;
  const version = fs
    .readFileSync(path.join(vs, "VC", "Auxiliary", "Build", "Microsoft.VCToolsVersion.default.txt"), "utf8")
    .trim();
  const tools = path.join(vs, "VC", "Tools", "MSVC", version);
  const toolBin = path.join(tools, "bin", "Hostx64", "x64");
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const kits = path.join(programFiles, "Windows Kits", "10");
  if (!fs.existsSync(path.join(kits, "Include"))) return false;
  const sdk = fs
    .readdirSync(path.join(kits, "Include"))
    .filter((v) => /^10\.0\.\d+\.0$/.test(v) && fs.existsSync(path.join(kits, "Lib", v, "um", "x64", "kernel32.lib")))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .at(-1);
  if (!sdk) return false;
  const source = fileURLToPath(new URL("../../../apps/gateway/native/qwen-host.cpp", import.meta.url));
  fs.mkdirSync(outputDir, { recursive: true });
  const obj = path.join(outputDir, "qwen-host.obj");
  try {
    execFileSync(
      path.join(toolBin, "cl.exe"),
      [
        "/nologo",
        "/std:c++20",
        "/EHsc",
        "/O2",
        "/MD",
        "/guard:cf",
        "/Fo" + obj,
        "/Fe" + path.join(outputDir, "goat-qwen-host.exe"),
        source,
        "/link",
        // The cache fingerprints this executable. Keep link timestamps from invalidating unchanged builds.
        "/Brepro",
        "/STACK:8388608",
        "/guard:cf",
      ],
      {
        windowsHide: true,
        stdio: "inherit",
        env: {
          ...process.env,
          [pathKey]: [toolBin, process.env[pathKey]].filter(Boolean).join(path.delimiter),
          INCLUDE: [
            path.join(tools, "include"),
            ...["ucrt", "um", "shared"].map((part) => path.join(kits, "Include", sdk, part)),
          ].join(";"),
          LIB: [
            path.join(tools, "lib", "x64"),
            ...["ucrt", "um"].map((part) => path.join(kits, "Lib", sdk, part, "x64")),
          ].join(";"),
        },
      },
    );
  } finally {
    fs.rmSync(obj, { force: true });
  }
  return true;
}
