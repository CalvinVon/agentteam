"""Reuse the three fresh CLI installations from flow and conflict. No parent database."""
from cases import *
from copy import deepcopy

kind='local-inbox-seat'
denied='reconciliation_required'
fields=('sessionId','threadId','connectionId')

def exercise(name,box,g,refs):
    a,b,xs=load(name)
    rows=records(b,kind)
    p=scope(b)
    ids=[p['project_id']+':'+m['address'] for m in p['members'][2:]]
    assert set(ids)==set(rows) and gen(b)==g
    native=[]
    for key,m in zip(ids,p['members'][2:]):
        s=rows[key]
        assert s['id']==key and s['member']==m and s['state']=='disconnected'
        chain=s['history']+[s['native']]
        assert [r['controllerGeneration'] for r in chain]==list(range(1,g+1))
        assert all(r['address']==m['address'] and r['controlEpoch']==0 for r in chain)
        native.extend(chain)
    assert all(len(set(r[k] for r in native))==len(native) for k in fields)
    equal=sum(r['threadId']==r['sessionId'] for r in native)
    log(box+'-native',g=g,disconnected=len(rows),historyEach=g-1,refs=len(native),equalInSeat=equal)
    expect={r:saved if r in ('N4','N5') else submitted(fact(a,xs[r],b)) for r in refs}
    def healthy(label,keys):
        for r in keys:a.status(box+'-'+label+'-'+r,xs[r],expect[r])
    healthy('original',refs)
    def fault(label,stmts,keys=refs[:2]):
        with change(a,stmts):
            after=dbread(a.db)
            assert all(after[k]==b[k] for k in ('events','operations'))
            assert [r for r in b['records'] if r[0]!=kind]==[r for r in after['records'] if r[0]!=kind]
            for r in keys:a.status(box+'-'+label+'-'+r,xs[r],denied)
        assert dbread(a.db)==b
        healthy('restored-'+label,keys)
    left,right=ids[:2]
    u,v=rows[left],rows[right]
    if box=='triple':
        # Neither of the two conflicting neighbours owns the selected orders.
        for k in fields:
            n=dict(v['native'],**{k:rows[ids[2]]['native'][k]})
            fault('others-'+k,[edit(kind,right,dict(v,native=n))])
        return
    for keys in ([(k,) for k in fields] if g==1 else [('sessionId',),('threadId',),('threadId','sessionId','connectionId')]):
        target=deepcopy(u)
        target['native'].update({k:v['native'][k] for k in keys})
        assert {k for k in target['native'] if u['native'][k]!=target['native'][k]}==set(keys)
        label=('only-' if g==1 else 'shared-')+'-'.join(keys)
        fault(label,[edit(kind,left,target)],refs)
    if box!='series':return
    for k in fields:
        for label,dst,src in [('current-old',-1,0),('old-current',0,-1),('old-old',0,1)]:
            row=deepcopy(v)
            (row['history']+[row['native']])[dst][k]=(u['history']+[u['native']])[src][k]
            fault(label+'-'+k,[edit(kind,right,row)])
        row=deepcopy(v)
        row['history'][1][k]=row['history'][0][k]
        fault('self-old-'+k,[edit(kind,right,row)])
    for label,delta in [
        ('whole-row',u),('wrong-member',dict(member=u['member'])),('wrong-id',dict(id=left)),
        ('wrong-address',dict(native=dict(v['native'],address=u['native']['address']))),
        ('wrong-generation',dict(native=dict(v['native'],controllerGeneration=g-1))),
        ('connected',dict(state='connected')),('revoked',dict(state='revoked')),
        ('history-gap',dict(history=v['history'][1:])),
        ('history-wrong-seat',dict(history=u['history'])),
        ('history-order',dict(history=v['history'][::-1]))]:
        fault(label,[edit(kind,right,{**v,**delta})])
    for k,value in [('address','qaA'),('controlEpoch',1),('controllerGeneration',3),('generation',None),('connectionId',None)]:
        row=deepcopy(v)
        row['history'][0][k]=value
        fault('history-'+k,[edit(kind,right,row)])
    fault('missing',[delete(kind,right)])
    fault('masked',[delete(kind,right),add(kind,'extra',u)])
    fault('extra',[add(kind,'extra',v)])
    fault('row-key',[('update records set id=? where kind=? and id=?','extra',kind,right)])
    fault('swapped',[edit(kind,right,u),edit(kind,left,v)])
    for r in refs[:2]:
        a.status('invalid-utf8-'+r,b'\xff'+encode(xs[r]),'invalid_request',raw=True)
    # Neighbour file identity matters globally, bytes only on the selected order.
    path=a.v/(expect['N3']['task_id']+'.txt')
    park=a.base/'hold'
    path.rename(park)
    try:
        path.write_bytes(park.read_bytes())
        assert path.stat().st_ino!=park.stat().st_ino
        for r in refs[:2]:a.status('other-inode-'+r,xs[r],denied)
    finally:park.rename(path)
    data=path.read_bytes()
    try:
        path.write_bytes(b'Z'+data[1:])
        healthy('other-bytes',refs[:2])
        a.status('selected-bytes',xs['N3'],denied)
    finally:path.write_bytes(data)
    healthy('final',refs)

both=['N1','N4']
exercise('two','single',1,both)
exercise('one','series',5,both+['N3','N5'])
exercise('check','mirror',2,both)
a=Box('three')
assert a.call('init',dict(parent='leadX',author='authorX',reviewers=['qaA','qaB','qaC']))=={'initialized':True}
assert gen(a.connect())==0
xs=[a.call('save',req(r)) for r in both]
a.status('triple-zero',xs[1],saved)
pair=a.call('submit',xs[0])
assert pair==fact(a,xs[0],a.connect())
exercise('three','triple',1,both)
