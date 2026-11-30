import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {callFinanceTool} from '../src/service.mjs';
import {planFinanceClassifications} from '../src/classification-ledger.mjs';
import {statementManifest} from '../src/statement-ledger.mjs';
import * as reconstruction from '../src/classification-reconstruction.mjs';

const user = 'synthetic-owner';
const names = ['accounts','members','snapshots','flows','reconciliations','audit'];
const ids = Object.fromEntries(names.map(table => [table, 'tbl' + table]));
const stable = value => Array.isArray(value) ? value.map(stable) :
  value && typeof value === 'object' ?
    Object.fromEntries(Object.keys(value).sort().map(key => [key,stable(value[key])])) : value;
const hash = async value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const stripStorage = ({_storage_key,_record_id,_manual_amount,_classification_attachments,...body}) => body;
const dependencies = {hash,stripStorage};
const decode = row => ({
  ...JSON.parse(row.fields.正文),_storage_key:row.fields.记录键,_record_id:row.record_id,
  ...(row.fields.附件 ? {_classification_attachments:row.fields.附件} : {}),
});

async function legacyFixture(size = 31, prefix = 10) {
  const tables = Object.fromEntries(names.map(table => [table,[]]));
  const success = data => Response.json({code:0,data});
  const env = {
    OWNER_ID:user,FEISHU_APP_TOKEN:'appSynthetic',FEISHU_TABLE_IDS:JSON.stringify(ids),
    FEISHU_ACCESS_TOKEN:'synthetic-token',
    DB:{prepare:() => ({bind:() => ({first:() => null,all:async()=>({results:[]})})})},
    async FINANCE_FETCH(url,init = {}) {
      const path = new URL(url);
      if (path.hostname === 'files.oaiusercontent.com') {
        return new Response('synthetic receipt',{headers:{'content-type':'image/png'}});
      }
      if (path.pathname.endsWith('/medias/upload_all')) return success({file_token:'synthetic-receipt'});
      const table = names.find(name => path.pathname.includes('/tables/' + ids[name] + '/'));
      assert.ok(table);
      const rows = tables[table];
      if (!init.method || init.method === 'GET') {
        const filter = path.searchParams.get('filter');
        const key = filter && JSON.parse(filter.slice(filter.indexOf('=') + 1));
        return success({items:filter ? rows.filter(row => row.fields.记录键 === key) : rows,has_more:false});
      }
      const {fields} = JSON.parse(init.body);
      if (init.method === 'PUT') {
        const row = rows.find(row => row.record_id === path.pathname.split('/').at(-1));
        row.fields = fields;
        return success({record:row});
      }
      assert.equal(init.method,'POST');
      const row = {record_id:'rec' + table + rows.length,fields};
      rows.push(row);
      return success({record:row});
    },
  };
  const call = async (tool,args) => {
    const result = await callFinanceTool(tool,args,{...env,FINANCE_WRITE_CONTEXT:{
      tool,request_id:args.request_id,user_id:user,async beforeWrite(){},async confirmWrite(){},
    }},user);
    assert.equal(result.status,'completed',JSON.stringify(result));
    return result;
  };
  await call('manage_finance_account',{
    request_id:'account',account:{id:'cash',ownership:'private',owner_id:user},
  });
  const records = Array.from({length:size},(_,index) => ({
    kind:'activity',type:'expense',record_key:'synthetic-' + index,account_id:'cash',
    amount:'12.34',date:'2026-11-18',
    ...(index === 0 ? {products:[
      {name:'meal',verified:true,amount_minor:1000},{name:'napkin',verified:true,paid_minor:234},
    ]} : {}),
  }));
  await call('import_finance_records',{
    request_id:'import-0',records:records.slice(0,1),
    files:[{file_id:'receipt',download_url:'https://files.oaiusercontent.com/synthetic.png'}],
  });
  await call('import_finance_records',{request_id:'import-1',records:records.slice(1)});
  await call('apply_finance_classifications',{
    request_id:'original-classification',
    items:[{record_key:records[0].record_key,expected_version:1,category_id:'food.meals'}],
  });
  const request_id = 'legacy-apply';
  const args = {
    request_id,items:records.map(({record_key},index) => ({
      record_key,expected_version:index === 0 ? 2 : 1,
      ...(index === 0 ? {purpose:'dinner',products:[
        {name:'meal',amount_minor:1000,category_id:'food.meals'},
        {name:'napkin',amount_minor:234,category_id:'home.cleaning'},
      ]} : {category_id:'food.drinks'}),
    })),
  };
  const prior = tables.flows.map(decode);
  const accounts = tables.accounts.map(decode);
  const batches = tables.audit.map(decode);
  const active = records.map(({record_key}) => prior.findLast(row => row.record_key === record_key));
  const state = {
    batches,all:{flows:prior,accounts},active:{flows:active,accounts},pending:[],
    committed:new Set(batches.map(row => row.request_id)),
  };
  // Serialize the manual apply with the deployed per-row writer's format.
  // Calling the current service with 31 rows would use its staged writer.
  const {planned,result} = planFinanceClassifications(args,state,user,{state:{categories:[]}});
  const created_at = '2026-11-19T03:04:05.000Z';
  const expected = [];
  const written = [];
  for (const {attachments,...plan} of planned) {
    const envelope = {schema_version:1,kind:'fact',user,request_id,created_at,void:false,...plan};
    const storage_key = 'fact:' + await hash([plan.table,plan.record_key]) +
      ':v' + plan.version + ':' + await hash([user,request_id]);
    expected.push({table:plan.table,record_key:plan.record_key,version:plan.version,
      storage_key,body_hash:await hash(envelope),attachments});
    written.push({record_id:'recLegacy' + written.length,fields:{
      记录键:storage_key,正文:JSON.stringify(stable(envelope)),...(attachments.length ? {附件:attachments} : {}),
    }});
  }
  const batch = {schema_version:1,kind:'operation',user,request_id,tool:'apply_finance_classifications',
    created_at,status:'pending',expected,result,files:[],attachments:[],uploads_complete:true};
  state.batches.push(batch);
  state.pending.push(request_id);
  state.all.flows = [...prior,...written.slice(0,prefix).map(decode)];
  return {batch,state,written};
}

test('reconstructs the exact 31 legacy envelopes when only the first 10 were observed', async () => {
  const {batch,state,written} = await legacyFixture();
  const before = structuredClone({batch,state});
  const envelopes = await reconstruction.reconstructClassificationEnvelopes(batch,state,user,dependencies);

  assert.equal(state.all.flows.filter(row => row.request_id === batch.request_id).length,10);
  assert.deepEqual(envelopes,await Promise.all(written.map(async row => {
    const envelope = JSON.parse(row.fields.正文);
    return {storage_key:row.fields.记录键,envelope,body_hash:await hash(envelope)};
  })));
  assert.deepEqual(batch.expected.map(row => row.attachments),
    written.map(row => row.fields.附件 ?? []));
  assert.equal(envelopes[0].envelope.classification_source_record_id,state.all.flows[0]._record_id);
  assert.equal(envelopes[0].envelope.classification_source_request_id,'import-0');
  assert.deepEqual({batch,state},before);
  envelopes[0].envelope.original.products[0].name = 'changed';
  envelopes[0].envelope.data.amount_minor = 999;
  envelopes[0].envelope.data.classification.products[0].name = 'changed';
  assert.deepEqual({batch,state},before);
});

test('rejects an unproved or ineligible original flow and a mismatched legacy manifest', async t => {
  const fixture = await legacyFixture(2,1);
  const reject = (name,corrupt) => t.test(name,async () => {
    const {batch,state} = structuredClone(fixture);
    corrupt(batch,state);
    assert.equal(await reconstruction.reconstructClassificationEnvelopes(batch,state,user,dependencies),null);
  });
  await reject('another user',batch => {batch.user = 'other';});
  await reject('undo operation',batch => {batch.result.classification_action = 'undo';});
  await reject('staged operation',batch => {batch.classification_continuation = 1;});
  await reject('uncommitted prior journal',(_,state) => {
    state.batches.find(row => row.request_id === 'original-classification').status = 'pending';
  });
  await reject('conflicting prior journal cell',(_,state) => {
    state.batches.find(row => row.request_id === 'original-classification')._audit_status = 'pending';
  });
  await reject('duplicate original storage key',(_,state) => {
    state.all.flows.push(structuredClone(state.active.flows[0]));
  });
  await reject('manual amount on the committed predecessor',(_,state) => {state.active.flows[0]._manual_amount = 999;});
  await reject('shared account',(_,state) => {state.active.accounts[0].data.ownership = 'shared';});
  await reject('different account owner',(_,state) => {state.active.accounts[0].data.owner_id = 'other';});
  await reject('prior canonical account differs',(_,state) => {
    state.active.accounts.push({...state.active.accounts[0],data:{...state.active.accounts[0].data,id:'another-cash'}});
    state.active.flows[0].data.account_id = 'another-cash';
  });
  await reject('prior canonical amount differs',(_,state) => {state.active.flows[0].data.amount_minor++;});
  await reject('prior canonical currency differs',(_,state) => {state.active.flows[0].data.currency = 'USD';});
  await reject('classifier result is not manual',batch => {batch.result.items[1].current.source = 'legacy';});
  await reject('wrong record key',batch => {batch.expected[1].record_key = 'swapped';});
  await reject('wrong version',batch => {batch.expected[1].version++;});
  await reject('wrong storage key',batch => {batch.expected[1].storage_key += '-wrong';});
  await reject('wrong body hash',batch => {batch.expected[1].body_hash = '0'.repeat(64);});
  await reject('wrong attachments',batch => {batch.expected[0].attachments = [{file_token:'other-proof'}];});
});

test('verifies a committed statement predecessor via its historical aggregate manifest', async () => {
  const {batch,state,written} = await legacyFixture(2,1);
  const source = state.batches.find(row => row.request_id === 'import-1');
  source.tool = 'commit_finance_source_import';
  source.statement_manifest = await statementManifest(source.expected.map(row => [row.storage_key,row.body_hash]),hash);
  source.expected = [];

  const envelopes = await reconstruction.reconstructClassificationEnvelopes(batch,state,user,dependencies);
  assert.deepEqual(envelopes[1].envelope,JSON.parse(written[1].fields.正文));
  source.statement_manifest.hash = '0'.repeat(64);
  assert.equal(await reconstruction.reconstructClassificationEnvelopes(batch,state,user,dependencies),null);
});
