/* 照片上传 → 页面自动更新通道
 * 读取后端 /api/photos/manifest（CSV 既有实拍照片 + R2/D1 新上传照片），
 * 1) 按 data-photo-index 替换品类页硬编码图片；2) 在 data-photo-gallery 容器渲染完整图集。
 * 上传新照片后刷新页面即自动更新，无需改页面代码、无需重新部署。
 * 四品顺序严格：coffee → tea → truffle → essential-oil。
 */
(function () {
  var API = 'https://apixyong.ccwu.cc';
  var ORDER = ['coffee', 'tea', 'truffle', 'essential-oil'];
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function render() {
    fetch(API + '/api/photos/manifest?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw 0; return r.json(); })
      .then(function (m) {
        var bySku = {};
        (m.categories || []).sort(function (a, b) { return ORDER.indexOf(a.slug) - ORDER.indexOf(b.slug); })
          .forEach(function (c) { bySku[c.sku] = c; });
        document.querySelectorAll('[data-photo-sku]').forEach(function (el) {
          var c = bySku[el.getAttribute('data-photo-sku')];
          if (!c || !c.photos || !c.photos.length) return;
          var i = Number(el.getAttribute('data-photo-index') || 0);
          var url = c.photos[i] || c.photos[0];
          if (el.tagName === 'IMG' && url && el.getAttribute('src') !== url) el.src = url;
        });
        document.querySelectorAll('[data-photo-gallery]').forEach(function (box) {
          var c = bySku[box.getAttribute('data-photo-gallery')];
          if (!c || !c.photos || !c.photos.length) return;
          box.innerHTML = c.photos.map(function (u, i) {
            return '<a href="' + esc(u) + '" target="_blank" rel="noopener" class="pg-item"><img loading="lazy" src="' + esc(u) + '" alt="' + esc(c.name) + ' 实拍 ' + (i + 1) + '"><span>' + (i === 0 ? '主图' : '实拍 ' + (i + 1)) + '</span></a>';
          }).join('');
          if (box.parentNode && box.parentNode.querySelector) {
            var meta = box.parentNode.querySelector('[data-photo-meta]');
            if (meta) meta.textContent = c.name + ' · ' + c.photos.length + ' 张实拍 · 上传后自动同步';
          }
        });
      })
      .catch(function () { /* 接口不可用时保留页面原有图片，不影响访问 */ });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
  else render();
})();
