# XYONG 云南精品园 · 生产部署与验收

当前线上版本：Worker API `3.0.0`，D1 `xyong-db` 36 张表，R2 `xyong-media` 已有对象，邮件通道已配置。本文档描述**GitHub ↔ Cloudflare 一体化持续部署**链路与上线验收清单。

## 0. 已查明的部署环境（2026-12-19，公开只读核实）

| 项 | 值 |
| --- | --- |
| Cloudflare Account ID | `cba0be12be9492d7629b5089301442db` |
| 前端 Pages 项目 | `xyong-store`，自定义域 `xyong.ccwu.cc`，**Git 集成** |
| 中台 Pages 项目 | `xyong-ops`，自定义域 `ops.xyong.ccwu.cc`，Direct Upload（推断） |
| Worker 服务 | `xyong-commerce-api`，自定义域 `apixyong.ccwu.cc`，**Workers Builds Git 集成** |
| 工作流 | `.github/workflows/deploy-cloudflare.yml` 仅做构建校验 + API 冒烟，**不部署** |

证据：GitHub 公开 check-runs 中 `Cloudflare Pages | success | app=cloudflare-workers-and-pages`（详情 `/pages/view/xyong-store/...`）与 `Workers Builds: xyong-commerce-api | success`；`xyong-store.pages.dev` 与正式域名内容一致。详见 [上线测验报告第八节](shared/LAUNCH_QA.md)。

### A. 一次性打通：只需把代码提交到 main

Cloudflare Git 集成已经负责构建与发布，**不需要 Cloudflare API Token，也不需要 Actions Secrets，不需要直传，不会改变 Pages 部署源或域名绑定**。GitHub 免费版 + Cloudflare 免费版即可完成全部流程。

WorkBuddy 的 GitHub 连接器是**只读集成**（写入恒返回 `403 Resource not accessible by integration`；安装配置页改不了 Contents 权限级别，因为由 App 注册方设定）。因此助手无法直接推送，用以下任一免费方式提交：

1. **零凭据（推荐）**：GitHub 网页 → `xynong/brand-yunnan` → Add file → Upload files，把交付包按目录结构提交到 `main`；
2. 给助手一个仅对该仓库有 `Contents: Read and write` 的 fine-grained PAT，用本机 PortableGit 一次性推送（token 不落盘，推完即删）。

### B. Pages 项目构建设置（供核对，勿改动）

| 项目 | Root directory | Build command | Build output | 环境变量 | Custom domain |
| --- | --- | --- | --- | --- | --- |
| `xyong-store` | `apps/storefront` | `npm run build` | `dist` | `VITE_API_BASE_URL=https://apixyong.ccwu.cc` | `xyong.ccwu.cc` |
| `xyong-ops` | `apps/ops` | `npm run build` | `dist` | `VITE_API_BASE_URL=https://apixyong.ccwu.cc` | `ops.xyong.ccwu.cc` |

**不要**对 `xyong-store` 使用 `wrangler pages deploy` 直传（会改变部署源）；草稿中曾出现的 `xyong-storefront` 项目名不存在，切勿使用。

### C. Worker

Worker custom domain 固定为 `apixyong.ccwu.cc`；`worker/wrangler.toml` 已声明 D1 / R2 / send_email / Cron 绑定。`ADMIN_TOKEN` 只通过 `npx wrangler secret put ADMIN_TOKEN` 设置，不进仓库。Worker 随 Git 集成的 Workers Builds 自动部署。

## 1. 每次更新的自动链路

```
提交到 main
  → Cloudflare Pages Git 集成：构建 xyong-store（含 apps/storefront/dist），发布到 xyong.ccwu.cc
  → Cloudflare Workers Builds Git 集成：构建并发布 xyong-commerce-api 到 apixyong.ccwu.cc
  → GitHub Actions deploy-cloudflare.yml（免费额度）：
       两个前端构建校验（含 dist 目录结构断言）
       curl 冒烟测试 /api/health 与 /api/store/products
```

## 2. 首次初始化 / 灾难恢复命令

```bash
npx wrangler whoami
npx wrangler d1 info xyong-db
npx wrangler d1 migrations apply xyong-db --remote
npx wrangler d1 execute xyong-db --remote --command="SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
npx wrangler r2 bucket list
cd worker && npx wrangler deploy
```

**不要**对生产库执行 `DROP TABLE` 类命令。

## 3. 上线验收清单

1. `https://xyong.ccwu.cc` 展示新版双语首页，语言切换正常，四品卡片与商城链接可达。
2. `/coffee.html`、`/tea.html`、`/truffle.html`、`/oil.html` 内容与品类一致，无错贴卡片。
3. `/robots.txt` 返回纯文本、`/sitemap.xml` 返回 XML（不再是首页软 404）。
4. `/console.html`、`/ops.html` 可打开，`/ops.html` 实时显示 API / D1 / R2 状态。
5. `/shop/` 商城加载；浏览器开发者工具中 API 请求指向 `https://apixyong.ccwu.cc`，无 CORS / 404 / 5xx。
6. `curl -fsS https://apixyong.ccwu.cc/api/health` 返回 `ok:true`；`/api/store/products` 返回 JSON `products` 数组。
7. Ops 经 Cloudflare Access 登录后，用 Worker Token 进入，dashboard 与 Growth Center 数据可加载。
8. 订阅与询单表单写入 `leads`；检查 `xyong@xyong.ccwu.cc` 通知邮件。
9. Worker Dashboard 中 Cron、D1/R2 bindings 健康。
10. 支付链路正式营业前完成：托管支付会话、webhook 验签、库存联动、端到端测试。

详见 [上线测验报告](shared/LAUNCH_QA.md)。

## 4. 安全边界

- `ADMIN_TOKEN` 仅存 Worker Secret / D1 `settings`；轮换后立即更新中台登录。
- 中台域名启用 Cloudflare Access，只允许创始人身份。
- `/api/ops/diagnostics` 目前为只读公开，会暴露表清单；建议在 Worker 路由加 `authorized()` 或由 Access 保护。
- 前端不硬编码真实商业数据；商品与库存只从 API 读取。
