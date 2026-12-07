using System.Diagnostics;

internal static class PdfRepair
{
    internal const int MaxBytes = 128 * 1024 * 1024;
    internal const int MaxBase64Length = ((MaxBytes + 2) / 3) * 4;
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(45);

    internal static async Task<(byte[] Data, bool Warnings)> RewriteAsync(
        string executable, byte[] bytes, TimeSpan? timeout = null)
    {
        if (bytes.Length is 0 or > MaxBytes)
            throw new IOException("修復できるPDFは128 MiBまでです。");
        if (!File.Exists(executable))
            throw new IOException("同梱のqpdfが見つかりません。配布ZIPを展開し直してください。");

        var temp = Directory.CreateTempSubdirectory("PdfDeskTools-repair-");
        try
        {
            var input = Path.Combine(temp.FullName, "input.pdf");
            var output = Path.Combine(temp.FullName, "output.pdf");
            await File.WriteAllBytesAsync(input, bytes);
            var start = new ProcessStartInfo(executable)
            {
                WorkingDirectory = temp.FullName,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            start.ArgumentList.Add(input);
            start.ArgumentList.Add(output);
            using var process = Process.Start(start) ?? throw new IOException("qpdfを起動できませんでした。");
            var drain = Task.WhenAll(process.StandardOutput.BaseStream.CopyToAsync(Stream.Null),
                process.StandardError.BaseStream.CopyToAsync(Stream.Null));
            using var deadline = new CancellationTokenSource(timeout ?? Timeout);
            try
            {
                await process.WaitForExitAsync(deadline.Token);
                await drain.WaitAsync(deadline.Token);
            }
            catch (OperationCanceledException) when (deadline.IsCancellationRequested)
            {
                if (!process.HasExited)
                {
                    process.Kill(entireProcessTree: true);
                    await process.WaitForExitAsync();
                }
                throw new IOException("PDFの修復が制限時間を超えました。");
            }

            // qpdf returns 3 when it produced output with warnings.
            var file = new FileInfo(output);
            if (process.ExitCode is not (0 or 3) || !file.Exists || file.Length is 0 or > MaxBytes)
                throw new IOException("qpdfでPDFを修復できませんでした。");
            return (await File.ReadAllBytesAsync(output), process.ExitCode == 3);
        }
        finally
        {
            try { temp.Delete(recursive: true); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
