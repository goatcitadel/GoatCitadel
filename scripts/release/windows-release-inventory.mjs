// The installer job produces one EXE and one sparse identity MSIX per architecture.
// Keep paths relative to the release-artifacts directory, including both MSIX copies.
export const WINDOWS_TARGETS = Object.freeze(["windows-x64", "windows-arm64"]);

export const SIGNED_ARTIFACTS = Object.freeze(
  WINDOWS_TARGETS.flatMap((target) => [
    `${target}-release-assets/GoatCitadel-Setup-${target}.exe`,
    `${target}-release-assets/GoatCitadel-Mission-Control-Windows-Identity.msix`,
  ]).sort(),
);

export const RELEASE_ASSETS = Object.freeze(
  [
    ...SIGNED_ARTIFACTS.flatMap((file) => [file, `${file}.sha256`, `${file}.sigstore.json`]),
    ...WINDOWS_TARGETS.flatMap((target) => [
      `${target}-release-assets/identity-manifest.json`,
      `${target}-release-assets/app/release-manifest.json`,
    ]),
  ].sort(),
);
