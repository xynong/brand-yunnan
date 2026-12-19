/* 资料库 → 页面自动更新通道
 * 读取后端 /api/store/space（由 scripts/sync-space.py 从 WorkBuddy 资料库生成），
 * 把真实产地采集数据、规格、认证、备注、合规文件清单渲染到 [data-space-sku] 容器。
 * 你在资料库改资料 → 跑 sync-space.py → push → 页面自动更新，无需改页面代码。
 * 四品顺序严格：coffee → tea → truffle → essential-oil。
 */
(function () {
  var API = 'https://apixyong.ccwu.cc';
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function row(k, v) { return v ? '<div class="sp-row"><span class="sp-k">' + esc(k) + '</span><span class="sp-v">' + esc(v) + '</span></div>' : ''; }
  function render(d) {
    var bySku = {};
    (d.category_order || []).forEach(function (slug) {
      var p = (d.products || {})[slug];
      if (p) bySku[p.sku] = p;
    });
    document.querySelectorAll('[data-space-sku]').forEach(function (box) {
      var p = bySku[box.getAttribute('data-space-sku')];
      if (!p) return;
      var s = p.sourcing || {}, c = p.compliance || [], a = p.photos || [], ad = p.advertising || [];
      var html = '<div class="sp-head">' + esc(p.name) + ' · 资料库真实采集数据' +
        '<a href="' + esc(d.space_url) + '" target="_blank" rel="noopener">来源：WorkBuddy 资料库 ↗</a></div>';
      html += row('产地', s.origin) + row('规格要点', s.specs) + row('认证情况', s.certification) +
        row('采购状态', s.sourcing_status) + row('备注', s.notes);
      if (!s.origin && !s.specs) html += '<p class="sp-pending">资料库该品采购明细仍待补充，其余项未编造。</p>';
      if (c.length) {
        html += '<div class="sp-sub">合规文件清单（资料库 ' + c.length + ' 条）</div><ul class="sp-list">';
        c.forEach(function (x) { html += '<li>' + esc(x.document) + (x.number ? ' · ' + esc(x.number) : '') + ' <em>' + esc(x.status) + '</em></li>'; });
        html += '</ul>';
      }
      html += '<div class="sp-sub">资料库素材 · 实拍照片 ' + a.length + ' 个节点 / 广告设计 ' + ad.length + ' 个节点</div>';
      box.innerHTML = html;
    });
    document.querySelectorAll('[data-space-stats]').forEach(function (el) {
      var t = d.stats || {};
      el.textContent = '资料库已接入：' + t.tree_nodes + ' 个节点 · ' + t.docs + ' 篇文档 · ' + t.agents +
        ' 个 Agent 角色 · ' + t.sops + ' 份 SOP · ' + t.procurement_records + ' 条采购数据 · ' + t.compliance_records + ' 条合规文件';
    });
  }
  fetch(API + '/api/store/space?t=' + Date.now(), { cache: 'no-store' })
    .then(function (r) { if (!r.ok) throw 0; return r.json(); })
    .then(render)
    .catch(function () { /* 接口不可用时保留页面原有内容，不影响客户访问 */ });
})();
