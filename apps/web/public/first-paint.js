(() => {
  let theme = 'system';
  try { theme = localStorage.getItem('stelaxis.theme') || 'system'; } catch { /* Use the system choice. */ }
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
})();