import { EmailMessage } from 'cloudflare:email';
// @ts-expect-error cloudflare:sockets 由 Workers 运行时提供，编译期类型自行声明于下方
import { connect as tcpConnect } from 'cloudflare:sockets';

declare module 'cloudflare:sockets' {
  export interface Socket {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    closed: Promise<unknown>;
    startTls(options?: { expectedSniHostname?: string }): Promise<Socket>;
    close(): void;
  }
  export function connect(address: string, options?: { secureTransport?: 'starttls' | 'on' | 'off'; allowHalfOpen?: boolean }): Socket;
}

import { FIELD_PAGE_HTML } from './field_page';
// 商品目录唯一数据源：由 db/product-catalog.csv 生成（scripts/sync-catalog.py --generate）
import { SEED_PRODUCTS, FOUR_CATEGORIES } from './catalog.generated';
import { SPACE_SOURCE } from './space.generated';
// 采购明细唯一数据源：由 db/procurement.csv 生成（scripts/sync-procurement.py --generate）
// 字段口径与资料库「云南精品采购数据平台」的产品采购数据表一致。
import { PROCUREMENT_LINES } from './procurement.generated';

export interface Env {
  DB: D1Database;
  ASSETS: R2Bucket;
  ADMIN_TOKEN: string;
  STORE_ORIGIN: string;
  OPS_ORIGIN: string;
  NOTIFY_MAIL?: { send: (message: EmailMessage) => Promise<void> };
  MAIL_FROM?: string;
  MAIL_TO?: string;
  MAIL_BOX?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM?: string;
  SENDGRID_API_KEY?: string;
}

// 统一发信：走 Cloudflare send_email 绑定（免费），发件人为 xyong@xyong.ccwu.cc。
// 失败绝不影响下单/表单主流程。
function mimeHeader(value: string) {
  return /[^\x20-\x7E]/.test(value)
    ? `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(value)))}?=`
    : value;
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function brandHtml(title: string, lines: string[]) {
  const body = lines.map(l => `<p style="margin:0 0 10px;line-height:1.7;color:#33302c;font-size:14px">${escapeHtml(l)}</p>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 12px;background:#f6f3ee;font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#1f3b2c;padding:20px 24px">
<div style="color:#f6f3ee;font-size:17px;letter-spacing:.14em;font-weight:600">XYONG</div>
<div style="color:#c9d6cd;font-size:11px;letter-spacing:.28em;margin-top:4px">YUNNAN SELECT</div>
</td></tr>
<tr><td style="padding:26px 24px">
<h2 style="margin:0 0 16px;font-size:18px;color:#1f3b2c;font-weight:600">${escapeHtml(title)}</h2>
${body}
</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #ece7df;color:#8a857e;font-size:11px;line-height:1.7">
XYONG 云南精品园 · Yunnan Select<br>
客服邮箱 xyong@xyong.ccwu.cc · https://xyong.ccwu.cc
</td></tr></table></body></html>`;
}

function b64utf8(s: string) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(s)));
}

async function getSettingValue(env: Env, key: string): Promise<string> {
  try {
    const row = await env.DB.prepare(`SELECT value FROM settings WHERE key=? LIMIT 1`).bind(key).first<any>();
    return row?.value ? String(row.value) : '';
  } catch {
    return '';
  }
}

// ---------- Zoho SMTP 直发（客户邮件主通道） ----------
// 经 Cloudflare Workers TCP 直连 smtp.zoho.com:465（TLS），凭据存 D1 settings。
// 失败不影响主流程，返回 false 由后续通道兜底。
async function smtpSend(env: Env, to: string, subject: string, lines: string[], opts: { html?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  const user = await getSettingValue(env, 'smtp_user');
  const pass = await getSettingValue(env, 'smtp_pass');
  if (!user || !pass) return { ok: false, error: 'SMTP 未配置' };
  const host = (await getSettingValue(env, 'smtp_host')) || 'smtp.zoho.com';
  const port = Number((await getSettingValue(env, 'smtp_port')) || 465);
  const from = env.MAIL_FROM || 'xyong@xyong.ccwu.cc';
  try {
    const socket = tcpConnect(`${host}:${port}`, { secureTransport: 'on', allowHalfOpen: false });
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    let buffer = '';
    const readReply = async (timeoutMs = 20000): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        while (Date.now() < deadline) {
          const idx = buffer.indexOf('\r\n');
          if (idx >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (/^\d{3}[ -]/.test(line)) return line;
            continue;
          }
          timer = setTimeout(() => { try { reader.cancel(); } catch { /* noop */ } }, deadline - Date.now());
          const { value, done } = await reader.read();
          if (done) throw new Error('连接被服务器关闭');
          clearTimeout(timer); timer = undefined;
          buffer += dec.decode(value, { stream: true });
        }
        throw new Error('等待服务器响应超时');
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const cmd = async (line: string, expect?: number) => {
      await writer.write(enc.encode(line + '\r\n'));
      const reply = await readReply();
      const code = parseInt(reply.slice(0, 3), 10);
      if (expect && code !== expect) throw new Error(`服务器返回 ${reply}`);
      return code;
    };

    await readReply(); // 220 greeting
    await cmd(`EHLO xyong.ccwu.cc`, 250);
    await cmd('AUTH LOGIN', 334);
    await cmd(b64utf8(user), 334);
    await cmd(b64utf8(pass), 235);
    await cmd(`MAIL FROM:<${from}>`, 250);
    await cmd(`RCPT TO:<${to}>`, 250);
    await cmd('DATA', 354);

    const text = [...lines, '', `— ${env.MAIL_BOX || 'xyong@xyong.ccwu.cc'} · XYONG 云南精品园`].join('\r\n');
    const head = [
      `From: XYONG 云南精品园 <${from}>`,
      `To: ${to}`,
      `Subject: ${mimeHeader(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${crypto.randomUUID().replace(/-/g, '')}@xyong.ccwu.cc>`,
      'MIME-Version: 1.0',
      `Reply-To: ${env.MAIL_BOX || from}`,
    ];
    let raw: string;
    if (opts.html === false) {
      raw = [...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', text].join('\r\n');
    } else {
      const boundary = `xyong-${crypto.randomUUID().slice(0, 8)}`;
      raw = [
        ...head,
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 8bit',
        '',
        text,
        `--${boundary}`,
        'Content-Type: text/html; charset=utf-8',
        'Content-Transfer-Encoding: 8bit',
        '',
        brandHtml(subject, lines),
        `--${boundary}--`,
      ].join('\r\n');
    }
    // SMTP DATA 点转义（.开头行加倍）+ 结束标记
    await writer.write(enc.encode(raw.replace(/^\./gm, '..') + '\r\n.\r\n'));
    const reply = await readReply();
    if (parseInt(reply.slice(0, 3), 10) !== 250) throw new Error(`投递被拒绝：${reply}`);
    await cmd('QUIT', 221).catch(() => {});
    try { writer.releaseLock(); reader.releaseLock(); } catch { /* noop */ }
    socket.close();
    return { ok: true };
  } catch (e) {
    console.log('smtp_send_fail', to, String(e));
    return { ok: false, error: String(e).replace(/^Error: /, '') };
  }
}

async function sendMail(env: Env, to: string, subject: string, lines: string[], opts: { html?: boolean } = {}) {
  const body = [...lines, '', `— ${env.MAIL_BOX || 'xyong@xyong.ccwu.cc'} · XYONG 云南精品园`].join('\r\n');
  // 通道 0：Zoho SMTP（发件人 xyong@xyong.ccwu.cc，免域名验证，客户邮件主通道）
  const smtpUser = await getSettingValue(env, 'smtp_user');
  const smtpPass = await getSettingValue(env, 'smtp_pass');
  if (smtpUser && smtpPass) {
    const r = await smtpSend(env, to, subject, lines, opts);
    if (r.ok) return true;
    console.log('smtp_channel_fail', to, r.error);
  }
  // 通道 1：SendGrid（无需域名 DNS，只需验证发件邮箱；免费 100 封/天）
  if (env.SENDGRID_API_KEY) {
    try {
      const resp = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: to }] }],
          from: { email: env.MAIL_FROM || 'xyong@xyong.ccwu.cc', name: 'XYONG 云南精品园' },
          reply_to: { email: env.MAIL_BOX || 'xyong@xyong.ccwu.cc', name: 'XYONG 云南精品园' },
          subject,
          content: opts.html === false
            ? [{ type: 'text/plain', value: body }]
            : [
                { type: 'text/plain', value: body },
                { type: 'text/html', value: brandHtml(subject, lines) },
              ],
        }),
      });
      if (resp.ok) return true;
      console.log('sendgrid_fail', resp.status, (await resp.text()).slice(0, 300));
    } catch (e) {
      console.log('sendgrid_exc', String(e));
    }
  }
  // 通道 2：Resend（需域名验证；免费 3000 封/月）
  if (env.RESEND_API_KEY) {
    const from = env.RESEND_FROM || `XYONG 云南精品园 <${env.MAIL_FROM || 'xyong@xyong.ccwu.cc'}>`;
    const text = [...lines, '', `— ${env.MAIL_BOX || 'xyong@xyong.ccwu.cc'} · XYONG 云南精品园`].join('\r\n');
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from,
          to: [to],
          subject,
          text,
          html: opts.html === false ? undefined : brandHtml(subject, lines),
          reply_to: env.MAIL_BOX || 'xyong@xyong.ccwu.cc',
        }),
      });
      if (resp.ok) return true;
      console.log('resend_fail', resp.status, (await resp.text()).slice(0, 300));
    } catch (e) {
      console.log('resend_exc', String(e));
    }
  }
  if (!env.NOTIFY_MAIL) return false;
  const from = env.MAIL_FROM || 'orders@xyong.ccwu.cc';
  const text = [...lines, '', `— ${env.MAIL_BOX || 'xyong@xyong.ccwu.cc'} · XYONG 云南精品园`].join('\r\n');
  const head = [
    `From: XYONG 云南精品园 <${from}>`,
    `To: ${to}`,
    `Subject: ${mimeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@xyong.ccwu.cc>`,
    'MIME-Version: 1.0',
    'Reply-To: xyong@xyong.ccwu.cc',
  ];
  let raw: string;
  if (opts.html) {
    const boundary = `xyong-${crypto.randomUUID().slice(0, 8)}`;
    raw = [
      ...head,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      text,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      brandHtml(subject, lines),
      `--${boundary}--`,
    ].join('\r\n');
  } else {
    raw = [
      ...head,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      text,
    ].join('\r\n');
  }
  try {
    await env.NOTIFY_MAIL.send(new EmailMessage(from, to, raw));
    return true;
  } catch (e) {
    console.log('mail_fail', to, String(e));
    return false;
  }
}

async function notifyOwner(env: Env, subject: string, lines: string[]) {
  const to = env.MAIL_TO || 'xynong@gmail.com';
  const sent = await sendMail(env, to, subject, lines);
  if (sent) return true;
  // 保底通道：Cloudflare Email Routing 停用（如切换 Zoho MX）后，
  // 用 Resend 默认发件域发到老板自己的 Gmail（无需域名验证，实测可用）。
  if (env.RESEND_API_KEY) {
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: 'XYONG 云南精品园 <onboarding@resend.dev>',
          to: [to],
          subject,
          text: [...lines, '', '— XYONG 云南精品园（保底通知通道）'].join('\r\n'),
        }),
      });
      if (resp.ok) return true;
      console.log('resend_owner_fallback_fail', resp.status, (await resp.text()).slice(0, 200));
    } catch (e) {
      console.log('resend_owner_fallback_exc', String(e));
    }
  }
  return false;
}

const json = (data: unknown, status = 200, origin = '*') => new Response(JSON.stringify(data), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': origin,
    'access-control-allow-headers': 'Content-Type, Authorization',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS'
  }
});

function corsOrigin(request: Request, env: Env) {
  const origin = request.headers.get('Origin');
  return origin === env.STORE_ORIGIN || origin === env.OPS_ORIGIN ? origin : env.STORE_ORIGIN;
}

// ================= 权限体系：owner / agent / viewer =================
// 唯一鉴权入口 resolveAccess：先查 D1 access_keys（分级密钥），再兼容旧管理密码（owner）。
// opsGate 在路由分发前统一拦截 /api/ops/* 与 /api/agent/*，按方法+路径判定所需角色；
// 单个路由里的 authorized() 只负责「是否登录」，分级由网关完成。
type Access = { role: 'owner' | 'agent' | 'viewer'; name: string; keyId: string };
const ROLE_RANK: Record<string, number> = { viewer: 1, agent: 2, owner: 3 };
// v4.5.0：一次性引导密钥曾硬编码在公开仓库源码中，已彻底移除；引导接口永久关闭。
// 登录凭据由站点所有者通过 /setup-password 或控制台「权限与审计」自行设置，仅存 D1 settings / access_keys。

async function resolveAccess(request: Request, env: Env): Promise<Access | null> {
  const header = request.headers.get('Authorization') || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!bearer) return null;
  try {
    const row = await env.DB.prepare(`SELECT id,name,role FROM access_keys WHERE token=? AND active=1 LIMIT 1`).bind(bearer).first<any>();
    if (row) {
      await env.DB.prepare(`UPDATE access_keys SET last_used_at=CURRENT_TIMESTAMP WHERE id=?`).bind(row.id).run().catch(() => {});
      return { role: String(row.role) as Access['role'], name: String(row.name), keyId: String(row.id) };
    }
  } catch { /* access_keys 不可用时回退旧密码 */ }
  let legacy = '';
  try {
    const row = await env.DB.prepare(`SELECT value FROM settings WHERE key='admin_token' LIMIT 1`).first<any>();
    if (row?.value) legacy = String(row.value);
  } catch { /* settings 不可用 */ }
  // v4.5.0：只认 D1 settings.admin_token，不再回退 env.ADMIN_TOKEN 部署密钥。
  // 该 Secret 曾构成所有者不知情的隐藏后门（一旦 D1 值被删就重新生效），现彻底停用。
  if (legacy && bearer === legacy) return { role: 'owner', name: '管理员密码', keyId: 'legacy' };
  return null;
}

async function authorized(request: Request, env: Env) {
  return !!(await resolveAccess(request, env));
}

async function getSetting(env: Env, key: string) {
  try { return String((await env.DB.prepare(`SELECT value FROM settings WHERE key=? LIMIT 1`).bind(key).first<any>())?.value || ''); }
  catch { return ''; }
}
async function setSetting(env: Env, key: string, value: string) {
  try {
    await env.DB.prepare(`INSERT INTO settings (key,value,description) VALUES (?,?,'ops-platform') ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`)
      .bind(key, value).run();
  } catch { /* settings 不可用时忽略 */ }
}

async function audit(env: Env, acc: Access, action: string, path: string, detail = '') {
  try {
    await env.DB.prepare(`INSERT INTO audit_log (id,actor,role,action,path,detail) VALUES (?,?,?,?,?,?)`)
      .bind(rid(), acc.name, acc.role, action, path, detail).run();
  } catch { /* 审计失败不阻塞业务 */ }
}

// 统一权限网关：返回 Response 表示拦截，返回 null 表示放行。
async function opsGate(request: Request, env: Env, url: URL): Promise<Response | null> {
  const p = url.pathname;
  const isOps = p.startsWith('/api/ops/');
  const isAgent = p.startsWith('/api/agent/');
  if (!isOps && !isAgent) return null;
  const origin = corsOrigin(request, env);
  const acc = await resolveAccess(request, env);
  if (!acc) return json({ error: 'Unauthorized', auth: 'owner / agent / viewer access key required' }, 401, origin);
  const method = request.method;
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  let required = 'viewer';
  if (isAgent) required = 'agent';
  else if (p === '/api/ops/token' || p === '/api/ops/analytics/export' || p === '/api/ops/photos/export' || p.startsWith('/api/ops/access') || p.startsWith('/api/ops/audit') || p.startsWith('/api/ops/agent/execute')) required = 'owner';
  else if (write) required = 'owner'; // 所有中台写操作 = 人工审查后下达
  if (ROLE_RANK[acc.role] < ROLE_RANK[required]) {
    await audit(env, acc, 'DENY', p, `required=${required}`);
    return json({ error: 'Forbidden', role: acc.role, required, policy: '写操作与审批仅 owner 可执行' }, 403, origin);
  }
  if (write) await audit(env, acc, method, p);
  return null;
}

// ================= 运营平台自举：权限 / 审计 / 物流 / 客服 / Agent 执行记录 =================
let opsPlatformSeeded = false;
async function ensureOpsPlatform(env: Env) {
  if (opsPlatformSeeded) return;
  opsPlatformSeeded = true;
  try {
    const ddl = [
      `CREATE TABLE IF NOT EXISTS access_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, last_used_at TEXT)`,
      `CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, actor TEXT, role TEXT, action TEXT, path TEXT, detail TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, task_id TEXT, action TEXT, actor TEXT, result TEXT, detail TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS shipping_rates (id TEXT PRIMARY KEY, zone TEXT NOT NULL, countries TEXT NOT NULL, carrier TEXT NOT NULL, service TEXT NOT NULL, base_cents INTEGER NOT NULL DEFAULT 0, per_kg_cents INTEGER NOT NULL DEFAULT 0, eta_min_days INTEGER NOT NULL DEFAULT 7, eta_max_days INTEGER NOT NULL DEFAULT 15, free_over_cents INTEGER, active INTEGER NOT NULL DEFAULT 1)`,
      `CREATE TABLE IF NOT EXISTS shipment_events (id TEXT PRIMARY KEY, shipment_id TEXT, order_id TEXT, status TEXT NOT NULL, location TEXT, description TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS support_tickets (id TEXT PRIMARY KEY, ticket_no TEXT NOT NULL UNIQUE, order_no TEXT, email TEXT NOT NULL, name TEXT, topic TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', reply TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    ];
    for (const sql of ddl) await env.DB.prepare(sql).run();
    const n = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM access_keys`).first<any>())?.n || 0);
    if (!n) {
      const mk = (name: string, role: string) => ({ id: rid(), name, role, token: `XYONG-${role.toUpperCase()}-${crypto.randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}` });
      const keys = [mk('站点所有者', 'owner'), mk('自动化 Agent', 'agent'), mk('只读审阅', 'viewer')];
      for (const k of keys) await env.DB.prepare(`INSERT INTO access_keys (id,name,token,role) VALUES (?,?,?,?)`).bind(k.id, k.name, k.token, k.role).run();
      await notifyOwner(env, 'XYONG 中台初始访问码', keys.map(k => `${k.role}: ${k.token}`));
    } else {
      // 防锁死自愈：绝不允许「无任何有效 owner 密钥」把站点所有者关在中台之外。
      // 若 owner 密钥被停用（active=0）导致 roles=0，恢复其 active=1（保留原 token，已缓存的凭据立即生效）；
      // 若 owner 行缺失则重建并把明文访问码发到所有者邮箱。
      const activeOwner = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM access_keys WHERE role='owner' AND active=1`).first<any>())?.n || 0);
      if (!activeOwner) {
        const ownerRow = await env.DB.prepare(`SELECT id FROM access_keys WHERE role='owner' ORDER BY created_at LIMIT 1`).first<any>();
        if (ownerRow) {
          await env.DB.prepare(`UPDATE access_keys SET active=1 WHERE role='owner'`).run().catch(() => {});
        } else {
          const token = `XYONG-OWNER-${crypto.randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`;
          await env.DB.prepare(`INSERT INTO access_keys (id,name,token,role) VALUES (?,?,?,?)`).bind(rid(), '站点所有者', token, 'owner').run().catch(() => {});
          await notifyOwner(env, 'XYONG 中台 owner 访问码已重建', [`owner: ${token}`]);
        }
      }
    }
    const rn = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM shipping_rates`).first<any>())?.n || 0);
    if (!rn) {
      const rows: any[] = [
        ['CN', 'CN,HK,MO,TW', '顺丰国际 / SF International', '标准陆运', 600, 0, 3, 7, 8000],
        ['ASIA', 'JP,KR,SG,MY,TH,VN,ID,PH,IN', 'DHL eCommerce', '跨境标准', 1200, 900, 5, 10, 15000],
        ['EU', 'DE,FR,GB,IT,ES,NL,BE,CH,SE,PL,AT,DK,FI,NO,IE,PT', 'DHL Express', '国际快递', 2200, 1400, 5, 12, 20000],
        ['NA', 'US,CA', 'DHL Express / FedEx', '国际快递', 2400, 1500, 6, 14, 20000],
        ['OTHER', '*', 'DHL Express', '国际快递', 2800, 1800, 8, 20, null],
      ];
      for (const r of rows) await env.DB.prepare(`INSERT INTO shipping_rates (id,zone,countries,carrier,service,base_cents,per_kg_cents,eta_min_days,eta_max_days,free_over_cents) VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(rid(), ...r).run();
    }
  } catch (e) {
    console.log('[ops-platform-seed] skipped:', e instanceof Error ? e.message : String(e));
  }
}

// ================= 产品动态字段表（v6.0）：让采购数据真正增减页面字段 =================
// 一行 = 一个 SKU 的一个展示字段。owner 在中台增/删/改字段及合规审查后，
// /api/store/catalog 的 display_fields 立即变化，前端按字段数组动态渲染，不再写死字段。
let fieldsSeeded = false;
const TODO_MARK = /待补充|待确认|PLACEHOLDER|待上传|待询价|pending|to be supplied/i;
const META_POINTS = /^(真实采购数据|真实广告素材|PLACEHOLDER_ALL|采购数据待补充|实拍照片可用|产地溯源|美食灵感|Culinary Inspiration)$/i;
const FIELD_RULES: Array<[RegExp, string, string, string]> = [
  [/杯测|cupping/i, '杯测分', 'Cupping score', 'quality'],
  [/含水率|moisture/i, '含水率', 'Moisture', 'quality'],
  [/瑕疵率|defect/i, '瑕疵率', 'Defect rate', 'quality'],
  [/有机|认证|certif|375OP|CNCA|检测/i, '合规认证', 'Certification', 'compliance'],
  [/风味|Notes|Flavour|坚果/i, '风味', 'Flavour notes', 'quality'],
  [/铁皮卡|Typica|品种|古树|大叶种|Varietal/i, '品种', 'Varietal', 'origin'],
  [/水洗|日晒|浅烘|工艺|Washed|Natural|Roast/i, '工艺', 'Process', 'quality'],
  [/目$|screen/i, '筛网目数', 'Screen size', 'spec'],
  [/冷链|当季|野生|自然生长|严选|采收|Harvest/i, '采收与储运', 'Harvest & handling', 'quality'],
];
function fieldMeta(point: string): { label_zh: string; label_en: string; group: string } {
  for (const [re, zh, en, g] of FIELD_RULES) if (re.test(point)) return { label_zh: zh, label_en: en, group: g };
  return { label_zh: '产品要点', label_en: 'Highlight', group: 'spec' };
}
// 真实英文对照（全部取自 SEED_PRODUCTS 的 origin_en / description_en，不编造）
const FIELD_EN: Array<[RegExp, string]> = [
  [/铁皮卡.*Typica|Typica/i, 'Typica varietal'],
  [/水洗浅烘|水洗.*浅烘/i, 'Washed · Light roast'],
  [/杯测\s*89/i, 'Cupping score 89'],
  [/含水率\s*11\.5/i, 'Moisture 11.5%'],
  [/18\s*目/i, 'Screen 18'],
  [/瑕疵率\s*3/i, 'Defect rate 3%'],
  [/有机转换认证.*375OP2501270|375OP2501270/i, 'Organic conversion cert. 375OP2501270'],
  [/风味.*坚果.*桂圆.*蜂蜜.*柠檬/i, 'Notes: nut · longan · honey · lemon'],
  [/麻袋\s*30kg/i, '30kg jute bag'],
  [/云南（香格里拉高原产区故事）.*具体采购产地待确认/i, 'Yunnan (Shangri-La highland origin) · exact origin to confirm'],
];
function fieldEnglish(sku: string, zh: string): string {
  const seed = SEED_PRODUCTS.find(p => p.sku === sku);
  if (zh === seed?.origin && seed?.origin_en) return seed.origin_en;
  for (const [re, en] of FIELD_EN) if (re.test(zh)) return en;
  // 通用事实型数值（海拔等）只做语言/单位转换，不改变真实数值，不编造
  const alt = /海拔\s*(\d[\d,.\-~至到]*)\s*(米|m|M)?/i.exec(zh);
  if (alt) return 'Altitude ' + alt[1] + (/米/.test(alt[2] || '') ? ' m' : '');
  return '';
}
async function ensureFields(env: Env) {
  if (fieldsSeeded) return;
  fieldsSeeded = true;
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS product_fields (
      id TEXT PRIMARY KEY, sku TEXT NOT NULL, field_key TEXT NOT NULL,
      label_zh TEXT NOT NULL, label_en TEXT NOT NULL,
      value_zh TEXT NOT NULL DEFAULT '', value_en TEXT NOT NULL DEFAULT '',
      group_name TEXT NOT NULL DEFAULT 'spec', sort_order INTEGER NOT NULL DEFAULT 0,
      visible INTEGER NOT NULL DEFAULT 1, compliance TEXT NOT NULL DEFAULT 'approved',
      source TEXT NOT NULL DEFAULT 'seed', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(sku, field_key)
    )`).run();
    const n = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM product_fields`).first<any>())?.n || 0);
    if (n) return; // 已有字段（含中台增改删）时绝不覆盖
    let order = 0;
    const add = async (sku: string, key: string, zh: string, en: string, vz: string, ve: string, group: string, ok: boolean) => {
      order++;
      await env.DB.prepare(`INSERT OR IGNORE INTO product_fields (id,sku,field_key,label_zh,label_en,value_zh,value_en,group_name,sort_order,visible,compliance,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(rid(), sku, key, zh, en, vz, ve, group, order, ok ? 1 : 0, ok ? 'approved' : 'pending', 'seed').run();
    };
    for (const p of SEED_PRODUCTS) {
      const originOk = !!String(p.origin || '').trim() && !TODO_MARK.test(String(p.origin || ''));
      await add(p.sku, 'origin', '产地', 'Origin', p.origin || '', p.origin_en || '', 'origin', originOk);
      const spec = [p.unit, p.weight].filter(Boolean).join(' ');
      await add(p.sku, 'spec', '规格', 'Specification', spec, spec, 'spec', spec.length > 0);
      const points = String(p.selling_points || '').split('|').map(s => s.trim())
        .filter(x => x && !META_POINTS.test(x));
      for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        const ok = !TODO_MARK.test(pt);
        const m = fieldMeta(pt);
        await add(p.sku, 'point_' + (i + 1), m.label_zh, m.label_en, pt, ok ? pt : '', m.group, ok);
      }
    }
  } catch (e) { console.log('[fields-seed] skipped:', e instanceof Error ? e.message : String(e)); }
}

async function opsPlatformProof(env: Env) {
  const out: any = { roles: 0, audit_log: 0, agent_runs: 0, shipping_rates: 0, support_tickets: 0, bootstrap_consumed: false };
  try { out.roles = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM access_keys WHERE active=1`).first<any>())?.n || 0); } catch {}
  try { out.audit_log = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log`).first<any>())?.n || 0); } catch {}
  try { out.agent_runs = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM agent_runs`).first<any>())?.n || 0); } catch {}
  try { out.shipping_rates = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM shipping_rates WHERE active=1`).first<any>())?.n || 0); } catch {}
  try { out.support_tickets = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM support_tickets`).first<any>())?.n || 0); } catch {}
  try { out.bootstrap_consumed = (await getSetting(env, 'access_bootstrap_consumed')) === '1'; } catch {}
  return out;
}

// 运费报价：按国家匹配分区，重量按克计，满额免运费。
function rateForZone(zone: string, country: string, rows: any[]) {
  const c = country.trim().toUpperCase();
  return rows.find(r => String(r.countries).split(',').map((x: string) => x.trim().toUpperCase()).includes(c))
    || rows.find(r => r.zone === 'OTHER' || String(r.countries).includes('*'));
}
async function shippingQuote(env: Env, country: string, weightKg: number, subtotalCents: number) {
  const { results } = await env.DB.prepare(`SELECT * FROM shipping_rates WHERE active=1 ORDER BY base_cents`).all<any>();
  const rows = results || [];
  const rate = rateForZone('', country, rows);
  if (!rate) return { country, options: [], selected: null };
  const w = Math.max(0.2, Number(weightKg) || 0.5);
  const base = Number(rate.base_cents) + Math.round(Number(rate.per_kg_cents) * w);
  const free = rate.free_over_cents != null && subtotalCents >= Number(rate.free_over_cents);
  const fee = free ? 0 : base;
  return {
    country: country.trim().toUpperCase(), zone: rate.zone, carrier: rate.carrier, service: rate.service,
    weight_kg: Number(w.toFixed(2)), base_usd: base / 100, free_shipping: free,
    shipping_usd: fee / 100, shipping_cents: fee,
    eta_days: `${rate.eta_min_days}-${rate.eta_max_days}`,
    free_over_usd: rate.free_over_cents != null ? Number(rate.free_over_cents) / 100 : null,
    options: rows.map(r => ({ zone: r.zone, carrier: r.carrier, service: r.service, eta_days: `${r.eta_min_days}-${r.eta_max_days}`, base_usd: Number(r.base_cents) / 100 })),
  };
}

async function body(request: Request) { try { return await request.json<any>(); } catch { return null; } }

// 采购工作台 CSV 文本 → 记录数组（支持引号内逗号、BOM、CRLF）。
function parseProcurementCsv(text: string): any[] {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return [];
  const cells = (line: string) => {
    const out: string[] = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
      else if (ch === ',' && !q) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur); return out;
  };
  const head = cells(lines[0]).map(s => s.trim());
  return lines.slice(1).map(l => {
    const v = cells(l); const o: any = {};
    head.forEach((h, i) => { if (h) o[h] = (v[i] ?? '').trim(); });
    return o;
  });
}

const rid = () => crypto.randomUUID();

// ---------- 订单号国际标准：ISO 8601 日期 + Crockford Base32 + Mod-32 校验位 ----------
// 格式 XY-YYYYMMDD-XXXXXXXX-C（21 字符）：
//   XY          企业/品牌前缀（XYONG）
//   YYYYMMDD    ISO 8601 基本格式日期（UTC）
//   XXXXXXXX    8 位 Crockford Base32 密码学随机体；字母表剔除 I/L/O/U，避免 OCR 与手写混淆
//   C           1 位 Mod-32 加权校验位，覆盖日期与随机体，防录入错误与伪造
// 随机空间 32^8 ≈ 1.1×10^12 / 天；奇数权重与模 32 互质，任意单字符错值 100% 检出。
// 兼容：历史 XY-YYYYMMDD-XXXX（4 位 base36）旧单在查单/工单/中台均继续有效。
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function crockfordCheckDigit(body: string): string {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const v = CROCKFORD.indexOf(body[i]);
    if (v < 0) return '';
    sum = (sum + v * (2 * (i + 1) + 1)) % 32;
  }
  return CROCKFORD[(32 - (sum % 32)) % 32];
}

function orderNo(): string {
  const d = new Date();
  const stamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let body = '';
  for (let i = 0; i < 8; i++) body += CROCKFORD[bytes[i] & 31];
  return `XY-${stamp}-${body}-${crockfordCheckDigit(stamp + body)}`;
}

// Crockford 归一化：去空格、转大写、易混字符 I/L→1、O→0（仅用于回退匹配，不改写库中单号）
function normalizeOrderNo(raw: string): string {
  return String(raw || '').trim().toUpperCase().replace(/\s+/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}

function parseOrderNo(raw: string): {
  format: 'intl' | 'legacy' | 'invalid'; valid: boolean; canonical: string;
  date?: string; check_digit?: string; expected_check?: string; reason?: string;
} {
  const s = normalizeOrderNo(raw);
  const mIntl = /^XY-(\d{4})(\d{2})(\d{2})-([0-9A-HJKMNP-TV-Z]{8})-([0-9A-HJKMNP-TV-Z])$/.exec(s);
  if (mIntl) {
    const [, y, mo, dd, body, check] = mIntl;
    const iso = `${y}-${mo}-${dd}`;
    const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(dd)));
    if (isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== iso) {
      return { format: 'invalid', valid: false, canonical: s, reason: '日期无效' };
    }
    const expected = crockfordCheckDigit(`${y}${mo}${dd}${body}`);
    if (check !== expected) {
      return { format: 'intl', valid: false, canonical: s, date: iso, check_digit: check, expected_check: expected, reason: 'Mod-32 校验位不匹配' };
    }
    return { format: 'intl', valid: true, canonical: s, date: iso, check_digit: check };
  }
  const mLegacy = /^XY-(\d{8})-[0-9A-Z]{4}$/.exec(s);
  if (mLegacy) {
    const d8 = mLegacy[1];
    return { format: 'legacy', valid: true, canonical: s, date: `${d8.slice(0, 4)}-${d8.slice(4, 6)}-${d8.slice(6, 8)}` };
  }
  return { format: 'invalid', valid: false, canonical: s, reason: '订单号格式不正确' };
}

async function createAgentTask(env: Env, agent_name: string, task_type: string, priority: string, title: string, recommendation: string, payload: unknown = {}) {
  const id = rid();
  await env.DB.prepare(`INSERT INTO agent_tasks (id,agent_name,task_type,priority,title,recommendation,payload_json,requires_approval) VALUES (?,?,?,?,?,?,?,1)`)
    .bind(id, agent_name, task_type, priority, title, recommendation, JSON.stringify(payload)).run();
  return id;
}

// 自动化 Agent：每次 Cron / owner 手动触发都基于真实 D1 运营数据产出「待审任务」，
// 只提议不执行；执行必须走 owner 审查 → /api/ops/agent/execute（AGENT_POLICY Level 2）。
async function runGrowthAgent(env: Env) {
  const tasks: string[] = [];
  const one = async (sql: string) => { try { return await env.DB.prepare(sql).first<any>(); } catch { return null; } };
  const inventory = await env.DB.prepare(`SELECT p.sku,p.name,c.slug AS category,COALESCE(i.on_hand-i.reserved,0) AS available_qty FROM products p LEFT JOIN categories c ON c.id=p.category_id LEFT JOIN inventory i ON i.product_id=p.id WHERE p.status='published'`).all<any>();
  const lowStock = (inventory.results || []).filter((x: any) => Number(x.available_qty || 0) <= 10);
  const leads = await one(`SELECT COUNT(*) AS count FROM leads WHERE stage IN ('new','warm')`);
  const pendingShip = await one(`SELECT COUNT(*) AS count FROM orders WHERE status IN ('pending','processing')`);
  const openTickets = await one(`SELECT COUNT(*) AS count FROM support_tickets WHERE status='open'`);
  const pendingPay = await one(`SELECT COUNT(*) AS count FROM payments WHERE status='pending'`);
  if (lowStock.length) tasks.push(await createAgentTask(env, 'Growth & Inventory Agent', 'inventory_alert', 'high', `${lowStock.length} 个 SKU 库存偏低`, '检查补货周期并生成采购草案；AI 不得直接下采购单，需 owner 确认。', { items: lowStock }));
  if (Number(leads?.count || 0) > 0) tasks.push(await createAgentTask(env, 'CRM Agent', 'lead_followup', 'normal', `跟进 ${leads.count} 个活跃潜客`, '根据来源、兴趣品类和最近行为生成跟进草稿，发送前由 owner 批准。', { lead_count: Number(leads.count) }));
  if (Number(pendingShip?.count || 0) > 0) tasks.push(await createAgentTask(env, 'Fulfilment Agent', 'shipping_reminder', 'high', `${pendingShip.count} 笔订单待发货`, '汇总待发货订单并提醒 owner 在中台安排承运商与运单号；AI 不自动发货。', { orders: Number(pendingShip.count) }));
  if (Number(openTickets?.count || 0) > 0) tasks.push(await createAgentTask(env, 'Support Agent', 'support_backlog', 'normal', `${openTickets.count} 条客服工单待处理`, '汇总未回复工单，回复内容由 owner 审查后发出。', { tickets: Number(openTickets.count) }));
  if (Number(pendingPay?.count || 0) > 0) tasks.push(await createAgentTask(env, 'Finance Agent', 'payment_review', 'high', `${pendingPay.count} 笔支付待人工确认`, '仅提醒对账；支付确认属 Level 3，AI 永不自动确认。', { payments: Number(pendingPay.count) }));
  tasks.push(await createAgentTask(env, 'Content Agent', 'content_batch', 'normal', '生成本周四大品类内容草案', '为 Coffee / Tea / Truffle / Essential Oil 各生成一组内容选题与文案草稿，不自动发布。', { categories: ['coffee','tea','truffle','essential-oil'] }));
  return tasks;
}

// 上下单主流程：读服务端购物车 → 服务器端算价（防篡改）→ 建订单/明细/支付记录 → 锁库存 → 清购物车。
async function performCheckout(env: Env, b: any) {
  const sessionId = String(b?.session_id || '').trim();
  if (!sessionId) return { error: 'session_id required' as const, status: 400 as const };
  const c = b?.customer || {};
  if (!c.name || !c.email || !c.phone || !c.address) return { error: '收货人 / 邮箱 / 电话 / 地址必填', status: 400 as const };

  const cartRows = await env.DB.prepare(
    `SELECT ci.id AS cart_id, ci.quantity, ci.product_id, p.id AS pid, p.sku, p.name, p.price_cents, p.weight, p.unit
       FROM cart_items ci JOIN products p ON p.id = ci.product_id
      WHERE ci.session_id = ? ORDER BY ci.created_at`
  ).bind(sessionId).all<any>();
  const items = (cartRows.results || []).filter((r) => Number(r.quantity) > 0);
  if (!items.length) return { error: '购物车为空', status: 400 as const };

  // 优惠券（可选）
  let discountCents = 0;
  let couponId: string | null = null;
  const code = String(b?.coupon_code || '').trim().toUpperCase();
  let couponCode: string | null = null;
  if (code) {
    const coupon = await env.DB.prepare(`SELECT * FROM coupons WHERE UPPER(code)=? AND is_active=1 AND (starts_at IS NULL OR starts_at<=datetime('now')) AND (ends_at IS NULL OR ends_at>=datetime('now')) AND (max_uses IS NULL OR used_count<max_uses)`).bind(code).first<any>();
    if (!coupon) return { error: '优惠券无效或已过期', status: 400 as const };
    couponId = coupon.id; couponCode = coupon.code;
  }

  const subtotalCents = items.reduce((s, r) => s + Number(r.price_cents) * Math.floor(Number(r.quantity)), 0);
  if (couponId) {
    const coupon = await env.DB.prepare(`SELECT type,value,min_subtotal FROM coupons WHERE id=?`).bind(couponId).first<any>();
    if (subtotalCents < Number(coupon.min_subtotal || 0)) return { error: '未达到优惠券最低消费', status: 400 as const };
    discountCents = coupon.type === 'percentage'
      ? Math.round(subtotalCents * Math.min(100, Number(coupon.value)) / 100)
      : Math.min(Math.round(Number(coupon.value) * 100), subtotalCents);
  }
  // 物流配送：按收货国家 + 重量 + 满额免运费门槛服务端算运费（不可被前端篡改）。
  const weightKg = Math.max(0.2, items.reduce((s, r) => s + 0.5 * Math.floor(Number(r.quantity)), 0));
  const quote = await shippingQuote(env, String(c.country || ''), weightKg, Math.max(0, subtotalCents - discountCents));
  const shippingCents = Number(quote.shipping_cents || 0);
  const totalCents = Math.max(0, subtotalCents - discountCents) + shippingCents;

  const no = orderNo();
  const noteBits = [b?.note, couponCode ? `优惠码:${couponCode} -${(discountCents / 100).toFixed(2)}` : '', `运费:${(shippingCents / 100).toFixed(2)} ${quote.carrier || '待定'} ${quote.eta_days || ''}`].filter(Boolean).join(' | ');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO orders (order_no,customer_name,customer_phone,customer_email,shipping_address,status,total_cents,note) VALUES (?,?,?,?,?,'pending',?,?)`)
      .bind(no, String(c.name), String(c.phone), String(c.email), [c.address, c.city, c.province, c.country, c.postal_code].filter(Boolean).join(', '), totalCents, noteBits || null),
    ...items.map((r) => env.DB.prepare(`INSERT INTO order_items (order_id,product_id,quantity,unit_price_cents,unit_cost_cents,line_total_cents) SELECT id,?,?,?,?,? FROM orders WHERE order_no=?`)
      .bind(r.pid, Math.floor(Number(r.quantity)), Number(r.price_cents), 0, Number(r.price_cents) * Math.floor(Number(r.quantity)), no)),
    ...items.map((r) => env.DB.prepare(`UPDATE inventory SET reserved = reserved + ? WHERE product_id = ?`).bind(Math.floor(Number(r.quantity)), r.pid)),
    env.DB.prepare(`DELETE FROM cart_items WHERE session_id = ?`).bind(sessionId),
  ]);
  const order = await env.DB.prepare(`SELECT id FROM orders WHERE order_no=?`).bind(no).first<any>();
  // 运费落库 + 物流凭证预建（发货时中台补承运商/运单号，客户可自助查轨迹）。
  const ordCols = (await tableInfo(env, 'orders')).map(c => c.name);
  if (ordCols.includes('shipping_cents')) await env.DB.prepare(`UPDATE orders SET shipping_cents=? WHERE order_no=?`).bind(shippingCents, no).run();
  try {
    await env.DB.prepare(`INSERT INTO shipments (id,order_id,carrier,tracking_number,status) VALUES (?,?,?,NULL,'quoted')`)
      .bind(rid(), String(order.id), `${quote.carrier || '待定'} · ${quote.service || '标准'} · 预计 ${quote.eta_days || '-'} 天`).run();
    await env.DB.prepare(`INSERT INTO shipment_events (id,shipment_id,order_id,status,location,description) VALUES (?,?,?,?,?,?)`)
      .bind(rid(), 'quote', String(order.id), 'quoted', String(c.country || ''), `运费报价 US$${(shippingCents / 100).toFixed(2)}，${quote.carrier || ''} ${quote.service || ''}，预计 ${quote.eta_days || '-'} 天`).run();
  } catch { /* 物流表不可用时不影响下单 */ }
  // 支付框架：先落一条 pending 支付记录，接真实支付网关时替换 provider 即可。
  await env.DB.prepare(`INSERT INTO payments (id,order_id,provider,amount,currency,status) VALUES (?,?,?,?, 'USD','pending')`)
    .bind(rid(), String(order.id), String(b?.payment_method || 'bank_transfer'), totalCents / 100).run();
  // 客户档案：首次下单自动建档（customers 表）
  const cust = await env.DB.prepare(`SELECT id FROM customers WHERE email=?`).bind(String(c.email)).first<any>();
  if (cust) {
    await env.DB.prepare(`UPDATE customers SET updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(cust.id).run();
  } else {
    await env.DB.prepare(`INSERT INTO customers (id,email,first_name,country,language,source) VALUES (?,?,?,?,?,'storefront_checkout')`)
      .bind(rid(), String(c.email), String(c.name), String(c.country || ''), 'zh').run().catch(() => {});
  }
  if (couponId) await env.DB.prepare(`UPDATE coupons SET used_count = used_count + 1 WHERE id=?`).bind(couponId).run();
  await notifyOwner(env, `新订单 ${no} · US$${(totalCents / 100).toFixed(2)}`, [
    `订单号：${no}`,
    `客户：${c.name} / ${c.email} / ${c.phone}`,
    `收货地址：${[c.address, c.city, c.province, c.country, c.postal_code].filter(Boolean).join(', ')}`,
    `商品：${items.map((r) => `${r.name}×${r.quantity} US$${(Number(r.price_cents) * Number(r.quantity) / 100).toFixed(2)}`).join('; ')}`,
    `应付：US$${(totalCents / 100).toFixed(2)}${couponCode ? `（优惠 ${(discountCents / 100).toFixed(2)}）` : ''}`,
    `备注：${b?.note || '无'}`,
    '请到运营中台「订单」确认收款并安排发货。',
  ]);
  // 客户自动通知：订单确认函（发件人 xyong@xyong.ccwu.cc）
  await sendMail(env, String(c.email), `订单已确认 ${no} · XYONG 云南精品园`, [
    `尊敬的 ${c.name}，您好！`,
    `感谢您在 XYONG 云南精品园下单，订单号 ${no}。`,
    '',
    `商品清单：${items.map((r) => `${r.name} × ${Math.floor(Number(r.quantity))}`).join('；')}`,
    `订单金额：US$${(totalCents / 100).toFixed(2)}${couponCode ? `（含优惠 ${couponCode}）` : ''}`,
    `收货地址：${[c.address, c.city, c.province, c.country, c.postal_code].filter(Boolean).join(', ')}`,
    '',
    `付款方式：银行转账 / PayPal（收款信息请直接回复本邮件索取，汇款备注请填写订单号 ${no}）。`,
    '我们在运营中台人工确认收款后 1-2 个工作日内安排发货，发货后会把承运商与运单号发送至本邮箱。',
    '如有任何疑问，直接回复本邮件即可。',
  ]);
  return {
    ok: true as const, order_no: no, currency: 'USD' as const,
    subtotal_usd: subtotalCents / 100, discount_usd: discountCents / 100,
    shipping_usd: shippingCents / 100, total_usd: totalCents / 100,
    shipping_quote: { carrier: quote.carrier, service: quote.service, eta_days: quote.eta_days, free_shipping: quote.free_shipping, zone: quote.zone },
    tracking_url: `https://xyong.ccwu.cc/track?no=${encodeURIComponent(no)}&email=${encodeURIComponent(String(c.email))}`,
    payment_provider: 'manual_confirmation',
    payment_methods: ['bank_transfer', 'paypal'],
    payment_instructions: `Reply to the confirmation email for remittance details, quoting order ${no}.`,
  };
}

// ================= 四品目录自举（CSV 驱动，REV 受控 upsert） =================
// 目录数据来自 worker/src/catalog.generated.ts（由 db/product-catalog.csv 生成）。
// 每次 Worker 部署后首个请求执行：仅当该 SKU 的 CSV 内容 REV 变化时才覆盖商品字段，
// 运营在中台的手工改动不会被部署抹掉；库存只在首次插入时补齐，之后由订单与中台维护。
// 非四品分类与商品一律下线（三七、天麻等）。
let catalogSeeded = false;

async function tableInfo(env: Env, table: string) {
  const r = await env.DB.prepare(`PRAGMA table_info(${table})`).all<any>();
  return (r.results || []).map((x: any) => ({ name: String(x.name), type: String(x.type || '').toUpperCase(), notnull: Number(x.notnull || 0) === 1 }));
}

async function ensureCatalog(env: Env) {
  if (catalogSeeded) return;
  catalogSeeded = true;
  try {
    const cc = await tableInfo(env, 'categories');
    if (!cc.length) return;
    const cn = cc.map(c => c.name);
    const allowed = FOUR_CATEGORIES.map(c => `'${c.slug}'`).join(',');
    if (cn.includes('active')) {
      await env.DB.prepare(`UPDATE categories SET active=0 WHERE slug NOT IN (${allowed})`).run();
    }
    for (const c of FOUR_CATEGORIES) {
      const row: any = { slug: c.slug, name: c.name, active: 1 };
      const idCol = cc.find(x => x.name === 'id');
      if (idCol && idCol.type.includes('TEXT')) row.id = 'cat-' + c.slug;
      if (cn.includes('name_en')) row.name_en = c.name_en;
      const keys = Object.keys(row).filter(k => cn.includes(k));
      await env.DB.prepare(`INSERT OR IGNORE INTO categories (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
        .bind(...keys.map(k => row[k])).run();
    }
    const { results: cats } = await env.DB.prepare(`SELECT id,slug FROM categories WHERE slug IN (${allowed})`).all<any>();
    const catId: Record<string, any> = {};
    for (const c of (cats || [])) catId[String(c.slug)] = c.id;

    const pc = await tableInfo(env, 'products');
    if (!pc.length) return;
    const pn = pc.map(c => c.name);
    const idCol = pc.find(c => c.name === 'id');
    for (const p of SEED_PRODUCTS) {
      const marker = `|REV=${p.rev}`;
      const row: any = {
        sku: p.sku, name: p.name, category_id: catId[p.category], origin: p.origin, altitude: p.altitude,
        description: p.description, selling_points: (p.selling_points || '') + marker,
        unit: p.unit, weight: p.weight,
        price_cents: p.price_cents, cost_cents: p.cost_cents, safety_stock: 5, status: p.status,
        cover_url: p.cover_url, currency: 'USD',
      };
      if (idCol && idCol.type.includes('TEXT')) row.id = 'prd-' + p.sku;
      const keys = Object.keys(row).filter(k => pn.includes(k));
      const cur = await env.DB.prepare(`SELECT id,selling_points FROM products WHERE sku=?`).bind(p.sku).first<any>();
      if (cur) {
        // REV 相同 = CSV 该行没变，保留中台可能做过的手工修改；不同则按新数据覆盖。
        const unchanged = String(cur.selling_points || '').includes(marker);
        if (!unchanged) {
          const upd = keys.filter(k => k !== 'id');
          try {
            await env.DB.prepare(`UPDATE products SET ${upd.map(k => `${k}=?`).join(',')} WHERE id=?`)
              .bind(...upd.map(k => row[k]), cur.id).run();
            console.log('[catalog-sync] updated', p.sku, p.rev);
          } catch (e) { console.log('[catalog-sync] update failed:', p.sku); }
        }
      } else {
        await env.DB.prepare(`INSERT OR IGNORE INTO products (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
          .bind(...keys.map(k => row[k])).run();
      }
      const pr = await env.DB.prepare(`SELECT id FROM products WHERE sku=?`).bind(p.sku).first<any>();
      if (pr) {
        try {
          await env.DB.prepare(`INSERT OR IGNORE INTO inventory (product_id,on_hand,reserved) VALUES (?,?,0)`).bind(pr.id, p.on_hand).run();
        } catch { /* 不同版本 inventory 列定义，库存由中台调整接口维护 */ }
        // 实拍图集：表不存在时静默跳过，商城仍用 cover_url 显示主图。
        try {
          for (let i = 0; i < p.gallery.length; i++) {
            await env.DB.prepare(`INSERT OR IGNORE INTO product_images (product_id,image_url,is_cover,sort_order) VALUES (?,?,?,?)`)
              .bind(pr.id, p.gallery[i], i === 0 ? 1 : 0, i).run();
          }
        } catch { /* schema 无 product_images 表时忽略 */ }
      }
    }
    try {
      await env.DB.prepare(`UPDATE products SET status='offline' WHERE status='published' AND category_id NOT IN (SELECT id FROM categories WHERE active=1)`).run();
    } catch { /* 老版 schema 无 category_id，忽略 */ }
  } catch (e) {
    console.log('[catalog-seed] skipped:', e instanceof Error ? e.message : String(e));
  }
}

// ================= 验收测试订单清理（部署后首个请求执行一次，幂等） =================
// XYONG 8 项上线验收 / v3.3 全链路验收产生的测试订单，不应留在正式中台的订单、支付、发货与客户台账里。
// 严格按「已知测试订单号 + QA 测试邮箱前缀 + QA 备注」匹配，绝不触碰真实客户订单。
const TEST_ORDER_NOS = ['XY-20261219-BBMW', 'XY-20261219-GT3O'];
let hygieneDone = false;

async function cleanupTestOrders(env: Env) {
  if (hygieneDone) return null;
  hygieneDone = true;
  const out = { removed: 0, order_nos: [] as string[], released_reserved: 0 };
  try {
    const oc = await tableInfo(env, 'orders');
    if (!oc.length) return out;
    const on = oc.map(c => c.name);
    const where: string[] = [];
    if (on.includes('order_no')) where.push(`order_no IN (${TEST_ORDER_NOS.map(x => `'${x}'`).join(',')})`);
    if (on.includes('customer_email')) where.push(`customer_email LIKE 'qa-%@example.com'`);
    if (on.includes('note')) where.push(`note LIKE '%QA %'`);
    if (!where.length) return out;
    const { results: targets } = await env.DB.prepare(
      `SELECT id,order_no,status FROM orders WHERE ${where.join(' OR ')}`
    ).all<any>();
    for (const o of (targets || [])) {
      const items = await env.DB.prepare(`SELECT product_id,quantity FROM order_items WHERE order_id=?`).bind(o.id).all<any>().catch(() => ({ results: [] as any[] }));
      if (['pending', 'processing'].includes(String(o.status))) {
        for (const it of (items.results || [])) {
          const q = Math.floor(Number(it.quantity));
          try {
            await env.DB.prepare(`UPDATE inventory SET reserved = MAX(0, reserved - ?) WHERE product_id=?`).bind(q, it.product_id).run();
            out.released_reserved += q;
          } catch { /* inventory 结构差异时忽略 */ }
        }
      }
      await env.DB.prepare(`DELETE FROM order_items WHERE order_id=?`).bind(o.id).run();
      try { await env.DB.prepare(`DELETE FROM payments WHERE CAST(order_id AS INTEGER)=?`).bind(o.id).run(); } catch { /* 无表时忽略 */ }
      try { await env.DB.prepare(`DELETE FROM shipments WHERE CAST(order_id AS INTEGER)=?`).bind(o.id).run(); } catch { /* 无表时忽略 */ }
      try { await env.DB.prepare(`DELETE FROM shipment_events WHERE order_id=?`).bind(String(o.id)).run(); } catch { /* 无表时忽略 */ }
      await env.DB.prepare(`DELETE FROM orders WHERE id=?`).bind(o.id).run();
      out.removed += 1;
      out.order_nos.push(String(o.order_no));
    }
    for (const sql of [
      `DELETE FROM customers WHERE email LIKE 'qa-%@example.com'`,
      `DELETE FROM leads WHERE email LIKE 'qa-%@example.com'`,
      `DELETE FROM cart_items WHERE session_id LIKE 'qa-%'`,
      `DELETE FROM acquisition_events WHERE session_id LIKE 'qa-%'`,
      `DELETE FROM support_tickets WHERE email LIKE 'qa-%@example.com'`,
      // 照片上传通道验收时上传的一张非产品风景图，精确匹配文件名，绝不触碰 10 张真实产品实拍。
      `DELETE FROM product_images WHERE object_key LIKE '%hero-yunnan-ranges.webp%'`,
    ]) {
      try { await env.DB.prepare(sql).run(); } catch { /* 无表时忽略 */ }
    }
    if (out.removed) {
      try {
        await env.DB.prepare(`INSERT INTO settings (key,value) VALUES ('test_order_cleanup',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
          .bind(JSON.stringify({ at: new Date().toISOString(), ...out })).run();
      } catch { /* settings 不可用时仍完成清理 */ }
      console.log('[test-order-cleanup]', JSON.stringify(out));
    }
  } catch (e) {
    console.log('[test-order-cleanup] skipped:', e instanceof Error ? e.message : String(e));
  }
  return out;
}

async function hygieneProof(env: Env) {
  let cleanup: any = null;
  let remaining: number | null = null;
  try {
    const row = await env.DB.prepare(`SELECT value FROM settings WHERE key='test_order_cleanup' LIMIT 1`).first<any>();
    if (row?.value) { try { cleanup = JSON.parse(String(row.value)); } catch { cleanup = String(row.value); } }
  } catch { /* ignore */ }
  try {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM orders WHERE order_no IN (${TEST_ORDER_NOS.map(x => `'${x}'`).join(',')}) OR customer_email LIKE 'qa-%@example.com'`).first<any>();
    remaining = Number(r?.n ?? 0);
  } catch { /* ignore */ }
  return { test_orders_remaining: remaining, test_order_cleanup: cleanup };
}

// ================= 采购入库自举（CSV 驱动、REV 受控、幂等） =================
// db/procurement.csv → procurement.generated.ts → 部署后首个请求执行：
//   1) procurement_orders：采购单 / 购进记录（采购平台 11 字段；旧 schema 时完整明细落 notes JSON）
//   2) inventory_events：purchase_receipt 入库事件（按采购单号幂等，不重复入库）
//   3) inventory.on_hand：库存存在数据以真实采购数量为准
//   4) product_images：一体化实拍照片写入 D1 商品图集
// 采购单字段以采购平台表格为准，商务空值不编造，等用户在填写清单里补真实产地采集数据。
let procurementSeeded = false;

async function ensureProcurement(env: Env) {
  if (procurementSeeded) return;
  procurementSeeded = true;
  try {
    let cols = (await tableInfo(env, 'procurement_orders')).map(c => c.name);
    if (!cols.length) {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS procurement_orders (
        id TEXT PRIMARY KEY, po_number TEXT NOT NULL UNIQUE, sku TEXT NOT NULL,
        product_name TEXT, category TEXT, origin TEXT, spec TEXT, procurement_status TEXT,
        supplier TEXT, unit_cost_cny TEXT, moq TEXT, certification TEXT, photo_urls TEXT,
        quantity REAL NOT NULL, unit TEXT, unit_cost_usd REAL, total_cost_usd REAL,
        received_date TEXT, lot_no TEXT, data_status TEXT, notes TEXT, rev TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`).run();
      cols = (await tableInfo(env, 'procurement_orders')).map(c => c.name);
    }
    // v4.8.0：线上 D1 是 0001 旧 12 列 schema，采购平台扩展字段无处落库（只塞 notes）。
    // 在线幂等补列，让产品名称/产地/规格/状态/认证/照片等落到可见列，前端与中台可直接读。
    const PROC_EXT_COLS: Record<string, string> = {
      product_name: 'TEXT', category: 'TEXT', origin: 'TEXT', spec: 'TEXT',
      procurement_status: 'TEXT', unit_cost_cny: 'TEXT', moq: 'TEXT',
      certification: 'TEXT', photo_urls: 'TEXT', received_date: 'TEXT',
      data_status: 'TEXT', rev: 'TEXT',
      // v6.4 采购平台扩展字段：同类多品牌、海拔、联系方式、质量证书、运输方式和数量、备注
      brand: 'TEXT', altitude: 'TEXT', contact: 'TEXT', quality_cert: 'TEXT',
      shipping: 'TEXT', note: 'TEXT',
    };
    for (const [c, t] of Object.entries(PROC_EXT_COLS)) {
      if (!cols.includes(c)) {
        try { await env.DB.prepare(`ALTER TABLE procurement_orders ADD COLUMN ${c} ${t}`).run(); cols.push(c); }
        catch { /* 列已存在 / 无 DDL 权限时跳过 */ }
      }
    }
    let ic = (await tableInfo(env, 'inventory_events')).map(c => c.name);
    if (!ic.length) {
      try {
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS inventory_events (
          id TEXT PRIMARY KEY, product_id INTEGER NOT NULL, lot_id TEXT,
          event_type TEXT NOT NULL, quantity REAL NOT NULL, reference_type TEXT,
          reference_id TEXT, note TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )`).run();
        ic = (await tableInfo(env, 'inventory_events')).map(c => c.name);
      } catch { /* DDL 不可用时跳过 */ }
    }
    let pc = (await tableInfo(env, 'product_images')).map(c => c.name);
    if (!pc.length) {
      try {
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS product_images (
          id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER NOT NULL,
          object_key TEXT UNIQUE, image_url TEXT NOT NULL, image_type TEXT,
          sort_order INTEGER DEFAULT 0, is_cover INTEGER DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )`).run();
        pc = (await tableInfo(env, 'product_images')).map(c => c.name);
      } catch { /* DDL 不可用时跳过 */ }
    }
    const poc = await tableInfo(env, 'procurement_orders');
    const idCol = poc.find(c => c.name === 'id');

    for (const p of PROCUREMENT_LINES) {
      const marker = `|REV=${p.rev}`;
      // 完整采购平台字段 + 后端扩展字段，统一落在 notes JSON，保证任何 schema 版本都不丢数据。
      const detail = {
        product_name: p.product_name, category: p.category, origin: p.origin, spec: p.spec,
        procurement_status: p.procurement_status, supplier: p.supplier,
        unit_cost_cny: p.unit_cost_cny, moq: p.moq, certification: p.certification,
        note: p.note, photo_urls: p.photo_urls, quantity: p.quantity, unit: p.unit,
        received_date: p.received_date, lot_no: p.lot_no, unit_cost_usd: p.unit_cost_usd,
        price_usd: p.price_usd, data_status: p.data_status,
      };
      const row: any = {
        po_number: p.po_number, sku: p.sku, quantity: p.quantity, unit: p.unit,
        unit_cost_usd: p.unit_cost_usd, total_cost_usd: Math.round(p.unit_cost_usd * p.quantity * 100) / 100,
        lot_no: p.lot_no, notes: JSON.stringify(detail) + marker,
      };
      if (idCol && idCol.type.includes('TEXT')) row.id = 'po-' + p.po_number;
      if (cols.includes('procurement_status')) row.procurement_status = p.procurement_status;
      if (cols.includes('status')) row.status = p.procurement_status; // 兼容 0001 旧 schema
      if (cols.includes('supplier')) row.supplier = p.supplier || '待补充';
      if (cols.includes('product_name')) row.product_name = p.product_name;
      if (cols.includes('category')) row.category = p.category;
      if (cols.includes('origin')) row.origin = p.origin;
      if (cols.includes('spec')) row.spec = p.spec;
      if (cols.includes('unit_cost_cny')) row.unit_cost_cny = p.unit_cost_cny;
      if (cols.includes('moq')) row.moq = p.moq;
      if (cols.includes('certification')) row.certification = p.certification;
      if (cols.includes('photo_urls')) row.photo_urls = p.photo_urls.join('|');
      if (cols.includes('received_date')) row.received_date = p.received_date;
      if (cols.includes('data_status')) row.data_status = p.data_status;
      if (cols.includes('rev')) row.rev = p.rev;

      const cur = await env.DB.prepare(`SELECT * FROM procurement_orders WHERE po_number=?`).bind(p.po_number).first<any>();
      if (cur) {
        const note = String(cur.notes || '');
        // v4.8.0：平台 API 上传的数据优先，CSV seed 不再覆盖回写；旧行扩展列为空时回填一次。
        const apiOwned = note.includes('|API=');
        const needsBackfill = !cur.product_name || !cur.category || !cur.data_status;
        if (!apiOwned && (needsBackfill || !note.includes(marker))) {
          const keys = Object.keys(row).filter(k => cols.includes(k) && k !== 'id');
          await env.DB.prepare(`UPDATE procurement_orders SET ${keys.map(k => `${k}=?`).join(',')} WHERE id=?`)
            .bind(...keys.map(k => row[k]), cur.id).run();
          console.log('[procurement-sync] updated', p.po_number, p.rev, needsBackfill ? '(backfill columns)' : '(rev)');
        }
      } else {
        const keys = Object.keys(row).filter(k => cols.includes(k));
        await env.DB.prepare(`INSERT OR IGNORE INTO procurement_orders (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
          .bind(...keys.map(k => row[k])).run();
        console.log('[procurement-sync] inserted', p.po_number, p.rev);
      }

      const pr = await env.DB.prepare(`SELECT id FROM products WHERE sku=?`).bind(p.sku).first<any>();
      if (!pr) continue;
      const inv = await env.DB.prepare(`SELECT on_hand,reserved FROM inventory WHERE product_id=?`).bind(pr.id).first<any>().catch(() => null);
      if (!inv) {
        try { await env.DB.prepare(`INSERT OR IGNORE INTO inventory (product_id,on_hand,reserved) VALUES (?,0,0)`).bind(pr.id).run(); } catch { /* ignore */ }
      }
      // 入库事件幂等：reference_id 列存在则按 PO 精确判定，否则用 note 里的 PO= 标记。
      let exists: any = null;
      if (ic.length) {
        exists = ic.includes('reference_id')
          ? await env.DB.prepare(`SELECT id FROM inventory_events WHERE event_type='purchase_receipt' AND reference_id=? LIMIT 1`).bind(p.po_number).first<any>().catch(() => null)
          : await env.DB.prepare(`SELECT id FROM inventory_events WHERE event_type='purchase_receipt' AND note LIKE ? LIMIT 1`).bind(`%PO=${p.po_number}%`).first<any>().catch(() => null);
        if (!exists) {
          const ev: any = {
            id: rid(), product_id: pr.id, event_type: 'purchase_receipt',
            quantity: p.quantity, reference_type: 'procurement',
            note: `采购入库 ${p.lot_no} | ${p.received_date} | 实拍照片 ${p.photo_urls.length} 张 | 来源 ${p.data_status} | PO=${p.po_number}`,
          };
          if (ic.includes('reference_id')) ev.reference_id = p.po_number;
          const ek = Object.keys(ev).filter(k => ic.includes(k));
          await env.DB.prepare(`INSERT INTO inventory_events (${ek.join(',')}) VALUES (${ek.map(() => '?').join(',')})`)
            .bind(...ek.map(k => ev[k])).run();
          // 库存存在数据 = 真实采购数量（不叠加，避免与目录初始库存重复计数）。
          await env.DB.prepare(`UPDATE inventory SET on_hand=? WHERE product_id=?`).bind(p.quantity, pr.id).run();
        }
      }
      // 一体化实拍照片进 D1 图集
      if (pc.length) {
        for (let i = 0; i < p.photo_urls.length; i++) {
          const im: any = { product_id: pr.id, image_url: p.photo_urls[i], is_cover: i === 0 ? 1 : 0, sort_order: i };
          if (pc.includes('object_key')) im.object_key = `catalog/${p.sku}/${i}`;
          if (pc.includes('image_type')) im.image_type = 'product';
          const ik = Object.keys(im).filter(k => pc.includes(k));
          try {
            await env.DB.prepare(`INSERT OR IGNORE INTO product_images (${ik.join(',')}) VALUES (${ik.map(() => '?').join(',')})`)
              .bind(...ik.map(k => im[k])).run();
          } catch { /* 单张失败不阻塞 */ }
        }
      }
    }
  } catch (e) {
    console.log('[procurement-seed] skipped:', e instanceof Error ? e.message : String(e));
  }
}

async function procurementProof(env: Env) {
  const out: any = { purchase_orders: 0, receipt_events: 0, inventory_units: 0, catalog_photos: 0, units_by_po: {}, pending_sourcing: 0 };
  out.pending_sourcing = PROCUREMENT_LINES.filter(p => p.data_status.startsWith('placeholder')).length;
  try { out.purchase_orders = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM procurement_orders`).first<any>())?.n || 0); } catch { /* ignore */ }
  try { out.receipt_events = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM inventory_events WHERE event_type='purchase_receipt'`).first<any>())?.n || 0); } catch { /* ignore */ }
  try { out.inventory_units = Number((await env.DB.prepare(`SELECT SUM(on_hand) AS n FROM inventory`).first<any>())?.n || 0); } catch { /* ignore */ }
  try { out.catalog_photos = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM product_images`).first<any>())?.n || 0); } catch { /* ignore */ }
  try {
    const { results } = await env.DB.prepare(`SELECT po_number,quantity FROM procurement_orders ORDER BY po_number`).all<any>();
    for (const r of (results || [])) out.units_by_po[String(r.po_number)] = Number(r.quantity);
  } catch { /* ignore */ }
  return out;
}

// ================= 严格四品顺序 + 照片上传 → 网页自动更新通道 =================
// 商城 / 首页 / 中台 / 照片清单统一按此顺序：云南精品咖啡 → 云南古树茶 → 云南黑松露 → 云南植物精油
const CATEGORY_ORDER = ['coffee', 'tea', 'truffle', 'essential-oil'];
const CATEGORY_LABEL: Record<string, string> = {
  coffee: '云南精品咖啡', tea: '云南古树茶', truffle: '云南黑松露', 'essential-oil': '云南植物精油',
};
const catRank = (slug: string) => { const i = CATEGORY_ORDER.indexOf(slug); return i < 0 ? 99 : i; };

// v6.4 云南精品采购数据平台：四品严格顺序 SKU（对外规范名）。线上精油 D1 仍为历史 SKU，用别名双向映射，
// 既不破坏 product_images / product_fields / ad_config 既有链路，又让平台、模板、下拉菜单统一为 OIL-001。
const SKU_ORDER = ['COF-NUJ-001', 'TEA-LC-001', 'TRU-001-100g', 'OIL-001'];
const SKU_ALIAS: Record<string, string> = { 'OIL-001': 'SKU-1793888955283' };
const SKU_DISPLAY: Record<string, string> = { 'SKU-1793888955283': 'OIL-001' };
const normSku = (s: any) => { const k = String(s || '').trim(); return SKU_ALIAS[k] || k; };
const showSku = (s: any) => { const k = String(s || '').trim(); return SKU_DISPLAY[k] || k; };
const skuRank = (s: any) => { const i = SKU_ORDER.indexOf(showSku(s)); return i < 0 ? 99 : i; };

// 平台 / 中台共用的「可见列」定义：按用户指定顺序，扩展字段一律落可见列。
const PROC_FIELD_COLUMNS: { key: string; label: string; csv: string; input?: string }[] = [
  { key: 'po_number', label: '采购单号', csv: '采购单号' },
  { key: 'sku', label: 'SKU产品名称', csv: 'SKU', input: 'select' },
  { key: 'category', label: '品类', csv: '产品类别', input: 'select' },
  { key: 'brand', label: '品牌', csv: '品牌' },
  { key: 'origin', label: '产地', csv: '产地' },
  { key: 'altitude', label: '海拔', csv: '海拔' },
  { key: 'spec', label: '规格要点', csv: '规格要点' },
  { key: 'procurement_status', label: '采购状态', csv: '采购状态' },
  { key: 'supplier', label: '供应商', csv: '供应商' },
  { key: 'contact', label: '邮箱（电话）', csv: '邮箱（电话）' },
  { key: 'certification', label: '认证情况', csv: '认证情况' },
  { key: 'quality_cert', label: '质量证书', csv: '质量证书' },
  { key: 'moq', label: '起订量', csv: '起订量' },
  { key: 'shipping', label: '运输方式和数量', csv: '运输方式和数量' },
  { key: 'quantity', label: '数量', csv: '数量' },
  { key: 'unit_cost_cny', label: '采购单价', csv: '采购单价' },
  { key: 'note', label: '备注', csv: '备注' },
  { key: 'data_status', label: '数据状态', csv: '数据状态' },
  { key: 'photo_urls', label: '实拍照片', csv: '实拍照片' },
];
const PROC_CSV_HEADER = PROC_FIELD_COLUMNS.map(c => c.csv).join(',');

// 采购平台下拉选项：严格四品主 SKU + 已有采购单中真实出现过的同品类扩展品牌（不编造品牌）。
async function procurementOptions(env: Env) {
  const sku_options: any[] = SKU_ORDER.map((sku, i) => ({
    sku, name: CATEGORY_LABEL[CATEGORY_ORDER[i]], category: CATEGORY_ORDER[i], brand: '', primary: true,
  }));
  const category_options: any[] = CATEGORY_ORDER.map((slug, i) => ({
    slug, label: CATEGORY_LABEL[slug], sku: SKU_ORDER[i], brands: [] as string[],
  }));
  try {
    const rows = await env.DB.prepare(`SELECT sku,product_name,category,brand FROM procurement_orders`).all<any>();
    for (const r of rows.results || []) {
      const s = showSku(r.sku);
      if (!s) continue;
      const cat = String(r.category || '');
      const target = CATEGORY_ORDER.indexOf(cat) >= 0 ? cat : (CATEGORY_ORDER[skuRank(s)] || '');
      if (!sku_options.some(x => x.sku === s)) {
        sku_options.push({ sku: s, name: String(r.product_name || s), category: target,
          brand: String(r.brand || ''), primary: false });
      }
      const b = String(r.brand || '').trim();
      const co = category_options.find(x => x.slug === target);
      if (co && b && !co.brands.includes(b)) co.brands.push(b);
    }
  } catch { /* 表不可用时只返回四品主项 */ }
  sku_options.sort((a, b) => skuRank(a.sku) - skuRank(b.sku) || String(a.sku).localeCompare(String(b.sku)));
  return { sku_options, category_options, sku_order: SKU_ORDER, order: CATEGORY_ORDER,
    field_columns: PROC_FIELD_COLUMNS, csv_header: PROC_CSV_HEADER };
}

// 照片网页通道：真实 R2 实拍照片由 Worker 域 /media/photos/... 提供。
// 历史 CSV / 采购数据里混有 Pages 域的 https://xyong.ccwu.cc/media/photos/...，
// 该路径会命中 Pages SPA fallback 返回 HTML（浏览器显示为破图），统一在所有出口规范化。
const MEDIA_HOST = 'https://apixyong.ccwu.cc';
function normalizePhotoUrl(u: any): string {
  return String(u || '').trim()
    .replace(/^https?:\/\/xyong\.ccwu\.cc\/media\/photos\//i, MEDIA_HOST + '/media/photos/');
}
function cleanPhotoList(list: any[]): string[] {
  return Array.from(new Set((list || []).map(normalizePhotoUrl).filter((u: string) =>
    !!u && /^https?:\/\//i.test(u) && !/\.html?($|\?)/i.test(u)
  )));
}

// 产品设计广告位：严格四品顺序，主视觉与图集全部来自真实实拍照片，文案可在中台配置。
// 广告位取代商城卡片原来的灰底文字占位；照片上传后自动进入广告位候选，无需重新部署。
const AD_DEFAULT: Record<string, any> = {
  coffee: {
    zh: { eyebrow: '中国 · 云南 · 单一产地', headline: '云南精品咖啡', subline: '从怒江峡谷的咖啡园，到您杯中的风味。', tag: '实拍 · 产地直采', cta: '查看实拍与选购' },
    en: { eyebrow: 'YUNNAN · SINGLE ORIGIN', headline: 'Yunnan Specialty Coffee', subline: 'From the Nujiang valley to your cup.', tag: 'Real photos · Origin sourced', cta: 'Explore the collection' },
  },
  tea: {
    zh: { eyebrow: '中国 · 云南 · 古树茶', headline: '云南古树茶', subline: '一山一味，来自古茶树的真实记录。', tag: '实拍 · 古树原料', cta: '查看实拍与选购' },
    en: { eyebrow: 'YUNNAN · ANCIENT TREE', headline: 'Yunnan Ancient Tree Tea', subline: 'One mountain, one flavour — honestly documented.', tag: 'Real photos · Old trees', cta: 'Explore the collection' },
  },
  truffle: {
    zh: { eyebrow: '中国 · 云南 · 森林馈赠', headline: '云南黑松露', subline: '香格里拉高原产区的季节风味。', tag: '实拍 · 分级选品', cta: '查看实拍与选购' },
    en: { eyebrow: 'YUNNAN · FOREST HARVEST', headline: 'Yunnan Black Truffle', subline: 'A seasonal flavour from the highlands.', tag: 'Real photos · Graded', cta: 'Explore the collection' },
  },
  'essential-oil': {
    zh: { eyebrow: '中国 · 云南 · 植物芳香', headline: '云南植物精油', subline: '把云南的植物气息，装进一瓶。', tag: '实拍 · 植物萃取', cta: '查看实拍与选购' },
    en: { eyebrow: 'YUNNAN · BOTANICAL', headline: 'Yunnan Botanical Essential Oil', subline: 'Yunnan botanicals, bottled with care.', tag: 'Real photos · Botanical', cta: 'Explore the collection' },
  },
};

// 把照片通道的混排列表拆成资料库 SOP-02 定义的三类素材：
// 产品广告设计（-poster 海报） / 产品实拍照片（/media/photos 实拍） / 原始品牌素材（/assets 占位图）
function splitPhotos(list: string[]) {
  const design: string[] = [], gallery: string[] = [], brand: string[] = [];
  for (const u of cleanPhotoList(list)) {
    if (/-poster[.-]/i.test(u)) design.push(u);
    else if (/\/assets\//i.test(u)) brand.push(u);
    else gallery.push(u);
  }
  return { design, gallery, brand, candidates: [...design, ...gallery] };
}

// SOP-02 规定的英文详情页结构：产地 → 工艺 → 风味/功效 → 规格 → 行动号召
const SOP_SECTIONS = [
  { key: 'origin', zh: '产地', en: 'Origin' },
  { key: 'craft', zh: '工艺', en: 'Craft' },
  { key: 'flavor', zh: '风味 / 功效', en: 'Flavour / Benefits' },
  { key: 'spec', zh: '规格', en: 'Specification' },
  { key: 'cta', zh: '行动号召', en: 'Call to Action' },
];
const TODO_ZH = '待补充（按 SOP-02 列补足清单，未编造）';
const TODO_EN = 'To be supplied (SOP-02 material checklist, not fabricated)';

// ---------- 统一产品数据源（v5.0.0）----------
// 一个产品 = 唯一主视觉 hero + 实拍图集 gallery + 产品数据 + 详情页文案。
// 首页 / 商城 / 品类页 / 产品详情页 / 中台 全部只读 /api/store/catalog，不再各造一套视觉。
// 主视觉优先「产品广告设计」；无广告设计时用实拍首图并明确列入补足清单。
async function catalogPayload(env: Env) {
  const manifest = await photoManifest(env);
  // D1 只取已验证存在的列；其余真实产品字段来自 db/product-catalog.csv 生成的 SEED_PRODUCTS，
  // 避免查询引用不存在的列被 .catch 吞掉后整列数据变空（v5.0.1 修复）。
  const rows = await env.DB.prepare(
    `SELECT p.sku,p.name,p.origin,c.slug AS category,ROUND(p.price_cents/100.0,2) AS price_usd
       FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.status='published'`
  ).all<any>().catch(() => ({ results: [] as any[] }));
  const seedBySku: Record<string, any> = {};
  for (const p of SEED_PRODUCTS) seedBySku[String(p.sku)] = p;
  const bySlug: Record<string, any> = {};
  for (const r of (rows.results || [])) bySlug[String(r.category || '')] = r;
  const manifestBySlug: Record<string, any> = {};
  for (const c of manifest.categories) manifestBySlug[String(c.slug)] = c;
  const spaceBySku: Record<string, any> = {};
  for (const k of Object.keys((SPACE_SOURCE as any).products || {})) {
    const p: any = (SPACE_SOURCE as any).products[k];
    if (p?.sku) spaceBySku[String(p.sku)] = p;
  }
  const categories: any[] = [];
  for (let i = 0; i < CATEGORY_ORDER.length; i++) {
    const slug = CATEGORY_ORDER[i];
    const c = manifestBySlug[slug] || {};
    const r = bySlug[slug] || {};
    const sku = String(c.sku || r.sku || '');
    const seed = seedBySku[sku] || {};
    const sp = spaceBySku[sku] || {};
    const src = sp.sourcing || {};
    const product = {
      name: r.name || seed.name || '', name_en: seed.name_en || '',
      origin: r.origin || seed.origin || '', origin_en: seed.origin_en || '',
      description_zh: seed.description || '', description_en: seed.description_en || '',
      selling_points: seed.selling_points || '', unit: seed.unit || '', weight: seed.weight || '',
      available_qty: Number(seed.on_hand || 0), data_status: seed.data_status || '',
      price_usd: Number(r.price_usd || 0) || Math.round(Number(seed.price_cents || 0)) / 100,
    };
    const def = AD_DEFAULT[slug] || AD_DEFAULT.coffee;
    const { design, gallery, brand, candidates } = splitPhotos(c.photos || []);
    let cfg: any = {}, config_source = 'default';
    try {
      const raw = await getSetting(env, 'ad_config_' + slug);
      if (raw) { cfg = JSON.parse(raw); config_source = 'settings'; }
    } catch { /* 配置损坏时回退默认 */ }
    const configured = cleanPhotoList([cfg.hero])[0];
    // 主视觉只用统一设计海报（-poster）：上传的实拍照片只进实拍图集，绝不顶替设计海报
    const configuredDesign = (configured && design.indexOf(configured) >= 0) ? configured : '';
    const hero = configuredDesign || design[0] || gallery[0] || '';
    const hero_source = hero === configuredDesign && configuredDesign ? '中台 · 产品与页面统一设置'
      : design.indexOf(hero) >= 0 ? '资料库 · 产品广告设计'
      : '资料库 · 产品实拍照片（广告设计待补）';
    const ad_zh = { ...def.zh, ...(cfg.ad_zh || {}) };
    const ad_en = { ...def.en, ...(cfg.ad_en || {}) };
    ad_zh.headline = String(ad_zh.headline || product.name || CATEGORY_LABEL[slug]);
    ad_en.headline = String(ad_en.headline || CATEGORY_LABEL[slug]);
    const enabled = cfg.enabled !== false;
    ad_zh.enabled = enabled; ad_en.enabled = enabled;

    // SOP-02 素材校验：≥4 张实拍 / 1 张广告设计 / 产地故事 / 规格参数；缺项列清单，不编造
    const libraryPhotos = Array.isArray(sp.photos) ? sp.photos : [];
    const libraryAds = Array.isArray(sp.advertising) ? sp.advertising : [];
    const checks = [
      { key: 'real_photos', zh: '≥4 张实拍照片', en: 'At least 4 real photos', ok: gallery.length >= 4, value: gallery.length },
      { key: 'advertising', zh: '1 张产品广告设计', en: '1 advertising design', ok: design.length > 0 || libraryAds.length > 0, value: design.length || libraryAds.length },
      { key: 'origin_story', zh: '产地故事 / 产地数据', en: 'Origin story', ok: !!String(product.origin || src.origin || '').trim(), value: String(product.origin || src.origin || '').trim() ? 1 : 0 },
      { key: 'specs', zh: '规格参数', en: 'Specifications', ok: !!String(src.specs || '').trim(), value: String(src.specs || '').trim() ? 1 : 0 },
    ];
    const missing = checks.filter(x => !x.ok).map(x => x.zh);

    // 详情页文案按 SOP-02 五段结构，内容全部取自真实产品字段，空值标「待补充」
    const points = String(product.selling_points || '').split('|').filter(Boolean);
    const flavour = points.find(x => /风味|Notes|Flavour/i.test(x)) || String(src.notes || '').trim();
    const specBody = [String(src.specs || ''), [product.unit, product.weight].filter(Boolean).join(' ')].filter(Boolean).join(' ｜ ');
    const bodiesZh: Record<string, string> = {
      origin: String(product.origin || src.origin || '').trim() || TODO_ZH,
      craft: String(product.description_zh || '').trim() || TODO_ZH,
      flavor: flavour || TODO_ZH,
      spec: specBody || TODO_ZH,
      cta: 'Inquire & Order 询价下单 · 加入购物车',
    };
    const bodiesEn: Record<string, string> = {
      origin: String(product.origin_en || '').trim() || TODO_EN,
      craft: String(product.description_en || '').trim() || TODO_EN,
      flavor: flavour || TODO_EN,
      spec: [String(src.specs || ''), [product.unit, product.weight].filter(Boolean).join(' ')].filter(Boolean).join(' | ') || TODO_EN,
      cta: 'Inquire & Order · Add to cart',
    };
    const detail_copy = SOP_SECTIONS.map(s => ({
      key: s.key, label_zh: s.zh, label_en: s.en, body_zh: bodiesZh[s.key], body_en: bodiesEn[s.key],
    }));

    // 动态展示字段（v6.0）：来自 D1 product_fields，只取合规且可见的字段，
    // 中台增/删/改字段或改合规状态后，前端按此数组即时增减页面字段。
    // 英文值缺省或与中文同值时，用真实英文资料（SEED_PRODUCTS.description_en / origin_en）如实转译，不编造。
    let display_fields: any[] = [];
    try {
      const fr = await env.DB.prepare(
        `SELECT field_key,label_zh,label_en,value_zh,value_en,group_name FROM product_fields WHERE sku=? AND visible=1 AND compliance='approved' ORDER BY sort_order,field_key`
      ).bind(sku).all<any>();
      display_fields = (fr.results || [])
        .filter((x: any) => String(x.value_zh || x.value_en || '').trim() && !TODO_MARK.test(String(x.value_zh || '')))
        .map((x: any) => {
          const vz = String(x.value_zh || '');
          const ve = String(x.value_en || '');
          const en = (ve && ve !== vz && !/[\u4e00-\u9fa5]/.test(ve)) ? ve : fieldEnglish(sku, vz);
          return { key: x.field_key, group: x.group_name, label_zh: x.label_zh, label_en: x.label_en,
            value_zh: vz, value_en: en || vz };
        });
    } catch { /* 表不可用时回退空数组，页面仍显示产品主体 */ }

    categories.push({
      position: i + 1, slug, sku, name: String(product.name || c.name || CATEGORY_LABEL[slug]),
      name_en: String(product.name_en || sp.name_en || CATEGORY_LABEL[slug]),
      category_label: CATEGORY_LABEL[slug], origin: product.origin || '', price_usd: Number(product.price_usd || 0),
      currency: 'USD', unit: product.unit || '', weight: product.weight || '', available_qty: Number(product.available_qty || 0),
      data_status: product.data_status || '', description_zh: product.description_zh || '', description_en: product.description_en || '',
      hero, hero_source, design, gallery, brand_assets: brand, hero_candidates: candidates,
      photo_count: gallery.length, design_count: design.length,
      ad_zh, ad_en, ad: ad_zh, enabled, config_source,
      detail_copy, display_fields,
      listing: { zh: ad_zh.headline, en: ad_en.headline, keywords_zh: CATEGORY_LABEL[slug] + ' 产地直采 实拍', keywords_en: 'Yunnan ' + slug + ' origin sourced real photos' },
      cta: { primary: 'Inquire & Order', primary_zh: '询价下单', secondary: '加入购物车', url: '/product.html?sku=' + encodeURIComponent(sku) },
      links: {
        category_page: '/' + ({ 'essential-oil': 'oil' } as any)[slug] + '.html',
        detail_page: '/product.html?sku=' + encodeURIComponent(sku),
        shop: '/shop/?category=' + slug,
      },
      source: {
        library_root: '云南精品园网站/产品资料/' + CATEGORY_LABEL[slug],
        advertising: libraryAds.map((a: any) => a.path || ''),
        real_photos: libraryPhotos.map((a: any) => a.path || ''),
        product_data: '产品数据/成本与定价 · 采集原始数据',
        sop: 'OPC运营中枢/SOP作业手册/SOP-02 产品上架',
      },
      material_check: { sop: 'SOP-02 产品上架', ready: missing.length === 0, checks, missing },
      sourcing: src, compliance: sp.compliance || [],
    });
  }
  return {
    ok: true, version: '5.0.1', platform: 'XYONG 云南精品园 · 四品统一产品数据源',
    order: CATEGORY_ORDER, categories,
    total_photos: categories.reduce((s, c) => s + c.photo_count, 0),
    total_designs: categories.reduce((s, c) => s + c.design_count, 0),
    pending_materials: categories.filter(c => !c.material_check.ready).map(c => ({ slug: c.slug, missing: c.material_check.missing })),
    channel: '资料库 / D 盘「产品广告设计 + 产品实拍照片」→ /api/ops/photos/upload → R2 + D1 product_images → /api/store/catalog → 首页 / 商城 / 品类页 / 产品详情页 / 中台统一设置',
    photo_rule: '广告设计与实拍照片分开存放，主视觉唯一；Pages 域 /media/photos 规范化为 Worker 域避免 SPA fallback 破图',
    sop: { detail_structure: SOP_SECTIONS.map(s => s.key), site_structure: ['首页', 'shop 四个分类页', 'Inquire & Order 询单入口'], source: 'OPC运营中枢 SOP-01 / SOP-02 / 运营 Agent' },
  };
}

// 旧广告位接口保持兼容，但所有字段一律派生自统一 catalog，避免各页再出现另一套视觉。
async function adsPayload(env: Env) {
  const cat = await catalogPayload(env);
  const categories = cat.categories.map(c => ({
    position: c.position, slug: c.slug, sku: c.sku, name: c.name,
    category_label: c.category_label, origin: c.origin, price_usd: c.price_usd,
    hero: c.hero, hero_source: c.hero_source,
    photos: [...c.design, ...c.gallery, ...c.brand_assets], photo_count: c.photo_count + c.design_count + c.brand_assets.length,
    ad_zh: c.ad_zh, ad_en: c.ad_en, ad: c.ad, enabled: c.enabled, config_source: c.config_source,
    gallery: c.gallery, design: c.design, hero_candidates: c.hero_candidates,
    material_check: c.material_check, detail_copy: c.detail_copy, display_fields: c.display_fields, links: c.links,
  }));
  return {
    ok: true, version: cat.version, platform: 'XYONG 产品设计广告位（统一数据源）',
    order: cat.order, categories,
    total_photos: categories.reduce((s, c) => s + c.photo_count, 0),
    catalog_endpoint: '/api/store/catalog',
    channel: cat.channel, photo_rule: cat.photo_rule,
  };
}

// 照片清单 = CSV 生成的既有实拍图集（10 张真实照片） + D1/R2 上传的新照片（自动叠加）
// owner 删除/隐藏的照片 URL 清单（含预置旧照片：SEED_PRODUCTS.gallery / products.cover_url / /assets/）
async function hiddenPhotos(env: Env): Promise<Set<string>> {
  let arr: any[] = [];
  try { arr = JSON.parse(await getSetting(env, 'hidden_photos') || '[]'); } catch { arr = []; }
  return new Set(cleanPhotoList(Array.isArray(arr) ? arr : []));
}
async function saveHiddenPhotos(env: Env, set: Set<string>) {
  await setSetting(env, 'hidden_photos', JSON.stringify(Array.from(set)));
}
async function photoManifest(env: Env) {
  const seedBySku: Record<string, any> = {};
  for (const p of SEED_PRODUCTS) seedBySku[p.sku] = p;
  const hidden = await hiddenPhotos(env);
  const rows = await env.DB.prepare(
    `SELECT p.id,p.sku,p.name,c.slug AS category,p.cover_url FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.status='published'`
  ).all<any>().catch(() => ({ results: [] as any[] }));
  const uploaded = await env.DB.prepare(
    `SELECT pi.product_id,pi.image_url,pi.is_cover,pi.sort_order,pi.object_key FROM product_images pi ORDER BY pi.sort_order,pi.id`
  ).all<any>().catch(() => ({ results: [] as any[] }));
  const byProduct: Record<string, any[]> = {};
  for (const u of (uploaded.results || [])) (byProduct[String(u.product_id)] ||= []).push(u);
  const categories = (rows.results || []).map((r: any) => {
    const seed = seedBySku[String(r.sku)] || {};
    const base: string[] = Array.isArray(seed.gallery) ? [...seed.gallery] : [];
    if (r.cover_url && !base.includes(String(r.cover_url))) base.unshift(String(r.cover_url));
    const extra = (byProduct[String(r.id)] || []).map((u: any) => String(u.image_url)).filter(Boolean);
    // 过滤 owner 删除/隐藏的照片（含预置旧照片），全站图集与主视觉即时生效
    const photos = cleanPhotoList([...base, ...extra]).filter(u => !hidden.has(u));
    return {
      slug: String(r.category || ''), name: CATEGORY_LABEL[String(r.category)] || String(r.name),
      sku: String(r.sku), cover: photos[0] || '', photos,
      photo_count: photos.length, uploaded_count: extra.filter(u => !hidden.has(normalizePhotoUrl(u))).length,
      csv_photos: base.filter(u => !hidden.has(normalizePhotoUrl(u))).length,
    };
  }).sort((a, b) => catRank(a.slug) - catRank(b.slug));
  return {
    ok: true, order: CATEGORY_ORDER, categories, hidden: Array.from(hidden), hidden_count: hidden.size,
    total_photos: categories.reduce((s, c) => s + c.photo_count, 0),
    source: 'product-catalog.csv gallery + R2 photos + D1 product_images',
  };
}

// ================= 真实运营数据分析（全部取自 D1 业务表，无占位数据） =================
async function analyticsData(env: Env, days: number) {
  const win = Math.min(365, Math.max(1, Math.floor(days || 30)));
  const since = `datetime('now','-${win} days')`;
  const safeAll = async (sql: string, ...args: any[]) => { try { return (await env.DB.prepare(sql).bind(...args).all<any>()).results || []; } catch { return [] as any[]; } };
  const safeOne = async (sql: string, ...args: any[]) => { try { return await env.DB.prepare(sql).bind(...args).first<any>(); } catch { return null; } };
  const num = (v: any) => Number(v || 0);
  const money = (v: any) => Math.round(num(v) * 100) / 100;

  const ov = await safeOne(`SELECT COUNT(*) AS orders, SUM(total_cents) AS gmv_cents, AVG(total_cents) AS avg_cents FROM orders WHERE created_at >= ${since}`);
  const paid = await safeOne(`SELECT COUNT(*) AS orders, SUM(total_cents) AS revenue_cents FROM orders WHERE created_at >= ${since} AND status IN ('processing','shipped','completed')`);
  const allOrders = await safeOne(`SELECT COUNT(*) AS n FROM orders`);
  const ordersByStatus = await safeAll(`SELECT status, COUNT(*) AS count, ROUND(SUM(total_cents)/100.0,2) AS revenue_usd FROM orders GROUP BY status ORDER BY count DESC`);
  const payments = await safeAll(`SELECT status, COUNT(*) AS count, ROUND(SUM(amount),2) AS amount_usd FROM payments GROUP BY status`);
  const shipments = await safeAll(`SELECT status, COUNT(*) AS count FROM shipments GROUP BY status`);
  const categorySales = await safeAll(`SELECT c.slug AS category, p.sku, p.name, SUM(oi.quantity) AS units, ROUND(SUM(oi.line_total_cents)/100.0,2) AS revenue_usd, ROUND((SUM(oi.line_total_cents)-SUM(COALESCE(p.cost_cents,0)*oi.quantity))/100.0,2) AS gross_profit_usd FROM order_items oi JOIN products p ON p.id=oi.product_id LEFT JOIN categories c ON c.id=p.category_id JOIN orders o ON o.id=oi.order_id WHERE o.created_at >= ${since} GROUP BY p.id ORDER BY revenue_usd DESC`);
  const acquisition = await safeAll(`SELECT COALESCE(source,'direct') AS source, COUNT(*) AS events, SUM(CASE WHEN event_type='purchase' THEN 1 ELSE 0 END) AS purchases, ROUND(SUM(value_usd),2) AS value_usd FROM acquisition_events WHERE created_at >= ${since} GROUP BY source ORDER BY events DESC`);
  const inventory = await safeAll(`SELECT p.sku,p.name,c.slug AS category,i.on_hand,i.reserved,(i.on_hand-i.reserved) AS available_qty,p.price_cents,p.cost_cents,ROUND((p.price_cents-p.cost_cents)/100.0,2) AS unit_margin_usd FROM inventory i JOIN products p ON p.id=i.product_id LEFT JOIN categories c ON c.id=p.category_id ORDER BY available_qty ASC`);
  const proc = await safeOne(`SELECT COUNT(*) AS po_count, SUM(quantity) AS units, ROUND(SUM(total_cost_usd),2) AS cost_usd FROM procurement_orders`);
  const fulfil = await safeOne(`SELECT AVG((julianday(sh.shipped_at)-julianday(o.created_at))*24) AS avg_hours_to_ship, SUM(CASE WHEN sh.delivered_at IS NOT NULL THEN 1 ELSE 0 END) AS delivered FROM shipments sh JOIN orders o ON o.id=CAST(sh.order_id AS INTEGER)`);
  const pendingShip = await safeOne(`SELECT COUNT(*) AS n FROM orders WHERE status IN ('pending','processing')`);
  const cust = await safeOne(`SELECT COUNT(*) AS total FROM customers`);
  const repeat = await safeAll(`SELECT customer_email, COUNT(*) AS orders FROM orders GROUP BY customer_email HAVING orders > 1`);
  const support = await safeOne(`SELECT COUNT(*) AS tickets, SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) AS open_count FROM support_tickets`);
  const agent = await safeOne(`SELECT COUNT(*) AS runs FROM agent_runs`);
  const openTasks = await safeOne(`SELECT COUNT(*) AS n, SUM(CASE WHEN priority='high' THEN 1 ELSE 0 END) AS high FROM agent_tasks WHERE status='open'`);
  const daily = await safeAll(`SELECT substr(created_at,1,10) AS day, COUNT(*) AS orders, ROUND(SUM(total_cents)/100.0,2) AS revenue_usd FROM orders WHERE created_at >= ${since} GROUP BY day ORDER BY day DESC LIMIT 30`);
  const paidPayments = Number((payments as any[]).find(x => x.status === 'paid')?.count || 0);

  return {
    ok: true, real_data: true, currency: 'USD', window_days: win, generated_at: new Date().toISOString(),
    source_tables: ['orders','order_items','payments','shipments','inventory','products','categories','acquisition_events','customers','procurement_orders','support_tickets','agent_tasks','agent_runs'],
    overview: {
      gmv_usd: money(num(ov?.gmv_cents) / 100), recognized_revenue_usd: money(num(paid?.revenue_cents) / 100),
      orders_in_window: num(ov?.orders), orders_all_time: num(allOrders?.n), recognized_orders: num(paid?.orders),
      aov_usd: money(num(ov?.avg_cents) / 100), payment_success_rate: num(ov?.orders) ? money(paidPayments / num(ov?.orders) * 100) : 0,
      avg_fulfilment_hours: money(fulfil?.avg_hours_to_ship), pending_shipment_orders: num(pendingShip?.n),
      delivered_orders: num(fulfil?.delivered), customers: num(cust?.total), repeat_customers: (repeat as any[]).length,
      repeat_rate_pct: num(cust?.total) ? money((repeat as any[]).length / num(cust?.total) * 100) : 0,
    },
    orders_by_status: ordersByStatus, payments_by_status: payments, shipments_by_status: shipments,
    category_sales: categorySales, acquisition, inventory, daily_revenue: daily,
    procurement: { purchase_orders: num(proc?.po_count), units: num(proc?.units), cost_usd: money(proc?.cost_usd) },
    support: { tickets: num(support?.tickets), open: num(support?.open_count) },
    agent: { open_tasks: num(openTasks?.n), high_priority: num(openTasks?.high), executed_runs: num(agent?.runs) },
    low_stock: (inventory as any[]).filter(x => Number(x.available_qty) <= 10).map(x => ({ sku: x.sku, available_qty: Number(x.available_qty) })),
  };
}

// Agent 审查后下达执行：仅白名单动作，全部落库可审计，绝不碰资金与支付确认。
async function executeAgentAction(env: Env, task: any, acc: Access) {
  const type = String(task.task_type || '');
  const payload = (() => { try { return JSON.parse(String(task.payload_json || '{}')); } catch { return {}; } })();
  let action = ''; let detail = ''; let result = 'executed';
  if (type === 'content_batch') {
    action = 'content_draft_batch';
    const cats = payload.categories || ['coffee','tea','truffle','essential-oil'];
    let made = 0;
    for (const c of cats) {
      try {
        await env.DB.prepare(`INSERT INTO content_items (id,channel,title,body,status,ai_generated) VALUES (?,?,?,?,'draft',1)`)
          .bind(rid(), 'blog', `【AI 草案】${c} 产地故事与选购指南`, `由运营者 ${acc.name} 批准执行的 ${c} 品类内容草案，需人工润色后发布。`).run();
        made++;
      } catch {}
    }
    detail = `生成 ${made} 条内容草案（draft，不自动发布）`;
  } else if (type === 'lead_followup') {
    action = 'lead_followup_draft';
    const n = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM leads WHERE stage IN ('new','warm')`).first<any>())?.n || 0);
    try { await env.DB.prepare(`INSERT INTO content_items (id,channel,title,body,status,ai_generated) VALUES (?,?,?,?,'draft',1)`).bind(rid(), 'email', `【AI 草案】${n} 位潜客跟进邮件`, `由运营者 ${acc.name} 批准生成的跟进草稿，发送前需人工确认。`).run(); } catch {}
    detail = `生成 ${n} 位潜客的跟进草稿（未发送）`;
  } else if (type === 'inventory_alert') {
    action = 'restock_draft';
    const skus = (payload.items || []).map((x: any) => x.sku).filter(Boolean);
    detail = `生成补货建议草案：${skus.join(', ') || '按当前库存复核'}（AI 不直接下采购单，需 owner 在采购模块确认）`;
  } else if (type === 'shipping_reminder') {
    action = 'shipping_reminder';
    const n = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM orders WHERE status IN ('pending','processing')`).first<any>())?.n || 0);
    detail = `已汇总 ${n} 笔待发货订单，交运营者安排发货`;
  } else if (type === 'support_backlog') {
    action = 'support_backlog_summary';
    const n = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM support_tickets WHERE status='open'`).first<any>())?.n || 0);
    detail = `已汇总 ${n} 条待处理客服工单`;
  } else {
    result = 'no_action'; action = 'unsupported'; detail = `任务类型 ${type} 不在执行白名单内，仅记录`;
  }
  await env.DB.prepare(`INSERT INTO agent_runs (id,task_id,action,actor,result,detail) VALUES (?,?,?,?,?,?)`)
    .bind(rid(), String(task.id), action, acc.name, result, detail).run();
  if (result === 'executed') {
    await env.DB.prepare(`UPDATE agent_tasks SET status='completed',completed_at=CURRENT_TIMESTAMP WHERE id=?`).bind(task.id).run();
  }
  return { action, result, detail, task_id: task.id };
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext) {
    await runGrowthAgent(env);
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = corsOrigin(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { headers: { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'Content-Type, Authorization', 'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' } });
    const url = new URL(request.url);
    if (!catalogSeeded) await ensureCatalog(env);
    if (!hygieneDone) await cleanupTestOrders(env);
    if (!procurementSeeded) await ensureProcurement(env);
    if (!opsPlatformSeeded) await ensureOpsPlatform(env);
    if (!fieldsSeeded) await ensureFields(env);

    // 一次性访问码引导（v4.5.0 起永久关闭）：引导密钥已从公开仓库源码移除，
    // 任何 key 都不再返回访问码；凭据改由所有者自助设置 / 查看 / 轮换。
    if (url.pathname === '/api/ops/access/bootstrap') {
      return json({ error: 'Bootstrap permanently disabled', policy: '登录密码与分级访问码由 owner 在 /setup-password 或控制台自助管理' }, 410, origin);
    }

    // 统一权限网关（先于所有中台路由）
    const gate = await opsGate(request, env, url);
    if (gate) return gate;

    // Private R2-backed media gateway. Objects remain private in R2.
    if (url.pathname.startsWith('/media/')) {
      const key = decodeURIComponent(url.pathname.slice('/media/'.length));
      if (!key) return new Response('Not found', {status: 404});
      const obj = await env.ASSETS.get(key);
      if (!obj) return new Response('Not found', {status: 404});
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set('etag', obj.httpEtag);
      headers.set('cache-control', 'public, max-age=86400');
      return new Response(obj.body, {headers});
    }

    if (url.pathname === '/api/health') {
      const pm = await photoManifest(env);
      return json({ ok: true, service: 'xyong-commerce-api', version: '5.0.1', catalog: 'four-categories', data_source: 'product-catalog.csv',
        category_order: CATEGORY_ORDER, photo_channel: { total_photos: pm.total_photos, uploaded_count: pm.categories.reduce((s, c) => s + c.uploaded_count, 0), page_auto_update: true, normalized_host: MEDIA_HOST },
        unified_catalog: { enabled: true, endpoint: '/api/store/catalog', ops_endpoint: '/api/ops/catalog', settings: '/api/ops/ads/config',
          rule: '一个产品 = 唯一主视觉 + 实拍图集 + 产品数据 + SOP-02 详情文案；首页/商城/品类页/详情页只读此接口',
          sop: 'OPC运营中枢 SOP-01（首页+shop四分类页+Inquire & Order）/ SOP-02（≥4实拍+1广告设计+产地故事+规格参数）' },
        ad_creatives: { enabled: true, slots: CATEGORY_ORDER.length, endpoint: '/api/store/ads', settings: '/api/ops/ads/config' },
        order_no_scheme: { standard: 'XY-YYYYMMDD-XXXXXXXX-C', date: 'ISO 8601 basic (UTC)',
          body: '8 chars Crockford Base32 via crypto.getRandomValues', check_digit: '1 char Mod-32 weighted',
          legacy_compatible: true, validate_endpoint: '/api/orders/validate' },
        ...(await hygieneProof(env)), procurement: await procurementProof(env), ops_platform: await opsPlatformProof(env),
        space_source: { connected: true, space_id: SPACE_SOURCE.space_id, rev: 'b715077ee932',
          docs: SPACE_SOURCE.stats.docs, agents: SPACE_SOURCE.stats.agents, sops: SPACE_SOURCE.stats.sops,
          modules: SPACE_SOURCE.modules.length, products: Object.keys(SPACE_SOURCE.products).length,
          channel: 'space.generated.ts → /api/store/space → 品类页 / 中台' } }, 200, origin);
    }

    // ================= 手机端实地采集页 =================
    if (url.pathname === '/field' || url.pathname === '/field/') {
      return new Response(FIELD_PAGE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    if (url.pathname === '/api/field/ping' && request.method === 'POST') {
      // 兼容两种前端：旧版把 token 放在 body，新版放 Authorization 头。
      const b: any = await request.json().catch(() => ({}));
      const t = String(b?.token || '').trim();
      const probe = t ? new Request(request.url, { method: 'POST', headers: { Authorization: 'Bearer ' + t } }) : request;
      const acc = await resolveAccess(probe, env);
      return json({ ok: !!acc, role: acc?.role || null }, acc ? 200 : 401, origin);
    }

    // 提交实地采集报告（手机端）
    if (url.pathname === '/api/field/reports' && request.method === 'POST') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      const body: any = await request.json().catch(() => ({}));
      const category = String(body.category || '');
      const data = body.data || {};
      const name = String(data.name_zh || data.name_en || '').trim();
      if (!['coffee', 'tea', 'truffle', 'oil'].includes(category)) return json({ error: '无效的产品类别' }, 400, origin);
      if (!name) return json({ error: '缺少产品名称' }, 400, origin);
      const id = 'FR-' + Date.now().toString(36).toUpperCase() + '-' + rid().slice(0, 4).toUpperCase();
      const photos: any[] = [];
      for (const p of (body.photos || []).slice(0, 30)) {
        if (!p?.b64) continue;
        const key = `field/${id}/${p.slot || 'photo'}-${photos.length}-${Date.now()}.jpg`;
        try {
          const bytes = Uint8Array.from(atob(String(p.b64)), (ch) => ch.charCodeAt(0));
          await env.ASSETS.put(key, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
          photos.push({ slot: String(p.slot || 'extra'), key, url: `/media/${key}` });
        } catch { /* 单张失败不阻塞 */ }
      }
      const docs: any[] = [];
      for (const d of (body.docs || []).slice(0, 20)) {
        const files: any[] = [];
        for (const f of (d.files || []).slice(0, 6)) {
          if (!f?.b64) continue;
          const ext = String(f.mime || '').includes('pdf') ? 'pdf' : 'jpg';
          const key = `field/${id}/doc-${docs.length}-${files.length}-${Date.now()}.${ext}`;
          try {
            const bytes = Uint8Array.from(atob(String(f.b64)), (ch) => ch.charCodeAt(0));
            await env.ASSETS.put(key, bytes, { httpMetadata: { contentType: f.mime || 'application/octet-stream' } });
            files.push({ name: String(f.name || '文件'), mime: String(f.mime || ''), key, url: `/media/${key}` });
          } catch { /* 跳过 */ }
        }
        docs.push({ type: String(d.type || ''), no: String(d.no || ''), issuer: String(d.issuer || ''), expiry: String(d.expiry || ''), files });
      }
      await env.DB.prepare(`INSERT INTO field_reports (id,category,product_name,data_json,photos_json,docs_json,status) VALUES (?,?,?,?,?,?,'submitted')`)
        .bind(id, category, name, JSON.stringify(data), JSON.stringify(photos), JSON.stringify(docs)).run();
      await notifyOwner(env, '新实地采集报告：' + name, [
        `编号：${id}`,
        `类别：${category}`,
        `地点：${String(data.origin || '')}`,
        `照片 ${photos.length} 张 / 合规文件 ${docs.length} 份`,
        '请到运营中台「实地采集」页审核并转为商品。',
      ]);
      return json({ ok: true, id, photos: photos.length, docs: docs.length }, 201, origin);
    }

    // 手机端查看自己提交过的报告
    if (url.pathname === '/api/field/reports' && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      const { results } = await env.DB.prepare(`SELECT id,category,product_name,status,created_at FROM field_reports ORDER BY created_at DESC LIMIT 20`).all();
      return json({ reports: results }, 200, origin);
    }


    // ================= 商城公开接口 =================
    if (url.pathname === '/api/store/products' && request.method === 'GET') {
      const { results } = await env.DB.prepare(
        `SELECT p.id AS id, p.sku AS sku,
                p.name AS name, p.name AS name_zh, p.name AS name_en,
                c.slug AS category, c.name AS brand_name,
                p.origin AS origin, p.altitude AS altitude, p.unit AS unit, p.weight AS weight,
                p.description AS description, p.description AS description_zh, p.description AS description_en,
                p.selling_points AS selling_points,
                ROUND(p.price_cents / 100.0, 2) AS price_usd, p.price_cents AS price_cents,
                COALESCE(p.currency, 'USD') AS currency,
                p.cover_url AS cover_url, p.cover_url AS image_url,
                COALESCE(i.on_hand - i.reserved, 0) AS available_qty
           FROM products p
           JOIN categories c ON c.id = p.category_id
           LEFT JOIN inventory i ON i.product_id = p.id
          WHERE p.status = 'published' AND c.active = 1
          ORDER BY CASE c.slug WHEN 'coffee' THEN 1 WHEN 'tea' THEN 2 WHEN 'truffle' THEN 3 WHEN 'essential-oil' THEN 4 ELSE 9 END, p.id`
      ).all();
      // 由 CSV 生成的目录补充中英名称/描述、实拍图集、数据状态（D1 只存中文主档）。
      const bySku: Record<string, any> = {};
      for (const p of SEED_PRODUCTS) bySku[p.sku] = p;
      // 资料库真实采集数据 / 合规文件 / 实拍与广告素材节点（scripts/sync-space.py 生成）。
      const spaceBySku: Record<string, any> = {};
      for (const s of Object.keys(SPACE_SOURCE.products)) spaceBySku[SPACE_SOURCE.products[s].sku] = SPACE_SOURCE.products[s];
      // 照片上传通道：R2/D1 新上传的照片自动叠加到商城图集，无需重新部署即可更新页面。
      const uploaded = await env.DB.prepare(
        `SELECT pi.product_id,pi.image_url,pi.is_cover,pi.sort_order FROM product_images pi ORDER BY pi.sort_order,pi.id`
      ).all<any>().catch(() => ({ results: [] as any[] }));
      const byProduct: Record<string, string[]> = {};
      for (const u of (uploaded.results || [])) (byProduct[String(u.product_id)] ||= []).push(String(u.image_url));
      // 统一口径：主视觉与实拍图集一律取自 /api/store/catalog，商城不再自己拼一套
      const uniBySlug: Record<string, any> = {};
      for (const c of (await catalogPayload(env)).categories) uniBySlug[c.slug] = c;
      const enriched = (results || []).map((r: any) => {
        const p = bySku[String(r.sku)];
        const sp = spaceBySku[String(r.sku)];
        const base: string[] = p?.gallery ? [...p.gallery] : [];
        if (r.image_url && !base.includes(String(r.image_url))) base.unshift(String(r.image_url));
        const ownGallery = cleanPhotoList([...base, ...(byProduct[String(r.id)] || [])]);
        const uni = uniBySlug[String(r.category)];
        const gallery = uni ? [...uni.gallery] : ownGallery;
        const hero = uni?.hero || normalizePhotoUrl(r.cover_url);
        return p ? {
          ...r,
          cover_url: hero,
          image_url: hero,
          hero_source: uni?.hero_source || '照片通道',
          name_en: p.name_en || r.name_en,
          description_en: p.description_en || r.description_en,
          origin_en: p.origin_en,
          gallery,
          data_status: p.data_status,
          sourcing: sp?.sourcing || null,
          compliance: sp?.compliance || [],
          space_assets: sp ? { photos: sp.photos, advertising: sp.advertising, source_url: SPACE_SOURCE.space_url } : null,
          detail_page: uni?.links?.detail_page || '',
          detail_copy: uni?.detail_copy || [],
        } : { ...r, cover_url: hero, image_url: hero, gallery };
      }).sort((a: any, b: any) => catRank(String(a.category)) - catRank(String(b.category)));
      return json({ products: enriched, currency: 'USD', data_source: 'product-catalog.csv', space_data_source: SPACE_SOURCE.space_url, category_order: CATEGORY_ORDER, unified_by: '/api/store/catalog' }, 200, origin);
    }

    // 统一产品数据源（公开只读）：严格四品顺序，唯一主视觉 + 实拍图集 + 产品数据 + SOP-02 详情文案。
    if (url.pathname === '/api/store/catalog' && request.method === 'GET') {
      return json(await catalogPayload(env), 200, origin);
    }

    // 产品设计广告位（公开只读）：保持兼容，字段全部派生自统一 catalog。
    if (url.pathname === '/api/store/ads' && request.method === 'GET') {
      return json(await adsPayload(env), 200, origin);
    }

    // 资料库运营资料（公开只读）：8 大模块 / 21 篇文档 / 7 个 Agent 角色 / 5 份 SOP / 四品真实采集数据。
    if (url.pathname === '/api/store/space' && request.method === 'GET') {
      return json({ ok: true, source: SPACE_SOURCE.source, space_url: SPACE_SOURCE.space_url,
        generated_from: SPACE_SOURCE.generated_from, stats: SPACE_SOURCE.stats,
        category_order: SPACE_SOURCE.category_order, modules: SPACE_SOURCE.modules,
        products: SPACE_SOURCE.products, agents: SPACE_SOURCE.agents, sops: SPACE_SOURCE.sops,
        templates: SPACE_SOURCE.templates, documents: SPACE_SOURCE.documents,
        databases: SPACE_SOURCE.databases,
        channel: '资料库 → scripts/sync-space.py → space.generated.ts → /api/store/space → 品类页 / 中台' }, 200, origin);
    }
    // 公开只读运营看板数据源：全部取自真实业务表，不暴露客户 PII、成本与访问码。
    if (url.pathname === '/api/store/operations' && request.method === 'GET') {
      const a: any = await analyticsData(env, Number(url.searchParams.get('days') || 30));
      const recent = await env.DB.prepare(
        `SELECT o.order_no, o.status, p.status AS payment_status, ROUND(o.total_cents/100.0,2) AS total_usd, o.created_at FROM orders o LEFT JOIN payments p ON CAST(p.order_id AS INTEGER)=o.id ORDER BY o.created_at DESC LIMIT 8`
      ).all<any>().catch(() => ({ results: [] as any[] }));
      return json({
        ok: true, real_data: true, currency: 'USD', generated_at: a.generated_at,
        category_order: CATEGORY_ORDER, overview: a.overview,
        orders_by_status: a.orders_by_status, shipments_by_status: a.shipments_by_status,
        category_sales: (a.category_sales as any[]).map((x: any) => ({
          category: x.category, sku: x.sku, name: x.name, units: x.units, revenue_usd: x.revenue_usd })),
        inventory: (a.inventory as any[]).map((x: any) => ({
          sku: x.sku, name: x.name, category: x.category, on_hand: x.on_hand,
          reserved: x.reserved, available_qty: x.available_qty })),
        low_stock: a.low_stock, daily_revenue: a.daily_revenue,
        recent_orders: (recent.results || []).map((r: any) => ({
          order_no: r.order_no, status: r.status, payment_status: r.payment_status,
          total_usd: r.total_usd, created_at: r.created_at })),
        procurement: a.procurement, support: a.support, agent: a.agent,
        space: { source: SPACE_SOURCE.source, space_url: SPACE_SOURCE.space_url, stats: SPACE_SOURCE.stats },
        channel: 'D1 真实业务表 → /api/store/operations → 运营看板页',
      }, 200, origin);
    }
    // 公开只读「云南精品采购数据平台」数据源：四品严格顺序 + 采购单 + 资料库实拍照片 + 库存存在数据。
    // 不暴露成本、客户 PII 与访问码；写操作一律走 /api/ops/procurement/upload 且需 owner。
    if (url.pathname === '/api/store/procurement' && request.method === 'GET') {
      const pos = await env.DB.prepare(`SELECT * FROM procurement_orders`).all<any>().catch(() => ({ results: [] as any[] }));
      const imgs = await env.DB.prepare(`SELECT p.sku,c.slug AS category,i.image_url,i.is_cover,i.sort_order FROM product_images i JOIN products p ON p.id=i.product_id LEFT JOIN categories c ON c.id=p.category_id ORDER BY i.sort_order`).all<any>().catch(() => ({ results: [] as any[] }));
      const inv = await env.DB.prepare(`SELECT p.sku,c.slug AS category,i.on_hand,i.reserved FROM inventory i JOIN products p ON p.id=i.product_id LEFT JOIN categories c ON c.id=p.category_id`).all<any>().catch(() => ({ results: [] as any[] }));
      const photos: any[] = imgs.results || [];
      const categories = CATEGORY_ORDER.map(c => {
        const cp = photos.filter((x: any) => x.category === c);
        return {
          category: c, sku: showSku((cp[0] || {}).sku || '') || SKU_ORDER[catRank(c)] || '', photo_count: cp.length,
          cover: (cp.find((x: any) => x.is_cover) || cp[0] || {}).image_url || '',
          photos: cp.map((x: any) => x.image_url),
          on_hand: (inv.results || []).filter((x: any) => x.category === c).reduce((s: number, x: any) => s + Number(x.on_hand || 0), 0),
        };
      });
      const orders = (pos.results || []).map((r: any) => ({
        po_number: r.po_number, sku: showSku(r.sku), product_name: r.product_name || '', category: r.category || '',
        brand: r.brand || '', origin: r.origin || '待补充', altitude: r.altitude || '待补充',
        spec: r.spec || '', procurement_status: r.procurement_status || '',
        supplier: r.supplier || '', certification: r.certification || '', quality_cert: r.quality_cert || '',
        moq: r.moq || '', shipping: r.shipping || '', note: r.note || '',
        quantity: Number(r.quantity || 0), unit: r.unit || '件',
        received_date: r.received_date || '', data_status: r.data_status || '', rev: r.rev || '',
        unit_cost_cny: r.unit_cost_cny || '',
        photo_urls: String(r.photo_urls || '').split('|').filter(Boolean),
      })).sort((a: any, b: any) => catRank(a.category) - catRank(b.category) || skuRank(a.sku) - skuRank(b.sku));
      // contact（供应商邮箱/电话）属商务联系方式，仅中台可见，公开接口不输出
      return json({
        ok: true, platform: '云南精品采购数据平台', former_name: '云南特色产品 · 采购工作台',
        order: CATEGORY_ORDER, sku_order: SKU_ORDER, categories, purchase_orders: orders,
        field_columns: PROC_FIELD_COLUMNS, csv_header: PROC_CSV_HEADER,
        ...(await procurementOptions(env)),
        total_photos: photos.length, total_orders: orders.length,
        channel: '资料库 / D 盘实拍 → /api/ops/photos/upload → R2 + product_images → /api/store/procurement → 前端平台页',
        field_policy: '产地/海拔等空值原样落库并标注「待补充」，不编造',
      }, 200, origin);
    }
    // 中台同源资料库视图（走统一权限网关，viewer 可读）
    if (url.pathname === '/api/ops/space' && request.method === 'GET') {
      const acc = await resolveAccess(request, env);
      return json({ ok: true, role: acc?.role, source: SPACE_SOURCE.source, space_url: SPACE_SOURCE.space_url,
        stats: SPACE_SOURCE.stats, category_order: SPACE_SOURCE.category_order,
        modules: SPACE_SOURCE.modules, products: SPACE_SOURCE.products,
        agents: SPACE_SOURCE.agents, sops: SPACE_SOURCE.sops, templates: SPACE_SOURCE.templates,
        documents: SPACE_SOURCE.documents, databases: SPACE_SOURCE.databases }, 200, origin);
    }

    // ---------- 服务端购物车（cart_items 表） ----------
    if (url.pathname === '/api/cart' && request.method === 'GET') {
      const sessionId = url.searchParams.get('session_id') || '';
      if (!sessionId) return json({ error: 'session_id required' }, 400, origin);
      const { results } = await env.DB.prepare(
        `SELECT CAST(ci.product_id AS INTEGER) AS product_id, ci.quantity, p.sku, p.name, p.price_cents, ROUND(p.price_cents/100.0,2) AS price_usd,
                p.cover_url AS image_url, COALESCE(p.currency,'USD') AS currency,
                COALESCE(i.on_hand - i.reserved, 0) AS available_qty
           FROM cart_items ci
           JOIN products p ON p.id = ci.product_id
           LEFT JOIN inventory i ON i.product_id = p.id
          WHERE ci.session_id = ? AND p.status='published'
          ORDER BY ci.created_at`
      ).bind(sessionId).all();
      return json({ items: results, currency: 'USD' }, 200, origin);
    }

    if (url.pathname === '/api/cart' && request.method === 'POST') {
      const b = await body(request);
      if (!b?.session_id || !b?.product_id) return json({ error: 'session_id / product_id required' }, 400, origin);
      const qty = Math.max(1, Math.floor(Number(b.quantity ?? 1)));
      const prod = await env.DB.prepare(`SELECT id FROM products WHERE id=? AND status='published'`).bind(String(b.product_id)).first<any>();
      if (!prod) return json({ error: '商品不存在或未上架' }, 404, origin);
      // 先设置数量（含替换语义），否则累加
      if (b.set_quantity) {
        if (qty <= 0) {
          await env.DB.prepare(`DELETE FROM cart_items WHERE session_id=? AND product_id=?`).bind(String(b.session_id), prod.id).run();
          return json({ ok: true, removed: true }, 200, origin);
        }
        const existing = await env.DB.prepare(`SELECT id FROM cart_items WHERE session_id=? AND product_id=?`).bind(String(b.session_id), prod.id).first<any>();
        if (existing) {
          await env.DB.prepare(`UPDATE cart_items SET quantity=? WHERE id=?`).bind(qty, existing.id).run();
          return json({ ok: true }, 200, origin);
        }
        await env.DB.prepare(`INSERT INTO cart_items (id,session_id,product_id,quantity) VALUES (?,?,?,?)`).bind(rid(), String(b.session_id), prod.id, qty).run();
        return json({ ok: true }, 201, origin);
      }
      const existing = await env.DB.prepare(`SELECT id,quantity FROM cart_items WHERE session_id=? AND product_id=?`).bind(String(b.session_id), prod.id).first<any>();
      if (existing) {
        await env.DB.prepare(`UPDATE cart_items SET quantity=quantity+? WHERE id=?`).bind(qty, existing.id).run();
        return json({ ok: true, quantity: Number(existing.quantity) + qty }, 200, origin);
      }
      await env.DB.prepare(`INSERT INTO cart_items (id,session_id,product_id,quantity) VALUES (?,?,?,?)`).bind(rid(), String(b.session_id), prod.id, qty).run();
      return json({ ok: true, quantity: qty }, 201, origin);
    }

    if (url.pathname === '/api/cart' && request.method === 'DELETE') {
      const sessionId = url.searchParams.get('session_id') || '';
      const productId = url.searchParams.get('product_id') || '';
      if (!sessionId) return json({ error: 'session_id required' }, 400, origin);
      if (productId) {
        await env.DB.prepare(`DELETE FROM cart_items WHERE session_id=? AND product_id=?`).bind(sessionId, productId).run();
      } else {
        await env.DB.prepare(`DELETE FROM cart_items WHERE session_id=?`).bind(sessionId).run();
      }
      return json({ ok: true }, 200, origin);
    }

    // ---------- 结账：建订单 + 支付占位 + 锁库存 ----------
    if (url.pathname === '/api/checkout' && request.method === 'POST') {
      const b = await body(request);
      const result = await performCheckout(env, b);
      if ('error' in result) return json({ error: result.error }, result.status, origin);
      return json(result, 201, origin);
    }

    // ---------- 照片通道（公开）：网页加载时读取最新图集，上传后自动更新页面 ----------
    if (url.pathname === '/api/photos/manifest' && request.method === 'GET') {
      return json(await photoManifest(env), 200, origin);
    }
    const photoBySku = url.pathname.match(/^\/api\/photos\/([^/]+)$/);
    if (photoBySku && request.method === 'GET') {
      const m = await photoManifest(env);
      const c = m.categories.find(x => x.sku === decodeURIComponent(photoBySku[1]));
      if (!c) return json({ error: 'SKU 不存在' }, 404, origin);
      return json({ ok: true, ...c }, 200, origin);
    }

    // ---------- 物流配送：运费 / 时效 / 渠道报价（客户下单前可查） ----------
    if (url.pathname === '/api/shipping/quote' && request.method === 'GET') {
      const country = String(url.searchParams.get('country') || 'US');
      const weight = Math.max(0.1, Number(url.searchParams.get('weight_kg') || 0.5));
      const subtotal = Math.max(0, Number(url.searchParams.get('subtotal_usd') || 0));
      const q = await shippingQuote(env, country, weight, Math.round(subtotal * 100));
      return json({ ok: true, currency: 'USD', quote: q }, 200, origin);
    }

    // ---------- 订单号国际标准校验接口（新旧格式判定 + Mod-32 校验位核验） ----------
    if (url.pathname === '/api/orders/validate' && request.method === 'GET') {
      const raw = String(url.searchParams.get('no') || '').trim();
      return json({
        ok: true, input: raw, ...parseOrderNo(raw),
        standard: 'XY-YYYYMMDD-XXXXXXXX-C (ISO 8601 + Crockford Base32 + Mod-32)',
        legacy_compatible: true,
      }, 200, origin);
    }

    // ---------- 客户自助查单：订单号 + 邮箱双因子，返回支付/发货/轨迹 ----------
    // 精确匹配优先，未命中时按 Crockford 归一化（大小写 / 空格 / I,L→1 / O→0）回退，兼容新旧格式。
    if (url.pathname === '/api/orders/track' && request.method === 'GET') {
      const no = String(url.searchParams.get('no') || '').trim();
      const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
      if (!no || !email) return json({ error: 'order no and email required' }, 400, origin);
      const selectSql =
        `SELECT o.id,o.order_no,o.status,o.total_cents,ROUND(o.total_cents/100.0,2) AS total_usd,o.shipping_address,o.created_at,o.note,
                p.status AS payment_status,p.provider AS payment_provider,
                sh.carrier,sh.tracking_number,sh.status AS shipment_status,sh.shipped_at,sh.delivered_at
           FROM orders o LEFT JOIN payments p ON CAST(p.order_id AS INTEGER)=o.id
           LEFT JOIN shipments sh ON CAST(sh.order_id AS INTEGER)=o.id`;
      let o = await env.DB.prepare(`${selectSql} WHERE o.order_no=? AND LOWER(o.customer_email)=? LIMIT 1`).bind(no, email).first<any>();
      const parsed = parseOrderNo(no);
      if (!o && parsed.canonical && parsed.canonical !== no) {
        o = await env.DB.prepare(`${selectSql} WHERE UPPER(o.order_no)=? AND LOWER(o.customer_email)=? LIMIT 1`).bind(parsed.canonical, email).first<any>();
      }
      if (!o) return json({ error: '订单不存在或邮箱不匹配' }, 404, origin);
      const items = await env.DB.prepare(`SELECT oi.quantity,pr.name,ROUND(oi.unit_price_cents/100.0,2) AS unit_usd FROM order_items oi JOIN products pr ON pr.id=oi.product_id WHERE oi.order_id=?`).bind(o.id).all<any>();
      const events = await env.DB.prepare(`SELECT status,location,description,created_at FROM shipment_events WHERE order_id=? ORDER BY created_at`).bind(String(o.id)).all<any>().catch(() => ({ results: [] as any[] }));
      return json({ ok: true, currency: 'USD', order_scheme: parseOrderNo(o.order_no), order: { ...o, items: items.results }, timeline: events.results, support_url: `https://xyong.ccwu.cc/support?no=${encodeURIComponent(o.order_no)}&email=${encodeURIComponent(email)}` }, 200, origin);
    }

    // ---------- 客户支持：提交工单 / 查询自己的工单 ----------
    if (url.pathname === '/api/support/tickets' && request.method === 'POST') {
      const b = await body(request);
      const email = String(b?.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: '请输入有效邮箱' }, 400, origin);
      if (!b?.message) return json({ error: '请填写问题描述' }, 400, origin);
      const d = new Date();
      const stamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
      const no = `TKT-${stamp}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      await env.DB.prepare(`INSERT INTO support_tickets (id,ticket_no,order_no,email,name,topic,message) VALUES (?,?,?,?,?,?,?)`)
        .bind(rid(), no, String(b?.order_no || '').trim() || null, email, String(b?.name || ''), String(b?.topic || 'general'), String(b.message).slice(0, 4000)).run();
      await notifyOwner(env, `新客服工单 ${no}`, [`邮箱：${email}`, `主题：${b?.topic || 'general'}`, `内容：${String(b.message).slice(0, 200)}`]).catch(() => {});
      return json({ ok: true, ticket_no: no, status: 'open' }, 201, origin);
    }
    if (url.pathname === '/api/support/tickets' && request.method === 'GET') {
      const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
      if (!email) return json({ error: 'email required' }, 400, origin);
      const { results } = await env.DB.prepare(`SELECT ticket_no,order_no,topic,message,status,reply,created_at,updated_at FROM support_tickets WHERE LOWER(email)=? ORDER BY created_at DESC LIMIT 50`).bind(email).all<any>();
      return json({ ok: true, tickets: results }, 200, origin);
    }

    if (url.pathname === '/api/coupons/validate' && request.method === 'POST') {
      const b = await body(request);
      const code = String(b?.code || '').trim().toUpperCase();
      if (!code) return json({ valid: false, error: '请输入优惠码' }, 400, origin);
      const coupon = await env.DB.prepare(`SELECT code,type,value,min_subtotal FROM coupons WHERE UPPER(code)=? AND is_active=1 AND (starts_at IS NULL OR starts_at<=datetime('now')) AND (ends_at IS NULL OR ends_at>=datetime('now')) AND (max_uses IS NULL OR used_count<max_uses)`).bind(code).first<any>();
      if (!coupon) return json({ valid: false, error: '优惠券无效或已过期' }, 404, origin);
      return json({ valid: true, code: coupon.code, type: coupon.type, value: coupon.value, min_subtotal_usd: Number(coupon.min_subtotal || 0) / 100 }, 200, origin);
    }

    // ---------- 订阅 / 联系表单 → leads ----------
    if (url.pathname === '/api/subscribe' && request.method === 'POST') {
      const b = await body(request);
      const email = String(b?.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: '请输入有效邮箱' }, 400, origin);
      const existing = await env.DB.prepare(`SELECT id FROM leads WHERE email=?`).bind(email).first<any>();
      if (existing) {
        await env.DB.prepare(`INSERT INTO lead_events (id,lead_id,event_type,channel,metadata_json) VALUES (?,?,?,?,?)`)
          .bind(rid(), existing.id, 'newsletter_resubscribe', 'newsletter', '{}').run();
        return json({ ok: true, duplicate: true }, 200, origin);
      }
      const id = rid();
      await env.DB.prepare(`INSERT INTO leads (id,email,name,country,source,source_detail,stage,score,consent) VALUES (?,?,?,?,?,?,?,5,?)`)
        .bind(id, email, String(b?.name || null), String(b?.country || null), 'newsletter', 'storefront_footer_subscribe', 'new', b?.consent ? 1 : 0).run();
      await env.DB.prepare(`INSERT INTO lead_events (id,lead_id,event_type,channel,metadata_json) VALUES (?,?,?,?,?)`)
        .bind(rid(), id, 'lead_created', 'newsletter', '{}').run();
      await notifyOwner(env, '新订阅用户', [`邮箱：${email}`, `来源：商城页脚订阅`]);
      return json({ ok: true, lead_id: id }, 201, origin);
    }

    if (url.pathname === '/api/contact' && request.method === 'POST') {
      const b = await body(request);
      if (!b?.email && !b?.message) return json({ error: '请留下邮箱或留言' }, 400, origin);
      const id = rid();
      const email = String(b.email || '').trim().toLowerCase();
      const name = String(b.name || '').trim();
      const message = String(b.message || '').trim();
      await env.DB.prepare(`INSERT INTO leads (id,email,name,country,source,source_detail,stage,score,notes,consent) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, email || null, name || null, String(b.country || null), String(b.source || 'contact'), String(b.source === 'product_detail' ? 'product_inquiry_form' : 'storefront_contact_form'), 'new', 10, message, 0).run();
      await env.DB.prepare(`INSERT INTO lead_events (id,lead_id,event_type,channel,metadata_json) VALUES (?,?,?,?,?)`)
        .bind(rid(), id, 'inquiry', 'contact_form', JSON.stringify({ message, phone: String(b.phone || ''), qty: String(b.qty || ''), sku: String(b.sku || '') })).run();
      // 打通客户工单：前台询价/联系表单同步生成 open 工单，中台「客服工单 / 订单咨询」立即可见、可回复（回复会发邮件给客户）
      let ticket_no = '';
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        const d = new Date();
        const stamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
        ticket_no = `TKT-${stamp}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
        const extra = [
          b.phone ? `电话：${String(b.phone).trim()}` : '',
          b.qty ? `数量：${String(b.qty).trim()}` : '',
          b.sku ? `SKU：${String(b.sku).trim()}` : '',
        ].filter(Boolean).join(' · ');
        const ticketMsg = (message + (extra ? '\n' + extra : '')).slice(0, 4000);
        await env.DB.prepare(`INSERT INTO support_tickets (id,ticket_no,order_no,email,name,topic,message) VALUES (?,?,?,?,?,?,?)`)
          .bind(rid(), ticket_no, String(b.order_no || '').trim() || null, email, name, String(b.topic || 'inquiry'), ticketMsg).run();
      }
      await notifyOwner(env, ticket_no ? `新表单咨询 ${ticket_no}（已建客户工单）` : '新表单咨询', [
        `姓名：${name || '未填'}`, `邮箱：${email || '未填'}`,
        `电话：${b.phone || '未填'}`, `数量：${b.qty || '未填'}`,
        `工单号：${ticket_no || '（无有效邮箱，未建工单）'}`, `留言：${message || '（空）'}`,
      ]);
      return json({ ok: true, ticket_no: ticket_no || undefined }, 201, origin);
    }

    if (url.pathname === '/api/acquisition/event' && request.method === 'POST') {
      const b = await body(request); if (!b?.event_type) return json({error:'event_type required'},400,origin);
      await env.DB.prepare(`INSERT INTO acquisition_events (id,session_id,source,medium,campaign,landing_path,event_type,product_sku,value_usd,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .bind(rid(), b.session_id||null,b.source||'direct',b.medium||null,b.campaign||null,b.landing_path||null,b.event_type,b.product_sku||null,Number(b.value_usd||0),JSON.stringify(b.metadata||{})).run();
      return json({ok:true},201,origin);
    }

    if (url.pathname === '/api/leads' && request.method === 'POST') {
      const b = await body(request); if (!b?.source) return json({error:'source required'},400,origin);
      const id=rid();
      await env.DB.prepare(`INSERT INTO leads (id,email,name,country,source,source_detail,interest_category,interest_sku,stage,score,notes,consent) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id,b.email||null,b.name||null,b.country||null,b.source,b.source_detail||null,b.interest_category||null,b.interest_sku||null,'new',Math.max(0,Math.min(100,Number(b.score||0))),b.notes||null,b.consent?1:0).run();
      await env.DB.prepare(`INSERT INTO lead_events (id,lead_id,event_type,channel,campaign_id,metadata_json) VALUES (?,?,?,?,?,?)`)
        .bind(rid(),id,'lead_created',b.source,b.campaign_id||null,JSON.stringify(b.metadata||{})).run();
      return json({ok:true,lead_id:id},201,origin);
    }

    // ================= 运营中台接口 =================
    if (url.pathname === '/api/ops/dashboard' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const [orders,inventory,products,leads,campaigns,tasks,acq,recent,payments,ship]=await Promise.all([
        env.DB.prepare(`SELECT status,COUNT(*) AS count,ROUND(SUM(total_cents)/100.0,2) AS total_usd FROM orders GROUP BY status`).all(),
        env.DB.prepare(`SELECT COUNT(*) AS products,SUM(on_hand) AS units,SUM(reserved) AS reserved FROM inventory`).first(),
        env.DB.prepare(`SELECT COUNT(*) AS count FROM products WHERE status='published'`).first(),
        env.DB.prepare(`SELECT COUNT(*) AS total,SUM(CASE WHEN stage='new' THEN 1 ELSE 0 END) AS new_count,SUM(CASE WHEN stage='warm' THEN 1 ELSE 0 END) AS warm_count FROM leads`).first(),
        env.DB.prepare(`SELECT COUNT(*) AS total,SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active FROM campaigns`).first(),
        env.DB.prepare(`SELECT COUNT(*) AS open_count,SUM(CASE WHEN priority='high' THEN 1 ELSE 0 END) AS high_count FROM agent_tasks WHERE status='open'`).first(),
        env.DB.prepare(`SELECT source,COUNT(*) AS events,SUM(CASE WHEN event_type='purchase' THEN 1 ELSE 0 END) AS purchases FROM acquisition_events GROUP BY source ORDER BY events DESC LIMIT 10`).all(),
        env.DB.prepare(`SELECT id,order_no,customer_name,customer_email,status,total_cents,ROUND(total_cents/100.0,2) AS total_usd,created_at FROM orders ORDER BY id DESC LIMIT 10`).all(),
        env.DB.prepare(`SELECT status,COUNT(*) AS count,ROUND(SUM(amount),2) AS total_usd FROM payments GROUP BY status`).all(),
        env.DB.prepare(`SELECT status,COUNT(*) AS count FROM shipments GROUP BY status`).all(),
      ]);
      return json({currency:'USD',orders:orders.results,inventory,products,leads,campaigns,tasks,acquisition:acq.results,recent_orders:recent.results,payments:payments.results,shipments:ship.results},200,origin);
    }

    // ---------- 订单 + 发货 ----------
    if (url.pathname === '/api/ops/orders' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const {results} = await env.DB.prepare(
        `SELECT o.id,o.order_no,o.customer_name,o.customer_phone,o.customer_email,o.shipping_address,o.status,o.total_cents,
                ROUND(o.total_cents/100.0,2) AS total_usd,o.note,o.created_at,
                pay.provider AS payment_provider,pay.status AS payment_status,
                sh.carrier,sh.tracking_number,sh.status AS shipment_status
           FROM orders o
           LEFT JOIN payments pay ON CAST(pay.order_id AS INTEGER)=o.id
           LEFT JOIN shipments sh ON CAST(sh.order_id AS INTEGER)=o.id
          ORDER BY o.id DESC LIMIT 200`
      ).all();
      const items = await env.DB.prepare(
        `SELECT oi.order_id,oi.quantity,ROUND(oi.unit_price_cents/100.0,2) AS unit_usd,oi.line_total_cents,p.sku,p.name
           FROM order_items oi JOIN products p ON p.id=oi.product_id`
      ).all();
      const byOrder: Record<number, string[]> = {};
      for (const it of items.results as any[]) {
        (byOrder[it.order_id] ||= []).push(`${it.name}×${it.quantity}(US$${it.line_total_cents/100})`);
      }
      return json({ orders: results.map((o: any) => ({ ...o, items_summary: (byOrder[o.id] || []).join('; ') })), currency: 'USD' }, 200, origin);
    }

    if (url.pathname.startsWith('/api/ops/orders/') && request.method === 'PATCH') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = Number(url.pathname.split('/').pop());
      if (!Number.isFinite(id)) return json({ error: 'Invalid order id' }, 400, origin);
      const b = await body(request);
      const status = b?.status;
      if (!['pending','processing','shipped','completed','cancelled','refunded'].includes(status)) return json({ error: 'Invalid status' }, 400, origin);
      const order = await env.DB.prepare(`SELECT id,status FROM orders WHERE id=?`).bind(id).first<any>();
      if (!order) return json({ error: '订单不存在' }, 404, origin);
      const items = await env.DB.prepare(`SELECT product_id,quantity FROM order_items WHERE order_id=?`).bind(id).all<any>();

      // 状态流转联动库存：pending→cancelled 释放预留；→shipped/completed 扣减在库并释放预留。
      if (status === 'cancelled' && ['pending','processing'].includes(order.status)) {
        await env.DB.batch([
          env.DB.prepare(`UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(status, id),
          ...items.results.map((r: any) => env.DB.prepare(`UPDATE inventory SET reserved = MAX(0, reserved - ?) WHERE product_id=?`).bind(Math.floor(Number(r.quantity)), r.product_id)),
        ]);
      } else if (status === 'refunded') {
        await env.DB.batch([
          env.DB.prepare(`UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(status, id),
          ...items.results.map((r: any) => env.DB.prepare(`UPDATE inventory SET on_hand = MAX(0, on_hand - ?), reserved = MAX(0, reserved - ?) WHERE product_id=?`).bind(Math.floor(Number(r.quantity)), Math.floor(Number(r.quantity)), r.product_id)),
        ]);
      } else {
        await env.DB.prepare(`UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(status, id).run();
      }

      // 发货信息（可选一并保存）。先记录本次保存前是否已发过货（用于发货邮件判重）
      const shippedBefore = await env.DB.prepare(`SELECT shipped_at FROM shipments WHERE order_id=?`).bind(String(id)).first<any>();
      if (b?.carrier) {
        const existing = await env.DB.prepare(`SELECT id FROM shipments WHERE order_id=?`).bind(String(id)).first<any>();
        if (existing) {
          await env.DB.prepare(`UPDATE shipments SET carrier=?,tracking_number=?,status=?,shipped_at=COALESCE(shipped_at, CASE WHEN ?='shipped' THEN datetime('now') END) WHERE id=?`)
            .bind(b.carrier, b.tracking_number || null, b.shipment_status || 'created', status, existing.id).run();
        } else {
          await env.DB.prepare(`INSERT INTO shipments (id,order_id,carrier,tracking_number,status,shipped_at) VALUES (?,?,?,?,?,CASE WHEN ?='shipped' THEN datetime('now') END)`)
            .bind(rid(), String(id), b.carrier, b.tracking_number || null, b.shipment_status || 'created', status).run();
        }
      }
      if (status === 'completed') {
        await env.DB.prepare(`UPDATE shipments SET status='delivered',delivered_at=datetime('now') WHERE order_id=? AND delivered_at IS NULL`).bind(String(id)).run();
      }
      // 客户自动通知：发货邮件（状态转为 shipped 且填了物流信息时发送）
      if (status === 'shipped' && !shippedBefore?.shipped_at && (b?.carrier || b?.tracking_number)) {
        const full = await env.DB.prepare(`SELECT order_no,customer_name,customer_email,note FROM orders WHERE id=?`).bind(id).first<any>();
        if (full?.customer_email) {
          const sent = await sendMail(env, String(full.customer_email), `您的订单已发货 ${full.order_no} · XYONG 云南精品园`, [
            `尊敬的 ${full.customer_name}，您好！`,
            `您的订单 ${full.order_no} 已发出，物流信息如下：`,
            '',
            `承运商：${b?.carrier || '国际快递'}`,
            `运单号：${b?.tracking_number || '稍后提供'}`,
            '',
            '您可凭运单号在承运商官网查询实时轨迹。包裹签收后如有任何问题，欢迎随时回复本邮件联系客服。',
          ]);
          if (sent) await env.DB.prepare(`UPDATE orders SET note=COALESCE(note||' | ','')||'发货邮件已发:'||datetime('now') WHERE id=?`).bind(id).run();
        }
      }
      return json({ ok: true, id, status }, 200, origin);
    }

    // ---------- 支付记录 ----------
    if (url.pathname === '/api/ops/payments' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const {results} = await env.DB.prepare(
        `SELECT pay.id,pay.order_id,o.order_no,pay.provider,pay.transaction_id,pay.amount,ROUND(pay.amount,2) AS amount_usd,pay.currency,pay.status,pay.created_at
           FROM payments pay LEFT JOIN orders o ON o.id=CAST(pay.order_id AS INTEGER) ORDER BY pay.created_at DESC LIMIT 200`
      ).all();
      return json({ payments: results, currency: 'USD' }, 200, origin);
    }

    if (url.pathname.startsWith('/api/ops/payments/') && request.method === 'PATCH') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = url.pathname.split('/').pop();
      const b = await body(request);
      const status = b?.status;
      if (!['pending','paid','failed','refunded'].includes(status)) return json({ error: 'Invalid status' }, 400, origin);
      const pay = await env.DB.prepare(`SELECT order_id FROM payments WHERE id=?`).bind(id).first<any>();
      if (!pay) return json({ error: '支付记录不存在' }, 404, origin);
      await env.DB.prepare(`UPDATE payments SET status=?,transaction_id=COALESCE(?,transaction_id) WHERE id=?`).bind(status, b?.transaction_id || null, id).run();
      if (status === 'paid') {
        const order = await env.DB.prepare(`SELECT id,status FROM orders WHERE id=CAST(? AS INTEGER)`).bind(pay.order_id).first<any>();
        if (order && order.status === 'pending') {
          await env.DB.prepare(`UPDATE orders SET status='processing',updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(order.id).run();
        }
      }
      return json({ ok: true }, 200, origin);
    }

    // ---------- 客户管理 ----------
    if (url.pathname === '/api/ops/customers' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const {results} = await env.DB.prepare(
        `SELECT cu.id,cu.email,cu.first_name,cu.last_name,cu.country,cu.language,cu.source,cu.marketing_consent,cu.created_at,
                COUNT(o.id) AS order_count, ROUND(COALESCE(SUM(o.total_cents),0)/100.0,2) AS lifetime_usd, MAX(o.created_at) AS last_order_at
           FROM customers cu LEFT JOIN orders o ON o.customer_email = cu.email
          GROUP BY cu.id ORDER BY lifetime_usd DESC, cu.created_at DESC LIMIT 200`
      ).all();
      return json({ customers: results, currency: 'USD' }, 200, origin);
    }

    if (url.pathname === '/api/ops/customers' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const b = await body(request);
      if (!b?.email) return json({ error: 'email 必填' }, 400, origin);
      const existing = await env.DB.prepare(`SELECT id FROM customers WHERE email=?`).bind(String(b.email).toLowerCase()).first<any>();
      if (existing) return json({ ok: true, id: existing.id, duplicate: true }, 200, origin);
      const id = rid();
      await env.DB.prepare(`INSERT INTO customers (id,email,first_name,last_name,country,language,marketing_consent,source) VALUES (?,?,?,?,?,?,?,?)`)
        .bind(id, String(b.email).toLowerCase(), b.first_name || null, b.last_name || null, b.country || null, b.language || 'zh', b.marketing_consent ? 1 : 0, 'ops_manual').run();
      return json({ ok: true, id }, 201, origin);
    }

    if (url.pathname.startsWith('/api/ops/customers/') && request.method === 'PATCH') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = url.pathname.split('/').pop();
      const b = await body(request) || {};
      const sets: string[] = []; const vals: any[] = [];
      if (b.first_name !== undefined) { sets.push('first_name=?'); vals.push(b.first_name); }
      if (b.last_name !== undefined) { sets.push('last_name=?'); vals.push(b.last_name); }
      if (b.country !== undefined) { sets.push('country=?'); vals.push(b.country); }
      if (b.marketing_consent !== undefined) { sets.push('marketing_consent=?'); vals.push(b.marketing_consent ? 1 : 0); }
      if (sets.length) {
        sets.push('updated_at=CURRENT_TIMESTAMP');
        await env.DB.prepare(`UPDATE customers SET ${sets.join(',')} WHERE id=?`).bind(...vals, id).run();
      }
      return json({ ok: true }, 200, origin);
    }

    // ---------- 线索 / 订阅 ----------
    if (url.pathname === '/api/ops/leads' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const {results} = await env.DB.prepare(
        `SELECT l.id,l.email,l.name,l.country,l.source,l.source_detail,l.stage,l.score,l.notes,l.consent,l.created_at,
                (SELECT COUNT(*) FROM lead_events e WHERE e.lead_id=l.id) AS event_count
           FROM leads l ORDER BY l.created_at DESC LIMIT 200`
      ).all();
      return json({ leads: results }, 200, origin);
    }

    if (url.pathname.startsWith('/api/ops/leads/') && request.method === 'PATCH') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = url.pathname.split('/').pop();
      const b = await body(request);
      const stage = b?.stage;
      if (!['new','warm','hot','customer','lost'].includes(stage)) return json({ error: 'Invalid stage' }, 400, origin);
      await env.DB.prepare(`UPDATE leads SET stage=?,updated_at=CURRENT_TIMESTAMP,last_touch_at=datetime('now') WHERE id=?`).bind(stage, id).run();
      await env.DB.prepare(`INSERT INTO lead_events (id,lead_id,event_type,channel,metadata_json) VALUES (?,?,?,?,?)`)
        .bind(rid(), id, 'stage_changed', 'ops', JSON.stringify({ stage })).run();
      return json({ ok: true }, 200, origin);
    }

    // ---------- 优惠券 ----------
    if (url.pathname === '/api/ops/coupons' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const {results} = await env.DB.prepare(`SELECT id,code,type,value,min_subtotal,max_uses,used_count,is_active,ends_at,created_at FROM coupons ORDER BY created_at DESC LIMIT 100`).all();
      return json({ coupons: results }, 200, origin);
    }

    if (url.pathname === '/api/ops/coupons' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const b = await body(request);
      const code = String(b?.code || '').trim().toUpperCase();
      if (!code) return json({ error: 'code 必填' }, 400, origin);
      const type = b.type === 'fixed' ? 'fixed' : 'percentage';
      const value = Number(b.value || 0);
      if (!Number.isFinite(value) || value <= 0) return json({ error: 'value 必须大于 0（百分比 1-100，或固定美元金额）' }, 400, origin);
      if (type === 'percentage' && value > 100) return json({ error: '百分比折扣不能超过 100' }, 400, origin);
      try {
        await env.DB.prepare(`INSERT INTO coupons (id,code,type,value,min_subtotal,max_uses,ends_at,is_active) VALUES (?,?,?,?,?,?,?,?)`)
          .bind(rid(), code, type, value, Math.round(Number(b.min_subtotal_usd || 0) * 100), b.max_uses ? Math.floor(Number(b.max_uses)) : null, b.ends_at || null, b.is_active === false ? 0 : 1).run();
      } catch {
        return json({ error: '优惠码已存在' }, 409, origin);
      }
      return json({ ok: true, code }, 201, origin);
    }

    if (url.pathname.startsWith('/api/ops/coupons/') && request.method === 'PATCH') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = url.pathname.split('/').pop();
      const b = await body(request) || {};
      await env.DB.prepare(`UPDATE coupons SET is_active=? WHERE id=?`).bind(b.is_active ? 1 : 0, id).run();
      return json({ ok: true }, 200, origin);
    }

    // ---------- 评论 ----------
    if (url.pathname === '/api/ops/reviews' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const {results} = await env.DB.prepare(
        `SELECT r.id,r.product_id,p.name AS product_name,r.rating,r.title,r.content,r.is_published,r.created_at
           FROM reviews r LEFT JOIN products p ON CAST(r.product_id AS INTEGER)=p.id ORDER BY r.created_at DESC LIMIT 100`
      ).all();
      return json({ reviews: results }, 200, origin);
    }

    if (url.pathname.startsWith('/api/ops/reviews/') && request.method === 'PATCH') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = url.pathname.split('/').pop();
      const b = await body(request) || {};
      await env.DB.prepare(`UPDATE reviews SET is_published=? WHERE id=?`).bind(b.is_published ? 1 : 0, id).run();
      return json({ ok: true }, 200, origin);
    }

    // ---------- 产品采集：抓取供应商页面 → 解析 → 图片入 R2 → 建草稿商品 ----------
    if (url.pathname === '/api/ops/import' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const b = await body(request);
      const target = String(b?.url || '').trim();
      if (!/^https?:\/\//i.test(target)) return json({ error: '请提供 http(s) 开头的商品页链接' }, 400, origin);
      let html = '';
      let source: 'direct' | 'reader' | 'html' = 'direct';
      const UA = 'Mozilla/5.0 (compatible; XYONG-Importer/1.0)';
      try {
        const resp = await fetch(target, { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' }, redirect: 'follow' });
        if (resp.ok) html = await resp.text();
        if (!html) throw new Error(`HTTP ${resp.status}`);
      } catch {
        // 兜底通道：目标站 TLS 直连失败时，依次尝试公开只读代理（均免费、无需密钥）
        const proxies: Array<{ name: string; build: (u: string) => string; mode: 'reader' | 'html' }> = [
          { name: 'reader', build: (u) => `https://r.jina.ai/${u}`, mode: 'reader' },
          { name: 'allorigins', build: (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`, mode: 'html' },
          { name: 'codetabs', build: (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`, mode: 'html' },
        ];
        const failures: string[] = [];
        for (const proxy of proxies) {
          try {
            const proxied = await fetch(proxy.build(target), { headers: { 'user-agent': UA, accept: 'text/plain,text/html' }, redirect: 'follow' });
            if (!proxied.ok) { failures.push(`${proxy.name}:${proxied.status}`); continue; }
            const text = await proxied.text();
            if (text.length < 120) { failures.push(`${proxy.name}:empty`); continue; }
            html = text;
            source = proxy.mode;
            break;
          } catch {
            failures.push(`${proxy.name}:err`);
          }
        }
        if (!html) {
          return json({
            error: '源页面不可访问，自动代理也未取回内容。',
            detail: failures.join(', '),
            hint: '可改用「手工录入 + 图片上传」方式上架，或在商品管理里直接粘贴图片地址。',
          }, 502, origin);
        }
      }
      const meta = (prop: string) => {
        const p1 = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i').exec(html)?.[1];
        const p2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i').exec(html)?.[1];
        return (p1 || p2 || '').trim();
      };
      const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
      const cleanMd = (s: string) => s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>]/g, ' ').replace(/\s+/g, ' ').trim();

      let title = '';
      let description = '';
      if (source === 'reader') {
        const mdTitle = html.match(/^Title:\s*(.+)$/m)?.[1] || html.match(/^#\s+(.+)$/m)?.[1] || '';
        title = cleanMd(mdTitle).slice(0, 200);
        const paragraphs = html.split(/\r?\n/).map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#') && !l.startsWith('!') && !l.startsWith('URL:') && !l.startsWith('Markdown Content'));
        description = cleanMd(paragraphs.slice(0, 3).join(' ')).slice(0, 600);
      } else {
        title = decode(meta('og:title') || html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || '').slice(0, 200);
        description = decode(meta('og:description') || meta('description') || '').slice(0, 1000);
      }

      const imageUrls: string[] = [];
      const pushImg = (url: string) => {
        try {
          const abs = new URL(decode(url), target).toString();
          if (/\.(jpg|jpeg|png|webp)(\?|$)/i.test(abs) && !imageUrls.includes(abs)) imageUrls.push(abs);
        } catch { /* skip */ }
      };
      if (source === 'reader') {
        for (const m of html.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) pushImg(m[1]);
        for (const m of html.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) pushImg(m[1]);
      } else {
        const ogImg = meta('og:image');
        if (ogImg) pushImg(ogImg);
        for (const m of html.matchAll(/<img[^>]+(?:data-src|src)=["']([^"']+)["']/gi)) pushImg(m[1]);
      }
      imageUrls.splice(8);

      // 价格粗提取（供参考，金额必须人工确认后上架）
      const priceHints = [...html.matchAll(/(?:US?\$|USD|￥|¥|CNY)\s?([0-9][0-9,.]{0,12})/g)].slice(0, 8).map(m => m[1]);

      // 下载首图入 R2（直连失败时走公开图片代理兜底）
      let coverUrl: string | null = null;
      for (const candidate of imageUrls.slice(0, 3)) {
        if (coverUrl) break;
        for (const imgUrl of [candidate, `https://images.weserv.nl/?url=${encodeURIComponent(candidate.replace(/^https?:\/\//, ''))}`]) {
          try {
            const imgResp = await fetch(imgUrl, { headers: { 'user-agent': UA }, redirect: 'follow' });
            if (!imgResp.ok) continue;
            const contentType = imgResp.headers.get('content-type') || 'image/jpeg';
            if (!contentType.startsWith('image/')) continue;
            const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
            const key = `import/${Date.now()}-${rid().slice(0, 8)}.${ext}`;
            await env.ASSETS.put(key, await imgResp.arrayBuffer(), { httpMetadata: { contentType } });
            coverUrl = `/media/import/${key.split('/')[1]}`;
            break;
          } catch { /* try next */ }
        }
      }

      const sku = `IMP-${Date.now().toString(36).toUpperCase()}`;
      const catSlug = String(b?.category || 'coffee');
      const cat = await env.DB.prepare(`SELECT id FROM categories WHERE slug=?`).bind(catSlug).first<any>();
      await env.DB.prepare(`INSERT INTO products (sku,name,category_id,description,unit,price_cents,cost_cents,status,cover_url,currency) VALUES (?,?,?,?,?,?,0,'draft',?,'USD')`)
        .bind(sku, title || '未命名采集商品', cat?.id || 1, description || null, '件', 0, coverUrl).run();
      const created = await env.DB.prepare(`SELECT id FROM products WHERE sku=?`).bind(sku).first<any>();
      await env.DB.prepare(`INSERT INTO inventory (product_id,on_hand,reserved) VALUES (?,0,0) ON CONFLICT(product_id) DO NOTHING`).bind(created.id).run();
      return json({
        ok: true, sku, product_id: created.id, title, description, cover_url: coverUrl,
        candidate_images: imageUrls, price_hints: priceHints, via: source,
        message: '已生成草稿商品。请在中台核对标题、价格（美元）、分类与图片后手动上架。',
      }, 201, origin);
    }

    if (url.pathname === '/api/ops/growth/overview' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const [leads,campaigns,content,tasks,channels]=await Promise.all([
        env.DB.prepare(`SELECT stage,COUNT(*) AS count FROM leads GROUP BY stage`).all(),
        env.DB.prepare(`SELECT id,name,status,objective,category,utm_source,utm_medium,utm_campaign,budget_usd FROM campaigns ORDER BY created_at DESC LIMIT 20`).all(),
        env.DB.prepare(`SELECT channel,status,COUNT(*) AS count FROM content_items GROUP BY channel,status`).all(),
        env.DB.prepare(`SELECT id,agent_name,task_type,priority,status,title,recommendation,requires_approval,created_at FROM agent_tasks WHERE status='open' ORDER BY CASE priority WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,created_at DESC LIMIT 30`).all(),
        env.DB.prepare(`SELECT source,medium,campaign,event_type,COUNT(*) AS count,SUM(value_usd) AS value FROM acquisition_events GROUP BY source,medium,campaign,event_type ORDER BY count DESC LIMIT 30`).all()
      ]);
      return json({leads:leads.results,campaigns:campaigns.results,content:content.results,tasks:tasks.results,channels:channels.results},200,origin);
    }

    if (url.pathname === '/api/ops/growth/campaigns' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin); const b=await body(request); if(!b?.name) return json({error:'name required'},400,origin);
      const id=rid(); const slug=(b.utm_campaign||b.name).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'');
      await env.DB.prepare(`INSERT INTO campaigns (id,name,objective,status,category,landing_path,utm_source,utm_medium,utm_campaign,budget_usd) VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(id,b.name,b.objective||'traffic','draft',b.category||null,b.landing_path||'/',b.utm_source||'manual',b.utm_medium||'organic',slug,Number(b.budget_usd||0)).run();
      return json({ok:true,id,utm_campaign:slug},201,origin);
    }

    if (url.pathname === '/api/ops/growth/content' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin); const b=await body(request); if(!b?.channel||!b?.body) return json({error:'channel and body required'},400,origin);
      const id=rid(); await env.DB.prepare(`INSERT INTO content_items (id,campaign_id,channel,title,body,status,ai_generated) VALUES (?,?,?,?,?,'draft',?)`).bind(id,b.campaign_id||null,b.channel,b.title||null,b.body, b.ai_generated?1:0).run(); return json({ok:true,id},201,origin);
    }

    if (url.pathname === '/api/ops/agent/run' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin); const ids=await runGrowthAgent(env); return json({ok:true,created_tasks:ids},200,origin);
    }

    if (url.pathname === '/api/ops/agent/tasks' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin); const {results}=await env.DB.prepare(`SELECT * FROM agent_tasks WHERE status='open' ORDER BY CASE priority WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,created_at DESC`).all(); return json({tasks:results},200,origin);
    }

    if (url.pathname.startsWith('/api/ops/agent/tasks/') && request.method === 'PUT') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin); const id=url.pathname.split('/').pop(); const b=await body(request); const status=b?.status; if(!['open','approved','completed','rejected'].includes(status)) return json({error:'Invalid status'},400,origin);
      await env.DB.prepare(`UPDATE agent_tasks SET status=?,completed_at=CASE WHEN ? IN ('completed','rejected') THEN CURRENT_TIMESTAMP ELSE completed_at END WHERE id=?`).bind(status,status,id).run(); return json({ok:true},200,origin);
    }

    // 批量审批待审任务（多选驳回 / 批准）：ids + status，逐条更新并写审计日志
    if (url.pathname === '/api/ops/agent/tasks/batch' && request.method === 'POST') {
      const acc = await resolveAccess(request, env);
      if(!acc) return json({error:'Unauthorized'},401,origin);
      const b = await body(request);
      const status = String(b?.status || '');
      if(!['open','approved','completed','rejected'].includes(status)) return json({error:'Invalid status'},400,origin);
      const ids: string[] = (Array.isArray(b?.ids) ? b.ids : []).map(String).filter(Boolean).slice(0, 500);
      if(!ids.length) return json({error:'ids required'},400,origin);
      let changed = 0;
      for (const id of ids) {
        const r = await env.DB.prepare(`UPDATE agent_tasks SET status=?,completed_at=CASE WHEN ? IN ('completed','rejected') THEN CURRENT_TIMESTAMP ELSE completed_at END WHERE id=?`).bind(status,status,id).run();
        changed += Number(r?.meta?.changes || 0);
      }
      await audit(env, acc, 'AGENT_BATCH_' + status.toUpperCase(), url.pathname, `${status} x${changed} / ${ids.length} ids`);
      return json({ok:true, status, requested: ids.length, changed},200,origin);
    }

    if (url.pathname.startsWith('/api/ops/assets/') && request.method === 'PUT') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const key = decodeURIComponent(url.pathname.slice('/api/ops/assets/'.length)).replace(/^\/+/, '');
      if(!key || key.includes('..')) return json({error:'Invalid asset key'},400,origin);
      const contentType = request.headers.get('Content-Type') || 'application/octet-stream';
      await env.ASSETS.put(key, request.body, {httpMetadata:{contentType}});
      return json({ok:true,key,url:`/media/${encodeURIComponent(key).replace(/%2F/g,'/')}`},201,origin);
    }

    if (url.pathname === '/api/ops/products' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const {results}=await env.DB.prepare(`SELECT p.id,p.sku,p.name,c.slug AS category,c.name AS category_name,p.origin,p.altitude,p.unit,p.weight,p.description,p.selling_points,p.price_cents,ROUND(p.price_cents/100.0,2) AS price_usd,p.cost_cents,ROUND(p.cost_cents/100.0,2) AS cost_usd,COALESCE(p.currency,'USD') AS currency,p.status,p.cover_url,COALESCE(i.on_hand,0) AS on_hand,COALESCE(i.reserved,0) AS reserved,COALESCE(i.on_hand-i.reserved,0) AS available_qty FROM products p LEFT JOIN categories c ON c.id=p.category_id LEFT JOIN inventory i ON i.product_id=p.id ORDER BY CASE p.status WHEN 'published' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END,p.id DESC`).all();
      const cats=await env.DB.prepare(`SELECT id,slug,name FROM categories WHERE active=1 ORDER BY id`).all();
      const imgs=await env.DB.prepare(`SELECT product_id,image_url,is_cover FROM product_images ORDER BY sort_order`).all();
      return json({currency:'USD',products:results,categories:cats.results,images:imgs.results},200,origin);
    }

    if (url.pathname === '/api/ops/products' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const p=await body(request); if(!p?.sku||!p?.name||!p?.category) return json({error:'sku / name / category 必填'},400,origin);
      const cat=await env.DB.prepare(`SELECT id FROM categories WHERE slug=?`).bind(p.category).first<any>();
      if(!cat) return json({error:`未知分类：${p.category}`},400,origin);
      const priceCents = p.price_cents!=null ? Math.round(Number(p.price_cents)) : Math.round(Number(p.price_usd||0)*100);
      const costCents = p.cost_cents!=null ? Math.round(Number(p.cost_cents)) : Math.round(Number(p.cost_usd||0)*100);
      await env.DB.prepare(`INSERT INTO products (sku,name,category_id,origin,altitude,description,selling_points,unit,weight,price_cents,cost_cents,safety_stock,status,cover_url,currency) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'USD') ON CONFLICT(sku) DO UPDATE SET name=excluded.name,category_id=excluded.category_id,origin=excluded.origin,altitude=excluded.altitude,description=excluded.description,selling_points=excluded.selling_points,unit=excluded.unit,weight=excluded.weight,price_cents=excluded.price_cents,cost_cents=excluded.cost_cents,safety_stock=excluded.safety_stock,status=excluded.status,cover_url=excluded.cover_url,currency='USD',updated_at=CURRENT_TIMESTAMP`)
        .bind(p.sku,p.name,cat.id,p.origin||null,p.altitude||null,p.description||null,p.selling_points||null,p.unit||'份',p.weight||null,priceCents,costCents,Number(p.safety_stock||0),p.status||'draft',p.cover_url||null).run();
      const row=await env.DB.prepare(`SELECT id FROM products WHERE sku=?`).bind(p.sku).first<any>();
      await env.DB.prepare(`INSERT INTO inventory (product_id,on_hand,reserved) VALUES (?,?,0) ON CONFLICT(product_id) DO NOTHING`).bind(row.id, Number(p.on_hand||0)).run();
      return json({ok:true,id:row.id,sku:p.sku,currency:'USD'},201,origin);
    }

    if (url.pathname.startsWith('/api/ops/products/') && request.method === 'PATCH') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id=Number(url.pathname.split('/').pop()); if(!Number.isFinite(id)) return json({error:'Invalid product id'},400,origin);
      const p=await body(request)||{};
      const sets:string[]=[]; const vals:any[]=[];
      if(p.name!==undefined){sets.push('name=?');vals.push(p.name)}
      if(p.description!==undefined){sets.push('description=?');vals.push(p.description)}
      if(p.origin!==undefined){sets.push('origin=?');vals.push(p.origin)}
      if(p.altitude!==undefined){sets.push('altitude=?');vals.push(p.altitude)}
      if(p.cover_url!==undefined){sets.push('cover_url=?');vals.push(p.cover_url)}
      if(p.price_usd!==undefined){sets.push('price_cents=?');vals.push(Math.round(Number(p.price_usd)*100))}
      if(p.cost_usd!==undefined){sets.push('cost_cents=?');vals.push(Math.round(Number(p.cost_usd)*100))}
      if(p.status!==undefined){ if(!['draft','published','offline'].includes(p.status)) return json({error:'Invalid status'},400,origin); sets.push('status=?');vals.push(p.status) }
      if(sets.length){ sets.push("currency='USD'"); sets.push('updated_at=CURRENT_TIMESTAMP'); await env.DB.prepare(`UPDATE products SET ${sets.join(',')} WHERE id=?`).bind(...vals,id).run(); }
      if(p.available_qty!==undefined){
        const row=await env.DB.prepare(`SELECT reserved FROM inventory WHERE product_id=?`).bind(id).first<any>();
        if(!row) return json({error:'库存记录不存在'},404,origin);
        const next=Number(row.reserved)+Math.max(0,Number(p.available_qty));
        await env.DB.prepare(`UPDATE inventory SET on_hand=? WHERE product_id=?`).bind(next,id).run();
      }
      return json({ok:true,id,currency:'USD'},200,origin);
    }

    // ================= 动态产品字段管理（v6.0）：增 / 改 / 删 / 合规审查 =================
    if (url.pathname === '/api/ops/fields' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      await ensureFields(env);
      const {results} = await env.DB.prepare(`SELECT * FROM product_fields ORDER BY sku,sort_order,field_key`).all<any>().catch(()=>({results:[] as any[]}));
      return json({ ok:true, fields: results, order: CATEGORY_ORDER,
        channel:'product_fields → /api/store/catalog.display_fields → 首页 / 商城 / 产品详情页动态渲染' }, 200, origin);
    }
    if (url.pathname === '/api/ops/fields' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      await ensureFields(env);
      const p = await body(request) || {};
      const sku = String(p.sku || '').trim();
      const fieldKey = String(p.field_key || p.key || '').trim();
      if(!sku) return json({error:'sku 必填'},400,origin);
      const prod = await env.DB.prepare(`SELECT id FROM products WHERE sku=?`).bind(sku).first<any>();
      if(!prod) return json({error:'SKU 不存在：'+sku},400,origin);
      const compliance = ['approved','pending','rejected'].includes(String(p.compliance)) ? String(p.compliance) : 'approved';
      const visible = compliance === 'approved' ? (p.visible === false || p.visible === 0 ? 0 : 1) : 0;
      const label_zh = String(p.label_zh || p.label || '产品字段').trim();
      const label_en = String(p.label_en || label_zh).trim();
      const value_zh = String(p.value_zh ?? p.value ?? '').trim();
      const value_en = String(p.value_en ?? p.value ?? value_zh).trim();
      const group_name = String(p.group_name || p.group || 'spec').trim();
      const sort_order = Number(p.sort_order ?? 50);
      let row: any;
      if(p.id){
        row = await env.DB.prepare(`SELECT * FROM product_fields WHERE id=?`).bind(p.id).first<any>();
        if(row){
          await env.DB.prepare(`UPDATE product_fields SET label_zh=?,label_en=?,value_zh=?,value_en=?,group_name=?,sort_order=?,visible=?,compliance=?,source='ops',updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .bind(label_zh,label_en,value_zh,value_en,group_name,sort_order,visible,compliance,row.id).run();
          return json({ok:true, action:'update', id:row.id},200,origin);
        }
      }
      if(!fieldKey) return json({error:'新增字段需提供 field_key'},400,origin);
      const exists = await env.DB.prepare(`SELECT id FROM product_fields WHERE sku=? AND field_key=?`).bind(sku,fieldKey).first<any>();
      if(exists){
        await env.DB.prepare(`UPDATE product_fields SET label_zh=?,label_en=?,value_zh=?,value_en=?,group_name=?,sort_order=?,visible=?,compliance=?,source='ops',updated_at=CURRENT_TIMESTAMP WHERE id=?`)
          .bind(label_zh,label_en,value_zh,value_en,group_name,sort_order,visible,compliance,exists.id).run();
        return json({ok:true, action:'update', id:exists.id},200,origin);
      }
      const id = rid();
      await env.DB.prepare(`INSERT INTO product_fields (id,sku,field_key,label_zh,label_en,value_zh,value_en,group_name,sort_order,visible,compliance,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,'ops')`)
        .bind(id,sku,fieldKey,label_zh,label_en,value_zh,value_en,group_name,sort_order,visible,compliance).run();
      return json({ok:true, action:'create', id, sku, field_key:fieldKey},201,origin);
    }
    if (url.pathname.startsWith('/api/ops/fields/') && request.method === 'DELETE') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = url.pathname.split('/').pop();
      const r = await env.DB.prepare(`DELETE FROM product_fields WHERE id=?`).bind(id).run();
      await audit(env, (await resolveAccess(request, env))!, 'FIELD_DELETE', url.pathname, 'id='+id);
      return json({ok:true, deleted: r.meta?.changes || 0},200,origin);
    }
    // 删除照片：D1 product_images + R2 对象，页面图集即时减少
    if (url.pathname.startsWith('/api/ops/photos/') && request.method === 'DELETE') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = url.pathname.split('/').pop();
      const row = await env.DB.prepare(`SELECT * FROM product_images WHERE id=?`).bind(id).first<any>();
      if(!row) return json({error:'照片不存在'},404,origin);
      await env.DB.prepare(`DELETE FROM product_images WHERE id=?`).bind(id).run();
      if(row.object_key){ try{ await env.ASSETS.delete(row.object_key); }catch{} }
      if(row.is_cover){
        const nxt = await env.DB.prepare(`SELECT image_url FROM product_images WHERE product_id=? ORDER BY sort_order,id LIMIT 1`).bind(row.product_id).first<any>();
        await env.DB.prepare(`UPDATE products SET cover_url=? WHERE id=?`).bind(nxt?.image_url || null, row.product_id).run();
      }
      // 同步加入隐藏清单，避免预置旧照片（SEED_PRODUCTS.gallery / cover_url）里同 URL 复活
      const hid = await hiddenPhotos(env);
      hid.add(normalizePhotoUrl(row.image_url));
      await saveHiddenPhotos(env, hid);
      await audit(env, (await resolveAccess(request, env))!, 'PHOTO_DELETE', url.pathname, 'id='+id+' key='+(row.object_key||''));
      const m = await photoManifest(env);
      return json({ok:true, deleted:id, photo_count:m.total_photos},200,origin);
    }
    // 删除/隐藏照片（含预置旧照片：SEED_PRODUCTS.gallery / products.cover_url / /assets/ 品牌占位图）
    // body: {url} | {urls:[...]} | {id}；owner 审查后执行，页面图集与主视觉即时减少
    if (url.pathname === '/api/ops/photos/hide' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const b = await body(request);
      const urls: string[] = cleanPhotoList(Array.isArray(b?.urls) ? b.urls : (b?.url ? [b.url] : []));
      if (b?.id) {
        const row = await env.DB.prepare(`SELECT image_url,object_key FROM product_images WHERE id=?`).bind(String(b.id)).first<any>();
        if (row) {
          urls.push(normalizePhotoUrl(row.image_url));
          await env.DB.prepare(`DELETE FROM product_images WHERE id=?`).bind(String(b.id)).run();
          if (row.object_key) { try { await env.ASSETS.delete(row.object_key); } catch {} }
        }
      }
      if (!urls.length) return json({error:'url / urls / id required'},400,origin);
      const hid = await hiddenPhotos(env);
      for (const u of urls) hid.add(u);
      await saveHiddenPhotos(env, hid);
      await audit(env, (await resolveAccess(request, env))!, 'PHOTO_HIDE', url.pathname, 'urls='+urls.join(' | '));
      const m = await photoManifest(env);
      return json({ok:true, hidden:urls, hidden_count:m.hidden_count, photo_count:m.total_photos},200,origin);
    }
    // 恢复被隐藏的照片（owner）
    if (url.pathname === '/api/ops/photos/unhide' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const b = await body(request);
      const urls: string[] = cleanPhotoList(Array.isArray(b?.urls) ? b.urls : (b?.url ? [b.url] : []));
      if (!urls.length) return json({error:'url / urls required'},400,origin);
      const hid = await hiddenPhotos(env);
      for (const u of urls) hid.delete(u);
      await saveHiddenPhotos(env, hid);
      await audit(env, (await resolveAccess(request, env))!, 'PHOTO_UNHIDE', url.pathname, 'urls='+urls.join(' | '));
      const m = await photoManifest(env);
      return json({ok:true, restored:urls, hidden_count:m.hidden_count, photo_count:m.total_photos},200,origin);
    }
    // 删除不合规采购单（owner 人工审查）
    if (url.pathname.startsWith('/api/ops/procurement/') && request.method === 'DELETE') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const id = url.pathname.split('/').pop();
      const r = await env.DB.prepare(`DELETE FROM procurement_orders WHERE id=? OR po_number=?`).bind(id,id).run();
      await audit(env, (await resolveAccess(request, env))!, 'PROCUREMENT_DELETE', url.pathname, 'id='+id);
      return json({ok:true, deleted: r.meta?.changes || 0},200,origin);
    }

    if (url.pathname === '/api/ops/inventory/adjust' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const b=await body(request); if(!b?.product_id) return json({error:'product_id required'},400,origin);
      const row=await env.DB.prepare(`SELECT on_hand,reserved FROM inventory WHERE product_id=?`).bind(b.product_id).first<any>();
      if(!row) return json({error:'Inventory record not found'},404,origin);
      let next:number;
      if(b.available_qty!==undefined){ next=Number(row.reserved)+Math.max(0,Number(b.available_qty)); }
      else { const qty=Number(b.quantity_delta); if(!Number.isFinite(qty)) return json({error:'Invalid inventory adjustment'},400,origin); next=Number(row.on_hand)+qty; }
      if(!Number.isFinite(next)||next<0) return json({error:'Inventory cannot become negative'},409,origin);
      await env.DB.batch([
        env.DB.prepare(`UPDATE inventory SET on_hand=? WHERE product_id=?`).bind(next,b.product_id),
        env.DB.prepare(`INSERT INTO inventory_events (id,product_id,event_type,quantity,reference_type,note) VALUES (?,?,?,?,?,?)`).bind(rid(),b.product_id,'manual_adjustment',next-Number(row.on_hand),'ops',b.note||'')
      ]);
      return json({ok:true,on_hand:next,available_qty:next-Number(row.reserved),currency:'USD'},200,origin);
    }

    // ---------- 采购入库台账（购进 / 入库事件 / 库存存在数据 / 实拍照片） ----------
    if (url.pathname === '/api/ops/procurement' && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      const pos = await env.DB.prepare(`SELECT * FROM procurement_orders ORDER BY po_number`).all<any>().catch(() => ({ results: [] as any[] }));
      const receipts = await env.DB.prepare(`SELECT * FROM inventory_events WHERE event_type='purchase_receipt' ORDER BY created_at DESC LIMIT 100`).all<any>().catch(() => ({ results: [] as any[] }));
      const inv = await env.DB.prepare(`SELECT i.product_id,p.sku,p.name,i.on_hand,i.reserved,(i.on_hand-i.reserved) AS available_qty FROM inventory i JOIN products p ON p.id=i.product_id ORDER BY p.sku`).all<any>().catch(() => ({ results: [] as any[] }));
      const images = await env.DB.prepare(`SELECT product_id,image_url,is_cover,sort_order FROM product_images ORDER BY product_id,sort_order`).all<any>().catch(() => ({ results: [] as any[] }));
      return json({
        ok: true, currency: 'USD', data_source: 'procurement.csv + /api/ops/procurement/upload',
        field_source: '云南精品采购数据平台 / 产品采购数据',
        columns: (await tableInfo(env, 'procurement_orders')).map(c => c.name),
        upload_precedence: '平台 API 上传数据优先；CSV seed 不覆盖 |API= 记录，扩展字段落可见列',
        ...(await procurementOptions(env)),
        purchase_orders: (pos.results || []).map((r: any) => ({ ...r, sku: showSku(r.sku) })),
        receipts: receipts.results,
        inventory: inv.results, images: images.results,
        proof: await procurementProof(env),
      }, 200, origin);
    }

    // 采购数据上传（owner）：解决「云南精品采购数据平台」不能上传采购数据与照片的问题。
    // 支持：单条对象 / { records:[...] } / { csv: "<CSV 文本>" } / 资料库表格导出的中文键名。
    // 一次完成：采购单落库 → 实拍照片进 D1 图集 → 可选入库事件与库存存在数据 → 审计日志。
    if (url.pathname === '/api/ops/procurement/upload' && request.method === 'POST') {
      const b = await body(request);
      // v6.4 多方式采集：表格直接录入（records / record / 数组 / 单对象）、CSV（含表头）、JSON 数组（json 字符串或数组）。
      let raw: any[] = [];
      const asJsonArray = (s: string) => {
        const v = JSON.parse(s);
        return Array.isArray(v) ? v : (Array.isArray(v?.records) ? v.records : (v?.record ? [v.record] : [v]));
      };
      try {
        if (Array.isArray(b?.records)) raw = b.records;
        else if (Array.isArray(b?.data)) raw = b.data;
        else if (Array.isArray(b)) raw = b;
        else if (b?.record) raw = [b.record];
        else if (typeof b?.csv === 'string' && b.csv.trim()) raw = parseProcurementCsv(String(b.csv));
        else if (typeof b?.json === 'string' && b.json.trim()) raw = asJsonArray(String(b.json));
        else if (Array.isArray(b?.json)) raw = b.json;
        else if (b?.po_number || b?.sku) raw = [b];
      } catch (e) { return json({ error: 'JSON 解析失败：' + (e instanceof Error ? e.message : String(e)) }, 400, origin); }
      if (!raw.length) return json({ error: 'records / record / csv / json 必填', hint: '支持表格直接录入、CSV（含表头）或 JSON 数组粘贴' }, 400, origin);
      await ensureProcurement(env);
      const cols = (await tableInfo(env, 'procurement_orders')).map(c => c.name);
      const idCol = (await tableInfo(env, 'procurement_orders')).find(c => c.name === 'id');
      const picCols = (await tableInfo(env, 'product_images')).map(c => c.name);
      const out: any[] = [];
      // 兼容两套表头：v6.4 平台新字段（含扩展列）与资料库采购工作台原表（13 字段）。
      const FIELD_MAP: Record<string, string> = {
        '产品名称': 'product_name', '产品类别': 'category', '品类': 'category', '产地': 'origin', '规格要点': 'spec',
        '采购状态': 'procurement_status', '供应商': 'supplier', '采购单价': 'unit_cost_cny',
        '起订量': 'moq', '认证情况': 'certification', '备注': 'note', '实拍照片': 'photo_urls',
        '采购单号': 'po_number', 'SKU': 'sku', 'SKU产品名称': 'sku', '数量': 'quantity', '单位': 'unit',
        '单位成本USD': 'unit_cost_usd', '批次': 'lot_no', '到货日期': 'received_date',
        '数据状态': 'data_status', '版本': 'rev',
        '海拔': 'altitude', '邮箱（电话）': 'contact', '邮箱(电话)': 'contact', '邮箱/电话': 'contact',
        '联系方式': 'contact', '邮箱': 'contact', '电话': 'contact', 'Email': 'contact', 'email': 'contact',
        '质量证书': 'quality_cert', '运输方式和数量': 'shipping', '运输方式': 'shipping', '品牌': 'brand',
        '产品照片': 'photo_urls', '照片URL': 'photo_urls',
      };
      for (const r0 of raw.slice(0, 100)) {
        const r: any = {};
        for (const [k, v] of Object.entries(r0 || {})) r[FIELD_MAP[String(k).trim()] || String(k).trim()] = v;
        const sku = normSku(r.sku);
        const skuShow = showSku(sku);
        const po = String(r.po_number || '').trim();
        if (!sku || !po) { out.push({ ok: false, error: 'sku / po_number 必填' }); continue; }
        let prod = await env.DB.prepare(`SELECT id,name FROM products WHERE sku=?`).bind(sku).first<any>();
        // 同类产品多品牌扩展：SKU 不在四品主档时，按「品类」映射到该品类主商品，
        // 采购单仍按真实 SKU 落可见列，实拍照片与动态字段同步到该品类图集，页面立即更新。
        let brandCat = '';
        if (!prod) {
          const catRaw = String(r.category || '').trim();
          const catSlug = CATEGORY_ORDER.find(c => c === catRaw || CATEGORY_LABEL[c] === catRaw) || '';
          brandCat = catSlug || CATEGORY_ORDER[skuRank(sku)] || '';
          if (brandCat) {
            const mainSku = normSku(SKU_ORDER[CATEGORY_ORDER.indexOf(brandCat)]);
            prod = await env.DB.prepare(`SELECT id,name FROM products WHERE sku=?`).bind(mainSku).first<any>();
          }
          if (!prod) { out.push({ ok: false, po_number: po, error: 'SKU 不存在：' + skuShow + '（四品顺序：' + SKU_ORDER.join(' / ').replace('SKU-1793888955283', 'OIL-001') + '；新增同品类品牌请填「品类」）' }); continue; }
        }
        // v4.8.0：读取已有采购单 + notes 明细，未提供的字段一律沿用，避免数量/成本被清零或被 CSV 覆盖。
        const cur = await env.DB.prepare(`SELECT * FROM procurement_orders WHERE po_number=?`).bind(po).first<any>().catch(() => null);
        let old: any = {};
        try { const s = String(cur?.notes || ''); if (s.startsWith('{')) old = JSON.parse(s.slice(0, s.lastIndexOf('}') + 1)) || {}; } catch { /* notes 非 JSON 时忽略 */ }
        const pick = (v: any, ...fb: any[]) => {
          if (v !== undefined && v !== null && String(v).trim() !== '') return v;
          for (const f of fb) if (f !== undefined && f !== null && String(f).trim() !== '') return f;
          return '';
        };
        let photoUrls: string[] = [];
        if (Array.isArray(r.photo_urls)) photoUrls = r.photo_urls.map((x: any) => typeof x === 'string' ? x : String(x?.imageUrl || x?.url || '')).filter(Boolean);
        else {
          const inherited = pick(r.photo_urls, cur?.photo_urls, Array.isArray(old.photo_urls) ? old.photo_urls.join('|') : old.photo_urls, '');
          photoUrls = String(inherited).split(/[|\n]/).map(s => s.trim()).filter(Boolean);
        }
        const quantity = Number(pick(r.quantity, cur?.quantity, old.quantity, 0)) || 0;
        const ucUsd = Number(pick(r.unit_cost_usd, cur?.unit_cost_usd, old.unit_cost_usd, 0)) || 0;
        // 空值原样落库并标注「待补充」，不编造；已有真实值优先沿用，不被空值覆盖。
        const TODO = '待补充';
        const detail: any = {
          product_name: pick(r.product_name, cur?.product_name, old.product_name, prod.name),
          category: pick(r.category, cur?.category, old.category, brandCat),
          brand: pick(r.brand, cur?.brand, old.brand, ''),
          origin: pick(r.origin, cur?.origin, old.origin, TODO),
          altitude: pick(r.altitude, cur?.altitude, old.altitude, TODO),
          spec: pick(r.spec, cur?.spec, old.spec, TODO),
          procurement_status: pick(r.procurement_status, cur?.procurement_status, old.procurement_status, '待询价'),
          supplier: pick(r.supplier, cur?.supplier, old.supplier, TODO),
          contact: pick(r.contact, cur?.contact, old.contact, TODO),
          unit_cost_cny: pick(r.unit_cost_cny, cur?.unit_cost_cny, old.unit_cost_cny, ''),
          moq: pick(r.moq, cur?.moq, old.moq, TODO),
          certification: pick(r.certification, cur?.certification, old.certification, TODO),
          quality_cert: pick(r.quality_cert, cur?.quality_cert, old.quality_cert, TODO),
          shipping: pick(r.shipping, cur?.shipping, old.shipping, TODO),
          note: pick(r.note, cur?.note, old.note, ''), photo_urls: photoUrls,
          quantity, unit: pick(r.unit, cur?.unit, old.unit, '件'),
          received_date: pick(r.received_date, cur?.received_date, old.received_date, ''),
          lot_no: pick(r.lot_no, cur?.lot_no, old.lot_no, ''), unit_cost_usd: ucUsd,
          data_status: pick(r.data_status, cur?.data_status, old.data_status, '资料库采购工作台真实数据'),
          source: 'api:/api/ops/procurement/upload',
        };
        const row: any = {
          po_number: po, sku, quantity, unit: detail.unit, unit_cost_usd: ucUsd,
          total_cost_usd: Math.round(ucUsd * quantity * 100) / 100,
          lot_no: detail.lot_no, notes: JSON.stringify(detail) + '|API=' + String(r.rev || 'upload'),
          product_name: detail.product_name, category: detail.category, brand: detail.brand,
          origin: detail.origin, altitude: detail.altitude, spec: detail.spec,
          procurement_status: detail.procurement_status, supplier: detail.supplier, contact: detail.contact,
          unit_cost_cny: String(detail.unit_cost_cny), moq: detail.moq,
          certification: detail.certification, quality_cert: detail.quality_cert,
          shipping: detail.shipping, note: detail.note,
          photo_urls: photoUrls.join('|'), received_date: detail.received_date,
          data_status: detail.data_status, rev: String(r.rev || 'upload'),
        };
        if (cols.includes('status')) row.status = detail.procurement_status; // 兼容 0001 旧 schema
        if (idCol && idCol.type.includes('TEXT')) row.id = 'po-' + po;
        const keys = Object.keys(row).filter(k => cols.includes(k));
        if (cur) await env.DB.prepare(`UPDATE procurement_orders SET ${keys.filter(k => k !== 'id').map(k => `${k}=?`).join(',')} WHERE id=?`)
          .bind(...keys.filter(k => k !== 'id').map(k => row[k]), cur.id).run();
        else await env.DB.prepare(`INSERT OR IGNORE INTO procurement_orders (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
          .bind(...keys.map(k => row[k])).run();
        // 采购数量同步「购进事件 + 库存存在数据」，与 CSV seed 同一套幂等规则
        if (quantity > 0) {
          const ic = (await tableInfo(env, 'inventory_events')).map(c => c.name);
          const inv = await env.DB.prepare(`SELECT on_hand FROM inventory WHERE product_id=?`).bind(prod.id).first<any>().catch(() => null);
          if (!inv) { try { await env.DB.prepare(`INSERT OR IGNORE INTO inventory (product_id,on_hand,reserved) VALUES (?,0,0)`).bind(prod.id).run(); } catch { /* ignore */ } }
          if (ic.length) {
            const ev0: any = ic.includes('reference_id')
              ? await env.DB.prepare(`SELECT id,quantity FROM inventory_events WHERE event_type='purchase_receipt' AND reference_id=? LIMIT 1`).bind(po).first<any>().catch(() => null)
              : await env.DB.prepare(`SELECT id,quantity FROM inventory_events WHERE event_type='purchase_receipt' AND note LIKE ? LIMIT 1`).bind(`%PO=${po}%`).first<any>().catch(() => null);
            if (!ev0) {
              const ev: any = { id: rid(), product_id: prod.id, event_type: 'purchase_receipt', quantity,
                reference_type: 'procurement', note: `采购入库 ${detail.lot_no || po} | ${detail.received_date || new Date().toISOString().slice(0, 10)} | 实拍照片 ${photoUrls.length} 张 | 来源 ${detail.data_status} | PO=${po}` };
              if (ic.includes('reference_id')) ev.reference_id = po;
              const ek = Object.keys(ev).filter(k => ic.includes(k));
              await env.DB.prepare(`INSERT INTO inventory_events (${ek.join(',')}) VALUES (${ek.map(() => '?').join(',')})`).bind(...ek.map(k => ev[k])).run();
            } else if (Number(ev0.quantity) !== quantity) {
              await env.DB.prepare(`UPDATE inventory_events SET quantity=? WHERE id=?`).bind(quantity, ev0.id).run();
            }
            await env.DB.prepare(`UPDATE inventory SET on_hand=? WHERE product_id=?`).bind(quantity, prod.id).run();
          }
        }
        // 实拍照片同步进 D1 商品图集（与 /api/ops/photos/upload 同一张表，公开清单立即生效）
        // v6.5：同一商品同一 URL 只入一次，避免重复导入采购单造成 D1 记录堆积。
        let attached = 0;
        if (picCols.length && photoUrls.length && b?.attach_photos !== false) {
          for (let i = 0; i < photoUrls.length; i++) {
            const u = normalizePhotoUrl(photoUrls[i]);
            if (!u) continue;
            try {
              const dup = await env.DB.prepare(`SELECT id FROM product_images WHERE product_id=? AND image_url=? LIMIT 1`).bind(prod.id, u).first<any>();
              if (dup) continue;
              const im: any = { product_id: prod.id, image_url: u, is_cover: i === 0 ? 1 : 0, sort_order: 100 + i };
              if (picCols.includes('object_key')) im.object_key = `procurement/${po}/${i}`;
              if (picCols.includes('image_type')) im.image_type = 'procurement';
              const ik = Object.keys(im).filter(k => picCols.includes(k));
              await env.DB.prepare(`INSERT OR IGNORE INTO product_images (${ik.join(',')}) VALUES (${ik.map(() => '?').join(',')})`).bind(...ik.map(k => im[k])).run();
              attached++;
            } catch { /* 单张失败不阻塞 */ }
          }
        }
        // v6.0：真实采购字段同步进 product_fields（页面动态字段源），空值/待补标 pending 不展示，不编造
        let syncedFields = 0;
        if (b?.sync_fields !== false) {
          const pf = (await tableInfo(env, 'product_fields')).map(c => c.name);
          if (pf.length) {
            const sync = async (key: string, label: string, en: string, val: string, group: string) => {
              const v = String(val || '').trim();
              const ok = !!v && !TODO_MARK.test(v);
              if (!ok) return; // 空值/待补不覆盖已有真实字段，也不写入占位
              const cur = await env.DB.prepare(`SELECT id FROM product_fields WHERE sku=? AND field_key=?`).bind(sku, key).first<any>();
              if (cur) {
                await env.DB.prepare(`UPDATE product_fields SET label_zh=?,label_en=?,value_zh=?,value_en=?,visible=1,compliance='approved',source='procurement',updated_at=CURRENT_TIMESTAMP WHERE id=?`)
                  .bind(label, en, v, v, cur.id).run();
              } else {
                await env.DB.prepare(`INSERT INTO product_fields (id,sku,field_key,label_zh,label_en,value_zh,value_en,group_name,sort_order,visible,compliance,source) VALUES (?,?,?,?,?,?,?,?,?,1,'approved','procurement')`)
                  .bind(rid(), sku, key, label, en, v, v, group, 10).run();
              }
              syncedFields++;
            };
            try {
              await sync('origin', '产地', 'Origin', detail.origin, 'origin');
              await sync('altitude', '海拔', 'Altitude', detail.altitude, 'origin');
              await sync('spec', '规格', 'Specification', detail.spec, 'spec');
              await sync('certification', '合规认证', 'Certification', detail.certification, 'compliance');
              await sync('quality_cert', '质量证书', 'Quality certificate', detail.quality_cert, 'compliance');
              await sync('lot_no', '批次', 'Batch', detail.lot_no, 'trace');
              await sync('received_date', '到货日期', 'Received date', detail.received_date, 'trace');
            } catch { /* 同步失败不阻塞采购上传 */ }
          }
        }
        out.push({ ok: true, po_number: po, sku: skuShow, product_name: detail.product_name,
          category: detail.category, brand: detail.brand, origin: detail.origin, altitude: detail.altitude,
          spec: detail.spec, procurement_status: detail.procurement_status, supplier: detail.supplier,
          contact: detail.contact, certification: detail.certification, quality_cert: detail.quality_cert,
          moq: detail.moq, shipping: detail.shipping, quantity, unit_cost_usd: ucUsd,
          data_status: detail.data_status,
          photos: photoUrls.length, photos_attached: attached, fields_synced: syncedFields });
      }
      await audit(env, (await resolveAccess(request, env))!, 'PROCUREMENT_UPLOAD', url.pathname, `records=${raw.length} ok=${out.filter(x => x.ok).length}`);
      return json({ ok: true, order: CATEGORY_ORDER, sku_order: SKU_ORDER,
        received: raw.length, succeeded: out.filter(x => x.ok).length,
        results: out, field_columns: PROC_FIELD_COLUMNS,
        channel: '采购平台表格 / CSV / JSON → D1 procurement_orders（可见列）→ product_images + product_fields → 采购模块 / 品类页 / 商城 / 运营看板即时更新',
        field_policy: '产地/海拔等空值原样落库并标注「待补充」，不编造',
        import_modes: ['table', 'csv', 'json'] }, 201, origin);
    }
    if (url.pathname === '/api/ops/procurement/template' && request.method === 'GET') {
      return json({ ok: true, order: CATEGORY_ORDER, sku_order: SKU_ORDER,
        fields: PROC_FIELD_COLUMNS.map(c => c.csv),
        legacy_fields: ['采购单号', 'SKU', '产品名称', '产品类别', '产地', '规格要点', '采购状态', '供应商', '采购单价', '起订量', '认证情况', '备注', '实拍照片'],
        csv_header: PROC_CSV_HEADER,
        field_columns: PROC_FIELD_COLUMNS,
        ...(await procurementOptions(env)),
        import_modes: [
          { id: 'table', label: '产品表格直接采集录入', hint: '按可见列逐行填写，SKU产品名称 / 品类为下拉菜单' },
          { id: 'csv', label: 'CSV（含表头）粘贴录入', hint: '第一行为表头，支持引号内逗号；空值留空即可' },
          { id: 'json', label: 'JSON 数组粘贴录入', hint: '[{"采购单号":"...","SKU":"..."}] 或英文键名对象数组' },
        ],
        photo_rule: '实拍照片填图片 URL，多张用 | 分隔；也可先 POST /api/ops/photos/upload 再带 URL 回来；URL 同步进 product_images 图集',
        field_policy: '产地/海拔等空值原样落库并标注「待补充」，不编造；扩展字段落可见列' }, 200, origin);
    }

    // 密钥管理：查看当前管理密码 / 自助更换（写入 D1 settings，优先于部署密钥）。
    if (url.pathname === '/api/ops/token' && request.method === 'GET') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const row = await env.DB.prepare(`SELECT value FROM settings WHERE key='admin_token' LIMIT 1`).first<any>();
      return json({ok:true, token:String(row?.value || env.ADMIN_TOKEN || ''), source: row?.value ? 'database' : 'deploy_secret'},200,origin);
    }

    if (url.pathname === '/api/ops/token' && request.method === 'POST') {
      if(!await authorized(request,env)) return json({error:'Unauthorized'},401,origin);
      const b=await body(request); const nt=String(b?.new_token||'').trim();
      if(nt.length<8) return json({error:'新密码至少需要 8 个字符'},400,origin);
      await env.DB.prepare(`INSERT INTO settings (key,value,description) VALUES ('admin_token',?,'运营中台管理密码') ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`).bind(nt).run();
      return json({ok:true,message:'管理密码已更新，下次登录请使用新密码'},200,origin);
    }

    // ---------- 产品与页面统一设置（中台）：主视觉只能从该品广告设计/实拍里选 ----------
    if (url.pathname === '/api/ops/ads' && request.method === 'GET') {
      const cat = await catalogPayload(env);
      return json({ ...(await adsPayload(env)), catalog: { order: cat.order, pending_materials: cat.pending_materials, sop: cat.sop },
        config_keys: CATEGORY_ORDER.map(s => 'ad_config_' + s),
        write_channel: 'POST /api/ops/ads/config（owner）→ D1 settings → /api/store/catalog → 首页 / 商城 / 品类页 / 详情页同时生效' }, 200, origin);
    }
    // 中台读取统一目录（含素材校验与资料库来源）
    if (url.pathname === '/api/ops/catalog' && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      return json(await catalogPayload(env), 200, origin);
    }
    if (url.pathname === '/api/ops/ads/config' && request.method === 'POST') {
      const b = await body(request);
      const slug = String(b?.slug || '').trim();
      if (CATEGORY_ORDER.indexOf(slug) < 0) return json({ error: '品类必须为四品之一：' + CATEGORY_ORDER.join(' / ') }, 400, origin);
      const cat = await catalogPayload(env);
      const cur = cat.categories.find(c => c.slug === slug);
      if (!cur) return json({ error: '品类不存在' }, 404, origin);
      const rawCfg: any = {};
      try { const rawS = await getSetting(env, 'ad_config_' + slug); if (rawS) Object.assign(rawCfg, JSON.parse(rawS)); } catch { /* 忽略损坏配置 */ }
      const pick = (v: any, fallback: string, max: number) => String(v ?? fallback ?? '').trim().slice(0, max);
      const hero = normalizePhotoUrl(b.hero ?? rawCfg.hero ?? cur.hero);
      if (hero && cur.hero_candidates.indexOf(hero) < 0) return json({ error: '主视觉必须是该品类的产品广告设计或已上传实拍照片（可先在「照片 / 页面更新」上传）' }, 400, origin);
      const ad_zh = {
        eyebrow: pick(b.ad_zh?.eyebrow, rawCfg.ad_zh?.eyebrow ?? cur.ad_zh.eyebrow, 60),
        headline: pick(b.ad_zh?.headline, rawCfg.ad_zh?.headline ?? cur.ad_zh.headline, 60),
        subline: pick(b.ad_zh?.subline, rawCfg.ad_zh?.subline ?? cur.ad_zh.subline, 120),
        tag: pick(b.ad_zh?.tag, rawCfg.ad_zh?.tag ?? cur.ad_zh.tag, 40),
        cta: pick(b.ad_zh?.cta, rawCfg.ad_zh?.cta ?? cur.ad_zh.cta, 40),
      };
      const ad_en = {
        eyebrow: pick(b.ad_en?.eyebrow, rawCfg.ad_en?.eyebrow ?? cur.ad_en.eyebrow, 80),
        headline: pick(b.ad_en?.headline, rawCfg.ad_en?.headline ?? cur.ad_en.headline, 80),
        subline: pick(b.ad_en?.subline, rawCfg.ad_en?.subline ?? cur.ad_en.subline, 160),
        tag: pick(b.ad_en?.tag, rawCfg.ad_en?.tag ?? cur.ad_en.tag, 60),
        cta: pick(b.ad_en?.cta, rawCfg.ad_en?.cta ?? cur.ad_en.cta, 60),
      };
      const enabled = b.enabled === undefined ? rawCfg.enabled !== false : !!b.enabled;
      await setSetting(env, 'ad_config_' + slug, JSON.stringify({ hero, ad_zh, ad_en, enabled, updated_at: new Date().toISOString() }));
      return json({ ok: true, slug, hero, enabled, ad_zh, ad_en,
        message: '已保存，首页 / 商城 / 品类页 / 产品详情页刷新即统一生效（无需重新部署）',
        channel: 'D1 settings → /api/store/catalog → 全站页面统一主视觉与文案' }, 200, origin);
    }

    // ---------- 企业邮箱 / 表单 ----------
    if (url.pathname === '/api/ops/mail' && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      const counts = await env.DB.prepare(`SELECT source,COUNT(*) AS count FROM leads GROUP BY source ORDER BY count DESC`).all();
      return json({
        mailbox: env.MAIL_BOX || 'xyong@xyong.ccwu.cc',
        forward_to: env.MAIL_TO || 'xynong@gmail.com',
        sender: env.MAIL_FROM || 'orders@xyong.ccwu.cc',
        notify_enabled: !!env.NOTIFY_MAIL,
        customer_mail_enabled: !!(env.RESEND_API_KEY || env.SENDGRID_API_KEY),
        customer_mail_channel: env.SENDGRID_API_KEY ? 'sendgrid' : env.RESEND_API_KEY ? 'resend' : (await getSettingValue(env, 'smtp_user') ? 'zoho_smtp' : 'none'),
        aliases: ['xyong@xyong.ccwu.cc', 'hello@xyong.ccwu.cc', 'support@xyong.ccwu.cc', 'orders@xyong.ccwu.cc'],
        form_sources: counts.results,
      }, 200, origin);
    }

    if (url.pathname === '/api/ops/mail/test' && request.method === 'POST') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      const b: any = await request.json().catch(() => ({}));
      const to = String(b.to || '').trim();
      const lines = [
        '这是一封来自运营中台的测试邮件。',
        `时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
        '若你收到本邮件，说明 xyong@xyong.ccwu.cc 的发信通道已打通。',
      ];
      const sent = to
        ? await sendMail(env, to, 'XYONG 邮箱外部投递测试', lines)
        : await notifyOwner(env, 'XYONG 邮箱连通测试', lines);
      return json({
        ok: sent,
        to: to || (env.MAIL_TO || 'xynong@gmail.com'),
        message: sent ? '邮件已发出' : '发信失败：收件地址可能未验证，或发信绑定未开通',
      }, sent ? 200 : 502, origin);
    }

    // ---------- Zoho SMTP 配置（客户通知邮件） ----------
    if (url.pathname === '/api/ops/smtp' && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      const user = await getSettingValue(env, 'smtp_user');
      return json({
        configured: !!(user && await getSettingValue(env, 'smtp_pass')),
        user: user ? user.replace(/^(.{3}).*(@.*)$/, '$1***$2') : '',
        host: (await getSettingValue(env, 'smtp_host')) || 'smtp.zoho.com',
        port: Number((await getSettingValue(env, 'smtp_port')) || 465),
      }, 200, origin);
    }

    if (url.pathname === '/api/ops/smtp' && request.method === 'POST') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      const b: any = await request.json().catch(() => ({}));
      // 保存配置
      if (b.action === 'save') {
        const user = String(b.user || '').trim();
        const pass = String(b.pass || '');
        if (!user || !pass) return json({ ok: false, message: '账号和密码不能为空' }, 400, origin);
        await env.DB.prepare(`INSERT INTO settings (key,value) VALUES ('smtp_user',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(user).run();
        await env.DB.prepare(`INSERT INTO settings (key,value) VALUES ('smtp_pass',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(pass).run();
        if (b.host) await env.DB.prepare(`INSERT INTO settings (key,value) VALUES ('smtp_host',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(String(b.host).trim()).run();
        if (b.port) await env.DB.prepare(`INSERT INTO settings (key,value) VALUES ('smtp_port',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(String(Number(b.port))).run();
        return json({ ok: true, message: 'SMTP 配置已保存，客户通知邮件通道已启用' }, 200, origin);
      }
      // 发测试邮件（直接走 SMTP 通道，返回真实错误便于排障）
      const to = String(b.to || '').trim();
      if (!to) return json({ ok: false, message: '请填写测试收件地址' }, 400, origin);
      const r = await smtpSend(env, to, 'XYONG 客户邮件通道测试', [
        '这是一封客户通知通道的测试邮件。',
        `时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
        '若收到本邮件，说明下单确认 / 发货通知可以正常送达客户。',
      ]);
      return json({ ok: r.ok, message: r.ok ? '测试邮件已通过 SMTP 发出' : `SMTP 发送失败：${r.error || '未知错误'}` }, r.ok ? 200 : 502, origin);
    }

    // ================= 实地采集：中台管理 =================
    if (url.pathname === '/api/ops/field/reports' && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      const { results } = await env.DB.prepare(`SELECT * FROM field_reports WHERE status!='deleted' ORDER BY created_at DESC LIMIT 100`).all<any>();
      const reports = (results || []).map((r) => {
        let data: any = {}, photos: any[] = [], docs: any[] = [];
        try { data = JSON.parse(r.data_json || '{}'); } catch { /* ignore */ }
        try { photos = JSON.parse(r.photos_json || '[]'); } catch { /* ignore */ }
        try { docs = JSON.parse(r.docs_json || '[]'); } catch { /* ignore */ }
        return {
          id: r.id, category: r.category, product_name: r.product_name, status: r.status,
          created_at: r.created_at, data, photos, docs,
        };
      });
      return json({ reports }, 200, origin);
    }

    const fieldPublish = url.pathname.match(/^\/api\/ops\/field\/reports\/([^/]+)\/publish$/);
    if (fieldPublish && request.method === 'POST') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      try {
      const repId = fieldPublish[1];
      const rep = await env.DB.prepare(`SELECT * FROM field_reports WHERE id=?`).bind(repId).first<any>();
      if (!rep) return json({ error: '报告不存在' }, 404, origin);
      if (rep.status === 'published') return json({ error: '该报告已转为商品' }, 400, origin);
      const data = JSON.parse(rep.data_json || '{}');
      const photos = JSON.parse(rep.photos_json || '[]');
      const docs = JSON.parse(rep.docs_json || '[]');
      const cat = await env.DB.prepare(`SELECT id FROM categories WHERE slug=?`).bind(rep.category).first<any>();
      if (!cat) return json({ error: '商品分类不存在：' + rep.category }, 400, origin);
      const sku = 'FLD-' + repId.replace(/^FR-/, '').replace(/-/g, '').slice(-10).toUpperCase();
      const existsSku = await env.DB.prepare(`SELECT id FROM products WHERE sku=?`).bind(sku).first<any>();
      if (existsSku) return json({ error: '该报告已生成过商品（SKU ' + sku + '）' }, 400, origin);
      const nameEn = String(data.name_en || '').trim();
      const name = String(data.name_zh || rep.product_name || sku) + (nameEn ? ' | ' + nameEn : '');
      const specLines: string[] = [];
      for (const [k, v] of Object.entries(data)) {
        if (['name_zh', 'name_en', 'origin', 'altitude', 'story', 'price_usd', 'qty', 'unit'].includes(k)) continue;
        if (typeof v === 'string' && v.trim()) specLines.push(`${k}: ${v}`);
      }
      const description = [
        nameEn ? String(data.name_zh || '') + ' · ' + nameEn : String(data.name_zh || ''),
        data.season ? '采收季节：' + data.season : '',
        data.story ? '\n' + data.story : '',
        specLines.length ? '\n规格参数：\n' + specLines.join('\n') : '',
      ].filter(Boolean).join('\n');
      const priceCents = Math.round(Number(data.price_usd || 0) * 100);
      const coverUrl = photos[0]?.url || null;
      await env.DB.prepare(
        `INSERT INTO products (sku,name,category_id,origin,altitude,description,selling_points,unit,price_cents,status,cover_url) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        sku, name, cat.id, String(data.origin || ''), String(data.altitude || ''), description,
        JSON.stringify({ flavor: data.flavor || data.taste || data.aroma || '', certifications: data.certifications || '' }),
        String(data.unit || '件'), priceCents, 'draft', coverUrl
      ).run();
      const prodRow = await env.DB.prepare(`SELECT id FROM products WHERE sku=?`).bind(sku).first<any>();
      const prodId = Number(prodRow?.id);
      await env.DB.prepare(`INSERT OR IGNORE INTO inventory (product_id,on_hand,reserved) VALUES (?,?,0)`).bind(prodId, Number(data.qty || 0)).run();
      await env.DB.prepare(`INSERT INTO product_details (product_id,fields_json) VALUES (?,?)`)
        .bind(prodId, JSON.stringify({ field_report: repId, ...data })).run();
      for (let i = 0; i < photos.length; i++) {
        await env.DB.prepare(`INSERT OR IGNORE INTO product_images (product_id,object_key,image_url,image_type,sort_order,is_cover) VALUES (?,?,?,?,?,?)`)
          .bind(prodId, photos[i].key, photos[i].url, photos[i].slot || 'product', i, i === 0 ? 1 : 0).run();
      }
      for (const d of docs) {
        for (const f of (d.files || [])) {
          await env.DB.prepare(`INSERT OR IGNORE INTO evidence_assets (product_id,file_key,file_name,file_type,summary) VALUES (?,?,?,?,?)`)
            .bind(String(prodId), f.key, f.name || '文件', (f.mime || '').includes('pdf') ? 'pdf' : 'image',
              `${d.type || '合规文件'}${d.no ? ' · ' + d.no : ''}${d.issuer ? ' · ' + d.issuer : ''}${d.expiry ? ' · 有效期至 ' + d.expiry : ''}`).run();
        }
      }
      await env.DB.prepare(`UPDATE field_reports SET status='published' WHERE id=?`).bind(repId).run();
      return json({ ok: true, product_id: prodId, sku }, 201, origin);
      } catch (e: any) {
        return json({ error: '转商品失败：' + String(e?.message || e) }, 500, origin);
      }
    }

    const fieldDelete = url.pathname.match(/^\/api\/ops\/field\/reports\/([^/]+)$/);
    if (fieldDelete && request.method === 'DELETE') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      await env.DB.prepare(`UPDATE field_reports SET status='deleted' WHERE id=?`).bind(fieldDelete[1]).run();
      return json({ ok: true }, 200, origin);
    }

    // ================= 照片上传 → 自动生成网页通道（owner） =================
    // v6.5：一次导入多张（photos 数组）+ 分别选择照片上传并制作网页（set_hero）。
    // 兼容原有单张 { sku, b64, filename } 调用；规范 SKU（OIL-001）自动映射到线上历史 SKU。
    if (url.pathname === '/api/ops/photos/upload' && request.method === 'POST') {
      const b = await body(request);
      const items: any[] = Array.isArray(b?.photos) ? b.photos : (b && (b.b64 || b.url) ? [b] : []);
      if (!items.length) return json({ error: 'photos / b64 required' }, 400, origin);
      const picCols = (await tableInfo(env, 'product_images')).map(c => c.name);
      const idCol = (await tableInfo(env, 'product_images')).find(c => c.name === 'id');
      const acc = await resolveAccess(request, env);
      const results: any[] = [];
      for (let idx = 0; idx < Math.min(items.length, 20); idx++) {
        const it = items[idx] || {};
        try {
          const sku = normSku(it.sku);
          if (!sku) throw new Error('sku required');
          const prod = await env.DB.prepare(`SELECT id FROM products WHERE sku=?`).bind(sku).first<any>();
          if (!prod) throw new Error('SKU 不存在：' + showSku(sku) + '（四品顺序：' + SKU_ORDER.join(' / ') + '）');
          let photoUrl = normalizePhotoUrl(it.url);
          let key = '';
          if (it.b64) {
            let bytes: Uint8Array;
            try { bytes = Uint8Array.from(atob(String(it.b64)), ch => ch.charCodeAt(0)); } catch { throw new Error('base64 无效'); }
            if (bytes.length > 8 * 1024 * 1024) throw new Error('单张照片最大 8MB');
            const ct = /^image\/(jpeg|png|webp|avif|gif)$/.test(String(it.content_type || '')) ? String(it.content_type) : 'image/jpeg';
            const ext = ct.split('/')[1].replace('jpeg', 'jpg');
            const safe = String(it.filename || 'photo').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
            // 加序号与随机串：一次导入多张时避免同毫秒 key 冲突导致 R2 对象互相覆盖
            key = `photos/${sku.replace(/[^a-zA-Z0-9_-]/g, '_')}/${Date.now()}-${idx}-${crypto.randomUUID().slice(0, 8)}-${safe}.${ext}`;
            await env.ASSETS.put(key, bytes, { httpMetadata: { contentType: ct } });
            photoUrl = `${MEDIA_HOST}/media/${key}`;
          }
          if (!photoUrl) throw new Error('url / b64 required');
          // 同一商品同一 URL 只入一次图集，避免重复导入造成 D1 记录堆积（页面清单仍去重）
          const dup = await env.DB.prepare(`SELECT id FROM product_images WHERE product_id=? AND image_url=? LIMIT 1`)
            .bind(prod.id, photoUrl).first<any>().catch(() => null);
          if (!dup) {
            const row: any = {
              product_id: prod.id, object_key: key || String(photoUrl.split('/media/')[1] || ''),
              image_url: photoUrl, image_type: String(it.content_type || 'procurement'),
              sort_order: Number(it.sort_order ?? (100 + idx)), is_cover: it.set_cover ? 1 : 0,
            };
            if (idCol && idCol.type.includes('TEXT')) row.id = rid();
            const keys = Object.keys(row).filter(k => picCols.includes(k));
            await env.DB.prepare(`INSERT OR IGNORE INTO product_images (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
              .bind(...keys.map(k => row[k])).run();
          }
          if (it.set_cover) await env.DB.prepare(`UPDATE products SET cover_url=? WHERE id=?`).bind(photoUrl, prod.id).run();
          // 「制作网页」：把这张照片设为该品类全站统一主视觉（首页 / 商城 / 品类页 / 详情页同读 catalog）
          let hero_set = false, hero_error = '';
          if (it.set_hero) {
            const cat = await catalogPayload(env);
            const cur = cat.categories.find(c => c.sku === sku);
            const slug = String(cur?.slug || '');
            if (!cur || !slug) hero_error = '品类不存在';
            else if (!/-poster[.-]/i.test(photoUrl) || (cur.design || []).indexOf(photoUrl) < 0)
              hero_error = '实拍照片只更新实拍图集，主视觉仅使用统一设计海报（-poster）';
            else {
              let cfg: any = {};
              try { const raw = await getSetting(env, 'ad_config_' + slug); if (raw) cfg = JSON.parse(raw); } catch { /* 损坏配置忽略 */ }
              cfg.hero = photoUrl; cfg.updated_at = new Date().toISOString();
              await setSetting(env, 'ad_config_' + slug, JSON.stringify(cfg));
              hero_set = true;
              await audit(env, acc!, 'PHOTO_SET_HERO', url.pathname, `${slug} hero=${photoUrl}`);
            }
          }
          results.push({ ok: true, sku: showSku(sku), filename: String(it.filename || ''),
            url: photoUrl, key, set_cover: !!it.set_cover, set_hero: !!it.set_hero,
            hero_set, hero_error, duplicate: !!dup });
        } catch (e) {
          results.push({ ok: false, sku: showSku(it.sku), filename: String(it.filename || ''),
            error: e instanceof Error ? e.message : String(e) });
        }
      }
      const m = await photoManifest(env);
      const photo_counts: Record<string, number> = {};
      for (const c of m.categories) photo_counts[showSku(c.sku)] = c.photo_count;
      await audit(env, acc!, 'PHOTO_UPLOAD', url.pathname, `items=${results.length} ok=${results.filter(x => x.ok).length}`);
      const first = results.find(x => x.ok);
      const firstCat = m.categories.find(c => showSku(c.sku) === first?.sku);
      return json({
        ok: true, received: results.length, succeeded: results.filter(x => x.ok).length,
        results, photo_counts, order: CATEGORY_ORDER, sku_order: SKU_ORDER,
        // 兼容中台原有单张上传调用（读取顶层 url / photo_count / category）
        ...(first ? { url: first.url, sku: first.sku, key: first.key,
          photo_count: firstCat?.photo_count, category: firstCat?.slug } : {}),
        page_channel: '本地文件/照片 URL → R2 + D1 product_images → /api/photos/manifest → /api/store/catalog → 首页 / 商城 / 品类页 / 产品详情页即时更新；set_hero 同步统一主视觉',
      }, 201, origin);
    }
    if (url.pathname === '/api/ops/photos' && request.method === 'GET') {
      const m = await photoManifest(env);
      const { results } = await env.DB.prepare(`SELECT * FROM product_images ORDER BY sort_order,id DESC LIMIT 200`).all<any>().catch(() => ({ results: [] as any[] }));
      return json({ ok: true, ...m, uploaded: results }, 200, origin);
    }
    // 生成可写回仓库的网页数据源文件（照片 → 自动生成页面通道）
    if (url.pathname === '/api/ops/photos/export' && request.method === 'GET') {
      const m = await photoManifest(env);
      const generated: Record<string, any> = {};
      for (const c of m.categories) generated[c.sku] = { category: c.slug, name: c.name, cover: c.cover, photos: c.photos };
      const jsonText = JSON.stringify({ order: CATEGORY_ORDER, generated_at: new Date().toISOString(), products: generated }, null, 2);
      const csv = ['sku,category,cover,photos'].concat(m.categories.map(c => [c.sku, c.slug, c.cover, c.photos.join('|')].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))).join('\r\n');
      return json({ ok: true, order: CATEGORY_ORDER, manifest: m, generated_json: jsonText, generated_csv: '\uFEFF' + csv,
        write_to: ['apps/storefront/src/photos.generated.json', 'db/product-photos.csv'],
        channel: '上传 → R2 + D1 → manifest → 页面自动更新；导出文件随 Git 集成部署固化' }, 200, origin);
    }

    // 清理验收测试订单（精确匹配已知订单号 + qa-%@example.com，绝不触碰真实客户订单）
    if (url.pathname === '/api/ops/orders/cleanup' && request.method === 'POST') {
      const out = await cleanupTestOrders(env);
      await audit(env, (await resolveAccess(request, env))!, 'CLEANUP', url.pathname, `removed=${out.removed}`);
      return json({ ok: true, ...out, policy: '仅清理验收测试订单与关联数据，真实客户订单不受影响' }, 200, origin);
    }

    // ================= 权限管理（仅 owner） =================
    // ================= 凭据全景审计（仅 owner，只读脱敏，v4.5.0） =================
    if (url.pathname === '/api/ops/access/audit' && request.method === 'GET') {
      const out: any = { ok: true, generated_at: new Date().toISOString(), version: '4.5.0', database: 'xyong-db' };
      try {
        const { results } = await env.DB.prepare(`SELECT id,name,role,active,created_at,last_used_at,token FROM access_keys ORDER BY created_at`).all<any>();
        out.access_keys = (results || []).map((k: any) => ({ id: k.id, name: k.name, role: k.role, active: Number(k.active), masked: String(k.token).slice(0, 16) + '…', created_at: k.created_at, last_used_at: k.last_used_at }));
      } catch { out.access_keys = 'unavailable'; }
      try {
        const { results } = await env.DB.prepare(`SELECT key,description FROM settings ORDER BY key`).all<any>();
        out.settings_keys = (results || []).map((s: any) => ({ key: s.key, description: s.description, credential: (/token|secret|password|smtp_pass|_key$/i.test(String(s.key)) && !/consumed/i.test(String(s.key))) }));
      } catch { out.settings_keys = []; }
      out.login_password = {
        source: (await getSetting(env, 'admin_token')) ? 'd1:settings.admin_token' : 'worker_secret:ADMIN_TOKEN',
        worker_secret_configured: !!env.ADMIN_TOKEN, worker_secret_used_for_login: false,
        min_length: 8, role: 'owner',
        policy: '仅存 D1 settings / Worker Secret，不进仓库、不进网页源码',
      };
      try {
        const { results } = await env.DB.prepare(`SELECT * FROM admin_users LIMIT 1`).all<any>();
        const n = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_users`).first<any>())?.n || 0);
        out.admin_users = { rows: n, columns: results && results[0] ? Object.keys(results[0]) : [], used_by_worker: false };
      } catch { out.admin_users = { rows: 0, columns: [], used_by_worker: false }; }
      out.bootstrap = { consumed: (await getSetting(env, 'access_bootstrap_consumed')) === '1', endpoint: 'permanently_disabled_410', hardcoded_secret_removed: true };
      out.r2 = { bucket: 'xyong-media', public_direct_link: false, access: 'Worker /media/* 代理；照片清单为站内静态资源' };
      out.entries = [
        { entry: 'https://xyong.ccwu.cc/ops-console', auth: '登录密码 或 owner/agent/viewer 访问码' },
        { entry: 'https://ops.xyong.ccwu.cc/', auth: '同一登录密码（旧中台 Direct Upload 版）' },
        { entry: 'https://apixyong.ccwu.cc/field', auth: '同一登录密码或 owner 访问码（实地采集）' },
        { entry: 'scripts/sync-catalog.py --push', auth: 'XYONG_ADMIN_TOKEN 环境变量或 ~/.xyong_admin' },
        { entry: 'https://xyong.ccwu.cc/operations', auth: '公开只读，无需凭据' },
      ];
      return json(out, 200, origin);
    }
    if (url.pathname === '/api/ops/access' && request.method === 'GET') {
      const acc = await resolveAccess(request, env);
      const { results } = await env.DB.prepare(`SELECT id,name,role,active,created_at,last_used_at,token FROM access_keys ORDER BY created_at`).all<any>();
      return json({
        ok: true, current_role: acc?.role, current_actor: acc?.name,
        policy: 'owner=审查并下达执行 / agent=自动化提案与只读 / viewer=只读审阅；支付确认、退款、删除证据永不自动化',
        matrix: [
          { role: 'owner', read: true, write: true, approve: true, execute: true, manage_keys: true },
          { role: 'agent', read: true, write: false, approve: false, execute: false, propose: true },
          { role: 'viewer', read: true, write: false, approve: false, execute: false, propose: false },
        ],
        keys: (results || []).map((k: any) => ({ id: k.id, name: k.name, role: k.role, active: Number(k.active), masked: String(k.token).slice(0, 16) + '…', created_at: k.created_at, last_used_at: k.last_used_at })),
      }, 200, origin);
    }
    if (url.pathname === '/api/ops/access/keys' && request.method === 'POST') {
      const b = await body(request);
      if (b?.id && b?.active === false) {
        await env.DB.prepare(`UPDATE access_keys SET active=0 WHERE id=?`).bind(String(b.id)).run();
        return json({ ok: true, revoked: b.id }, 200, origin);
      }
      if (b?.id && b?.active === true) {
        await env.DB.prepare(`UPDATE access_keys SET active=1 WHERE id=?`).bind(String(b.id)).run();
        return json({ ok: true, enabled: b.id }, 200, origin);
      }
      const role = String(b?.role || 'viewer');
      if (!['owner', 'agent', 'viewer'].includes(role)) return json({ error: 'Invalid role' }, 400, origin);
      const token = `XYONG-${role.toUpperCase()}-${crypto.randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`;
      const id = rid(); const name = String(b?.name || `${role} 密钥`);
      await env.DB.prepare(`INSERT INTO access_keys (id,name,token,role) VALUES (?,?,?,?)`).bind(id, name, token, role).run();
      return json({ ok: true, id, name, role, token, note: '仅本次返回明文，请妥善保存' }, 201, origin);
    }
    if (url.pathname === '/api/ops/audit' && request.method === 'GET') {
      const { results } = await env.DB.prepare(`SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 200`).all<any>();
      return json({ ok: true, logs: results }, 200, origin);
    }

    // ================= 真实运营数据 / 分析数据 =================
    if (url.pathname === '/api/ops/analytics' && request.method === 'GET') {
      const days = Number(url.searchParams.get('days') || 30);
      return json(await analyticsData(env, days), 200, origin);
    }
    if (url.pathname === '/api/ops/analytics/export' && request.method === 'GET') {
      const a: any = await analyticsData(env, Number(url.searchParams.get('days') || 30));
      const lines = [['metric', 'value'], ['window_days', a.window_days], ['gmv_usd', a.overview.gmv_usd], ['recognized_revenue_usd', a.overview.recognized_revenue_usd], ['orders_in_window', a.overview.orders_in_window], ['aov_usd', a.overview.aov_usd], ['customers', a.overview.customers], ['repeat_rate_pct', a.overview.repeat_rate_pct], []];
      lines.push(['category', 'sku', 'units', 'revenue_usd']);
      for (const c of a.category_sales) lines.push([String(c.category), String(c.sku), String(c.units), String(c.revenue_usd)]);
      lines.push([], ['day', 'orders', 'revenue_usd']);
      for (const d of a.daily_revenue) lines.push([String(d.day), String(d.orders), String(d.revenue_usd)]);
      const csv = '\uFEFF' + lines.map(r => (r as string[]).map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
      return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'access-control-allow-origin': origin, 'content-disposition': 'attachment; filename="xyong-analytics.csv"' } });
    }

    // ================= 物流配送台账与轨迹 =================
    if (url.pathname === '/api/ops/shipments' && request.method === 'GET') {
      const sh = await env.DB.prepare(`SELECT sh.*,o.order_no,o.customer_email,o.status AS order_status,ROUND(o.total_cents/100.0,2) AS total_usd FROM shipments sh LEFT JOIN orders o ON o.id=CAST(sh.order_id AS INTEGER) ORDER BY sh.created_at DESC LIMIT 200`).all<any>().catch(() => ({ results: [] as any[] }));
      const ev = await env.DB.prepare(`SELECT * FROM shipment_events ORDER BY created_at DESC LIMIT 300`).all<any>().catch(() => ({ results: [] as any[] }));
      const rates = await env.DB.prepare(`SELECT * FROM shipping_rates ORDER BY base_cents`).all<any>().catch(() => ({ results: [] as any[] }));
      const pending = await env.DB.prepare(`SELECT id,order_no,customer_name,customer_email,shipping_address,status,ROUND(total_cents/100.0,2) AS total_usd,created_at FROM orders WHERE status IN ('pending','processing') ORDER BY id DESC LIMIT 100`).all<any>();
      return json({ ok: true, currency: 'USD', shipments: sh.results, events: ev.results, rates: rates.results, pending_orders: pending.results }, 200, origin);
    }
    if (url.pathname === '/api/ops/shipments/events' && request.method === 'POST') {
      const b = await body(request);
      const orderId = String(b?.order_id || '');
      const status = String(b?.status || 'in_transit');
      if (!orderId) return json({ error: 'order_id required' }, 400, origin);
      await env.DB.prepare(`INSERT INTO shipment_events (id,shipment_id,order_id,status,location,description) VALUES (?,?,?,?,?,?)`)
        .bind(rid(), String(b?.shipment_id || ''), orderId, status, String(b?.location || ''), String(b?.description || '')).run();
      if (b?.carrier || b?.tracking_number || b?.update_shipment) {
        const cur = await env.DB.prepare(`SELECT id FROM shipments WHERE order_id=?`).bind(orderId).first<any>();
        if (cur) {
          await env.DB.prepare(`UPDATE shipments SET carrier=COALESCE(?,carrier),tracking_number=COALESCE(?,tracking_number),status=?,shipped_at=COALESCE(shipped_at,CASE WHEN ? IN ('shipped','in_transit') THEN datetime('now') END),delivered_at=CASE WHEN ?='delivered' THEN datetime('now') ELSE delivered_at END WHERE id=?`)
            .bind(b?.carrier || null, b?.tracking_number || null, status, status, status, cur.id).run();
        }
      }
      return json({ ok: true, order_id: orderId, status }, 201, origin);
    }

    // ================= 客服支持工单 =================
    if (url.pathname === '/api/ops/support' && request.method === 'GET') {
      const { results } = await env.DB.prepare(`SELECT * FROM support_tickets ORDER BY created_at DESC LIMIT 200`).all<any>();
      const stats = await env.DB.prepare(`SELECT status,COUNT(*) AS count FROM support_tickets GROUP BY status`).all<any>();
      return json({ ok: true, tickets: results, stats: stats.results }, 200, origin);
    }
    const supportPatch = url.pathname.match(/^\/api\/ops\/support\/([^/]+)$/);
    if (supportPatch && request.method === 'PATCH') {
      const b = await body(request);
      const status = String(b?.status || 'replied');
      if (!['open', 'replied', 'closed'].includes(status)) return json({ error: 'Invalid status' }, 400, origin);
      await env.DB.prepare(`UPDATE support_tickets SET status=?,reply=?,updated_at=CURRENT_TIMESTAMP WHERE id=? OR ticket_no=?`)
        .bind(status, String(b?.reply || ''), supportPatch[1], supportPatch[1]).run();
      const t = await env.DB.prepare(`SELECT email,ticket_no FROM support_tickets WHERE id=? OR ticket_no=?`).bind(supportPatch[1], supportPatch[1]).first<any>();
      if (b?.reply && t?.email) await sendMail(env, String(t.email), `工单回复 ${t.ticket_no} · XYONG 云南精品园`, [String(b.reply), '', '如需继续沟通，直接回复本邮件或到 xyong.ccwu.cc/support 提交新工单。']);
      return json({ ok: true, status }, 200, origin);
    }
    if (supportPatch && request.method === 'DELETE') {
      const acc = await resolveAccess(request, env);
      const r = await env.DB.prepare(`DELETE FROM support_tickets WHERE id=? OR ticket_no=?`).bind(supportPatch[1], supportPatch[1]).run();
      await audit(env, acc!, 'TICKET_DELETE', url.pathname, 'ticket=' + supportPatch[1]);
      return json({ ok: true, deleted: Number(r.meta?.changes || 0) }, 200, origin);
    }

    // ================= Agent 审查 → 下达执行 =================
    if (url.pathname === '/api/ops/agent/execute' && request.method === 'POST') {
      const b = await body(request);
      const acc = await resolveAccess(request, env);
      const task = await env.DB.prepare(`SELECT * FROM agent_tasks WHERE id=?`).bind(String(b?.task_id || '')).first<any>();
      if (!task) return json({ error: '任务不存在' }, 404, origin);
      if (String(task.status) !== 'approved') return json({ error: '任务必须先由 owner 批准（approved）', status: task.status }, 409, origin);
      const execution = await executeAgentAction(env, task, acc!);
      await audit(env, acc!, 'EXECUTE', url.pathname, `${execution.action}:${task.id}`);
      return json({ ok: true, execution, policy: '执行结果已落库并写入审计日志' }, 200, origin);
    }
    if (url.pathname === '/api/ops/agent/runs' && request.method === 'GET') {
      const { results } = await env.DB.prepare(`SELECT * FROM agent_runs ORDER BY created_at DESC LIMIT 100`).all<any>();
      return json({ ok: true, runs: results }, 200, origin);
    }

    // ================= 自动化 Agent 通道（agent / owner） =================
    if (url.pathname === '/api/agent/status' && request.method === 'GET') {
      const acc = await resolveAccess(request, env);
      const a: any = await analyticsData(env, 30);
      return json({ ok: true, service: 'xyong-agent-channel', role: acc?.role, policy: 'Level 0 读 / Level 1 草案 / Level 2 审批后执行 / Level 3 永不自动', snapshot: a.overview, open_tasks: a.agent, data_source: 'D1 real data' }, 200, origin);
    }
    if (url.pathname === '/api/agent/propose' && request.method === 'POST') {
      const b = await body(request);
      if (!b?.title || !b?.recommendation) return json({ error: 'title / recommendation required' }, 400, origin);
      const id = await createAgentTask(env, String(b?.agent_name || 'External Agent'), String(b?.task_type || 'custom'), ['low', 'normal', 'high'].includes(String(b?.priority)) ? String(b.priority) : 'normal', String(b.title).slice(0, 200), String(b.recommendation).slice(0, 1000), b?.payload || {});
      return json({ ok: true, task_id: id, status: 'open', requires_approval: true, note: '仅提案，等待 owner 在中台批准后执行' }, 201, origin);
    }

    if (url.pathname === '/api/ops/diagnostics' && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'Unauthorized' }, 401, origin);
      try {
        const tableResult = await env.DB.prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
        ).all<{name: string}>();
        const r2Result = await env.ASSETS.list({ limit: 1 });
        return json({
          ok: true, version: '4.5.0', mode: 'read_only', checked_at: new Date().toISOString(),
          role: (await resolveAccess(request, env))?.role,
          access: await opsPlatformProof(env),
          d1: { connected: true, database: 'xyong-db', table_count: tableResult.results.length, tables: tableResult.results.map(row => row.name) },
          r2: { connected: true, bucket: 'xyong-media', has_objects: r2Result.objects.length > 0, listing_truncated: r2Result.truncated }
        }, 200, origin);
      } catch (error) {
        return json({ ok: false, mode: 'read_only', error: error instanceof Error ? error.message : 'Infrastructure check failed' }, 500, origin);
      }
    }

    return json({error:'Not found'},404,origin);
  }
};
