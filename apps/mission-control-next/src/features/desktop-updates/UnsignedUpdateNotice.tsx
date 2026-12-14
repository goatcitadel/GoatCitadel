/** Never use a release-provided URL or download action here. */
export function UnsignedUpdateNotice({ version }: { version?: string | null }) {
  if (!version || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version)) return null;
  return (
    <p className="text-sm text-fg-secondary">
      Unsigned Windows {version} is available. Windows cannot verify the publisher.{" "}
      <a
        className="text-accent underline"
        target="_blank"
        rel="noopener noreferrer"
        href={"https://github.com/goatcitadel/GoatCitadel/releases/tag/windows-unsigned-" + version}
      >
        Review the download and checksum instructions on GitHub
      </a>
    </p>
  );
}
