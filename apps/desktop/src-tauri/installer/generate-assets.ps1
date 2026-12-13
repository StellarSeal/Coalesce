# Regenerate shipping installer bitmaps using Windows System.Drawing (Obsidian Operations palette).
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$logo = [System.Drawing.Image]::FromFile((Join-Path $PSScriptRoot '../../public/logo_app.png'))

function New-BrandBitmap($name, $width, $height, $panelWidth, $logoSize, $panelOnRight = $false) {
    $bitmap = New-Object System.Drawing.Bitmap($width, $height, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb))
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear([System.Drawing.Color]::White)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $obsidian = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(10, 10, 10))
    $violet = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(161, 122, 255))
    $muted = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(154, 154, 166))
    $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(237, 237, 239))
    try {
        if ($panelOnRight) {
            $x = $width - $logoSize - 10
            $y = [int](($height - $logoSize) / 2)
            $graphics.DrawImage($logo, $x, $y, $logoSize, $logoSize)
        } else {
            $graphics.FillRectangle($obsidian, 0, 0, $panelWidth, $height)
            $graphics.FillRectangle($violet, 0, 0, $panelWidth, 3)
            $x = [int](($panelWidth - $logoSize) / 2)
            $graphics.DrawImage($logo, $x, 34, $logoSize, $logoSize)
            if ($height -gt 100) {
                $fmt = New-Object System.Drawing.StringFormat
                $fmt.Alignment = [System.Drawing.StringAlignment]::Center
                $font = New-Object System.Drawing.Font('Segoe UI', 14, ([System.Drawing.FontStyle]::Bold))
                $small = New-Object System.Drawing.Font('Segoe UI', 8.5)
                $graphics.DrawString('Coalesce', $font, $textBrush, ($panelWidth / 2), ($logoSize + 48), $fmt)
                $graphics.DrawString('Server operations', $small, $muted, ($panelWidth / 2), ($logoSize + 74), $fmt)
                $font.Dispose(); $small.Dispose(); $fmt.Dispose()
            }
        }
        $bitmap.Save((Join-Path $PSScriptRoot $name), [System.Drawing.Imaging.ImageFormat]::Bmp)
    } finally {
        $graphics.Dispose(); $bitmap.Dispose(); $obsidian.Dispose(); $violet.Dispose(); $muted.Dispose(); $textBrush.Dispose()
    }
}

try {
    New-BrandBitmap 'sidebar.bmp' 164 314 164 88 $false
    New-BrandBitmap 'header.bmp' 150 57 150 42 $true
    New-BrandBitmap 'dialog.bmp' 493 312 147 81 $false
    New-BrandBitmap 'banner.bmp' 493 58 493 44 $true
} finally { $logo.Dispose() }
