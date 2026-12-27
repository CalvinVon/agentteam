from cases import *
def mixed():
    a,b,xs=load('one')
    x,y,s=xs['N1'],xs['N2'],xs['N4']
    t,d=fact(a,x,b).values()
    key=intent(a,x)[1]
    other=intent(a,y)[1]
    pending=intent(a,s)[1]
    project=scope(b)['project_id']
    mat='local-review-material'
    did=fact(a,y,b)['delivery_id']
    # Preserve number of rows while making a duplicate delivery and an orphan.
    with change(a,[edit('delivery',did,records(b,'delivery')[d])]):
        a.status('orphan-and-duplicate',s)
        a.status('orphan-selected',y)
    # A single unmatched event body links the pending key to another row.
    with change(a,[("update events set body=replace(body,?,?) where id=?",other+':deliver',pending+':deliver',other+':deliver')]):
        assert any(json.loads(body)['event_id']==pending+':deliver' for _,i,body in dbread(a.db)['events'])
        a.status('pending-key-in-body',s)
    # Keep a real original event body under its same-text neighbour's SQL id.
    f=a.v/(t+'.txt')
    parked=a.base/'hold'
    f.rename(parked)
    try:
        cut=[delete(mat,key),delete('task',t),delete('delivery',d),delete('reservation',project+':'+t),
            ('delete from operations where id like ?',key+':%'),('delete from events where id in (?,?)',key+':create',key+':claim')]
        with change(a,cut):a.status('real-event-alone-valid-key',x)
        with change(a,cut+[('delete from events where id=?',other+':deliver'),('update events set id=? where id=?',other+':deliver',key+':deliver')]):
            partial=dbread(a.db)
            [(idx,body)]=[(i,v) for _,i,v in partial['events'] if json.loads(v)['event_id']==key+':deliver']
            assert idx==other+':deliver' and json.loads(body)['task_id']==t and json.loads(body)['kind']=='deliver'
            assert body==next(v for _,i,v in b['events'] if i==key+':deliver')
            log('preserved-original',originalEventBodyIdentical=True,originalTaskMatch=True,sqlKeyMatchesBody=False,
                originalPairTag=tag(factpair(b,t))[:16],eventBodyTag=tag(body)[:16])
            a.status('real-event-wrong-key',x)
            a.status('real-event-wrong-key-again',x)
            a.status('other-with-broken-event',y)
    finally:parked.rename(f)
    a.status('mixed-restored',x,submitted(fact(a,x,b)))
    # A missing mandatory part of the receiver's persistent seat.
    sid=project+':qaA'
    seat='local-inbox-seat'
    for field in ['threadId','sessionId']:
        row=json.loads(encode(records(b,seat)[sid]))
        del row['native'][field]
        with change(a,[edit(seat,sid,row)]):
            a.status('seat-without-'+field,x)
    a.status('seats-restored',x,submitted(fact(a,x,b)))
def factpair(b,t):
    return ids(next(v for v in records(b,'delivery').values() if v['task_id']==t))
def hot():
    a,b,xs=load('one')
    before=a.db.read_bytes()
    j=Path(str(a.db)+'-journal')
    assert not j.exists()
    # No SQL reader touches this DB after the writer dies.
    program="""import os,sys,sqlite3
c=sqlite3.connect(sys.argv[1])
assert c.execute('pragma journal_mode').fetchone()==('delete',)
c.executescript('pragma synchronous=FULL;pragma cache_size=3;pragma cache_spill=ON;begin immediate;update operations set result=zeroblob(98304);update events set body=zeroblob(65536);')
os._exit(47)
"""
    rc,o,e,_=run([py,'-ISB','-c',program,a.db],a.root,a.env)
    assert rc==47 and not o and not e
    original=j.read_bytes()
    assert original[:8].hex()=='d9d505f920a163d7' and len(original)>512 and a.db.read_bytes()!=before
    log('spill',exit=rc,header=original[:8].hex(),size=len(original),dbPrior=hashlib.sha256(before).hexdigest()[:16],dbSpilled=sha(a.db)[:16],journal=sha(j)[:16])
    a.status('hot-submitted',xs['N1'],'reconciliation_required')
    a.status('hot-pending',xs['N4'],'reconciliation_required')
    assert original==j.read_bytes()
    log('hot-after',dbSpilled=sha(a.db)[:16],journal=sha(j)[:16])
    j.unlink()
    a.db.write_bytes(before)
    a.status('hot-restored',xs['N1'],submitted(fact(a,xs['N1'],b)))
if __name__=='__main__':
    mixed()
    hot()
