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
    public void ModifierOnlyPressesDoNotTurnCuesOn(Key key)
    {
        Assert.False(InputModality.IsNavigationKey(key));
    }

    [Fact]
    public void PointerPressAndThenKeyDownToggleTheSharedState()
    {
        var thread = new Thread(() =>
        {
            InputModality.OnKeyDown(Key.Tab);
            Assert.True(InputModality.Instance.ShowKeyboardCues);
            InputModality.OnPointerPress();
            Assert.False(InputModality.Instance.ShowKeyboardCues);
            InputModality.OnKeyDown(Key.Tab);
            Assert.True(InputModality.Instance.ShowKeyboardCues);
            InputModality.OnKeyDown(Key.LeftShift);
            Assert.True(InputModality.Instance.ShowKeyboardCues);
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
    }
}
