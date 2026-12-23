/**
 * In-frame picture capture for gallery thumbnails.
 *
 * Runs inside the opaque `sandbox="allow-scripts"` thumbnail frame once the page has settled on
 * screen. It redraws the page as an SVG image, which can neither run script nor reach the network,
 * and posts only the resulting pixels over the bridge port. The host never receives markup.
 *
 * Anything that would not redraw faithfully (embeds, shadow roots, external styles, blank canvases,
 * ...) is refused, and that card simply keeps loading live. Defines `watchForPicture(post)`.
 */
export const THUMBNAIL_CAPTURE_SCRIPT = String.raw`
  var XHTML = "http://www.w3.org/1999/xhtml";
  var PICTURE_WIDTH = 960;
  var EXTERNAL_CSS = /@import|url\(\s*(?!["']?(?:data:|#))/i;
  function unfaithful(why) { throw new Error("thumbnail: " + why); }
  function pictureCss() {
    var out = [];
    for (var i = 0; i < document.styleSheets.length; i += 1) {
      var sheet = document.styleSheets[i];
      if (sheet.disabled) continue;
      var css = Array.prototype.map.call(sheet.cssRules, function (rule) { return rule.cssText; }).join("\n");
      var media = sheet.media && sheet.media.mediaText;
      out.push(media ? "@media " + media + "{" + css + "}" : css);
    }
    var text = out.join("\n");
    if (EXTERNAL_CSS.test(text)) unfaithful("external css");
    // The page's root is not the SVG's root; :where() plus :not() keeps the same specificity.
    return text.replace(/:root\b/g, ":where(html):not(._curio)");
  }
  function isClear(style) {
    return style.backgroundImage === "none" && /^(?:transparent|rgba\(.*,\s*0\))$/.test(style.backgroundColor);
  }
  // At full size, so one small word on a plain page still counts.
  function hasInk(canvas) {
    var probe = document.createElement("canvas");
    probe.width = Math.min(1280, canvas.width);
    probe.height = Math.min(800, canvas.height);
    var ctx = probe.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0);
    var data = new Uint32Array(ctx.getImageData(0, 0, probe.width, probe.height).data.buffer);
    for (var i = 1; i < data.length; i += 1) if (data[i] !== data[0]) return true;
    return false;
  }
  function loadPicture(src, cors) {
    return new Promise(function (resolve, reject) {
      var image = new Image();
      if (cors) image.crossOrigin = "anonymous";
      image.onload = function () { image.decode().then(function () { resolve(image); }, reject); };
      image.onerror = reject;
      image.src = src;
    });
  }
  function inlineImage(source, target) {
    var src = source.currentSrc || source.src;
    target.removeAttribute("srcset");
    target.removeAttribute("loading");
    if (!src) return null;
    if (/^data:/i.test(src)) { target.setAttribute("src", src); return null; }
    return loadPicture(src, true).then(function (image) {
      // Same natural size, so an unsized image lays out exactly as it did.
      if (image.naturalWidth > 1600 || image.naturalHeight > 1600) unfaithful("large image");
      var canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext("2d").drawImage(image, 0, 0);
      target.setAttribute("src", canvas.toDataURL("image/png"));
    });
  }
  function mirrorField(source, target) {
    if (source.localName === "textarea") target.textContent = source.value;
    else if (source.localName === "option") target.toggleAttribute("selected", source.selected);
    else if (source.type === "checkbox" || source.type === "radio") target.toggleAttribute("checked", source.checked);
    else if (source.type !== "file" && source.type !== "password") target.setAttribute("value", source.value);
  }
  function cleanAttributes(node) {
    for (var n = node.attributes.length - 1; n >= 0; n -= 1) {
      var attribute = node.attributes[n];
      // Names such as "@click" or ":class" are legal in HTML and break XML.
      var broken = !attribute.namespaceURI && !/^[A-Za-z_][\w.-]*$/.test(attribute.name);
      if (broken || /^on/i.test(attribute.name)) node.removeAttributeNode(attribute);
      else if (attribute.name === "style" && EXTERNAL_CSS.test(attribute.value)) unfaithful("external css");
    }
  }
  function paintBackdrop(paint, rootHeight) {
    if (EXTERNAL_CSS.test(paint.backgroundImage)) unfaithful("external css");
    var backdrop = document.createElement("div");
    backdrop.style.cssText = "position:absolute;inset:0;z-index:-1";
    backdrop.style.backgroundColor = paint.backgroundColor;
    if (paint.backgroundImage !== "none") {
      backdrop.style.backgroundImage = paint.backgroundImage;
      backdrop.style.backgroundRepeat = paint.backgroundRepeat;
      backdrop.style.backgroundPosition = paint.backgroundPosition;
      backdrop.style.backgroundSize = paint.backgroundSize === "auto" ? "100% " + rootHeight + "px" : paint.backgroundSize;
    }
    return backdrop;
  }
  function drawPicture() {
    var live = document.documentElement;
    var body = document.body;
    var width = window.innerWidth;
    var height = window.innerHeight;
    if (!body || document.compatMode !== "CSS1Compat") unfaithful("quirks mode");
    if (live.querySelector("iframe, object, embed, video, audio, dialog[open], [popover]")) unfaithful("embedded content");
    if (document.adoptedStyleSheets && document.adoptedStyleSheets.length) unfaithful("adopted styles");
    var rootStyle = getComputedStyle(live);
    var rootClear = isClear(rootStyle);
    if (/dark/.test(rootStyle.colorScheme)) unfaithful("dark color scheme");
    var css = pictureCss();
    if (/prefers-color-scheme/.test(css) && matchMedia("(prefers-color-scheme: dark)").matches) unfaithful("color scheme query");
    var clone = live.cloneNode(true);
    var from = live.getElementsByTagName("*");
    var to = clone.getElementsByTagName("*");
    if (from.length > 8000) unfaithful("too large");
    var pending = [];
    var drop = [];
    var canvases = [];
    cleanAttributes(clone);
    for (var i = 0; i < from.length; i += 1) {
      var a = from[i];
      var b = to[i];
      var name = a.localName;
      if (a.shadowRoot || (a.namespaceURI === XHTML && name.indexOf("-") !== -1)) unfaithful("custom element");
      if (a.scrollTop > 0) unfaithful("scrolled");
      if (/^(?:script|noscript|link|style|template|meta|title|base)$/.test(name)) {
        if (a.namespaceURI === XHTML) drop.push(b);
        continue;
      }
      cleanAttributes(b);
      if (name === "img") {
        var job = inlineImage(a, b);
        if (job) pending.push(job);
      } else if (name === "image" || name === "use" || name === "feImage") {
        var href = a.getAttribute("href") || a.getAttribute("xlink:href") || "";
        if (href && !/^(?:#|data:)/i.test(href)) unfaithful("external svg reference");
      } else if (name === "canvas" && a.width && a.height) {
        // A drawing buffer that is already cleared (WebGL) reads back empty.
        if (!hasInk(a)) unfaithful("blank canvas");
        canvases.push([a, b]);
      } else if (/^(?:input|textarea|option)$/.test(name)) mirrorField(a, b);
    }
    canvases.forEach(function (pair) {
      var image = document.createElement("img");
      Array.prototype.forEach.call(pair[1].attributes, function (attribute) { image.setAttribute(attribute.name, attribute.value); });
      image.setAttribute("src", pair[0].toDataURL("image/png"));
      pair[1].replaceWith(image);
    });
    var comments = document.createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
    while (comments.nextNode()) drop.push(comments.currentNode);
    drop.forEach(function (node) { node.remove(); });
    // Only a real root paints its background over the whole viewport, so paint that by hand.
    var backdrop = paintBackdrop(rootClear ? getComputedStyle(body) : rootStyle, live.getBoundingClientRect().height);
    (rootClear ? clone.querySelector("body") : clone).style.setProperty("background", "none", "important");
    var style = document.createElement("style");
    // Finished entrance animations would restart from their first frame; show where they ended.
    style.textContent = css + "\nhtml{height:100%}*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;" +
      "animation-iteration-count:1!important;animation-fill-mode:both!important;transition:none!important}";
    var stage = document.createElement("div");
    stage.style.cssText = "position:relative;isolation:isolate;overflow:hidden;background:#fff;font-size:16px;width:" + width + "px;height:" + height + "px";
    stage.append(style, backdrop, clone);
    return Promise.all(pending).then(function () {
      var markup = new XMLSerializer().serializeToString(stage).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "");
      if (markup.length > 4000000) unfaithful("too large");
      return loadPicture("data:image/svg+xml;charset=utf-8," + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" style="font-size:' + rootStyle.fontSize +
        '"><foreignObject width="' + width + '" height="' + height + '">' + markup + "</foreignObject></svg>"));
    }).then(function (image) {
      var full = document.createElement("canvas");
      full.width = width;
      full.height = height;
      full.getContext("2d").drawImage(image, 0, 0);
      if (!hasInk(full)) unfaithful("blank picture");
      var small = document.createElement("canvas");
      small.width = Math.min(width, PICTURE_WIDTH);
      small.height = Math.round(height * small.width / width);
      var ctx = small.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(full, 0, 0, small.width, small.height);
      return small.toDataURL("image/webp", 0.86);
    });
  }
  // Wait until the page has been on screen, loaded and unchanged for a moment.
  function watchForPicture(post) {
    if (typeof IntersectionObserver !== "function" || typeof MutationObserver !== "function") return;
    var started = Date.now();
    var changed = started;
    var seen = 0;
    var onScreen = new Set();
    var watched = false;
    var mutations = new MutationObserver(function () { changed = Date.now(); });
    mutations.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    var sight = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) onScreen.add(entry.target);
        else onScreen.delete(entry.target);
      });
    });
    var timer = setInterval(function () {
      var now = Date.now();
      if (!watched && document.body) {
        watched = true;
        // A page of only positioned elements has a zero-height root, so watch its children too.
        [document.documentElement].concat(Array.prototype.slice.call(document.body.children, 0, 40)).forEach(function (node) { sight.observe(node); });
      }
      if (onScreen.size && document.visibilityState === "visible" && document.readyState === "complete") seen += 150;
      var moving = document.getAnimations().some(function (animation) {
        return animation.playState === "running" && animation.effect && isFinite(animation.effect.getComputedTiming().endTime);
      });
      if (seen < 900 || ((now - changed < 450 || moving) && now - started < 8000)) return;
      clearInterval(timer);
      mutations.disconnect();
      sight.disconnect();
      var fonts = document.fonts ? document.fonts.ready : Promise.resolve();
      fonts.then(drawPicture).then(post).catch(function () { /* this card keeps loading live */ });
    }, 150);
  }
`;
