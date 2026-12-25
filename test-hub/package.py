import re,tarfile,sys,io,json,time
from pathlib import Path
# Bundle only application sources. Never collect local runtime data or credentials.
if len(sys.argv)!=2:
    raise SystemExit('Usage: python package.py <new-output.tgz>')
root=Path(__file__).resolve().parents[1]
included=set()
def include(f):
    p=f.resolve().relative_to(root)
    if p==Path('test-hub/build-info.json'):return
    if p in included:return
    if not (root/p).is_file():raise FileNotFoundError(p)
    if p.parts[0] not in {'tools','game-client','test-hub'} or p.suffix not in {'.ps1','.mjs','.py','.json','.html','.css','.js'}:raise RuntimeError(p)
    included.add(p)
    if p.suffix!='.mjs':return
    for path in re.findall(r"""(?:from\s+|import\s*\(\s*|new URL\(\s*)['"](\.{1,2}/[^'"]+\.(?:mjs|json|ps1))['"]""",(root/p).read_text(encoding="utf-8")):
        include(root/p.parent/path)
for f in ['register.ps1','activate.ps1','server.mjs','cli.mjs','submit-plan.mjs','node-policy.mjs','job-policy.mjs','dashboard.js','dashboard.css','dashboard.html','agent-protocol.mjs','gh-runs.mjs']:
    include(root/'test-hub'/f)
include(root/'test-hub'/'vendor'/'socketio-server.mjs')
include(root/'test-hub'/'vendor'/'socketio-client.mjs')
include(root/'test-hub'/'testagent'/'agent.mjs')
include(root/'test-hub'/'testagent'/'run-cloud.mjs')
include(root/'tools'/'agent'/'resources.mjs')
with tarfile.open(Path(sys.argv[1]),'x:gz') as tf:
    for p in sorted(included):tf.add(root/p,arcname=p.as_posix(),recursive=False)
    bi=root/'test-hub'/'build-info.json'
    data=bi.read_bytes() if bi.is_file() else json.dumps({'version':'dev','commit':None,'builtAt':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),'source':'local-package'}).encode('utf-8')
    info=tarfile.TarInfo('test-hub/build-info.json')
    info.size=len(data)
    tf.addfile(info,io.BytesIO(data))
print(len(included)+1,'files')
