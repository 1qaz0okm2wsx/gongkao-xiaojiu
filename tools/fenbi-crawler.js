(async () => {
  const cap = 'http://127.0.0.1:8788';
  const list = await fetch(cap + '/pending.json').then((r) => r.json());
  const subject = list.length > 0 && list[0].subject === 'xingce' ? 'xingce' : 'shenlun';
  document.title = 'FENBI_CRAWL_START ' + subject;
  let done = 0;
  let ok = 0;
  const failed = [];
  const post = (path, body) =>
    fetch(cap + path, { method: 'POST', body }).then(async (r) => {
      if (!r.ok) throw new Error(await r.text());
      return r.text();
    });
  const log = (text) => post('/log', '[' + subject + '] ' + text).catch(() => {});

  async function getJson(url) {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) {
      const error = new Error('HTTP ' + r.status);
      error.status = r.status;
      throw error;
    }
    return r.json();
  }

  async function one(p) {
    const id = p.paperId;
    try {
      if (subject === 'xingce') {
        const info = await getJson('https://tiku.fenbi.com/api/xingce/papers/' + id);
        const checkId = info.encodeCheckInfo || info.checkId || '';
        if (!checkId) throw new Error('no checkId');
        const sol = await getJson(
          'https://tiku.fenbi.com/api/xingce/universal/auth/solutions?type=7&id=' +
            id +
            '&checkId=' +
            encodeURIComponent(checkId)
        );
        if (!sol || !Array.isArray(sol.solutions) || sol.solutions.length === 0) {
          throw new Error('no solutions');
        }
        const ids = sol.solutions.map((q) => q.id).join(',');
        let keypoints = null;
        try {
          keypoints = await getJson('https://tiku.fenbi.com/api/xingce/solution/keypoints?ids=' + ids);
        } catch (error) {
          await log('keypoints failed ' + id + ' ' + (error && error.message ? error.message : String(error)));
        }
        await post('/paper?paperId=' + id, JSON.stringify({ paperId: id, info, solutions: sol, keypoints }));
      } else {
        const info = await getJson('https://tiku.fenbi.com/api/shenlun/papers/' + id);
        const checkId = info.encodeCheckInfo || info.checkId || '';
        if (!checkId) throw new Error('no checkId');
        const sol = await getJson(
          'https://tiku.fenbi.com/api/shenlun/universal/auth/solutions?type=7&id=' +
            id +
            '&checkId=' +
            encodeURIComponent(checkId)
        );
        if (!sol || !Array.isArray(sol.solutions) || sol.solutions.length === 0) {
          throw new Error('no solutions');
        }
        await post('/paper?paperId=' + id, JSON.stringify({ paperId: id, info, solutions: sol }));
      }
      ok += 1;
    } catch (e) {
      failed.push(String(id) + ':' + (e && e.message ? e.message : String(e)));
      await log('FAIL ' + id + ' ' + (e && e.message ? e.message : String(e)));
    }
    done += 1;
    document.title =
      'FENBI_CRAWL ' + subject + ' ' + done + '/' + list.length + ' ok ' + ok + ' fail ' + failed.length;
  }

  // 登录态预检：任一题详情 401/403 时直接给出明确失败原因，避免整批空跑。
  if (list.length > 0) {
    const probe = list[0];
    const probeUrl =
      subject === 'xingce'
        ? 'https://tiku.fenbi.com/api/xingce/papers/' + probe.paperId
        : 'https://tiku.fenbi.com/api/shenlun/papers/' + probe.paperId;
    const r = await fetch(probeUrl, { credentials: 'include' });
    if (r.status === 401 || r.status === 403) {
      await post(
        '/summary',
        JSON.stringify({
          subject,
          done: 0,
          ok: 0,
          failed: ['LOGIN_REQUIRED:HTTP ' + r.status],
          loginRequired: true
        })
      );
      document.title = 'FENBI_CRAWL_LOGIN_REQUIRED ' + subject;
      await log('login required (HTTP ' + r.status + ')，请在该 Edge 标签页登录粉笔');
      return;
    }
  }

  await log('start pending=' + list.length);
  let cursor = 0;
  const workers = [0, 1, 2, 3].map(async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      await one(list[index]);
    }
  });
  await Promise.all(workers);
  await post('/summary', JSON.stringify({ subject, done, ok, failed }));
  document.title =
    'FENBI_CRAWL_DONE ' + subject + ' ' + done + '/' + list.length + ' ok ' + ok + ' fail ' + failed.length;
})().catch((e) => {
  document.title = 'FENBI_CRAWL_ERR ' + (e && e.message ? e.message : String(e));
});
