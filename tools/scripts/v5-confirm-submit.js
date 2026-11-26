(async () => {
  const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === '确认交卷');
  if (btn) btn.click();
  await new Promise((r) => setTimeout(r, 2500));
  return document.body.innerText.slice(0, 700);
})()
