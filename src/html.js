/**
 * @file HTML / URL 解析辅助（搜索引擎适配器共用）。
 *
 * 职责：
 * - 实体解码、去标签、文本清洗；
 * - 相对 URL 补全；
 * - 解码各引擎的跳转链接（DDG `uddg`、Bing `ck/a`、Google `/url?q=`、百度/搜狗/360 中转）；
 * - 判断无法在离线解码的“不透明跳转”（只能靠页面 DOM 属性拿到真实 URL 时返回 null）。
 *
 * 零依赖：只使用 JS 内置能力；无顶层副作用；纯 ESM。
 */

/** 常见 HTML 命名实体（够用即可，避免引入第三方依赖）。 */
const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  laquo: '\u00ab',
  raquo: '\u00bb',
  middot: '\u00b7',
  bull: '\u2022',
  deg: '\u00b0',
  times: '\u00d7',
  divide: '\u00f7',
  plusmn: '\u00b1',
  frac12: '\u00bd',
  sup2: '\u00b2',
  sup3: '\u00b3',
  micro: '\u00b5',
  para: '\u00b6',
  sect: '\u00a7',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  larr: '\u2190',
  rarr: '\u2192',
  uarr: '\u2191',
  darr: '\u2193',
});

/**
 * 解码 HTML 实体（命名 + 十进制/十六进制数字实体）。未知命名实体原样保留。
 * @param {string} input
 * @returns {string}
 */
export function decodeHtmlEntities(input) {
  if (typeof input !== 'string' || input.indexOf('&') === -1) return input ?? '';
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (m, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    const named = NAMED_ENTITIES[body];
    return named !== undefined ? named : m;
  });
}

/**
 * 去掉标签（保留标签之间的空白分隔），并做实体解码。不处理 script/style 内容。
 * @param {string} html
 * @returns {string}
 */
export function stripTags(html) {
  if (!html) return '';
  return decodeHtmlEntities(
    String(html)
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<\/?(?:br|p|div|li|h[1-6]|section|article|tr|td|th)\b[^>]*>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从 HTML 片段得到干净的单行文本。
 * @param {string} html
 * @returns {string}
 */
export function cleanText(html) {
  if (!html) return '';
  // 有些 SPA（如 Startpage 新版）会把 <style>/<img> 标记当作文本塞进标题里，先剔除。
  const preprocessed = String(html)
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ');
  return stripTags(preprocessed)
    .replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 把 href 解析为绝对 http(s) URL；无法解析时返回 null（非 http(s) 协议一律 null）。
 * @param {string|null|undefined} href
 * @param {string} [base]
 * @returns {string|null}
 */
export function absoluteUrl(href, base) {
  if (!href) return null;
  let raw = decodeHtmlEntities(String(href).trim());
  if (!raw || raw === '#' || raw.startsWith('javascript:') || raw.startsWith('mailto:')) return null;
  if (raw.startsWith('//')) raw = 'https:' + raw;
  try {
    const url = new URL(raw, base || undefined);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * 取 URL 的 host（小写，去掉默认端口）。
 * @param {string} url
 * @returns {string}
 */
export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * host 是否属于某域名（含子域）。
 * @param {string} url
 * @param {string} domain 例如 'bing.com'
 * @returns {boolean}
 */
export function hostMatches(url, domain) {
  const h = hostOf(url);
  return h === domain || h.endsWith('.' + domain);
}

/**
 * 从 URL 查询串中取第一个非空参数值。
 * @param {URL} url
 * @param {string[]} names
 * @returns {string|null}
 */
function firstParam(url, names) {
  for (const name of names) {
    const value = url.searchParams.get(name);
    if (value) return value;
  }
  return null;
}

/**
 * base64url → UTF-8 字符串；失败返回 null。
 * @param {string} s
 * @returns {string|null}
 */
function base64UrlDecode(s) {
  if (!s) return null;
  try {
    let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    return Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * DuckDuckGo 跳转解包：`//duckduckgo.com/l/?uddg=<encoded>`。
 * @param {string} href
 * @param {string} [base]
 * @returns {string|null} 真实 URL；不是 DDG 跳转时原样补全返回
 */
export function decodeDuckDuckGoUrl(href, base = 'https://html.duckduckgo.com/') {
  const abs = absoluteUrl(href, base);
  if (!abs) return null;
  let url;
  try {
    url = new URL(abs);
  } catch {
    return abs;
  }
  if (!hostMatches(abs, 'duckduckgo.com')) return abs;
  const path = url.pathname;
  if (path.startsWith('/l/')) {
    const uddg = firstParam(url, ['uddg']);
    if (uddg) {
      const decoded = absoluteUrl(uddg);
      if (decoded) return decoded;
    }
    return null;
  }
  return abs;
}

/**
 * Bing 跳转解包：
 * - `https://www.bing.com/ck/a?...&u=a1<base64url>`（u 以 `a1` 前缀表示 base64url 编码）；
 * - 少数/旧版 `?u=<encoded>`。
 * @param {string} href
 * @param {string} [base]
 * @returns {string|null}
 */
export function decodeBingUrl(href, base = 'https://www.bing.com/') {
  const abs = absoluteUrl(href, base);
  if (!abs) return null;
  let url;
  try {
    url = new URL(abs);
  } catch {
    return abs;
  }
  if (!hostMatches(abs, 'bing.com')) return abs;
  if (url.pathname.includes('/ck/a')) {
    const u = firstParam(url, ['u']);
    if (!u) return null;
    if (u.startsWith('a1')) {
      const decoded = base64UrlDecode(u.slice(2));
      const target = decoded ? absoluteUrl(decoded) : null;
      if (target) return target;
    }
    const plain = absoluteUrl(u);
    if (plain) return plain;
    return null;
  }
  // /aclick?、/link? 等其它中转：尝试常见参数
  if (/\/(aclick|link|images\/search)/.test(url.pathname)) {
    const candidate = firstParam(url, ['u', 'url', 'target']);
    if (candidate) {
      const target = absoluteUrl(candidate);
      if (target) return target;
    }
  }
  return abs;
}

/**
 * Google 跳转解包：`/url?q=`、`/url?url=`，以及 `?q=https://...` 形式。
 * @param {string} href
 * @param {string} [base]
 * @returns {string|null}
 */
export function decodeGoogleUrl(href, base = 'https://www.google.com/') {
  const abs = absoluteUrl(href, base);
  if (!abs) return null;
  let url;
  try {
    url = new URL(abs);
  } catch {
    return abs;
  }
  if (!hostMatches(abs, 'google.com') && !hostMatches(abs, 'googleusercontent.com')) return abs;
  if (url.pathname === '/url' || url.pathname.endsWith('/url')) {
    const q = firstParam(url, ['q', 'url', 'u']);
    if (!q) return null;
    const target = absoluteUrl(q);
    if (target) return target;
    return null;
  }
  // google.com/search 自身的链接（极少见）——当作引擎内链丢弃
  if (url.pathname.startsWith('/search')) return null;
  return abs;
}

/**
 * 百度跳转解包：`www.baidu.com/link?url=`（不透明，返回 null）；
 * `m.baidu.com/from=...`（不透明，返回 null）；`baijiahao` 等站内链接保留。
 * 真正的目标 URL 通常来自页面 `data-log` 的 `mu` 字段，见 parse。
 * @param {string} href
 * @param {string} [base]
 * @returns {string|null}
 */
export function decodeBaiduUrl(href, base = 'https://www.baidu.com/') {
  const abs = absoluteUrl(href, base);
  if (!abs) return null;
  if (!hostMatches(abs, 'baidu.com')) return abs;
  const url = new URL(abs);
  if (url.pathname === '/link' || url.pathname.startsWith('/from=') || url.pathname === '/s') {
    const candidate = firstParam(url, ['url', 'target']);
    if (candidate) {
      const target = absoluteUrl(candidate);
      if (target) return target;
    }
    return null;
  }
  return abs;
}

/**
 * 判断一个 URL 是否为“引擎自身的跳转壳”（无法当作结果 URL 使用）。
 * @param {string} url
 * @param {string} engineId
 * @returns {boolean}
 */
export function isEngineSelfUrl(url, engineId) {
  if (!url) return true;
  const map = {
    duckduckgo: ['duckduckgo.com'],
    bing: ['bing.com'],
    google: ['google.com', 'googleusercontent.com'],
    brave: ['search.brave.com', 'brave.com'],
    mojeek: ['mojeek.com'],
    startpage: ['startpage.com'],
    baidu: ['baidu.com'],
  };
  const domains = map[engineId] || [];
  return domains.some((d) => hostMatches(url, d));
}

/**
 * 从字符串里取第一个 JSON 对象/数组（用于 HTML 属性中的 JSON，先做实体解码）。
 * @param {string} text 例如 `{"mu":"https://..."}`
 * @returns {any|null}
 */
export function parseJsonLoose(text) {
  if (!text) return null;
  const s = decodeHtmlEntities(String(text)).trim();
  const start = s.search(/[\[{]/);
  if (start === -1) return null;
  const end = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (end <= start) return null;
  const candidate = s.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    try {
      // 常见：单引号 / &quot; 已处理；再尝试把裸控制字符去掉
      return JSON.parse(candidate.replace(/[\u0000-\u001f]/g, ' '));
    } catch {
      return null;
    }
  }
}

/**
 * 从 HTML 属性里提取某个属性值（不依赖 DOM）。
 * @param {string} attrs 标签属性串
 * @param {string} name 属性名（大小写不敏感）
 * @returns {string|null}
 */
export function attrOf(attrs, name) {
  if (!attrs) return null;
  const re = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i');
  const m = re.exec(attrs);
  if (!m) return null;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

/**
 * 拆分 HTML 为块（用起始标记切分），每块包含起始标记之后的片段。
 * @param {string} html
 * @param {RegExp} startRe 匹配块的起始标签（全局）
 * @returns {string[]}
 */
export function splitBlocks(html, startRe) {
  const out = [];
  startRe.lastIndex = 0;
  let m;
  let last = -1;
  while ((m = startRe.exec(html))) {
    if (last !== -1) out.push(html.slice(last, m.index));
    last = m.index;
    if (m.index === startRe.lastIndex) startRe.lastIndex++; // 防止零宽匹配死循环
  }
  if (last !== -1) out.push(html.slice(last));
  return out;
}
