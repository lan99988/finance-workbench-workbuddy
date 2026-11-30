import path from 'node:path';
import {validateConfig} from './adapter.mjs';
import {dpapi} from './dpapi.mjs';
try{
 const i=process.argv.indexOf('--config');const destination=process.argv[i+1];if(i<0||!destination||!path.isAbsolute(destination)||process.stdin.isTTY)throw new Error();
 let text='';for await(const chunk of process.stdin){text+=chunk.toString('utf8');if(Buffer.byteLength(text)>65536)throw new Error();}
 const config=validateConfig(JSON.parse(text));await dpapi('Protect',destination,JSON.stringify(config));process.stderr.write('Protected configuration created.\n');
}catch{process.stderr.write('Configuration rejected or protection failed; existing files are never overwritten.\n');process.exitCode=1;}
