from cases import *
a=Box('check')
xs=create(a,[('N1','qaA'),('N2','qaA'),('N4','qaA')])
x,y,s=xs.values()
pair=submit(a,x,1,True)
other=submit(a,y,2,True)
b=dbread(a.db)
k1,k2,k4=[intent(a,o)[1]+':deliver' for o in (x,y,s)]
assert pair!=other
a.status('clean-first',x,submitted(pair))
a.status('clean-third',s,saved)
for label,key,selection in [('saved',k4,s),('submitted',k1,x)]:
    with change(a,[("update events set body=replace(body,?,?) where id=?",k2,key,k2)]):
        after=dbread(a.db)
        assert after['operations']==b['operations'] and after['records']==b['records']
        assert sum(u!=v for u,v in zip(b['events'],after['events']))==1
        matching=[json.loads(v) for _,i,v in after['events'] if json.loads(v)['event_id']==key]
        assert len(matching)==(1 if label=='saved' else 2)
        assert len(set(v['task_id'] for v in matching))==len(matching)
        log(label+'-facts',changedEventRows=1,matchingDeliverBodies=len(matching),distinctTasks=len(matching),
            primaryKeyMatches=sum(i==key for _,i,v in after['events']),operationsAndRecordsUnchanged=True)
        result=a.status('one-field-'+label,selection)
        if 'task_id' in result:assert result==submitted(pair)
        a.status('bad-neighbour-'+label,y)
    assert dbread(a.db)==b
a.status('restore-first',x,submitted(pair))
a.status('restore-second',y,submitted(other))
a.status('restore-third',s,saved)
