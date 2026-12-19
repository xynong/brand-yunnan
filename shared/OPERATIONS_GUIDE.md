# 四品上架与运营履约手册（v3.1.0）

> 目标：只卖四大产品线 — 云南精品咖啡、云南古树茶、云南黑松露、云南植物精油。
> 文山三七、野生天麻已下线；商城品类、后端分类与中台下拉统一为四品。

## 一、首发四支商品（Worker 自举写入 D1，幂等）

| SKU | 品类 | 商品 | 产地/海拔 | 规格 | 售价 | 首发库存 | 封面 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `COF-NUJ-001` | coffee | 木澪咖啡 · 怒江日晒 | 怒江峡谷 / 1,500 m | 250g 袋 | US$28.00 | 60 | `/assets/product-coffee.jpg` |
| `TEA-LC-001` | tea | 哈尼古树茶 · 绿春 | 绿春 / 1,900 m | 100g 罐 | US$39.00 | 40 | `/assets/product-tea.jpg` |
| `TRU-001-100g` | truffle | 丽江黑松露 · 鲜品 | 丽江 / 1,800 m | 100g 袋 | US$89.00 | 25 | `/assets/product-truffle.jpg` |
| `SKU-1793888955283` | essential-oil | 清风植物精油 · 30ml | 昆明 / 1,900 m | 30ml 瓶 | US$32.00 | 50 | `/assets/product-oil.jpg` |

自举逻辑在 `worker/src/index.ts` 的 `ensureCatalog()`：Worker 部署后首个请求执行，用
`INSERT OR IGNORE` 补四品分类与四支商品及库存，把非四品分类 `active=0`、非四品在售商品
`status='offline'`。**不会覆盖中台后续改价、库存与新增商品**。前端 `englishContent` 已为这四个
SKU 备好英文文案，英文界面不会出现半中半英。

## 二、中台：地址与登录

- 地址：https://ops.xyong.ccwu.cc （Pages 项目 `xyong-ops`）
- 登录：输入运营访问码（`ADMIN_TOKEN`；D1 `settings.admin_token` 优先），以 `Bearer` 传给 API
- 登录后「密钥」页可查看/更换访问码；更换后立即生效，请妥善保管
- 12 个模块：概览、商品、订单/发货、支付、客户、线索/订阅、优惠券、邮箱/表单、产品采集、实地采集、AI 工作区、密钥

## 三、商品上架（三种方式）

1. **中台「商品」页**：＋新增商品 → 填 SKU / 名称 / 分类（四品下拉）/ 美元售价 / 可售库存 / 状态 `published` → 保存后商城立即生效；改价与库存同理，`PATCH /api/ops/products/:id`。
2. **「产品采集」**：粘贴供应商商品页链接 → 生成草稿商品（图片入 R2）→ 回「商品」页核价上架。
3. **「实地采集」**：手机打开 `https://apixyong.ccwu.cc/field` 输入访问码，产地拍照/传检测报告 → 中台审核 → 一键转商品草稿。

后端接口：`GET/POST /api/ops/products`、`PATCH /api/ops/products/:id`、`POST /api/ops/inventory/adjust`、
`POST /api/ops/import`、`GET /api/store/products`（公开，只返回 `published` 且分类 `active=1`）。

## 四、支付链路（免费、可立即运营）

当前是**人工确认收款**，不需要支付网关商户号，跨境独立站常用：

```
商城下单 POST /api/checkout
  → 建订单(pending) + 订单项 + 锁库存(reserved) + 客户建档
  → payments 表落一条 bank_transfer / pending 记录
  → 客户收到「订单已确认」邮件（含付款方式、汇款备注要求）
  → 客户银行转账 / PayPal 付款，回复邮件索取收款信息
  → 中台「支付」页点「确认收款」 → PATCH /api/ops/payments/:id {status:'paid'}
  → 订单进入待发货
```

后续要接 Stripe / PayPal 在线收款时：在 `performCheckout` 里把 `payment_provider` 换成对应网关，
用 webhook 调 `PATCH /api/ops/payments/:id` 即可，订单与库存联动逻辑无需改动。

## 五、物流配送

```
中台「订单 / 发货」页
  → 填物流商(carrier)与运单号(tracking_number)
  → 状态改为 shipped → PATCH /api/ops/orders/:id
  → shipments 表写入/更新，shipped_at 落库
  → 自动发「您的订单已发货」邮件（含承运商与运单号）
  → 状态 completed 时 shipments 置 delivered
```

后端已有 `shipments` 表、发货邮件模板与库存联动；`/api/ops/orders` 返回 carrier / tracking_number /
shipment_status。运费与关税目前不自动计算，跨境报价可在中台订单备注与邮件中人工沟通。

## 六、后端能力清单（Worker `xyong-commerce-api`）

公开：health、store/products、cart(GET/POST/DELETE)、checkout、coupons/validate、subscribe、contact、
acquisition/event、leads、field/ping、field/reports、field 采集页、media 网关。
运营（Bearer 鉴权）：dashboard、orders、payments、customers、leads、coupons、reviews、products、
inventory/adjust、import、growth、agent、assets、mail、smtp、field/reports、diagnostics、token。
存储：D1 `xyong-db`（36 表）、R2 `xyong-media`、send_email 绑定、每日 02:00 UTC 增长 Agent Cron。

## 七、本版修复

- 删掉文山三七、野生天麻：商城四品筛选、D1 分类下线、非四品商品 offline。
- 四支首发商品与库存自举，解决 `/api/store/products` 空数组与商城空白。
- 修 `/api/ops/diagnostics` 鉴权漏 `await` 导致未授权可列全部表名的漏洞。
- 支付文案由「在线支付即将开通」改为可执行的银行转账/PayPal + 人工确认收款闭环。
- health 版本提升到 `3.1.0`，便于确认 Workers Builds 自动部署生效。
