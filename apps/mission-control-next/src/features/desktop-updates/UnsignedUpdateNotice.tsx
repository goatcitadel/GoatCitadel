/** Never use a release-provided URL or download action here. */
export function UnsignedUpdateNotice({
  version,
  manualStableVersion,
}: {
  version?: string | null;
  manualStableVersion?: string | null;
}) {
  const stable = manualStableVersion === "1.0.0";
  if (manualStableVersion != null && !stable) return null;
  if (!stable && (!version || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version))) return null;
  const tag = stable ? "1.0.0" : "windows-unsigned-" + version;
  return (
    <p className="text-sm text-fg-secondary">
      {stable ? (
        <>
          <strong className="text-fg">Windows 1.0.0 Stable is available.</strong> This installer is unsigned.{" "}
        </>
      ) : (
        <>Unsigned Windows {version} is available. </>
      )}
      Windows cannot verify the publisher.{stable ? <br /> : " "}
      <a
        className={stable ? "mt-1 inline-block text-accent underline" : "text-accent underline"}
        target="_blank"
        rel="noopener noreferrer"
        href={"https://github.com/goatcitadel/GoatCitadel/releases/tag/" + tag}
      >
        {stable ? "Manual update guide on GitHub" : "Review the download and checksum instructions on GitHub"}
      </a>
    </p>
  );
}
