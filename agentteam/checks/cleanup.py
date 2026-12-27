from flow import *
assert __debug__ and T==Q/'t' and Q.name=='checks' and T.resolve()==T
check(D)
for n in pins:verify(T,n)
groups=[int(p) for p in (T/'groups').read_text().splitlines()]
assert groups and all(p>1 and gone(p) for p in groups)
print('recorded invocations',len(groups),'live groups 0')
files={T/'groups'}
dirs={T}
def envdirs(base):
    dirs.update(base/n for n in ['HOME','CODEX_HOME','TMPDIR'])
def kitfiles(root):
    return {root/n for n in verify(T,'offline/SHA256SUMS')}|{root/'SHA256SUMS'}
files.update(kitfiles(kit))
if (T/'refusal').exists():
    ref=T/'refusal'
    envdirs(ref)
    dirs.update([ref/'wide',ref/'already'])
    for f in kitfiles(kit):
        c=ref/'source'/f.relative_to(kit)
        assert c.read_bytes()==f.read_bytes()+(b'\n' if f.name=='RUN.sha256' else b'')
        files.add(c)
projects=0
for name in ['one','two','check','three','invite']:
    if not (T/name).exists():continue
    a=Box(name,False)
    envdirs(a.base)
    b=a.connect()
    projects+=1
    assert all(s['state']=='disconnected' for s in records(b,'local-inbox-seat').values())
    assert all(d['state']=='queued' and not d['attempt'] for d in records(b,'delivery').values())
    files.update(a.root/n for n in verify(T,'offline/RUN.sha256',a.root))
    files.update([a.db,a.v/'controller.lock'])
    if name!='invite':
        files.add(a.root/'.controller/ticket')
        found=set()
        for f in a.root.glob('.controller/*/intent'):
            ix=json.loads(f.read_bytes())
            r=ix['record']
            assert r['projectId']==scope(b)['project_id'] and r['input']['content']==req('N1')['content']
            files.add(f)
            selection=dict(reference=r['reference'],created=r['created'],handle=ix['handle'])
            if intent(a,selection)[1] in records(b,'local-review-material'):
                t=fact(a,selection,b)['task_id']
                found.add(t)
                files.add(a.v/(t+'.txt'))
        assert found==set(records(b,'task'))
    print(name,'schema2 offline disabled noAccess disconnected RUN30',brief(b))
for path in list(files|dirs):
    assert path==T or T in path.parents
    dirs.update(parent for parent in path.parents if parent==T or T in parent.parents)
tree=snapshot(T)
assert set(tree)==files|dirs,('unexpected',len(set(tree)-files-dirs),'missing',len((files|dirs)-set(tree)))
for p in tree:
    s=p.lstat()
    assert s.st_uid==os.getuid() and (stat.S_ISDIR(s.st_mode) if p in dirs else stat.S_ISREG(s.st_mode) and s.st_nlink==1)
assert not any(T.rglob('.pool-*')) and not any(T.rglob('.instance-*'))
print('ownership exact, private databases',projects,'pool=0 instance=0 links=0 unexpected=0')
assert snapshot(T)==tree
if sys.argv[1:]==['--clean']:
    for p in files:
        assert p.lstat().st_ino==tree[p][1]
        p.unlink()
    for p in sorted(dirs,key=lambda p:len(p.parts),reverse=True):
        assert p.lstat().st_ino==tree[p][1]
        p.rmdir()
    assert not os.path.lexists(T) and all(gone(p) for p in groups)
    print('removed t including all copies, fixtures, environments, workspaces and group ledger; live groups=0; t absent')
    check(D)
