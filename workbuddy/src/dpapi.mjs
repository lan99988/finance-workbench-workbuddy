import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const script=fileURLToPath(new URL('../scripts/config.ps1',import.meta.url));
export function dpapi(mode,file,input='',spawnImpl=spawn){
 if(!['Protect','Unprotect'].includes(mode))throw new Error('invalid_mode');
 return new Promise((resolve,reject)=>{
 const child=spawnImpl('powershell.exe',['-NoProfile','-NonInteractive','-File',script,'-Mode',mode,'-ConfigPath',file],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 let output='';let size=0;let failed=false;const timer=setTimeout(()=>{failed=true;child.kill();reject(new Error('config_timeout'));},15000);
 child.stdout.on('data',chunk=>{size+=chunk.length;if(size>131072){failed=true;child.kill();reject(new Error('config_too_large'));}else output+=chunk.toString('utf8');});
 child.stderr.on('data',()=>{});child.on('error',()=>{clearTimeout(timer);reject(new Error('config_process_failed'));});
 child.stdin.on('error',()=>{});child.on('close',code=>{clearTimeout(timer);if(failed)return;code===0?resolve(output):reject(new Error('config_protection_failed'));});child.stdin.end(input);
 });
}
