(async () => {
  const badges = Array.from(document.querySelectorAll('span.rounded-full.border.h-8')).map((el) => ({ letter: el.textContent, cls: el.className }));
  const press = (key, extra = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
  press('Enter', { ctrlKey: true });
  await new Promise((r) => setTimeout(r, 600));
  const dialog = document.body.innerText.match(/还有 \d+ 题未作答[^\n]*/);
  return { badges, dialog: dialog ? dialog[0] : null };
})()
