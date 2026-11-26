(async () => {
  const press = (key, extra = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
  const pace = (n = 3) => new Promise((r) => setTimeout(r, n * 350));
  // 答前两题（单选 c / 单选 a），第三题只标记不确定
  press('c');
  await pace();
  press('ArrowRight');
  await pace();
  press('a');
  await pace();
  press('ArrowRight');
  await pace();
  press('?');
  await pace();
  const summary = await window.api.invoke('session:summary', { id: location.hash.split('/').pop() });
  return JSON.stringify({ summary, head: document.body.innerText.slice(0, 120) });
})()
