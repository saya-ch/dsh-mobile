using System;
using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace DshMobile.Win;

/// <summary>
/// Tracks whether the most recent user input came from the keyboard or from a
/// pointer, so the in-template focus rings follow input modality (WCAG 2.4.7
/// without leaving a ring after a mouse click).
/// </summary>
/// <remarks>
/// A mouse click also gives WPF keyboard focus, so IsKeyboardFocused alone draws
/// a ring after pointer clicks and after click handlers that move focus
/// programmatically. This is a plain INotifyPropertyChanged singleton rather
/// than a Freezable: a Freezable source carries thread affinity, which breaks
/// bindings created on another STA thread (including App.xaml tests), while WPF
/// dispatches INotifyPropertyChanged updates to each binding target's own
/// dispatcher.
/// </remarks>
public sealed class InputModality : INotifyPropertyChanged
{
    private volatile bool _showKeyboardCues = true;
    private static readonly object HandlerGate = new();
    private static bool _contextMenuHandlersRegistered;

    /// <summary>Shared state for the whole application.</summary>
    public static InputModality Instance { get; } = new();

    private InputModality() { }

    public event PropertyChangedEventHandler? PropertyChanged;

    /// <summary>
    /// True when keyboard navigation cues should be visible. Starts true so
    /// programmatic focus before any input still gets a ring; a pointer press
    /// flips it to false.
    /// </summary>
    public bool ShowKeyboardCues
    {
        get => _showKeyboardCues;
        private set
        {
            if (_showKeyboardCues == value) return;
            _showKeyboardCues = value;
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(ShowKeyboardCues)));
        }
    }

    /// <summary>Record a key press as keyboard input.</summary>
    /// <remarks>
    /// A plain modifier press (Shift/Ctrl/Alt) does not turn cues on: tapping
    /// Shift before a click must not bring the ring back.
    /// </remarks>
    internal static void OnKeyDown(Key key)
    {
        if (IsNavigationKey(key)) Instance.ShowKeyboardCues = true;
    }

    /// <summary>Record a key press with WPF's system-key value (e.SystemKey).</summary>
    internal static void OnKeyDown(Key key, Key systemKey) =>
        OnKeyDown(EffectiveKey(key, systemKey));

    /// <summary>
    /// The physical key behind a KeyEventArgs: WPF reports Alt presses as
    /// Key.System, with the real modifier in SystemKey.
    /// </summary>
    internal static Key EffectiveKey(Key key, Key systemKey) =>
        key == Key.System ? systemKey : key;

    /// <summary>Record a pointer press as pointer input, suppressing the ring.</summary>
    internal static void OnPointerPress() => Instance.ShowKeyboardCues = false;

    /// <summary>Pure rule shared by the input handlers and unit tests.</summary>
    internal static bool IsNavigationKey(Key key) => key is not (
        Key.LeftShift or Key.RightShift or Key.LeftCtrl or Key.RightCtrl
        or Key.LeftAlt or Key.RightAlt or Key.LWin or Key.RWin
        or Key.None or Key.Snapshot or Key.Capital or Key.NumLock or Key.Scroll
        or Key.VolumeMute or Key.VolumeDown or Key.VolumeUp
        or Key.MediaNextTrack or Key.MediaPreviousTrack or Key.MediaStop or Key.MediaPlayPause
        or Key.ImeProcessed);

    /// <summary>
    /// Installs the window-level tunneling handlers (plus one-time ContextMenu
    /// class handlers) that keep <see cref="ShowKeyboardCues"/> in sync with the
    /// last input modality.
    /// </summary>
    /// <remarks>
    /// Preview events tunnel from the window to the target, so they observe the
    /// input before any control handler can change focus programmatically:
    /// pointer modality is set on PreviewMouseDown/Touch/Stylus, so a Click
    /// handler that opens the settings page or a panel moves focus without a ring.
    /// ContextMenu popups use a detached HwndSource outside the owner window's
    /// route, so class handlers keep them in sync as well.
    /// </remarks>
    internal static void Attach(Window window)
    {
        window.PreviewKeyDown += (_, e) => OnKeyDown(e.Key, e.SystemKey);
        window.PreviewMouseDown += (_, _) => OnPointerPress();
        window.PreviewTouchDown += (_, _) => OnPointerPress();
        window.PreviewStylusDown += (_, _) => OnPointerPress();
        EnsureContextMenuHandlers();
    }

    private static void EnsureContextMenuHandlers()
    {
        lock (HandlerGate)
        {
            if (_contextMenuHandlersRegistered) return;
            EventManager.RegisterClassHandler(
                typeof(ContextMenu),
                UIElement.PreviewKeyDownEvent,
                new KeyEventHandler((_, e) => OnKeyDown(e.Key, e.SystemKey)),
                handledEventsToo: true);
            EventManager.RegisterClassHandler(
                typeof(ContextMenu),
                UIElement.PreviewMouseDownEvent,
                new MouseButtonEventHandler((_, _) => OnPointerPress()),
                handledEventsToo: true);
            EventManager.RegisterClassHandler(
                typeof(ContextMenu),
                UIElement.PreviewTouchDownEvent,
                new EventHandler<TouchEventArgs>((_, _) => OnPointerPress()),
                handledEventsToo: true);
            EventManager.RegisterClassHandler(
                typeof(ContextMenu),
                UIElement.PreviewStylusDownEvent,
                new StylusDownEventHandler((_, _) => OnPointerPress()),
                handledEventsToo: true);
            _contextMenuHandlersRegistered = true;
        }
    }
}

/// <summary>
/// Per-control mirror of <see cref="InputModality.ShowKeyboardCues"/>, so a
/// ControlTemplate trigger can test it as a property condition.
/// </summary>
/// <remarks>
/// A ControlTemplate MultiTrigger can only test dependency properties of the
/// templated parent, not a shared binding directly. Each control style copies
/// the shared state into this attached property through a Setter binding, and
/// the templates then require IsKeyboardFocused (or IsKeyboardFocusWithin /
/// IsDropDownOpen) and this property.
/// </remarks>
public static class FocusCues
{
    public static readonly DependencyProperty KeyboardCuesProperty =
        DependencyProperty.RegisterAttached(
            "KeyboardCues", typeof(bool), typeof(FocusCues),
            new FrameworkPropertyMetadata(true));

    public static void SetKeyboardCues(DependencyObject element, bool value) =>
        element.SetValue(KeyboardCuesProperty, value);

    public static bool GetKeyboardCues(DependencyObject element) =>
        (bool)element.GetValue(KeyboardCuesProperty);
}
