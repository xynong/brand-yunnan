/* 产品设计广告位 → 品类页自动更新通道
 * 数据源：GET /api/store/ads（严格四品顺序，主视觉与图集全部为真实实拍照片）。
 * 中台「产品设计广告」改文案 / 选主视觉，或「照片 / 页面更新」上传新照片后，
 * 刷新本页即自动更新，无需改页面代码、无需重新部署。
 */
(function () {
  var API = 'https://apixyong.ccwu.cc';
  var ORDER = ['coffee', 'tea', 'truffle', 'essential-oil'];
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function lang() { try { return localStorage.getItem('xyong-lang') === 'en' ? 'en' : 'zh'; } catch (e) { return 'zh'; } }
  var CSS = '<style>.ad-slot .xy-ad{position:relative;overflow:hidden;border-radius:14px;min-height:290px;background:#e9e4da;display:flex;align-items:flex-end}'
    + '.ad-slot .xy-ad-img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}'
    + '.ad-slot .xy-ad-shade{position:absolute;inset:0;background:linear-gradient(90deg,rgba(18,22,18,.78),rgba(18,22,18,.22) 68%,rgba(18,22,18,.06))}'
    + '.ad-slot .xy-ad-copy{position:relative;padding:34px 32px;color:#fff;max-width:640px;text-shadow:0 1px 10px rgba(0,0,0,.5)}'
    + '.ad-slot .xy-ad-eyebrow{font-size:11px;letter-spacing:.2em;text-transform:uppercase;opacity:.9}'
    + '.ad-slot .xy-ad-title{font-family:Georgia,"Songti SC",serif;font-size:clamp(24px,3.6vw,40px);margin:10px 0 8px;line-height:1.2}'
    + '.ad-slot .xy-ad-sub{font-size:13.5px;line-height:1.7;opacity:.94}'
    + '.ad-slot .xy-ad-tag{display:inline-block;margin-top:12px;font-size:11px;letter-spacing:.08em;border:1px solid rgba(255,255,255,.55);border-radius:20px;padding:3px 10px}'
    + '.ad-slot .xy-ad-cta{display:inline-block;margin:16px 8px 0 0;padding:9px 18px;border-radius:22px;background:#fff;color:#17231f;font-size:12.5px;text-decoration:none}'
    + '.ad-slot .xy-ad-photos{display:flex;gap:7px;flex-wrap:wrap;padding:12px 0 0}'
    + '.ad-slot .xy-ad-photos button{width:52px;height:52px;padding:0;border:2px solid transparent;border-radius:7px;overflow:hidden;cursor:pointer;background:#fff;opacity:.8}'
    + '.ad-slot .xy-ad-photos button.on{border-color:#a6633c;opacity:1}'
    + '.ad-slot .xy-ad-photos img{width:100%;height:100%;object-fit:cover;display:block}'
    + '.ad-slot .xy-ad-note{font-size:11.5px;color:#6b7785;margin:10px 0 0}'
    + '.ad-slot .xy-ad-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:12px}'
    + '.ad-slot .xy-ad-head h3{font-size:17px;margin:0}.ad-slot .xy-ad-head span{font-size:11.5px;color:#6b7785}'
    + '@media(max-width:640px){.ad-slot .xy-ad{min-height:260px}.ad-slot .xy-ad-copy{padding:24px 20px}}</style>';
  function render() {
    var box = document.querySelector('[data-ad-slot]');
    if (!box) return;
    var slug = box.getAttribute('data-ad-slot');
    if (ORDER.indexOf(slug) < 0) return;
    fetch(API + '/api/store/ads?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw 0; return r.json(); })
      .then(function (d) {
        var c = (d.categories || []).filter(function (x) { return x.slug === slug; })[0];
        if (!c) return;
        var copy = lang() === 'en' ? (c.ad_en || {}) : (c.ad_zh || {});
        var photos = (c.photos || []).slice();
        if (c.hero && photos.indexOf(c.hero) < 0) photos.unshift(c.hero);
        if (!photos.length) return;
        var active = Math.max(0, photos.indexOf(c.hero));
        box.innerHTML = CSS
          + '<div class="xy-ad-head"><h3>产品设计广告 · ' + esc(c.category_label) + '</h3>'
          + '<span>' + esc(c.name) + ' · ' + photos.length + ' 张真实实拍 · 顺序 ' + c.position + '/4 · 上传后自动同步</span></div>'
          + '<div class="xy-ad" data-xy-ad>'
          + '<img class="xy-ad-img" data-xy-hero src="' + esc(photos[active]) + '" alt="' + esc(c.name) + ' 广告主视觉">'
          + '<div class="xy-ad-shade"></div>'
          + '<div class="xy-ad-copy"><div class="xy-ad-eyebrow">' + esc(copy.eyebrow || '') + '</div>'
          + '<div class="xy-ad-title">' + esc(copy.headline || c.name) + '</div>'
          + '<div class="xy-ad-sub">' + esc(copy.subline || '') + '</div>'
          + '<span class="xy-ad-tag">' + esc(copy.tag || '') + '</span><br>'
          + '<a class="xy-ad-cta" href="/shop/?category=' + encodeURIComponent(slug) + '">' + esc(copy.cta || '进入商城') + ' →</a>'
          + '</div></div>'
          + '<div class="xy-ad-photos" data-xy-strip>' + photos.map(function (u, i) {
            return '<button type="button" class="' + (i === active ? 'on' : '') + '" data-i="' + i + '"><img src="' + esc(u) + '" alt="实拍 ' + (i + 1) + '" onerror="this.parentNode.style.display=\'none\'"></button>';
          }).join('') + '</div>'
          + '<p class="xy-ad-note">主视觉来自照片通道（' + esc(c.hero_source || '') + '）；配置来源 ' + esc(c.config_source === 'settings' ? '中台已保存' : '默认广告文案') + ' · 通道 /api/store/ads → 品类页自动渲染</p>';
        var hero = box.querySelector('[data-xy-hero]');
        var strip = box.querySelector('[data-xy-strip]');
        function setImg(i) {
          active = i; if (hero) hero.src = photos[i];
          if (strip) Array.prototype.forEach.call(strip.querySelectorAll('button'), function (b) { b.className = Number(b.getAttribute('data-i')) === i ? 'on' : ''; });
        }
        if (hero) hero.onerror = function () { if (photos.length > 1) setImg((active + 1) % photos.length); else hero.style.display = 'none'; };
        if (strip) Array.prototype.forEach.call(strip.querySelectorAll('button'), function (b) {
          b.onclick = function () { setImg(Number(b.getAttribute('data-i'))); };
        });
      })
      .catch(function () { /* 接口不可用时保留页面原有内容，不影响访问 */ });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
  else render();
})();
