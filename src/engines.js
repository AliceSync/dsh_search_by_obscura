/**
 * @file 搜索引擎注册表（7 个引擎适配器）。
 *
 * 每个引擎对象形状（见 CONTRACT.md 模块三）：
 *   { id, label:{en,zh}, home, buildUrl(query, limit), parse(html, ctx), obscura: { evalExpr } | { dump } }
 *
 * `parse` 负责：解跳转链接 / 相对 URL 补全、过滤广告、识别人机验证与空壳页；
 * `obscura.evalExpr` 是页面内 JS 表达式，返回 JSON 数组，元素 {title,url,snippet}。
 *
 * 设计约束：
 * - 零依赖（不 import node: 之外的模块；实际本文件无 import）；
 * - 无顶层副作用（不联网、不读文件）；
 * - 纯 ESM，具名导出。
 *
 * 真实页面夹具见 `../fixtures/`，离线单测见 `../test/engines.test.mjs`。
 */

import {
  absoluteUrl,
  attrOf,
  cleanText,
  decodeBaiduUrl,
  decodeBingUrl,
  decodeDuckDuckGoUrl,
  decodeGoogleUrl,
  decodeHtmlEntities,
  hostMatches,
  isEngineSelfUrl,
  parseJsonLoose,
  splitBlocks,
  stripTags,
} from './html.js';

/** @typedef {{ title: string, url: string, snippet?: string }} SearchResult */
/** @typedef {{ results: SearchResult[], challenge: boolean, reason?: string }} ParseResult */
/** @typedef {{ url?: string, status?: number, headers?: Record<string,string> }} ParseContext */
/**
 * @typedef {object} EngineObscura
 * @property {string} [evalExpr] 页面内执行的 JS 表达式，返回 JSON 数组（元素 {title,url,snippet}）
 * @property {'html'} [dump]    没有 evalExpr 时用 Obscura 取 HTML 再走 parse
 * @property {string} [waitUntil] 覆盖 runSearch.obscura.waitUntil（如 'networkidle0'）
 * @property {number} [waitSeconds] 覆盖 runSearch.obscura.waitSeconds
 * @property {number} [timeoutSeconds] 覆盖 runSearch.obscura.timeoutSeconds（单引擎上限）
 * @property {number} [obscuraPriority] Obscura 调度优先级（大者先跑；不影响合并顺序）。
 *           用于让“Obscura 有机会成功”的引擎在总时长预算内先执行。
 */
/**
 * @typedef {object} Engine
 * @property {string} id
 * @property {{en:string, zh:string}} label
 * @property {string} home
 * @property {(query: string, limit: number) => string} buildUrl
 * @property {(html: string, ctx?: ParseContext) => ParseResult} parse
 * @property {EngineObscura} obscura
 */

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

/** @type {Record<string, RegExp>} 通用人机验证/反爬特征（小写匹配）。 */
const CHALLENGE_PATTERNS = Object.freeze({
  cloudflare: /just a moment\.\.\.|cf-challenge|cf_chl_|cf-mitigated|checking your browser|attention required!?\s*\|\s*cloudflare/i,
  captcha: /captcha|recaptcha|hcaptcha|altcha|not a robot|verify (?:that )?you are (?:a )?human|complete the (?:following )?challenge|are you a robot|人机验证|安全验证|验证码/i,
  'rate-limit': /too many requests|rate[ -]?limit|访问过于频繁|请求过于频繁|请稍后再试/i,
  'js-required': /enable javascript|javascript is required|please enable javascript|needs javascript|requires javascript|javascript is disabled/i,
  consent: /before you continue|consent\.google\.com|agree to the use of cookies|cookie consent|同意并继续|接受所有|我同意/i,
  'unusual-traffic': /unusual traffic|systems have detected|异常流量|检测到异常/i,
  anubis: /anubis|verifying your request|calculating\.\.\.|difficulty:\s*\d/i,
});

/**
 * 通用挑战页检测（各引擎 parse 在自身特征检测后再调用）。
 * @param {string} html
 * @param {{status?: number}} [ctx]
 * @returns {string|null} reason 或 null
 */
export function detectCommonChallenge(html, ctx = {}) {
  const status = ctx.status || 0;
  if (status === 429) return 'rate-limit';
  if (status === 403) return 'access-denied';
  if (status === 401) return 'access-denied';
  if (status === 503 && /cloudflare/i.test(html || '')) return 'cloudflare';
  const text = typeof html === 'string' ? html : '';
  if (!text) return 'empty-shell';
  const head = text.slice(0, 300000); // 特征几乎都在前部；避免大页面全量扫描
  // 先看高置信度特征
  if (CHALLENGE_PATTERNS.anubis.test(head)) return 'anubis';
  if (CHALLENGE_PATTERNS.cloudflare.test(head)) return 'cloudflare';
  if (CHALLENGE_PATTERNS['unusual-traffic'].test(head)) return 'unusual-traffic';
  if (CHALLENGE_PATTERNS['js-required'].test(head)) return 'js-required';
  if (CHALLENGE_PATTERNS.captcha.test(head)) return 'captcha';
  if (CHALLENGE_PATTERNS.consent.test(head)) return 'consent';
  return null;
}

/**
 * 构造并校验一条结果；无效时返回 null。
 * @param {string} title
 * @param {string|null} url
 * @param {string} [snippet]
 * @param {{engineId?: string, allowSelfHosts?: string[]}} [opts]
 * @returns {SearchResult|null}
 */
export function makeResult(title, url, snippet, opts = {}) {
  const cleanTitle = cleanText(title || '');
  const abs = absoluteUrl(url || '');
  if (!cleanTitle || !abs) return null;
  if (opts.engineId && isEngineSelfUrl(abs, opts.engineId)) return null;
  const cleanSnippet = cleanText(snippet || '');
  return cleanSnippet ? { title: cleanTitle, url: abs, snippet: cleanSnippet } : { title: cleanTitle, url: abs };
}

/**
 * 去重并过滤无效项。
 * @param {Array<SearchResult|null>} items
 * @returns {SearchResult[]}
 */
function compactResults(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || !item.url || !item.title) continue;
    const key = item.url.replace(/#.*$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * 判断块是否广告（按 class/data 属性启发式）。
 * @param {string} block
 * @param {RegExp} adRe
 * @returns {boolean}
 */
function isAdBlock(block, adRe) {
  const startTag = /^<[^>]*>/.exec(block);
  const attrs = startTag ? startTag[0] : '';
  return adRe.test(attrs) || /data-(?:is-)?ad(?:vert)?\s*=|class="[^"]*(?:\bad\b|ads?[-_])/i.test(attrs);
}

/**
 * 提取页面标题（用于空壳页判定辅助）。
 * @param {string} html
 * @returns {string}
 */
function pageTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || '');
  return m ? cleanText(m[1]) : '';
}

/**
 * 引擎自身搜索结果页的特征片段（用于区分“0 结果”与“空白/错误页”）。
 * @param {string} html
 * @param {number} minLen
 * @returns {boolean}
 */
function looksLikeShell(html, minLen) {
  return !html || html.length < minLen;
}

/* ------------------------------------------------------------------ */
/* DuckDuckGo                                                          */
/* ------------------------------------------------------------------ */

const DDG_EVAL = String.raw`(function(){
  var out=[];
  var blocks=document.querySelectorAll('div.result');
  for(var i=0;i<blocks.length;i++){
    var b=blocks[i];
    var cn=' '+String(b.className||'')+' ';
    if(/\s(ad|ad--|result--ad)\s/.test(cn)) continue;
    var a=b.querySelector('a.result__a');
    if(!a) continue;
    var href=a.getAttribute('href')||'';
    var url=href;
    try{
      var u=new URL(href,location.href);
      var p=u.searchParams.get('uddg');
      url=p||u.href;
    }catch(e){}
    if(!/^https?:\/\//.test(url)) continue;
    var sn=b.querySelector('.result__snippet');
    out.push({title:(a.textContent||'').trim(),url:url,snippet:sn?(sn.textContent||'').trim():''});
  }
  return JSON.stringify(out);
})()`;

/** @type {import('./engines.js').Engine} */
const duckduckgo = {
  id: 'duckduckgo',
  label: { en: 'DuckDuckGo', zh: 'DuckDuckGo' },
  home: 'https://duckduckgo.com',
  /** @param {string} query @param {number} [_limit] @returns {string} */
  buildUrl(query, _limit) {
    // 注意：不要附带 `&kl=wt-wt` 等区域参数——实测该参数会触发 DDG bot challenge
    // （返回 “Unfortunately, bots use DuckDuckGo too”）；裸 q 参数在 Obscura 下可稳定出结果。
    return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  },
  /**
   * @param {string} html
   * @param {ParseContext} [ctx]
   * @returns {ParseResult}
   */
  parse(html, ctx = {}) {
    const text = html || '';
    const status = ctx.status || 0;
    if (status === 202 || /Unfortunately, bots use DuckDuckGo too|anomaly-modal|challenge-form|Please complete the following challenge/i.test(text)) {
      return { results: [], challenge: true, reason: status === 202 ? 'anomaly-detected' : 'captcha' };
    }
    const common = detectCommonChallenge(text, ctx);
    if (common) return { results: [], challenge: true, reason: common };
    const blocks = splitBlocks(text, /<div\s+class="result results_links/g);
    /** @type {Array<SearchResult|null>} */
    const items = [];
    for (const block of blocks) {
      if (isAdBlock(block, /result--ad|\bad\b/i)) continue;
      const anchor = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      if (!anchor) continue;
      const url = decodeDuckDuckGoUrl(anchor[1], ctx.url || 'https://html.duckduckgo.com/');
      const snippetMatch =
        /<(?:a|div|span)[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(block);
      items.push(makeResult(anchor[2], url, snippetMatch ? snippetMatch[1] : '', { engineId: 'duckduckgo' }));
    }
    const results = compactResults(items);
    if (results.length === 0) {
      if (looksLikeShell(text, 500) || /<title>\s*DuckDuckGo\s*<\/title>/i.test(text)) {
        return { results: [], challenge: true, reason: 'empty-shell' };
      }
      return { results: [], challenge: false };
    }
    return { results, challenge: false };
  },
  obscura: { evalExpr: DDG_EVAL, waitUntil: 'networkidle0', waitSeconds: 1, obscuraPriority: 100 },
};

/* ------------------------------------------------------------------ */
/* Bing                                                                */
/* ------------------------------------------------------------------ */

const BING_EVAL = String.raw`(function(){
  function b64u(s){
    try{
      s=String(s).replace(/-/g,'+').replace(/_/g,'/');
      while(s.length%4) s+='=';
      var bin=atob(s),out='';
      for(var i=0;i<bin.length;i++) out+=String.fromCharCode(bin.charCodeAt(i));
      return decodeURIComponent(escape(out));
    }catch(e){return null;}
  }
  function realUrl(href){
    if(!href) return null;
    try{
      var u=new URL(href,location.href);
      if(/bing\.com$/.test(u.hostname)&&u.pathname.indexOf('/ck/a')===0){
        var p=u.searchParams.get('u');
        if(p&&p.indexOf('a1')===0) return b64u(p.slice(2));
        return null;
      }
      if(u.hostname.indexOf('bing.com')>=0&&/^\/(aclick|link)/.test(u.pathname)){
        var q=u.searchParams.get('u')||u.searchParams.get('url');
        if(q) return q;
      }
      return u.href;
    }catch(e){return null;}
  }
  var out=[];
  var blocks=document.querySelectorAll('#b_results > li.b_algo');
  for(var i=0;i<blocks.length;i++){
    var b=blocks[i];
    var cn=String(b.className||'');
    if(/b_ad/.test(cn)) continue;
    var a=b.querySelector('h2 a')||b.querySelector('a.tilk')||b.querySelector('a[href]');
    if(!a) continue;
    var url=realUrl(a.getAttribute('href'));
    if(!url||!/^https?:/.test(url)) continue;
    var sn=b.querySelector('.b_caption p, p.b_lineclamp1, p.b_lineclamp2, p.b_lineclamp3, .b_snippet');
    out.push({title:(a.textContent||'').trim(),url:url,snippet:sn?(sn.textContent||'').trim():''});
  }
  return JSON.stringify(out);
})()`;

/** @type {import('./engines.js').Engine} */
const bing = {
  id: 'bing',
  label: { en: 'Bing', zh: '必应' },
  home: 'https://www.bing.com',
  /** @param {string} query @param {number} limit @returns {string} */
  buildUrl(query, limit) {
    const count = Number.isFinite(limit) && limit > 0 ? `&count=${Math.min(Math.max(limit, 5), 50)}` : '';
    return `https://www.bing.com/search?q=${encodeURIComponent(query)}${count}`;
  },
  /**
   * @param {string} html
   * @param {ParseContext} [ctx]
   * @returns {ParseResult}
   */
  parse(html, ctx = {}) {
    const text = html || '';
    if (/unusual traffic|verify you are human|b_captcha|id="b_captcha"|\/challenge\/|captcha/i.test(text.slice(0, 200000))) {
      return { results: [], challenge: true, reason: 'captcha' };
    }
    const common = detectCommonChallenge(text, ctx);
    if (common) return { results: [], challenge: true, reason: common };
    const blocks = splitBlocks(text, /<li\s+class="b_algo"/g);
    /** @type {Array<SearchResult|null>} */
    const items = [];
    for (const block of blocks) {
      const startTag = /^<li[^>]*>/.exec(block);
      if (startTag && /\bb_ad\b|class="[^"]*\bad\b/i.test(startTag[0])) continue;
      const h2 = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      const tilk = h2 || /<a[^>]*class="tilk"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      if (!tilk) continue;
      const url = decodeBingUrl(tilk[1], ctx.url || 'https://www.bing.com/');
      const caption =
        /<div[^>]*class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
        /<p[^>]*class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
        /<div[^>]*class="b_snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
      items.push(makeResult(tilk[2], url, caption ? caption[1] : '', { engineId: 'bing' }));
    }
    const results = compactResults(items);
    if (results.length === 0) {
      if (looksLikeShell(text, 1500) || (!/id="b_results"/.test(text) && !/b_algo/.test(text))) {
        return { results: [], challenge: true, reason: 'empty-shell' };
      }
      return { results: [], challenge: false };
    }
    return { results, challenge: false };
  },
  obscura: { evalExpr: BING_EVAL , obscuraPriority: 50 },
};

/* ------------------------------------------------------------------ */
/* Google                                                              */
/* ------------------------------------------------------------------ */

const GOOGLE_EVAL = String.raw`(function(){
  function realUrl(href){
    if(!href) return null;
    try{
      var u=new URL(href,location.href);
      if(/google\.(com|com\.[a-z]{2}|co\.[a-z]{2})$/.test(u.hostname)){
        if(u.pathname==='/url'){
          var q=u.searchParams.get('q')||u.searchParams.get('url');
          if(q) return q;
          return null;
        }
        if(u.pathname.indexOf('/search')===0||u.pathname.indexOf('/httpservice')===0) return null;
      }
      return u.href;
    }catch(e){return null;}
  }
  var out=[];
  var blocks=document.querySelectorAll('div.MjjYud, div.g, div.Gx5Zad');
  for(var i=0;i<blocks.length;i++){
    var b=blocks[i];
    if(b.querySelector('div.MjjYud, div.g')) continue;
    var h3=b.querySelector('h3');
    if(!h3) continue;
    var a=h3.closest('a')||b.querySelector('a[href]');
    if(!a) continue;
    var url=realUrl(a.getAttribute('href'));
    if(!url||!/^https?:/.test(url)) continue;
    var sn=b.querySelector('.VwiC3b, .IsZvec, span.aCOpRe, div[data-sncf]');
    out.push({title:(h3.textContent||'').trim(),url:url,snippet:sn?(sn.textContent||'').trim():''});
  }
  return JSON.stringify(out);
})()`;

/** @type {import('./engines.js').Engine} */
const google = {
  id: 'google',
  label: { en: 'Google', zh: '谷歌' },
  home: 'https://www.google.com',
  /** @param {string} query @param {number} limit @returns {string} */
  buildUrl(query, limit) {
    const num = Number.isFinite(limit) && limit > 0 ? `&num=${Math.min(Math.max(limit, 10), 100)}` : '';
    return `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en${num}`;
  },
  /**
   * @param {string} html
   * @param {ParseContext} [ctx]
   * @returns {ParseResult}
   */
  parse(html, ctx = {}) {
    const text = html || '';
    if (/Our systems have detected unusual traffic|unusual traffic from your computer network/i.test(text.slice(0, 200000))) {
      return { results: [], challenge: true, reason: 'unusual-traffic' };
    }
    if (/httpservice\/retry\/enablejs|Please click here if you are not redirected|enable javascript on your web browser/i.test(text.slice(0, 200000))) {
      return { results: [], challenge: true, reason: 'js-required' };
    }
    if (/consent\.google\.com|Before you continue to Google/i.test(text.slice(0, 200000))) {
      return { results: [], challenge: true, reason: 'consent' };
    }
    const common = detectCommonChallenge(text, ctx);
    if (common) return { results: [], challenge: true, reason: common };
    /** @type {Array<SearchResult|null>} */
    const items = [];
    const base = ctx.url || 'https://www.google.com/';
    const snippetFrom = (block) => {
      const m =
        /<span[^>]*class="st"[^>]*>([\s\S]*?)<\/span>/i.exec(block) ||
        /<div[^>]*class="[^"]*(?:VwiC3b|IsZvec|aCOpRe)[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block) ||
        /<span[^>]*class="[^"]*(?:VwiC3b|aCOpRe)[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block) ||
        /<div[^>]*class="s"[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i.exec(block);
      return m ? m[1] : '';
    };
    // 经典 SERP：<div class="g"> 结果块（2018/2020 及多数无 JS 输出）
    const blocks = splitBlocks(text, /<div class="g"/g);
    for (const block of blocks) {
      const a =
        // 2020：<a href=...><div...><h3>title</h3></a>
        /<a[^>]*href="([^"]+)"[^>]*>[\s\S]{0,800}?<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(block) ||
        // 2018：<h3><a href=...>title</a></h3>
        /<h3[^>]*>[\s\S]{0,600}?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,200}?<\/h3>/i.exec(block);
      if (!a) continue;
      const url = decodeGoogleUrl(a[1], base);
      items.push(makeResult(a[2], url, snippetFrom(block), { engineId: 'google' }));
    }
    // 新版标记：<div class="MjjYud"> ... <a ...><h3 ...>  （h3 可能包在多层里）
    if (items.length === 0) {
      const h3Re = /<h3[^>]*>([\s\S]*?)<\/h3>/gi;
      let m;
      while ((m = h3Re.exec(text))) {
        const before = text.slice(Math.max(0, m.index - 1200), m.index);
        const a = /[\s\S]*<a[^>]*href="([^"]+)"[^>]*>/i.exec(before);
        if (!a) continue;
        const url = decodeGoogleUrl(a[1], base);
        items.push(makeResult(m[1], url, '', { engineId: 'google' }));
      }
    }
    const results = compactResults(items);
    if (results.length === 0) {
      // 无结果时 Google 常返回 JS 重定向壳或极短页
      if (looksLikeShell(text, 1200) || /Please click here if you are not redirected/i.test(text)) {
        return { results: [], challenge: true, reason: 'js-required' };
      }
      return { results: [], challenge: false };
    }
    return { results, challenge: false };
  },
  obscura: { evalExpr: GOOGLE_EVAL , obscuraPriority: 10 },
};

/* ------------------------------------------------------------------ */
/* Brave Search                                                        */
/* ------------------------------------------------------------------ */

const BRAVE_EVAL = String.raw`(function(){
  var out=[];
  var blocks=document.querySelectorAll('div.snippet[data-type="web"], div[data-type="web"], div.result');
  for(var i=0;i<blocks.length;i++){
    var b=blocks[i];
    var a=b.querySelector('a.heading-serpresult[href], a[data-testid="result-title-a"][href], a[href^="http"]');
    if(!a) continue;
    var url=a.href;
    if(!url||/search\.brave\.com/.test(url)) continue;
    var sn=b.querySelector('.snippet-description, .snippet-content, .snippet-description-container');
    out.push({title:(a.textContent||'').trim(),url:url,snippet:sn?(sn.textContent||'').trim():''});
  }
  if(!out.length){
    var as=document.querySelectorAll('a.heading-serpresult[href], a[data-testid="result-title-a"][href]');
    for(var j=0;j<as.length;j++){
      var u=as[j].href;
      if(!u||/search\.brave\.com/.test(u)) continue;
      out.push({title:(as[j].textContent||'').trim(),url:u,snippet:''});
    }
  }
  return JSON.stringify(out);
})()`;

/** @type {import('./engines.js').Engine} */
const brave = {
  id: 'brave',
  label: { en: 'Brave Search', zh: 'Brave 搜索' },
  home: 'https://search.brave.com',
  /** @param {string} query @param {number} [_limit] @returns {string} */
  buildUrl(query, _limit) {
    return `https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`;
  },
  /**
   * @param {string} html
   * @param {ParseContext} [ctx]
   * @returns {ParseResult}
   */
  parse(html, ctx = {}) {
    const text = html || '';
    if ((ctx.status || 0) === 429) return { results: [], challenge: true, reason: 'rate-limit' };
    if (/Your request has been flagged as being suspicious|captcha for you|schedule a captcha|not a robot/i.test(text.slice(0, 200000))) {
      return { results: [], challenge: true, reason: 'captcha' };
    }
    const common = detectCommonChallenge(text, ctx);
    if (common) return { results: [], challenge: true, reason: common };
    /** @type {Array<SearchResult|null>} */
    const items = [];
    const blocks = splitBlocks(text, /<div[^>]*class="[^"]*snippet[^"]*"[^>]*data-type="web"/g);
    const source = blocks.length ? blocks : splitBlocks(text, /<div[^>]*data-type="web"/g);
    for (const block of source) {
      const anchor =
        /<a[^>]*class="[^"]*heading-serpresult[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
        /<a[^>]*data-testid="result-title-a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
        /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      if (!anchor) continue;
      const snippetMatch =
        /<div[^>]*class="[^"]*snippet-description[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block) ||
        /<div[^>]*class="[^"]*snippet-content[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
      items.push(makeResult(anchor[2], decodeHtmlEntities(anchor[1]), snippetMatch ? snippetMatch[1] : '', { engineId: 'brave' }));
    }
    const results = compactResults(items).filter((r) => !hostMatches(r.url, 'brave.com'));
    if (results.length === 0) {
      if (looksLikeShell(text, 2000)) return { results: [], challenge: true, reason: 'empty-shell' };
      return { results: [], challenge: false };
    }
    return { results, challenge: false };
  },
  obscura: { evalExpr: BRAVE_EVAL , obscuraPriority: 20 },
};

/* ------------------------------------------------------------------ */
/* Mojeek                                                              */
/* ------------------------------------------------------------------ */

const MOJEEK_EVAL = String.raw`(function(){
  var out=[];
  var blocks=document.querySelectorAll('ul.results-standard > li, div.results-standard li, main li');
  for(var i=0;i<blocks.length;i++){
    var b=blocks[i];
    var a=b.querySelector('a.title[href], h2 a[href], a[href^="http"]');
    if(!a) continue;
    var url=a.href;
    if(!url||/mojeek\.com/.test(url)) continue;
    var sn=b.querySelector('p.s, p[class*="s"], span.summary, p');
    out.push({title:(a.textContent||'').trim(),url:url,snippet:sn?(sn.textContent||'').trim():''});
  }
  return JSON.stringify(out);
})()`;

/** @type {import('./engines.js').Engine} */
const mojeek = {
  id: 'mojeek',
  label: { en: 'Mojeek', zh: 'Mojeek' },
  home: 'https://www.mojeek.com',
  /** @param {string} query @param {number} [_limit] @returns {string} */
  buildUrl(query, _limit) {
    return `https://www.mojeek.com/search?q=${encodeURIComponent(query)}`;
  },
  /**
   * @param {string} html
   * @param {ParseContext} [ctx]
   * @returns {ParseResult}
   */
  parse(html, ctx = {}) {
    const text = html || '';
    if (/<title>\s*Captcha\s*<\/title>|JavaScript is required to complete this challenge|altcha/i.test(text.slice(0, 100000))) {
      return { results: [], challenge: true, reason: 'captcha' };
    }
    const common = detectCommonChallenge(text, ctx);
    if (common) return { results: [], challenge: true, reason: common };
    // 结果区：ul.results-standard 或 ul.results
    const ulMatch = /<ul[^>]*class="[^"]*(?:results-standard|results)[^"]*"[^>]*>([\s\S]*?)<\/ul>/i.exec(text);
    const region = ulMatch ? ulMatch[1] : text;
    /** @type {Array<SearchResult|null>} */
    const items = [];
    const blocks = splitBlocks(region, /<li\b/g);
    for (const block of blocks) {
      const anchor =
        /<a[^>]*class="[^"]*title[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
        /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
        /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      if (!anchor) continue;
      const snippet =
        /<p[^>]*class="s"[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
        /<span[^>]*class="[^"]*summary[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block) ||
        /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
      items.push(makeResult(anchor[2], decodeHtmlEntities(anchor[1]), snippet ? snippet[1] : '', { engineId: 'mojeek' }));
    }
    const results = compactResults(items);
    if (results.length === 0) {
      if (looksLikeShell(text, 1000)) return { results: [], challenge: true, reason: 'empty-shell' };
      return { results: [], challenge: false };
    }
    return { results, challenge: false };
  },
  obscura: { evalExpr: MOJEEK_EVAL , obscuraPriority: 20 },
};

/* ------------------------------------------------------------------ */
/* Startpage                                                           */
/* ------------------------------------------------------------------ */

const STARTPAGE_EVAL = String.raw`(function(){
  function realUrl(href){
    if(!href) return null;
    try{
      var u=new URL(href,location.href);
      if(/startpage\.com$/.test(u.hostname)&&/^\/(sp|do)\/search/.test(u.pathname)) return null;
      return u.href;
    }catch(e){return null;}
  }
  function txt(el){
    if(!el) return '';
    var t=String(el.textContent||'');
    // 新版 Startpage 的标题 anchor 里含 emotion <style>/<img> 标记文本
    t=t.replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<[^>]*>/g,' ');
    t=t.replace(/\s+/g,' ').trim();
    if(t) return t;
    // 标题文本为空时才退回属性（title 属性通常是 URL，不应优先）
    var attr=el.getAttribute&&el.getAttribute('aria-label');
    if(attr&&!/^https?:\/\//.test(attr)) return String(attr).replace(/\s+/g,' ').trim();
    return '';
  }
  var out=[];
  var seen={};
  var blocks=document.querySelectorAll('div.result, div.w-gl__result, div.w-gl__result-item');
  for(var i=0;i<blocks.length;i++){
    var b=blocks[i];
    var a=b.querySelector('a.result-title[href], a.result-link[href], a.w-gl__result-title[href], a[href^="http"]');
    if(!a) continue;
    var url=realUrl(a.getAttribute('href'));
    if(!url||!/^https?:/.test(url)||seen[url]) continue;
    var title=txt(a);
    if(!title){
      var h=b.querySelector('h2, h3');
      title=txt(h);
    }
    if(!title) continue;
    seen[url]=1;
    var sn=b.querySelector('p.description, .description, .w-gl__description');
    out.push({title:title,url:url,snippet:sn?txt(sn):''});
  }
  return JSON.stringify(out);
})()`;

/** @type {import('./engines.js').Engine} */
const startpage = {
  id: 'startpage',
  label: { en: 'Startpage', zh: 'Startpage' },
  home: 'https://www.startpage.com',
  /** @param {string} query @param {number} [_limit] @returns {string} */
  buildUrl(query, _limit) {
    return `https://www.startpage.com/sp/search?query=${encodeURIComponent(query)}&cat=web`;
  },
  /**
   * @param {string} html
   * @param {ParseContext} [ctx]
   * @returns {ParseResult}
   */
  parse(html, ctx = {}) {
    const text = html || '';
    if (/anubis_challenge|Verifying your request|Anubis could not load/i.test(text.slice(0, 200000))) {
      return { results: [], challenge: true, reason: 'anubis' };
    }
    const common = detectCommonChallenge(text, ctx);
    if (common) return { results: [], challenge: true, reason: common };
    /** @type {Array<SearchResult|null>} */
    const items = [];
    // 新版（2025+）：div.result > a.result-title.result-link + p.description
    const blocks = splitBlocks(text, /<div[^>]*class="[^"]*\bresult\b[^"]*"/g);
    for (const block of blocks) {
      const anchor =
        /<a[^>]*class="[^"]*result-title[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
        /<a[^>]*class="[^"]*result-link[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
        /<a[^>]*class="[^"]*w-gl__result-title[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
        /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      if (!anchor) continue;
      const snippet =
        /<p[^>]*class="[^"]*description[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
        /<p[^>]*class="[^"]*w-gl__description[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
        /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
      items.push(makeResult(anchor[2], decodeHtmlEntities(anchor[1]), snippet ? snippet[1] : '', { engineId: 'startpage' }));
    }
    const results = compactResults(items);
    if (results.length === 0) {
      if (looksLikeShell(text, 1500) || !/\bresult\b/.test(text)) {
        return { results: [], challenge: true, reason: 'empty-shell' };
      }
      return { results: [], challenge: false };
    }
    return { results, challenge: false };
  },
  obscura: { evalExpr: STARTPAGE_EVAL, waitUntil: 'networkidle0', waitSeconds: 1, obscuraPriority: 110, timeoutSeconds: 18 },
};

/* ------------------------------------------------------------------ */
/* 百度（移动端点，桌面端点在本机被安全验证拦截）                        */
/* ------------------------------------------------------------------ */

const BAIDU_EVAL = String.raw`(function(){
  var out=[];
  var blocks=document.querySelectorAll('div.c-result.result');
  for(var i=0;i<blocks.length;i++){
    var b=blocks[i];
    var mu=null;
    try{
      var log=JSON.parse(b.getAttribute('data-log')||'{}');
      mu=log.mu||log.dataUrl||null;
    }catch(e){}
    if(!mu){
      var rel=b.querySelector('[rl-link-data-url],[data-url]');
      if(rel) mu=rel.getAttribute('rl-link-data-url')||rel.getAttribute('data-url');
    }
    if(!mu||!/^https?:\/\//.test(mu)) continue;
    if(/\.baidu\.com|\.bdstatic\.com|\.bcebos\.com/.test(new URL(mu).hostname)) continue;
    var h=b.querySelector('h3');
    var title=h?(h.textContent||'').trim():'';
    if(!title){
      var t=b.querySelector('[class*="title"]');
      title=t?(t.textContent||'').trim():'';
    }
    if(!title) continue;
    var sn=b.querySelector('[class*="summary-text"],[class*="cosc-line-clamp"],[class*="summary"]');
    out.push({title:title,url:mu,snippet:sn?(sn.textContent||'').trim():''});
  }
  return JSON.stringify(out);
})()`;

/** 从百度 result 块的 `<!--s-data:...-->` 注释里取摘要。 */
function baiduSnippet(block) {
  // 注释里的 s-data 是 JSON（可能被截断），只取 generalLines 的 data[].text
  const re = /<!--s-data:(\{[\s\S]*?"summaryData"[\s\S]*?)-->/g;
  let m;
  const parts = [];
  while ((m = re.exec(block))) {
    const data = parseJsonLoose(m[1]);
    if (!data) continue;
    const lines = data?.summaryData?.generalLines;
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      if (!Array.isArray(line?.data)) continue;
      for (const seg of line.data) {
        if (seg && typeof seg.text === 'string') parts.push(seg.text);
      }
    }
  }
  if (parts.length) return parts.join(' ');
  const fallback = /<div[^>]*class="[^"]*summary-text[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
  return fallback ? fallback[1] : '';
}

/** @type {import('./engines.js').Engine} */
const baidu = {
  id: 'baidu',
  label: { en: 'Baidu', zh: '百度' },
  home: 'https://www.baidu.com',
  /** @param {string} query @param {number} [_limit] @returns {string} */
  buildUrl(query, _limit) {
    // 桌面 www.baidu.com/s 在本机（含代理出口 IP）会被“百度安全验证”拦截；
    // m.baidu.com 仍返回 SSR 结果页，因此默认走移动端点。
    return `https://m.baidu.com/s?word=${encodeURIComponent(query)}`;
  },
  /**
   * @param {string} html
   * @param {ParseContext} [ctx]
   * @returns {ParseResult}
   */
  parse(html, ctx = {}) {
    const text = html || '';
    if (/百度安全验证|Baidu Security Verification|seccaptcha|bioc-static\.cdn\.bcebos\.com/.test(text.slice(0, 200000))) {
      return { results: [], challenge: true, reason: 'captcha' };
    }
    const common = detectCommonChallenge(text, ctx);
    if (common) return { results: [], challenge: true, reason: common };
    /** @type {Array<SearchResult|null>} */
    const items = [];
    // 移动端点：div.c-result.result + data-log.mu
    const blocks = splitBlocks(text, /<div\s+class="c-result result/g);
    for (const block of blocks) {
      const startTag = /^<div[^>]*>/.exec(block);
      const attrs = startTag ? startTag[0] : '';
      const log = parseJsonLoose(attrOf(attrs, 'data-log'));
      let url = log && log.mu ? absoluteUrl(log.mu) : null;
      if (url && /\.baidu\.com$|\.bdstatic\.com$|\.bcebos\.com$/.test(new URL(url).hostname)) url = null;
      if (!url) {
        const relLink = /<a[^>]*href="([^"]+)"[^>]*>/i.exec(block);
        if (relLink) url = decodeBaiduUrl(relLink[1], ctx.url || 'https://m.baidu.com/');
      }
      const titleMatch =
        /<h3[^>]*class="[^"]*cosc-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i.exec(block) ||
        /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
      if (!titleMatch) continue;
      items.push(makeResult(titleMatch[1], url, baiduSnippet(block), { engineId: 'baidu' }));
    }
    // 桌面端点（若将来可用）：div.result.c-container
    if (items.length === 0) {
      const desk = splitBlocks(text, /<div[^>]*class="[^"]*result c-container[^"]*"/g);
      for (const block of desk) {
        const anchor = /<h3[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
        if (!anchor) continue;
        const abstract = /<div[^>]*class="[^"]*c-abstract[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
        items.push(
          makeResult(anchor[2], decodeBaiduUrl(anchor[1], ctx.url || 'https://www.baidu.com/'), abstract ? abstract[1] : '', {
            engineId: 'baidu',
          }),
        );
      }
    }
    const results = compactResults(items);
    if (results.length === 0) {
      const t = pageTitle(text);
      if (looksLikeShell(text, 1500) || /百度一下|百度搜索/.test(t)) {
        return { results: [], challenge: true, reason: 'empty-shell' };
      }
      return { results: [], challenge: false };
    }
    return { results, challenge: false };
  },
  obscura: { evalExpr: BAIDU_EVAL , obscuraPriority: 50 },
};

/* ------------------------------------------------------------------ */
/* 注册表                                                              */
/* ------------------------------------------------------------------ */

/**
 * 引擎注册表（有序：即 runSearch 默认的轮询合并顺序）。
 * @type {Array<import('./engines.js').Engine>}
 */
export const ENGINES = Object.freeze([
  duckduckgo,
  bing,
  google,
  brave,
  mojeek,
  startpage,
  baidu,
]);

/** @type {ReadonlyArray<string>} 全部引擎 id（与 ENGINES 同序）。 */
export const ENGINE_IDS = Object.freeze(ENGINES.map((e) => e.id));

/** 默认启用的引擎顺序（7 个全部）。 */
export const DEFAULT_ENGINE_ORDER = ENGINE_IDS;

/** @type {Map<string, import('./engines.js').Engine>} */
const ENGINE_MAP = new Map(ENGINES.map((e) => [e.id, e]));

/**
 * 按 id 取引擎。
 * @param {string} id
 * @returns {import('./engines.js').Engine|null}
 */
export function getEngine(id) {
  return ENGINE_MAP.get(id) || null;
}

/**
 * 解析引擎列表：接受字符串数组，去重并保留顺序；未知 id 抛 `SEARCH_UNKNOWN_ENGINE`。
 * @param {string[]|undefined|null} ids
 * @returns {Array<import('./engines.js').Engine>}
 */
export function selectEngines(ids) {
  if (!ids || !Array.isArray(ids) || ids.length === 0) return ENGINES.slice();
  const picked = [];
  const seen = new Set();
  for (const id of ids) {
    const engine = ENGINE_MAP.get(String(id));
    if (!engine) {
      const err = new Error(`未知搜索引擎: ${id}（可用: ${ENGINE_IDS.join(', ')}）`);
      err.code = 'SEARCH_UNKNOWN_ENGINE';
      throw err;
    }
    if (!seen.has(engine.id)) {
      seen.add(engine.id);
      picked.push(engine);
    }
  }
  return picked;
}
