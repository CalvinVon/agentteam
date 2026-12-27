from cases import *
def invite():
    a=Box('invite')
    rc,o,e,_=run([node,'--no-warnings','--input-type=module','-'],a.root,a.env,(Q/'invite.mjs').read_bytes())
    if rc or e:
        import re
        raise RuntimeError(rc,len(e),re.findall(rb'eval1\]:(\d+)',e))
    b=a.connect()
    assert gen(b)==2 and single(records(b,'local-inbox-seat'))['state']=='disconnected'
    assert len(records(b,'local-read-invitation'))==2 and not records(b,'delivery') and not records(b,'task')
    assert not list(a.root.rglob('.pool-*'))
    log('invite',history=['revoked','superseded'],pendingBeforeTurnover=True,scope='read_my_inbox',grants=0,joined=0,flags='00000',receipts=o.decode().splitlines(),**brief(b))
def install():
    a,b,xs=load('two')
    root=T/'refusal'
    root.mkdir()
    env=emptyenv(root)
    extra=root/'fresh'
    shared=root/'wide'
    shared.mkdir()
    shared.chmod(0o755)
    link=root/'link'
    link.symlink_to(a.root)
    dest=root/'already'
    dest.mkdir()
    copy=root/'source'
    shutil.copytree(kit,copy)
    def refuse(label,target,source=kit):
        before=(snapshot(root),snapshot(a.base),snapshot(kit))
        rc,o,e,_=run([py,'-ISB',source/'install.py',target],root,env)
        assert rc==1 and not o and e.startswith(b'install refused:')
        assert before==(snapshot(root),snapshot(a.base),snapshot(kit))
        log('install-'+label,rc=rc,diff=0)
    for label,path in [('existing',a.root),('empty',dest),('nested',a.root/'new'),('linked',link),('linked-parent',link/'new'),('wide',shared/'new'),('relative','fresh'),('kit',kit/'sub'),('dot',str(root)+'/./fresh')]:
        refuse(label,path)
    (copy/'extra').touch()
    refuse('residue',extra,copy)
    (copy/'extra').unlink()
    f=copy/'RUN.sha256'
    f.write_bytes(f.read_bytes()+b'\n')
    refuse('run-drift',extra,copy)
    link.unlink()
    shared.chmod(0o700)
    assert a.connect()==b
if __name__=='__main__':
    install()
    invite()
