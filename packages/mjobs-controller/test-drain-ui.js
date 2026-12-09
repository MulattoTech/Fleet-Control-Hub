'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'public/master-ui.js'),'utf8');
const generation='12345678-1234-4234-8234-123456789abc';
const held=()=>({dispatch:{sustainedEnabled:false,turboEnabled:false},emergency:{latched:false},
 drain:{enabled:true,phase:'completed',generation,stateError:null,releaseBlocked:false,counts:{working:0,idle:0,exited:2}}});
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(state,handler=null){
 const elements=new Map(),calls=[],toasts=[];
 const element=id=>{if(!elements.has(id))elements.set(id,{textContent:'',disabled:false,hidden:false,classList:{add(){},remove(){}},
  addEventListener(name,fn){this[name]=fn;},scrollIntoView(){}});return elements.get(id);};
 const context={document:{getElementById:element,hidden:false},Date,setInterval:()=>0,
  api:async(url,data)=>{calls.push({url,data});return handler?handler(url,data):state;},
  toast:(...args)=>toasts.push(args),openModal:()=>assert.fail('Release requires no alternate action modal'),closeModal:()=>{}};
 vm.runInNewContext(source+'\nthis.ui=FleetMasterUI;',context);
 return {element,calls,toasts,ui:context.ui};
}
for(const latched of [false,true]){
 test('explicit release submits only the observed generation and retains independent emergency state '+latched,async()=>{
  const state=held();state.emergency.latched=latched;
  const f=fixture(state,async(url,data)=>{
   if(!data)return state;
   assert.equal(url,'/api/master/cancel-drain');assert.equal(data.generation,generation);
   return {...state,drain:{...state.drain,enabled:false,phase:'paused'}};
  });
  await flush();assert.equal(f.element('masterCancelDrain').disabled,false);
  if(latched)assert.equal(f.element('masterRearm').disabled,true);
  await f.element('masterCancelDrain').click();
  assert.equal(f.calls.filter(x=>x.data).length,1);assert.equal(state.emergency.latched,latched);
  assert.equal(f.calls.some(x=>/start|restore$|rearm$|toggle/.test(x.url)),false);
 });
}
for(const change of [s=>{s.drain.generation=null;},s=>{s.drain.releaseBlocked=true;},s=>{s.drain.stateError='Unreadable preserved record';}]){
 test('unverified or pending hold cannot submit release even through a programmatic click',async()=>{
  const state=held();change(state);const f=fixture(state);await flush();
  assert.equal(f.element('masterCancelDrain').disabled,true);
  await f.element('masterCancelDrain').click();assert.equal(f.calls.filter(x=>x.data).length,0);
 });
}
test('quiet completion is labeled as a held historical observation',async()=>{
 const f=fixture(held());await flush();
 assert.equal(f.element('masterState').textContent,'WIND-DOWN HELD');
 assert.match(f.element('masterText').textContent,/last scoped observation was quiet/i);
 assert.doesNotMatch(f.element('masterText').textContent,/all.*runtimes.*exited/i);
});
test('legacy completion without an active generation is displayed as stale',async()=>{
 const state=held();state.drain.enabled=false;state.drain.generation=null;
 const f=fixture(state);await flush();assert.equal(f.element('masterState').textContent,'WIND-DOWN STATUS STALE');
 assert.equal(f.calls.filter(x=>x.data).length,0);
});
test('a stale-generation release rejection does not retry or start work',async()=>{
 const state=held(),f=fixture(state,async(_url,data)=>{if(data)throw Error('Drain generation changed');return state;});
 await flush();await f.element('masterCancelDrain').click();
 assert.equal(f.calls.filter(x=>x.data).length,1);assert.match(f.toasts.at(-1)[0],/generation changed/);
});
test('double clicks retain one in-flight explicit release',async()=>{
 let release;const waiting=new Promise(resolve=>{release=resolve;}),state=held();
 const f=fixture(state,(_url,data)=>data?waiting:state);await flush();
 const first=f.element('masterCancelDrain').click();await f.element('masterCancelDrain').click();
 assert.equal(f.calls.filter(x=>x.data).length,1);
 release({...state,drain:{...state.drain,enabled:false,phase:'paused'}});await first;
});
