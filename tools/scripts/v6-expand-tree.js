(async () => {
  const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('言语理解') && (b.textContent || '').includes('已答'));
  if (btn) btn.click();
  await new Promise((r) => setTimeout(r, 600));
  const expanded = document.body.innerText.includes('知识点') && document.body.innerText.match(/主旨概括|\d+% · \d+ 题/);
  return JSON.stringify({ clicked: !!btn, expanded: expanded ? document.body.innerText.slice(0, 500) : 'not expanded' });
})()
