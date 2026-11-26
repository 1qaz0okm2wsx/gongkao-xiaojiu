(async () => {
  const press = (key, extra = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
  press('c');
  await new Promise((r) => setTimeout(r, 1500));
  return document.body.innerText.slice(0, 900);
})()
