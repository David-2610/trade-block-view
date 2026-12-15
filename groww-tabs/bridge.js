// Accept one request during a real modified click, never unsolicited page messages.
if (['/', '/app', '/app/orderblock'].includes(location.pathname)) {
  function arm(event) {
    if (!event.isTrusted || !(event.metaKey || event.ctrlKey) || event.button !== 0) return;
    document.addEventListener('ob-groww-open', openStock, { once: true });
    setTimeout(() => document.removeEventListener('ob-groww-open', openStock), 0);
  }
  window.addEventListener('click', arm, true);
  window.addEventListener('pointerup', arm, true);

  async function openStock(event) {
    const { symbol, isin, id } = event.detail || {};
    if (!symbol || !isin || !id) return;
    event.preventDefault();
    let opened = false;
    try {
      const query = new URLSearchParams({ symbol, isin });
      const response = await fetch('/api/groww/terminal?' + query, { redirect: 'error' });
      if (response.ok) {
        const { url } = await response.json();
        if (url) opened = await chrome.runtime.sendMessage({ url });
      }
    } catch {
      // Report failure to the initiating card without opening a fallback destination.
    }
    document.dispatchEvent(new CustomEvent('ob-groww-result-' + id, { detail: opened }));
  }
}
