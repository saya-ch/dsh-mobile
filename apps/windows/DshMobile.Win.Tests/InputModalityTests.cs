using System;
using System.Threading;
using System.Windows.Input;
using Xunit;

namespace DshMobile.Win.Tests;

/// <summary>
/// Shared <see cref="InputModality.Instance"/> tests must not run in parallel.
/// </summary>
/// <remarks>
/// xUnit runs test classes concurrently by default. InputModalityTests' Tab press can
/// flip ShowKeyboardCues back to true while ButtonContrastTests is asserting the
/// pointer-pressed (ring hidden) state; both classes belong to this collection so
/// they run sequentially.
/// </remarks>
[CollectionDefinition(Name)]
public sealed class InputModalityCollection
{
    public const string Name = "InputModality";
}

/// <summary>
/// Pure rule and state tests for the input-modality gate behind focus rings.
/// </summary>
[Collection(InputModalityCollection.Name)]
public class InputModalityTests
{
    [Theory]
    [InlineData(Key.Tab)]
    [InlineData(Key.Down)]
    [InlineData(Key.Space)]
    [InlineData(Key.Enter)]
    [InlineData(Key.A)]
    public void KeyboardNavigationTurnsCuesOn(Key key)
    {
        Assert.True(InputModality.IsNavigationKey(key));
    }

    [Theory]
    [InlineData(Key.LeftShift)]
    [InlineData(Key.LeftCtrl)]
    [InlineData(Key.RightAlt)]
    [InlineData(Key.LWin)]
    [InlineData(Key.None)]
    [InlineData(Key.Snapshot)]
    [InlineData(Key.Capital)]
    [InlineData(Key.NumLock)]
    [InlineData(Key.Scroll)]
    [InlineData(Key.VolumeMute)]
    [InlineData(Key.VolumeDown)]
    [InlineData(Key.VolumeUp)]
    [InlineData(Key.MediaNextTrack)]
    [InlineData(Key.MediaPreviousTrack)]
    [InlineData(Key.MediaStop)]
    [InlineData(Key.MediaPlayPause)]
    [InlineData(Key.ImeProcessed)]
    public void ModifierOnlyPressesDoNotTurnCuesOn(Key key)
    {
        Assert.False(InputModality.IsNavigationKey(key));
    }

    [Fact]
    public void SystemKeyPressesAreClassifiedByTheirPhysicalKey()
    {
        // WPF reports Alt as Key.System; resolving SystemKey keeps plain Alt from
        // turning focus rings back on while Alt+navigation still counts as keyboard use.
        Assert.False(InputModality.IsNavigationKey(InputModality.EffectiveKey(Key.System, Key.LeftAlt)));
        Assert.False(InputModality.IsNavigationKey(InputModality.EffectiveKey(Key.System, Key.RightAlt)));
        Assert.True(InputModality.IsNavigationKey(InputModality.EffectiveKey(Key.System, Key.Down)));
        Assert.True(InputModality.IsNavigationKey(InputModality.EffectiveKey(Key.Tab, Key.None)));

        // Same calls through the OnKeyDown overload the window handler invokes.
        InputModality.OnPointerPress();
        InputModality.OnKeyDown(Key.System, Key.LeftAlt);
        Assert.False(InputModality.Instance.ShowKeyboardCues);
        InputModality.OnKeyDown(Key.System, Key.Down);
        Assert.True(InputModality.Instance.ShowKeyboardCues);
    }

    [Fact]
    public void PointerPressAndThenKeyDownToggleTheSharedState()
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                InputModality.OnKeyDown(Key.Tab);
                Assert.True(InputModality.Instance.ShowKeyboardCues);
                InputModality.OnPointerPress();
                Assert.False(InputModality.Instance.ShowKeyboardCues);
                InputModality.OnKeyDown(Key.Tab);
                Assert.True(InputModality.Instance.ShowKeyboardCues);
                InputModality.OnKeyDown(Key.LeftShift);
                Assert.True(InputModality.Instance.ShowKeyboardCues);
            }
            catch (Exception error)
            {
                failure = error;
            }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
        // Rethrow on the xUnit thread with the original stack so a failed assertion fails
        // this test instead of terminating the test host.
        if (failure is not null)
            System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }
}
