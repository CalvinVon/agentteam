from flow import *
from contextlib import contextmanager
def load(name):
    a=Box(name,False)
    b=a.connect()
    xs={x['reference']:x for x in a.call('list')['selections']}
    return a,b,xs
@contextmanager
def change(a,stmts):
    before=a.db.read_bytes()
    with closing(sqlite3.connect(a.db)) as c:
        for sql,*args in stmts:
            assert c.execute(sql,args).rowcount>0,sql
        c.commit()
    try:yield
    finally:a.db.write_bytes(before)
def edit(k,i,obj):return ('update records set body=? where kind=? and id=?',encode(obj).decode(),k,i)
def delete(k,i):return ('delete from records where kind=? and id=?',k,i)
def add(k,i,obj):return ('insert into records values(?,?,?)',k,i,encode(obj).decode())
def inputs(a,xs,want):
    x=xs['N1']
    for k in x:
        a.status('missing-'+k,{i:v for i,v in x.items() if i!=k})
        a.status('splice-'+k,{**x,k:xs['N2'][k]})
        a.status('type-'+k,{**x,k:[x[k]]})
        for esc in [False,True]:
            key=('"\\u%04x%s"'%(ord(k[0]),k[1:])) if esc else '"'+k+'"'
            a.status(('escape-' if esc else 'duplicate-')+k,b'{'+key.encode()+b':null,'+encode(x)[1:],raw=True)
    for k in ['operation_id','recipient','task_id','input','project','executable']:
        a.status('extra-'+k,{**x,k:'Private_item_重复'})
    for k,v in [('none',b''),('arr',encode([x])),('utf8',b'\xff'+encode(x)),('multi',encode(x)+b'\n'+encode(x)),('null',b'null'),('path',encode(dict(x,reference='../N1'))),('clock',encode(dict(x,created=x['created']+' '))),('case',encode(dict(x,handle=x['handle'].upper())))]:
        a.status(k,v,raw=True)
    a.status('argv',x,extra=['retry'])
    a.status('valid-escaped-order',encode(dict(reversed(list(x.items())))).replace(b'handle',b'h\\u0061ndle'),want,raw=True)
def physical(a,x,s,want):
    with (a.v/'controller.lock').open('rb') as f:
        fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
        a.status('busy-queued',x,'controller_busy')
        a.status('busy-saved',s,'controller_busy')
    for suffix in ['-wal','-shm','-journal','-journal-old']:
        f=Path(str(a.db)+suffix)
        with f.open('xb') as out:out.write(b'synthetic')
        a.status('side'+suffix,x)
        a.status('side-saved'+suffix,s)
        f.unlink()
    f=Path(str(a.db)+'-journal')
    f.symlink_to('missing-target')
    a.status('dangling-journal',x)
    f.unlink()
    art=a.v/(want['task_id']+'.txt')
    for label,f in [('material',art),('database',a.db)]:
        old=a.base/'original'
        f.rename(old)
        f.write_bytes(old.read_bytes())
        assert sha(f)==sha(old) and f.stat().st_ino!=old.stat().st_ino
        a.status('same-bytes-new-'+label,x)
        f.unlink()
        old.rename(f)
    data=art.read_bytes()
    art.write_bytes(b'Z'+data[1:])
    a.status('different-bytes-same-inode',x)
    art.write_bytes(data)
    hard=a.base/'hard'
    os.link(art,hard)
    a.status('extra-material-link',x)
    hard.unlink()
    for label,f in [('ticket',a.root/'.controller/ticket'),('intent',next(i for i in a.root.glob('.controller/*/intent') if json.loads(i.read_bytes())['handle']==x['handle']))]:
        data=f.read_bytes()
        f.write_bytes(data+b' ')
        a.status(label+'-noncanonical',x)
        f.write_bytes(data)
    a.status('physical-restored',x,want)
def damage(a,b,x,s,want):
    t,d=want['task_id'],want['delivery_id']
    p=scope(b)
    sid=p['project_id']+':qaA'
    key=intent(a,x)[1]
    mat='local-review-material'
    seat='local-inbox-seat'
    def reject(label,*stmts,both=False):
        with change(a,stmts):
            a.status(label,x)
            if both:a.status(label+'-pending',s)
    for kind,i in [(mat,key),('task',t),('delivery',d),('reservation',p['project_id']+':'+t),(seat,sid)]:
        reject('absent-'+kind,delete(kind,i),both=True)
    for step in ['create','claim','deliver']:
        for table in ['events','operations']:
            reject('missing-'+table+'-'+step,('delete from '+table+' where id=?',key+':'+step),both=True)
    for state in ['offered','connected','revoked']:
        reject('seat-'+state,edit(seat,sid,dict(records(b,seat)[sid],state=state)),both=True)
    for label,k,i,delta in [
      ('seat-old',seat,sid,dict(native=dict(records(b,seat)[sid]['native'],controllerGeneration=1))),
      ('review-denied','task',t,dict(constraints=[dict(active=True,denied_actions=['review'])])),
      ('other-reviewer','task',t,dict(reviewer='qaB')),('bad-state','task',t,dict(state='done')),
      ('paused','project',p['project_id'],dict(paused=True)),('hold','project',p['project_id'],dict(member_holds=[dict(member=p['members'][2])])),
      ('attempt','delivery',d,dict(attempt=1)),('held','delivery',d,dict(state='held')),('claimed','delivery',d,dict(state='claimed')),
      ('redirect','delivery',d,dict(recipient=p['members'][3])),('fulfillment','delivery',d,dict(fulfillment=True)),
      ('bad-proof',mat,key,dict(proof='0'*64)),('stamp',mat,key,dict(stamp='changed'))]:
        reject(label,edit(k,i,dict(records(b,k)[i],**delta)),both=label in ['seat-old','paused','hold'])
    reject('live-native',add('native',sid,dict(connected=True,member=p['members'][2])),both=True)
    reject('unsettled-rpc',add('rpc-receipt','temporary',dict(task_id=t,state='unknown')))
    reject('duplicate-delivery',add('delivery','extra',records(b,'delivery')[d]))
    reject('duplicate-event',('insert into events(id,body) select ?,body from events where id=?','extra',key+':deliver'))
    reject('event-edited',('update events set body=body||? where id=?',' ',key+':deliver'))
    reject('receipt-edited',('update operations set fingerprint=? where id=?','other',key+':claim'))
    reject('receipt-noncanonical',('update operations set result=result||? where id=?',' ',key+':deliver'))
    k2=next(i for i in records(b,mat) if i!=key)
    reject('swapped-material',edit(mat,key,records(b,mat)[k2]),edit(mat,k2,records(b,mat)[key]))
    for phase,m in [('fingerprint',{'fingerprint':'a'*64}),('registered',{k:v for k,v in records(b,mat)[key].items() if k!='proof'})]:
        with change(a,[add(mat,intent(a,s)[1],m)]):a.status('residue-'+phase,s)
    a.status('damage-restored',x,want)
def remnants(a,b,x):
    key=intent(a,x)[1]
    f=a.v/(fact(a,x,b)['task_id']+'.txt')
    hide=a.base/'parked'
    f.rename(hide)
    for keep in ['operations','events','task','reservation','delivery','local-review-material','file','reg-precommit']:
        stmts=[]
        for tbl in ['operations','events']:
            if keep!=tbl:stmts.append(("delete from "+tbl+" where id!='init'",))
        for k in ['task','reservation','delivery','local-review-material']:
            if k==keep:continue
            if keep=='reg-precommit' and k=='local-review-material':
                stmts.append(edit(k,key,dict(fingerprint=records(b,k)[key]['fingerprint'])))
            else:stmts.append(('delete from records where kind=?',k))
        if keep=='file':hide.rename(f)
        with change(a,stmts):a.status('only-'+keep,x)
        if keep=='file':f.rename(hide)
    hide.rename(f)
    a.status('remnants-restored',x,submitted(fact(a,x,b)))
if __name__=='__main__':
    a,b,xs=load('one')
    x,s=xs['N1'],xs['N4']
    want=submitted(fact(a,x,b))
    inputs(a,xs,want)
    physical(a,x,s,want)
    damage(a,b,x,s,want)
    y,c,ys=load('two')
    remnants(y,c,ys['N1'])
