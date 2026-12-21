# 云南精品采购数据平台（v4.7.0）

原名：**云南特色产品 · 采购工作台**。本轮统一改名为「云南精品采购数据平台」，并完成前端 / 中台 / 后端全链路打通与配置。

## 入口

| 层 | 入口 | 说明 |
| --- | --- | --- |
| 前端 | https://xyong.ccwu.cc/procurement | 公开只读视图，四品严格顺序 + 实拍照片 + 采购单 |
| 中台 | https://xyong.ccwu.cc/ops-console →「云南精品采购数据平台」 | 登录后可查看成本、库存、照片凭证，并上传采购数据 / 照片 |
| 后端 | `GET /api/store/procurement`（公开只读）<br>`GET /api/ops/procurement`（鉴权，含成本）<br>`POST /api/ops/procurement/upload`（owner 写）<br>`GET /api/ops/procurement/template`（字段模板）<br>`POST /api/ops/photos/upload`（owner 实拍照片） | D1 `procurement_orders` / `product_images` / `inventory_events` / `inventory` |

## 严格四品顺序

云南精品咖啡 `COF-NUJ-001` → 云南古树茶 `TEA-LC-001` → 云南黑松露 `TRU-001-100g` → 云南植物精油 `SKU-1793888955283`

## 数据口径

- 采购单为打通链路用的**模拟采购数据**，明确标注，不冒称真实进货。
- 实拍照片为**资料库与 D 盘原图**，经 `POST /api/ops/photos/upload` 进入 R2 + D1 `product_images`，清单 `GET /api/photos/manifest`。
- 产地等未由所有者提供的字段一律显示「待补充」，不编造。
- 公开接口不暴露单位成本、客户 PII 与访问码；成本仅登录后在中台可见。

## 权限与配置

统一权限网关 `opsGate`：`GET` viewer 可读，所有写操作与审批仅 owner，agent 只能提案；全部写操作记 `audit_log`。CORS 仅放行商城与中台来源。登录密码存 D1 `settings.admin_token`，`/setup-password` 可自助设置，分级访问码 `owner / agent / viewer` 仍有效。

## 打通链路

资料库 / D 盘实拍原图 → `POST /api/ops/photos/upload` → R2 + D1 `product_images` → `GET /api/store/procurement` → 前端平台页 / 中台 / 品类页 / 商城 / 运营看板。
