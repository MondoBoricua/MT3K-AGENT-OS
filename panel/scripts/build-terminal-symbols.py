"""Build a single-cell fallback from local Noto Sans Symbols and Symbols 2.

Run with the directory containing both original Regular TTFs as the argument.
Requires the same fontTools and brotli environment as split-nerd-font.py.
"""
from pathlib import Path
import sys

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

panel = Path(__file__).resolve().parents[1]
out = panel / "public/fonts"
sources = [TTFont(Path(sys.argv[1]) / f"NotoSansSymbols{suffix}-Regular.ttf")
           for suffix in ("2", "")]
covered = set()
for path in (panel / "src/assets/fonts").glob("SymbolsNerdFontMono-*.woff2"):
    covered.update(TTFont(path).getBestCmap())

# Transport controls, prompt continuation and spinner frames.
codes = sorted(set(map(ord, "⎿⏎⏭⏮⏯⏵⏶⏷⏸⏹⏺✢✳✴✶✻✽")) - covered)
names = {code: f"uni{code:04X}" for code in codes}
builder = FontBuilder(1000, isTTF=True)
builder.setupGlyphOrder([".notdef", *names.values()])
builder.setupCharacterMap(names)
glyphs = {".notdef": TTGlyphPen(None).glyph()}
metrics = {".notdef": (600, 0)}
for code, name in names.items():
    font = next(f for f in sources if code in f.getBestCmap())
    assert font["head"].unitsPerEm == 1000
    original = font.getBestCmap()[code]
    bounds = font["glyf"][original]
    width = bounds.xMax - bounds.xMin
    scale = min(1, 560 / width)
    dx = (600 - scale * width) / 2 - scale * bounds.xMin
    pen = TTGlyphPen(None)
    font.getGlyphSet()[original].draw(TransformPen(pen, (scale, 0, 0, scale, dx, 350 * (1 - scale))))
    glyphs[name] = pen.glyph()
    metrics[name] = (600, round((600 - scale * width) / 2))

builder.setupGlyf(glyphs)
builder.setupHorizontalMetrics(metrics)
builder.setupHorizontalHeader(ascent=850, descent=-250)
builder.setupOS2(sTypoAscender=850, sTypoDescender=-250, usWinAscent=850, usWinDescent=250)
family = "Panel Terminal Symbols"
builder.setupNameTable({
    "familyName": family, "styleName": "Regular", "fullName": family,
    "psName": "PanelTerminalSymbols-Regular", "uniqueFontIdentifier": family + " 1.0",
    "copyright": sources[0]["name"].getDebugName(0),
    "licenseDescription": sources[0]["name"].getDebugName(13),
    "licenseInfoURL": sources[0]["name"].getDebugName(14),
})
builder.setupPost(isFixedPitch=1)
builder.font.flavor = "woff2"
target = out / "PanelTerminalSymbols.woff2"
builder.save(target)
check = TTFont(target)
assert check.getBestCmap() == names
assert all(check["hmtx"][n][0] == 600 and check["glyf"][n].numberOfContours > 0 for n in names.values())
print(target.name, target.stat().st_size, "bytes", ", ".join(f"U+{c:04X}" for c in codes))
