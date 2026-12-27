from lock import *
import json, select, sqlite3, subprocess as sp, stat, time, fcntl
from contextlib import closing
os.umask(0o077)
assert __debug__
node='/usr/local/bin/node'
py='/usr/bin/python3'
cli=[node,'--no-warnings','product/controller.mjs']
kit=T/'offline'
def encode(x):return json.dumps(x,ensure_ascii=False,separators=(',',':')).encode()
def tag(x):return hashlib.sha256(encode(x)).hexdigest()
def snapshot(root):
    out={}
    for f in [root,*root.rglob('*')]:
        s=f.lstat()
        out[f]=(s.st_dev,s.st_ino,s.st_uid,s.st_gid,s.st_mode,s.st_size,s.st_nlink,s.st_mtime_ns,s.st_ctime_ns,s.st_birthtime,
                sha(f) if stat.S_ISREG(s.st_mode) else os.readlink(f) if f.is_symlink() else None)
    return out
def emptyenv(base):
    env={'PATH':'/usr/bin:/bin'}
    for k in ['HOME','CODEX_HOME','TMPDIR']:
        (base/k).mkdir()
        env[k]=str(base/k)
    return env
def gone(pid):
    try:os.killpg(pid,0)
    except ProcessLookupError:return True
    return False
def run(args,cwd,env,data=b'',discard=False,watch=None):
    with closing(select.kqueue()) as k:
        fds=[]
        try:
            register=[]
            for path in watch or ():
                if path.is_symlink():continue
                fd=os.open(path,0x8000 | os.O_NONBLOCK) # Darwin O_EVTONLY
                fds.append(fd)
                register.append(select.kevent(fd,filter=select.KQ_FILTER_VNODE,flags=select.KQ_EV_ADD|select.KQ_EV_CLEAR,
                    fflags=select.KQ_NOTE_WRITE|select.KQ_NOTE_EXTEND|select.KQ_NOTE_ATTRIB|select.KQ_NOTE_LINK|select.KQ_NOTE_RENAME|select.KQ_NOTE_DELETE))
            if register:k.control(register,0,0)
            r,w=os.pipe()
            gate='import os,sys;fd=int(sys.argv[1]);assert os.read(fd,1)==b"G";os.close(fd);os.execv(sys.argv[2],sys.argv[2:])'
            with sp.Popen([py,'-ISB','-c',gate,str(r),*args],env=env,cwd=cwd,stdin=sp.PIPE,stdout=sp.DEVNULL if discard else sp.PIPE,
                          stderr=sp.PIPE,pass_fds=(r,),start_new_session=True) as proc:
                os.close(r)
                try:
                    if watch:k.control([select.kevent(proc.pid,filter=select.KQ_FILTER_PROC,flags=select.KQ_EV_ADD,
                        fflags=select.KQ_NOTE_FORK|select.KQ_NOTE_EXIT|select.KQ_NOTE_EXEC)],0,0)
                    os.write(w,b'G')
                finally:os.close(w)
                out,err=proc.communicate(data)
                for _ in range(40):
                    if gone(proc.pid):break
                    time.sleep(.05)
                assert gone(proc.pid),'process group live'
                with (T/'groups').open('a') as g:print(proc.pid,file=g)
                if watch:
                    events=k.control(None,len(fds)+3,0)
                    fork=any(e.filter==select.KQ_FILTER_PROC and e.fflags & select.KQ_NOTE_FORK for e in events)
                    writes=sum(e.filter==select.KQ_FILTER_VNODE for e in events)
                    assert any(e.filter==select.KQ_FILTER_PROC and e.fflags & select.KQ_NOTE_EXIT for e in events)
                    return proc.returncode,out,err,(fork,writes)
                return proc.returncode,out,err,None
        finally:
            for fd in fds:os.close(fd)
def dbread(path):
    with closing(sqlite3.connect(path.as_uri()+'?immutable=1&mode=ro',uri=True)) as c:
        assert c.execute('pragma user_version').fetchone()==(2,)
        return {tbl:c.execute('select * from '+tbl+' order by rowid').fetchall() for tbl in ['records','events','operations']}
def records(b,kind):return {i:json.loads(s) for k,i,s in b['records'] if k==kind}
def single(rows):
    x,=rows.values()
    return x
def scope(b):
    p=single(records(b,'project'))
    assert p['mode']=='offline' and p['enabled'] is False and 'file_access' not in p and p['control_epoch']==0
    return p
def gen(b):return single(records(b,'local-inbox-controller'))['generation']
def brief(b):
    return dict(g=gen(b),seats=len(records(b,'local-inbox-seat')),tasks=len(records(b,'task')),deliveries=len(records(b,'delivery')),
                materials=len(records(b,'local-review-material')),ops=len(b['operations']),events=len(b['events']))
def log(label,**facts):print(json.dumps(dict(case=label,**facts),separators=(',',':')),flush=True)
class Box:
    def __init__(self,name,new=True):
        self.base=T/name
        self.root=self.base/'私有 work'
        if new:
            self.base.mkdir()
            self.env=emptyenv(self.base)
            rc,o,e,_=run([py,'-ISB',kit/'install.py',self.root],self.base,self.env)
            assert rc==0 and not e and o.startswith(b'installed 30'),(rc,e[:70])
            files=verify(T,'offline/RUN.sha256',self.root)
            verify(T,'offline/product/runtime.sha256',self.root/'product')
            assert {str(f.relative_to(self.root)) for f in self.root.rglob('*') if f.is_file()}==files
            for f in [self.root,*self.root.rglob('*')]:
                assert not f.is_symlink() and f.stat().st_uid==os.getuid() and stat.S_IMODE(f.stat().st_mode)==(0o700 if f.is_dir() else 0o600)
            assert all(not list((self.base/k).iterdir()) for k in ['HOME','CODEX_HOME','TMPDIR'])
            log(name,installed=30,runtime=28,emptyEnv=True)
        else:self.env={k:str(self.base/k) for k in ['HOME','CODEX_HOME','TMPDIR']}
        self.env['PATH']='/usr/bin:/bin'
    def call(self,command,x=None,lost=False,deny=False):
        rc,o,e,_=run(cli+[command],self.root,self.env,encode(x) if x is not None else b'',lost)
        assert rc==int(deny) and not e,(command,rc,len(e),json.loads(o).get('error') if o else None)
        if lost:return
        v=json.loads(o)
        assert (set(v)=={'error'})==deny
        return v
    def connect(self):
        self.db,=self.root.glob('product/.private-*/tasks.sqlite')
        self.v=self.db.parent
        b=dbread(self.db)
        scope(b)
        assert b and len(list(self.root.glob('product/.private-*')))==1
        return b
    def init(self):
        assert self.call('init',dict(parent='leadX',author='authorX',reviewers=['qaA','qaB']))=={'initialized':True}
        b=self.connect()
        assert gen(b)==0 and len(b['events'])==len(b['operations'])==1
        log(self.base.name+'-init',schema=2,offline=True,disabled=True,fileAccess=False,**brief(b))
    def status(self,label,x,want=None,extra=(),raw=False):
        journal=Path(str(self.db)+'-journal').is_file()
        b=None if journal else dbread(self.db)
        before=snapshot(self.base)
        rc,o,e,(fork,writes)=run(cli+['status',*extra],self.root,self.env,x if raw else encode(x),watch=before)
        after=snapshot(self.base)
        diff=sum(before.get(p)!=after.get(p) for p in before.keys()|after.keys())
        assert not e and len(o.splitlines())==1
        result=json.loads(o)
        assert o==encode(result)+b'\n'
        if rc:
            assert rc==1 and set(result)=={'error'} and result['error'] in ['invalid_request','wrong_project','reconciliation_required','intent_unavailable','controller_busy','runtime_version_mismatch']
        else:
            assert result.get('executable') is False
            assert result==saved or result==submitted(ids(result))
        assert b is None or b==dbread(self.db)
        expectation=want if isinstance(want,str) else want['status'] if want else 'refuse'
        ok=(rc==1 and (want is None or want==result['error'])) or (rc==0 and result==want)
        log(label,expected=expectation,got=result.get('error') or result['status'],rc=rc,match=ok,
            paths=len(before),diff=diff,vnode=writes,fork=fork,db=sha(self.db)[:16],**(brief(b) if b else {'hotOrSidecar':True}))
        assert not diff and not fork and not writes
        return result
saved=dict(status='saved_only',executable=False)
def ids(obj):return {k:obj[k] for k in ['task_id','delivery_id']}
def submitted(pair):return dict(status='submitted',task_state='review',delivery_state='queued',executable=False,**pair)
def req(ref,who='qaA'):
    return dict(reference=ref,recipient=who,goal='Goal_marker_独验',acceptance='Criterion_独验',content='Private_item_重复\n🧭')
