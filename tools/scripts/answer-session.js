(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (key, extra = {}) =>
    window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
  const header = () => {
    const main = document.querySelector('main') ?? document.body;
    const t = main.innerText;
    const m = t.match(/(单选题|多选题|判断题|填空题|主观题|申论题)/);
    return m ? m[1] : '未知';
  };
  const log = [];
  for (let i = 0; i < 17; i += 1) {
    const type = header();
    if (type === '多选题') {
      press('a');
      await sleep(150);
      press('d');
      await sleep(150);
      press('Enter');
    } else if (type === '判断题') {
      press('b');
    } else if (type === '单选题') {
      // 第 1、2 题答对（B、A），其余故意选 C 制造错题；第 12 题（资料分析）选 B
      press(i === 0 ? 'b' : i === 1 ? 'a' : i === 11 ? 'b' : 'c');
    } else {
      log.push(`${i + 1}:${type}:跳过`);
    }
    await sleep(450);
    if (i < 16) {
      press('ArrowRight');
      await sleep(350);
    }
  }
  const summary = await window.api.invoke('session:summary', { id: 'b783d592-1a4e-4a73-8f58-07812375332e' });
  return { log, summary };
})()
