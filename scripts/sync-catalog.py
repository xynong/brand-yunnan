"""产品数据驱动：把 CSV 商品目录同步到线上 D1，商城随即由数据渲染。

数据文件（按优先级取第一个存在的）：
  1) <工作区>/产品数据.csv        —— 你补充真实数据后优先编辑这个
  2) <仓库>/db/product-catalog.csv —— 仓库内的基准占位目录

访问码（中台管理密码，Bearer）从环境变量 XYONG_ADMIN_TOKEN 或 ~/.xyong_admin 读取；
不写进代码、不出现在命令行。

用法：
  python scripts/sync-catalog.py --dry-run   # 只打印将提交的 payload，不写入
  python scripts/sync-catalog.py             # 按 SKU upsert 到 /api/ops/products
"""
import csv
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

API = "https://apixyong.ccwu.cc"
REPO = Path(__file__).resolve().parent.parent
WORKSPACE = REPO.parent
CANDIDATES = [WORKSPACE / "产品数据.csv", REPO / "db" / "product-catalog.csv"]
NUM_FIELDS = ("price_usd", "cost_usd", "on_hand")
TEXT_FIELDS = ("sku", "name", "category", "origin", "altitude", "unit", "weight",
               "status", "description", "selling_points", "cover_url")


def admin_token() -> str:
    t = os.environ.get("XYONG_ADMIN_TOKEN", "").strip()
    if not t:
        f = Path.home() / ".xyong_admin"
        if f.exists():
            t = f.read_text(encoding="utf-8").strip()
    return t


def main() -> int:
    src = next((p for p in CANDIDATES if p.exists()), None)
    if not src:
        print("[FAIL] 未找到产品数据 CSV：", " / ".join(str(p) for p in CANDIDATES))
        return 1
    with src.open(encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))
    print(f"[INFO] 数据文件：{src}")
    print(f"[INFO] 共 {len(rows)} 行商品数据（其中占位 {sum(1 for r in rows if str(r.get('data_status','')).startswith('placeholder'))} 行）")

    dry = "--dry-run" in sys.argv
    if dry:
        for r in rows:
            print("  ", r.get("sku"), r.get("name"), "|", r.get("data_status"))
        print("[DRY-RUN] 未写入线上")
        return 0

    token = admin_token()
    if not token:
        print("[FAIL] 缺少中台访问码：设置环境变量 XYONG_ADMIN_TOKEN，或写入 ~/.xyong_admin")
        print("       访问码可在中台「密钥」页查看/更换（登录后）。")
        return 1

    ok = failed = 0
    for r in rows:
        payload = {}
        for k in TEXT_FIELDS:
            v = (r.get(k) or "").strip()
            if v:
                payload[k] = v
        for k in NUM_FIELDS:
            v = (r.get(k) or "").strip()
            if v:
                payload[k] = float(v)
        if not payload.get("sku") or not payload.get("name") or not payload.get("category"):
            print(f"[SKIP] 缺少 sku/name/category：{r}")
            failed += 1
            continue
        req = urllib.request.Request(
            API + "/api/ops/products",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                body = json.loads(resp.read().decode())
                print(f"  [OK] {payload['sku']} -> id={body.get('id')} ({r.get('data_status')})")
                ok += 1
        except urllib.error.HTTPError as e:
            print(f"  [ERR] {payload['sku']} HTTP {e.code}: {e.read().decode()[:200]}")
            failed += 1
        except Exception as e:
            print(f"  [ERR] {payload['sku']}: {str(e)[:200]}")
            failed += 1

    print(f"[DONE] 成功 {ok} / 失败 {failed}；商城 /shop/ 由 D1 数据即时渲染，无需重新构建")
    print("[TIP] 若新增了 SKU，请同时更新 apps/storefront/src/main.tsx 的 englishContent 英文对照表")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
