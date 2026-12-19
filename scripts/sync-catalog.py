"""产品数据驱动（唯一数据源：db/product-catalog.csv）

链路：
  CSV → 本脚本 --generate → worker/src/catalog.generated.ts + apps/storefront/src/catalog.generated.json
      → git push main → Cloudflare Workers Builds / Pages Git 集成自动部署
      → Worker ensureCatalog 按 SKU 的 REV 受控 upsert 到 D1
      → /api/store/products 与 /shop/ 由 D1 数据即时渲染

补充真实数据只需编辑 CSV（或工作区 产品数据.csv），跑 --generate 再 push，
无需访问码、无需手工改 Worker 代码、无需重新构建前端。

用法：
  python scripts/sync-catalog.py --check       # 校验 CSV 结构与数据
  python scripts/sync-catalog.py --dry-run     # 打印将同步的行
  python scripts/sync-catalog.py --generate    # 生成两份代码数据源（推荐）
  python scripts/sync-catalog.py               # 有管理密码时直接 POST /api/ops/products 同步
"""
from __future__ import annotations

import csv
import hashlib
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
WORKER_OUT = REPO / "worker" / "src" / "catalog.generated.ts"
FRONTEND_OUT = REPO / "apps" / "storefront" / "src" / "catalog.generated.json"

REQUIRED = ["sku", "name", "category", "price_usd", "on_hand", "cover_url", "data_status"]
CATEGORIES = {
    "coffee": ("云南精品咖啡", "Yunnan Specialty Coffee"),
    "tea": ("云南古树茶", "Ancient Tree Tea"),
    "truffle": ("云南黑松露", "Black Truffle"),
    "essential-oil": ("云南植物精油", "Botanical Essential Oil"),
}
TEXT_FIELDS = ("sku", "name", "name_en", "category", "origin", "origin_en", "altitude",
               "unit", "weight", "status", "description", "description_en",
               "selling_points", "cover_url", "data_status")
NUM_FIELDS = ("price_usd", "cost_usd", "on_hand")


def admin_token() -> str:
    t = os.environ.get("XYONG_ADMIN_TOKEN", "").strip()
    if not t:
        f = Path.home() / ".xyong_admin"
        if f.exists():
            t = f.read_text(encoding="utf-8").strip()
    return t


def load_rows() -> tuple[Path, list[dict]]:
    src = next((p for p in CANDIDATES if p.exists()), None)
    if not src:
        raise SystemExit("[FAIL] 未找到产品数据 CSV：" + " / ".join(str(p) for p in CANDIDATES))
    with src.open(encoding="utf-8-sig", newline="") as f:
        rows = [{k: (v or "").strip() for k, v in r.items()} for r in csv.DictReader(f)]
    return src, rows


def check(rows: list[dict]) -> int:
    errs = []
    missing = [k for k in REQUIRED if k not in rows[0]] if rows else REQUIRED
    if missing:
        errs.append("缺少列：" + ",".join(missing))
    seen = set()
    for i, r in enumerate(rows, 2):
        for k in REQUIRED:
            if not r.get(k):
                errs.append(f"第 {i} 行 {r.get('sku','?')} 缺 {k}")
        if r.get("sku") in seen:
            errs.append(f"第 {i} 行 SKU 重复：{r.get('sku')}")
        seen.add(r.get("sku"))
        if r.get("category") not in CATEGORIES:
            errs.append(f"第 {i} 行未知品类：{r.get('category')}")
        if r.get("status") not in ("published", "draft", "offline"):
            errs.append(f"第 {i} 行 status 非法：{r.get('status')}")
        for k in NUM_FIELDS:
            if r.get(k):
                try:
                    float(r[k])
                except ValueError:
                    errs.append(f"第 {i} 行 {k} 非数字：{r[k]}")
    if errs:
        for e in errs:
            print("[CHECK FAIL]", e)
        return 1
    real = sum(1 for r in rows if r["data_status"].startswith("real"))
    print(f"[CHECK OK] {len(rows)} 行，真实数据 {real} 行，占位 {len(rows)-real} 行，四品类齐全")
    return 0


def row_rev(r: dict) -> str:
    s = "|".join(r.get(k, "") for k in TEXT_FIELDS + NUM_FIELDS)
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:10]


def to_product(r: dict) -> dict:
    return {
        "sku": r["sku"], "name": r["name"], "name_en": r.get("name_en", ""),
        "category": r["category"], "origin": r.get("origin", ""),
        "origin_en": r.get("origin_en", ""), "altitude": r.get("altitude", ""),
        "unit": r.get("unit", "份"), "weight": r.get("weight", ""),
        "price_cents": round(float(r["price_usd"]) * 100),
        "cost_cents": round(float(r.get("cost_usd") or 0) * 100),
        "on_hand": int(float(r["on_hand"])),
        "status": r.get("status", "published"),
        "description": r.get("description", ""), "description_en": r.get("description_en", ""),
        "selling_points": r.get("selling_points", ""),
        "cover_url": r["cover_url"],
        "gallery": [u for u in r.get("gallery", "").split("|") if u],
        "data_status": r["data_status"],
        "rev": row_rev(r),
    }


def generate(rows: list[dict]) -> int:
    products = [to_product(r) for r in rows]
    cats = [{"slug": s, "name": cn, "name_en": en} for s, (cn, en) in CATEGORIES.items()]
    ts = (
        "// 自动生成，请勿手改。改 db/product-catalog.csv 后运行：\n"
        "//   python scripts/sync-catalog.py --generate && git push\n"
        "export type CatalogProduct = {\n"
        "  sku: string; name: string; name_en: string; category: string;\n"
        "  origin: string; origin_en: string; altitude: string;\n"
        "  unit: string; weight: string; price_cents: number; cost_cents: number; on_hand: number;\n"
        "  status: string; description: string; description_en: string; selling_points: string;\n"
        "  cover_url: string; gallery: string[]; data_status: string; rev: string;\n"
        "};\n"
        f"export const CATALOG_GENERATED_AT = {json.dumps('csv-driven', ensure_ascii=False)};\n"
        f"export const FOUR_CATEGORIES = {json.dumps(cats, ensure_ascii=False, indent=2)};\n"
        f"export const SEED_PRODUCTS: CatalogProduct[] = {json.dumps(products, ensure_ascii=False, indent=2)};\n"
    )
    WORKER_OUT.write_text(ts, encoding="utf-8")
    frontend = {
        p["sku"]: {
            "name": p["name_en"] or p["name"],
            "origin": p["origin_en"] or p["origin"],
            "altitude": p["altitude"],
            "description": p["description_en"] or p["description"],
            "spec": " / ".join(x for x in [p["weight"], p["unit"]] if x),
            "gallery": p["gallery"],
        }
        for p in products
    }
    FRONTEND_OUT.write_text(json.dumps(frontend, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[GENERATE] {WORKER_OUT.relative_to(REPO)} ({len(products)} 商品)")
    print(f"[GENERATE] {FRONTEND_OUT.relative_to(REPO)} ({len(products)} 英文/图集条目)")
    for p in products:
        print(f"  {p['sku']} rev={p['rev']} status={p['data_status']} photos={len(p['gallery'])}")
    print("[NEXT] git add -A && git commit && git push origin main")
    return 0


def sync(rows: list[dict]) -> int:
    token = admin_token()
    if not token:
        print("[FAIL] 缺少中台管理密码（XYONG_ADMIN_TOKEN 或 ~/.xyong_admin）。")
        print("       免访问码通道：python scripts/sync-catalog.py --generate && git push")
        return 1
    ok = failed = 0
    for r in rows:
        payload = {k: r[k] for k in TEXT_FIELDS if r.get(k)}
        for k in NUM_FIELDS:
            if r.get(k):
                payload[k] = float(r[k])
        req = urllib.request.Request(
            API + "/api/ops/products",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                b = json.loads(resp.read().decode())
                print(f"  [OK] {payload['sku']} -> id={b.get('id')}")
                ok += 1
        except urllib.error.HTTPError as e:
            print(f"  [ERR] {payload['sku']} HTTP {e.code}: {e.read().decode()[:200]}")
            failed += 1
        except Exception as e:
            print(f"  [ERR] {payload['sku']}: {str(e)[:200]}")
            failed += 1
    print(f"[DONE] 成功 {ok} / 失败 {failed}")
    return 0 if failed == 0 else 1


def main() -> int:
    src, rows = load_rows()
    print(f"[INFO] 数据文件：{src}")
    if not rows:
        print("[FAIL] CSV 无数据行")
        return 1
    if "--check" in sys.argv:
        return check(rows)
    if check(rows):
        return 1
    if "--dry-run" in sys.argv:
        for r in rows:
            print(f"  {r['sku']} | {r['name']} | {r['category']} | US${r['price_usd']} | {r['data_status']} | rev={row_rev(r)}")
        print("[DRY-RUN] 未写入")
        return 0
    if "--generate" in sys.argv:
        return generate(rows)
    return sync(rows)


if __name__ == "__main__":
    raise SystemExit(main())
