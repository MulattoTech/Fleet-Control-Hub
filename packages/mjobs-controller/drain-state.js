'use strict';
const fs=require('node:fs'),{createHash,randomUUID}=require('node:crypto');
const INIT_DRAIN={enabled:false,phase:'idle',generation:null,startedAt:null,completedAt:null,processed:{},inflight:{},history:[],errors:[],counts:null,lastCheck:null};
const PHASES=new Set(['idle','draining','awaiting_retry','completed','paused','interrupted_by_emergency']);
const HELD_PHASES=new Set(['draining','awaiting_retry','completed','interrupted_by_emergency']);
const generationValid=value=>typeof value==='string'&&/^[A-Za-z0-9:-]{16,96}$/.test(value);
const record=value=>value&&typeof value==='object'&&!Array.isArray(value);
const hash=raw=>createHash('sha256').update(raw).digest('hex');
function unavailable(reason){return {...structuredClone(INIT_DRAIN),enabled:true,phase:'unverified',stateError:reason};}
function readBounded(file,limit){
 let fd;
 try{
  fd=fs.openSync(file,'r');
  if(!fs.fstatSync(fd).isFile()||fs.fstatSync(fd).size>limit)throw Error('Unsupported drain record');
  const raw=fs.readFileSync(fd);if(raw.length>limit)throw Error('Drain record exceeds its bound');return raw;
 }catch(error){if(error.code==='ENOENT')return null;throw error;}
 finally{if(fd!==undefined)fs.closeSync(fd);}
}
function markerState(file){
 const raw=readBounded(file+'.initialized',4096);
 if(raw===null)return null;
 const marker=JSON.parse(raw.toString('utf8'));
 if(!record(marker)||marker.version!==1||marker.initialized!==true||
  (marker.holdGeneration!==undefined&&marker.holdGeneration!==null&&!generationValid(marker.holdGeneration)))throw Error('Invalid drain initialization record');
 return marker;
}
function atomicWrite(file,data){
 const temporary=file+'.'+randomUUID()+'.tmp',fd=fs.openSync(temporary,'wx');
 try{fs.writeFileSync(fd,data,'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.renameSync(temporary,file);
 if(fs.readFileSync(file,'utf8')!==data)throw Error('Drain record readback did not match');
}
function ensureDrainInitialized(file){
 if(markerState(file))return;
 const data=JSON.stringify({version:1,initialized:true})+'\n';let fd;
 try{fd=fs.openSync(file+'.initialized','wx');fs.writeFileSync(fd,data,'utf8');fs.fsyncSync(fd);}
 catch(error){if(error.code!=='EEXIST')throw error;}
 finally{if(fd!==undefined)fs.closeSync(fd);}
 if(!markerState(file))throw Error('Drain initialization was not preserved');
}
function establishDrainIntent(file,generation){
 if(!generationValid(generation))throw Error('Invalid drain generation');
 const existing=markerState(file);
 if(existing?.holdGeneration)throw Error('An earlier drain intent must be reconciled before a new hold');
 atomicWrite(file+'.initialized',JSON.stringify({version:1,initialized:true,holdGeneration:generation})+'\n');
}
function clearDrainIntent(file,generation){
 const marker=markerState(file);
 if(!marker)throw Error('Drain initialization is unavailable');
 if(!marker.holdGeneration)return;
 if(marker.holdGeneration!==generation)throw Error('A newer drain intent superseded this release');
 atomicWrite(file+'.initialized',JSON.stringify({version:1,initialized:true})+'\n');
}
function readDrainState(file){
 try{
  const marker=markerState(file),raw=readBounded(file,1024*1024);
  if(raw===null){
   if(marker)throw Error('Drain state is missing after initialization');
   return Object.defineProperty(structuredClone(INIT_DRAIN),'_diskRevision',{value:null,writable:true,configurable:true});
  }
  const value=JSON.parse(raw.toString('utf8').replace(/^\uFEFF/,''));
  if(!record(value)||typeof value.enabled!=='boolean'||!PHASES.has(value.phase)||
   (value.processed!==undefined&&!record(value.processed))||(value.inflight!==undefined&&!record(value.inflight))||
   (value.errors!==undefined&&!Array.isArray(value.errors))||(value.history!==undefined&&!Array.isArray(value.history))||
   (value.generation!==undefined&&value.generation!==null&&!generationValid(value.generation)))throw Error('Malformed drain state');
  const held=value.enabled||HELD_PHASES.has(value.phase);
  const generation=value.generation||(held?'legacy:'+hash(raw):null);
  if(marker?.holdGeneration&&marker.holdGeneration!==generation)throw Error('Pending drain intent has not been committed');
  const enabled=held||!!marker?.holdGeneration||Object.keys(value.inflight||{}).length>0;
  const result={...structuredClone(INIT_DRAIN),...value,enabled,generation,stateError:null};
  return Object.defineProperty(result,'_diskRevision',{value:hash(raw),writable:true,configurable:true});
 }catch{return unavailable('Drain state is unverified. Preserve the current records and reconcile their readability before release.');}
}
function persistDrainState(file,value,{expectedRevision}={}){
 const data=JSON.stringify(value,null,2);
 if(Buffer.byteLength(data,'utf8')>1024*1024)throw Error('Drain history exceeds the supported bound; preserve it before continuing');
 const temporary=file+'.'+randomUUID()+'.tmp',fd=fs.openSync(temporary,'wx');
 try{fs.writeFileSync(fd,data,'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 if(expectedRevision!==undefined){
  const current=readBounded(file,1024*1024);
  if((current===null?null:hash(current))!==expectedRevision)throw Object.assign(Error('Durable drain state changed before commit'),{code:'DRAIN_STATE_CHANGED'});
 }
 fs.renameSync(temporary,file);
 if(fs.readFileSync(file,'utf8')!==data)throw Error('Drain state readback did not match its write');
 Object.defineProperty(value,'_diskRevision',{value:hash(Buffer.from(data)),writable:true,configurable:true});
}
module.exports={INIT_DRAIN,readDrainState,persistDrainState,ensureDrainInitialized,establishDrainIntent,clearDrainIntent};
