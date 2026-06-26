interface Env {
  BUCKET: R2Bucket;
  DB: D1Database;
  SHARE_SECRET: string;
}

interface Workspace {
  id: string;
  name: string;
  description: string | null;
  share_token: string | null;
  created_at: number;
  updated_at: number;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function nanoid(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(12)))
    .map(b => chars[b % chars.length])
    .join('');
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function err(msg: string, status = 400): Response {
  return json({ error: msg }, status);
}

function cors(res: Response): Response {
  const h = new Headers(res.headers);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type');
  return new Response(res.body, { status: res.status, headers: h });
}

// ─── Router ─────────────────────────────────────────────────────────────────

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));

    const url = new URL(req.url);
    const path = url.pathname;

    // Serve shared workspace (public, no auth)
    if (path.startsWith('/share/')) {
      const token = path.slice(7);
      return cors(await serveShare(token, url, env));
    }

    // API routes
    if (path.startsWith('/api/')) {
      const res = await handleAPI(req, url, path.slice(5), env);
      return cors(res);
    }

    // Frontend
    return new Response(getHTML(), {
      headers: { 'Content-Type': 'text/html;charset=utf-8' },
    });
  },
};

// ─── API handlers ────────────────────────────────────────────────────────────

async function handleAPI(req: Request, url: URL, route: string, env: Env): Promise<Response> {
  const method = req.method;

  // GET /api/workspaces
  if (route === 'workspaces' && method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT * FROM workspaces ORDER BY updated_at DESC'
    ).all<Workspace>();
    return json(rows.results);
  }

  // POST /api/workspaces
  if (route === 'workspaces' && method === 'POST') {
    const body = await req.json<{ name: string; description?: string }>();
    if (!body.name?.trim()) return err('name is required');
    const id = nanoid();
    const now = Date.now();
    await env.DB.prepare(
      'INSERT INTO workspaces (id,name,description,created_at,updated_at) VALUES (?,?,?,?,?)'
    ).bind(id, body.name.trim(), body.description?.trim() || null, now, now).run();
    return json({ id, name: body.name.trim(), description: body.description || null, created_at: now, updated_at: now }, 201);
  }

  // DELETE /api/workspaces/:id
  const wsMatch = route.match(/^workspaces\/([^/]+)$/);
  if (wsMatch && method === 'DELETE') {
    const id = wsMatch[1];
    // Delete all R2 objects under this workspace
    let cursor: string | undefined;
    do {
      const listed = await env.BUCKET.list({ prefix: `${id}/`, cursor, limit: 1000 });
      if (listed.objects.length > 0) {
        await Promise.all(listed.objects.map(o => env.BUCKET.delete(o.key)));
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    await env.DB.prepare('DELETE FROM workspaces WHERE id=?').bind(id).run();
    return json({ ok: true });
  }

  // POST /api/workspaces/:id/share  — generate share token
  const shareMatch = route.match(/^workspaces\/([^/]+)\/share$/);
  if (shareMatch && method === 'POST') {
    const id = shareMatch[1];
    const token = nanoid() + nanoid();
    await env.DB.prepare('UPDATE workspaces SET share_token=?,updated_at=? WHERE id=?')
      .bind(token, Date.now(), id).run();
    return json({ token });
  }

  // DELETE /api/workspaces/:id/share  — revoke share
  if (shareMatch && method === 'DELETE') {
    const id = shareMatch[1];
    await env.DB.prepare('UPDATE workspaces SET share_token=NULL,updated_at=? WHERE id=?')
      .bind(Date.now(), id).run();
    return json({ ok: true });
  }

  // GET /api/workspaces/:id/files
  const filesMatch = route.match(/^workspaces\/([^/]+)\/files$/);
  if (filesMatch && method === 'GET') {
    const id = filesMatch[1];
    const prefix = `${id}/`;
    const listed = await env.BUCKET.list({ prefix, limit: 1000 });
    const files = listed.objects.map(o => ({
      key: o.key,
      name: o.key.slice(prefix.length),
      size: o.size,
      uploaded: o.uploaded.getTime(),
      httpMetadata: o.httpMetadata,
    }));
    return json(files);
  }

  // PUT /api/workspaces/:id/files/:filename  — upload
  const fileMatch = route.match(/^workspaces\/([^/]+)\/files\/(.+)$/);
  if (fileMatch && method === 'PUT') {
    const [, id, filename] = fileMatch;
    const key = `${id}/${filename}`;
    const ct = req.headers.get('Content-Type') || 'application/octet-stream';
    await env.BUCKET.put(key, req.body, { httpMetadata: { contentType: ct } });
    await env.DB.prepare('UPDATE workspaces SET updated_at=? WHERE id=?').bind(Date.now(), id).run();
    return json({ ok: true, key });
  }

  // GET /api/workspaces/:id/files/:filename  — serve file
  if (fileMatch && method === 'GET') {
    const [, id, filename] = fileMatch;
    const key = `${id}/${filename}`;
    const obj = await env.BUCKET.get(key);
    if (!obj) return err('File not found', 404);
    const ct = obj.httpMetadata?.contentType || 'application/octet-stream';
    return new Response(obj.body, {
      headers: {
        'Content-Type': ct,
        'Cache-Control': 'public, max-age=60',
      },
    });
  }

  // DELETE /api/workspaces/:id/files/:filename
  if (fileMatch && method === 'DELETE') {
    const [, id, filename] = fileMatch;
    await env.BUCKET.delete(`${id}/${filename}`);
    return json({ ok: true });
  }

  return err('Not found', 404);
}

// ─── Shared workspace view ───────────────────────────────────────────────────

async function serveShare(token: string, url: URL, env: Env): Promise<Response> {
  const ws = await env.DB.prepare('SELECT * FROM workspaces WHERE share_token=?')
    .bind(token).first<Workspace>();
  if (!ws) return new Response('Not found', { status: 404 });

  // If requesting a specific file inside the share
  const fileParam = url.searchParams.get('file');
  if (fileParam) {
    const key = `${ws.id}/${fileParam}`;
    const obj = await env.BUCKET.get(key);
    if (!obj) return new Response('File not found', { status: 404 });
    const ct = obj.httpMetadata?.contentType || 'application/octet-stream';
    return new Response(obj.body, {
      headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=60' },
    });
  }

  // List files for the share
  const listed = await env.BUCKET.list({ prefix: `${ws.id}/`, limit: 1000 });
  const files = listed.objects.map(o => ({
    name: o.key.slice(ws.id.length + 1),
    size: o.size,
    uploaded: o.uploaded.getTime(),
  }));

  return new Response(getShareHTML(ws, files, url.origin), {
    headers: { 'Content-Type': 'text/html;charset=utf-8' },
  });
}

// ─── Frontend HTML ───────────────────────────────────────────────────────────

function getHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Design Save</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  :root{
    --bg:#0f0f10;--surface:#18181b;--surface2:#27272a;--border:#3f3f46;
    --text:#fafafa;--muted:#a1a1aa;--accent:#6366f1;--accent2:#818cf8;
    --danger:#ef4444;--success:#22c55e;--warn:#f59e0b;
    --radius:8px;--sidebar:280px
  }
  body{background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;height:100vh;display:flex;overflow:hidden}
  /* Sidebar */
  #sidebar{width:var(--sidebar);min-width:var(--sidebar);background:var(--surface);border-right:1px solid var(--border);display:flex;flex-direction:column;height:100vh}
  #sidebar-header{padding:16px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between}
  #sidebar-header h1{font-size:15px;font-weight:700;letter-spacing:-.3px}
  #sidebar-header h1 span{color:var(--accent)}
  .ws-list{flex:1;overflow-y:auto;padding:8px}
  .ws-item{padding:10px 12px;border-radius:var(--radius);cursor:pointer;display:flex;align-items:center;gap:10px;margin-bottom:2px;border:1px solid transparent;transition:all .15s}
  .ws-item:hover{background:var(--surface2)}
  .ws-item.active{background:var(--surface2);border-color:var(--accent)}
  .ws-item .ws-icon{width:32px;height:32px;border-radius:6px;background:var(--accent);display:flex;align-items:center;justify-content:center;font-size:14px;flex-shrink:0}
  .ws-meta{flex:1;min-width:0}
  .ws-meta .ws-name{font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ws-meta .ws-desc{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  /* Main area */
  #main{flex:1;display:flex;flex-direction:column;overflow:hidden}
  #toolbar{padding:12px 16px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:10px;background:var(--surface);min-height:52px}
  #toolbar .ws-title{font-size:15px;font-weight:700;flex:1}
  /* Split pane */
  #content{flex:1;display:flex;overflow:hidden}
  #files-panel{width:260px;min-width:260px;border-right:1px solid var(--border);display:flex;flex-direction:column;background:var(--surface)}
  #files-header{padding:10px 14px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;font-size:12px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.5px}
  #file-list{flex:1;overflow-y:auto;padding:6px}
  .file-item{padding:8px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:8px;margin-bottom:2px;border:1px solid transparent;transition:all .15s}
  .file-item:hover{background:var(--surface2)}
  .file-item.active{background:var(--surface2);border-color:var(--accent)}
  .file-icon{font-size:16px;flex-shrink:0}
  .file-meta{flex:1;min-width:0}
  .file-meta .file-name{font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .file-meta .file-size{font-size:10px;color:var(--muted)}
  .file-actions{display:flex;gap:4px;opacity:0;transition:opacity .15s}
  .file-item:hover .file-actions{opacity:1}
  /* Preview */
  #preview{flex:1;display:flex;flex-direction:column;background:var(--bg);overflow:hidden}
  #preview-bar{padding:8px 14px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:8px;background:var(--surface);font-size:12px;color:var(--muted);min-height:40px}
  #preview-bar .preview-name{font-weight:600;color:var(--text)}
  #preview-frame{flex:1;border:none;background:#fff}
  #preview-empty{flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;color:var(--muted)}
  #preview-empty .big{font-size:48px}
  /* Empty states */
  #empty-ws{flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;color:var(--muted)}
  #empty-ws .big{font-size:56px}
  /* Buttons */
  .btn{padding:6px 14px;border-radius:6px;font-size:13px;font-weight:500;cursor:pointer;border:none;transition:all .15s;display:inline-flex;align-items:center;gap:6px}
  .btn-primary{background:var(--accent);color:#fff}.btn-primary:hover{background:var(--accent2)}
  .btn-ghost{background:transparent;color:var(--text);border:1px solid var(--border)}.btn-ghost:hover{background:var(--surface2)}
  .btn-danger{background:var(--danger);color:#fff}.btn-danger:hover{opacity:.85}
  .btn-sm{padding:4px 10px;font-size:12px}
  .btn-icon{padding:5px;border-radius:6px;background:transparent;border:none;cursor:pointer;color:var(--muted);transition:all .15s;display:inline-flex;align-items:center}
  .btn-icon:hover{background:var(--surface2);color:var(--text)}
  /* Modal */
  .modal-overlay{position:fixed;inset:0;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center;z-index:100;opacity:0;pointer-events:none;transition:opacity .2s}
  .modal-overlay.show{opacity:1;pointer-events:all}
  .modal{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:24px;width:420px;max-width:90vw}
  .modal h2{font-size:16px;font-weight:700;margin-bottom:16px}
  .field{margin-bottom:14px}
  .field label{display:block;font-size:12px;font-weight:600;color:var(--muted);margin-bottom:6px;text-transform:uppercase;letter-spacing:.4px}
  .field input,.field textarea{width:100%;background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:8px 10px;color:var(--text);font-size:13px;outline:none;transition:border-color .15s}
  .field input:focus,.field textarea:focus{border-color:var(--accent)}
  .field textarea{resize:vertical;min-height:70px}
  .modal-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:20px}
  /* Upload zone */
  #upload-zone{margin:8px;border:2px dashed var(--border);border-radius:8px;padding:12px;text-align:center;cursor:pointer;transition:all .2s;color:var(--muted);font-size:12px}
  #upload-zone:hover,#upload-zone.drag{border-color:var(--accent);color:var(--accent);background:rgba(99,102,241,.05)}
  #upload-zone input{display:none}
  /* Share bar */
  .share-box{display:flex;gap:6px;align-items:center;flex:1}
  .share-url{flex:1;background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:5px 8px;color:var(--text);font-size:12px;font-family:monospace;outline:none}
  /* Toast */
  #toast{position:fixed;bottom:24px;right:24px;background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:10px 16px;font-size:13px;z-index:999;opacity:0;transform:translateY(8px);transition:all .25s;pointer-events:none}
  #toast.show{opacity:1;transform:translateY(0)}
  #toast.success{border-color:var(--success);color:var(--success)}
  #toast.error{border-color:var(--danger);color:var(--danger)}
  /* Scrollbars */
  ::-webkit-scrollbar{width:4px;height:4px}
  ::-webkit-scrollbar-track{background:transparent}
  ::-webkit-scrollbar-thumb{background:var(--border);border-radius:2px}
</style>
</head>
<body>

<!-- Sidebar: workspace list -->
<div id="sidebar">
  <div id="sidebar-header">
    <h1>Design<span>Save</span></h1>
    <button class="btn btn-primary btn-sm" onclick="openCreateModal()">+ New</button>
  </div>
  <div class="ws-list" id="ws-list">
    <div style="padding:20px;text-align:center;color:var(--muted);font-size:12px">Loading…</div>
  </div>
</div>

<!-- Main content -->
<div id="main">
  <div id="toolbar">
    <span class="ws-title" id="ws-title">Select a workspace</span>
    <div id="toolbar-actions" style="display:none;align-items:center;gap:8px">
      <div id="share-controls"></div>
      <button class="btn btn-ghost btn-sm" onclick="deleteWorkspace()">🗑 Delete</button>
    </div>
  </div>
  <div id="content">
    <div id="empty-ws" id="main-empty">
      <div class="big">📁</div>
      <div style="font-size:15px;color:var(--text);font-weight:600">No workspace selected</div>
      <div style="font-size:13px">Create or select a workspace from the sidebar</div>
      <button class="btn btn-primary" onclick="openCreateModal()">+ Create Workspace</button>
    </div>
  </div>
</div>

<!-- Create workspace modal -->
<div class="modal-overlay" id="create-modal">
  <div class="modal">
    <h2>New Workspace</h2>
    <div class="field">
      <label>Name</label>
      <input type="text" id="ws-name-input" placeholder="My Design v1" />
    </div>
    <div class="field">
      <label>Description (optional)</label>
      <textarea id="ws-desc-input" placeholder="Landing page for project X…"></textarea>
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" onclick="closeCreateModal()">Cancel</button>
      <button class="btn btn-primary" onclick="createWorkspace()">Create</button>
    </div>
  </div>
</div>

<div id="toast"></div>

<script>
const API = '';
let workspaces = [];
let currentWs = null;
let currentFile = null;
let files = [];

// ── Init ──────────────────────────────────────────────────────────────

async function init() {
  await loadWorkspaces();
}

// ── Workspaces ────────────────────────────────────────────────────────

async function loadWorkspaces() {
  const res = await fetch(API + '/api/workspaces');
  workspaces = await res.json();
  renderSidebar();
}

function renderSidebar() {
  const el = document.getElementById('ws-list');
  if (!workspaces.length) {
    el.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted);font-size:12px">No workspaces yet.<br>Click + New to create one.</div>';
    return;
  }
  el.innerHTML = workspaces.map(w => \`
    <div class="ws-item \${currentWs?.id===w.id?'active':''}" onclick="selectWorkspace('\${w.id}')">
      <div class="ws-icon">📂</div>
      <div class="ws-meta">
        <div class="ws-name">\${esc(w.name)}</div>
        <div class="ws-desc">\${w.description ? esc(w.description) : formatDate(w.updated_at)}</div>
      </div>
    </div>
  \`).join('');
}

async function selectWorkspace(id) {
  currentWs = workspaces.find(w => w.id === id);
  currentFile = null;
  renderSidebar();
  renderMain();
  await loadFiles();
}

function renderMain() {
  const content = document.getElementById('content');
  const title = document.getElementById('ws-title');
  const actions = document.getElementById('toolbar-actions');
  if (!currentWs) {
    title.textContent = 'Select a workspace';
    actions.style.display = 'none';
    content.innerHTML = \`<div id="empty-ws"><div class="big">📁</div><div style="font-size:15px;color:var(--text);font-weight:600">No workspace selected</div><div style="font-size:13px">Create or select a workspace from the sidebar</div><button class="btn btn-primary" onclick="openCreateModal()">+ Create Workspace</button></div>\`;
    return;
  }
  title.textContent = currentWs.name;
  actions.style.display = 'flex';
  renderShareControls();
  content.innerHTML = \`
    <div id="files-panel">
      <div id="files-header">
        <span>Files</span>
        <button class="btn-icon" title="Upload" onclick="document.getElementById('file-upload').click()">＋</button>
      </div>
      <div id="upload-zone" onclick="document.getElementById('file-upload').click()" ondragover="onDragOver(event)" ondrop="onDrop(event)" ondragleave="onDragLeave(event)">
        <input type="file" id="file-upload" multiple onchange="onFileSelect(event)" />
        Drop files here or click to upload
      </div>
      <div id="file-list"><div style="padding:16px;text-align:center;color:var(--muted);font-size:12px">Loading…</div></div>
    </div>
    <div id="preview">
      <div id="preview-bar" style="display:none">
        <span class="preview-name" id="preview-name"></span>
        <span style="flex:1"></span>
        <a id="preview-dl" class="btn btn-ghost btn-sm" download>↓ Download</a>
        <button class="btn btn-ghost btn-sm" onclick="openFullscreen()">⤢ Full</button>
      </div>
      <div id="preview-empty">
        <div class="big">🖼</div>
        <div style="font-size:14px;font-weight:600;color:var(--text)">No file selected</div>
        <div style="font-size:12px">Upload a file then click it to preview</div>
      </div>
      <iframe id="preview-frame" style="display:none"></iframe>
    </div>
  \`;
}

// ── Files ─────────────────────────────────────────────────────────────

async function loadFiles() {
  if (!currentWs) return;
  const res = await fetch(\`\${API}/api/workspaces/\${currentWs.id}/files\`);
  files = await res.json();
  renderFiles();
}

function renderFiles() {
  const el = document.getElementById('file-list');
  if (!el) return;
  if (!files.length) {
    el.innerHTML = '<div style="padding:16px;text-align:center;color:var(--muted);font-size:12px">No files yet.<br>Upload some to get started.</div>';
    return;
  }
  el.innerHTML = files.map(f => \`
    <div class="file-item \${currentFile===f.name?'active':''}" onclick="previewFile('\${esc(f.name)}')">
      <span class="file-icon">\${fileIcon(f.name)}</span>
      <div class="file-meta">
        <div class="file-name">\${esc(f.name)}</div>
        <div class="file-size">\${formatBytes(f.size)}</div>
      </div>
      <div class="file-actions">
        <button class="btn-icon" title="Delete" onclick="event.stopPropagation();deleteFile('\${esc(f.name)}')">🗑</button>
      </div>
    </div>
  \`).join('');
}

function previewFile(name) {
  currentFile = name;
  renderFiles();
  const url = \`\${API}/api/workspaces/\${currentWs.id}/files/\${encodeURIComponent(name)}\`;
  const bar = document.getElementById('preview-bar');
  const frame = document.getElementById('preview-frame');
  const empty = document.getElementById('preview-empty');
  const pname = document.getElementById('preview-name');
  const dl = document.getElementById('preview-dl');
  if (!bar) return;
  bar.style.display = 'flex';
  empty.style.display = 'none';
  frame.style.display = 'block';
  frame.src = url;
  pname.textContent = name;
  dl.href = url;
  dl.download = name;
}

function openFullscreen() {
  if (!currentWs || !currentFile) return;
  const url = \`\${API}/api/workspaces/\${currentWs.id}/files/\${encodeURIComponent(currentFile)}\`;
  window.open(url, '_blank');
}

async function deleteFile(name) {
  if (!confirm(\`Delete "\${name}"?\`)) return;
  await fetch(\`\${API}/api/workspaces/\${currentWs.id}/files/\${encodeURIComponent(name)}\`, { method:'DELETE' });
  if (currentFile === name) {
    currentFile = null;
    const frame = document.getElementById('preview-frame');
    const empty = document.getElementById('preview-empty');
    const bar = document.getElementById('preview-bar');
    if (frame) { frame.style.display='none'; frame.src=''; }
    if (empty) empty.style.display='flex';
    if (bar) bar.style.display='none';
  }
  await loadFiles();
  toast('File deleted');
}

// ── Upload ────────────────────────────────────────────────────────────

async function uploadFiles(fileList) {
  if (!currentWs) return;
  const arr = Array.from(fileList);
  for (const file of arr) {
    toast(\`Uploading \${file.name}…\`);
    await fetch(\`\${API}/api/workspaces/\${currentWs.id}/files/\${encodeURIComponent(file.name)}\`, {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
  }
  await loadFiles();
  await loadWorkspaces();
  toast(\`\${arr.length} file(s) uploaded\`, 'success');
  if (arr.length === 1) previewFile(arr[0].name);
}

function onFileSelect(e) { uploadFiles(e.target.files); e.target.value=''; }
function onDragOver(e) { e.preventDefault(); e.currentTarget.classList.add('drag'); }
function onDragLeave(e) { e.currentTarget.classList.remove('drag'); }
function onDrop(e) { e.preventDefault(); e.currentTarget.classList.remove('drag'); uploadFiles(e.dataTransfer.files); }

// ── Create workspace ──────────────────────────────────────────────────

function openCreateModal() {
  document.getElementById('create-modal').classList.add('show');
  document.getElementById('ws-name-input').focus();
}
function closeCreateModal() {
  document.getElementById('create-modal').classList.remove('show');
  document.getElementById('ws-name-input').value = '';
  document.getElementById('ws-desc-input').value = '';
}

async function createWorkspace() {
  const name = document.getElementById('ws-name-input').value.trim();
  const desc = document.getElementById('ws-desc-input').value.trim();
  if (!name) { toast('Name is required', 'error'); return; }
  const res = await fetch(API + '/api/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, description: desc }),
  });
  const ws = await res.json();
  closeCreateModal();
  await loadWorkspaces();
  await selectWorkspace(ws.id);
  toast('Workspace created', 'success');
}

// ── Delete workspace ──────────────────────────────────────────────────

async function deleteWorkspace() {
  if (!currentWs) return;
  if (!confirm(\`Delete workspace "\${currentWs.name}" and ALL its files?\`)) return;
  await fetch(\`\${API}/api/workspaces/\${currentWs.id}\`, { method:'DELETE' });
  currentWs = null;
  currentFile = null;
  await loadWorkspaces();
  renderMain();
  toast('Workspace deleted');
}

// ── Share ─────────────────────────────────────────────────────────────

function renderShareControls() {
  const el = document.getElementById('share-controls');
  if (!el) return;
  if (currentWs?.share_token) {
    const shareUrl = \`\${location.origin}/share/\${currentWs.share_token}\`;
    el.innerHTML = \`
      <div class="share-box">
        <input class="share-url" value="\${shareUrl}" readonly onclick="this.select()" />
        <button class="btn btn-ghost btn-sm" onclick="copyShare()">Copy</button>
        <button class="btn btn-ghost btn-sm" onclick="revokeShare()">Revoke</button>
      </div>
    \`;
  } else {
    el.innerHTML = \`<button class="btn btn-ghost btn-sm" onclick="createShare()">🔗 Share</button>\`;
  }
}

async function createShare() {
  const res = await fetch(\`\${API}/api/workspaces/\${currentWs.id}/share\`, { method:'POST' });
  const data = await res.json();
  currentWs.share_token = data.token;
  workspaces = workspaces.map(w => w.id===currentWs.id ? {...w, share_token:data.token} : w);
  renderShareControls();
  toast('Share link created', 'success');
}

async function revokeShare() {
  if (!confirm('Revoke share link? Anyone with the current link will lose access.')) return;
  await fetch(\`\${API}/api/workspaces/\${currentWs.id}/share\`, { method:'DELETE' });
  currentWs.share_token = null;
  workspaces = workspaces.map(w => w.id===currentWs.id ? {...w, share_token:null} : w);
  renderShareControls();
  toast('Share link revoked');
}

function copyShare() {
  const url = \`\${location.origin}/share/\${currentWs.share_token}\`;
  navigator.clipboard.writeText(url);
  toast('Copied!', 'success');
}

// ── Utils ─────────────────────────────────────────────────────────────

function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function formatBytes(b) { if(b<1024)return b+'B'; if(b<1048576)return (b/1024).toFixed(1)+'KB'; return (b/1048576).toFixed(1)+'MB'; }
function formatDate(ts) { return new Date(ts).toLocaleDateString(); }
function fileIcon(name) {
  const ext = name.split('.').pop()?.toLowerCase();
  if(['html','htm'].includes(ext)) return '🌐';
  if(['css'].includes(ext)) return '🎨';
  if(['js','ts'].includes(ext)) return '⚡';
  if(['png','jpg','jpeg','gif','webp','svg','avif'].includes(ext)) return '🖼';
  if(['pdf'].includes(ext)) return '📄';
  if(['json'].includes(ext)) return '{}';
  if(['zip','tar','gz'].includes(ext)) return '📦';
  return '📎';
}

let toastTimer;
function toast(msg, type='') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'show' + (type ? ' '+type : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.className='', 2500);
}

// Enter key in modal
document.getElementById('ws-name-input').addEventListener('keydown', e => { if(e.key==='Enter') createWorkspace(); });
// Click outside modal to close
document.getElementById('create-modal').addEventListener('click', e => { if(e.target===e.currentTarget) closeCreateModal(); });

init();
</script>
</body>
</html>`;
}

// ─── Share page HTML ─────────────────────────────────────────────────────────

function getShareHTML(ws: Workspace, files: Array<{name:string;size:number;uploaded:number}>, origin: string): string {
  const token = ws.share_token!;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escHtml(ws.name)} – Design Save</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  :root{--bg:#0f0f10;--surface:#18181b;--surface2:#27272a;--border:#3f3f46;--text:#fafafa;--muted:#a1a1aa;--accent:#6366f1;--radius:8px}
  body{background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;height:100vh;display:flex;flex-direction:column;overflow:hidden}
  header{padding:12px 20px;border-bottom:1px solid var(--border);background:var(--surface);display:flex;align-items:center;gap:12px}
  header h1{font-size:15px;font-weight:700}header h1 span{color:var(--accent)}
  header .sep{color:var(--border)}
  header .ws-name{font-size:15px;font-weight:600}
  header .badge{font-size:11px;background:rgba(99,102,241,.2);color:var(--accent);padding:2px 8px;border-radius:99px;border:1px solid var(--accent)}
  .main{flex:1;display:flex;overflow:hidden}
  .sidebar{width:260px;min-width:260px;border-right:1px solid var(--border);background:var(--surface);display:flex;flex-direction:column;overflow:hidden}
  .sidebar-header{padding:10px 14px;border-bottom:1px solid var(--border);font-size:11px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.5px}
  .file-list{flex:1;overflow-y:auto;padding:6px}
  .file-item{padding:9px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:8px;margin-bottom:2px;border:1px solid transparent;transition:all .15s}
  .file-item:hover{background:var(--surface2)}.file-item.active{background:var(--surface2);border-color:var(--accent)}
  .file-icon{font-size:16px}.file-name{font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.file-size{font-size:10px;color:var(--muted)}
  .preview{flex:1;display:flex;flex-direction:column;overflow:hidden;background:#fff}
  .preview-bar{padding:8px 14px;border-bottom:1px solid var(--border);background:var(--surface);display:flex;align-items:center;gap:8px;font-size:12px;min-height:40px}
  .preview-name{font-weight:600}.btn{padding:5px 12px;border-radius:6px;font-size:12px;cursor:pointer;border:1px solid var(--border);background:transparent;color:var(--text);transition:all .15s}.btn:hover{background:var(--surface2)}
  iframe{flex:1;border:none}
  .empty{flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:8px;color:var(--muted);background:var(--bg)}
  .empty .big{font-size:48px}
  ::-webkit-scrollbar{width:4px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{background:var(--border);border-radius:2px}
</style>
</head>
<body>
<header>
  <h1>Design<span>Save</span></h1>
  <span class="sep">›</span>
  <span class="ws-name">${escHtml(ws.name)}</span>
  <span class="badge">Shared</span>
</header>
<div class="main">
  <div class="sidebar">
    <div class="sidebar-header">Files (${files.length})</div>
    <div class="file-list">
      ${files.map(f => `
        <div class="file-item" onclick="preview(${JSON.stringify(f.name)})" id="fi-${encodeURIComponent(f.name)}">
          <span class="file-icon">${fileIconStatic(f.name)}</span>
          <div style="flex:1;min-width:0">
            <div class="file-name">${escHtml(f.name)}</div>
            <div class="file-size">${formatBytesStatic(f.size)}</div>
          </div>
        </div>
      `).join('')}
    </div>
  </div>
  <div class="preview" id="preview-wrap">
    <div class="empty" id="empty"><div class="big">🖼</div><div>Select a file to preview</div></div>
    <div class="preview-bar" id="pbar" style="display:none">
      <span class="preview-name" id="pname"></span>
      <span style="flex:1"></span>
      <a id="pdl" class="btn" download>↓ Download</a>
      <button class="btn" onclick="window.open(document.getElementById('pframe').src,'_blank')">⤢ Fullscreen</button>
    </div>
    <iframe id="pframe" style="display:none;flex:1;border:none;width:100%"></iframe>
  </div>
</div>
<script>
let active=null;
function preview(name){
  if(active){const prev=document.getElementById('fi-'+encodeURIComponent(active));if(prev)prev.classList.remove('active');}
  active=name;
  const el=document.getElementById('fi-'+encodeURIComponent(name));
  if(el)el.classList.add('active');
  const url='/share/${token}?file='+encodeURIComponent(name);
  document.getElementById('empty').style.display='none';
  document.getElementById('pbar').style.display='flex';
  document.getElementById('pframe').style.display='block';
  document.getElementById('pframe').src=url;
  document.getElementById('pname').textContent=name;
  document.getElementById('pdl').href=url;
  document.getElementById('pdl').download=name;
}
${files.length > 0 ? `preview(${JSON.stringify(files[0].name)});` : ''}
</script>
</body>
</html>`;
}

function escHtml(s: string): string {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function fileIconStatic(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase();
  if(['html','htm'].includes(ext||'')) return '🌐';
  if(['css'].includes(ext||'')) return '🎨';
  if(['js','ts'].includes(ext||'')) return '⚡';
  if(['png','jpg','jpeg','gif','webp','svg','avif'].includes(ext||'')) return '🖼';
  if(['pdf'].includes(ext||'')) return '📄';
  if(['json'].includes(ext||'')) return '{}';
  return '📎';
}

function formatBytesStatic(b: number): string {
  if(b<1024) return b+'B';
  if(b<1048576) return (b/1024).toFixed(1)+'KB';
  return (b/1048576).toFixed(1)+'MB';
}
