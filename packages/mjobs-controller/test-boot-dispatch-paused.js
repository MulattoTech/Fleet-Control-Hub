'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const filename=path.join(__dirname,'server.js');
const source=fs.readFileSync(filename,'utf8');
const begin=source.indexOf('// A server restart never authorizes replay of a saved restore operation.');
const end=source.indexOf('findWork=new FindWork',begin);
assert.ok(begin>=0&&end>begin,'Locate the real production startup policy block');
const policy=source.slice(begin,end);
for(const prior of [[false,false],[true,false],[false,true],[true,true]]){
 for(const active of [false,true]){
  for(const blocker of [null,'interrupted startup','quota hold']){
   test('boot stays paused: saved='+prior.join('/')+', restore='+active+', blocker='+blocker,()=>{
    const mode={sustained:prior[0],turbo:prior[1],holdCalls:0,pauseCalls:0};
    const master={restore:{state:{active},pause(){mode.pauseCalls++;this.state.active=false;}},
     disableAutomaticDispatch(){mode.holdCalls++;mode.sustained=false;mode.turbo=false;}};
    vm.runInNewContext(policy,{master,startupBlockReason:()=>blocker},{timeout:100});
    assert.equal(mode.sustained,false);assert.equal(mode.turbo,false);
    assert.equal(mode.holdCalls,1);assert.equal(mode.pauseCalls,active?1:0);
    assert.equal(master.restore.state.active,false);
   });
  }
 }
}
