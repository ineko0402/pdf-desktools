namespace PdfDeskTools;

internal static class PortableUpdate
{
    private static readonly string[] RequiredFiles =
    [
        "PdfDeskTools.exe", "PdfDeskTools.dll", "PdfDeskTools.runtimeconfig.json", "WebView2Loader.dll",
        "Web/index.html", "Web/main.mjs", "Web/pdf.worker.mjs", "Web/NotoSansJP.ttf", "Web/NotoSerifJP.ttf",
        "qpdf/qpdf.exe", "qpdf/qpdf30.dll", "qpdf/qpdf-LICENSE.txt", "qpdf/qpdf-NOTICE.md"
    ];

    internal static int Show()
    {
        using var picker = new FolderBrowserDialog
        {
            Description = "現在お使いの PdfDeskTools.exe が入っているフォルダーを選んでください。",
            UseDescriptionForTitle = true,
            ShowNewFolderButton = false,
        };
        if (picker.ShowDialog() != DialogResult.OK) return 0;

        const string title = "PDF DeskToolsの更新";
        var destination = picker.SelectedPath;
        if (MessageBox.Show(
            $"このフォルダーのPDF DeskToolsを更新します。\n{destination}\n\n"
            + "すべてのPDF DeskToolsを閉じてから続けてください。古いアプリフォルダーはバックアップに残します。",
            title, MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.OK)
            return 0;

        try
        {
            foreach (var process in System.Diagnostics.Process.GetProcessesByName("PdfDeskTools"))
            {
                using (process)
                    if (process.Id != Environment.ProcessId && !process.HasExited)
                        throw new IOException("PDF DeskToolsが起動しています。すべてのウィンドウを閉じてから更新してください。");
            }
            var backup = ReplaceInstallation(AppContext.BaseDirectory, destination);
            MessageBox.Show($"更新しました。通常のショートカットから起動できます。\n\n旧版のバックアップ\n{backup}",
                title, MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 0;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            MessageBox.Show(error.Message, title, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    internal static string ReplaceInstallation(string source, string destination)
    {
        source = Path.TrimEndingDirectorySeparator(Path.GetFullPath(source));
        destination = Path.TrimEndingDirectorySeparator(Path.GetFullPath(destination));
        if (source.Equals(destination, StringComparison.OrdinalIgnoreCase) ||
            ContainsDirectory(source, destination) || ContainsDirectory(destination, source))
            throw new IOException("新しいZIPは、現在のアプリフォルダーとは別の場所に展開してください。");

        var parent = Path.GetDirectoryName(destination)
            ?? throw new IOException("ドライブのルートは更新先に指定できません。");
        if (RequiredFiles.Any(file => !File.Exists(Path.Combine(source, file))))
            throw new IOException("新しい試用版のファイルがそろっていません。ZIPをすべて展開してください。");
        if (!File.Exists(Path.Combine(destination, "PdfDeskTools.exe")) ||
            !File.Exists(Path.Combine(destination, "PdfDeskTools.dll")) ||
            !File.Exists(Path.Combine(destination, "Web", "index.html")))
            throw new IOException("更新先にPDF DeskToolsが見つかりません。現在お使いのアプリフォルダーを選んでください。");
        if ((File.GetAttributes(destination) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("更新先には、リンク先にある実際のアプリフォルダーを指定してください。");

        var name = Path.GetFileName(destination);
        var staging = Path.Combine(parent, $".pdfdesktools-update-{Guid.NewGuid():N}");
        var backup = Path.Combine(parent, $"{name}.backup-{DateTime.Now:yyyyMMdd-HHmmss}-{Guid.NewGuid():N}");
        try
        {
            CopyDirectory(source, staging);
            Directory.Move(destination, backup);
            try
            {
                Directory.Move(staging, destination);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                RestoreBackup(backup, destination, error);
                throw;
            }
            return backup;
        }
        finally
        {
            if (Directory.Exists(staging))
            {
                try { Directory.Delete(staging, recursive: true); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }

    private static bool ContainsDirectory(string parent, string child) =>
        child.StartsWith(Path.EndsInDirectorySeparator(parent) ? parent : parent + Path.DirectorySeparatorChar,
            StringComparison.OrdinalIgnoreCase);

    private static void CopyDirectory(string source, string destination)
    {
        if ((File.GetAttributes(source) & FileAttributes.ReparsePoint) != 0)
            throw new IOException($"リンクを含む更新元は使えません。{source}");

        Directory.CreateDirectory(destination);
        foreach (var file in Directory.EnumerateFiles(source))
        {
            if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0)
                throw new IOException($"リンクを含む更新元は使えません。{file}");
            File.Copy(file, Path.Combine(destination, Path.GetFileName(file)));
        }
        foreach (var directory in Directory.EnumerateDirectories(source))
            CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
    }

    private static void RestoreBackup(string backup, string destination, Exception error)
    {
        try { Directory.Move(backup, destination); }
        catch (Exception restoreError) when (restoreError is IOException or UnauthorizedAccessException)
        {
            throw new IOException($"旧版を元の場所に戻せませんでした。旧版は次のフォルダーにあります。\n{backup}\n\n{restoreError.Message}", error);
        }
    }
}
