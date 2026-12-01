(async () => {
  document.title = 'SHENLUN_CRAWL_START';
  const cap = 'http://127.0.0.1:8788';
  // 按要求：先只下载 JSON 源文件，原卷 PDF 之后由本地 JSON 渲染，避免粉笔 PDF 接口限频。
  const FETCH_PDF = false;
  const list = await fetch(cap + '/pending.json').then((r) => r.json());
  let done = 0;
  let ok = 0;
  let pdfOk = 0;
  const failed = [];
  const post = (path, body) =>
    fetch(cap + path, { method: 'POST', body }).then(async (r) => {
      if (!r.ok) throw new Error(await r.text());
      return r.text();
    });
  const log = (text) => post('/log', document.origin + ' | ' + text).catch(() => {});

  async function getJson(url) {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  async function fetchInfo(id) {
    const urls = [
      'https://tiku.fenbi.com/api/shenlun/papers/' + id,
      'https://www.fenbi.com/api/shenlun/papers/' + id
    ];
    let lastError = null;
    for (const url of urls) {
      try {
        return await getJson(url);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('info failed');
  }

  async function fetchSolutions(id, checkId) {
    const base =
      'https://tiku.fenbi.com/api/shenlun/universal/auth/solutions?type=7&id=' +
      id +
      (checkId ? '&checkId=' + encodeURIComponent(checkId) : '');
    const alt =
      'https://www.fenbi.com/api/shenlun/universal/auth/solutions?type=7&id=' +
      id +
      (checkId ? '&checkId=' + encodeURIComponent(checkId) : '');
    let lastError = null;
    for (const url of [base, alt]) {
      try {
        return await getJson(url);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('solutions failed');
  }

  async function one(p) {
    const id = p.paperId;
    try {
      let checkId = '';
      if (!p.hasJson) {
        const info = await fetchInfo(id);
        checkId = info.encodeCheckInfo || info.checkId || '';
        if (!checkId) throw new Error('no checkId');
        const sol = await fetchSolutions(id, checkId);
        if (!sol || !Array.isArray(sol.solutions) || sol.solutions.length === 0) {
          throw new Error('no solutions');
        }
        await post('/paper?paperId=' + id, JSON.stringify({ paperId: id, info, solutions: sol }));
        ok += 1;
      }
      if (FETCH_PDF && !p.hasPdf) {
        const pdf = await fetch(
          'https://urlimg.fenbi.com/api/pdf/tiku/shenlun/paper/' + id + (checkId ? '?checkId=' + encodeURIComponent(checkId) : ''),
          { credentials: 'include' }
        );
        if (!pdf.ok) throw new Error('pdf HTTP ' + pdf.status);
        const blob = await pdf.blob();
        if (blob.size < 20000) throw new Error('pdf too small ' + blob.size);
        await post('/pdf?paperId=' + id, blob);
        pdfOk += 1;
      }
    } catch (e) {
      failed.push(String(id) + ':' + (e && e.message ? e.message : String(e)));
      await log('FAIL ' + id + ' ' + (e && e.message ? e.message : String(e)));
    }
    done += 1;
    document.title =
      'SHENLUN_CRAWL ' + done + '/' + list.length + ' json ' + ok + ' pdf ' + pdfOk + ' fail ' + failed.length;
  }

  await log('start origin=' + document.origin + ' pending=' + list.length + ' login=' + document.cookie.indexOf('user') >= 0);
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
  await post('/summary', JSON.stringify({ done, ok, pdfOk, failed }));
  document.title =
    'SHENLUN_CRAWL_DONE ' + done + '/' + list.length + ' json ' + ok + ' pdf ' + pdfOk + ' fail ' + failed.length;
})().catch((e) => {
  document.title = 'SHENLUN_CRAWL_ERR ' + (e && e.message ? e.message : String(e));
});
