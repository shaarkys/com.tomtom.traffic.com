# Render the four camera status captions with Unicode shaping at build time.
# Run on Windows after editing their translations. Homey only needs the PNGs.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$root = Split-Path $PSScriptRoot
$directory = Join-Path $root 'assets/map-labels'
[IO.Directory]::CreateDirectory($directory) | Out-Null
foreach ($file in Get-ChildItem -LiteralPath (Join-Path $root 'locales') -Filter '*.json') {
    $words = Get-Content -Raw -Encoding UTF8 -LiteralPath $file.FullName | ConvertFrom-Json
    $labels = @($words.device.waiting, $words.widget.loadingMap, $words.widget.disabledMap, $words.widget.unavailableMap)
    $bitmap = [Drawing.Bitmap]::new(640, 160)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $family = if ($file.BaseName -eq 'ko') { 'Malgun Gothic' } else { 'Segoe UI' }
    $font = [Drawing.Font]::new($family, 18, [Drawing.GraphicsUnit]::Pixel)
    $brush = [Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(32, 45, 60))
    $format = [Drawing.StringFormat]::new()
    try {
        $graphics.Clear([Drawing.Color]::FromArgb(245, 245, 245))
        $graphics.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
        $format.Alignment = $format.LineAlignment = [Drawing.StringAlignment]::Center
        if ($file.BaseName -eq 'ar') { $format.FormatFlags = [Drawing.StringFormatFlags]::DirectionRightToLeft }
        for ($row = 0; $row -lt $labels.Count; $row++) {
            $size = $graphics.MeasureString($labels[$row], $font)
            if ($size.Width -gt 630) { throw "Caption too wide in $($file.Name): $($labels[$row])" }
            $box = [Drawing.RectangleF]::new(0, $row * 40, 640, 40)
            $graphics.DrawString($labels[$row], $font, $brush, $box, $format)
        }
        $bitmap.Save((Join-Path $directory ($file.BaseName + '.png')), [Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $format.Dispose()
        $brush.Dispose()
        $font.Dispose()
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}
