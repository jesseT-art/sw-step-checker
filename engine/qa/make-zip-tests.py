from pathlib import Path
from zipfile import ZipFile
import json,base64,gzip
here=Path('engine/qa')
source=json.loads((here/'fixtures.json').read_text())
for case in ['sw-only','both']:
    with ZipFile(here/(case+'.zip'),'w') as z:
        z.writestr('交付/损坏件.SLDPRT',b'not a readable CAD model')
        if case=='both':
            z.writestr('参考/总装.step',gzip.decompress(base64.b64decode(source['nested-voids.step']['gzipBase64'])))
