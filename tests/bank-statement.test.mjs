import test from 'node:test';
import assert from 'node:assert/strict';
import {parseBankStatement, bindBankStatementAccount} from '../src/bank-statement.mjs';
import {runStatementTool} from '../src/statement-service.mjs';

// A small text PDF with a ToUnicode table. All names, figures and card digits
// in this fixture are fictional, and the test uses the real Worker PDF reader.
function textPdf(lines) {
  const characters = [...new Set(lines.flatMap(({cells})=>cells.flatMap(value=>[...value])))];
  const codes = new Map(characters.map((char,index)=>[char,(index+33).toString(16).padStart(2,'0')]));
  const hex = value => [...value].map(char=>codes.get(char)).join('');
  const content = lines.flatMap(({y,cells,x=30,step=100})=>cells.map((value,index)=>
    `BT /F1 10 Tf 1 0 0 1 ${x+index*step} ${y} Tm <${hex(value)}> Tj ET`
  )).join('\n');
  const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /SyntheticUCS def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
${characters.length} beginbfchar
${characters.map(char=>`<${codes.get(char)}> <${char.codePointAt(0).toString(16).padStart(4,'0')}>`).join('\n')}
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
  const stream = data => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 850 820] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    stream(content),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 6 0 R >>',
    stream(cmap),
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object,index)=>{
    const offset = file.length;
    file += `${index+1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
  for (const offset of offsets) file += `${String(offset).padStart(10,'0')} 00000 n \n`;
  file += `trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(file);
}

const bank = {id:'cmb',institution:'招商银行',name:'招商银行借记卡·尾号1001',last4:'1001',ownership:'private'};
const otherBank = {id:'other',institution:'中国建设银行',name:'建设银行借记卡',ownership:'private'};
function cmbDebit(lastBalance='1969.75') {
  return textPdf([
    {y:750,cells:['招商银行交易流水']},
    {y:724,cells:['卡号：6225000000001001']},
    {y:680,cells:['记账日期','货币','交易金额','联机余额','交易摘要','对手信息','客户摘要']},
    {y:660,cells:['2026-11-17','CNY','-30.25','969.75','消费','示例商户','明细']},
    {y:640,cells:['2026-11-18','CNY','-100.00','869.75','银证转账','示例券商','转出']},
    {y:620,cells:['2026-11-19','CNY','1000.00','1869.75','工资','示例单位','发薪']},
    {y:600,cells:['2026-11-20','CNY','100.00',lastBalance,'个人转账','示例对手','来款']},
  ]);
}

test('bank PDF keeps original line locations, exact signed amounts, balances and unknown purposes', async () => {
  const result=await parseBankStatement(cmbDebit(),{filename:'statement.pdf'});
  assert.equal(result.template,'cmb_debit');
  assert.equal(result.rows.length,4);
  assert.deepEqual(result.rows.map(row=>[row.type,row.direction,row.amount_minor,row.raw.balance_after_minor]),[
    ['expense','out',3025,96975],['transfer','out',10000,86975],
    ['income','in',100000,186975],[null,'in',10000,196975],
  ]);
  assert.ok(result.rows.every((row,index)=>row.location.page===1&&row.location.row===index+1));
  assert.equal(result.rows[3].state,'review');
  assert.deepEqual(result.coverage.balance_check,{status:'matched',pairs:3,mismatches:0});
  assert.equal(result.coverage.complete,false);
  assert.equal(bindBankStatementAccount(result,{},[bank,otherBank]).account_id,'cmb');
  assert.throws(()=>bindBankStatementAccount(result,{account_id:'other'},[bank,otherBank]),{code:'bank_statement_account_mismatch'});
});

test('bank PDF puts a row with a mismatch between amount and balance into review', async () => {
  const result=await parseBankStatement(cmbDebit('1969.74'),{filename:'statement.pdf'});
  assert.equal(result.coverage.balance_check.status,'review');
  assert.match(result.rows.at(-1).review,/余额变化/);
});

test('credit card repayments and refunds keep their direction and booked currency', async () => {
  const bytes=textPdf([
    {y:750,cells:['招商银行信用卡对账单（个人消费卡账户2026年11月）']},
    {y:680,cells:['交易日','记账日','交易摘要','人民币金额','卡号末四位','交易地金额']},
    {y:660,cells:['11/17','11/18','示例商户消费','45.00','2345','USD 6.20']},
    {y:640,cells:['11/19','11/20','示例商户退款','-10.00','2345','USD -1.38']},
    {y:620,cells:['11/21','11/22','自动还款','-60.00','2345','-60.00']},
  ]);
  const result=await parseBankStatement(bytes,{filename:'credit.pdf'});
  assert.equal(result.template,'cmb_credit');
  assert.deepEqual(result.rows.map(row=>[row.type,row.direction,row.amount_minor,row.state]),[
    ['expense','out',4500,'active'],['refund','in',1000,'active'],['transfer','in',6000,'active'],
  ]);
  assert.equal(result.rows[0].raw.currency,'CNY');
  assert.equal(result.rows[0].occurred_at,'2026-11-17');
  assert.throws(()=>bindBankStatementAccount(result,{account_id:bank.id},[bank]),{code:'bank_statement_account_mismatch'});
});

test('bank originals use the existing preview, single commit and idempotent source store', async () => {
  const tables=new Map(), batches=new Map(), persisted=[];
  const tableOf=table=>tables.has(table)?tables.get(table):tables.set(table,new Map()).get(table);
  let uploads=0;
  const ctx={
    user:'owner',
    store:{
      list:async t=>[...tableOf(t).values()],
      get:async(t,key)=>tableOf(t).get(key)??null,
      put:async(t,key,data,attachments)=>tableOf(t).set(key,{key,data:structuredClone(data),attachments:attachments??[]}),
      upload:async()=>[{file_token:`file-${++uploads}`}],
    },
    downloadFile:async()=>({name:'statement.pdf',blob:new Blob([cmbDebit()],{type:'application/pdf'})}),
    loadLedger:async()=>({flows:[],accounts:[bank,otherBank],committed:new Set(batches.keys())}),
    writeLedger:async args=>{
      persisted.push(...args.records);
      const result={status:'completed',request_id:args.request_id,imported:args.records.length};
      batches.set(args.request_id,result);
      return result;
    },
    status:async request_id=>batches.get(request_id)??{status:'unknown',request_id},
  };
  const preview=async(request_id,meta={})=>runStatementTool('preview_finance_source_import',{
    request_id,files:[{file_id:'first'}],documents:[{kind:'statement',platform:'bank',...meta}],
  },ctx);
  const wrong=await preview('wrong',{account_id:'other'});
  assert.equal(wrong.code,'bank_statement_account_mismatch');
  assert.equal(uploads,0);
  const view=await preview('preview',{account_id:'cmb'});
  assert.equal(view.status,'completed',JSON.stringify(view));
  assert.equal(view.summary.new,3);
  assert.equal(view.summary.review,1);
  assert.equal(view.items[0].location.page,1);
  assert.ok(view.items.some(row=>row.balance_after_minor===96975));
  assert.equal(persisted.length,0);
  const commitArgs={preview_id:view.preview_id,revision:view.revision,request_id:'commit'};
  assert.equal((await runStatementTool('commit_finance_source_import',commitArgs,ctx)).imported,3);
  assert.equal((await runStatementTool('commit_finance_source_import',commitArgs,ctx)).imported,3);
  assert.deepEqual(persisted.map(row=>row.type).sort(),['expense','income','transfer_out']);
  const duplicate=await preview('repeat',{source_account:'cmb'});
  assert.equal(duplicate.summary.duplicate,3);
  assert.equal(uploads,1);
});
