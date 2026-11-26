(async () => {
  const btn = document.querySelector('button[title^="设置（字号"]');
  if (btn) btn.click();
  await new Promise((r) => setTimeout(r, 500));
  return btn ? 'opened' : 'no settings button';
})()
