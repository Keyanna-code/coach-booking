"""Recompute the Content-Security-Policy hashes in booking.html.

The page's security policy only lets the browser run the exact <script> and <style>
it was built with. After editing either one, run:

    python update-csp.py booking.html
"""
import base64
import hashlib
import re
import sys
from pathlib import Path

path = Path(sys.argv[1] if len(sys.argv) > 1 else "booking.html")
with open(path, encoding="utf-8", newline="") as f:
    src = f.read()


def sha(tag: str) -> str:
    m = re.search(rf"<{tag}>(.*?)</{tag}>", src, re.S)
    if not m:
        sys.exit(f"No <{tag}> block found in {path}")
    # Browsers hash the text after normalising line endings to \n
    body = m.group(1).replace("\r\n", "\n").replace("\r", "\n")
    return "'sha256-" + base64.b64encode(hashlib.sha256(body.encode("utf-8")).digest()).decode() + "'"


new = re.sub(r"script-src [^;]*;", f"script-src {sha('script')};", src, count=1)
new = re.sub(r"style-src [^;]*;", f"style-src {sha('style')};", new, count=1)
with open(path, "w", encoding="utf-8", newline="") as f:
    f.write(new)
print("CSP hashes updated in", path)
