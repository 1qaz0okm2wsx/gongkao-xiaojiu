(async () => {
  const p = await window.api.invoke('import:parseFile', { path: 'C:/Users/lmh12/Desktop/公考小究/gongkao-app/samples/示例题库.json' });
  const s = await window.api.invoke('import:execute', { stagingToken: p.stagingToken, strategy: 'skip' });
  const o = await window.api.invoke('app:info', {});
  const list = await window.api.invoke('question:list', { page: 1, pageSize: 5, filters: {} });
  return { imported: s.imported, failed: s.failed.length, info: o, listTotal: list.total };
})()
