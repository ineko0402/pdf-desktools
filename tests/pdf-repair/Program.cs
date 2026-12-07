using System.Diagnostics;
using System.Text;

// When invoked as a substitute for qpdf, simulate a hung process.
if (args.Length == 2 && Path.GetFileName(args[0]) == "input.pdf")
{
    await Task.Delay(TimeSpan.FromMinutes(2));
    return;
}

var executable = Path.GetFullPath(args[0]);
var folder = Directory.CreateTempSubdirectory("DeskTools-tests-");
try
{
    var path = Path.Combine(folder.FullName, "日本語 スキャン.pdf");
    var broken = Encoding.ASCII.GetBytes("""
        %PDF-1.4
        1 0 obj
        << /Type /Catalog /Pages 2 0 R >>
        endobj
        2 0 obj
        << /Type /Pages /Kids [3 0 R] /Count 1 >>
        endobj
        3 0 obj
        << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>
        endobj
        trailer
        << /Size 4 /Root 1 0 R >>
        startxref
        0
        %%EOF
        """);
    await File.WriteAllBytesAsync(path, broken);
    var repaired = await PdfRepair.RewriteAsync(executable, await File.ReadAllBytesAsync(path));
    if (!repaired.Warnings || repaired.Data.SequenceEqual(broken))
        throw new Exception("Expected qpdf to reconstruct the cross-reference table with warnings.");

    var output = Path.Combine(folder.FullName, "修復 結果.pdf");
    await File.WriteAllBytesAsync(output, repaired.Data);
    var start = new ProcessStartInfo(executable) { RedirectStandardOutput = true, UseShellExecute = false };
    start.ArgumentList.Add("--show-npages");
    start.ArgumentList.Add(output);
    using var readback = Process.Start(start)!;
    var count = await readback.StandardOutput.ReadToEndAsync();
    await readback.WaitForExitAsync();
    if (readback.ExitCode != 0 || count.Trim() != "1")
        throw new Exception("The repaired PDF should reopen with one page.");

    await Fails(() => PdfRepair.RewriteAsync(executable, "invalid PDF"u8.ToArray()), "修復できません");
    await Fails(() => PdfRepair.RewriteAsync(Path.Combine(folder.FullName, "missing.exe"), broken), "見つかりません");
    await Fails(() => PdfRepair.RewriteAsync(Environment.ProcessPath!, broken, TimeSpan.FromMilliseconds(300)), "制限時間");
    if (!(await File.ReadAllBytesAsync(path)).SequenceEqual(broken))
        throw new Exception("Repair changed the original PDF.");
    Console.WriteLine("qpdf repair, readback, timeout, failure and original preservation passed.");
}
finally
{
    folder.Delete(recursive: true);
}

static async Task Fails(Func<Task> run, string message)
{
    try { await run(); }
    catch (IOException error) when (error.Message.Contains(message, StringComparison.Ordinal)) { return; }
    throw new Exception($"Expected an error containing '{message}'.");
}
