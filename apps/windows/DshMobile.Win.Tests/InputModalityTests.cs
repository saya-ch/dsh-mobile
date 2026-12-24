using System;
using System.Threading;
using System.Windows.Input;
using Xunit;

namespace DshMobile.Win.Tests;

/// <summary>
/// Pure rule and state tests for the input-modality gate behind focus rings.
/// </summary>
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
