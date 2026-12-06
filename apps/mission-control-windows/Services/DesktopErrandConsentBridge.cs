using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace GoatCitadel.MissionControl.Windows.Services;

internal sealed class DesktopErrandConsentBridge
{
    private readonly Guid _id = Guid.NewGuid();
    private readonly byte[] _key = RandomNumberGenerator.GetBytes(32);

    internal string LaunchValue => $"{_id:N}:{Convert.ToHexStringLower(_key)}";

    internal async Task ListenAsync(Func<Process, CancellationToken, Task<byte[]>> pick, CancellationToken stopping)
    {
        using var self = Process.GetCurrentProcess();
        while (!stopping.IsCancellationRequested)
        {
            using var pipe = new NamedPipeServerStream($"GoatCitadel.DesktopConsent.1.{_id:N}", PipeDirection.InOut,
                1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly | PipeOptions.FirstPipeInstance);
            try
            {
                await pipe.WaitForConnectionAsync(stopping);
                if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out uint pid) || pid == self.Id) continue;
                using var client = Process.GetProcessById(checked((int)pid));
                if (client.SessionId != self.SessionId) continue;
                using var handshake = CancellationTokenSource.CreateLinkedTokenSource(stopping);
                handshake.CancelAfter(TimeSpan.FromSeconds(4));
                byte[] nonce = new byte[33];
                RandomNumberGenerator.Fill(nonce.AsSpan(0, 32));
                await pipe.WriteAsync(nonce.AsMemory(0, 32), handshake.Token);
                byte[] clientProof = new byte[32];
                await pipe.ReadExactlyAsync(clientProof, handshake.Token);
                if (!CryptographicOperations.FixedTimeEquals(clientProof, HMACSHA256.HashData(_key, nonce))) continue;
                nonce[32] = 1;
                await pipe.WriteAsync(HMACSHA256.HashData(_key, nonce), handshake.Token);

                using var consent = CancellationTokenSource.CreateLinkedTokenSource(stopping);
                consent.CancelAfter(TimeSpan.FromSeconds(60));
                var closed = CancelOnPeerCloseAsync(pipe, consent);
                try
                {
                    byte[] reply = await pick(client, consent.Token);
                    try
                    {
                        byte[] size = new byte[2];
                        BinaryPrimitives.WriteUInt16BigEndian(size, checked((ushort)reply.Length));
                        await pipe.WriteAsync(size, consent.Token);
                        await pipe.WriteAsync(reply, consent.Token);
                        // Keep the server handle alive until the client consumes the full reply.
                        await closed.WaitAsync(consent.Token);
                    }
                    finally { CryptographicOperations.ZeroMemory(reply); }
                }
                finally
                {
                    consent.Cancel();
                    await closed;
                }
            }
            catch (Exception error) when (error is IOException or ArgumentException or InvalidOperationException or
                OperationCanceledException or System.ComponentModel.Win32Exception)
            {
                // A rejected, cancelled or vanished peer gets no ticket. Accept a new connection.
            }
        }
    }

    private static async Task CancelOnPeerCloseAsync(NamedPipeServerStream pipe, CancellationTokenSource pending)
    {
        try { await pipe.ReadExactlyAsync(new byte[1], pending.Token); }
        catch (OperationCanceledException) when (pending.IsCancellationRequested) { return; }
        catch (IOException)
        {
            // EOF or a pipe failure means the peer can no longer receive a ticket.
            pending.Cancel();
            return;
        }
        pending.Cancel();
    }

    internal static byte[] Ticket(Guid session, int windowsSession, byte[] secret) => JsonSerializer.SerializeToUtf8Bytes(
        new { session, windowsSession, secret = Convert.ToHexStringLower(secret) });

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint processId);
}
