using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PdfDeskTools;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new DeskForm());
    }
}

internal sealed class DeskForm : Form
{
    private const string EditorUrl = "https://desktools.example/index.html";
    private readonly WebView2 editor = new() { Dock = DockStyle.Fill };
    private CoreWebView2Environment? environment;
    private bool handlingOutput;

    public DeskForm()
    {
        Text = "PDF DeskTools";
        Width = 1150;
        Height = 850;
        Controls.Add(editor);
        Shown += InitializeEditor;
    }

    private async void InitializeEditor(object? sender, EventArgs args)
    {
        try
        {
            var profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "PdfDeskTools", "WebView2");
            environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
            await editor.EnsureCoreWebView2Async(environment);
            editor.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
            editor.CoreWebView2.SetVirtualHostNameToFolderMapping("desktools.example",
                Path.Combine(AppContext.BaseDirectory, "Web"), CoreWebView2HostResourceAccessKind.Deny);
            editor.CoreWebView2.NavigationStarting += (_, eventArgs) =>
                eventArgs.Cancel = eventArgs.Uri != EditorUrl;
            editor.CoreWebView2.NewWindowRequested += (_, eventArgs) => eventArgs.Handled = true;
            editor.CoreWebView2.WebMessageReceived += ReceiveOutput;
            editor.CoreWebView2.Navigate(EditorUrl);
        }
        catch (Exception error)
        {
            MessageBox.Show(this, $"WebView2を起動できませんでした。\n{error.Message}", Text);
            Close();
        }
    }

    private void ReceiveOutput(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (args.Source != EditorUrl || handlingOutput)
            return;

        handlingOutput = true;
        var json = args.WebMessageAsJson;
        // Modal dialogs must run after the WebView2 callback returns.
        BeginInvoke(() => HandleOutput(json));
    }

    private void HandleOutput(string json)
    {
        try
        {
            using var message = JsonDocument.Parse(json);
            var action = message.RootElement.GetProperty("action").GetString();
            var data = message.RootElement.GetProperty("data").GetBytesFromBase64();
            switch (action)
            {
                case "save":
                    Save(data, message.RootElement.GetProperty("filename").GetString()!);
                    break;
                case "print":
                    using (var preview = new PrintForm(environment!, data))
                        preview.ShowDialog(this);
                    Notify("印刷用ウィンドウを閉じました。FAXの送信状況はPC-FAX側で確認してください。");
                    break;
            }
        }
        catch (Exception error)
        {
            Notify($"処理できませんでした。{error.Message}");
        }
        finally
        {
            handlingOutput = false;
        }
    }

    private void Save(byte[] data, string originalName)
    {
        using var dialog = new SaveFileDialog
        {
            Filter = "PDF (*.pdf)|*.pdf",
            DefaultExt = "pdf",
            FileName = $"{Path.GetFileNameWithoutExtension(originalName)}_編集.pdf",
            OverwritePrompt = false
        };
        while (dialog.ShowDialog(this) == DialogResult.OK)
        {
            try
            {
                WriteNewFile(dialog.FileName, data);
                Notify($"保存しました。{dialog.FileName}");
                return;
            }
            catch (IOException) when (File.Exists(dialog.FileName))
            {
                MessageBox.Show(this, "同じ名前のファイルが存在します。別の名前を指定してください。", Text);
            }
        }
    }

    private static void WriteNewFile(string path, byte[] data)
    {
        // CreateNew makes the existence check atomic, including for the source file.
        var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        try
        {
            using (file)
                file.Write(data);
        }
        catch
        {
            File.Delete(path);
            throw;
        }
    }

    private void Notify(string message) => editor.CoreWebView2.PostWebMessageAsString(message);
}

internal sealed class PrintForm : Form
{
    private const string PdfUrl = "https://print.desktools.example/edited.pdf";
    private readonly WebView2 viewer = new() { Dock = DockStyle.Fill };
    private readonly Button print = new() { Text = "システム印刷ダイアログ", AutoSize = true, Enabled = false };
    private readonly string directory;

    public PrintForm(CoreWebView2Environment environment, byte[] data)
    {
        Text = "PDF DeskTools - 印刷用PDF";
        Width = 1050;
        Height = 800;
        var toolbar = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true };
        toolbar.Controls.Add(print);
        Controls.Add(viewer);
        Controls.Add(toolbar);
        directory = Directory.CreateTempSubdirectory("PdfDeskTools-").FullName;
        try
        {
            File.WriteAllBytes(Path.Combine(directory, "edited.pdf"), data);
        }
        catch
        {
            DeleteTemporaryPdf();
            throw;
        }

        print.Click += (_, _) =>
        {
            try
            {
                viewer.CoreWebView2.ShowPrintUI(CoreWebView2PrintDialogKind.System);
            }
            catch (Exception error)
            {
                MessageBox.Show(this, $"印刷ダイアログを開けませんでした。\n{error.Message}", Text);
            }
        };
        Shown += async (_, _) =>
        {
            try
            {
                await viewer.EnsureCoreWebView2Async(environment);
                if (IsDisposed)
                    return;

                var core = viewer.CoreWebView2;
                core.NavigationStarting += (_, args) => args.Cancel = args.Uri != PdfUrl;
                core.NewWindowRequested += (_, args) => args.Handled = true;
                core.NavigationCompleted += (_, args) =>
                {
                    print.Enabled = args.IsSuccess;
                    if (!args.IsSuccess)
                        MessageBox.Show(this, $"印刷用PDFを開けませんでした。{args.WebErrorStatus}", Text);
                };
                core.SetVirtualHostNameToFolderMapping("print.desktools.example", directory,
                    CoreWebView2HostResourceAccessKind.Deny);
                core.Navigate(PdfUrl);
            }
            catch (Exception error)
            {
                if (!IsDisposed)
                    MessageBox.Show(this, $"印刷用PDFを開けませんでした。\n{error.Message}", Text);
            }
        };
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (disposing && directory is not null)
            DeleteTemporaryPdf();
    }

    private void DeleteTemporaryPdf()
    {
        try
        {
            Directory.Delete(directory, recursive: true);
        }
        catch (IOException)
        {
            // A viewer process can still hold a file briefly after the window closes.
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
