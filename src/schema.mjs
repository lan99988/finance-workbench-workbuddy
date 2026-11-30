/** Feishu field types: text=1, number=2, date=5, attachment=17. */
const text = (field_name) => ({ field_name, type: 1 });
const number = (field_name) => ({ field_name, type: 2, property: { formatter: '0' } });
const date = (field_name) => ({ field_name, type: 5, property: { date_formatter: 'yyyy-MM-dd' } });
const attachment = () => ({ field_name: '附件', type: 17 });

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const common = () => [
  text('记录键'), text('正文'), text('状态'), text('个人公有'),
  number('金额分'), number('本人应占分'), attachment(),
];

/**
 * JSON-serializable initialization contract. The first field is human-readable.
 * 正文 stores canonical JSON; all money values use safe integer cents, never yuan.
 * Text status/ownership fields intentionally avoid tenant-specific select IDs.
 */
export const SIX_TABLE_SCHEMAS = freeze([
  {
    key: 'accounts', name: '账户清单',
    fields: [text('账户名称'), text('账户类型'), text('持有人'), text('币种'), date('业务日期'), ...common()],
  },
  {
    key: 'members', name: '成员与份额',
    fields: [text('成员名称'), text('账户名称'), number('份额分子'), number('份额分母'), date('业务日期'), ...common()],
  },
  {
    key: 'snapshots', name: '资产快照',
    fields: [text('账户名称'), date('业务日期'), text('月份'), text('币种'), ...common()],
  },
  {
    key: 'flows', name: '期间收支',
    fields: [text('收支名称'), text('账户名称'), text('收支类型'), date('业务日期'), text('月份'), ...common()],
  },
  {
    key: 'reconciliations', name: '月度对账',
    fields: [text('对账名称'), text('账户名称'), text('月份'), number('差额分'), ...common()],
  },
  {
    key: 'audit', name: '录入与更正记录',
    fields: [text('操作名称'), text('账户名称'), text('关联记录键'), text('操作人'), date('业务日期'), ...common()],
  },
]);

export const TABLE_KEYS = freeze(SIX_TABLE_SCHEMAS.map(({ key }) => key));
export const TABLE_NAMES = freeze(Object.fromEntries(SIX_TABLE_SCHEMAS.map(({ key, name }) => [key, name])));
export const TABLE_SCHEMAS = SIX_TABLE_SCHEMAS;
