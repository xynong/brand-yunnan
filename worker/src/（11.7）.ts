// 已废弃的历史草稿（原版本 2.2.0），不参与构建、不被 worker/src/index.ts 引用。
// worker/wrangler.toml 的 main = "src/index.ts"，唯一鉴权入口为 index.ts 中的
// resolveAccess() + opsGate()（登录密码 / owner / agent / viewer 分级访问码）。
// v4.5.0 凭据审计后移除此处另一套 OPS_TOKEN / ADMIN_TOKEN 鉴权实现，
// 避免公开仓库 xynong/brand-yunnan 中存在容易误用的第二套口令逻辑。
export {};
