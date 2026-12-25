const BASE_URL = (process.env.REACT_APP_API_URL || '').replace(/\/$/, '');
let tabToken = null;
const TIMEOUT_MS = 120_000; // 120 s — LLM calls can be slow but shouldn't hang forever

/** fetch() with a hard timeout. Throws a readable error on timeout or network failure. */
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const external = options.signal;
  const cancel = () => controller.abort();
  if (external?.aborted) cancel();
  else external?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, TIMEOUT_MS);
  try {
    const headers = new Headers(options.headers);
    if (tabToken) headers.set('Authorization', `Bearer ${tabToken}`);
    return await fetch(url, { ...options, headers, credentials: 'include', signal: controller.signal });
  } catch (err) {
    if (external?.aborted) throw err;
    if (err.name === 'AbortError') {
      throw new Error('Request timed out — the backend is taking too long to respond. It may be busy or unresponsive.');
    }
    throw new Error(`Network error — could not reach the backend (${err.message}). Is it running?`);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', cancel);
  }
}

const authHeaders = (extra = {}) => extra;

// ── Auth ──────────────────────────────────────────────────────
export async function login(email, password) {
  const body = new URLSearchParams({ username: email, password });
  const res = await fetchWithTimeout(`${BASE_URL}/auth/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error('Invalid email or password');
  const session = await fetchWithTimeout(`${BASE_URL}/auth/session`);
  if (session.ok) return session.json();
  if (session.status !== 401) throw new Error('Could not check the session.');
  // Some browsers block cross-site cookies. A tab-only bearer preserves access
  // without persisting a credential in browser storage.
  const fallback = await fetchWithTimeout(`${BASE_URL}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
  });
  if (!fallback.ok) throw new Error('Could not start a browser session.');
  tabToken = (await fallback.json()).access_token;
}

export async function hasSession() {
  localStorage.removeItem('lipi_token');
  return Boolean(tabToken) || (await fetchWithTimeout(`${BASE_URL}/auth/session`)).ok;
}

export async function register(email, password) {
  const res = await fetchWithTimeout(`${BASE_URL}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.detail || 'Registration failed');
  }
  return res.json();
}

export async function logout() {
  const res = await fetchWithTimeout(`${BASE_URL}/auth/session`, { method: 'DELETE' });
  if (!res.ok && !tabToken) throw new Error('Could not sign out.');
  tabToken = null;
}

// ── Documents ─────────────────────────────────────────────────
export async function fetchDocuments() {
  const res = await fetchWithTimeout(`${BASE_URL}/documents`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to load documents');
  return res.json();
}

export async function uploadDocument(file) {
  const form = new FormData();
  form.append('file', file);
  const res = await fetchWithTimeout(`${BASE_URL}/upload`, {
    method: 'POST',
    body: form,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Upload failed');
  }
  return res.json(); // { document_id, filename, cloud_url, page_count, chunk_count }
}

export async function deleteDocument(documentId) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to delete document');
  return res.json();
}

export async function renameDocument(documentId, filename) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}`, {
    method: 'PATCH', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ filename }),
  });
  if (!res.ok) throw new Error('Failed to rename document');
  return res.json();
}

export async function bulkDeleteDocuments(documentIds) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/bulk-delete`, {
    method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ document_ids: documentIds }),
  });
  if (!res.ok) throw new Error('Failed to delete selected documents');
  return res.json();
}

export async function fetchDocumentStatus(documentId) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/status`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to get document status');
  return res.json();
}

export async function retryDocument(documentId) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/retry`, { method: 'POST', headers: authHeaders() });
  if (!res.ok) { const body = await res.json().catch(() => ({})); throw new Error(body.detail || 'Failed to retry document'); }
  return res.json();
}

export async function fetchDocumentFile(documentId, versionId) {
  const query = versionId ? `?version_id=${encodeURIComponent(versionId)}` : '';
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/file${query}`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to load PDF from cloud storage');
  return res.blob();
}

export async function fetchAnnotations(documentId) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/annotations`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to load annotations');
  return res.json();
}

export async function createAnnotation(documentId, annotation) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/annotations`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(annotation),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Failed to save annotation');
  }
  return res.json();
}

export async function deleteAnnotation(documentId, annotationId) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/annotations/${annotationId}`, {
    method: 'DELETE', headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to delete annotation');
}

export async function updateAnnotation(documentId, annotationId, update) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/annotations/${annotationId}`, {
    method: 'PATCH',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(update),
  });
  if (!res.ok) throw new Error('Failed to update annotation');
  return res.json();
}

export async function exportAnnotations(documentId) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/export`, {
    method: 'POST', headers: authHeaders(),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Failed to export annotated PDF');
  }
  return res.json();
}

export async function fetchDocumentVersions(documentId) {
  const res = await fetchWithTimeout(`${BASE_URL}/documents/${documentId}/versions`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to load document versions');
  return res.json();
}

export async function fetchUsage() {
  const res = await fetchWithTimeout(`${BASE_URL}/usage`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to load usage');
  return res.json();
}

// ── Chat ──────────────────────────────────────────────────────
/** List all chat sessions for the current user, optionally filtered by documentId. */
export async function fetchChatSessions(documentId, documentVersionId = null) {
  const url = documentId
    ? `${BASE_URL}/chat/sessions?document_id=${encodeURIComponent(documentId)}${documentVersionId ? `&document_version_id=${encodeURIComponent(documentVersionId)}` : ''}`
    : `${BASE_URL}/chat/sessions`;
  const res = await fetchWithTimeout(url, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to load chat sessions');
  return res.json(); // [{ id, document_id, title, created_at, updated_at }, ...]
}

/** Fetch all messages belonging to a chat session (ordered oldest→newest). */
export async function fetchSessionMessages(sessionId) {
  const res = await fetchWithTimeout(`${BASE_URL}/chat/sessions/${sessionId}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to load session messages');
  return res.json(); // [{ id, session_id, role, content, created_at }, ...]
}

export async function createChatSession(documentId, documentVersionId = null, signal) {
  const res = await fetchWithTimeout(`${BASE_URL}/chat/sessions`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ document_id: documentId, document_version_id: documentVersionId, title: 'Chat' }), signal,
  });
  if (!res.ok) throw new Error('Failed to create session');
  return res.json(); // { session_id, ... }
}

export async function querySession(sessionId, question) {
  const res = await fetchWithTimeout(`${BASE_URL}/chat/sessions/${sessionId}/query`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ question }),
  });
  if (!res.ok) throw new Error('Query failed');
  return res.json(); // { answer, sources }
}

export async function streamSessionQuery(sessionId, question, onEvent, signal) {
  const res = await fetchWithTimeout(`${BASE_URL}/chat/sessions/${sessionId}/query/stream`, {
    method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'text/event-stream' }), body: JSON.stringify({ question }), signal,
  });
  if (!res.ok || !res.body) throw new Error('Query failed');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let completed = false;
  const abort = () => reader.cancel().catch(() => {});
  if (signal?.aborted) await abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, TIMEOUT_MS);
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const packets = buffer.split('\n\n');
      buffer = packets.pop() || '';
      for (const packet of packets) {
        const event = packet.match(/^event: (.+)$/m)?.[1] || 'message';
        const data = packet.match(/^data: (.+)$/m)?.[1];
        if (event === 'completed') completed = true;
        if (data) onEvent(event, JSON.parse(data));
      }
      if (done) break;
    }
    if (!completed && !signal?.aborted) throw new Error('The response stream ended before it completed.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
