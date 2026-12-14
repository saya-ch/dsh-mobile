using System;
using System.Globalization;
using Xunit;

namespace DshMobile.Win.Tests;

/// <summary>
/// Covers the interface-language preference: which culture a stored value resolves to, and
/// that an unusable value cannot leave the client in a language it does not ship.
/// </summary>
public class InterfaceLanguageTests
{
    [Theory]
    [InlineData("system")]
    [InlineData("")]
    [InlineData(null)]
    public void UnknownPreferenceFollowsTheSystem(string? stored)
    {
        var system = CultureInfo.GetCultureInfo("zh-HK");
        Assert.Equal("zh-TW", InterfaceLanguages.Resolve(stored, system).Name);
    }

    [Theory]
    [InlineData("ja")]
    [InlineData("de")]
    [InlineData("zh-CN")]
    [InlineData("zh-TW")]
    public void KnownPreferenceResolvesToThatCulture(string stored)
    {
        var resolved = InterfaceLanguages.Resolve(stored);
        Assert.Equal(stored, resolved.Name);
    }

    [Fact]
    public void AnUnknownCultureNameFallsBackInsteadOfThrowing()
    {
        // A hand-edited settings.json must not break the client on startup.
        var system = CultureInfo.GetCultureInfo("en-US");
        Assert.Equal(system, InterfaceLanguages.Resolve("not-a-culture", system));
    }

    [Fact]
    public void EveryShippedOptionResolves()
    {
        // The picker lists options the client must be able to render.
        foreach (var option in InterfaceLanguages.All)
        {
            var resolved = InterfaceLanguages.Resolve(option.Culture);
            Assert.NotNull(resolved);
        }
    }

    [Fact]
    public void EveryOptionExceptSystemHasAShippedSatellite()
    {
        // Chinese is the neutral resource and lives in the client assembly itself, so it has
        // no satellite file. Every other entry needs one, or the picker would offer a
        // language the client cannot show.
        var outputRoot = AppContext.BaseDirectory;
        foreach (var option in InterfaceLanguages.All)
        {
            if (option.Culture == AppSettings.LanguageSystem) continue;
            if (option.Culture == "zh-CN")
            {
                // The neutral resource resolves without any satellite.
                Assert.Equal("设置", ResourceFor("Nav_Settings", "zh-CN"));
                continue;
            }
            var satellite = Path.Combine(outputRoot, option.Culture, "DshMobile.Win.resources.dll");
            Assert.True(File.Exists(satellite),
                $"no satellite assembly for {option.Culture} at {satellite}");
        }
    }

    [Theory]
    [InlineData("zh-HK")]
    [InlineData("zh-MO")]
    [InlineData("zh-Hant")]
    [InlineData("zh-Hant-CN")]
    [InlineData("zh-TW")]
    public void TraditionalWindowsAndStoredTagsSelectTheShippedSatellite(string name)
    {
        var system = CultureInfo.GetCultureInfo(name);
        Assert.Equal("zh-TW", InterfaceLanguages.Resolve("system", system).Name);
        Assert.Equal("zh-TW", InterfaceLanguages.Resolve(name).Name);
        Assert.Equal("zh-TW", InterfaceLanguages.CurrentSelection(name));
        Assert.Equal("system", InterfaceLanguages.CurrentSelection("system"));
    }

    [Theory]
    [InlineData("zh-CN")]
    [InlineData("zh-Hans-HK")]
    [InlineData("zh-SG")]
    [InlineData("en-US")]
    public void OtherWindowsCulturesKeepTheirNormalFallback(string name)
    {
        var system = CultureInfo.GetCultureInfo(name);
        Assert.Equal(system, InterfaceLanguages.Resolve("system", system));
    }

    [Theory]
    [InlineData("zh-Hans-HK")]
    [InlineData("zh-SG")]
    [InlineData("zh")]
    public void ExplicitSimplifiedOverridesTraditionalWindows(string stored)
    {
        Assert.Equal("zh-CN", InterfaceLanguages.Resolve(stored, CultureInfo.GetCultureInfo("zh-TW")).Name);
        Assert.Equal("zh-CN", InterfaceLanguages.CurrentSelection(stored));
    }

    private static string ResourceFor(string key, string culture)
    {
        var manager = new System.Resources.ResourceManager(
            "DshMobile.Win.Resources.Strings", typeof(DshMobile.Win.Resources.Strings).Assembly);
        var previous = CultureInfo.CurrentUICulture;
        try
        {
            CultureInfo.CurrentUICulture = CultureInfo.GetCultureInfo(culture);
            return manager.GetString(key, CultureInfo.CurrentUICulture) ?? string.Empty;
        }
        finally
        {
            CultureInfo.CurrentUICulture = previous;
        }
    }

    [Fact]
    public void TheSystemEntryIsTheFirstOption()
    {
        Assert.Equal(AppSettings.LanguageSystem, InterfaceLanguages.All[0].Culture);
    }
}
