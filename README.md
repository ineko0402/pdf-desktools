# PDF DeskTools

Windows 11向けのPDFスタンプ試作です。PDFを開いてチェックマーク・FAX番号・日本語の定型文を配置し、別名で保存できます。同じ編集結果を使って、PC-FAXの送信先入力画面まで進めるか確認します。仕様と検証状況は [PROJECT_STATE.md](PROJECT_STATE.md) にあります。

## Windowsで起動する

試用だけなら、[GitHub Actionsの Windows prototype](https://github.com/ineko0402/pdf-desktools/actions/workflows/windows.yml) で対象コミットの実行を開き、成果物 `pdf-desktools-win-x64` を展開します。Windows 11 x64、[.NET 10 Desktop Runtime（x64）](https://dotnet.microsoft.com/download/dotnet/10.0)、[WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) が必要です。WebView2はWindows 11に標準搭載されています。展開した `windows\PdfDeskTools.exe` を起動します。

### ソースからビルドする

.NET 10 **SDK** と Node.js 24 をインストールし、リポジトリのルートから PowerShell で実行します。

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run fixtures
npm.cmd run build
dotnet publish src/PdfDeskTools.csproj -c Release -r win-x64 --self-contained false -o artifacts/windows
.\artifacts\windows\PdfDeskTools.exe
```

配布・コピーには `artifacts\windows` フォルダー全体を使います。検証用の `スタンプ検証.pdf` は成果物では `windows` と同じ階層にあり、手元で生成した場合は `artifacts` にあります。

## スタンプを確かめる

1. `スタンプ検証.pdf` を開きます。1ページ目で「チェックマーク」を選び、「追加位置を指定」を押してページの左寄りをクリックします。
2. 「FAX番号」を選び、架空の番号 `FAX 000-0000-0000` を別の位置に追加します。「定型文」を選び、表示された日本語3行を追加します。青い点はスタンプの基準点です。
3. FAX番号の青い点だけをドラッグします。番号だけが動くことを確かめます。定型文を選び、サイズと文面を変更して「選択したスタンプを更新」を押します。不要なスタンプは選択して削除できます。
4. 次の表に沿って2〜4ページ目でも3種類を配置します。基準点を格子の交点に合わせ、150%と100%を切り替えて確認すると、位置のずれを比較できます。
5. 「別名で保存」を押し、保存したPDFを普段使うPDFビューアーで開きます。各スタンプの位置、定型文の3行と文字サイズ、ページの向きをアプリの表示と比べます。同じ保存名を再指定し、既存ファイルが上書きされないことも確認します。

| ページ | 確認する条件 |
| --- | --- |
| 1 | 回転なし。チェックマーク、FAX番号、定型文を別々に操作できる。 |
| 2 | 元PDFが90°回転済み。表示に沿って文字を配置できる。 |
| 3 | 「ページを右に90°回転」を押してから配置する。配置後にもう一度回転すると、スタンプもページと一緒に回る。 |
| 4 | 用紙の範囲（MediaBox）と表示範囲（CropBox）の原点が異なり、元PDFは270°回転済み。表示範囲の格子を基準に保存後の位置を比べる。 |

## PC-FAXの送信先入力画面を確かめる

普段使うPC-FAXドライバーがインストールされた Windows 11 PC で行います。普段のFAXに近い、個人情報を含まないPDFを用意してください。確認は送信先入力画面までとし、宛先を入力せずキャンセルします。

1. 試作用PDFにチェックマークと架空のFAX番号を配置し、別名で保存します。
2. 「印刷用PDFを開く」を押します。開いたPDFのページ数、向き、スタンプが保存済みPDFと一致することを確認します。
3. 「システム印刷ダイアログ」を押します。普段使うPC-FAXを選び、ドライバーの入力画面へ進むためにWindows側の「印刷」を押します。お使いのPC-FAXで「印刷」が即時送信になる設定の場合は、選択画面で止めます。
4. PC-FAXの送信先入力画面が出たら、宛先を入力せずキャンセルします。ドライバーのプレビューがある場合は、余白、向き、スタンプの位置も保存済みPDFと比べます。
5. 「システム印刷ダイアログ」で印刷画面が出ない場合は、PDFビューアーのツールバーにある印刷ボタンも試します。使えた経路と各画面の表示結果を記録します。

検証結果はドラフトPRに記録してください。Windowsのバージョン、WebView2 Runtimeのバージョン、PC-FAXの機種・ドライバーのバージョン、送信先入力画面まで進めた経路を添えると再現できます。
