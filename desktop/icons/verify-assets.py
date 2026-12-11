"""Validate ICO frames and confirm the actual Windows resources use this design."""
import argparse
import hashlib
import json
import struct
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('icon', type=Path)
parser.add_argument('--app', type=Path)
parser.add_argument('--installer', type=Path)
args = parser.parse_args()
data = args.icon.read_bytes()
assert struct.unpack_from('<HHH', data) == (0, 1, 7), 'Invalid ICO header'
frames = []
dimensions = []
for i in range(7):
    w, h, colors, reserved, planes, bpp, length, offset = struct.unpack_from('<BBBBHHII', data, 6 + i * 16)
    w, h = w or 256, h or 256
    assert w == h and planes == 1 and bpp == 32
    assert offset >= 118 and offset + length <= len(data)
    frame = data[offset:offset + length]
    if frame.startswith(b'\x89PNG\r\n\x1a\n'):
        assert struct.unpack_from('>II', frame, 16) == (w, h)
        assert frame[25] == 6, 'PNG frame must have alpha'
    else:
        assert struct.unpack_from('<IiiHH', frame) == (40, w, h * 2, 1, 32)
    frames.append(frame)
    dimensions.append(w)
assert dimensions == [16, 24, 32, 48, 64, 128, 256]
result = {'sizes': dimensions, 'icoSha256': hashlib.sha256(data).hexdigest()}
for filename, dimension in {'32x32.png': 32, '128x128.png': 128, '128x128@2x.png': 256, '512x512.png': 512, 'icon.png': 256}.items():
    png = (args.icon.parent / filename).read_bytes()
    assert png.startswith(b'\x89PNG\r\n\x1a\n')
    assert struct.unpack_from('>II', png, 16) == (dimension, dimension)
    assert png[25] == 6, f'{filename} has no alpha channel'
header = (args.icon.parent / 'installer-header.bmp').read_bytes()
assert header[:2] == b'BM' and struct.unpack_from('<ii', header, 18) == (150, 57)
result['pngSizes'] = [32, 128, 256, 512]
result['headerSize'] = [150, 57]
if args.app:
    app = args.app.read_bytes()
    matches = sum(frame in app for frame in frames)
    assert matches == 7, f'Application contains only {matches}/7 expected icon frames'
    result['applicationMatchingFrames'] = matches
    assert (args.icon.parent / 'icon.png').read_bytes() in app, 'Tray/window PNG missing from compiled application'
    result['trayWindowPngEmbedded'] = True
if args.installer:
    installer = args.installer.read_bytes()
    matches = sum(frame in installer for frame in frames)
    assert matches >= 1, 'Installer does not embed the expected icon'
    result['installerMatchingFrames'] = matches
print(json.dumps(result))
