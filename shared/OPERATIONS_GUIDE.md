# 四品上架与运营履约手册（v3.1.0）

> 目标：只卖四大产品线 — 云南精品咖啡、云南古树茶、云南黑松露、云南植物精油。
> 文山三七、野生天麻已下线；商城品类、后端分类与中台下拉统一为四品。

## 〇、产品数据驱动：占位 → 你的真实数据

**数据链路已经跑通**：商品数据 → D1 → `GET /api/store/products` → 商城 `/shop/` 渲染 → 加购 → 结账 → 库存联动。
前端不含任何写死的商品，品类、名称、价格、库存、图片全部由 D1 数据驱动。

**当前 4 行是占位**（`db/product-catalog.csv`，工作区副本 `产品数据.csv`）：

| 数据 | 状态 |
| --- | --- |
| 品类、产品名称、咖啡的产地/规格/杯测/含水率/认证编号/风味 | 来自资料库「产品采购数据」**真实表** |
| 古树茶 / 黑松露 / 植物精油的产地、等级、规格、检测报告 | 采购表里标注「待补充」，按原样占位 |
| **售价、成本、库存** | **占位数值**（28/39/89/32 USD 与 60/40/25/50），等你补真实数据 |

CSV 的 `data_status` 列标记占位：`placeholder_price`（仅价格占位）或 `placeholder`（整体占位）；
补完真实数据后改成 `real`。中台可通过 `selling_points` 里的 `PLACEHOLDER_*` 标记识别占位商品。

**你补充真实数据的两种方式（都不需要重新构建网站）**：

1. **CSV 批量同步（推荐）**：编辑 `产品数据.csv`（或仓库 `db/product-catalog.csv`）→ 把中台访问码写入 `~/.xyong_admin`
   （或设环境变量 `XYONG_ADMIN_TOKEN`）→ 运行
   `python scripts/sync-catalog.py --dry-run` 预检，再 `python scripts/sync-catalog.py` 同步。
   脚本按 `sku` 调用 `POST /api/ops/products`（`ON CONFLICT(sku) DO UPDATE`），**占位 SKU 会被真实数据覆盖**，
   新 SKU 会新增；同步完刷新 `/shop/` 即生效。CSV 字段见文件表头，与中台「新增商品」表单一一对应。
2. **中台「商品」页**：直接改价、改库存、改描述、上下架，保存后即时生效。

**安全边界**：Worker 的 `ensureCatalog()` 用 `INSERT OR IGNORE`，只在商品不存在时补占位；
你已经录入的真实数据（同 SKU 或新 SKU）在后续任何部署中都不会被覆盖。
新增 SKU 时，若需要英文界面显示纯英文，请在 `apps/storefront/src/main.tsx` 的 `englishContent` 加一行英文对照，
否则英文界面回退中文（不会半中半英）。

## 一、首发四支商品（Worker 自举写入 D1，幂等）

| SKU | 品类 | 商品 | 产地/规格（真实采购数据） | 占位售价 | 占位库存 | 封面 |
| --- | --- | --- | --- | --- | --- | --- |
| `COF-NUJ-001` | coffee | 云南精品咖啡 · 铁皮卡水洗 | 怒江州泸水市云蔓庄园 1,500m；铁皮卡/水洗/浅烘/杯测 89/含水率 11.5%/18 目/瑕疵率 3%/30kg 麻袋；有机转换认证 375OP2501270 | US$28.00 | 60 | `/assets/product-coffee.jpg` |
| `TEA-LC-001` | tea | 云南古树茶 | 产地、等级、规格待补充 | US$39.00 | 40 | `/assets/product-tea.jpg` |
| `TRU-001-100g` | truffle | 云南黑松露 | 等级、产地、采收季、规格待补充 | US$89.00 | 25 | `/assets/product-truffle.jpg` |
| `SKU-1793888955283` | essential-oil | 云南植物精油 | 植物来源、提取方式、成分、规格待补充 | US$32.00 | 50 | `/assets/product-oil.jpg` |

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
