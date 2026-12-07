#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import net from 'node:net';
import { atomicJson } from '../src/shared.mjs';

const configFile=process.argv[2];if(!configFile||!path.isAbsolute(configFile))throw Error('Absolute private configuration path required.');
const config=JSON.parse(await readFile(configFile,'utf8'));
const open=await new Promise(resolve=>{const socket=net.createConnection({host:'127.0.0.1',port:config.port});socket.setTimeout(1000);socket.once('connect',()=>{socket.destroy();resolve(true);});socket.once('error',()=>resolve(false));socket.once('timeout',()=>{socket.destroy();resolve(false);});});
if(open){process.stdout.write(JSON.stringify({status:'port-in-use',port:config.port,noNewProcess:true})+'\n');process.exitCode=1;}
else{
  await mkdir(path.join(config.stateDir,'logs'),{recursive:true,mode:0o700});
  const out=openSync(path.join(config.stateDir,'logs','bridge.log'),'a',0o600);
  const entry=fileURLToPath(new URL('../src/main.mjs',import.meta.url));
  const child=spawn(process.execPath,[entry,'serve','--config',configFile],{cwd:path.dirname(entry),detached:true,windowsHide:true,stdio:['ignore',out,out]});
  child.once('error',()=>process.stderr.write('Bridge process launch failed.\n'));
  child.unref();closeSync(out);
  await atomicJson(path.join(config.stateDir,'bridge-process.json'),{pid:child.pid,entry,port:config.port,launchedAt:new Date().toISOString()});
  process.stdout.write(JSON.stringify({status:'launched',pid:child.pid,port:config.port,noDispatchOnStart:true})+'\n');
}
