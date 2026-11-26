(async () => {
  const res = await window.api.invoke('paper:composeAndStart', {
    mode: 'module_balance',
    moduleCounts: { verbal: 3, quantitative: 3, judgment: 3, data_analysis: 3, common_knowledge: 4, political_theory: 1 },
    excludeRecentDays: 0
  });
  return res;
})()

