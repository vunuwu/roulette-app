// Вставьте ссылки на документы между кавычками и сохраните файл.
const legalLinks = {
  terms: '', // Пользовательское соглашение
  privacy: '' // Политика конфиденциальности
};

const footer = document.createElement('footer');
footer.setAttribute('aria-label', 'Правовые документы');
footer.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;margin:24px 0 16px';
for (const [label, url] of [['Пользовательское соглашение', legalLinks.terms], ['Политика конфиденциальности', legalLinks.privacy]]) {
  const item = document.createElement(url ? 'a' : 'span');
  item.textContent = label;
  item.style.cssText = 'flex:1 1 150px;padding:12px;border:1px solid rgba(225,255,246,.15);border-radius:14px;background:rgba(215,255,240,.07);color:#d8eee4;text-align:center;text-decoration:none;font-size:12px;box-sizing:border-box';
  if (url) { item.href = url; item.target = '_blank'; item.rel = 'noopener noreferrer'; }
  footer.appendChild(item);
}
document.querySelector('main').appendChild(footer);
