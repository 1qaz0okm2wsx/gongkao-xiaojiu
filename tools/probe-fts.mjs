// Probe FTS5 tokenizer behaviour for Chinese substring search (run with Node + better-sqlite3).
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(import.meta.url);
const binding = resolve(process.argv[2] ?? 'node_modules/better-sqlite3/build/Release/node/better_sqlite3.node');
const Database = require(resolve('gongkao-app/node_modules/better-sqlite3'));

const text = '中心理解题的做法是找主旨句。资料分析要看时间、增长率，Then compare English words like GDP growth.';
const db = new Database(':memory:', { nativeBinding: binding });
console.log('sqlite', db.prepare('select sqlite_version() v').get().v);
for (const tok of ['unicode61', "trigram"]) {
  db.exec(`CREATE VIRTUAL TABLE t_${tok.slice(0, 4)} USING fts5(content, tokenize='${tok}')`);
  const table = `t_${tok.slice(0, 4)}`;
  db.prepare(`INSERT INTO ${table} (content) VALUES (?)`).run(text);
  const rows = ['中心理解', '心理', '找主旨', '资料分析', 'growth', 'English words', 'GDP'].map((kw) => {
    let fts = 'ERR';
    try {
      fts = db.prepare(`SELECT count(*) c FROM ${table} WHERE ${table} MATCH ?`).get(`"${kw}"`).c;
    } catch (e) {
      fts = `ERR(${e.message.slice(0, 40)})`;
    }
    const like = db.prepare(`SELECT count(*) c FROM ${table} WHERE content LIKE ?`).get(`%${kw}%`).c;
    return `${kw.padEnd(14)} fts=${String(fts).padEnd(6)} like=${like}`;
  });
  console.log(`--- ${tok} ---\n${rows.join('\n')}`);
}
// 2-char keyword with trigram: can MATCH without quotes? (expected: no)
try {
  console.log('trigram 2-char unquoted:', db.prepare(`SELECT count(*) c FROM t_tri WHERE t_tri MATCH '资料'`).get().c);
} catch (e) {
  console.log('trigram 2-char unquoted error:', e.message);
}
