from pathlib import Path
import base64,gzip,json,hashlib
d=Path(__file__).parent
p=Path('index.html')
data=p.read_bytes()
patch=json.loads(gzip.decompress(base64.b64decode((d/'changes.b64').read_text())))
assert hashlib.sha256(data).hexdigest()==patch['base']
lines=data.splitlines(keepends=True)
for a,b,content in reversed(patch['edits']):
    lines[a:b]=[content.encode()]
output=b''.join(lines)
assert hashlib.sha256(output).hexdigest()==patch['result']
p.write_bytes(output)
