using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PdfDeskTools;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        if (args is ["--update"]) return PortableUpdate.Show();
        StartupOptions startup;
        try { startup = StartupOptions.Parse(args); }
        catch (ArgumentException error)
        {
            StartupOptions.ShowHelp(error: error.Message);
            return 2;
        }
        if (startup.Help) StartupOptions.ShowHelp();
        else
        {
            using var iconStream = typeof(Program).Assembly.GetManifestResourceStream("PdfDeskTools.ApplicationIcon.ico")!;
            using var icon = new Icon(iconStream);
            using var form = new DeskForm(startup) { Icon = icon };
            Application.Run(form);
        }
        return 0;
    }
}

internal sealed class DeskForm : Form
{
    private const string EditorUrl = "https://desktools.example/index.html";
    private readonly WebView2 editor = new() { Dock = DockStyle.Fill };
    private CoreWebView2Environment? environment;
    private bool handlingOutput;
    private bool hasUnsavedEdits;
    private readonly StartupOptions startup;
    private readonly Queue<string> startupFiles;
    private readonly Dictionary<string, string> sources = new();
    private string? imageFolder;
    private readonly HashSet<string> savedFolders = new(StringComparer.OrdinalIgnoreCase);
    private static string PresetPath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PdfDeskTools", "presets.json");

    public DeskForm(StartupOptions startup)
    {
        this.startup = startup;
        startupFiles = new Queue<string>(startup.Paths);
        Text = "PDF DeskTools";
        Width = 1150;
        Height = 850;
        Controls.Add(editor);
        Shown += InitializeEditor;
        editor.KeyDown += HandleEditorKeyDown;
        FormClosing += (_, args) =>
        {
            if (args.CloseReason == CloseReason.UserClosing && repairingPdf)
            {
                args.Cancel = true;
                return;
            }
            if (args.CloseReason == CloseReason.UserClosing && hasUnsavedEdits)
                args.Cancel = MessageBox.Show(this, "未保存の編集があります。編集中の変更を破棄して終了しますか？",
                    Text, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes;
        };
    }

    private void HandleEditorKeyDown(object? sender, KeyEventArgs args)
    {
        var command = args.KeyData switch
        {
            Keys.F12 => "save",
            Keys.Control | Keys.P => "print",
            _ => null
        };
        if (command is null) return;
        args.SuppressKeyPress = true;
        if (handlingOutput) return;

        // The browser is blocked during the WebView2 accelerator callback.
        BeginInvoke(() => editor.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { command })));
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
        var paths = args.AdditionalObjects?.Select(value => (value as CoreWebView2File)?.Path).ToArray() ?? [];
        // Modal dialogs must run after the WebView2 callback returns.
        BeginInvoke(() => HandleOutput(json, paths));
    }

    private bool repairingPdf;

    private async void HandleOutput(string json, string?[] paths)
    {
        string? requestId = null;
        try
        {
            using var message = JsonDocument.Parse(json);
            var root = message.RootElement;
            var action = root.GetProperty("action").GetString();
            if (action == "dirty-state")
            {
                hasUnsavedEdits = root.GetProperty("dirty").GetBoolean();
                return;
            }
            if (root.TryGetProperty("requestId", out var request))
                requestId = request.GetString();
            if (requestId is not null)
            {
                repairingPdf = action == "repair-pdf";
                var result = repairingPdf
                    ? await RepairPdf(root)
                    : HandleRequest(action, root, paths);
                Respond(requestId, result, null);
            }
        }
        catch (Exception error)
        {
            if (requestId is not null)
                Respond(requestId, null, error.Message);
        }
        finally
        {
            repairingPdf = false;
            handlingOutput = false;
        }
    }

    private static async Task<object> RepairPdf(JsonElement request)
    {
        var encoded = request.GetProperty("data").GetString();
        if (string.IsNullOrEmpty(encoded) || encoded.Length > PdfRepair.MaxBase64Length)
            throw new IOException("修復できるPDFは128 MiBまでです。");
        var executable = Path.Combine(AppContext.BaseDirectory, "qpdf", "qpdf.exe");
        var result = await Task.Run(() => PdfRepair.RewriteAsync(executable, Convert.FromBase64String(encoded)));
        return new { data = Convert.ToBase64String(result.Data), warnings = result.Warnings };
    }

    private object? HandleRequest(string? action, JsonElement request, string?[] paths)
    {
        switch (action)
        {
            case "save":
                return Save(request.GetProperty("data").GetBytesFromBase64(), request.GetProperty("filename").GetString()!,
                    request.TryGetProperty("suggestedFilename", out var suggestion) ? suggestion.GetString() : null,
                    request.TryGetProperty("returnPath", out var returnPath) && returnPath.GetBoolean());
            case "overwrite":
                return Overwrite(request.GetProperty("data").GetBytesFromBase64(),
                    request.GetProperty("path").GetString()!);
            case "print":
                using (var preview = new PrintForm(environment!, request.GetProperty("data").GetBytesFromBase64()) { Icon = Icon })
                    preview.ShowDialog(this);
                return "印刷用ウィンドウを閉じました。";
            case "register":
                var ids = request.GetProperty("ids").EnumerateArray().Select(id => id.GetString()!).ToArray();
                for (var i = 0; i < ids.Length && i < paths.Length; i++)
                    if (paths[i] is { Length: > 0 } sourcePath)
                        sources[ids[i]] = sourcePath;
                return ids.Where(sources.ContainsKey).ToArray();
            case "rename":
                return Rename(request.GetProperty("id").GetString()!, request.GetProperty("name").GetString()!);
            case "startup-options":
                return new { view = startup.View, zoom = startup.Zoom, page = startup.Page,
                    noHistory = startup.NoHistory, noRestore = startup.NoRestore };
            case "build-version":
                return ((System.Reflection.AssemblyInformationalVersionAttribute?)Attribute.GetCustomAttribute(
                    typeof(Program).Assembly, typeof(System.Reflection.AssemblyInformationalVersionAttribute)))?.InformationalVersion;
            case "copy-text":
                Clipboard.SetText(request.GetProperty("text").GetString()!);
                return null;
            case "saved-folder":
                var folder = Path.GetDirectoryName(request.GetProperty("path").GetString()!);
                if (folder is null || !savedFolders.Contains(folder) || !Directory.Exists(folder))
                    throw new IOException("保存先フォルダーが見つかりません。");
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(folder) { UseShellExecute = true });
                return null;
            case "project-link":
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(
                    "https://github.com/ineko0402/pdf-desktools") { UseShellExecute = true });
                return null;
            case "trial-builds":
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(
                    "https://github.com/ineko0402/pdf-desktools/actions/workflows/windows.yml") { UseShellExecute = true });
                return null;
            case "startup-help":
                StartupOptions.ShowHelp(this);
                return null;
            case "source-paths":
                return request.GetProperty("ids").EnumerateArray()
                    .Select(id => sources.GetValueOrDefault(id.GetString()!)).ToArray();
            case "open-recent":
                var recentPath = request.GetProperty("path").GetString()!;
                foreach (var document in request.GetProperty("openIds").EnumerateArray())
                {
                    var id = document.GetString()!;
                    if (sources.TryGetValue(id, out var openPath) && StringComparer.OrdinalIgnoreCase.Equals(openPath, recentPath))
                        return new { existingId = id };
                }
                return ReadPdf(recentPath);
            case "startup-next":
                return NextStartupFile();
            case "register-open-with":
                RegisterOpenWith();
                return "PDF DeskToolsを「プログラムから開く」に登録しました。";
            case "load-presets":
                return File.Exists(PresetPath) ? File.ReadAllText(PresetPath) : "[]";
            case "save-presets":
                SavePresets(request.GetProperty("presets").GetRawText());
                return null;
            case "image-folder":
                imageFolder = null;
                using (var dialog = new FolderBrowserDialog { Description = "出力先のフォルダーを選択" })
                    if (dialog.ShowDialog(this) == DialogResult.OK)
                        imageFolder = dialog.SelectedPath;
                if (imageFolder is null)
                    return false;
                foreach (var entry in request.GetProperty("names").EnumerateArray())
                {
                    var path = ImagePath(entry.GetString()!);
                    if (File.Exists(path) || Directory.Exists(path))
                        throw new IOException($"保存先に「{Path.GetFileName(path)}」が存在します。別のフォルダーを選んでください。");
                }
                return true;
            case "write-image":
                WriteNewFile(ImagePath(request.GetProperty("name").GetString()!),
                    request.GetProperty("data").GetBytesFromBase64());
                return null;
            default:
                throw new InvalidOperationException("未対応の操作です。");
        }
    }

    private object? NextStartupFile()
    {
        return startupFiles.TryDequeue(out var argument) ? ReadPdf(argument) : null;
    }

    private object ReadPdf(string argument)
    {
        var name = Path.GetFileName(argument);
        try
        {
            var path = Path.GetFullPath(argument);
            if (!Path.GetExtension(path).Equals(".pdf", StringComparison.OrdinalIgnoreCase))
                throw new IOException("ここから開けるのはPDFです。");
            var bytes = File.ReadAllBytes(path);
            var id = Guid.NewGuid().ToString();
            sources[id] = path;
            return new { id, name, data = Convert.ToBase64String(bytes) };
        }
        catch (Exception error) when (error is IOException or ArgumentException or UnauthorizedAccessException)
        {
            return new { name, error = error.Message };
        }
    }

    private static void RegisterOpenWith()
    {
        var exe = Environment.ProcessPath ?? throw new IOException("実行ファイルの場所を取得できません。");
        var executable = Path.GetFileName(exe);
        if (executable.Equals("dotnet.exe", StringComparison.OrdinalIgnoreCase))
            throw new IOException("登録にはPdfDeskTools.exeから起動してください。");
        var command = $"\"{exe}\" \"%1\"";
        const string progId = "PdfDeskTools.PDF";
        using var classes = Registry.CurrentUser.CreateSubKey(@"Software\Classes");
        using var application = classes.CreateSubKey($@"Applications\{executable}");
        application.SetValue("FriendlyAppName", "PDF DeskTools");
        using (var supported = application.CreateSubKey("SupportedTypes"))
            supported.SetValue(".pdf", "");
        using (var open = application.CreateSubKey(@"shell\open\command"))
            open.SetValue("", command);
        using (var association = classes.CreateSubKey(progId))
        {
            association.SetValue("", "PDF DeskTools");
            using var open = association.CreateSubKey(@"shell\open\command");
            open.SetValue("", command);
        }
        using var candidates = classes.CreateSubKey(@".pdf\OpenWithProgids");
        candidates.SetValue(progId, Array.Empty<byte>(), RegistryValueKind.None);
        const int associationChanged = 0x08000000;
        SHChangeNotify(associationChanged, 0, IntPtr.Zero, IntPtr.Zero);
    }

    [DllImport("shell32.dll")]
    private static extern void SHChangeNotify(int eventId, uint flags, IntPtr item1, IntPtr item2);

    private object Rename(string id, string name)
    {
        if (!sources.TryGetValue(id, out var original))
            throw new IOException("元ファイルの参照がありません。ファイルを追加し直してください。");
        if (string.IsNullOrWhiteSpace(name) || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
            name.EndsWith('.') || name != name.Trim())
            throw new IOException("拡張子を除いた名前を入力してください。使用できない記号や末尾の空白・ピリオドを取り除いてください。");

        var filename = name + Path.GetExtension(original);
        var destination = Path.Combine(Path.GetDirectoryName(original)!, filename);
        if (destination != original)
        {
            try
            {
                File.Move(original, destination, overwrite: false);
            }
            catch (IOException error) when (NameCollision(error, destination))
            {
                throw new IOException($"同じフォルダーに「{filename}」が存在します。別の名前を入力してください。", error);
            }
        }
        var matching = sources.Where(entry => string.Equals(entry.Value, original, StringComparison.OrdinalIgnoreCase))
            .Select(entry => entry.Key).ToArray();
        foreach (var key in matching)
            sources[key] = destination;
        return new { filename, ids = matching, original, destination };
    }

    private string ImagePath(string name)
    {
        if (imageFolder is null || name != Path.GetFileName(name) ||
            Path.GetExtension(name) is not (".png" or ".jpg" or ".pdf"))
            throw new IOException("出力先またはファイル名が無効です。");
        return Path.Combine(imageFolder, name);
    }

    private static void SavePresets(string json)
    {
        var directory = Path.GetDirectoryName(PresetPath)!;
        Directory.CreateDirectory(directory);
        var temporary = Path.Combine(directory, $"{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllText(temporary, json);
            File.Move(temporary, PresetPath, overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }
    }

    private void Respond(string requestId, object? result, string? error) =>
        editor.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { requestId, result, error }));

    private object? Save(byte[] data, string originalName, string? suggestedFilename, bool returnPath)
    {
        using var dialog = new SaveFileDialog
        {
            Filter = "PDF (*.pdf)|*.pdf",
            DefaultExt = "pdf",
            FileName = suggestedFilename is null ? $"{Path.GetFileNameWithoutExtension(originalName)}_編集.pdf" : Path.GetFileName(suggestedFilename),
            OverwritePrompt = false
        };
        while (dialog.ShowDialog(this) == DialogResult.OK)
        {
            try
            {
                WriteNewFile(dialog.FileName, data);
                var message = $"保存しました。{dialog.FileName}";
                if (!returnPath) return message;
                savedFolders.Add(Path.GetDirectoryName(dialog.FileName)!);
                return new { message, path = dialog.FileName };
            }
            catch (IOException error) when (NameCollision(error, dialog.FileName))
            {
                MessageBox.Show(this, $"保存先に「{Path.GetFileName(dialog.FileName)}」が存在します。別の名前または保存先を選んでください。",
                    "保存名が重複しています", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }
        return null;
    }

    private static bool NameCollision(IOException error, string path) =>
        (error.HResult & 0xffff) is 80 or 183 || File.Exists(path) || Directory.Exists(path);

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

    private object Overwrite(byte[] data, string path)
    {
        if (string.IsNullOrWhiteSpace(path) || !string.Equals(Path.GetExtension(path), ".pdf", StringComparison.OrdinalIgnoreCase))
            throw new IOException("上書き保存先が無効です。別名で保存してください。");
        WriteFile(path, data);
        savedFolders.Add(Path.GetDirectoryName(Path.GetFullPath(path))!);
        return new { message = $"保存しました。{path}", path };
    }

    private static void WriteFile(string path, byte[] data)
    {
        // Write to a temporary file in the same folder first, then move it over
        // the destination, so a failure never deletes the previously saved file.
        var directory = Path.GetDirectoryName(Path.GetFullPath(path))!;
        var temporary = Path.Combine(directory, $"{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllBytes(temporary, data);
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }
    }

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
