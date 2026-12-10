import test from 'node:test';
import assert from 'node:assert/strict';
import { DshAdapter } from '../runtime/src/adapters/dsh.js';
import { createAcpClient } from '../runtime/src/acp-client.js';
import { fixture } from './helpers/plugin-fixture.js';
const tick=()=>new Promise(r=>setTimeout(r,0));
function peer({image=true,stopReason='end_turn',sessionID=null}={}) {
  const events=[],calls=[];let ended=false,submitted=false,client;
  const child={stdin:{write(line){const req=JSON.parse(line);calls.push(req);queueMicrotask(()=>{
    if(req.method==='session/prompt') {
      client.receive({method:'session/update',params:{sessionId:sessionID||'new-session',update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'private'}}}});
      client.receive({method:'session/update',params:{sessionId:'foreign',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'foreign'}}}});
      client.receive({method:'session/update',params:{sessionId:sessionID||'new-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'visible answer'}}}});
    }
    const result=req.method==='initialize'?{protocolVersion:1,agentCapabilities:{promptCapabilities:{image}}}:req.method==='session/new'?{sessionId:'new-session'}:req.method==='session/prompt'?{stopReason}:{};
    client.receive({jsonrpc:'2.0',id:req.id,result});
  });},end(){ended=true;}}};
  const options={cwd:'/project',sessionID,prompt:[{type:'text',text:'Q'},{type:'image',mimeType:'image/png',data:'aA=='}]};
  client=createAcpClient(child,options,e=>events.push(e),()=>submitted=true);
  return {client,events,calls,get ended(){return ended;},get submitted(){return submitted;}};
}
test('DSH adapter sends untruncated prompt and image bytes over ACP',()=>{
  const a=new DshAdapter('/bin/dsh');const prompt='x'.repeat(100000);
  const inv=a.buildInvocation({prompt,cwd:'/project',images:['data:image/png;base64,aA=='],nativeSessionID:'persisted'});
  assert.deepEqual(inv.args,['--profile','acp']);assert.equal(inv.acp.prompt[0].text,prompt);
  assert.equal(inv.acp.prompt[1].data,'aA==');assert.equal(inv.acp.sessionID,'persisted');assert.equal(inv.keepStdinOpen,true);
});
test('ACP new session forwards only visible own-session text and closes cleanly',async()=>{
  const p=peer();await p.client.start();
  assert.equal(p.calls.map(c=>c.method).join(','),'initialize,session/new,session/prompt,session/close');
  assert.equal(p.events.filter(e=>e.type==='message.delta').map(e=>e.text).join(''),'visible answer');
  assert.ok(p.submitted&&p.ended);assert.equal(p.events[0].sessionID,'new-session');
});
test('ACP restores the exact session, detects incomplete results, and does not silently discard images',async()=>{
  const resumed=peer({sessionID:'persisted'});await resumed.client.start();assert.equal(resumed.calls[1].method,'session/resume');assert.equal(resumed.calls[1].params.sessionId,'persisted');
  const failed=peer({stopReason:'max_tokens'});await failed.client.start();assert.match(failed.events.at(-1).message,/max_tokens/);
  const unsupported=peer({image:false});await unsupported.client.start();assert.equal(unsupported.calls.length,1);assert.equal(unsupported.submitted,false);assert.match(unsupported.events[0].message,/不支持图片/);
});
test('ACP disconnect rejects pending work and permission requests are never approved automatically',async()=>{
  const responses=[];const child={stdin:{write:s=>responses.push(JSON.parse(s)),end(){}}};const events=[];
  const c=createAcpClient(child,{prompt:[],cwd:'/project'},e=>events.push(e),()=>{});
  const run=c.start();c.receive({id:44,method:'session/request_permission',params:{}});
  assert.equal(responses.at(-1).result.outcome.outcome,'cancelled');assert.equal(events[0].type,'error');c.dispose();await run;
});
test('DSH is selectable and shares question, copy, note, and archive flows',async()=>{
  const f=fixture(),paper=await f.paper(),d=f.dialog(paper);d.agent='dsh';d.promptInput.value='DSH question';
  assert.match(d.element.querySelector('.zotagent-agent-select').textContent,/DeepSeek Harness/);
  d.runtime.run=async(p,emit)=>{assert.equal(p.agent,'dsh');emit({requestID:p.requestID,type:'message.delta',data:{text:'DSH answer'}});return {status:'completed',endedAt:Date.now()};};
  await d.send();await f.archive.drain();
  const note=f.archive.resolve(f.archive.current(f.format.documentSnapshot(paper)));
  assert.match(note.getNote(),/DeepSeek Harness/);assert.match(note.getNote(),/DSH question/);assert.match(note.getNote(),/DSH answer/);
  assert.equal(d.messages.at(-1).question,'DSH question');
  d.agent='dsh';let opened=0;d.openDshInterface=async()=>opened++;await d.togglePtyMode();assert.equal(opened,1);
});

test('DSH ACP runs through the authenticated Runtime HTTP endpoint', async t=>{
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const {spawn}=await import('node:child_process');
  const directory=await mkdtemp(join(tmpdir(),'zotagent-acp-'));
  const executable=join(directory,'dsh');
  await writeFile(executable,`#!${process.execPath}
const readline=require('node:readline');
if(process.argv.includes('--version')){console.log('fixture-dsh');process.exit(0);}
const send=x=>console.log(JSON.stringify(x));
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);let result={};
 if(m.method==='initialize') result={protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}};
 if(m.method==='session/new') result={sessionId:'fixture-session'};
 if(m.method==='session/prompt') {
  send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:m.params.prompt.map(p=>p.type).join(',')}}}});
  result={stopReason:'end_turn'};
 }
 send({id:m.id,jsonrpc:'2.0',result});
});
`,{mode:0o755});
  const child=spawn(process.execPath,['runtime/src/index.js','--port','0','--token','fixture-token'],{
    env:{...process.env,ZOTAGENT_DSH:executable,ZOTAGENT_DSH_PLATFORM:'wsl',ZOTAGENT_DATA_DIR:directory},stdio:['ignore','ignore','pipe']});
  t.after(async()=>{child.kill('SIGTERM');await rm(directory,{recursive:true,force:true});});
  const port=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('startup timeout')),5000);let text='';
    child.stderr.on('data',chunk=>{text+=chunk;const match=text.match(/127\.0\.0\.1:(\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});
  });
  for(const session of [null,'fixture-session']){
    const response=await fetch(`http://127.0.0.1:${port}/v1/run`,{method:'POST',headers:{authorization:'Bearer fixture-token','content-type':'application/json'},body:JSON.stringify({agent:'dsh',cwd:directory,prompt:'Q',image:'data:image/png;base64,aA==',nativeSessionID:session})});
    assert.equal(response.status,200);
    const events=(await response.text()).trim().split('\n').map(JSON.parse);
    assert.equal(events.filter(e=>e.type==='message.delta').map(e=>e.data.text).join(''),'text,image');
    assert.ok(events.some(e=>e.type==='input.submitted'));
    assert.ok(events.some(e=>e.type==='session.updated'&&e.nativeSessionID==='fixture-session'));
    assert.equal(events.at(-1).type,'request.completed');assert.equal(events.at(-1).data.code,0);
  }
});
