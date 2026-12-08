using System.IO;
using System.Text;
using DshMobile.Win.Resources;

namespace DshMobile.Win;

/// <summary>
/// Last-resort handling for exceptions nobody caught, so the client reports a problem
/// instead of vanishing.
/// </summary>
/// <remarks>
/// A WPF window that throws on the UI thread without a handler terminates the process
/// with no message: the portable client simply closed. Both unhandled-exception sources
/// (the dispatcher and the AppDomain) now route here, which logs the full exception
/// beside the other diagnostics and shows one readable dialog. The handler is
/// re-entrancy guarded: an exception thrown by the dialog itself must not recurse.
/// </remarks>
internal static class CrashGuard
{
    internal static string Title => Strings.Crash_Title;

    private static int _showing;

    /// <summary>Path of the log next to the executable, independent of window state.</summary>
    internal static string DefaultLogPath(string baseDirectory) =>
        Path.Combine(baseDirectory, "data", "client.log");

    /// <summary>Short, user-facing text; the full exception goes to the log.</summary>
    internal static string Describe(Exception error, string logPath)
    {
        var detail = error is AggregateException aggregate && aggregate.InnerException is not null
            ? aggregate.InnerException
            : error;
        var message = detail.Message.Trim();
        if (message.Length > 400) message = message[..400] + "…";
        var builder = new StringBuilder();
        builder.Append(string.Format(Strings.Crash_BodyLead, detail.GetType().Name));
        if (message.Length > 0) builder.Append(string.Format(Strings.Crash_BodyMessage, message));
        builder.Append(string.Format(Strings.Crash_BodyLogPath, logPath));
        builder.Append(Strings.Crash_BodyFooter);
        return builder.ToString();
    }

    /// <summary>
    /// Log the exception, report it, and show one dialog; never throws.
    /// </summary>
    /// <param name="isFatal">
    /// Whether the process ends as soon as this returns. Only a fatal path needs
    /// to wait for delivery; on the dispatcher path the client keeps running and
    /// the queue drains on its own, so blocking there would freeze the window
    /// for up to the flush timeout before the dialog even appears.
    /// </param>
    internal static void Report(Exception error, string logPath, Action<string> showDialog, bool isFatal = false)
    {
        LogAndReport(error, logPath, "unhandled exception", isFatal);
        if (Interlocked.Exchange(ref _showing, 1) == 1) return;
        try
        {
            showDialog(Describe(error, logPath));
        }
        catch
        {
            // A failing dialog must not become a second unhandled exception.
        }
        finally
        {
            Interlocked.Exchange(ref _showing, 0);
        }
    }

    /// <summary>
    /// Log and report a failure that must not interrupt the user; never throws.
    /// </summary>
    /// <remarks>
    /// An unobserved task fault is a defect worth recording but not a reason to
    /// put a dialog in front of someone who closed the window it came from.
    /// </remarks>
    internal static void ReportQuietly(Exception error, string logPath) =>
        LogAndReport(error, logPath, "unobserved task exception", isFatal: false);

    /// <summary>Route one failure to the log and to the error reporter.</summary>
    private static void LogAndReport(Exception error, string logPath, string label, bool isFatal)
    {
        try
        {
            ClientLog.Write(logPath, label + ": " + error);
        }
        catch
        {
            // Logging itself failed; reporting and the dialog still help.
        }
        // Every unhandled path funnels through this class, so the reporter is
        // attached here rather than beside each handler. `fatal` keeps a terminal
        // failure from being recorded as a handled exception.
        CrashReporting.Capture(error, fatal: isFatal);
        if (isFatal) CrashReporting.Flush();
    }
}
