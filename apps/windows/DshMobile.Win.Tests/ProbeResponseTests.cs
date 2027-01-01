using System;
using System.Text;
using DshMobile.Win;
using Xunit;

namespace DshMobile.Win.Tests;

/// <summary>
/// The four answers the probe can give, and what each one means.
/// </summary>
/// <remarks>
/// Every outcome here maps to a different row in the device list, so they are pinned against
/// the exact bytes the gateway sends (see the gateway's native-probe tests): 200 with an
/// instance id, 401 for an unknown or revoked credential.
/// </remarks>
public class ProbeResponseTests
{
    private const string InstanceId = "a1b2c3";

    private static byte[] Response(string statusLine, string body, params string[] extraHeaders)
    {
        var builder = new StringBuilder();
        builder.Append(statusLine).Append("\r\n");
        builder.Append("Content-Type: application/json\r\n");
        foreach (var header in extraHeaders) builder.Append(header).Append("\r\n");
        builder.Append("Content-Length: ").Append(Encoding.UTF8.GetByteCount(body)).Append("\r\n");
        builder.Append("Connection: close\r\n\r\n");
        builder.Append(body);
        return Encoding.UTF8.GetBytes(builder.ToString());
    }

    [Fact]
    public void A200ReturnsTheInstanceId()
    {
        var raw = Response("HTTP/1.1 200 OK",
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"deviceExpiresAt\":99}}");
        Assert.Equal(InstanceId, GatewayAuth.ParseProbeResponse(raw));
    }

    [Theory]
    [InlineData("HTTP/1.1 401 Unauthorized")]
    [InlineData("HTTP/1.1 403 Forbidden")]
    public void ARejectedCredentialIsItsOwnOutcome(string statusLine)
    {
        var raw = Response(statusLine, "{\"error\":\"authentication_failed\"}");
        Assert.Throws<GatewayAuth.ProbeRejectedException>(() => GatewayAuth.ParseProbeResponse(raw));
    }

    [Fact]
    public void AMissingEndpointIsItsOwnOutcome()
    {
        // An older gateway without the probe endpoint; the caller falls back to discovery.
        var raw = Response("HTTP/1.1 404 Not Found", "{\"error\":\"not_found\"}");
        Assert.Throws<GatewayAuth.ProbeUnsupportedException>(() => GatewayAuth.ParseProbeResponse(raw));
    }

    [Fact]
    public void AnyOtherFailureIsNeitherReachableNorRejected()
    {
        // A 500 must not be read as "revoked": that would tell the user to re-pair a computer
        // that is merely unhappy right now.
        var raw = Response("HTTP/1.1 500 Internal Server Error", "{\"error\":\"boom\"}");
        var error = Assert.Throws<InvalidOperationException>(() => GatewayAuth.ParseProbeResponse(raw));
        Assert.DoesNotContain("revoked", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void AReplyWithoutAnInstanceIdIsNotAccepted()
    {
        var raw = Response("HTTP/1.1 200 OK", "{\"deviceId\":\"d1\"}");
        Assert.Throws<InvalidOperationException>(() => GatewayAuth.ParseProbeResponse(raw));
    }

    [Fact]
    public void ProbeDetailsWithoutIrohRelayReturnsNull()
    {
        var raw = Response("HTTP/1.1 200 OK",
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"deviceExpiresAt\":99}}");
        var details = GatewayAuth.ParseProbeResponseDetails(raw);
        Assert.Equal(InstanceId, details.InstanceId);
        Assert.Null(details.IrohRelayUrls);
    }

    [Fact]
    public void ProbeDetailsAcceptsEmptyIrohRelayArray()
    {
        var raw = Response("HTTP/1.1 200 OK",
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"deviceExpiresAt\":99,\"irohRelay\":[]}}");
        var details = GatewayAuth.ParseProbeResponseDetails(raw);
        Assert.Equal(InstanceId, details.InstanceId);
        Assert.NotNull(details.IrohRelayUrls);
        Assert.Empty(details.IrohRelayUrls);
    }

    [Fact]
    public void ProbeDetailsAcceptsCanonicalIrohRelayUrls()
    {
        var raw = Response("HTTP/1.1 200 OK",
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"deviceExpiresAt\":99," +
            "\"irohRelay\":[\"https://relay.example.com/\",\"https://relay2.example.com:8443/\"]}");
        var details = GatewayAuth.ParseProbeResponseDetails(raw);
        Assert.Equal(
            new[] { "https://relay.example.com/", "https://relay2.example.com:8443/" },
            details.IrohRelayUrls);
    }

    [Theory]
    [InlineData("\"not-an-array\"")]
    [InlineData("[123]")]
    [InlineData("[null]")]
    [InlineData("[\"https://relay.example.com\"]")] // missing trailing slash (non-canonical)
    [InlineData("[\"https://RELAY.example.com/\"]")] // uppercase (non-canonical)
    [InlineData("[\"https://relay.example.com/\",\"https://relay.example.com/\"]")] // duplicate
    [InlineData("[\"http://relay.example.com/\"]")] // non-https
    [InlineData("[\"https://127.0.0.1/\"]")] // IP literal
    [InlineData("[\"https://relay.example.com/path\"]")] // path
    [InlineData("[\"https://r1.e/\",\"https://r2.e/\",\"https://r3.e/\",\"https://r4.e/\",\"https://r5.e/\",\"https://r6.e/\",\"https://r7.e/\",\"https://r8.e/\",\"https://r9.e/\"]")] // > 8
    public void ProbeDetailsRejectsInvalidIrohRelay(string relayJson)
    {
        var raw = Response("HTTP/1.1 200 OK",
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"deviceExpiresAt\":99,\"irohRelay\":{relayJson}}}");
        Assert.Throws<InvalidOperationException>(() => GatewayAuth.ParseProbeResponseDetails(raw));
    }

    [Fact]
    public void ParseSessionAcceptsOptionalInstallationIdAndIrohRelay()
    {
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        var renewJson =
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"sessionToken\":\"st\"," +
            $"\"csrfToken\":\"ct\",\"sessionExpiresAt\":{future}," +
            "\"installationId\":\"inst-1\",\"irohRelay\":[\"https://relay.example.com/\"]}";
        var session = GatewayAuth.ParseSession(renewJson, InstanceId, requireDeviceCredential: false);
        Assert.Equal("st", session.SessionToken);
        Assert.Equal(new[] { "https://relay.example.com/" }, session.IrohRelayUrls);

        var pairJson =
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"sessionToken\":\"st\"," +
            $"\"csrfToken\":\"ct\",\"sessionExpiresAt\":{future}," +
            $"\"deviceToken\":\"dt\",\"deviceExpiresAt\":{future},\"irohRelay\":[]}}";
        var paired = GatewayAuth.ParseSession(pairJson, InstanceId, requireDeviceCredential: true);
        Assert.Equal("dt", paired.DeviceToken);
        Assert.NotNull(paired.IrohRelayUrls);
        Assert.Empty(paired.IrohRelayUrls);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void AuthIdentityMismatchIsTypedTerminalRejection(bool pair)
    {
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        var payload = $"{{\"instanceId\":\"other\",\"deviceId\":\"d1\",\"sessionToken\":\"st\",\"csrfToken\":\"ct\",\"sessionExpiresAt\":{future}" +
            (pair ? $",\"deviceToken\":\"dt\",\"deviceExpiresAt\":{future}" : "") + "}";
        var error = Assert.Throws<GatewayAuth.ProbeRejectedException>(() =>
            GatewayAuth.ParseSession(payload, InstanceId, pair));
        foreach (var channel in new[] { "iroh", "lan", "remote" })
        {
            var device = new SavedDevice { Channel = channel, Hostname = "gateway.example" };
            Assert.True(IrohRecoveryPolicy.IsTerminalAuthFailure(error, device));
            Assert.Equal(ConnectionFailureKind.CredentialExpired,
                ConnectionDiagnosis.Diagnose(error, "", new ConnectionTarget(channel, device.Hostname)).Kind);
        }
    }

    [Fact]
    public void ParseSessionWithoutIrohRelayReturnsNull()
    {
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        var renewJson =
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"sessionToken\":\"st\"," +
            $"\"csrfToken\":\"ct\",\"sessionExpiresAt\":{future}}}";
        var session = GatewayAuth.ParseSession(renewJson, InstanceId, requireDeviceCredential: false);
        Assert.Null(session.IrohRelayUrls);
    }

    [Fact]
    public void ParseSessionRejectsNonCanonicalIrohRelay()
    {
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        var renewJson =
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"sessionToken\":\"st\"," +
            $"\"csrfToken\":\"ct\",\"sessionExpiresAt\":{future}," +
            "\"irohRelay\":[\"https://relay.example.com\"]}";
        Assert.Throws<InvalidOperationException>(() =>
            GatewayAuth.ParseSession(renewJson, InstanceId, requireDeviceCredential: false));
    }

    [Fact]
    public void ParseSessionStillRejectsUnknownExtraField()
    {
        var future = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds();
        var renewJson =
            $"{{\"instanceId\":\"{InstanceId}\",\"deviceId\":\"d1\",\"sessionToken\":\"st\"," +
            $"\"csrfToken\":\"ct\",\"sessionExpiresAt\":{future},\"unexpected\":true}}";
        Assert.Throws<InvalidOperationException>(() =>
            GatewayAuth.ParseSession(renewJson, InstanceId, requireDeviceCredential: false));
    }
}