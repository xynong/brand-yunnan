# 四品上架与运营履约手册（v4.5.0 · 目录 / 采购 / 资料库三通道 + 实时运营看板 + 凭据自助管理）

> 目标：只卖四大产品线 — 云南精品咖啡、云南古树茶、云南黑松露、云南植物精油。
> 文山三七、野生天麻已下线；商城品类、后端分类与中台下拉统一为四品。

## 〇之四、实时运营看板（v4.3.0）

`https://xyong.ccwu.cc/operations` 为公开只读运营看板，数据源 `GET /api/store/operations`（D1 真实业务表聚合，不含客户 PII / 成本 / 访问码）。
展示 GMV、订单、客单价、支付成功率、履约时效、四品严格顺序的真实数据、品类销售、库存、最近订单（脱敏）、物流/客服/Agent/采购凭证与资料库接入凭证。
完整运营操作入口为 `https://xyong.ccwu.cc/ops-console`（登录密码或 owner / agent / viewer 三级访问码）。咖啡 + 精油全流程实测见 `LAUNCH_QA.md` 第十五节。

## 〇之五、控制台登录与密码（v4.4.0）

**问题**：v4.0.0 起控制台登录页只提示 32 位随机分级访问码，且一次性引导接口 `/api/ops/access/bootstrap` 已消费（返回 410），站点所有者手上没有可用凭据、也无法登录 Cloudflare D1 查表，因而无法登录。后端鉴权其实一直支持「管理密码」（`settings.admin_token`，owner 权限），但没有交付给使用者，也没有自助找回入口。

**修复**：

1. 通过 owner 访问码调用 `POST /api/ops/token` 写入登录密码（只存 D1 `settings`，不进仓库、不进网页源码）；初始密码仅保存在本地交付文件《中台访问码与运营配置说明》，不提交 GitHub。
2. `/ops-console` 登录页改为「登录密码 / 访问码」双入口，默认用密码；401 时给出明确提示，不再要求去 Cloudflare D1 查 `access_keys`。
3. 控制台「权限与审计 → 登录密码」提供「更换」与「查看当前密码」（owner 专属，走 `/api/ops/token`），忘记密码无需访问 D1。
4. 新旧两个控制台入口（`xyong.ccwu.cc/ops-console` 与 `ops.xyong.ccwu.cc`）使用同一个密码，均由 `resolveAccess()` 的 legacy 路径解析为 owner；分级访问码优先级更高，owner / agent / viewer 权限矩阵不变。
5. 更换密码、新增/停用密钥等写操作仍写入 `audit_log`，`opsGate` 分级规则不变。

**登录链路**：浏览器输入密码 → `GET /api/ops/diagnostics` 带 `Authorization: Bearer <密码>` → `opsGate` → `resolveAccess()` 命中 `settings.admin_token` → `role=owner` → 前端保存到 localStorage 并加载真实运营数据。密码错误返回 401；agent / viewer 访问码仍按 `ROLE_RANK` 限制写操作。

## 〇之六、凭据全景审计与自行设置密码（v4.5.0）

**审计范围**：D1 `xyong-db`（42 张表，重点 `access_keys` / `settings` / `admin_users` / `audit_log`）、R2 `xyong-media`、Worker 绑定与 Secret、公开仓库 `xynong/brand-yunnan`、全部需要凭据的入口。可通过 `GET /api/ops/access/audit`（owner 只读脱敏）复核。

| 发现 | 结论 / 处理 |
| --- | --- |
| GitHub 仓库为 **public**，而 `BOOTSTRAP_SECRET` 硬编码在 Worker 源码 | 引导接口虽已消费（410），仍删除硬编码常量并把 `/api/ops/access/bootstrap` 改为永久 410，不再接受任何 key |
| `/api/field/ping` 前端把 token 放 body，服务端只认 `Authorization`，实地采集页永远登不进 | 后端兼容 body token + 前端改用 `Authorization` 头；提示文案改为「登录密码 / 访问码」 |
| `access_keys` 3 把密钥（owner / agent / viewer）均有效，无过期 | 属设计内；owner 可在「权限与审计」停用或新增，所有写操作记 `audit_log` |
| `settings` 中还有 `smtp_pass` 等非登录类凭据键；`admin_users` 表存在但 Worker 未使用 | 审计接口把凭据键单列（不返回值），`admin_users` 只返回行数与列名；均不构成登录入口 |
| Worker 部署密钥 `env.ADMIN_TOKEN` 仍配置，且旧逻辑在 D1 值缺失时回退到它，构成隐藏后门 | `resolveAccess()` 只认 D1 `settings.admin_token`，部署密钥彻底停用；审计接口标注 `worker_secret_used_for_login: false` |
| R2 `xyong-media` 无 r2.dev 公开直链，媒体经 Worker `/media/*` 代理 | 无访问码泄露；照片清单走站内静态资源 |
| 公开页面 `console.html` 与文档仍写「Cloudflare Access + ADMIN_TOKEN 双保护」「36 张表」 | 改为登录密码 + 分级访问码 + `opsGate`，并修正为 42 张表 |
| 残留文件 `worker/src/（11.7）.ts` 含另一套 `OPS_TOKEN`/`ADMIN_TOKEN` 鉴权 | 删除（不参与构建，避免误导） |
| `~/.xyong_admin` 不存在，`sync-catalog.py --push` 需 `XYONG_ADMIN_TOKEN` | 改密码后须同步该环境变量 / 文件，向导页已提示 |

**自行设置密码向导** `https://xyong.ccwu.cc/setup-password`（noindex，页面不含任何凭据）：

1. 填「当前凭据」= 现有登录密码或 owner 访问码，仅用于本次请求头授权。
2. 输入自己想要的「新登录密码」并确认一次（≥8 位）。
3. 点「设置并立即生效」→ `POST /api/ops/token` 以当前凭据作 Bearer → 新密码写入 D1 `settings.admin_token`，旧密码立即失效。
4. 页面把新密码写入同源 localStorage `xyong_console_key`，打开 `/ops-console` 即自动登录。
5. 向导页「查看凭据状态」调用 `/api/ops/access/audit` 展示脱敏的密钥、settings 键名、引导/R2 状态、各入口鉴权方式。

## 〇、产品数据驱动：唯一数据源 `db/product-catalog.csv`

**全链路已跑通**：CSV → `--generate` 生成代码数据源 → push main → Cloudflare 自动部署
→ Worker `ensureCatalog()` 按 REV 受控 upsert 到 D1 → `/api/store/products` 富化中英文案与图集
→ 商城 `/shop/` 渲染 → 加购 → 结账 → 库存联动 → 中台订单/支付/发货。前端不含写死商品。

**当前 4 行中有 2 行已用真实数据**（工作区副本 `产品数据.csv` 与仓库 CSV 内容一致）：

| SKU | 数据状态 | 真实内容 |
| --- | --- | --- |
| `COF-NUJ-001` | `real_sourcing` | 资料库「产品采购数据」真实表：云蔓庄园 1,500m、铁皮卡/水洗/浅烘、杯测 89、含水率 11.5%、18 目、瑕疵率 3%、30kg 麻袋、有机转换认证 375OP2501270、风味坚果/桂圆/蜂蜜/柠檬 |
| `TRU-001-100g` | `real_creative` | 资料库黑松露「广告设计 + 实拍照片」：自然生长、严选品质、产地溯源、美食灵感；4 张实拍图集 |
| `TEA-LC-001`、`SKU-1793888955283` | `placeholder_sourcing` | 广告文案 + 实拍照片可用；采购明细已入后端 D1，产地/供应商/单价等待补 |

售价/成本/库存仍为占位值（28/39/89/32 USD），等你按采购单据补真实数值；`data_status` 列标明每行状态。

**CSV 19 列**：`sku,name,name_en,category,origin,origin_en,altitude,unit,weight,price_usd,cost_usd,on_hand,status,description,description_en,selling_points,cover_url,gallery,data_status`
`gallery` 用 `|` 分隔多个图片 URL，第一张为主图缩略图；10 张图片均已验证 200 可用。

**补充真实数据的标准动作（免费、零凭据、不需要访问码）**：

```bash
# 1) 编辑 产品数据.csv（或仓库 db/product-catalog.csv），改真实值、加 gallery 图片
# 2) 校验并生成两份代码数据源
python scripts/sync-catalog.py --check
python scripts/sync-catalog.py --generate
# 3) 提交推送，Cloudflare 自动部署
git add -A && git commit -m "data: 更新产品真实数据" && git push origin main
```

生成物：`worker/src/catalog.generated.ts`（Worker 目录 + REV）与
`apps/storefront/src/catalog.generated.json`（英文文案 + 图集），**两份都自动生成，勿手改**。
每行按内容算 10 位 REV 哈希写入 `selling_points`；Worker 只在 REV 变化时覆盖该 SKU 的字段，
你在中台手工改的价、库存、描述不会被部署抹掉；库存只在首次插入时补齐，之后由订单与中台维护。

**另有两条即时通道**（不需要重新构建网站）：
- 中台「商品」页直接改价/库存/描述/上下架，保存即时生效；新增 SKU 的英文文案可用 CSV 的 `name_en`/`description_en` 列补齐。
- 有访问码时 `python scripts/sync-catalog.py`（需 `~/.xyong_admin` 或 `XYONG_ADMIN_TOKEN`），按 SKU 调 `POST /api/ops/products` 即时同步。

## 〇之三、资料库驱动：唯一运营资料源为 WorkBuddy「我的资料」

资料库是运营中枢，不是参考附件：87 节点、8 大业务模块、21 篇文档（12,094 字）、7 个 Agent 角色与 Prompt、
5 份 SOP、7 份模板台账、20 个 drive 素材节点、两张数据表（产品采购数据 4 条、合规文件 8 条）。

**通道**：`.workbuddy/fetch_space.py`（list-nodes + doc.read-document + db_query 只读快照）
→ `scripts/sync-space.py --check / --generate` → `worker/src/space.generated.ts`、
`apps/storefront/homepage/space.generated.json`、`shared/space.generated.json` → push → Git 集成部署
→ `/api/store/space`（公开）、`/api/ops/space`（权限网关）、品类页 `space-sync.js`、中台「资料库 / 运营配置」。

**落地**：`/api/store/products` 富化 `sourcing` / `compliance` / `space_assets`；四品类页新增
「产地 · 规格 · 认证（来自我的资料库）」区块；中台可查看全部模块、文档、Agent 角色、SOP 与模板并链接回原文。
咖啡产地、规格、认证等真实值来自资料库；其余三品资料库本身待补，接口保持空值，不编造。

**更新动作**（资料库改资料后，免费、零凭据、不动 Pages 项目配置）：

```bash
python .workbuddy/fetch_space.py              # 重新拉取整棵树与文档正文
python scripts/sync-space.py --check
python scripts/sync-space.py --generate
python scripts/sync-catalog.py --check       # 目录顺序仍须为 coffee → tea → truffle → essential-oil
# 提交推送，页面 / 中台 / 后端随 Git 集成自动更新
```

`space.generated.*` 均为自动生成，勿手改；`scripts/sync-space.py --check` 会比对生成物与资料库快照是否一致。

## 〇之二、采购明细驱动：唯一数据源 `db/procurement.csv`

**网站后端的产品购进与库存存在数据，已不再是静态占位**：采购明细与资料库「云南特色产品 · 采购工作台」
的产品采购数据表同字段、同口径，形成第二条 CSV 数据链。

```text
db/procurement.csv（20 列，采购平台 11 字段 + 后端扩展字段）
  → python scripts/sync-procurement.py --check / --generate
  → worker/src/procurement.generated.ts（4 张采购单 / 10 张实拍照片 / 175 入库单位）
  → push main → Cloudflare 自动部署
  → Worker ensureProcurement() 幂等自举：
       procurement_orders  采购单 / 购进记录（完整字段统一落在 notes JSON，兼容新旧 D1 schema）
       inventory_events    purchase_receipt 入库事件（按采购单号幂等，不重复入库）
       inventory.on_hand   库存存在数据以真实采购数量为准
       product_images      一体化实拍照片写入 D1 商品图集
  → 中台「采购入库」页 /api/ops/procurement 与 health.procurement 凭证可查
```

采购平台字段：`产品名称 / 产品类别 / 产地 / 规格要点 / 采购状态 / 供应商 / 采购单价(¥) /
起订量 / 认证情况 / 备注 / 实拍照片`；后端扩展：`采购单号 / SKU / 入库数量 / 入库单位 /
入库日期 / 批次号 / 成本USD / 售价USD / 数据状态`。
`实拍照片` 与目录 CSV 的 `gallery` 由 `--check` 强制校验一致，避免两套数据打架。

**古树茶与精油的采购明细已补上**：两品各有采购单号（`PO-20261219-TEA`、`PO-20261219-OIL`）、
批次、入库数量、真实站点实拍照片与数据状态；产地、供应商、单价、认证等商务字段不编造，
留空并列入 `待补数据清单与字段统一说明.md` / `产品产地采集数据_填写清单.csv`，填完按同一条链同步即可。

**补真实产地采集数据的标准动作**：编辑 `产品产地采集数据_填写清单.csv` → 合并进 `db/procurement.csv`
（列完全一致）→ `python scripts/sync-procurement.py --generate` → push main → D1 采购单按 REV 受控更新。
也可用手机端 `/field` 实地采集页拍照并传检测报告，字段口径相同。

## 一、首发四支商品（CSV → D1 自动上架）

| SKU | 品类 | 商品 | 售价 | 首发库存 | 图集 | 数据状态 |
| --- | --- | --- | --- | --- | --- | --- |
| `COF-NUJ-001` | coffee | 云南精品咖啡 · 铁皮卡水洗 | US$28.00 | 60 | 2 张 | 真实采购数据 |
| `TEA-LC-001` | tea | 云南古树茶 | US$39.00 | 40 | 2 张 | 占位（照片可用） |
| `TRU-001-100g` | truffle | 云南黑松露 | US$89.00 | 25 | 4 张 | 真实广告素材 + 实拍 |
| `SKU-1793888955283` | essential-oil | 云南植物精油 | US$32.00 | 50 | 2 张 | 占位（照片可用） |

自举逻辑在 `worker/src/index.ts` 的 `ensureCatalog()`：Worker 部署后首个请求执行，把非四品分类
`active=0`、非四品在售商品 `status='offline'`，并把图集写入 `product_images`（无该表时静默跳过，
商城仍用 `cover_url` 主图）。`/api/store/products` 由生成的目录补充 `name_en`、`description_en`、
`origin_en`、`gallery`、`data_status`，英文界面不会出现半中半英。

## 二、中台：地址与登录

- 地址：https://xyong.ccwu.cc/ops-console （新控制台）；https://ops.xyong.ccwu.cc （旧中台，Direct Upload 版）
- 登录：输入**登录密码**（D1 `settings.admin_token`）或 owner / agent / viewer 分级访问码，以 `Bearer` 传给 API；两者在 `resolveAccess()` 里统一解析
- 密码由所有者自行设置：https://xyong.ccwu.cc/setup-password ；登录后「权限与审计 → 登录密码」可查看 / 更换
- 凭据状态自查（owner 只读脱敏）：`GET /api/ops/access/audit`
- 13 个模块：概览、商品、采购入库、订单/发货、支付、客户、线索/订阅、优惠券、邮箱/表单、产品采集、实地采集、AI 工作区、密钥

## 三、商品上架（三种方式）

1. **中台「商品」页**：＋新增商品 → 填 SKU / 名称 / 分类（四品下拉）/ 美元售价 / 可售库存 / 状态 `published` → 保存后商城立即生效；改价与库存同理，`PATCH /api/ops/products/:id`。
2. **「产品采集」**：粘贴供应商商品页链接 → 生成草稿商品（图片入 R2）→ 回「商品」页核价上架。
3. **「实地采集」**：手机打开 `https://apixyong.ccwu.cc/field` 输入访问码，产地拍照/传检测报告 → 中台审核 → 一键转商品草稿。

后端接口：`GET/POST /api/ops/products`、`PATCH /api/ops/products/:id`、`POST /api/ops/inventory/adjust`、
`GET /api/ops/procurement`（采购单 / 入库事件 / 库存 / 实拍照片凭证）、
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
inventory/adjust、procurement、import、growth、agent、assets、mail、smtp、field/reports、diagnostics、token。
存储：D1 `xyong-db`（36 表）、R2 `xyong-media`、send_email 绑定、每日 02:00 UTC 增长 Agent Cron。

## 七、本版修复

- 删掉文山三七、野生天麻：商城四品筛选、D1 分类下线、非四品商品 offline。
- 四支首发商品与库存自举，解决 `/api/store/products` 空数组与商城空白。
- 修 `/api/ops/diagnostics` 鉴权漏 `await` 导致未授权可列全部表名的漏洞。
- 支付文案由「在线支付即将开通」改为可执行的银行转账/PayPal + 人工确认收款闭环。
- health 版本提升到 `3.1.0`，便于确认 Workers Builds 自动部署生效。

### v3.2.0 → v3.3.0（数据驱动与两品真实数据）

- 建立 CSV 唯一数据源与 `--generate` 生成通道，去掉 Worker 内写死的 `SEED_PRODUCTS`。
- 咖啡用真实采购数据、黑松露用真实广告素材 + 4 张实拍；另两品保留照片可用占位。
- 引入每行 REV 哈希的受控 upsert：改 CSV 才覆盖，中台手工改动不被部署抹掉。
- 商城新增 `ProductGallery` 实拍图集（主图 + 缩略图点击切换），10 张图片全部验证 200。
- `/api/store/products` 富化中英名称/描述、产地英文、图集、数据状态；health 版本 `3.3.0`。

### v3.4.0（清理验收测试订单）

- 部署后幂等自举删除 8 项验收 / v3.3 全链路验收产生的 `XY-20261219-BBMW`、`XY-20261219-GT3O` 两条测试订单，
  同时删掉关联的订单项、支付、发货、QA 客户/线索/购物车/采集事件，并释放预留库存。
- 只按已知测试订单号 + `qa-%@example.com` + QA 备注匹配，绝不动真实客户订单；
  `/api/health` 增加 `test_orders_remaining` 与 `test_order_cleanup` 公开凭证。

### v3.5.0（采购明细驱动的产品购进与库存存在数据）

- 新建 `db/procurement.csv`（采购平台 11 字段 + 后端扩展字段）与 `scripts/sync-procurement.py` 生成通道。
- Worker `ensureProcurement()` 把采购单、入库事件、库存数量、实拍照片幂等写入 D1；完整字段统一落 `notes` JSON 兼容新旧 schema。
- 古树茶与植物精油补齐采购明细行（采购单号、批次、入库数量、真实照片），商务字段留空待用户按清单填，不编造。
- 中台新增「采购入库」页与 `GET /api/ops/procurement`；health 增加 `procurement` 凭证（采购单数、入库事件、在库数量、照片数）。
- 目录 CSV 两品数据状态由 `placeholder` 升级为 `placeholder_sourcing`，与采购明细口径一致。
