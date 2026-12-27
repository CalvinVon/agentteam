import assert from 'node:assert/strict'
import { createProject,createRuntime } from './product/runtime.mjs'
const project=createProject({parent:'pTest',author:'devTest',reviewers:['reviewerTest'],existingClaudeReviewers:['reservedOne','reservedTwo']})
for (const expectedGeneration of [0,1]) {
  const rt=await createRuntime({project,expectedGeneration})
  try {
    assert.deepEqual(rt.sessions.map(s=>s.address),['reviewerTest'])
    const [one,two]=rt.existingSeats
    const check=async (seat,states)=>{
      const r=await rt.invitationStatus(seat)
      assert.deepEqual(r.history.map(h=>h.state),states)
      assert.ok(r.history.every(h=>h.scope==='read_my_inbox'))
      for (const f of ['joined','connected','granted','native_verified','accepted']) assert.equal(r[f],false)
    }
    await check(two,[])
    if(!expectedGeneration) {
      await check(one,[])
      const issue=()=>rt.inviteReadOnly(one,'request_one',60000)
      const item=await issue()
      assert.deepEqual(await issue(),item)
      await check(one,['pending_pairing'])
      await assert.rejects(rt.inviteReadOnly(two,'request_one',60000),{code:'operation_conflict'})
      await assert.rejects(rt.inviteReadOnly(one,'request_two',60000),{code:'invitation_pending'})
      await assert.rejects(rt.invitationStatus({...one}),{code:'identity_mismatch'})
      assert.equal((await rt.revokeInvitation(one,item.invitation_id)).state,'revoked')
      await check(one,['revoked'])
      await rt.inviteReadOnly(one,'request_three',60000)
      await check(one,['revoked','pending_pairing'])
    } else {
      await check(one,['revoked','superseded'])
      assert.equal((await rt.inviteReadOnly(one,'request_three',60000)).state,'superseded')
      await check(one,['revoked','superseded'])
    }
  } finally {
    const { receipts }=await rt.close()
    assert.equal(receipts.length,1)
    const [{cleanup: c,gateway,disconnected,transitionFailed}]=receipts
    assert.ok(disconnected && !transitionFailed && c.authFileAbsent && c.workEmpty && c.pipeClosed && c.exited && c.removed)
    assert.ok(gateway.pipesClosed && gateway.code===0 && c.turnEvents===0 && !c.frames.includes('turn/start'))
    console.log('closed generation='+rt.generation+' gateway=0 pipesClosed=true workEmpty=true authAbsent=true turnEvents=0 turnStart=false')
  }
}
