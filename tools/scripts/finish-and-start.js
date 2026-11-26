(async () => {
  const sid = 'b783d592-1a4e-4a73-8f58-07812375332e';
  // 1) 交卷（主进程校正总用时）
  const finished = await window.api.invoke('session:finish', { sessionId: sid });
  // 2) 另起一个新会话验证「恢复定位到第一个未提交题」：前两题作答后离开
  const started = await window.api.invoke('paper:composeAndStart', {
    mode: 'module_balance',
    moduleCounts: { verbal: 2, quantitative: 1, judgment: 1, common_knowledge: 2 },
    excludeRecentDays: 0
  });
  return { finished, newSessionId: started.sessionId };
})()
