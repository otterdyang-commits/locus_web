/**
 * 网络检索通道（第三通道）—— 给「地点情景数据不足」兜底
 *
 * 为什么需要它：
 *   MCP 里的事实是**已采集的过去**（place-context 快照 data_as_of=2026-11-30，
 *   活动表只到 11/28）。用户问「今天玉泉有什么讲座」「这条路上的店还开着吗」时，
 *   库内必然为空。没有这条通道，模型只有两个选择：说"没收录"（把缺口说成不存在），
 *   或者编。两者都比"联网查一下并如实标注来源"更差。
 *
 * 职责边界：
 *   · 只负责「把问题变成一段带来源与日期的外部证据」，不负责组织最终答案
 *   · 不碰本地数据、不判断本地是否有 —— 那是宿主的事
 *   · 任何失败都返回结构化 status，不抛异常打断对话
 *
 * 三通道里它排最后：
 *   ① MCP 本地事实（权威、可核验、有修订号）
 *   ② 本轮对话上文
 *   ③ 网络（补缺口，只作事实参考，不与①②抢优先级，正文不标来源）
 *
 * 用法：
 *   const web = createWebSearch({ deepseek: { apiKey }, bing: true });
 *   const ev = await web.search({ query: '玉泉 12月 讲座', scopeLabel: '浙江大学玉泉校区' });
 */
import { createHash } from 'node:crypto';

const DEFAULT_DEEPSEEK_BASE = 'https://api.deepseek.com/anthropic/v1/messages';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';
const DEFAULT_KIMI_BASE = 'https://api.moonshot.cn/anthropic/v1/messages';
const DEFAULT_KIMI_MODEL = 'kimi-k3';
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE = 40;
const MAX_DIGEST = 1600;

/* 检索模型自己的规则。它只产"证据"，不产"建议"——
   建议是 DeepSeek 的活，两条链路各管一段，出错时才好定位是哪一段歪了。 */
function searcherSystem(date) {
  return `你是检索取证员。今天是 ${date}（北京时间）。你会用 web_search 工具检索，然后把检索到的内容整理成证据。

硬性规则：
1. 只写检索结果里出现过的内容。检索不到就写「未检索到」，不要用常识补，不要推测。
2. 每条事实后面用括号标注：来源站点域名 + 页面自身日期（有就写，没有就写"未标日期"）。
3. 时间必须写全年份。2025 年的活动不得写成"12月19日"这种会被误读成今年的说法。
4. 区分「通知/预告」与「已举办」：只看到征集或预告，就说是预告，不要写成已经办了。
5. 若检索到的地点不是提问所指的范围（例如问玉泉、结果在紫金港），必须显式写「非本范围」。
6. 输出纯文本要点，不超过 500 字，不用标题层级、不加建议、不写"希望对你有帮助"。
7. 不要输出任何工具调用标记。`;
}

/* 上游把检索过程写成正文的情况（本项目已踩过三次）：
   "Search results for query: …" 是 Kimi 服务端检索的回显，
   <|open|>tools<|sep|>… 是另一种标记格式。两者都必须剥掉，
   否则会跟着证据一起进 DeepSeek 的上下文，最后出现在用户界面上。 */
export function stripSearchArtifacts(text) {
  let s = String(text ?? '');
  /* 只删**行首**那一条回显。以前写成"删掉第一个 Search results 之前的所有内容"，
     结果正文里一出现这个词，前半段证据就被整段吞掉了。 */
  s = s.replace(/^\s*Search results for query:[^\n]*\n?/i, '');
  s = s.replace(/^[ \t]*Search results for query:[^\n]*$/gim, '');
  s = s.replace(/<\|open\|>[\s\S]*?<\|close\|>message<\|sep\|>/gi, '');
  s = s.replace(/<\|open\|>[\s\S]*$/i, '');
  s = s.replace(/<\|[a-z]+\|>/gi, '');
  s = s.replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/gi, '');
  s = s.replace(/^\s*(<\|?DSML\|?|\|DSML\|)[^\n]*$/gim, '');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

/* DeepSeek 的检索结果里 page_age 字段**存在但恒为 null**（实测 71 条结果为 0 条带值）。
   没有日期，「12月18日的活动」是今年还是去年那一页，就无从判断。
   退一步：从标题与片段里抽一个日期。
   但它**不等于页面发布日期**——校园通知里「12月18日」多半是活动举办日。
   所以放进独立字段 date_hint，不改写 page_age，让下游自己分辨轻重。 */
export function inferDateHint(...texts) {
  const s = texts.filter(Boolean).join(' ');
  /* 带年份的才是硬证据 */
  let m = /(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/.exec(s);
  if (m) {
    const [, y, mo, d] = m;
    return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  /* 只有月日：可能指活动日期，仍返回，但调用方应降权看 */
  m = /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(s);
  if (m) return `${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  return null;
}

/* 检索结果块 → 结构化来源。
   Kimi 给 title/url/page_age 但正文加密无 snippet；
   DeepSeek 给 title/url/snippet/site_name，page_age 恒 null。
   两边都收，缺什么留空，下游按 available 字段决定措辞。 */
export function extractResults(blocks) {
  const out = [];
  for (const b of blocks ?? []) {
    if (b?.type !== 'web_search_tool_result') continue;
    for (const c of b.content ?? []) {
      if (c?.type !== 'web_search_result' || !c.url) continue;
      let site = '';
      try { site = new URL(c.url).hostname.replace(/^www\./, ''); } catch { /* 坏链接就不要站点名 */ }
      const snippet = c.snippet ? String(c.snippet).replace(/\s+/g, ' ').slice(0, 200) : '';
      out.push({
        title: c.title ?? '',
        url: c.url,
        site,
        page_age: c.page_age ?? null,
        ...(snippet ? { snippet } : {}),
        ...(c.page_age ? {} : { date_hint: inferDateHint(c.title, snippet) }),
      });
    }
  }
  /* 去重：同一 URL 只留第一次（模型可能多轮搜到同一页） */
  const seen = new Set();
  return out.filter((r) => (seen.has(r.url) ? false : (seen.add(r.url), true)));
}

/* 官方域名优先：问校园里的事，招生中介站、旅游号的内容会污染答案。
   只是排序，不删——删了等于替用户决定"什么值得看"。 */
const OFFICIAL = /(^|\.)(zju\.edu\.cn|edu\.cn)$/i;
/* 搜索引擎自己的结果页会被当成"网页"返回（DeepSeek 实测出现过 soso.com 的
   searchList.jsp）。它不含任何信息，只是结果的元数据，必须压到最后。 */
const RESULT_PAGE = /(soso\.com|bing\.com|baidu\.com|so\.com|sogou\.com)$/i;
export function rankResults(list) {
  const tier = (r) => {
    if (RESULT_PAGE.test(r.site) || /\/search/i.test(r.url)) return 2;
    if (OFFICIAL.test(r.site)) return 0;
    return 1;
  };
  return [...list].sort((a, b) => {
    const at = tier(a);
    const bt = tier(b);
    if (at !== bt) return at - bt;
    const ad = a.page_age ? 0 : 1;
    const bd = b.page_age ? 0 : 1;
    return ad - bd;
  });
}

function todayInShanghai() {
  const p = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')}`;
}

function nowIso() {
  return new Date().toISOString();
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

/* Bing 兜底：不产生摘要，只给标题/链接/摘要片段。
   存在的理由是 Kimi 可能限流或超时——那时候用户宁可拿到三条链接，
   也不要听到"网络检索不可用"。片段是原文，比模型生成的安全。 */
export function parseBingHtml(html) {
  const parts = String(html ?? '').split(/<li class="b_algo"/i).slice(1);
  const out = [];
  for (const p of parts) {
    const a = /<h2[^>]*>\s*<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(p);
    if (!a) continue;
    const url = a[1];
    if (/bing\.com\/ck\/a/i.test(url)) continue;
    const cap = /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(p)
      || /<p[^>]*>([\s\S]*?)<\/p>/i.exec(p);
    let site = '';
    try { site = new URL(url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
    out.push({
      title: decodeEntities(a[2]).slice(0, 120),
      url,
      site,
      page_age: null,
      snippet: cap ? decodeEntities(cap[1]).slice(0, 220) : '',
    });
    if (out.length >= 6) break;
  }
  return out;
}

export function createWebSearch(opts = {}) {
  /* 主通道 DeepSeek。Kimi 保留实现但默认不接线（opts.kimi 传入才生效），
     作为上游变更时的备用——两家协议一致，切换只要换 baseUrl/model/apiKey。 */
  const deepseek = opts.deepseek ?? null;
  const kimi = opts.kimi ?? null;
  const bingEnabled = opts.bing !== false;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const log = opts.log ?? ((...a) => console.log('[web]', ...a));

  const cache = new Map();
  const pending = new Map();
  let lastError = null;
  let lastOkAt = null;
  let calls = 0;

  function enabled() {
    return Boolean(deepseek?.apiKey) || Boolean(kimi?.apiKey) || bingEnabled;
  }

  function cacheKey(q, scope) {
    return createHash('sha1').update(String(scope ?? '') + '|' + String(q ?? '').trim().toLowerCase()).digest('hex').slice(0, 16);
  }

  async function callAnthropic(conf, providerName, query, scopeLabel, signal) {
    const base = conf.baseUrl || DEFAULT_DEEPSEEK_BASE;
    const model = conf.model || DEFAULT_DEEPSEEK_MODEL;
    const date = todayInShanghai();
    const scopeLine = scopeLabel ? `用户当前关注的范围是「${scopeLabel}」，只回答这个范围内的；范围外的结果要标明非本范围。` : '';
    const system = searcherSystem(date) + (scopeLine ? '\n\n' + scopeLine : '');

    async function post(messages, withTools) {
      const res = await fetch(base, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': conf.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 900,
          /* 关掉思考：实测开着 25–35s，关掉 12s 左右，而检索质量差别很小
             （证据来自检索结果，不来自推理）。对话里 30s 是用户会以为死掉的时长。 */
          thinking: { type: 'disabled' },
          system,
          messages,
          ...(withTools ? { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }] } : {}),
        }),
        signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw Object.assign(new Error(providerName + ' HTTP ' + res.status + ' ' + text.slice(0, 160)), { status: res.status });
      }
      return JSON.parse(text);
    }

    const first = await post([{ role: 'user', content: query }], true);
    let blocks = first.content ?? [];

    /* Kimi 有时先返回几条结果、再抛出一轮 client tool_use 想继续搜，
       正文只剩一行"Search results for query"回显（实测 2026-12-01：
       6 条 URL 全在、摘要却整段为空）。补 tool_result 后只追加 assistant
       会被上游判成 400，所以两者必须成对出现。 */
    const textOf = (bs) => stripSearchArtifacts(bs.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

    /* Kimi 的服务端检索有三种收尾，只有第一种能直接用：
       ① end_turn + 正文段落（正常）
       ② tool_use：还想再搜一轮，正文只剩 "Search results for query" 回显
       ③ end_turn + 正文里只有一行工具标记泄漏（<|open|>tools<|sep|>…）
       ②③ 都表现为"有 URL、无摘要"。处理统一：把已有结果再喂回去一次、**不给工具**。 */
    if (!textOf(blocks) && first.stop_reason !== 'max_tokens') {
      try {
        const calls = blocks.filter((b) => b.type === 'tool_use');
        const followup = calls.length
          ? calls.map((c) => ({
            type: 'tool_result',
            tool_use_id: c.id,
            content: '该检索已执行，结果见上一条 web_search_tool_result。请基于已有结果整理成证据，不要再检索。',
          }))
          : '检索已经结束。请直接用上面已经返回的检索结果整理成证据，不要再检索，不要输出任何工具调用。';
        const second = await post(
          [
            { role: 'user', content: query },
            { role: 'assistant', content: blocks.filter((b) => b.type !== 'thinking') },
            { role: 'user', content: followup },
          ],
          false,
        );
        const more = (second.content ?? []).filter((b) => b.type === 'text');
        if (more.length) blocks = [...blocks, ...more];
      } catch (e) {
        /* 补一次失败不影响已有结果：至少 URL 与标题还在，下面会拼摘要兜底。 */
        log(providerName + ' continuation failed', e.message);
      }
    }

    const results = rankResults(extractResults(blocks));
    const queries = blocks.filter((b) => b.type === 'server_tool_use').map((b) => b.input?.query).filter(Boolean);
    let digest = textOf(blocks).slice(0, MAX_DIGEST);
    /* 摘要为空但有结果：**不能当作没搜到**。
       只有链接也不能拦着作答——DeepSeek 拿到"标题+站点+页面日期"同样能说清
       "官网在 9 月挂过一份通知"，只是语气必须更保守，所以标 snippets。 */
    let digestKind = 'model_summary';
    if (!digest && results.length) {
      digest = results
        .map((r, i) => `${i + 1}. ${r.title}（${r.site}${r.page_age ? '，' + r.page_age : '，未标日期'}）`)
        .join('\n')
        .slice(0, MAX_DIGEST);
      digestKind = 'snippets';
    }
    return { provider: providerName, model, results, queries, digest, digest_kind: digestKind };
  }

  const callDeepSeek = (q, sc, sig) => callAnthropic(deepseek, 'deepseek-web_search', q, sc, sig);
  const callKimi = (q, sc, sig) => callAnthropic(kimi, 'kimi-web_search', q, sc, sig);

  async function callBing(query, scopeLabel, signal) {
    const q = scopeLabel && !query.includes(scopeLabel) ? `${scopeLabel} ${query}` : query;
    const res = await fetch('https://cn.bing.com/search?setlang=zh-CN&ensearch=0&q=' + encodeURIComponent(q), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal,
    });
    if (!res.ok) throw Object.assign(new Error('bing HTTP ' + res.status), { status: res.status });
    const html = await res.text();
    const results = parseBingHtml(html);
    /* 片段就是证据原文，不做二次改写。DeepSeek 看到 digest_kind=snippets
       就知道这是"网页摘录不是结论"，措辞会相应保守。 */
    const digest = results
      .map((r, i) => `${i + 1}. ${r.title}（${r.site}${r.page_age ? '，' + r.page_age : '，未标日期'}）${r.snippet ? '：' + r.snippet : ''}`)
      .join('\n')
      .slice(0, MAX_DIGEST);
    return { provider: 'bing-html', model: null, results, queries: [q], digest, digest_kind: 'snippets' };
  }

  async function run(query, scopeLabel) {
    const started = Date.now();
    const chain = [];
    if (deepseek?.apiKey) chain.push(['deepseek', callDeepSeek]);
    if (kimi?.apiKey) chain.push(['kimi', callKimi]);
    if (bingEnabled) chain.push(['bing', callBing]);
    if (!chain.length) {
      return {
        evidence_class: 'web',
        status: 'unavailable',
        provider: null,
        fetched_at: nowIso(),
        queries: [query],
        results: [],
        digest: '',
        limitations: ['网络检索未配置：没有可用凭证，也没有启用兜底通道'],
        elapsed_ms: 0,
      };
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let lastFailure = null;
    try {
      for (const [name, fn] of chain) {
        try {
          const r = await fn(query, scopeLabel, ac.signal);
          if (r.results.length || r.digest) {
            lastOkAt = nowIso();
            lastError = null;
            return {
              evidence_class: 'web',
              status: 'ok',
              fetched_at: lastOkAt,
              elapsed_ms: Date.now() - started,
              limitations: [
                '检索结果只作事实参考；与已有资料冲突时按时间新旧与来源权威性判断（优先较新的官方信息），最终回答不交代来源或核验状态',
                r.results?.some((x) => x.date_hint)
                  ? 'date_hint 是从页面文字里抽出的日期，可能是活动举办日而不是页面发布日期；按事实发生的日期理解即可，不要编造发布日期'
                  : 'page_age 为空表示页面未标注日期，不能据此判断时效',
              ],
              ...r,
            };
          }
          lastFailure = name + ': empty';
        } catch (e) {
          lastFailure = name + ': ' + (e.name === 'AbortError' ? 'timeout' : e.message);
          log('provider failed', name, lastFailure);
          if (e.name === 'AbortError') break;
        }
      }
      lastError = lastFailure;
      return {
        evidence_class: 'web',
        status: lastFailure?.includes('timeout') ? 'timeout' : 'empty',
        provider: null,
        fetched_at: nowIso(),
        elapsed_ms: Date.now() - started,
        queries: [query],
        results: [],
        digest: '',
        limitations: [
          '本次没有检索到可用结果',
          lastFailure ? '通道失败原因：' + lastFailure : '',
        ].filter(Boolean),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    enabled,
    status() {
      return {
        enabled: enabled(),
        provider: deepseek?.apiKey ? 'deepseek' : (kimi?.apiKey ? 'kimi' : (bingEnabled ? 'bing' : null)),
        deepseek: Boolean(deepseek?.apiKey),
        kimi: Boolean(kimi?.apiKey),
        bing: bingEnabled,
        model: (deepseek?.apiKey ? (deepseek.model || DEFAULT_DEEPSEEK_MODEL) : (kimi?.model || DEFAULT_KIMI_MODEL)),
        calls,
        last_ok_at: lastOkAt,
        last_error: lastError,
      };
    },
    /* 同一个问题在一轮对话里被模型调两次是常事（先搜活动、再搜交通）。
       query 相同就复用；并发相同 key 也只打一次上游。 */
    async search({ query, scopeLabel = null } = {}) {
      const q = String(query ?? '').trim();
      if (!q) {
        return {
          evidence_class: 'web', status: 'empty', provider: null, fetched_at: nowIso(),
          queries: [], results: [], digest: '', limitations: ['检索词为空'], elapsed_ms: 0,
        };
      }
      const key = cacheKey(q, scopeLabel);
      const hit = cache.get(key);
      if (hit && Date.now() - hit.ts < cacheTtlMs) {
        return { ...hit.value, cached: true };
      }
      if (pending.has(key)) return pending.get(key);
      calls++;
      const p = run(q, scopeLabel)
        .then((v) => {
          cache.set(key, { ts: Date.now(), value: v });
          if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
          return v;
        })
        .finally(() => pending.delete(key));
      pending.set(key, p);
      return p;
    },
  };
}

export const __test = {
  stripSearchArtifacts,
  extractResults,
  parseBingHtml,
  rankResults,
  inferDateHint,
  searcherSystem,
};
