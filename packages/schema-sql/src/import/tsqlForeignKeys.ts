/**
 * node-sql-parser（到 5.4.0 都是）的 T-SQL 文法解析不了任何一種外鍵寫法：
 * `ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY`、CREATE TABLE 裡的 `CONSTRAINT … FOREIGN KEY (…)`、
 * 欄位後面的 `REFERENCES t(id)` 都會整條失敗——CREATE TABLE 失敗就是整張表不見，
 * ALTER TABLE 失敗就是一條關聯都沒有（SSMS 產生的腳本外鍵全部寫在 ALTER TABLE）。
 *
 * 這裡在交給 parser 之前，自己把外鍵子句認出來：
 * - ALTER TABLE 加外鍵：直接組成 parser 會給的那種 alter 節點，不經過 parser。
 * - CREATE TABLE：把外鍵子句從文字裡拿掉再交給 parser，解析完再把外鍵補回 create_definitions。
 * 組出來的節點形狀跟 astToStatements.ts 讀的一樣（resource / constraint_type / reference_definition），
 * 下游完全不用知道這些外鍵是怎麼來的。
 *
 * 只處理外鍵，其餘照舊交給 parser；認不出來的寫法就原樣交給 parser，行為跟以前一樣。
 */

/** `[dbo]`、`"x"`、`x` 其中一種識別字。 */
const IDENT = String.raw`(?:\[[^\]]+\]|"[^"]+"|[A-Za-z_@#][\w@#$]*)`;
/** 可帶 schema（甚至 database）前綴的表名。 */
const QUALIFIED = String.raw`${IDENT}(?:\s*\.\s*${IDENT}){0,2}`;
const COLUMN_LIST = String.raw`\(([^()]*)\)`;
/** REFERENCES 後面可以接的外鍵選項，一起拿掉。 */
const FK_OPTIONS = String.raw`(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:NO\s+ACTION|CASCADE|SET\s+NULL|SET\s+DEFAULT)|\s+NOT\s+FOR\s+REPLICATION)*`;

const ALTER_ADD_FK = new RegExp(
	String.raw`^\s*ALTER\s+TABLE\s+(${QUALIFIED})\s+(?:WITH\s+(?:NO)?CHECK\s+)?ADD\s+(?:CONSTRAINT\s+(${IDENT})\s+)?FOREIGN\s+KEY\s*${COLUMN_LIST}\s*REFERENCES\s+(${QUALIFIED})\s*${COLUMN_LIST}${FK_OPTIONS}\s*;?\s*$`,
	'i'
);
/** SSMS 每條外鍵後面都會跟一行 `ALTER TABLE x CHECK CONSTRAINT fk`：只是啟用約束，對關聯圖沒有意義。 */
const ALTER_CHECK_CONSTRAINT = new RegExp(String.raw`^\s*ALTER\s+TABLE\s+${QUALIFIED}\s+(?:WITH\s+(?:NO)?CHECK\s+)?(?:NO)?CHECK\s+CONSTRAINT\s+(?:ALL|${IDENT})\s*;?\s*$`, 'i');
const CREATE_TABLE_HEAD = new RegExp(String.raw`^\s*CREATE\s+TABLE\s+(${QUALIFIED})\s*\(`, 'i');
const TABLE_LEVEL_FK = new RegExp(
	String.raw`^\s*(?:CONSTRAINT\s+(${IDENT})\s+)?FOREIGN\s+KEY\s*${COLUMN_LIST}\s*REFERENCES\s+(${QUALIFIED})\s*${COLUMN_LIST}${FK_OPTIONS}\s*$`,
	'i'
);
const COLUMN_LEVEL_FK = new RegExp(
	String.raw`\s+(?:CONSTRAINT\s+(${IDENT})\s+)?(?:FOREIGN\s+KEY\s+)?REFERENCES\s+(${QUALIFIED})\s*(?:${COLUMN_LIST})?${FK_OPTIONS}`,
	'i'
);
const LEADING_IDENT = new RegExp(String.raw`^\s*(${IDENT})`);

interface RawTableRef {
	db: string | null;
	table: string;
}
interface RawConstraint {
	resource: 'constraint';
	constraint: string | null;
	constraint_type: 'FOREIGN KEY';
	definition: { type: 'column_ref'; column: string }[];
	reference_definition: { table: RawTableRef[]; definition: { type: 'column_ref'; column: string }[] };
}

function unquote(ident: string): string {
	const trimmed = ident.trim();
	if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/** 拆開 `db.schema.table`，回傳 parser 慣用的 `{db, table}`（db 欄位放的是 schema）。 */
function tableRef(qualified: string): RawTableRef {
	const parts = qualified.match(new RegExp(IDENT, 'g'))?.map(unquote) ?? [qualified];
	const table = parts[parts.length - 1]!;
	const schema = parts.length >= 2 ? parts[parts.length - 2]! : null;
	return { db: schema, table };
}

function columnRefs(list: string): { type: 'column_ref'; column: string }[] {
	return list
		.split(',')
		.map((c) => unquote(c.replace(/\s+(?:ASC|DESC)\s*$/i, '')))
		.filter((c) => c.length > 0)
		.map((column) => ({ type: 'column_ref', column }));
}

function constraint(name: string | undefined, source: string, target: string, targetColumns: string): RawConstraint {
	return {
		resource: 'constraint',
		constraint: name ? unquote(name) : null,
		constraint_type: 'FOREIGN KEY',
		definition: columnRefs(source),
		reference_definition: { table: [tableRef(target)], definition: columnRefs(targetColumns) }
	};
}

/**
 * 找到跟 `open` 位置的 `(` 配對的 `)`，順便把最外層用逗號切開的每一段回傳。
 * 字串、`[...]`、`"..."`、註解裡的括號跟逗號不算。
 */
function splitTopLevelItems(text: string, open: number): { items: { start: number; end: number }[]; close: number } | null {
	const items: { start: number; end: number }[] = [];
	let depth = 0;
	let itemStart = open + 1;
	for (let i = open; i < text.length; i++) {
		const ch = text[i];
		if (ch === "'" || ch === '"' || ch === '[') {
			const closer = ch === '[' ? ']' : ch;
			let j = i + 1;
			while (j < text.length && text[j] !== closer) j++;
			i = j;
			continue;
		}
		if (ch === '-' && text[i + 1] === '-') {
			const end = text.indexOf('\n', i);
			i = end === -1 ? text.length : end;
			continue;
		}
		if (ch === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2);
			i = end === -1 ? text.length : end + 1;
			continue;
		}
		if (ch === '(') depth++;
		else if (ch === ')') {
			depth--;
			if (depth === 0) {
				items.push({ start: itemStart, end: i });
				return { items, close: i };
			}
		} else if (ch === ',' && depth === 1) {
			items.push({ start: itemStart, end: i });
			itemStart = i + 1;
		}
	}
	return null;
}

export type TsqlForeignKeyResult =
	/** 這條敘述本身就是外鍵（或只是啟用約束），不用交給 parser。 */
	| { kind: 'handled'; nodes: unknown[] }
	/** 拿掉外鍵子句後的文字交給 parser，解析出的 CREATE TABLE 節點再用 `attach` 補回外鍵。 */
	| { kind: 'createTable'; text: string; attach: (node: unknown) => void }
	| { kind: 'unchanged' };

export function extractTsqlForeignKeys(statement: string): TsqlForeignKeyResult {
	const alter = ALTER_ADD_FK.exec(statement);
	if (alter) {
		const [, table, name, source, target, targetColumns] = alter;
		return {
			kind: 'handled',
			nodes: [
				{
					type: 'alter',
					table: [tableRef(table!)],
					expr: [{ action: 'add', resource: 'constraint', create_definitions: constraint(name, source!, target!, targetColumns!) }]
				}
			]
		};
	}
	if (ALTER_CHECK_CONSTRAINT.test(statement)) return { kind: 'handled', nodes: [] };

	const head = CREATE_TABLE_HEAD.exec(statement);
	if (!head) return { kind: 'unchanged' };
	const split = splitTopLevelItems(statement, head[0].length - 1);
	if (!split) return { kind: 'unchanged' };

	const foreignKeys: RawConstraint[] = [];
	const kept: string[] = [];
	let changed = false;
	for (const { start, end } of split.items) {
		const item = statement.slice(start, end);
		const tableLevel = TABLE_LEVEL_FK.exec(item);
		if (tableLevel) {
			const [, name, source, target, targetColumns] = tableLevel;
			foreignKeys.push(constraint(name, source!, target!, targetColumns!));
			changed = true;
			continue;
		}
		const columnLevel = COLUMN_LEVEL_FK.exec(item);
		const column = LEADING_IDENT.exec(item)?.[1];
		if (columnLevel && column) {
			const [, name, target, targetColumns] = columnLevel;
			// `REFERENCES t` 沒寫欄位時指的是對方的主鍵，這裡不知道是哪個欄位：子句照樣拿掉讓表能解析，但不畫這條關聯。
			if (targetColumns !== undefined) foreignKeys.push(constraint(name, column, target!, targetColumns));
			kept.push(item.slice(0, columnLevel.index) + item.slice(columnLevel.index + columnLevel[0].length));
			changed = true;
			continue;
		}
		kept.push(item);
	}
	if (!changed) return { kind: 'unchanged' };

	const text = statement.slice(0, head[0].length) + kept.join(',') + statement.slice(split.close);
	return {
		kind: 'createTable',
		text,
		attach: (node) => {
			const create = node as { type?: string; keyword?: string; create_definitions?: unknown[] | null };
			if (create.type !== 'create' || create.keyword !== 'table') return;
			create.create_definitions = [...(create.create_definitions ?? []), ...foreignKeys];
		}
	};
}
