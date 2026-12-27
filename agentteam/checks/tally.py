"""Check all query outcomes, including the exact old errors and their controls."""
from lock import *
import json,re
from collections import Counter
assert __debug__
logs=D/'evidence'
allrows=[]
for name,n in [('flow',18),('cases',114),('mixed',14),('conflict',12),('seats',210)]:
    rows=list(map(json.loads,(logs/(name+'.log')).read_text().splitlines()))
    queries=[r for r in rows if 'match' in r]
    print(name,'status',len(queries),'met',sum(r['match'] for r in queries),'deviations',[r['case'] for r in queries if not r['match']])
    assert len(queries)==n and all(r['match'] for r in queries)
    allrows.extend(queries)
    if name=='mixed':
        by={r['case']:r for r in rows}
        spill,after=by['spill'],by['hot-after']
        assert spill['exit']==47 and spill['header']=='d9d505f920a163d7' and spill['size']>512
        assert spill['dbPrior']!=spill['dbSpilled']==after['dbSpilled'] and spill['journal']==after['journal']
    if name=='seats':
        facts=[r for r in rows if 'equalInSeat' in r]
        assert len(facts)==4 and sum(r['equalInSeat'] for r in facts)>0
        print('observed thread=session',sum(r['equalInSeat'] for r in facts),'of',sum(r['refs'] for r in facts))
        print('seat restores',sum('-restored-' in r['case'] for r in queries))
by={r['case']:r for r in allrows}
def refused(key):
    assert by[key]['rc']==1 and by[key]['got']=='reconciliation_required',key
old=['orphan-and-duplicate','pending-key-in-body','real-event-wrong-key','real-event-wrong-key-again',
     'seat-without-threadId','seat-without-sessionId','one-field-saved','one-field-submitted']
for k in old:refused(k)
print('#64 rc=1 reconciliation_required',len(old))
for box in ['single','series','mirror']:
    trials=['only-sessionId','only-threadId','only-connectionId'] if box=='single' else [
            'shared-sessionId','shared-threadId','shared-threadId-sessionId-connectionId']
    refs=['N1','N4','N3','N5'] if box=='series' else ['N1','N4']
    for label in trials:
        for ref in refs:
            refused('-'.join([box,label,ref]))
            restored=by['-'.join([box,'restored',label,ref])]
            assert restored['got']==('submitted' if ref in ['N1','N3'] else 'saved_only')
            assert restored['db']==by[box+'-original-'+ref]['db']
    print('#66',box,'refused and restored',len(refs)*len(trials))
for k in ['utf8','invalid-utf8-N1','invalid-utf8-N4']:
    assert by[k]['rc']==1 and by[k]['got']=='invalid_request'
assert all(r['vnode']==r['diff']==0 and not r['fork'] for r in allrows)
print('observations',len(allrows),'unchanged noFork noVnode',len(allrows),'sidecarRaw',sum('hotOrSidecar' in r for r in allrows))
print('returns',dict(sorted(Counter(r['got'] for r in allrows).items())))
for f in logs.glob('*.log'):
    assert not re.search(rb'/Users/|m35_|\.private-|logical-|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|Private_item_|Goal_marker_|Criterion_|"(?:ticket|handle|operation_id|grant_id|content|project_id|key|recipient|threadId|sessionId|connectionId)"\s*:',f.read_bytes()),f.name
print('logs sensitive markers absent')
