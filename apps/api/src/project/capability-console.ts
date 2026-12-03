/**
 * Phase 15：能力控制台（单页，无构建步骤）。
 *
 * HTML 与脚本分开返回，CSP 用 `default-src 'self'`，不依赖内联脚本。
 */

export function capabilityConsoleHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>能力中心</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; line-height: 1.5; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    h2 { font-size: 15px; margin: 24px 0 8px; }
    table { border-collapse: collapse; width: 100%; font-size: 13px; }
    th, td { border-bottom: 1px solid #8884; padding: 6px 8px; text-align: left; vertical-align: top; }
    code { font-size: 12px; }
    .muted { opacity: .65; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0; }
    button { cursor: pointer; }
    .badge { padding: 1px 6px; border-radius: 10px; background: #8882; font-size: 12px; }
  </style>
</head>
<body>
  <h1>能力中心</h1>
  <p class="muted">只允许本机访问。安装 / 启停 / 卸载都会生成待确认请求。</p>

  <h2>待确认请求</h2>
  <table><thead><tr><th>请求</th><th>动作</th><th>能力</th><th>过期</th><th></th></tr></thead>
  <tbody id="requests"></tbody></table>

  <h2>已安装能力</h2>
  <table><thead><tr><th>ID</th><th>类型</th><th>状态</th><th>范围</th><th>曝光</th><th></th></tr></thead>
  <tbody id="capabilities"></tbody></table>
  <pre id="detail" class="muted"></pre>

  <h2>MCP 连接</h2>
  <pre id="mcp" class="muted"></pre>
  <div id="mcp-actions" class="row"></div>

  <h2>生效策略</h2>
  <textarea id="policy" rows="18" spellcheck="false" style="width:100%;font-family:ui-monospace,monospace;font-size:12px"></textarea>
  <div class="row">
    <button id="policy-save">保存策略</button>
    <button id="policy-rollback">回滚上一版</button>
  </div>
  <pre id="policy-msg" class="muted"></pre>

  <script src="/v1/owner/capabilities/console.js"></script>
</body>
</html>`
}

export function capabilityConsoleJs(): string {
  return `const $ = (id) => document.getElementById(id);
const api = async (path, options) => {
  const response = await fetch(path, { credentials: "same-origin", ...options });
  const text = await response.text();
  try { return JSON.parse(text); } catch { return { ok: false, error: text }; }
};
const cell = (row, text) => {
  const td = document.createElement("td");
  td.textContent = text;
  row.appendChild(td);
  return td;
};
const actionButton = (label, onClick) => {
  const button = document.createElement("button");
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
};

async function load() {
  const list = await api("/v1/owner/capabilities");
  const requests = await api("/v1/owner/capabilities/requests");
  $("policy").value = JSON.stringify(list.policy ?? {}, null, 2);
  $("mcp").textContent = JSON.stringify(list.mcp ?? {}, null, 2);

  const mcpActions = $("mcp-actions");
  mcpActions.replaceChildren();
  for (const status of list.mcp?.statuses ?? []) {
    const button = actionButton((status.connected ? "重连 " : "连接 ") + status.serverId, async () => {
      const result = await api("/v1/owner/capabilities/mcp/" + encodeURIComponent(status.serverId) + "/reconnect", { method: "POST" });
      after(result);
    });
    if (status.lastError) button.title = status.lastError;
    mcpActions.appendChild(button);
  }

  const capsBody = $("capabilities");
  capsBody.replaceChildren();
  for (const item of list.capabilities ?? []) {
    const row = document.createElement("tr");
    cell(row, item.id);
    cell(row, item.kind);
    cell(row, item.status);
    cell(row, item.scope?.kind === "project" ? item.scope.projectId : "global");
    cell(row, item.exposure);
    const actions = document.createElement("td");
    actions.appendChild(actionButton("详情", async () => {
      const result = await api("/v1/owner/capabilities/" + encodeURIComponent(item.id));
      $("detail").textContent = JSON.stringify(result, null, 2);
    }));
    if (item.status === "enabled") {
      actions.appendChild(actionButton("停用", async () => {
        const result = await api("/v1/owner/capabilities/" + encodeURIComponent(item.id), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "disabled" }),
        });
        after(result);
      }));
    } else if (item.status === "disabled") {
      actions.appendChild(actionButton("启用", async () => {
        const result = await api("/v1/owner/capabilities/" + encodeURIComponent(item.id), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "enabled" }),
        });
        after(result);
      }));
    }
    actions.appendChild(actionButton("卸载", async () => {
      const result = await api("/v1/owner/capabilities/" + encodeURIComponent(item.id), { method: "DELETE" });
      after(result);
    }));
    row.appendChild(actions);
    capsBody.appendChild(row);
  }

  const requestsBody = $("requests");
  requestsBody.replaceChildren();
  for (const request of requests.requests ?? []) {
    const row = document.createElement("tr");
    cell(row, request.requestId);
    cell(row, request.action);
    cell(row, request.capabilityId);
    cell(row, request.expiresAt);
    const actions = document.createElement("td");
    actions.appendChild(actionButton("确认", async () => {
      const result = await api("/v1/owner/capabilities/requests/" + encodeURIComponent(request.requestId) + "/approve", { method: "POST" });
      after(result);
    }));
    actions.appendChild(actionButton("拒绝", async () => {
      const result = await api("/v1/owner/capabilities/requests/" + encodeURIComponent(request.requestId) + "/reject", { method: "POST" });
      after(result);
    }));
    row.appendChild(actions);
    requestsBody.appendChild(row);
  }
}

function after(result) {
  if (result && result.ok === false) alert(result.error || result.reason || "操作失败");
  load();
}

let policyBound = false;
function bindPolicy() {
  if (policyBound) return;
  policyBound = true;
  const message = (text) => { $("policy-msg").textContent = text; };
  $("policy-save").addEventListener("click", async () => {
    let parsed;
    try { parsed = JSON.parse($("policy").value); }
    catch (error) { message("JSON 解析失败：" + error.message); return; }
    const result = await api("/v1/owner/capabilities/policy", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(parsed),
    });
    message(result.ok === true ? "策略已保存" : (result.reason || result.error || "保存失败"));
    if (result.ok === true) load();
  });
  $("policy-rollback").addEventListener("click", async () => {
    const result = await api("/v1/owner/capabilities/policy/rollback", { method: "POST" });
    message(result.ok === true ? "已回滚上一版" : (result.reason || result.error || "回滚失败"));
    if (result.ok === true) load();
  });
}

bindPolicy();
load();`
}
