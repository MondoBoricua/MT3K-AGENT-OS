#!/usr/bin/env python3
"""Split Symbols Nerd Font Mono into per-icon-set woff2 subsets.

The browser then downloads only the subsets whose code points are on screen
(one @font-face per subset, same font-family, disjoint unicode-range).

Usage (needs fontTools + brotli, e.g. in a throwaway venv):
    python -m venv /tmp/fontvenv && /tmp/fontvenv/bin/pip install fonttools brotli
    /tmp/fontvenv/bin/python panel/scripts/split-nerd-font.py \
        panel/scripts/fonts-src/SymbolsNerdFontMono.woff2 panel/src/assets/fonts > faces.css

stdout: the @font-face CSS to paste into panel/src/index.css.
stderr: the subset table and the self-check result.
Exit code is non-zero when a code point is lost, duplicated, or changes metrics or outline.
"""
from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

from fontTools.pens.recordingPen import RecordingPen
from fontTools.subset import Options, Subsetter, load_font, save_font
from fontTools.ttLib import TTFont

FONT_FAMILY = "Symbols Nerd Font Mono"
OUTPUT_STEM = "SymbolsNerdFontMono"
DEFAULT_URL_PREFIX = "./assets/fonts/"
MISC_SET = "misc"
MATERIAL_SET = "material"

# Nerd Fonts names every glyph "<set>-<icon>", so the glyph name of the source
# font is the ground truth for the set (ranges move between releases).
# Order matters only for prefixes where one is the start of another (fae- / fa-).
SET_PREFIXES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("powerline", ("pl-", "ple-")),
    ("seti", ("seti-", "custom-", "indentation-")),  # U+E621 sits inside the Seti block
    ("devicons", ("dev-",)),
    ("fontawesome-ext", ("fae-",)),
    ("fontawesome", ("fa-",)),
    ("octicons", ("oct-",)),
    ("codicons", ("cod-",)),
    ("logos", ("linux-",)),
    ("pomicons", ("pom-",)),
    ("weather", ("weather-",)),
    ("iec-power", ("iec-",)),
    (MATERIAL_SET, ("md-",)),
)

# Material Design is ~65 % of the font: cut it at fixed code points so a chunk
# keeps its content (and its browser cache entry) when icons are appended.
MATERIAL_CHUNK_STARTS: tuple[int, ...] = (0xF0000, 0xF0700, 0xF0E00, 0xF1500)


def set_for(codepoint: int, glyph_name: str) -> str:
    for set_name, prefixes in SET_PREFIXES:
        if glyph_name.startswith(prefixes):
            if set_name != MATERIAL_SET:
                return set_name
            chunk = sum(1 for start in MATERIAL_CHUNK_STARTS if codepoint >= start)
            return f"{MATERIAL_SET}-{max(chunk, 1)}"
    return MISC_SET


def unicode_cmap(font: TTFont) -> dict[int, str]:
    """Union of every Unicode cmap subtable (not only the 'best' one)."""
    return {
        codepoint: glyph
        for table in font["cmap"].tables
        if table.isUnicode()
        for codepoint, glyph in table.cmap.items()
    }


def group_codepoints(cmap: dict[int, str]) -> dict[str, list[int]]:
    groups: dict[str, list[int]] = {}
    for codepoint in sorted(cmap):
        groups.setdefault(set_for(codepoint, cmap[codepoint]), []).append(codepoint)
    return groups


def contiguous_runs(codepoints: list[int]) -> list[tuple[int, int]]:
    runs: list[tuple[int, int]] = []
    for codepoint in sorted(codepoints):
        if runs and codepoint == runs[-1][1] + 1:
            runs = [*runs[:-1], (runs[-1][0], codepoint)]
        else:
            runs = [*runs, (codepoint, codepoint)]
    return runs


def unicode_range(codepoints: list[int]) -> str:
    return ", ".join(
        f"U+{first:X}" if first == last else f"U+{first:X}-{last:X}"
        for first, last in contiguous_runs(codepoints)
    )


def subset_options() -> Options:
    options = Options()
    options.flavor = "woff2"
    options.layout_features = ["*"]
    options.hinting = True  # keep cvt/gasp/instructions exactly as shipped
    options.notdef_glyph = True
    options.notdef_outline = True
    options.name_IDs = ["*"]  # keeps the copyright / license strings
    options.name_languages = ["*"]
    options.glyph_names = False  # the browser never reads them; -200 KB raw
    options.recalc_bounds = False  # font-wide bbox and metrics stay the source's
    options.recalc_timestamp = False  # same input -> same bytes
    return options


def write_subset(source: Path, codepoints: list[int], target: Path) -> None:
    options = subset_options()
    # load_font/save_font apply recalc_bounds=False to the TTFont itself. Without that the
    # per-glyph xMin is recomputed on save and, where the source rounds it differently from
    # its points, the renderer (which places the outline at lsb - xMin) shifts the glyph.
    font = load_font(str(source), options)  # fresh copy: the subsetter edits it in place
    subsetter = Subsetter(options=options)
    subsetter.populate(unicodes=codepoints)
    subsetter.subset(font)
    save_font(font, str(target), options)


def rendered_glyphs(font: TTFont, cmap: dict[int, str]) -> dict[int, tuple]:
    """Per code point: (advance, lsb) and the outline as a renderer places it."""
    metrics = font["hmtx"].metrics
    glyph_set = font.getGlyphSet()
    rendered: dict[int, tuple] = {}
    for codepoint, glyph in cmap.items():
        pen = RecordingPen()
        glyph_set[glyph].draw(pen)
        rendered[codepoint] = (metrics[glyph], pen.value)
    return rendered


def self_check(source: Path, written: dict[str, Path]) -> list[str]:
    """Every source code point is in exactly one subset, same metrics and outline."""
    source_font = TTFont(source)
    source_cmap = unicode_cmap(source_font)
    source_rendered = rendered_glyphs(source_font, source_cmap)
    errors: list[str] = []
    owner: dict[int, str] = {}
    for set_name, path in written.items():
        subset_font = TTFont(path)
        subset_cmap = unicode_cmap(subset_font)
        for codepoint, rendered in rendered_glyphs(subset_font, subset_cmap).items():
            if codepoint in owner:
                errors.append(f"U+{codepoint:X} is in {owner[codepoint]} and {set_name}")
            owner[codepoint] = set_name
            expected = source_rendered.get(codepoint)
            if expected is None:
                continue  # reported below as "not in the source"
            if expected[0] != rendered[0]:
                errors.append(f"U+{codepoint:X} advance/lsb {expected[0]} -> {rendered[0]}")
            elif expected[1] != rendered[1]:
                errors.append(f"U+{codepoint:X} outline moved or changed in {set_name}")
        for key in ("unitsPerEm",):
            if getattr(subset_font["head"], key) != getattr(source_font["head"], key):
                errors.append(f"{set_name}: head.{key} changed")
        for key in ("ascent", "descent", "lineGap"):
            if getattr(subset_font["hhea"], key) != getattr(source_font["hhea"], key):
                errors.append(f"{set_name}: hhea.{key} changed")
    missing = sorted(set(source_cmap) - set(owner))
    extra = sorted(set(owner) - set(source_cmap))
    if missing:
        errors.append(f"{len(missing)} code points lost, first U+{missing[0]:X}")
    if extra:
        errors.append(f"{len(extra)} code points not in the source, first U+{extra[0]:X}")
    return errors


def font_face_css(groups: dict[str, list[int]], url_prefix: str) -> str:
    blocks = [
        "@font-face {\n"
        f'  font-family: "{FONT_FAMILY}";\n'
        f'  src: url("{url_prefix}{OUTPUT_STEM}-{set_name}.woff2") format("woff2");\n'
        "  font-display: swap;\n"
        f"  unicode-range: {unicode_range(codepoints)};\n"
        "}"
        for set_name, codepoints in groups.items()
    ]
    return "\n".join(blocks) + "\n"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("source", type=Path, help="SymbolsNerdFontMono.woff2 (full font)")
    parser.add_argument("out_dir", type=Path, help="where the subset woff2 files go")
    parser.add_argument("--url-prefix", default=DEFAULT_URL_PREFIX,
                        help=f"url() prefix in the printed CSS (default {DEFAULT_URL_PREFIX})")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    # The subsetter logs one "PfEd NOT subset; dropped" per file (FontForge editor data).
    logging.getLogger("fontTools.subset").setLevel(logging.ERROR)
    if not args.source.is_file():
        print(f"error: source font not found: {args.source}", file=sys.stderr)
        return 2
    if not args.out_dir.is_dir():
        print(f"error: output dir not found: {args.out_dir}", file=sys.stderr)
        return 2

    source_cmap = unicode_cmap(TTFont(args.source))
    if all(name.startswith(("uni", "u", "glyph")) for name in source_cmap.values()):
        print("error: the source has no Nerd Fonts glyph names (post table stripped); "
              "use the unmodified release file", file=sys.stderr)
        return 2
    groups = group_codepoints(source_cmap)

    # A renamed or dropped set must not leave its old file behind in the bundle dir.
    wanted = {f"{OUTPUT_STEM}-{set_name}.woff2" for set_name in groups}
    for stale in sorted(args.out_dir.glob(f"{OUTPUT_STEM}-*.woff2")):
        if stale.name not in wanted:
            stale.unlink()
            print(f"removed stale subset {stale.name}", file=sys.stderr)

    written: dict[str, Path] = {}
    for set_name, codepoints in groups.items():
        target = args.out_dir / f"{OUTPUT_STEM}-{set_name}.woff2"
        write_subset(args.source, codepoints, target)
        written[set_name] = target

    total_bytes = 0
    for set_name, path in written.items():
        size = path.stat().st_size
        total_bytes += size
        runs = contiguous_runs(groups[set_name])
        span = f"U+{runs[0][0]:X}..U+{runs[-1][1]:X}"
        print(f"{set_name:16} {len(groups[set_name]):5} glyphs {size:8} bytes  "
              f"{span} ({len(runs)} runs)", file=sys.stderr)
    print(f"{'total':16} {len(source_cmap):5} glyphs {total_bytes:8} bytes  "
          f"(source {args.source.stat().st_size} bytes)", file=sys.stderr)
    if MISC_SET in groups:
        names = sorted({source_cmap[c] for c in groups[MISC_SET]})
        print(f"note: {MISC_SET} holds glyphs with no known set prefix: "
              f"{', '.join(names[:12])}{' ...' if len(names) > 12 else ''}", file=sys.stderr)

    errors = self_check(args.source, written)
    if errors:
        for error in errors[:20]:
            print(f"SELF-CHECK FAILED: {error}", file=sys.stderr)
        return 1
    print("self-check ok: every code point in exactly one subset, metrics and outlines unchanged",
          file=sys.stderr)

    sys.stdout.write(font_face_css(groups, args.url_prefix))
    return 0


if __name__ == "__main__":
    sys.exit(main())
