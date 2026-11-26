(async () => {
  const pace = async (n = 2) => {
    for (let i = 0; i < n; i += 1) {
      await window.api.invoke('session:summary', { id: 'b783d592-1a4e-4a73-8f58-07812375332e' });
    }
  };
  const press = (key) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const header = () => {
    const t = (document.querySelector('main') ?? document.body).innerText;
    const m = t.match(/(单选题|多选题|判断题|填空题|主观题|申论题)/);
    const idx = t.match(/第 (\d+) \/ 全卷/);
    return { type: m ? m[1] : '未知', no: idx ? Number(idx[1]) : -1 };
  };
  if (!location.hash.includes('/practice/')) {
    location.hash = '#/practice/b783d592-1a4e-4a73-8f58-07812375332e';
  }
  // 等会话恢复（定位到第一个未提交题）
  for (let i = 0; i < 30 && header().no < 0; i += 1) await pace(2);
  await pace(3);
  const log = [`恢复定位到第 ${header().no} 题`];
  let guard = 0;
  while (guard < 40) {
    guard += 1;
    const { type, no } = header();
    if (no < 0) break;
    if (type === '多选题') {
      press('a');
      await pace();
      press('d');
      await pace();
      press('Enter');
    } else if (type === '判断题') {
      press('b');
    } else if (type === '单选题') {
      press(no === 15 ? 'b' : 'c');
    } else {
      log.push(`${no}:${type}:跳过`);
    }
    await pace(3);
    if (no >= 17) break;
    press('ArrowRight');
    await pace(3);
  }
  const summary = await window.api.invoke('session:summary', { id: 'b783d592-1a4e-4a73-8f58-07812375332e' });
  return { log, summary, head: document.body.innerText.slice(0, 200) };
})()
