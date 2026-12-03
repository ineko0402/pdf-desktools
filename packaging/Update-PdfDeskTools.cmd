@echo off
if not exist "%~dp0windows\PdfDeskTools.exe" (
    echo Extract the complete ZIP before running this updater.
    pause
    exit /b 1
)
start "" "%~dp0windows\PdfDeskTools.exe" --update
