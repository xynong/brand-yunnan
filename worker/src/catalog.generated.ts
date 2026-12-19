// 自动生成，请勿手改。改 db/product-catalog.csv 后运行：
//   python scripts/sync-catalog.py --generate && git push
export type CatalogProduct = {
  sku: string; name: string; name_en: string; category: string;
  origin: string; origin_en: string; altitude: string;
  unit: string; weight: string; price_cents: number; cost_cents: number; on_hand: number;
  status: string; description: string; description_en: string; selling_points: string;
  cover_url: string; gallery: string[]; data_status: string; rev: string;
};
export const CATALOG_GENERATED_AT = "csv-driven";
export const FOUR_CATEGORIES = [
  {
    "slug": "coffee",
    "name": "云南精品咖啡",
    "name_en": "Yunnan Specialty Coffee"
  },
  {
    "slug": "tea",
    "name": "云南古树茶",
    "name_en": "Ancient Tree Tea"
  },
  {
    "slug": "truffle",
    "name": "云南黑松露",
    "name_en": "Black Truffle"
  },
  {
    "slug": "essential-oil",
    "name": "云南植物精油",
    "name_en": "Botanical Essential Oil"
  }
];
export const SEED_PRODUCTS: CatalogProduct[] = [
  {
    "sku": "COF-NUJ-001",
    "name": "云南精品咖啡 · 铁皮卡水洗",
    "name_en": "Yunnan Specialty Coffee · Typica Washed",
    "category": "coffee",
    "origin": "云南省怒江州泸水市云蔓庄园，海拔 1500m",
    "origin_en": "Yunman Estate, Lushui, Nujiang, Yunnan",
    "altitude": "1,500 m",
    "unit": "麻袋",
    "weight": "30kg",
    "price_cents": 2800,
    "cost_cents": 1400,
    "on_hand": 60,
    "status": "published",
    "description": "铁皮卡 Typica｜水洗｜浅烘｜杯测 89 分｜含水率 11.5%｜18 目｜瑕疵率 3%｜30kg 麻袋。风味：坚果、桂圆、蜂蜜、柠檬；保质期生豆 2 年 / 熟豆 1 年。有机转换认证书编号 375OP2501270（国家批准号 CNCA-R-2017-375）。",
    "description_en": "Typica varietal, washed process, light roast, cupping score 89, moisture 11.5%, screen 18, defect rate 3%, 30kg jute bag. Notes of nut, longan, honey and lemon. Shelf life 2 years green / 1 year roasted. Organic conversion certificate 375OP2501270.",
    "selling_points": "真实采购数据|铁皮卡Typica|水洗浅烘|杯测89分|含水率11.5%|18目|瑕疵率3%|有机转换认证375OP2501270|风味:坚果/桂圆/蜂蜜/柠檬",
    "cover_url": "https://xyong.ccwu.cc/assets/product-coffee.jpg",
    "gallery": [
      "https://xyong.ccwu.cc/assets/product-coffee.jpg",
      "https://xyong.ccwu.cc/assets/region-coffee.webp"
    ],
    "data_status": "real_sourcing",
    "rev": "417809b6e4"
  },
  {
    "sku": "TRU-001-100g",
    "name": "云南黑松露",
    "name_en": "Yunnan Black Truffle",
    "category": "truffle",
    "origin": "云南（香格里拉高原产区故事）· 具体采购产地待确认",
    "origin_en": "Yunnan (Shangri-La highland origin story) - exact sourcing origin to confirm",
    "altitude": "",
    "unit": "份",
    "weight": "100g",
    "price_cents": 8900,
    "cost_cents": 5200,
    "on_hand": 25,
    "status": "published",
    "description": "一份来自森林的珍馐。自然生长、严选品质、产地溯源、美食灵感（XYONG 产品广告设计原文）。当季采收、冷链直达；等级、采收季、规格与检测报告待供应商提供。",
    "description_en": "A rare delicacy from the forest. Wild Harvest, Premium Quality, Traceable Origin, Culinary Inspiration. Seasonal harvest with cold-chain delivery; grade, harvest season, specification and lab report pending supplier.",
    "selling_points": "真实广告素材|自然生长Wild Harvest|严选品质Premium Quality|产地溯源Traceable Origin|美食灵感Culinary Inspiration|实拍照片可用|采购数据待补充",
    "cover_url": "https://xyong.ccwu.cc/assets/product-truffle.jpg",
    "gallery": [
      "https://xyong.ccwu.cc/assets/product-truffle.jpg",
      "https://xyong.ccwu.cc/assets/product-truffle2.jpg",
      "https://xyong.ccwu.cc/assets/product-truffle4.jpg",
      "https://xyong.ccwu.cc/assets/region-truffle.webp"
    ],
    "data_status": "real_creative",
    "rev": "c09556de93"
  },
  {
    "sku": "TEA-LC-001",
    "name": "云南古树茶",
    "name_en": "Yunnan Ancient Tree Tea",
    "category": "tea",
    "origin": "",
    "origin_en": "",
    "altitude": "",
    "unit": "份",
    "weight": "",
    "price_cents": 3900,
    "cost_cents": 1900,
    "on_hand": 40,
    "status": "published",
    "description": "一杯山野的自然之味（广告设计文案）。产地、品类、等级、规格等采购数据待补充；实拍照片已可用，检测报告待上传。",
    "description_en": "Pure Flavor. Ancient Roots. Origin, grade and specification sourcing data to be supplied; real photos available, lab report pending.",
    "selling_points": "PLACEHOLDER_ALL|采购数据待补充|实拍照片可用",
    "cover_url": "https://xyong.ccwu.cc/assets/product-tea.jpg",
    "gallery": [
      "https://xyong.ccwu.cc/assets/product-tea.jpg",
      "https://xyong.ccwu.cc/assets/region-tea.webp"
    ],
    "data_status": "placeholder_sourcing",
    "rev": "0f9f12a5d2"
  },
  {
    "sku": "SKU-1793888955283",
    "name": "云南植物精油",
    "name_en": "Yunnan Botanical Essential Oil",
    "category": "essential-oil",
    "origin": "",
    "origin_en": "",
    "altitude": "",
    "unit": "份",
    "weight": "",
    "price_cents": 3200,
    "cost_cents": 1500,
    "on_hand": 50,
    "status": "published",
    "description": "植物来源、提取方式、成分、规格等采购数据待补充；实拍照片已可用，MSDS／GC-MS 安全报告待上传。",
    "description_en": "Botanical source, extraction method, composition and specification to be supplied; real photos available, MSDS / GC-MS report pending.",
    "selling_points": "PLACEHOLDER_ALL|采购数据待补充|实拍照片可用",
    "cover_url": "https://xyong.ccwu.cc/assets/product-oil.jpg",
    "gallery": [
      "https://xyong.ccwu.cc/assets/product-oil.jpg",
      "https://xyong.ccwu.cc/assets/region-oil.webp"
    ],
    "data_status": "placeholder_sourcing",
    "rev": "962807c78c"
  }
];
