"""Render docs/icon.svg to docs/icons/icon-192.png and icon-512.png with Playwright.

Run: ~/projects/ai-tool-venv/bin/python tools/make_icons.py
"""
from pathlib import Path

from playwright.sync_api import sync_playwright

DOCS = Path(__file__).resolve().parent.parent / "docs"

svg = (DOCS / "icon.svg").read_text()
(DOCS / "icons").mkdir(exist_ok=True)
with sync_playwright() as p:
    browser = p.chromium.launch()
    for size in (192, 512):
        page = browser.new_page(viewport={"width": size, "height": size})
        page.set_content(
            f'<style>html,body{{margin:0}}svg{{width:{size}px;height:{size}px;display:block}}</style>{svg}'
        )
        page.screenshot(path=str(DOCS / "icons" / f"icon-{size}.png"))
        print(f"wrote icon-{size}.png")
    browser.close()
