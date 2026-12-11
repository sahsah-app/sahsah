# Regenerate PNG and ICO assets from the approved transparent master.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$desktop = Join-Path $root 'desktop'
$designs = @([pscustomobject]@{ folder = '.'; source = (Join-Path $PSScriptRoot 'source.png'); id = 'approved'; name = 'Pearl Continuum' })
$sizes = @(16, 24, 32, 48, 64, 128, 256)

function Resize-Png($source, [int]$size, $destination) {
    $bitmap = [Drawing.Bitmap]::new($size, $size, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
    $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $graphics.DrawImage($source, [Drawing.Rectangle]::new(0, 0, $size, $size))
    $graphics.Dispose()
    $bitmap.Save($destination, [Drawing.Imaging.ImageFormat]::Png)
    return $bitmap
}

foreach ($design in $designs) {
    $directory = Join-Path $PSScriptRoot $design.folder
    New-Item -ItemType Directory -Path $directory -Force | Out-Null


    $source = [Drawing.Bitmap]::new($design.source)
    if ($source.GetPixel(0, 0).A -ne 0) { throw "Nontransparent source: $($design.id)" }
    $large = Resize-Png $source 512 (Join-Path $directory '512x512.png')
    $large.Dispose()
    $frames = [Collections.Generic.List[byte[]]]::new()
    foreach ($size in $sizes) {
        $pngName = if ($size -eq 256) { '128x128@2x.png' } else { "${size}x${size}.png" }
        $png = Join-Path $directory $pngName
        $bitmap = Resize-Png $source $size $png
        if ($size -eq 256) {
            $frames.Add([IO.File]::ReadAllBytes($png))
            Copy-Item -LiteralPath $png -Destination (Join-Path $directory 'icon.png')
        } else {
            $stream = [IO.MemoryStream]::new()
            $writer = [IO.BinaryWriter]::new($stream)
            $maskStride = [int]([Math]::Ceiling($size / 32.0) * 4)
            $writer.Write([uint32]40); $writer.Write([int]$size); $writer.Write([int]($size * 2))
            $writer.Write([uint16]1); $writer.Write([uint16]32); $writer.Write([uint32]0)
            $writer.Write([uint32]($size * $size * 4 + $maskStride * $size))
            1..4 | ForEach-Object { $writer.Write([uint32]0) }
            $data = $bitmap.LockBits([Drawing.Rectangle]::new(0, 0, $size, $size), [Drawing.Imaging.ImageLockMode]::ReadOnly, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
            $pixels = [byte[]]::new($size * $size * 4)
            [Runtime.InteropServices.Marshal]::Copy($data.Scan0, $pixels, 0, $pixels.Length)
            $bitmap.UnlockBits($data)
            for ($row = $size - 1; $row -ge 0; $row--) { $writer.Write($pixels, $row * $size * 4, $size * 4) }
            $writer.Write([byte[]]::new($maskStride * $size))
            $writer.Flush(); $frames.Add($stream.ToArray()); $writer.Dispose(); $stream.Dispose()
        }
        $bitmap.Dispose()
    }
    $source.Dispose()
    $file = [IO.File]::Create((Join-Path $directory 'icon.ico'))
    $writer = [IO.BinaryWriter]::new($file)
    $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$sizes.Count)
    $offset = 6 + 16 * $sizes.Count
    for ($i = 0; $i -lt $sizes.Count; $i++) {
        $dimension = if ($sizes[$i] -eq 256) { 0 } else { $sizes[$i] }
        $writer.Write([byte]$dimension); $writer.Write([byte]$dimension)
        $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]32)
        $writer.Write([uint32]$frames[$i].Length); $writer.Write([uint32]$offset)
        $offset += $frames[$i].Length
    }
    foreach ($frame in $frames) { $writer.Write($frame) }
    $writer.Dispose(); $file.Dispose()
    $check = [Drawing.Icon]::new((Join-Path $directory 'icon.ico'), 32, 32)
    if ($check.Width -ne 32) { throw 'ICO decoding failed' }; $check.Dispose()
    Write-Host "ASSETS $($design.id): $($design.name)"
}

# NSIS headers require a bitmap, not an ICO. Match the default white header.
$source = [Drawing.Bitmap]::new((Join-Path $PSScriptRoot 'source.png'))
$header = [Drawing.Bitmap]::new(150, 57, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
$graphics = [Drawing.Graphics]::FromImage($header)
$graphics.Clear([Drawing.Color]::White)
$graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$graphics.DrawImage($source, [Drawing.Rectangle]::new(36, -22, 100, 100))
$graphics.Dispose()
$header.Save((Join-Path $PSScriptRoot 'installer-header.bmp'), [Drawing.Imaging.ImageFormat]::Bmp)
$header.Dispose(); $source.Dispose()


