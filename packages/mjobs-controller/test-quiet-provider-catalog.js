'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const filename=path.join(__dirname,'provider-catalog.js');
const source=fs.readFileSync(filename,'utf8');
function fixture({present=true,codex=true}={}){
 let time=1800000000000,installed=present,checks=[];
 const exports={},module={exports};
 const allowed={'node:fs':{existsSync:p=>{checks.push(p);return p.endsWith('agy.exe')?installed:codex;}},'node:path':path,'node:os':{homedir:()=>'C:\\Users\\Fixture'}};
 vm.runInNewContext(source,{module,exports,require:id=>{assert.ok(Object.hasOwn(allowed,id),'No process/network module is allowed: '+id);return allowed[id];}},{timeout:1000});
 const api=module.exports;
 const runtime=api.createProviderRuntime({codexModels:[{id:'gpt-6-luna',name:'Luna'}],codexEfforts:['low','medium','high','xhigh'],codexExe:'codex.exe',now:()=>time,
  run(){assert.fail('Background CLI execution is prohibited');}});
 return {api,runtime,checks,advance:n=>{time+=n;},install:v=>{installed=v;}};
}
test('runtime cannot import a process or network module',async()=>{
 const f=fixture();const c=await f.runtime.get();assert.equal(c.backgroundCliProbes,false);assert.equal(f.checks.length,2);
});
test('static choices are explicitly not live or account verified',async()=>{
 const c=await fixture().runtime.get(),p=c.providers.find(x=>x.id==='agy');
 assert.equal(p.available,true);assert.equal(p.models.length,6);assert.equal(p.version,null);
 assert.equal(p.authVerified,false);assert.equal(p.capabilitiesVerified,false);assert.equal(p.capabilitySource,'adapter-supported-static');
 assert.match(p.name,/static catalog/);assert.match(p.warning,/not live\/account-verified/);assert.match(c.source,/background CLI probes disabled/);
});
test('missing executable stays unavailable with no fallback CLI',async()=>{
 const c=await fixture({present:false}).runtime.get(),p=c.providers.find(x=>x.id==='agy');
 assert.equal(p.available,false);assert.equal(p.models.length,0);assert.match(p.error,/not found/);
});
test('Codex executable availability stays independent',async()=>{
 const c=await fixture({codex:false}).runtime.get();assert.equal(c.providers.find(p=>p.id==='codex').available,false);
 assert.equal(c.providers.find(p=>p.id==='agy').available,true);
});
test('parallel page refreshes reuse the same no-process cache',async()=>{
 const f=fixture(),items=await Promise.all(Array.from({length:30},()=>f.runtime.get()));
 assert.ok(items.every(c=>c===items[0]));assert.equal(f.checks.length,2);
});
test('explicit metadata refresh still cannot execute a CLI',async()=>{
 const f=fixture();await f.runtime.get();f.install(false);const c=await f.runtime.refresh();
 assert.equal(f.checks.length,4);assert.equal(c.providers.find(p=>p.id==='agy').available,false);
});
test('available cache expires at 30 minutes and rechecks only files',async()=>{
 const f=fixture();const c=await f.runtime.get();f.install(false);f.advance(30*60000-1);assert.equal(await f.runtime.get(),c);
 f.advance(1);assert.equal((await f.runtime.get()).providers.find(p=>p.id==='agy').available,false);assert.equal(f.checks.length,4);
});
test('unavailable cache retries file presence after 30 seconds',async()=>{
 const f=fixture({present:false});await f.runtime.get();f.install(true);f.advance(30000);
 assert.equal((await f.runtime.get()).providers.find(p=>p.id==='agy').available,true);assert.equal(f.checks.length,4);
});
test('manual AGY and Codex launch argument validation is unchanged',async()=>{
 const f=fixture(),c=await f.runtime.get();
 assert.equal(f.api.buildProviderArgs({harness:'agy',model:'gemini-3.8-flash-high',effort:'high'},c).join('|'),'--harness|agy|--model|gemini-3.8-flash-high');
 assert.equal(f.api.buildProviderArgs({harness:'codex',model:'gpt-6-luna',effort:'high'},c).join('|'),'--harness|codex|--model|gpt-6-luna|--effort|high');
});
test('unknown models and unsupported efforts remain rejected',async()=>{
 const f=fixture(),c=await f.runtime.get();
 assert.throws(()=>f.api.validateSelection({harness:'agy',model:'unknown',effort:'high'},c),/verified/);
 assert.throws(()=>f.api.validateSelection({harness:'agy',model:'gemini-3.8-flash-high',effort:'xhigh'},c),/not supported/);
});
