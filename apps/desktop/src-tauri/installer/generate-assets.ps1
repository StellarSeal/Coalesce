# Regenerate shipping installer bitmaps using Windows System.Drawing; no external tools.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$logo = [System.Drawing.Image]::FromFile((Join-Path $PSScriptRoot '../../public/logo_app.png'))
function New-BrandBitmap($name, $width, $height, $panelWidth, $logoSize) {
    $bitmap = New-Object System.Drawing.Bitmap($width, $height, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb))
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear([System.Drawing.Color]::White)
    $dark = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(15, 18, 26))
    $blue = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(62, 139, 255))
    $graphics.FillRectangle($dark, 0, 0, $panelWidth, $height)
    $graphics.FillRectangle($blue, 0, 0, $panelWidth, 5)
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $x = [int](($panelWidth - $logoSize) / 2)
    $graphics.DrawImage($logo, $x, 24, $logoSize, $logoSize)
    if ($height -gt 100) {
        $font = New-Object System.Drawing.Font('Segoe UI', 13, ([System.Drawing.FontStyle]::Bold))
        $small = New-Object System.Drawing.Font('Segoe UI', 9)
        $graphics.DrawString('COALESCE', $font, [System.Drawing.Brushes]::White, 17, ($logoSize + 44))
        $graphics.DrawString('YOUR SERVERS.' + [Environment]::NewLine + 'ONE WORKSPACE.', $small, $blue, 17, ($logoSize + 78))
        $font.Dispose(); $small.Dispose()
    }
    $bitmap.Save((Join-Path $PSScriptRoot $name), [System.Drawing.Imaging.ImageFormat]::Bmp)
    $graphics.Dispose(); $bitmap.Dispose(); $dark.Dispose(); $blue.Dispose()
}
try {
    New-BrandBitmap 'sidebar.bmp' 164 314 164 100
    New-BrandBitmap 'header.bmp' 150 57 150 32
    New-BrandBitmap 'dialog.bmp' 493 312 147 90
    New-BrandBitmap 'banner.bmp' 493 58 147 28
} finally { $logo.Dispose() }
