#!/usr/bin/env python3
"""资料库 → 网站/中台/后端 的数据源同步（唯一数据来源：WorkBuddy 资料库）。

输入：
  .workbuddy/space_docs.json        资料库整棵树 + 21 篇文档正文（fetch_space.py 拉取）
  .workbuddy/procurement_clean.json 资料库「产品采购数据」4 条 +「合规文件」8 条
  db/product-catalog.csv            四品目录（顺序：咖啡 → 古树茶 → 黑松露 → 植物精油）

输出：
  worker/src/space.generated.ts              后端数据源
  apps/storefront/homepage/space.generated.json  前端静态数据源（随 Git 集成部署）
  shared/space.generated.json                交付/查阅副本

用法： python scripts/sync-space.py --check | --generate
"""
import argparse, csv, io, json, os, sys, hashlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WS = os.path.dirname(ROOT)
SNAP = os.path.join(WS, ".workbuddy", "space_docs.json")
DBSNAP = os.path.join(WS, ".workbuddy", "procurement_clean.json")
CATALOG = os.path.join(ROOT, "db", "product-catalog.csv")
OUT_TS = os.path.join(ROOT, "worker", "src", "space.generated.ts")
OUT_JSON = os.path.join(ROOT, "apps", "storefront", "homepage", "space.generated.json")
OUT_SHARED = os.path.join(ROOT, "shared", "space.generated.json")

ORDER = ["coffee", "tea", "truffle", "essential-oil"]
NAME_BY_SLUG = {
    "coffee": "云南精品咖啡",
    "tea": "云南古树茶",
    "truffle": "云南黑松露",
    "essential-oil": "云南植物精油",
}
SKU_BY_SLUG = {
    "coffee": "COF-NUJ-001",
    "tea": "TEA-LC-001",
    "truffle": "TRU-001-100g",
    "essential-oil": "SKU-1793888955283",
}
FIELD_MAP = {
    "产地": "origin", "规格要点": "specs", "认证情况": "certification",
    "备注": "notes", "采购状态": "sourcing_status", "产品名称": "name",
    "产品类别": "category",
}
COMPLIANCE_MAP = {
    "关联产品": "product", "出具机构": "issuer", "备注": "notes",
    "文件名称": "document", "文件类型": "type", "文件编号": "number", "状态": "status",
}


def load_json(p):
    with io.open(p, encoding="utf-8-sig") as f:
        return json.load(f)


def build():
    snap = load_json(SNAP)
    db = load_json(DBSNAP)
    with io.open(CATALOG, encoding="utf-8-sig", newline="") as f:
        catalog = list(csv.DictReader(f))

    # 目录顺序必须严格为四品顺序
    slugs = [r["category"] for r in catalog]
    if slugs != ORDER:
        raise SystemExit("catalog order mismatch: %s" % slugs)

    tree = snap["tree"]
    docs = snap["docs"]
    by_id = {n["id"]: n for n in tree}
    doc_by_id = {d["id"]: d for d in docs}

    def path_of(n):
        parts = []
        cur = n
        while cur:
            parts.append(cur.get("title", ""))
            pid = cur.get("parent")
            cur = by_id.get(pid) if pid else None
        return "/".join(reversed([p for p in parts if p]))

    # 按资料库目录归集每个产品的实拍照片 / 广告设计节点
    assets = {s: {"photos": [], "advertising": []} for s in ORDER}
    for n in tree:
        if n.get("kind") != "drive":
            continue
        p = path_of(n)
        if "产品资料" not in p:
            continue
        for s, name in NAME_BY_SLUG.items():
            if name not in p:
                continue
            item = {"id": n["id"], "title": n.get("title"), "node_id": n["id"],
                    "url": "https://www.workbuddy.cn/space/d/" + n["id"], "path": p}
            if "产品实拍照片" in p:
                assets[s]["photos"].append(item)
            elif "产品广告设计" in p:
                assets[s]["advertising"].append(item)
            break

    sourcing = {}
    for r in db["products"]["results"]:
        name = r.get("产品名称", "")
        slug = next((s for s, n in NAME_BY_SLUG.items() if n == name), None)
        if not slug:
            continue
        sourcing[slug] = {v: r.get(k, "") for k, v in FIELD_MAP.items()}
        sourcing[slug]["record_id"] = r.get("record_id")
        sourcing[slug]["source_url"] = db["products"]["url"]

    compliance = {s: [] for s in ORDER}
    for r in db["compliance"]["results"]:
        pname = r.get("关联产品", "")
        slug = next((s for s, n in NAME_BY_SLUG.items() if n == pname), None)
        if not slug:
            continue
        compliance[slug].append({v: r.get(k, "") for k, v in COMPLIANCE_MAP.items()}
                                | {"record_id": r.get("record_id")})

    def group(keyword):
        return [{"id": d["id"], "title": d["title"], "path": d["path"],
                 "url": "https://www.workbuddy.cn/space/d/" + d["id"],
                 "markdown": d["markdown"]}
                for d in docs if keyword in d["path"]]

    agents = group("Agent角色与Prompt")
    sops = group("SOP作业手册")
    templates = [d for d in docs if d["id"] in doc_by_id and
                 ("模板" in d["title"] or "话术库" in d["title"] or "清单" in d["title"] or "台账" in d["title"] or "方案" in d["title"])]
    templates = [{"id": d["id"], "title": d["title"], "path": d["path"],
                  "url": "https://www.workbuddy.cn/space/d/" + d["id"],
                  "markdown": d["markdown"]} for d in templates]

    # 8 大业务模块（根目录下的二级业务模块）
    modules = []
    roots = [n for n in tree if n.get("kind") == "folder" and not n.get("parent")]
    for root in roots:
        for n in tree:
            if n.get("kind") == "folder" and n.get("parent") == root["id"]:
                modules.append({"id": n["id"], "title": n.get("title"),
                                "url": "https://www.workbuddy.cn/space/d/" + n["id"],
                                "children": [c.get("title") for c in tree
                                             if c.get("parent") == n["id"]]})

    products = {}
    for s in ORDER:
        row = next(r for r in catalog if r["category"] == s)
        products[s] = {
            "slug": s, "sku": SKU_BY_SLUG[s], "name": NAME_BY_SLUG[s],
            "catalog_name": row["name"], "name_en": row["name_en"],
            "price_usd": float(row["price_usd"]), "on_hand": int(row["on_hand"]),
            "data_status": row["data_status"],
            "sourcing": sourcing.get(s, {}),
            "compliance": compliance[s],
            "photos": assets[s]["photos"],
            "advertising": assets[s]["advertising"],
            "gallery": row["gallery"].split("|") if row["gallery"] else [],
        }

    data = {
        "source": "WorkBuddy 资料库 / 我的资料",
        "space_id": snap["space_id"],
        "space_url": "https://www.workbuddy.cn/space/d/" + snap["space_id"],
        "generated_from": ["space.workspace.list-nodes", "doc.read-document",
                           "database/db_query.py --ask records", "db/product-catalog.csv"],
        "category_order": ORDER,
        "stats": {
            "tree_nodes": len(tree), "folders": sum(1 for n in tree if n.get("kind") == "folder"),
            "docs": len(docs), "drive_assets": sum(1 for n in tree if n.get("kind") == "drive"),
            "agents": len(agents), "sops": len(sops), "templates": len(templates),
            "procurement_records": len(db["products"]["results"]),
            "compliance_records": len(db["compliance"]["results"]),
            "doc_chars": sum(len(d["markdown"]) for d in docs),
        },
        "modules": modules, "products": products,
        "agents": agents, "sops": sops, "templates": templates,
        "documents": [{"id": d["id"], "title": d["title"], "path": d["path"],
                       "url": "https://www.workbuddy.cn/space/d/" + d["id"]}
                      for d in docs],
        "databases": [
            {"id": db["products"]["database_id"], "title": db["products"]["title"],
             "url": db["products"]["url"], "records": len(db["products"]["results"])},
            {"id": db["compliance"]["database_id"], "title": db["compliance"]["title"],
             "url": db["compliance"]["url"], "records": len(db["compliance"]["results"])},
        ],
    }
    return data


def outputs(data):
    text = json.dumps(data, ensure_ascii=False, indent=2)
    ts = ("/* 由 scripts/sync-space.py 从 WorkBuddy 资料库生成，请勿手改。 */\n"
          "export const SPACE_SOURCE: any = " + text + ";\n"
          "export const SPACE_ORDER = " + json.dumps(data["category_order"]) + " as const;\n")
    return {OUT_TS: ts, OUT_JSON: text + "\n", OUT_SHARED: text + "\n"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--generate", action="store_true")
    a = ap.parse_args()
    data = build()
    files = outputs(data)
    digest = hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:12]
    print("SPACE_SOURCE_REV=%s docs=%s agents=%s sops=%s modules=%s products=%s" %
          (digest, data["stats"]["docs"], data["stats"]["agents"], data["stats"]["sops"],
           len(data["modules"]), len(data["products"])))
    for p, content in files.items():
        cur = None
        if os.path.exists(p):
            with io.open(p, encoding="utf-8-sig") as f:
                cur = f.read()
        ok = cur == content
        print(("OK   " if ok else "DIFF "), p.replace(ROOT + os.sep, ""), len(content))
        if a.check and not ok:
            sys.exit(1)
        if a.generate and not ok:
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with io.open(p, "w", encoding="utf-8", newline="\n") as f:
                f.write(content)
            print("WROTE", p)
    if not (a.check or a.generate):
        print(json.dumps(data["stats"], ensure_ascii=False))


if __name__ == "__main__":
    main()
