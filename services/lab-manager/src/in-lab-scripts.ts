/** Python programs the manager runs inside a lab, as the lab user. */

/** Stops every process except init, the keep-alive process, and itself. */
export const REAP_SCRIPT = [
  "import json,os,signal,sys",
  "keep={1,int(sys.argv[1]),os.getpid(),os.getppid()}",
  "killed=[]",
  "for d in os.listdir('/proc'):",
  " if not d.isdigit() or int(d) in keep: continue",
  " try:",
  "  cmd=open('/proc/%s/cmdline'%d,'rb').read().replace(b'\\0',b' ').decode('utf-8','replace').strip()",
  "  os.kill(int(d),signal.SIGKILL)",
  "  killed.append(cmd[:160] or '['+d+']')",
  " except OSError: pass",
  "print(json.dumps(killed))",
].join("\n");

/** Bounded list, read, and search confined to the lab working directory. */
export const INSPECT_SCRIPT = [
  "import json,os,re,sys",
  "q=json.loads(sys.argv[1]); root=os.path.realpath(q['root'])",
  "p=os.path.realpath(os.path.join(root,q['path']))",
  "if p!=root and not p.startswith(root+os.sep): print(json.dumps({'error':'path is outside the workspace'})); sys.exit(0)",
  "def rel(x): return os.path.relpath(x,root)",
  "op=q['op']",
  "if op=='list':",
  " out=[]; depth=min(int(q.get('depth') or 2),6)",
  " if os.path.isfile(p): out.append({'path':rel(p),'bytes':os.path.getsize(p)})",
  " for base,dirs,files in os.walk(p):",
  "  lvl=base[len(p):].count(os.sep)",
  "  dirs[:]=sorted(d for d in dirs if d not in ('.git','__pycache__','.venv'))[:200]",
  "  if lvl>=depth: dirs[:]=[]",
  "  for f in sorted(files)[:500]:",
  "   fp=os.path.join(base,f)",
  "   try: out.append({'path':rel(fp),'bytes':os.lstat(fp).st_size,'link':os.path.islink(fp)})",
  "   except OSError: pass",
  "  if len(out)>2000: break",
  " print(json.dumps({'entries':out[:2000],'truncated':len(out)>2000}))",
  "elif op=='read':",
  " if not os.path.isfile(p): print(json.dumps({'error':'not a regular file'})); sys.exit(0)",
  " off=max(0,int(q.get('offset') or 0)); n=min(int(q.get('maxBytes') or 20000),60000); size=os.path.getsize(p)",
  " with open(p,'rb') as fh: fh.seek(off); data=fh.read(n)",
  " print(json.dumps({'path':rel(p),'bytes':size,'offset':off,'content':data.decode('utf-8','replace'),'truncated':off+len(data)<size}))",
  "elif op=='search':",
  " rx=re.compile(q['pattern'][:200]); hits=[]; limit=min(int(q.get('maxMatches') or 100),300)",
  " tree=[(os.path.dirname(p),[],[os.path.basename(p)])] if os.path.isfile(p) else os.walk(p)",
  " for base,dirs,files in tree:",
  "  dirs[:]=[d for d in dirs if d not in ('.git','__pycache__','.venv','site-packages')]",
  "  for f in files:",
  "   fp=os.path.join(base,f)",
  "   try:",
  "    if os.path.islink(fp) or os.path.getsize(fp)>2000000: continue",
  "    with open(fp,'r',encoding='utf-8',errors='replace') as fh:",
  "     for i,line in enumerate(fh,1):",
  "      if rx.search(line): hits.append({'path':rel(fp),'line':i,'text':line.rstrip()[:300]})",
  "      if len(hits)>=limit: break",
  "   except OSError: pass",
  "   if len(hits)>=limit: break",
  "  if len(hits)>=limit: break",
  " print(json.dumps({'matches':hits,'truncated':len(hits)>=limit}))",
].join("\n");

/** Makes the writable mounts traversable and removable by the host; never follows symlinks. */
export const NORMALIZE_WRITABLE_DIRS_PY = String.raw`
# DEJAML_CLEANUP_NORMALIZE
import os,sys
for base in sys.argv[1:]:
    if not os.path.isdir(base) or os.path.islink(base):
        continue
    os.chmod(base, 0o777)
    for current, directories, _files in os.walk(base, topdown=True, followlinks=False):
        for name in directories:
            path = os.path.join(current, name)
            if not os.path.islink(path):
                os.chmod(path, 0o777)
`;
