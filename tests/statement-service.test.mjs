import assert from 'node:assert/strict';
import test from 'node:test';
import { runStatementTool } from '../src/statement-service.mjs';

function harness() {
  const tables = new Map();
  const batches = new Map();
  let uploads = 0, writes = 0;
  const rows = table => {
    if (!tables.has(table)) tables.set(table, new Map());
    return tables.get(table);
  };
  const store = {
    list: async table => [...rows(table).values()],
    get: async (table, key) => rows(table).get(key) ?? null,
    put: async (table, key, data, attachments) => {
      const row = { key, data: structuredClone(data), attachments: attachments ?? [] };
      rows(table).set(key, row);
      return row;
    },
    upload: async () => [{file_token: `original-${++uploads}`}],
  };
  const ctx = {
    store, user: 'owner',
    loadLedger: async () => ({flows: [], accounts: [{id:'bank',ownership:'private'}], committed: new Set(batches.keys())}),
    downloadFile: async () => ({name:'wechat.csv',blob:new Blob(['same file'])}),
    parse: async () => ({coverage:{observed_start:'2026-11-01',observed_end:'2026-11-01',complete:false}, rows:[{
      location:{row:2}, raw:['元'], occurred_at:'2026-11-01T08:00:00+08:00', amount_minor:129900, type:'expense',
      state:'active', transaction_id:'transaction-1', merchant:'店铺', description:''
    }]}),
    writeLedger: async (args) => {
      writes++;
      const result = {status:'completed', request_id:args.request_id, imported:args.records.length};
      batches.set(args.request_id, result);
      return result;
    },
    status: async (request_id) => batches.get(request_id) ?? {status:'unknown',request_id},
  };
  return {ctx,store,counts:()=>({uploads,writes})};
}

const input = request_id => ({request_id, files:[{file_id:'file-1'}],
  documents:[{platform:'wechat',source_account:'wx-owner',account_id:'bank',scope:'private'}]});

test('preview stores original once and commits a single verified projection', async () => {
  const {ctx,store,counts}=harness();
  const view=await runStatementTool('preview_finance_source_import',input('preview-1'),ctx);
  assert.equal(view.status,'completed');
  assert.equal(view.summary.new,1);
  assert.equal((await store.list('economic_events')).length,0);
  const args={preview_id:view.preview_id,revision:view.revision,request_id:'commit-1'};
  assert.equal((await runStatementTool('commit_finance_source_import',args,ctx)).imported,1);
  const retry=await runStatementTool('commit_finance_source_import',args,ctx);
  assert.equal(retry.status,'completed');
  assert.deepEqual(counts(),{uploads:1,writes:1});
  const again=await runStatementTool('preview_finance_source_import',input('preview-2'),ctx);
  assert.equal(again.summary.duplicate,1);
  assert.equal(counts().uploads,1);
});

test('a second client must review the changed preview before writing overlapping entries', async () => {
  const {ctx,counts}=harness();
  const first=await runStatementTool('preview_finance_source_import',input('preview-1'),ctx);
  const second=await runStatementTool('preview_finance_source_import',input('preview-2'),ctx);
  await runStatementTool('commit_finance_source_import',{preview_id:first.preview_id,revision:first.revision,request_id:'commit-1'},ctx);
  const stale=await runStatementTool('commit_finance_source_import',{preview_id:second.preview_id,revision:second.revision,request_id:'commit-2'},ctx);
  assert.equal(stale.status,'stale_preview');
  assert.equal(stale.summary.duplicate,1);
  assert.equal(counts().writes,1);
});
