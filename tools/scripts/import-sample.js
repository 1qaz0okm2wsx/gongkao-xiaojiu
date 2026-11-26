(async () => {
  const path = 'C:/Users/lmh12/Desktop/公考小究/gongkao-app/samples/示例题库.json';
  const parsed = await window.api.invoke('import:parseFile', { path });
  const summary = await window.api.invoke('import:execute', { stagingToken: parsed.stagingToken, strategy: 'skip' });
  const overview = await window.api.invoke('analytics:overview', {});
  return { totalCount: parsed.totalCount, parseErrors: parsed.parseErrors, summary, overview };
})()
