# XYONG 云南精品园 · 一体运营手册

> 目标：把「资料库（事实）— Agent（执行）— 创始人（决策）— 网站（前端/中台/后端）」串成一条可核验的运营链，由 WorkBuddy 协助日常运营与持续更新。

## 一、角色边界

| 角色 | 做什么 | 不能做什么 |
| --- | --- | --- |
| 创始人 | 定目标、批准方案、审核日报、做不可逆决策 | — |
| CEO-Agent | 拆任务、汇总日报、预警、给决策建议 | 不擅自对外发布、支出、定价、承诺客户 |
| 6 个职能 Agent | 读对应模块 → 按 SOP 执行 → 回填模块 | 不越权改其他模块、不执行高风险动作 |
| WorkBuddy（助手） | 巡检站点、修前端/文案/SEO、更新文档、生成报表与代码、协助部署 | 不擅自改价格、不发对外邮件、不动生产数据库结构、不执行不可逆操作 |

## 二、三层与资料的对应

| 层 | 网站入口 | 资料库模块 | 后端 |
| --- | --- | --- | --- |
| 销售前端 | `/`, `/shop/`, 四个品类页 | 产品资料、内容运营、营销推广 | `/api/store/products`, `/api/cart`, `/api/subscribe`, `/api/contact` |
| 运管中台 | `ops.xyong.ccwu.cc`, `/ops.html` | 网站运营管理、OPC 运营中枢 | `/api/ops/dashboard`, `/api/ops/products`, `/api/ops/orders` |
| 风险与履约 | 中台订单/支付页 | 支付监控、物流配送、客户与售后 | `/api/ops/payments`, `/api/ops/orders/:id`, `shipments` |
| 合规与财务 | `/console.html` | 合规与法务、数据与财务 | `lots`, `evidence_assets`, `field_reports`, 报表 |
| 后端服务 | `/console.html#api`, `/ops.html` | 网站程序代码、站点配置 | Worker + D1(36 表) + R2 + Cron |

## 三、日常节奏

**每日**
1. 跑 `curl -fsS https://apixyong.ccwu.cc/api/health` 与 `/api/store/products`，打开 `/ops.html` 看 API / D1 / R2 状态灯。
2. 支付风控 Agent 扫异常交易与对账差异；物流跟单 Agent 扫超时/异常件；红线立即告警给创始人。
3. CEO-Agent 汇总《经营日报》写回「数据与财务/经营日报周报月报」。

**每周**：财务 Agent 出周报（GMV、毛利、退款率、产品线表现、库存周转）；运营 Agent 复跑 SEO 与内容检查（`/robots.txt`、`/sitemap.xml`、页面标题与死链）。

**每月**：合规文件与政策条款检查、税务节点提醒、站点内容全量巡检（对照 `shared/LAUNCH_QA.md` 的站点结构表）。

## 四、更新与部署流程（助手协助）

1. 助手在本地/分支修改前端或文档，先做构建校验与页面自检。
2. 提交到 GitHub `xynong/brand-yunnan` 的 `main`（首次需打通写权限，见 `DEPLOYMENT.md` §0）。
3. Cloudflare Pages Git 集成自动构建 storefront 与 ops；GitHub Actions `deploy-cloudflare.yml` 部署 Worker 并跑冒烟测试。
4. 助手按上线验收清单复跑 10 项，把结果写回运营日志；异常则回滚到上一个 Git 提交（不动生产数据）。
5. 涉及价格、对外文案、客户承诺、支付与库存结构的变更，先出方案等创始人批准。

## 五、红线

- 不对生产 D1 执行 `DROP TABLE` / 批量删除；数据修正走中台界面与带留痕的接口。
- `ADMIN_TOKEN` 只存 Worker Secret 或 D1 `settings`，绝不进前端包或 `VITE_*`。
- 只在支付服务商 webhook 验签后确认付款。
- Agent 任务（`agent_tasks`）只是建议，状态流转需人工审批。
- 合规文件未补齐的品类不得宣称「已检测 / 已认证 / 已上架」。

## 六、自动化（待创始人批准后启用）

每日 08:30 经营简报、12:00/20:00 支付与物流异常巡检、每周一 09:00 周报复盘、每月 1 日内容合规检查。自动化只做读取 → 报表 → 告警；对外动作一律保留人工批准。方案在资料库「OPC运营中枢/自动化任务清单」。
