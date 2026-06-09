const net = require("node:net");

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

module.exports = async function handler(req, res) {
  setJsonHeaders(res);

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { error: "只支持 POST 请求。" });
    return;
  }

  try {
    const body = await readBody(req);
    const payload = normalizePayload(body);
    const zoneId = payload.zoneId || await resolveZoneId(payload.token, payload.zoneName);
    const existingRecords = await listDnsRecords(payload.token, zoneId, payload.recordName);
    const plan = buildPlan(existingRecords, payload);

    if (!payload.dryRun) {
      await executePlan(payload.token, zoneId, plan);
    }

    sendJson(res, 200, {
      zoneId,
      recordName: payload.recordName,
      dryRun: payload.dryRun,
      executed: payload.dryRun ? 0 : plan.actions.filter((item) => item.action !== "keep").length,
      totals: plan.totals,
      actions: plan.actions.map(stripInternalFields),
    });
  } catch (error) {
    sendJson(res, error.statusCode || 500, {
      error: error.message || "同步失败。",
    });
  }
};

function setJsonHeaders(res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") {
    return req.body;
  }

  if (typeof req.body === "string") {
    return JSON.parse(req.body || "{}");
  }

  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
  }
  return raw ? JSON.parse(raw) : {};
}

function normalizePayload(body) {
  const token = String(body.token || "").trim();
  const zoneName = String(body.zoneName || "").trim();
  const zoneId = String(body.zoneId || "").trim();
  const recordName = trimTrailingDot(String(body.recordName || "").trim().toLowerCase());
  const ttl = Number(body.ttl || 1);
  const ips = Array.from(new Set(Array.isArray(body.ips) ? body.ips.map((ip) => String(ip).trim()).filter(Boolean) : []));

  if (!token) {
    throw badRequest("缺少 Cloudflare API Token。");
  }

  if (!zoneId && !zoneName) {
    throw badRequest("请填写 Zone ID 或 Zone 名称。");
  }

  if (!recordName) {
    throw badRequest("请填写同步域名。");
  }

  if (!Number.isInteger(ttl) || ttl < 1) {
    throw badRequest("TTL 必须是大于等于 1 的整数。");
  }

  if (ips.length === 0) {
    throw badRequest("请至少填写一个 IP。");
  }

  const desiredRecords = ips.map((content) => {
    if (!isIpv4(content)) {
      throw badRequest(`只支持 IPv4 地址：${content}`);
    }
    return { type: "A", content };
  });

  return {
    token,
    zoneName: trimTrailingDot(zoneName.toLowerCase()),
    zoneId,
    recordName,
    ttl,
    proxied: Boolean(body.proxied),
    deleteOld: Boolean(body.deleteOld),
    syncSettings: Boolean(body.syncSettings),
    dryRun: Boolean(body.dryRun),
    desiredRecords,
  };
}

function isIpv4(value) {
  return net.isIP(value) === 4;
}

function trimTrailingDot(value) {
  return value.replace(/\.$/, "");
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

async function resolveZoneId(token, zoneName) {
  const params = new URLSearchParams({ name: zoneName, status: "active", per_page: "1" });
  const response = await cloudflareFetch(token, `/zones?${params.toString()}`);
  const zone = response.result && response.result[0];

  if (!zone) {
    const error = new Error(`未找到 Zone：${zoneName}`);
    error.statusCode = 404;
    throw error;
  }

  return zone.id;
}

async function listDnsRecords(token, zoneId, name) {
  const records = [];
  let page = 1;

  while (true) {
    const params = new URLSearchParams({
      name,
      per_page: "100",
      page: String(page),
    });
    const response = await cloudflareFetch(token, `/zones/${zoneId}/dns_records?${params.toString()}`);
    records.push(...(response.result || []).filter((record) => record.type === "A"));

    const info = response.result_info || {};
    if (!info.total_pages || page >= info.total_pages) {
      break;
    }
    page += 1;
  }

  return records;
}

function buildPlan(existingRecords, payload) {
  const actions = [];
  const totals = { create: 0, update: 0, delete: 0, keep: 0 };
  const desiredKeys = new Set(payload.desiredRecords.map((record) => keyFor(record)));
  const usedExistingIds = new Set();

  payload.desiredRecords.forEach((desired) => {
    const matching = existingRecords.find((record) => {
      return !usedExistingIds.has(record.id) && record.type === desired.type && record.content === desired.content;
    });

    if (!matching) {
      pushAction(actions, totals, {
        action: "create",
        label: "新增",
        message: `${desired.type} ${payload.recordName} -> ${desired.content}`,
        method: "POST",
        path: "/dns_records",
        body: {
          type: desired.type,
          name: payload.recordName,
          content: desired.content,
          ttl: payload.ttl,
          proxied: payload.proxied,
        },
      });
      return;
    }

    usedExistingIds.add(matching.id);
    const needsSettingsUpdate = payload.syncSettings &&
      (Number(matching.ttl) !== payload.ttl || Boolean(matching.proxied) !== payload.proxied);

    if (needsSettingsUpdate) {
      pushAction(actions, totals, {
        action: "update",
        label: "更新",
        message: `${desired.type} ${desired.content} TTL ${formatTtl(matching.ttl)} -> ${formatTtl(payload.ttl)}，代理 ${formatProxy(matching.proxied)} -> ${formatProxy(payload.proxied)}`,
        method: "PATCH",
        path: `/dns_records/${matching.id}`,
        body: {
          ttl: payload.ttl,
          proxied: payload.proxied,
        },
      });
      return;
    }

    pushAction(actions, totals, {
      action: "keep",
      label: "保留",
      message: `${desired.type} ${desired.content}`,
    });
  });

  existingRecords.forEach((record) => {
    const isDesired = desiredKeys.has(keyFor(record));
    const isDuplicate = isDesired && !usedExistingIds.has(record.id);

    if (payload.deleteOld && (!isDesired || isDuplicate)) {
      pushAction(actions, totals, {
        action: "delete",
        label: "删除",
        message: `${record.type} ${record.name} -> ${record.content}`,
        method: "DELETE",
        path: `/dns_records/${record.id}`,
      });
    }
  });

  return { actions, totals };
}

function pushAction(actions, totals, action) {
  totals[action.action] += 1;
  actions.push(action);
}

function keyFor(record) {
  return `${record.type}:${record.content}`;
}

function formatProxy(value) {
  return value ? "开启" : "关闭";
}

function formatTtl(value) {
  return Number(value) === 1 ? "自动" : String(value);
}

async function executePlan(token, zoneId, plan) {
  for (const action of plan.actions) {
    if (action.action === "keep") {
      continue;
    }
    await cloudflareFetch(token, `/zones/${zoneId}${action.path}`, {
      method: action.method,
      body: action.body ? JSON.stringify(action.body) : undefined,
    });
  }
}

function stripInternalFields(action) {
  return {
    action: action.action,
    label: action.label,
    message: action.message,
  };
}

async function cloudflareFetch(token, path, options = {}) {
  const response = await fetch(`${CLOUDFLARE_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.success === false) {
    const message = (data.errors || [])
      .map((item) => item.message)
      .filter(Boolean)
      .join("；") || `Cloudflare 请求失败：${response.status}`;
    const error = new Error(message);
    error.statusCode = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw error;
  }

  return data;
}
