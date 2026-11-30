import {createInterface} from 'node:readline';
import {dpapi} from './dpapi.mjs';
import {cloudConfig} from './cloud-config.mjs';
import {validateConfig,createClient,handleMessage} from './adapter.mjs';
try{
 const option=process.argv.indexOf('--config');
 const config=option<0?cloudConfig(process.env):
  validateConfig(JSON.parse(await dpapi('Unprotect',process.argv[option+1])));
 const remote=createClient(config);
 const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
 for await(const line of lines){let result;if(Buffer.byteLength(line)>24*1024*1024){result={jsonrpc:'2.0',id:null,error:{code:-32600,message:'Request too large'}};}else{try{result=await handleMessage(JSON.parse(line),config,remote);}catch{result={jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}};}}if(result)process.stdout.write(JSON.stringify(result)+'\n');}
}catch{process.stderr.write('finance-workbuddy: private configuration unavailable or invalid\n');process.exitCode=1;}
