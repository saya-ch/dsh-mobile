using System;
using System.IO;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Xunit;

namespace DshMobile.Win.Tests;

/// <summary>
/// Reads what a PrimaryButton's Foreground actually resolves to.
/// </summary>
/// <remarks>
/// The rendered connect button showed a #1D1D1F label on a blue fill — the body text colour,
/// roughly 3.2:1 — while the style declares Foreground = OnAccentBrush (#FFFFFF). Guessing at
/// the cause was unproductive, so this asserts the resolved value directly: a style that
/// stops resolving, or an OnAccentBrush that turns dark, fails here.
/// </remarks>
[Collection(InputModalityCollection.Name)]
public class ButtonContrastTests
{
    private static readonly object Gate = new();
    private static System.Windows.Threading.Dispatcher? _uiDispatcher;
    private static Exception? _uiInitFailure;

    /// <summary>
    /// Run on one persistent STA UI thread that owns the test Application, styles and windows.
    /// </summary>
    /// <remarks>
    /// WPF allows a single Application per AppDomain, and Styles/Brushes have thread
    /// affinity. Spinning up a fresh thread per test either creates a second
    /// Application (throws) or touches styles owned by an exited thread. One
    /// dedicated thread with its own Dispatcher loop keeps both invariants.
    /// </remarks>
    private static T OnStaThread<T>(Func<T> work)
    {
        EnsureApplication();
        return _uiDispatcher!.Invoke(work);
    }

    private static void EnsureApplication()
    {
        lock (Gate)
        {
            // Replay a cached init failure instead of starting a second UI thread (which would
            // try to create a second Application in this AppDomain).
            if (_uiInitFailure is not null)
                System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(_uiInitFailure).Throw();
            if (_uiDispatcher is not null) return;

            using var ready = new ManualResetEventSlim(false);
            Exception? failure = null;
            var thread = new Thread(() =>
            {
                try
                {
                    var app = new System.Windows.Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                    app.Resources.MergedDictionaries.Add(LoadAppResourceDictionary());
                    _uiDispatcher = System.Windows.Threading.Dispatcher.CurrentDispatcher;
                }
                catch (Exception error)
                {
                    failure = error;
                }
                finally
                {
                    ready.Set();
                }
                if (failure is null) System.Windows.Threading.Dispatcher.Run();
            });
            thread.SetApartmentState(ApartmentState.STA);
            thread.IsBackground = true;
            thread.Start();
            ready.Wait();
            if (failure is not null)
            {
                _uiInitFailure = failure;
                System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
            }
        }
    }

    /// <summary>
    /// Load App.xaml's resource dictionary without the product Application or its startup.
    /// </summary>
    /// <remarks>
    /// Instantiating DshMobile.Win.App posts a startup callback that runs product
    /// App.OnStartup (crash reporting, settings file, language/theme, StartupUri
    /// MainWindow reading the device store and writing client.log) as soon as a
    /// later test pumps the dispatcher after opening a window. Load only the
    /// &lt;Application.Resources&gt; subtree into a plain Application instead. A
    /// subclass of App cannot reuse InitializeComponent: the resource URI then
    /// names the test assembly while x:Class names DshMobile.Win.
    /// </remarks>
    private static ResourceDictionary LoadAppResourceDictionary()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        string? appXaml = null;
        for (int depth = 0; depth < 8 && dir is not null; depth++, dir = dir.Parent)
        {
            foreach (var candidate in new[]
            {
                Path.Combine(dir.FullName, "DshMobile.Win", "App.xaml"),
                Path.Combine(dir.FullName, "apps", "windows", "DshMobile.Win", "App.xaml"),
            })
            {
                if (File.Exists(candidate)) { appXaml = candidate; break; }
            }
            if (appXaml is not null) break;
        }
        if (appXaml is null)
            throw new FileNotFoundException($"App.xaml not found above {AppContext.BaseDirectory}");

        var doc = System.Xml.Linq.XDocument.Load(appXaml);
        var pres = System.Xml.Linq.XNamespace.Get("http://schemas.microsoft.com/winfx/2006/xaml/presentation");
        var resources = doc.Root!.Elements().FirstOrDefault(e => e.Name.LocalName == "Application.Resources")
            ?? throw new InvalidOperationException("App.xaml has no Application.Resources");

        var dictionary = new System.Xml.Linq.XElement(
            pres + "ResourceDictionary",
            new System.Xml.Linq.XAttribute("xmlns", pres.NamespaceName),
            new System.Xml.Linq.XAttribute(System.Xml.Linq.XNamespace.Xmlns + "x", "http://schemas.microsoft.com/winfx/2006/xaml"),
            new System.Xml.Linq.XAttribute(System.Xml.Linq.XNamespace.Xmlns + "local", "clr-namespace:DshMobile.Win;assembly=DshMobile.Win"),
            new System.Xml.Linq.XAttribute(System.Xml.Linq.XNamespace.Xmlns + "controls", "clr-namespace:DshMobile.Win;assembly=DshMobile.Win"));
        foreach (var node in resources.Nodes())
        {
            if (node is System.Xml.Linq.XElement element)
                dictionary.Add(new System.Xml.Linq.XElement(element));
        }
        using var reader = dictionary.CreateReader();
        return (ResourceDictionary)System.Windows.Markup.XamlReader.Load(reader);
    }

    private static Color ResolveLabelColour()
    {
        EnsureApplication();
        var resources = Application.Current!.Resources;
        var style = (Style)resources["PrimaryButton"];
        var button = new Button { Style = style };
        // Force property resolution without needing a visual tree.
        button.ApplyTemplate();

        if (button.Foreground is not SolidColorBrush solid)
            throw new Xunit.Sdk.XunitException("PrimaryButton.Foreground is not a solid colour");
        return solid.Color;
    }

    [Fact]
    public void PrimaryButtonLabelResolvesToTheOnAccentColour()
    {
        var colour = OnStaThread(ResolveLabelColour);
        Assert.Equal(Color.FromRgb(0xFF, 0xFF, 0xFF), colour);
    }

    [Fact]
    public void PrimaryButtonLabelIsLight()
    {
        var colour = OnStaThread(ResolveLabelColour);
        var luminance = (0.2126 * colour.R + 0.7152 * colour.G + 0.0722 * colour.B) / 255.0;
        Assert.True(luminance > 0.7, $"label luminance {luminance:F2} is too dark for a blue fill");
    }

    [Fact]
    public void OnAccentResourceItselfIsWhite()
    {
        var colour = OnStaThread(() =>
        {
            EnsureApplication();
            var brush = (SolidColorBrush)Application.Current!.Resources["OnAccentBrush"];
            return brush.Color;
        });
        Assert.Equal(Color.FromRgb(0xFF, 0xFF, 0xFF), colour);
    }

    [Fact]
    public void PrimaryButtonRingFollowsKeyboardModalityNotPointerFocus()
    {
        OnStaThread(() =>
        {
            var style = (Style)Application.Current!.Resources["PrimaryButton"];
            var button = new System.Windows.Controls.Button { Style = style, Content = "Connect", Width = 120 };
            var window = new Window
            {
                Content = button,
                Width = 300,
                Height = 200,
                ShowInTaskbar = false,
                WindowStyle = WindowStyle.None,
                AllowsTransparency = true,
                Opacity = 0,
            };
            try
            {
                window.Show();
                button.UpdateLayout();
                System.Windows.Threading.Dispatcher.CurrentDispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.DataBind);
                // Pumping the dispatcher must not have started the product main window.
                foreach (Window openWindow in Application.Current!.Windows)
                {
                    Assert.False(openWindow is MainWindow, "Test application must not open the product MainWindow");
                }
                var outline = (System.Windows.Controls.Border)button.Template.FindName("FocusOutline", button);

                InputModality.OnPointerPress();
                button.Focus();
                System.Windows.Threading.Dispatcher.CurrentDispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.DataBind);
                Assert.True(button.IsKeyboardFocused);
                Assert.False((bool)button.GetValue(FocusCues.KeyboardCuesProperty));
                Assert.Equal(Visibility.Collapsed, outline.Visibility);

                InputModality.OnKeyDown(Key.Tab);
                System.Windows.Threading.Dispatcher.CurrentDispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.DataBind);
                Assert.True((bool)button.GetValue(FocusCues.KeyboardCuesProperty));
                Assert.Equal(Visibility.Visible, outline.Visibility);

                InputModality.OnPointerPress();
                System.Windows.Threading.Dispatcher.CurrentDispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.DataBind);
                Assert.Equal(Visibility.Collapsed, outline.Visibility);
                return 0;
            }
            finally
            {
                InputModality.OnKeyDown(Key.Tab);
                window.Close();
            }
        });
    }

    [Fact]
    public void WindowWiringDrivesModalityThroughPreviewEvents()
    {
        OnStaThread(() =>
        {
            var window = new Window
            {
                Width = 200,
                Height = 100,
                ShowInTaskbar = false,
                ShowActivated = false,
                WindowStyle = WindowStyle.None,
                AllowsTransparency = true,
                Opacity = 0,
            };
            try
            {
                InputModality.Attach(window);
                window.Show();

                // A tunneled pointer press on the window must switch to pointer modality.
                InputModality.OnKeyDown(Key.Tab);
                Assert.True(InputModality.Instance.ShowKeyboardCues);
                window.RaiseEvent(new MouseButtonEventArgs(
                    System.Windows.Input.Mouse.PrimaryDevice, 0, MouseButton.Left)
                {
                    RoutedEvent = UIElement.PreviewMouseDownEvent,
                });
                Assert.False(InputModality.Instance.ShowKeyboardCues);

                // A plain Alt modifier routed through PreviewKeyDown must not turn rings back on.
                RaiseKey(window, Key.LeftAlt);
                Assert.False(InputModality.Instance.ShowKeyboardCues);

                // Navigation keys routed through PreviewKeyDown must turn them back on.
                RaiseKey(window, Key.Down);
                Assert.True(InputModality.Instance.ShowKeyboardCues);

                // Subsequent pointer press through the wiring turns them off again.
                window.RaiseEvent(new MouseButtonEventArgs(
                    System.Windows.Input.Mouse.PrimaryDevice, 0, MouseButton.Left)
                {
                    RoutedEvent = UIElement.PreviewMouseDownEvent,
                });
                Assert.False(InputModality.Instance.ShowKeyboardCues);
                return 0;
            }
            finally
            {
                InputModality.OnKeyDown(Key.Tab);
                window.Close();
            }
        });
    }

    private static void RaiseKey(Window window, Key key)
    {
        window.RaiseEvent(new KeyEventArgs(
            System.Windows.Input.Keyboard.PrimaryDevice, PresentationSource.FromVisual(window), 0, key)
        {
            RoutedEvent = UIElement.PreviewKeyDownEvent,
        });
    }
}
