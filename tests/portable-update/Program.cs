using PdfDeskTools;

var temp = Directory.CreateTempSubdirectory("pdfdesk-update-test-");
try
{
    var source = Path.Combine(temp.FullName, "新しい試用版");
    var existing = Path.Combine(temp.FullName, "使用中のアプリ");
    var files = new[]
    {
        "PdfDeskTools.exe", "PdfDeskTools.dll", "PdfDeskTools.runtimeconfig.json", "WebView2Loader.dll",
        "Web/index.html", "Web/main.mjs", "Web/pdf.worker.mjs", "Web/NotoSansJP.ttf", "Web/NotoSerifJP.ttf",
        "qpdf/qpdf.exe", "qpdf/qpdf30.dll", "qpdf/qpdf-LICENSE.txt", "qpdf/qpdf-NOTICE.md"
    };
    foreach (var file in files)
    {
        var path = Path.Combine(source, file);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, "new");
    }

    Directory.CreateDirectory(Path.Combine(existing, "Web"));
    File.WriteAllText(Path.Combine(existing, "PdfDeskTools.exe"), "old");
    File.WriteAllText(Path.Combine(existing, "PdfDeskTools.dll"), "old");
    File.WriteAllText(Path.Combine(existing, "Web", "index.html"), "old");
    File.WriteAllText(Path.Combine(existing, "local-note.txt"), "keep");

    ExpectRejection(() => PortableUpdate.ReplaceInstallation(existing, existing));
    File.Delete(Path.Combine(source, "Web", "main.mjs"));
    ExpectRejection(() => PortableUpdate.ReplaceInstallation(source, existing));
    Check(File.ReadAllText(Path.Combine(existing, "PdfDeskTools.exe")) == "old", "The original was modified after rejection.");
    File.WriteAllText(Path.Combine(source, "Web", "main.mjs"), "new");

    var backup = PortableUpdate.ReplaceInstallation(source, existing);
    Check(File.ReadAllText(Path.Combine(existing, "PdfDeskTools.exe")) == "new", "The original path did not receive the new build.");
    Check(File.ReadAllText(Path.Combine(backup, "PdfDeskTools.exe")) == "old", "The backup did not retain the old build.");
    Check(File.ReadAllText(Path.Combine(backup, "local-note.txt")) == "keep", "The backup did not preserve an extra file.");
    Check(File.Exists(Path.Combine(source, "PdfDeskTools.exe")), "The extracted trial build was modified.");
    Check(!Directory.EnumerateDirectories(temp.FullName, ".pdfdesktools-update-*").Any(), "Staged files remain.");
}
finally
{
    temp.Delete(recursive: true);
}

static void ExpectRejection(Action update)
{
    try { update(); }
    catch (IOException) { return; }
    throw new InvalidOperationException("An invalid update was accepted.");
}

static void Check(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}
