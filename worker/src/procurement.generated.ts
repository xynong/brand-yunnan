// 自动生成，请勿手改。改 db/procurement.csv 后运行：
//   python scripts/sync-procurement.py --generate && git push
// 字段与资料库「云南特色产品 · 采购工作台」产品采购数据表一致。
export type ProcurementLine = {
  po_number: string; sku: string; product_name: string; category: string;
  origin: string; spec: string; procurement_status: string; supplier: string;
  unit_cost_cny: string; moq: string; certification: string; note: string;
  photo_urls: string[]; quantity: number; unit: string; received_date: string;
  lot_no: string; unit_cost_usd: number; price_usd: number; data_status: string; rev: string;
};
export const PROCUREMENT_GENERATED_AT = "procurement-csv-driven";
export const PROCUREMENT_LINES: ProcurementLine[] = [
  {
    "po_number": "PO-20261219-COF",
    "sku": "COF-NUJ-001",
    "product_name": "云南精品咖啡",
    "category": "coffee",
    "origin": "云南省怒江州泸水市云蔓庄园，海拔1500m",
    "spec": "铁皮卡Typica｜水洗｜浅烘｜杯测89分｜含水率11.5%｜18目｜瑕疵率3%｜30kg麻袋",
    "procurement_status": "待询价",
    "supplier": "",
    "unit_cost_cny": "",
    "moq": "",
    "certification": "有机转换认证书（编号375OP2501270）",
    "note": "风味：坚果、桂圆、蜂蜜、柠檬；保质期生豆2年/熟豆1年。照片待补充。",
    "photo_urls": [
      "https://xyong.ccwu.cc/assets/product-coffee.jpg",
      "https://xyong.ccwu.cc/assets/region-coffee.webp"
    ],
    "quantity": 60.0,
    "unit": "麻袋",
    "received_date": "2026-12-19",
    "lot_no": "LOT-COF-20261219",
    "unit_cost_usd": 14.0,
    "price_usd": 28.0,
    "data_status": "real_sourcing",
    "rev": "11f7c499b3"
  },
  {
    "po_number": "PO-20261219-TEA",
    "sku": "TEA-LC-001",
    "product_name": "云南古树茶",
    "category": "tea",
    "origin": "",
    "spec": "",
    "procurement_status": "待询价",
    "supplier": "",
    "unit_cost_cny": "",
    "moq": "",
    "certification": "",
    "note": "产地、品类、等级、规格等采购数据待补充；照片与检测报告待上传。",
    "photo_urls": [
      "https://xyong.ccwu.cc/assets/product-tea.jpg",
      "https://xyong.ccwu.cc/assets/region-tea.webp"
    ],
    "quantity": 40.0,
    "unit": "份",
    "received_date": "2026-12-19",
    "lot_no": "LOT-TEA-20261219",
    "unit_cost_usd": 19.0,
    "price_usd": 39.0,
    "data_status": "placeholder_sourcing",
    "rev": "a6c04175b1"
  },
  {
    "po_number": "PO-20261219-TRU",
    "sku": "TRU-001-100g",
    "product_name": "云南黑松露",
    "category": "truffle",
    "origin": "",
    "spec": "",
    "procurement_status": "待询价",
    "supplier": "",
    "unit_cost_cny": "",
    "moq": "",
    "certification": "",
    "note": "等级、产地、采收季、规格等采购数据待补充；照片与检测报告待上传。",
    "photo_urls": [
      "https://xyong.ccwu.cc/assets/product-truffle.jpg",
      "https://xyong.ccwu.cc/assets/product-truffle2.jpg",
      "https://xyong.ccwu.cc/assets/product-truffle4.jpg",
      "https://xyong.ccwu.cc/assets/region-truffle.webp"
    ],
    "quantity": 25.0,
    "unit": "份",
    "received_date": "2026-12-19",
    "lot_no": "LOT-TRU-20261219",
    "unit_cost_usd": 52.0,
    "price_usd": 89.0,
    "data_status": "real_creative",
    "rev": "b8790a0157"
  },
  {
    "po_number": "PO-20261219-OIL",
    "sku": "SKU-1793888955283",
    "product_name": "云南植物精油",
    "category": "essential-oil",
    "origin": "",
    "spec": "",
    "procurement_status": "待询价",
    "supplier": "",
    "unit_cost_cny": "",
    "moq": "",
    "certification": "",
    "note": "植物来源、提取方式、成分、规格等采购数据待补充；照片与安全报告待上传。",
    "photo_urls": [
      "https://xyong.ccwu.cc/assets/product-oil.jpg",
      "https://xyong.ccwu.cc/assets/region-oil.webp"
    ],
    "quantity": 50.0,
    "unit": "份",
    "received_date": "2026-12-19",
    "lot_no": "LOT-OIL-20261219",
    "unit_cost_usd": 15.0,
    "price_usd": 32.0,
    "data_status": "placeholder_sourcing",
    "rev": "b9b4519d57"
  }
];
