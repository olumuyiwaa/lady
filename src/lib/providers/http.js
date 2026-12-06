/** fetch with a timeout and a readable error; shared by the HTTP-API providers. */
async function postJson(url, { headers, body, timeoutMs = 15000, label }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctrl.signal });
  } catch (e) {
    throw new Error(`${label} request failed: ${e.name === 'AbortError' ? 'timed out' : e.message}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = (data && (data.message || data.error || data.code)) || text.slice(0, 200) || res.statusText;
    const err = new Error(`${label} responded ${res.status}: ${detail}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

module.exports = { postJson };
