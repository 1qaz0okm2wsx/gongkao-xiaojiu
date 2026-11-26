(async () => {
  const sid = '945354b8-b4db-47b3-8a91-b74083c52dd8';
  const pace = async (n = 2) => {
    for (let i = 0; i < n; i += 1) await window.api.invoke('session:summary', { id: sid });
  };
  const press = (key) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const header = () => {
    const t = (document.querySelector('main') ?? document.body).innerText;
    const m = t.match(/(单选题|多选题|判断题|填空题|主观题|申论题)/);
    const idx = t.match(/第 (\d+) \/ 全卷/);
    return { type: m ? m[1] : '未知', no: idx ? Number(idx[1]) : -1 };
  };
  location.hash = `#/practice/${sid}`;
  for (let i = 0; i < 30 && header().no < 0; i += 1) await pace(2);
  await pace(3);
  const log = [`进入新会话定位第 ${header().no} 题`];
  // 答前两题：单选即提交
  for (let i = 0; i < 2; i += 1) {
    const { type } = header();
    if (type === '单选题') press('b');
    else if (type === '判断题') press('b');
    else if (type === '多选题') { press('a'); await pace(); press('Enter'); }
    else log.push(`${header().no}:${type}:第${i + 1}题非选择题`);
    await pace(3);
    press('ArrowRight');
    await pace(3);
  }
  // 离开到首页，再回来 → 应定位到第 3 题（第一个未提交）
  location.hash = '#/home';
  await pace(3);
  location.hash = `#/practice/${sid}`;
  for (let i = 0; i < 30 && header().no < 0; i += 1) await pace(2);
  await pace(3);
  log.push(`回到会话后定位第 ${header().no} 题`);
  return { log, head: document.body.innerText.slice(0, 150) };
})()
