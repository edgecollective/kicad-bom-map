#!/usr/bin/env python3
"""Bundle src/ into one self-contained index.html (CSS and JS inlined).

The single file works straight from disk (file://) or any static host, and is
what the in-app "Save HTML" button copies when it embeds a board.
"""
import pathlib
import re
import sys

root = pathlib.Path(__file__).resolve().parent
src = root / "src"
html = (src / "index.html").read_text(encoding="utf-8")


def inline_css(m):
    return "<style>\n" + (src / m.group(1)).read_text(encoding="utf-8") + "</style>"


def inline_js(m):
    code = (src / m.group(1)).read_text(encoding="utf-8")
    if re.search(r"</script", code, re.I):
        sys.exit(f"{m.group(1)} contains a literal </script; escape it as <\\/script")
    return "<script>\n" + code + "</script>"


html = re.sub(r'<link rel="stylesheet" href="([^"]+)">', inline_css, html)
html = re.sub(r'<script src="([^"]+)"></script>', inline_js, html)
out = root / "index.html"
out.write_text(html, encoding="utf-8")
print(f"wrote {out.relative_to(root)} ({len(html) // 1024} KB)")
