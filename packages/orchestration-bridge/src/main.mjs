#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { BridgeService } from './service.mjs';
import { createHttpServer, startStdio } from './mcp-server.mjs';
import { bridgeError, readJson } from './shared.mjs';

const [command='status',...args]=process.argv.slice(2);
const configIndex=args.indexOf('--config');
const configFile=configIndex>=0?args[configIndex+1]:process.env.MTECH_BRIDGE_CONFIG;
if(!configFile||!path.isAbsolute(configFile))throw bridgeError('CONFIG_REQUIRED','Set MTECH_BRIDGE_CONFIG to a private absolute configuration path.');
const config=await readJson(configFile);
const service=new BridgeService(config);
if(config.pilot){const {PilotRunner}=await import('./pilot.mjs');const {collectNativeEvidence}=await import('./native-evidence.mjs');service.pilot=new PilotRunner({stateDir:path.join(config.stateDir,'pilot'),engine:service.engine,target:service.target,config:{...config.pilot,evidenceProvider:(worker,receipt)=>collectNativeEvidence(worker,receipt,config)}});}

if(command==='init-auth'){
  for(const file of [config.tokenFile,config.readTokenFile]){
    await mkdir(path.dirname(file),{recursive:true,mode:0o700});
    try{await writeFile(file,randomBytes(32).toString('hex')+'\n',{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;}
  }
  process.stdout.write(JSON.stringify({status:'ready',credentialsPrinted:false})+'\n');
}else if(command==='serve'){
  const server=createHttpServer({service,port:config.port,tokenFile:config.tokenFile,readTokenFile:config.readTokenFile});
  server.listen(()=>process.stdout.write(JSON.stringify({status:'listening',host:'127.0.0.1',port:server.address().port,noDispatchOnStart:true})+'\n'));
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>server.close(()=>process.exit(0)));
}else if(command==='stdio'){
  await startStdio({service,scope:args.includes('--operate')?'operate':'read'});
}else{
  const methods={status:'getFleetStatus',discover:'discoverOrchestrators',projects:'listProjects',agents:'listAgents',export:'exportProject',plan:'planMigration',adopt:'adoptWorktrees','pilot-start':'startPilot','pilot-status':'pilotStatus','pilot-verify':'verifyPilot','pilot-rollback':'rollbackPilot',migrate:'migrateAgent',verify:'verifyMigration',rollback:'rollbackMigration'};
  const method=methods[command];if(!method)throw bridgeError('UNKNOWN_COMMAND','Unknown bridge command.');
  const inputIndex=args.indexOf('--input');const input=inputIndex>=0?JSON.parse(await readFile(args[inputIndex+1],'utf8')):{projectId:config.projectId};
  try{process.stdout.write(JSON.stringify(await service[method](input),null,2)+'\n');}catch(e){process.stderr.write(JSON.stringify({error:e.code||'BRIDGE_ERROR',message:'Operation failed; inspect local evidence without exposing credentials.'})+'\n');process.exitCode=1;}
}
