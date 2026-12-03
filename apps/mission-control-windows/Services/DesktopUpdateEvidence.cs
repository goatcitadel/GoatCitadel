using System.Security.Cryptography;
using System.Text;

namespace GoatCitadel.MissionControl.Windows.Services;

/// <summary>The exact detached files authenticated by the stable release verifier.</summary>
internal sealed class DesktopUpdateEvidence(string certificateText, string proofText)
{
    internal const string CertificateName = "release-certificate.json";
    internal const string ProofName = "release-certificate.sigstore.json";
    internal const int MaxFileBytes = 2 * 1024 * 1024;

    private readonly byte[] _certificate = Encoding.UTF8.GetBytes(certificateText);
    private readonly byte[] _proof = Encoding.UTF8.GetBytes(proofText);

    internal string CertificateSha256 => Convert.ToHexString(SHA256.HashData(_certificate));
    internal string ProofSha256 => Convert.ToHexString(SHA256.HashData(_proof));

    internal async Task StageAsync(string installer, CancellationToken token)
    {
        var directory = GetDirectory(installer);
        DesktopUpdateStore.AssertRegularPath(directory);
        Directory.CreateDirectory(directory);
        await WriteFileAsync(Path.Join(directory, CertificateName), _certificate, token);
        await WriteFileAsync(Path.Join(directory, ProofName), _proof, token);
    }

    internal async Task VerifyAsync(string installer, CancellationToken token)
    {
        var directory = GetDirectory(installer);
        await VerifyFileAsync(Path.Join(directory, CertificateName), _certificate, token);
        await VerifyFileAsync(Path.Join(directory, ProofName), _proof, token);
    }

    private static string GetDirectory(string installer) =>
        Path.Join(Path.GetDirectoryName(installer), "release-evidence");

    private static async Task WriteFileAsync(string path, byte[] bytes, CancellationToken token)
    {
        DesktopUpdateStore.AssertRegularPath(path);
        var temporary = Path.Combine(Path.GetDirectoryName(path)!, Guid.NewGuid().ToString("N") + ".tmp");
        var created = false;
        try
        {
            await using (var output = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                4096, FileOptions.Asynchronous))
            {
                created = true;
                await output.WriteAsync(bytes, token);
            }
            token.ThrowIfCancellationRequested();
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            if (created) File.Delete(temporary);
        }
    }

    private static async Task VerifyFileAsync(string path, byte[] expected, CancellationToken token)
    {
        const string message = "Signed update evidence is missing or changed. Check for updates and download it again.";
        DesktopUpdateStore.AssertRegularPath(path);
        if (!File.Exists(path)) throw new IOException(message);
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (stream.Length != expected.Length) throw new IOException(message);
        var actual = await SHA256.HashDataAsync(stream, token);
        if (!actual.AsSpan().SequenceEqual(SHA256.HashData(expected))) throw new IOException(message);
    }
}
