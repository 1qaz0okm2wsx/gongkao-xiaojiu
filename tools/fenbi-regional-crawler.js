(async () => {
  document.title = 'CRAWL_START';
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

  async function one(p) {
    const id = p.paperId;
    try {
      const info = await fetch('https://tiku.fenbi.com/api/xingce/papers/' + id, {
        credentials: 'include'
      }).then((r) => r.json());
      if (!info || !info.encodeCheckInfo) throw new Error('no checkId');
      const sol = await fetch(
        'https://tiku.fenbi.com/api/xingce/universal/auth/solutions?type=7&id=' +
          id +
          '&checkId=' +
          encodeURIComponent(info.encodeCheckInfo),
        { credentials: 'include' }
      ).then((r) => r.json());
      if (!sol || !Array.isArray(sol.solutions) || sol.solutions.length === 0) {
        throw new Error('no solutions');
      }
      const ids = sol.solutions.map((q) => q.id).join(',');
      const kp = await fetch('https://tiku.fenbi.com/api/xingce/solution/keypoints?ids=' + ids, {
        credentials: 'include'
      }).then((r) => r.json());
      await post(
        '/paper?paperId=' + id,
        JSON.stringify({ paperId: id, info, solutions: sol, keypoints: kp })
      );
      const pdf = await fetch('https://urlimg.fenbi.com/api/pdf/tiku/xingce/paper/' + id, {
        credentials: 'include'
      });
      if (!pdf.ok) throw new Error('pdf HTTP ' + pdf.status);
      const blob = await pdf.blob();
      if (blob.size < 100000) throw new Error('pdf too small ' + blob.size);
      await post('/pdf?paperId=' + id, blob);
      ok += 1;
    } catch (e) {
      failed.push(String(id) + ':' + (e && e.message ? e.message : String(e)));
    }
    done += 1;
    document.title = 'CRAWL ' + done + '/' + list.length + ' ok ' + ok + ' fail ' + failed.length;
  }

  let cursor = 0;
  const workers = [0, 1, 2, 3, 4, 5].map(async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      await one(list[index]);
    }
  });
  await Promise.all(workers);
  await post('/summary', JSON.stringify({ done, ok, failed }));
  document.title = 'CRAWL_DONE ' + done + '/' + list.length + ' ok ' + ok + ' fail ' + failed.length;
})().catch((e) => { document.title = 'CRAWL_ERR ' + (e && e.message ? e.message : String(e)); });