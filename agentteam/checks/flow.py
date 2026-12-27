from probe import *
def intent(a,x):
    rows=[json.loads(f.read_bytes()) for f in a.root.glob('.controller/*/intent')]
    [r]=[r['record'] for r in rows if r['handle']==x['handle']]
    assert (r['created'],r['reference'])==(x['created'],x['reference'])
    return r,tag(['local:submission',r['projectId'],r['input']['operation_id']])
def fact(a,x,b):
    p=scope(b)
    r,key=intent(a,x)
    assert r['projectId']==p['project_id']
    events=[json.loads(v) for _,i,v in b['events'] if i.startswith(key+':')]
    assert [e['kind'] for e in events]==['create','claim','deliver']
    [t]=set(e['task_id'] for e in events)
    task=records(b,'task')[t]
    steps={i:json.loads(v) for i,_,v in b['operations'] if i.startswith(key+':')}
    assert all(steps[e['event_id']]['task_id']==t and e['project_id']==p['project_id'] for e in events)
    assert steps[key+':deliver']==task and task['state']=='review' and task['reviewer']==r['recipient']
    ds=[d for d in records(b,'delivery').values() if d['task_id']==t]
    [d]=ds
    assert d['event_id']==key+':deliver' and d['action']=='review' and d['state']=='queued' and d['attempt']==0 and d['run_id'] is None
    assert d['recipient']==next(m for m in p['members'] if m['address']==r['recipient'])
    assert d['delivery_id']==tag([d['event_id'],d['recipient'],'review','v1'])
    m=records(b,'local-review-material')[key]
    assert m['id']==t and len(m['proof'])==64
    f=a.v/(t+'.txt')
    assert f.read_bytes()==r['input']['content'].encode() and sha(f)==task['artifacts'][-1]['sha256']
    assert p['project_id']+':'+t in records(b,'reservation')
    return ids(d)
def seats(a,b,g):
    ss=records(b,'local-inbox-seat')
    assert len(ss)==2 and gen(b)==g
    assert all(s['state']=='disconnected' and s['native']['controllerGeneration']==g and len(s['history'])==g-1 for s in ss.values())
    assert not any(a.root.rglob('.pool-*')) and not any(a.root.rglob('.instance-*'))
    assert not records(b,'native') and not records(b,'rpc-receipt')
def create(a,refs):
    a.init()
    xs={}
    for ref,who in refs:
        x=a.call('save',req(ref,who))
        assert set(x)=={'reference','created','handle'} and x['reference']==ref
        xs[ref]=x
    assert a.call('save',req('N1'),deny=True)=={'error':'reference_occupied'}
    assert a.call('list')==dict(selections=list(xs.values()),unavailable=0)
    for ref,x in xs.items():
        assert a.call('recover',x)==x
        a.status(a.base.name+'-saved-'+ref,x,saved)
    return xs
def submit(a,x,idx,lost):
    before=dbread(a.db)
    rc,o,e,(fork,writes)=run(cli+['submit'],a.root,a.env,encode(x),lost,snapshot(a.base))
    assert rc==0 and not e and fork and writes and (not lost or o is None),(rc,len(e),fork,writes)
    b=dbread(a.db)
    seats(a,b,gen(before)+1)
    pair=fact(a,x,b)
    if not lost:
        assert json.loads(o)==pair
        for table in ['events','operations']:assert b[table]==before[table]
        for k in ['project','task','delivery','reservation','local-review-material']:assert records(b,k)==records(before,k)
    assert len(records(b,'task'))==len(records(b,'delivery'))==idx and len(b['events'])==len(b['operations'])==1+3*idx
    log(a.base.name+'-'+x['reference']+('-discard' if lost else '-retry'),pairTag=tag(pair)[:16],vnode=writes,fork=fork,attempts=0,disconnected=2,**brief(b))
    return pair
def flow():
    a=Box('one')
    xs=create(a,[('N1','qaA'),('N2','qaA'),('N3','qaB'),('N4','qaA'),('N5','qaB')])
    y=Box('two')
    ys=create(y,[('N1','qaA'),('N4','qaA')])
    first=xs['N1']
    pair=submit(a,first,1,True)
    selected=next(o for o in a.call('list')['selections'] if o['reference']=='N1')
    assert a.call('recover',selected)==first
    found=a.status('lost-readback',selected,submitted(pair))
    assert ids(found)==pair
    a.status('same-text-unsent',xs['N2'],saved)
    a.status('same-other-unsent',xs['N3'],saved)
    assert submit(a,first,1,False)==pair
    pairs={'N1':pair}
    for idx,ref in enumerate(['N3','N2'],2):
        pairs[ref]=submit(a,xs[ref],idx,True)
    other=submit(y,ys['N1'],1,True)
    assert len(set(tag(i) for i in [*pairs.values(),other]))==4
    for ref in ['N2','N1','N3']:
        a.status('exact-'+ref,xs[ref],submitted(pairs[ref]))
    a.status('still-saved',xs['N4'],saved)
    y.status('cross-valid',ys['N1'],submitted(other))
    a.status('foreign-in-one',ys['N1'])
    y.status('foreign-in-two',first)
    assert submit(a,first,3,False)==pair
    a.status('retry-readback',first,submitted(pair))
    log('distinct-four',pairTags=[tag(p)[:16] for p in [pair,pairs['N2'],pairs['N3'],other]],sameRetry=True)
if __name__=='__main__':flow()
