using Xunit;

namespace DshMobile.Win.Tests;

public class WebViewPolicyTests
{
    private const string Gateway = "https://192.168.1.18:3443";

    [Theory]
    [InlineData("https://192.168.1.18:3443/mobile-access/pair")]
    [InlineData("https://192.168.1.18:3443/")]
    [InlineData("HTTPS://192.168.1.18:3443/x")]
    public void AcceptsExactOriginPaths(string url)
    {
        Assert.True(WebViewPolicy.IsSameGatewayOrigin(url, Gateway));
    }

    [Theory]
    [InlineData("https://192.168.1.18:9999/")]   // different port
    [InlineData("https://192.168.1.99:3443/")]   // different host
    [InlineData("https://192.168.1.18/")]        // default port is a different authority
    [InlineData("http://192.168.1.18:3443/")]    // not https
    [InlineData("https://evil.example/")]        // unrelated host
    [InlineData("https://@192.168.1.18:3443/")]  // empty explicit userinfo
    [InlineData("https://u:p@192.168.1.18:3443/")] // explicit userinfo
    [InlineData(@"https:\\@192.168.1.18:3443/")]   // backslash-introduced authority
    [InlineData(@"https://evil.example\@192.168.1.18:3443/")] // backslash in authority
    [InlineData("blob:https://192.168.1.18:3443/1234")] // blob is not a navigation/permission origin
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("not a url")]
    public void RejectsOtherOrigins(string url)
    {
        Assert.False(WebViewPolicy.IsSameGatewayOrigin(url, Gateway));
    }

    [Theory]
    [InlineData("not a gateway")]
    [InlineData("http://192.168.1.18:3443/")]
    [InlineData("https://@192.168.1.18:3443/")]
    [InlineData("")]
    public void RejectsBadGatewayOrigin(string gateway)
    {
        Assert.False(WebViewPolicy.IsSameGatewayOrigin("https://192.168.1.18:3443/", gateway));
    }

    [Theory]
    [InlineData("https://192.168.1.18:3443/files/report.pdf")]
    [InlineData("blob:https://192.168.1.18:3443/550e8400-e29b-41d4-a716-446655440000")]
    [InlineData("BLOB:HTTPS://192.168.1.18:3443/abc-123")]
    public void AllowsSameOriginAndBlobDownloads(string url)
    {
        Assert.True(WebViewPolicy.IsAllowedDownload(url, Gateway));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("blob:null/550e8400")]
    [InlineData("blob:http://192.168.1.18:3443/id")]
    [InlineData("blob:https://evil.example/id")]
    [InlineData("blob:https://192.168.1.18:9999/id")]
    [InlineData("blob:https://@192.168.1.18:3443/id")]
    [InlineData("blob:https://192.168.1.18:3443/")]
    [InlineData("blob:https://192.168.1.18:3443/a/b")]
    [InlineData("blob:https://192.168.1.18:3443/a\\b")]
    [InlineData("blob:https://192.168.1.18:3443/id?query=1")]
    [InlineData("blob:https://192.168.1.18:3443/id#frag")]
    [InlineData("blob:https://192.168.1.18:3443/has space")]
    [InlineData("blob:https://192.168.1.18:3443/bad\nid")]
    [InlineData("blob:https://192.168.1.18:3443/..")]
    [InlineData("blob:https://192.168.1.18:3443/a..b")]
    [InlineData("blob:https://192.168.1.18:3443/%2e%2e")]
    [InlineData("blob:https://192.168.1.18:3443/a%2fb")]
    [InlineData("blob:https://192.168.1.18:3443/a%5cb")]
    [InlineData("https://evil.example/file.pdf")]
    [InlineData("http://192.168.1.18:3443/file.pdf")]
    public void RejectsUnsafeOrOffOriginDownloads(string? url)
    {
        Assert.False(WebViewPolicy.IsAllowedDownload(url, Gateway));
    }

    [Theory]
    [InlineData(@"C:\Users\me\Downloads\report.csv", "blob:https://192.168.1.18:3443/550e8400-e29b-41d4-a716-446655440000", "report.csv")]
    [InlineData("/tmp/archive.tar.gz", "https://192.168.1.18:3443/api/export", "archive.tar.gz")]
    [InlineData(null, "blob:https://192.168.1.18:3443/550e8400-e29b-41d4-a716-446655440000", "download")]
    [InlineData("", "blob:https://192.168.1.18:3443/550e8400-e29b-41d4-a716-446655440000", "download")]
    [InlineData(@"C:\Users\me\Downloads\", "blob:https://192.168.1.18:3443/550e8400", "download")]
    [InlineData("/tmp/dir/", "https://192.168.1.18:3443/files/summary.pdf?dl=1", "summary.pdf")]
    [InlineData(".", "https://192.168.1.18:3443/files/summary.pdf", "summary.pdf")]
    [InlineData("..", "https://192.168.1.18:3443/files/summary.pdf", "summary.pdf")]
    [InlineData("bad\u0001name.txt", "blob:https://192.168.1.18:3443/550e8400", "download")]
    [InlineData(null, "https://192.168.1.18:3443/", "download")]
    public void PicksSafeSuggestedDownloadFileName(string? resultFilePath, string? rawUri, string expected)
    {
        Assert.Equal(expected, WebViewPolicy.SuggestedDownloadFileName(resultFilePath, rawUri));
    }
}
