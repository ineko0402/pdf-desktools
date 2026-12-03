using System.Runtime.InteropServices;

namespace PdfDeskTools;

internal sealed record StartupOptions(bool View, string? Zoom, int? Page, bool NoHistory, bool NoRestore, bool Help, string[] Paths)
{
    public static StartupOptions Parse(string[] args)
    {
        var view = false;
        string? zoom = null;
        int? page = null;
        var noHistory = false;
        var noRestore = false;
        var help = false;
        var paths = new List<string>();
        var positional = false;

        for (var i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            if (positional || !arg.StartsWith("--", StringComparison.Ordinal))
            {
                paths.Add(arg);
                continue;
            }

            switch (arg)
            {
                case "--":
                    positional = true;
                    break;
                case "--view":
                    view = true;
                    break;
                case "--zoom":
                    zoom = (i + 1 < args.Length ? args[++i] : null) switch
                    {
                        "fit-width" => "fit",
                        "fit-page" => "whole",
                        "75" => "0.75",
                        "100" => "1",
                        "150" => "1.5",
                        "200" => "2",
                        _ => throw new ArgumentException("--zoom には 75、100、150、200、fit-width、fit-page のいずれかを指定してください。")
                    };
                    break;
                case "--page":
                    if (i + 1 >= args.Length || !int.TryParse(args[++i], out var number) || number < 1)
                        throw new ArgumentException("--page には1以上のページ番号を指定してください。");
                    page = number;
                    break;
                case "--no-history":
                    noHistory = true;
                    break;
                case "--no-restore":
                    noRestore = true;
                    break;
                case "--help":
                    help = true;
                    break;
                default:
                    throw new ArgumentException($"不明な起動オプションです。{arg}");
            }
        }

        return new StartupOptions(view, zoom, page, noHistory, noRestore, help, paths.ToArray());
    }

    public static void ShowHelp(IWin32Window? owner = null, string? error = null)
    {
        const string command = """ "C:\Tools\PdfDeskTools.exe" --view --zoom 100 --page 3 --no-history --no-restore "C:\PDF\タイムカード.pdf" """;
        const string vba = """""
            Dim exe As String, pdf As String
            exe = "C:\Tools\PdfDeskTools.exe"
            pdf = "C:\PDF\タイムカード.pdf"
            Shell """" & exe & """ --view --zoom 100 --page 3 --no-history --no-restore """ & pdf & """", vbNormalFocus
            """"";
        var text = """
            PdfDeskTools.exe [起動オプション] [PDFのパス ...]

            --view       左右のパネルを閉じた閲覧モードで開く。
            --zoom       75 / 100 / 150 / 200、fit-width（幅）、fit-page（1ページ全体）。
            --page       1から数えたページ番号。最初に開けたPDFに適用する。
            --no-history 起動時に指定したPDFを最近開いたPDFに記録・更新しない。
            --no-restore 起動時に指定したPDFの閲覧位置と拡大率の読み込み・保存を省略する。
            --help       この画面を開く。
            --update     新しい試用版で、既存のアプリフォルダーを更新する（単独で指定）。
            --           以降の引数をすべてファイル名として扱う。

            ページ・拡大率の指定は保存済みの表示より優先します。
            記録を省略しても、既存の履歴やWindows・Officeの履歴は消去されません。

            コマンドの例
            """ + "\r\n" + command.Trim() + "\r\n\r\nVBAの例\r\n" + vba;
        using var dialog = new Form
        {
            Text = "PDF DeskTools — 起動オプション",
            ClientSize = new System.Drawing.Size(720, 460),
            MinimumSize = new System.Drawing.Size(455, 360),
            StartPosition = owner is null ? FormStartPosition.CenterScreen : FormStartPosition.CenterParent,
            ShowInTaskbar = owner is null,
        };
        var details = new TextBox
        {
            Dock = DockStyle.Fill, Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Both, WordWrap = false,
            Text = (error is null ? "" : error + "\r\n\r\n") + text.ReplaceLineEndings("\r\n")
        };
        var buttons = new FlowLayoutPanel { Dock = DockStyle.Bottom, AutoSize = true };
        var close = new Button { Text = "閉じる", AutoSize = true, DialogResult = DialogResult.Cancel };
        foreach (var (label, example) in new[] { ("コマンドをコピー", command.Trim()), ("VBAの例をコピー", vba) })
        {
            var copy = new Button { Text = label, AutoSize = true };
            copy.Click += (_, _) =>
            {
                try { Clipboard.SetText(example); }
                catch (ExternalException) { MessageBox.Show(dialog, "クリップボードにコピーできませんでした。"); }
            };
            buttons.Controls.Add(copy);
        }
        buttons.Controls.Add(close);
        dialog.Controls.Add(details);
        dialog.Controls.Add(buttons);
        dialog.CancelButton = close;
        dialog.ShowDialog(owner);
    }
}
