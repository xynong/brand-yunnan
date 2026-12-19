# XYONG BRAND · 云南精品园

面向全球市场的云南特色产品跨境电商独立站，以及与之配套的运营中台、后端服务与运营指挥体系。

## 生产域名

| 服务 | 域名 | 说明 |
| --- | --- | --- |
| 品牌前端 + 在线商城 | `https://xyong.ccwu.cc` | 双语品牌首页、四个品类页、系统架构页、运营指挥台；商城在 `/shop/` |
| 运营中台 | `https://ops.xyong.ccwu.cc` | 商品、库存、订单、支付、客户、增长与实地采集审核 |
| Worker API | `https://apixyong.ccwu.cc` | 统一 API 主机名，**不要**使用旧的 `api.xyong.ccwu.cc` |
| 手机端实地采集 | `https://apixyong.ccwu.cc/field/` | 现场录入品类参数、照片与合规文件 |

## 产品线（与资料库 OPC 体系一致）

云南精品咖啡、云南古树茶、云南黑松露、云南植物精油／气味地图，共四条产品线。

## 系统结构

```
GitHub xynong/brand-yunnan (main)
  ├── apps/storefront        Vite/React 商城 + homepage/ 静态品牌站
  │     └── scripts/postbuild.mjs   商城入口 -> /shop/；品牌页与 SEO 文件 -> /
  ├── apps/ops               Vite/React 运营中台
  ├── worker                 Cloudflare Worker (TypeScript) + D1 迁移
  ├── db                     产品导入模板与 schema
  ├── shared                 架构、Agent 策略、上线测验与运营手册
  └── .github/workflows      GitHub ↔ Cloudflare 持续部署
```

后端为 Cloudflare Worker + D1 `xyong-db`（36 张业务表）+ R2 `xyong-media`，邮件通知走 Zoho SMTP 并由 Cloudflare `send_email` 兜底；每日 `0 2 * * *` Cron 运行增长 Agent，生成内部建议任务。

## 当前能力

- 中英双语品牌站、四品品类页、系统架构页与 OPC 运营指挥台
- 商城商品列表、购物车、UTM 归因、优惠券校验、订阅与询单
- 中台总览、商品/库存/订单/支付/客户/线索/评价、增长中心、实地采集审核
- 实地采集手机页、批次与合规文件归集、邮件通知与发货通知
- GitHub push → Pages 自动构建 + Actions 部署 Worker

## 尚未开通的交易能力

购物车结账目前只显示提示，**不会创建订单或收款**。正式营业前需接入支付服务商托管会话、服务端 webhook 验签、可信订单/支付更新、库存预留与扣减，并完成端到端验收。商品目录与合规文件也需按 `shared/LAUNCH_QA.md` 补齐后再开放销售。

## 安全原则

1. 浏览器不直接访问 D1/R2；媒体经 Worker `/media/*` 网关。
2. 中台使用 Cloudflare Access 与 Worker `ADMIN_TOKEN` 双重保护。
3. `ADMIN_TOKEN` 仅存 Worker Secret 或 D1 `settings`，绝不进入 `VITE_*` 变量或前端包。
4. 只在支付服务商 webhook 验签后确认付款。
5. Agent 只提供建议；对外发布、支出、定价与客户承诺必须人工批准。
6. `/api/ops/diagnostics` 暴露基础设施信息，建议纳入 Cloudflare Access 或加鉴权。

## 文档

- [生产部署与验收](DEPLOYMENT.md)
- [上线测验报告](shared/LAUNCH_QA.md)
- [一体运营手册](shared/OPS_RUNBOOK.md)
- [系统架构与接口契约（线上）](https://xyong.ccwu.cc/console.html)
- [OPC 运营指挥台（线上）](https://xyong.ccwu.cc/ops.html)
