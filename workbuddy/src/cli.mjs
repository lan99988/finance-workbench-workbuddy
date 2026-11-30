import {cloudConfig} from './cloud-config.mjs';
import {createClient,handleMessage} from './adapter.mjs';

const maxArgumentsBytes=1024*1024;
async function readArguments() {
  if (process.stdin.isTTY) return {};
  let size=0;
  const chunks=[];
  for await (const chunk of process.stdin) {
    size+=chunk.length;
    if(size>maxArgumentsBytes) throw Error('arguments_too_large');
    chunks.push(chunk);
  }
  const text=Buffer.concat(chunks).toString('utf8').trim();
  if(!text)return {};
  const args=JSON.parse(text);
  if(!args||typeof args!=='object'||Array.isArray(args))throw Error('invalid_arguments');
  return args;
}

try {
  const target=process.argv[2]??'get_finance_status';
  if (!/^(?:--list|[a-z][a-z_]{1,80})$/.test(target) || process.argv.length>3) throw Error('invalid_tool');
  const config=cloudConfig(process.env);
  const request=target==='--list'?{method:'tools/list'}:
    {method:'tools/call',params:{name:target,arguments:await readArguments()}};
  const reply=await handleMessage({jsonrpc:'2.0',id:1,...request},config,createClient(config));
  if(reply.error||reply.result?.isError)process.exitCode=1;
  process.stdout.write(JSON.stringify(reply.result?.structuredContent??reply.result??reply.error)+'\n');
} catch {
  process.stderr.write('检查云端环境变量、工具名称和标准输入的 JSON。\n');
  process.exitCode=1;
}
