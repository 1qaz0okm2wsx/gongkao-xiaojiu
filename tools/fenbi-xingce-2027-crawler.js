(async () => {
  document.title = 'XINGCE2027_CRAWL_START';
  const cap = 'http://127.0.0.1:8788';
  const list = await fetch(cap + '/pending.json').then((r) => r.json());
  let done = 0;
  let ok = 0;
  const failed = [];
  const post = (path, body) =>
    fetch(cap + path, { method: 'POST', body }).then(async (r) => {
      if (!r.ok) throw new Error(await r.text());
      return r.text();
    });
  const log = (text) => post('/log', 'xingce2027 | ' + text).catch(() => {});

  async function getJson(url) {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  async function one(p) {
    const id = p.paperId;
    try {
      const info = await getJson('https://tiku.fenbi.com/api/xingce/papers/' + id);
      const checkId = info.encodeCheckInfo || info.checkId || '';
      if (!checkId) throw new Error('no checkId');
      const sol = await getJson(
        'https://tiku.fenbi.com/api/xingce/universal/auth/solutions?type=7&id=' + id + '&checkId=' + encodeURIComponent(checkId)
      );
      if (!sol || !Array.isArray(sol.solutions) || sol.solutions.length === 0) throw new Error('no solutions');
      const ids = sol.solutions.map((q) => q.id).join(',');
      let kp = null;
      try {
        kp = await getJson('https://tiku.fenbi.com/api/xingce/solution/keypoints?ids=' + ids);
      } catch (error) {
        await log('keypoints failed ' + id + ' ' + (error && error.message ? error.message : String(error)));
      }
      if (!p.hasJson) {
        await post('/paper?paperId=' + id, JSON.stringify({ paperId: id, info, solutions: sol, keypoints: kp }));
        ok += 1;
      }
    } catch (e) {
      failed.push(String(id) + ':' + (e && e.message ? e.message : String(e)));
      await log('FAIL ' + id + ' ' + (e && e.message ? e.message : String(e)));
    }
    done += 1;
    document.title = 'XINGCE2027_CRAWL ' + done + '/' + list.length + ' ok ' + ok + ' fail ' + failed.length;
  }

  await log('start pending=' + list.length);
  for (const p of list) await one(p);
  await post('/summary', JSON.stringify({ done, ok, failed }));
  document.title = 'XINGCE2027_CRAWL_DONE ' + done + '/' + list.length + ' ok ' + ok + ' fail ' + failed.length;
})().catch((e) => {
  document.title = 'XINGCE2027_CRAWL_ERR ' + (e && e.message ? e.message : String(e));
});
