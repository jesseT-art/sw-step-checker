"""Create the downloadable open-source geometry reader from a pinned OpenSW checkout."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import sys
src, dest=map(Path, sys.argv[1:])
with ZipFile(dest,'w',ZIP_DEFLATED) as z:
    for p in sorted((src/'src/sldprt').rglob('*.py')):
        z.write(p,p.relative_to(src/'src'))
    for n in ('LICENSE','NOTICE','README.md','pyproject.toml'):
        z.write(src/n,n)
    z.writestr('UPSTREAM.txt','https://github.com/cehaho/OpenSW/tree/45b4bc675c8c0b0f7f803e159bed7c094b1c7f54\n')
