import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {dpapi} from '../src/dpapi.mjs';
test('DPAPI child processes hide windows and secrets are stdin only',async()=>{
 let observed;const fake=(command,args,options)=>{observed={command,args,options};const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>{};child.stdin.on('finish',()=>{child.stdout.end('ok');child.emit('close',0);});return child;};
 assert.equal(await dpapi('Protect','some.dpapi','secret-stdin',fake),'ok');assert.equal(observed.options.windowsHide,true);assert.ok(!observed.args.join(' ').includes('secret-stdin'));
});
test('Windows CurrentUser roundtrip and stdio server', {skip:process.platform!=='win32'},async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'finance-dpapi-test-'));const configFile=path.join(dir,'config.dpapi');
 const config={version:1,endpoint:'https://finance.example.chatgpt.site/agent/mcp',clientId:'workbuddy',clientToken:'synthetic-client-'.repeat(4),sitesToken:'synthetic-sites-'.repeat(4),allowedRoots:[dir]};
 try{
 await dpapi('Protect',configFile,JSON.stringify(config));assert.deepEqual(JSON.parse(await dpapi('Unprotect',configFile)),config);
 const cipher=await readFile(configFile);assert.equal(cipher.includes(Buffer.from(config.clientToken)),false);
 await assert.rejects(dpapi('Protect',configFile,JSON.stringify(config)));
 const server=fileURLToPath(new URL('../src/server.mjs',import.meta.url));
 const output=await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[server,'--config',configFile],{windowsHide:true,stdio:['pipe','pipe','pipe']});let stdout='',stderr='';const timeout=setTimeout(()=>{child.kill();reject(new Error('server timeout'));},20000);child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);child.on('error',reject);child.on('exit',code=>{clearTimeout(timeout);code===0?resolve({stdout,stderr}):reject(new Error('server failed'));});child.stdin.end('{bad\n'+JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}})+'\n'+JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n'+JSON.stringify({jsonrpc:'2.0',id:2,method:'ping'})+'\n');});
 const messages=output.stdout.trim().split('\n').map(JSON.parse);assert.equal(messages.length,3);assert.equal(messages[0].error.code,-32700);assert.equal(messages[1].result.serverInfo.name,'finance-workbuddy');assert.deepEqual(messages[2].result,{});assert.equal(output.stderr,'');assert.ok(!output.stdout.includes(config.clientToken));
 }finally{await rm(dir,{recursive:true,force:true});}
});
