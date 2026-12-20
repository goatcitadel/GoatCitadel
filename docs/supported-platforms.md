# Supported Platforms

This table is the current `1.0` installer support matrix for GoatCitadel.

| OS | Arch | Package | Minimum runtime expectation | Status |
| --- | --- | --- | --- | --- |
| Windows | x64 | `GoatCitadel-Setup-windows-x64.exe` | Windows 10+ | Supported |
| Windows | arm64 | `GoatCitadel-Setup-windows-arm64.exe` | Windows 11 on ARM | Supported |
| macOS | x64 | n/a | macOS 13+ source/dev install | Development-only |
| macOS | arm64 | `GoatCitadel-1.0.0-macos-arm64.dmg` | macOS 13+ ad-hoc DMG smoke | Experimental, manual only |
| Linux | x64 | `GoatCitadel-1.0.0-linux-x64.tar.gz` | glibc 2.31+ source/dev install, Docker, or experimental browser-launcher tarball | Experimental, manual only |
| Linux | arm64 | n/a | Deferred until voice/runtime parity is ready | Not shipped |

## Notes

- Windows installer artifacts include an embedded Node runtime, the built Mission Control Next assets, the native WinUI 3 / Windows App SDK Mission Control desktop host, and, for signed public release lanes, a sparse MSIX external-location identity package. Package identity is registered during install when the signed identity package is present; notification click routing still requires exact-build workflow or manual smoke before public copy can claim that specific behavior.
- `experimental-packaging.yml` runs macOS arm64 DMG and Linux x64 archive smoke on request. The DMG uses ad-hoc signing and lacks notarization. The archive contains a browser launcher. Both outputs remain workflow artifacts outside the Windows 1.0 stable release.
- Installer-managed optional components, such as Chromium and the local voice runtime, are still platform-dependent.
- NPU sidecar support is retired from the shipped 1.0 source and installer path; local model work should use llama.cpp, Ollama, LM Studio, LocalAI, or external providers.
