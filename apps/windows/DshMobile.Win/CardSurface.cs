using System.Windows;
using System.Windows.Controls;

namespace DshMobile.Win;

/// <summary>
/// A card surface whose shadow is drawn by a sibling layer instead of by the element
/// that carries the content.
/// </summary>
/// <remarks>
/// WPF rasterizes a subtree that has an <see cref="System.Windows.Media.Effect"/> applied
/// as a bitmap before compositing it, and that path disables ClearType: every glyph inside
/// the subtree is antialiased in grayscale and reads as soft next to crisp text outside
/// (issue #575 - card text measured 0% colored edge pixels while text outside cards was
/// 23-57%). Splitting the card into a text-free shadow layer underneath and a content
/// layer without an Effect keeps both the shadow and the ClearType text.
///
/// The style carries the same tokens as the old <c>GroupCard</c> Border style
/// (CardBrush / CardBorderGradientBrush / CornerRadius 16), and everything is a
/// DynamicResource so the palette swap in App.xaml.cs still repaints it.
/// </remarks>
public class CardSurface : ContentControl
{
    static CardSurface()
    {
        // A Border was never a tab stop; do not let the control become one just because
        // it now derives from Control.
        FocusableProperty.OverrideMetadata(typeof(CardSurface), new FrameworkPropertyMetadata(false));
    }

    /// <summary>
    /// Card corner radius. <see cref="Control"/> has no CornerRadius of its own (only
    /// Border does), so the surface declares it and the template binds both layers to it.
    /// </summary>
    public static readonly DependencyProperty CornerRadiusProperty = DependencyProperty.Register(
        nameof(CornerRadius),
        typeof(CornerRadius),
        typeof(CardSurface),
        new PropertyMetadata(new CornerRadius()));

    /// <inheritdoc/>
    public CornerRadius CornerRadius
    {
        get => (CornerRadius)GetValue(CornerRadiusProperty);
        set => SetValue(CornerRadiusProperty, value);
    }
}
