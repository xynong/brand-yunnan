// 构建后处理：
// 1) 把 Vite 产出的商城入口 index.html 移到 dist/shop/index.html（商城地址 /shop/）
// 2) 把品牌首页（homepage/ 静态文件）复制到 dist 根目录（首页地址 /）
// 同一个 Pages 项目同时承载：品牌门面 / 品类页 / 系统页 / 在线商城 / SEO 文件。
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');
const home = join(root, 'homepage');
const entry = join(dist, 'index.html');
const shopDir = join(dist, 'shop');
const shopEntry = join(shopDir, 'index.html');

if (!existsSync(dist)) {
  console.error('[postbuild] dist 不存在，先执行 vite build');
  process.exit(1);
}

if (existsSync(entry)) {
  await mkdir(shopDir, { recursive: true });
  await rm(shopEntry, { force: true });
  await rename(entry, shopEntry);
  console.log('[postbuild] 商城入口 -> /shop/index.html');
}

const STATIC_FILES = [
  'assets', '_headers', 'coffee.html', 'tea.html', 'truffle.html', 'oil.html',
  'console.html', 'ops.html', 'styles.css', 'main.js', 'favicon.svg',
  'index.html', 'robots.txt', 'sitemap.xml',
  // 运营与客户支持页面（随 Git 集成自动部署，不改变 Pages 项目配置）
  'ops-console.html', 'track.html', 'support.html', 'photo-sync.js', 'ad-sync.js',
  // 资料库 → 页面自动更新通道（scripts/sync-space.py 生成）
  'space-sync.js', 'space.generated.json',
  // 公开只读运营看板（真实业务数据，随 Git 集成自动部署）
  'operations.html',
  // 所有者自行设置登录密码的向导（不含任何凭据，noindex）
  'setup-password.html',
  // 云南精品采购数据平台（前端只读视图，数据源 /api/store/procurement）
  'procurement.html',
  // 客户侧产品详情页（SOP-02 五段结构，数据源 /api/store/catalog）
  'product.html'
];

if (existsSync(home)) {
  for (const name of STATIC_FILES) {
    const src = join(home, name);
    if (!existsSync(src)) continue;
    await cp(src, join(dist, name), { recursive: true, force: true });
  }
  const info = await stat(join(dist, 'index.html'));
  console.log(`[postbuild] 品牌首页 -> /index.html (${info.size} bytes)`);
} else {
  console.warn('[postbuild] 未找到 homepage 目录，跳过首页复制');
}
