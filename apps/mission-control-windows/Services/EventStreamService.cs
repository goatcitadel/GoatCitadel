using System.Diagnostics;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using GoatCitadel.MissionControl.Windows.Models;

namespace GoatCitadel.MissionControl.Windows.Services;

public sealed class EventStreamService
{
    public static readonly TimeSpan HealthyStreamDuration = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan CleanCloseBaseDelay = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan CleanCloseMaxDelay = TimeSpan.FromSeconds(30);

    private readonly Func<CancellationToken, Task<DesktopRuntimeStatus>> _readRuntimeStatus;
    private readonly Func<HttpClient> _clientFactory;

    public EventStreamService(RuntimeStatusService runtimeStatusService, Func<HttpClient>? clientFactory = null)
        : this(runtimeStatusService.ReadStatusAsync, clientFactory)
    {
    }

    internal EventStreamService(
        Func<CancellationToken, Task<DesktopRuntimeStatus>> readRuntimeStatus,
        Func<HttpClient>? clientFactory = null)
    {
        _readRuntimeStatus = readRuntimeStatus;
        _clientFactory = clientFactory ?? (() => new HttpClient
        {
            Timeout = TimeSpan.FromSeconds(75),
        });
    }

    public event Action<ApprovalNotificationPayload>? ApprovalCreated;
    public event Action<OperatorAttentionPayload>? OperatorAttention;
    public event Action<string, string>? WatcherError;

    public async Task RunAsync(DesktopRuntimeStatus runtime, CancellationToken cancellationToken)
    {
        if (!runtime.IsReady)
        {
            return;
        }

        var gatewayUrl = runtime.GatewayUrl;
        var token = runtime.DesktopEventStream?.Token;
        using var client = _clientFactory();
        var shortStreamCount = 0;
        var retriedAuthentication = false;
        var reportedAuthenticationFailure = false;
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                using var request = BuildEventStreamRequest(gatewayUrl, token);
                using var response = await client.SendAsync(
                    request,
                    HttpCompletionOption.ResponseHeadersRead,
                    cancellationToken);

                if (!response.IsSuccessStatusCode)
                {
                    if ((int)response.StatusCode is 401 or 403)
                    {
                        var credential = await RefreshDesktopEventStreamCredentialAsync(gatewayUrl, cancellationToken);
                        if (credential is not null)
                        {
                            token = credential.Token;
                            if (!retriedAuthentication)
                            {
                                retriedAuthentication = true;
                                continue;
                            }
                        }

                        if (!reportedAuthenticationFailure)
                        {
                            reportedAuthenticationFailure = true;
                            WatcherError?.Invoke(
                                "desktop_sse_auth_failed",
                                "Desktop approval notifications could not authenticate to the gateway event stream.");
                        }
                    }

                    await DelayOrCancel(TimeSpan.FromSeconds(10), cancellationToken);
                    continue;
                }

                retriedAuthentication = false;
                reportedAuthenticationFailure = false;
                var streamOpenedAt = Stopwatch.GetTimestamp();
                await ReadSseAsync(response, cancellationToken);
                if (cancellationToken.IsCancellationRequested)
                {
                    return;
                }

                // The gateway ended the stream cleanly (restart, lease replacement,
                // proxy idle close). Back off before reconnecting so repeated quick
                // closes cannot turn into a tight reconnect loop.
                shortStreamCount = Stopwatch.GetElapsedTime(streamOpenedAt) >= HealthyStreamDuration
                    ? 0
                    : shortStreamCount + 1;
                await DelayOrCancel(
                    ComputeCleanCloseReconnectDelay(shortStreamCount, Random.Shared.NextDouble()),
                    cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            catch (HttpRequestException error)
            {
                await HandleStreamFailureAsync(error, cancellationToken);
            }
            catch (IOException error)
            {
                await HandleStreamFailureAsync(error, cancellationToken);
            }
            catch (InvalidOperationException error)
            {
                await HandleStreamFailureAsync(error, cancellationToken);
            }
            catch (JsonException error)
            {
                await HandleStreamFailureAsync(error, cancellationToken);
            }
            catch (TaskCanceledException error)
            {
                await HandleStreamFailureAsync(error, cancellationToken);
            }
            catch (UriFormatException error)
            {
                await HandleStreamFailureAsync(error, cancellationToken);
            }
        }
    }

    /// <summary>
    /// Delay before reconnecting after the gateway closed the stream cleanly.
    /// A stream that stayed open past <see cref="HealthyStreamDuration"/> gets the
    /// base delay; each consecutive short-lived stream doubles it up to the cap.
    /// <paramref name="jitterSample"/> in [0, 1) spreads the delay by ±20%.
    /// </summary>
    public static TimeSpan ComputeCleanCloseReconnectDelay(int consecutiveShortStreams, double jitterSample)
    {
        var exponent = Math.Clamp(consecutiveShortStreams - 1, 0, 10);
        var seconds = Math.Min(
            CleanCloseBaseDelay.TotalSeconds * Math.Pow(2, exponent),
            CleanCloseMaxDelay.TotalSeconds);
        var jitter = 0.8 + (Math.Clamp(jitterSample, 0, 1) * 0.4);
        return TimeSpan.FromSeconds(seconds * jitter);
    }

    public static string BuildEventStreamUrl(string gatewayUrl) =>
        $"{gatewayUrl.TrimEnd('/')}/api/v1/events/stream?replay=0";

    /// <summary>
    /// The bridge token travels as a bearer header, never in the URL, so it cannot
    /// end up in proxy, gateway or diagnostics logs that record request URLs.
    /// </summary>
    public static HttpRequestMessage BuildEventStreamRequest(string gatewayUrl, string? token)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, BuildEventStreamUrl(gatewayUrl));
        if (!string.IsNullOrWhiteSpace(token))
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token.Trim());
        }

        return request;
    }

    public static bool TryParseApprovalNotification(string data, out ApprovalNotificationPayload payload)
    {
        payload = new ApprovalNotificationPayload();
        var root = ParseObject(data);
        if (root is null || root["eventType"]?.GetValue<string>() != "approval_created")
        {
            return false;
        }

        var eventPayload = root["payload"]?.AsObject();
        var approvalId =
            eventPayload?["approvalId"]?.GetValue<string>() ??
            root["links"]?["approvalId"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(approvalId))
        {
            return false;
        }

        payload = new ApprovalNotificationPayload
        {
            ApprovalId = approvalId,
            WorkspaceId = eventPayload?["workspaceId"]?.GetValue<string>() ??
                eventPayload?["linkage"]?["workspaceId"]?.GetValue<string>() ?? root["links"]?["workspaceId"]?.GetValue<string>(),
            Kind = eventPayload?["kind"]?.GetValue<string>(),
            RiskLevel = eventPayload?["riskLevel"]?.GetValue<string>(),
            Status = eventPayload?["status"]?.GetValue<string>(),
        };
        return true;
    }

    public static bool TryParseOperatorAttentionNotification(string data, out OperatorAttentionPayload payload)
    {
        payload = new OperatorAttentionPayload();
        var root = ParseObject(data);
        if (root is null)
        {
            return false;
        }

        var eventType = root["eventType"]?.GetValue<string>()?.ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(eventType) || eventType == "approval_created")
        {
            return false;
        }

        // llama.cpp publishes a structured status snapshot. Only text fields are
        // notification signals, and a snapshot must not disconnect the event stream.
        static string ReadSignal(JsonNode? node) =>
            node is JsonValue value && value.TryGetValue<string>(out var text)
                ? text.ToLowerInvariant()
                : "";

        var eventPayload = root["payload"] as JsonObject;
        var payloadEvent = ReadSignal(eventPayload?["event"]);
        var payloadStatus = ReadSignal(eventPayload?["status"]);
        var signal = $"{eventType} {payloadEvent} {payloadStatus}";

        if (signal.Contains("run_completed", StringComparison.Ordinal) ||
            signal.Contains("run.completed", StringComparison.Ordinal) ||
            signal.Contains("run.stopped", StringComparison.Ordinal) ||
            signal.Contains("run_stopped", StringComparison.Ordinal) ||
            (IsRunLikeSignal(signal) && signal.Contains("completed", StringComparison.Ordinal)))
        {
            payload = new OperatorAttentionPayload
            {
                Title = "GoatCitadel run completed",
                Body = "Results are ready to review.",
                RoutePath = "/ops/activity",
            };
            return true;
        }

        if (signal.Contains("run_failed", StringComparison.Ordinal) ||
            signal.Contains("run.failed", StringComparison.Ordinal) ||
            IsRuntimeDegradedSignal(signal) ||
            (IsRunLikeSignal(signal) &&
             (signal.Contains("failed", StringComparison.Ordinal) ||
              signal.Contains("failure", StringComparison.Ordinal) ||
              signal.Contains("error", StringComparison.Ordinal) ||
              signal.Contains("critical", StringComparison.Ordinal))))
        {
            payload = new OperatorAttentionPayload
            {
                Title = "GoatCitadel needs attention",
                Body = "A run or runtime signal needs operator review.",
                RoutePath = "/ops/notifications",
                // Ordinary run failures play through Mission Control's scoped Inbox delivery.
                HostSoundCue = signal.Contains("critical", StringComparison.Ordinal) ? "critical"
                    : IsRuntimeDegradedSignal(signal) ? "problem" : null,
            };
            return true;
        }

        if (signal.Contains("paused_for_approval", StringComparison.Ordinal) ||
            signal.Contains("waiting_for_operator", StringComparison.Ordinal) ||
            (IsRunLikeSignal(signal) &&
             (signal.Contains("blocked", StringComparison.Ordinal) ||
              signal.Contains("requires_operator", StringComparison.Ordinal))))
        {
            payload = new OperatorAttentionPayload
            {
                Title = "GoatCitadel is waiting",
                Body = "Work is paused until the operator responds.",
                RoutePath = string.IsNullOrWhiteSpace(eventPayload?["approvalId"]?.GetValue<string>() ?? root["links"]?["approvalId"]?.GetValue<string>())
                    ? "/inbox"
                    : new ApprovalNotificationPayload
                    {
                        ApprovalId = eventPayload?["approvalId"]?.GetValue<string>() ?? root["links"]!["approvalId"]!.GetValue<string>(),
                        WorkspaceId = eventPayload?["workspaceId"]?.GetValue<string>() ?? root["links"]?["workspaceId"]?.GetValue<string>(),
                    }.RoutePath,
            };
            return true;
        }

        return false;
    }

    private async Task ReadSseAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
        using var reader = new StreamReader(stream);
        var dataLines = new List<string>();
        while (!cancellationToken.IsCancellationRequested)
        {
            var line = await reader.ReadLineAsync(cancellationToken);
            if (line is null)
            {
                break;
            }

            if (line.StartsWith("data:", StringComparison.Ordinal))
            {
                dataLines.Add(line["data:".Length..].TrimStart());
                continue;
            }

            if (line.Trim().Length == 0 && dataLines.Count > 0)
            {
                DispatchEvent(string.Join("\n", dataLines));
                dataLines.Clear();
            }
        }
    }

    private void DispatchEvent(string data)
    {
        if (TryParseApprovalNotification(data, out var approval))
        {
            ApprovalCreated?.Invoke(approval);
            return;
        }

        if (TryParseOperatorAttentionNotification(data, out var attention))
        {
            OperatorAttention?.Invoke(attention);
        }
    }

    private async Task<DesktopEventStreamCredential?> RefreshDesktopEventStreamCredentialAsync(
        string gatewayUrl, CancellationToken cancellationToken)
    {
        var status = await _readRuntimeStatus(cancellationToken);
        var credential = status.DesktopEventStream;
        return status.IsReady &&
            TrimTrailingSlash(status.GatewayUrl) == TrimTrailingSlash(gatewayUrl) &&
            credential is not null &&
            (!string.IsNullOrWhiteSpace(credential.Token) || credential.AuthMode == "none")
                ? credential
                : null;
    }

    private static JsonObject? ParseObject(string data)
    {
        try
        {
            return JsonNode.Parse(data)?.AsObject();
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static bool IsRunLikeSignal(string signal) =>
        signal.Contains("run_", StringComparison.Ordinal) ||
        signal.Contains("run.", StringComparison.Ordinal) ||
        signal.Contains("orchestration", StringComparison.Ordinal) ||
        signal.Contains("durable", StringComparison.Ordinal) ||
        signal.Contains("code_mode", StringComparison.Ordinal);

    private static bool IsRuntimeDegradedSignal(string signal) =>
        signal.Contains("degraded", StringComparison.Ordinal) ||
        signal.Contains("provider_failed", StringComparison.Ordinal) ||
        signal.Contains("gateway_failed", StringComparison.Ordinal) ||
        signal.Contains("health_failed", StringComparison.Ordinal) ||
        signal.Contains("daemon_stopped", StringComparison.Ordinal);

    private static string TrimTrailingSlash(string value) => value.TrimEnd('/');

    private async Task HandleStreamFailureAsync(Exception error, CancellationToken cancellationToken)
    {
        WatcherError?.Invoke("desktop_sse_stream_failed", error.Message);
        await DelayOrCancel(TimeSpan.FromSeconds(5), cancellationToken);
    }

    private static async Task DelayOrCancel(TimeSpan duration, CancellationToken cancellationToken)
    {
        try
        {
            await Task.Delay(duration, cancellationToken);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return;
        }
    }
}
