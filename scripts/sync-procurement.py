"""采购明细数据驱动（唯一数据源：db/procurement.csv）

字段口径与资料库「云南特色产品 · 采购工作台」的产品采购数据表一致：
  产品名称 / 产品类别 / 产地 / 规格要点 / 采购状态 / 供应商 /
  采购单价(¥) / 起订量 / 认证情况 / 备注 / 实拍照片
后端扩展：采购单号 / SKU / 入库数量 / 入库单位 / 入库日期 / 批次号 /
  成本USD / 售价USD / 数据状态

链路：
  db/procurement.csv → 本脚本 --generate → worker/src/procurement.generated.ts
  → push main → Cloudflare Git 集成自动部署
  → Worker ensureProcurement 幂等写入 D1：
     procurement_orders（采购单/购进）+ inventory_events（purchase_receipt 入库事件）
     + inventory.on_hand（库存存在数据）+ product_images（实拍照片）
  → /api/ops/procurement 与 /api/health 的 procurement 凭证即时可查

用法：
  python scripts/sync-procurement.py --check       # 只校验
  python scripts/sync-procurement.py --dry-run     # 打印将生成的行
  python scripts/sync-procurement.py --generate    # 生成 Worker 数据源
"""
from __future__ import annotations

import csv
import hashlib
import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / "db" / "procurement.csv"
CATALOG = REPO / "db" / "product-catalog.csv"
OUT = REPO / "worker" / "src" / "procurement.generated.ts"

FIELDS = {
    "采购单号": "po_number", "SKU": "sku", "产品名称": "product_name",
    "产品类别": "category", "产地": "origin", "规格要点": "spec",
    "采购状态": "procurement_status", "供应商": "supplier",
    "采购单价(¥)": "unit_cost_cny", "起订量": "moq", "认证情况": "certification",
    "备注": "note", "实拍照片": "photo_urls", "入库数量": "quantity",
    "入库单位": "unit", "入库日期": "received_date", "批次号": "lot_no",
    "成本USD": "unit_cost_usd", "售价USD": "price_usd", "数据状态": "data_status",
}
STATUSES = ("待询价", "询价中", "已定价", "已签约", "已到货")
DATA_STATUSES = ("real_sourcing", "real_creative", "placeholder_sourcing", "sourcing")
CATS = {"咖啡": "coffee", "古树茶": "tea", "黑松露": "truffle", "植物精油": "essential-oil"}


def load_catalog_skus() -> dict:
    with CATALOG.open(encoding="utf-8-sig", newline="") as f:
        return {r["sku"]: r for r in csv.DictReader(f)}


def load_rows() -> list[dict]:
    with SRC.open(encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        missing = [k for k in FIELDS if k not in (reader.fieldnames or [])]
        if missing:
            raise SystemExit("[FAIL] 采购明细缺少列：" + ",".join(missing))
        return [{FIELDS[k]: (v or "").strip() for k, v in r.items() if k in FIELDS} for r in reader]


def check(rows: list[dict]) -> int:
    errs: list[str] = []
    cat = load_catalog_skus()
    seen: set[str] = set()
    for i, r in enumerate(rows, 2):
        for k in ("po_number", "sku", "product_name", "category", "data_status", "quantity", "photo_urls"):
            if not r.get(k):
                errs.append(f"第 {i} 行 {r.get('po_number', '?')} 缺 {k}")
        if r.get("po_number") in seen:
            errs.append(f"第 {i} 行采购单号重复：{r.get('po_number')}")
        seen.add(r.get("po_number", ""))
        if r.get("sku") not in cat:
            errs.append(f"第 {i} 行 SKU 不在商品目录：{r.get('sku')}")
        if r.get("category") not in CATS:
            errs.append(f"第 {i} 行未知品类：{r.get('category')}")
        elif r.get("sku") in cat and cat[r["sku"]]["category"] != CATS[r["category"]]:
            errs.append(f"第 {i} 行品类与目录不一致：{r['category']} vs {cat[r['sku']]['category']}")
        if r.get("procurement_status") not in STATUSES:
            errs.append(f"第 {i} 行采购状态非法：{r.get('procurement_status')}")
        if r.get("data_status") not in DATA_STATUSES:
            errs.append(f"第 {i} 行数据状态非法：{r.get('data_status')}")
        try:
            if float(r.get("quantity") or 0) <= 0:
                errs.append(f"第 {i} 行入库数量必须 > 0")
        except ValueError:
            errs.append(f"第 {i} 行入库数量非数字：{r.get('quantity')}")
        for k in ("unit_cost_usd", "price_usd", "unit_cost_cny"):
            if r.get(k):
                try:
                    float(r[k])
                except ValueError:
                    errs.append(f"第 {i} 行 {k} 非数字：{r[k]}")
        for u in [x for x in (r.get("photo_urls") or "").split("|") if x]:
            if not u.startswith("https://"):
                errs.append(f"第 {i} 行照片 URL 非法：{u}")
        if r.get("sku") in cat:
            gal = [x for x in cat[r["sku"]].get("gallery", "").split("|") if x]
            if gal != [x for x in (r.get("photo_urls") or "").split("|") if x]:
                errs.append(f"第 {i} 行实拍照片与商品目录 gallery 不一致")
    if errs:
        for e in errs:
            print("[CHECK FAIL]", e)
        return 1
    real = sum(1 for r in rows if not r["data_status"].startswith("placeholder"))
    print(f"[CHECK OK] {len(rows)} 行采购明细，真实 {real} 行，待补 {len(rows)-real} 行；"
          f"照片 {sum(len([x for x in r['photo_urls'].split('|') if x]) for r in rows)} 张；"
          f"入库合计 {sum(float(r['quantity']) for r in rows):g} 单位")
    return 0


def to_line(r: dict) -> dict:
    line = {
        "po_number": r["po_number"], "sku": r["sku"], "product_name": r["product_name"],
        "category": CATS[r["category"]], "origin": r.get("origin", ""), "spec": r.get("spec", ""),
        "procurement_status": r["procurement_status"], "supplier": r.get("supplier", ""),
        "unit_cost_cny": r.get("unit_cost_cny", ""), "moq": r.get("moq", ""),
        "certification": r.get("certification", ""), "note": r.get("note", ""),
        "photo_urls": [x for x in r["photo_urls"].split("|") if x],
        "quantity": float(r["quantity"]), "unit": r.get("unit", "份"),
        "received_date": r.get("received_date", ""), "lot_no": r.get("lot_no", ""),
        "unit_cost_usd": float(r.get("unit_cost_usd") or 0),
        "price_usd": float(r.get("price_usd") or 0),
        "data_status": r["data_status"],
    }
    sig = "|".join(str(line[k]) for k in sorted(line))
    line["rev"] = hashlib.sha256(sig.encode("utf-8")).hexdigest()[:10]
    return line


def generate(rows: list[dict]) -> int:
    lines = [to_line(r) for r in rows]
    ts = (
        "// 自动生成，请勿手改。改 db/procurement.csv 后运行：\n"
        "//   python scripts/sync-procurement.py --generate && git push\n"
        "// 字段与资料库「云南特色产品 · 采购工作台」产品采购数据表一致。\n"
        "export type ProcurementLine = {\n"
        "  po_number: string; sku: string; product_name: string; category: string;\n"
        "  origin: string; spec: string; procurement_status: string; supplier: string;\n"
        "  unit_cost_cny: string; moq: string; certification: string; note: string;\n"
        "  photo_urls: string[]; quantity: number; unit: string; received_date: string;\n"
        "  lot_no: string; unit_cost_usd: number; price_usd: number; data_status: string; rev: string;\n"
        "};\n"
        f"export const PROCUREMENT_GENERATED_AT = {json.dumps('procurement-csv-driven')};\n"
        f"export const PROCUREMENT_LINES: ProcurementLine[] = {json.dumps(lines, ensure_ascii=False, indent=2)};\n"
    )
    OUT.write_text(ts, encoding="utf-8")
    print(f"[GENERATE] {OUT.relative_to(REPO)} ({len(lines)} 采购单 / "
          f"{sum(len(x['photo_urls']) for x in lines)} 张实拍照片 / "
          f"{sum(x['quantity'] for x in lines):g} 入库单位)")
    for x in lines:
        print(f"  {x['po_number']} {x['sku']} qty={x['quantity']:g} photos={len(x['photo_urls'])} rev={x['rev']} {x['data_status']}")
    print("[NEXT] git add -A && git commit && git push origin main")
    return 0


def main() -> int:
    rows = load_rows()
    print(f"[INFO] 数据文件：{SRC}")
    if not rows:
        print("[FAIL] 采购明细无数据行")
        return 1
    if "--check" in sys.argv:
        return check(rows)
    if check(rows):
        return 1
    if "--dry-run" in sys.argv:
        for x in [to_line(r) for r in rows]:
            print(f"  {x['po_number']} | {x['product_name']} | {x['category']} | {x['procurement_status']} | qty={x['quantity']:g} | rev={x['rev']}")
        print("[DRY-RUN] 未写入")
        return 0
    if "--generate" in sys.argv:
        return generate(rows)
    return generate(rows)


if __name__ == "__main__":
    raise SystemExit(main())
