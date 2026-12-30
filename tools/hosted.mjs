// Single-instance competition gateway. Only the browser JS Key may enter HTML.
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const env = process.env;
const port = Number(env.PORT || 8088);
const localOrigin = 'http://127.0.0.1:' + port;
const wantOrigin = (env.LOCUS_ORIGIN || '').trim();
// auto：平台域名部署前未知，按每个请求的 Host + X-Forwarded-Proto 推导源地址。
const autoOrigin = wantOrigin === 'auto';
// 平台反向代理会把 Host 改写为 127.0.0.1，固定 LOCUS_ORIGIN 时需放行回环 Host（只影响 Host 校验，Origin 仍必须精确匹配）。
const trustProxy = env.LOCUS_TRUST_PROXY === '1';
const origin = autoOrigin ? '' : (wantOrigin || localOrigin);
const local = !autoOrigin && origin === localOrigin;
const required = ['AMAP_JS_KEY','AMAP_JS_CODE','DEEPSEEK_API_KEY','QIANYU_API_KEY','LOCUS_INVITE'];
const missing = required.filter(k => !env[k]?.trim());
if (missing.length) throw Error('缺少配置项 ' + missing.join(', '));
// LOCUS_INVITE 支持逗号分隔的多个邀请码（每个 32-128 位，互不相同，且不复用其它凭据）
const invites = String(env.LOCUS_INVITE || '').split(',').map(s => s.trim()).filter(Boolean);
const otherCreds = [...required.filter(k => k !== 'LOCUS_INVITE').map(k => env[k]), env.AMAP_WEB_KEY].filter(Boolean);
if (!invites.length || invites.length > 64
  || invites.some(c => !/^[\w-]{32,128}$/.test(c))
  || new Set([...invites, ...otherCreds]).size !== invites.length + otherCreds.length
  || !/^[\w-]+$/.test(env.AMAP_JS_KEY))
  throw Error('请使用独立凭据和至少 32 位随机邀请码');
if (!autoOrigin && !local && (!origin.startsWith('https://') || new URL(origin).origin !== origin))
  throw Error('LOCUS_ORIGIN 必须为 HTTPS 源地址，末尾不加斜杠');
const host = env.LOCUS_BIND || (autoOrigin ? '0.0.0.0' : '127.0.0.1');
if (local && host !== '127.0.0.1') throw Error('本机验证只允许回环地址');
function originOf(req) {
  if (!autoOrigin) return origin;
  const h = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(h)) return '';
  const loop = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h);
  const p = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() || (loop ? 'http' : 'https');
  if (!/^https?$/.test(p) || (p === 'https' && !loop && !h)) return '';
  const o = p + '://' + h;
  try { return new URL(o).origin === o ? o : ''; } catch { return ''; }
}
const html = readFileSync(new URL('../index.html',import.meta.url),'utf8')
 .replace('<!-- LOCUS_RUNTIME -->','<script>window.LOCUS_HOSTED='+JSON.stringify(env.AMAP_JS_KEY)+'</script>'+
 '<style>#btnDiag,#gate .set-sec:not(#srcSection),.ch-model,.ch-set,.sc-reload,#btnReconnect{display:none!important}</style>');
const bridge=randomBytes(32).toString('hex');
const workerEnv = { LOCUS_BRIDGE:bridge, LOCUS_PORT:'0', LOCUS_QIANYU_MOCK:'0' };
for (const k of ['PATH','NODE_EXTRA_CA_CERTS','DEEPSEEK_API_KEY','QIANYU_API_KEY','AMAP_WEB_KEY','LOCUS_AMAP_FALLBACK','AMAP_JS_KEY','AMAP_JS_CODE'])
  if (env[k]) workerEnv[k]=env[k];
const worker=fork(fileURLToPath(new URL('./llm-proxy.mjs',import.meta.url)),[],{
  env:workerEnv,execArgv:[],stdio:['ignore','ignore','ignore','ipc']
});
worker.on('exit',()=>process.exit(1));
process.on('exit',()=>worker.kill());
for(const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>process.exit(0));
const [ready]=await once(worker,'message',{signal:AbortSignal.timeout(25000)});
if (!ready.agent) throw Error('智能体启动失败，请安装 mcp 依赖');
const internal='http://127.0.0.1:'+ready.port;
const entry=readFileSync(new URL('./invite.html',import.meta.url));
const routes=new Set(['GET /agent/scope','GET /agent/scope/resolve','GET /agent/map',
 'GET /agent/qy-job','GET /agent/hotscan','POST /v1/agent/chat','POST /amap/aoi/count']);
const sessions = new Map();
const budgets=new Map();
function take(name,n,ms=60000){
  const now=Date.now();
  if(!budgets.has(name)||budgets.get(name).expires<=now) budgets.set(name,{expires:now+ms,count:0});
  return ++budgets.get(name).count<=n;
}
function fail(res,status){
  res.writeHead(status,{'Content-Type':'application/json'});
  res.end(JSON.stringify({error:status===429?'演示额度暂时用完，请稍后再试':status===401?'请重新打开邀请链接':'服务暂不可用'}));
}
async function read(req){
  const chunks=[];let bytes=0;
  for await(const b of req){bytes+=b.length;if(bytes>128*1024)throw Error();chunks.push(b)}
  return JSON.parse(Buffer.concat(chunks).toString());
}
let active=0;
async function handle(req,res){
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','strict-origin');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('X-Robots-Tag','noindex, nofollow');
  const origin=originOf(req);
  if(!origin)return fail(res,403);
  const hostHead=String(req.headers.host||'').toLowerCase();
  const hostLoop=/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(hostHead);
  if(hostHead!==new URL(origin).host && !(trustProxy && hostLoop))return fail(res,403);
  const loop=origin===localOrigin;
  const cookie=loop?'locus':'__Host-locus';
  const u=new URL(req.url,origin),p=u.pathname,post=req.method==='POST';
  if(u.origin!==origin || !['GET','POST'].includes(req.method) ||
    (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site']) && p!=='/') ||
    (post && (req.headers.origin!==origin || !/^application\/json\b/i.test(req.headers['content-type']||''))))return fail(res,403);
  if(!post && p==='/healthz')return res.end('ok');
  if(post && p==='/session'){
    if(!take('login',90))return fail(res,429);
    const input=Buffer.from(String((await read(req))?.invite||''));
    let matched=false;
    for(const code of invites){
      const expected=Buffer.from(code);
      if(input.length===expected.length&&timingSafeEqual(input,expected)){matched=true;break;}
    }
    if(!matched)return fail(res,401);
    const id=randomBytes(32).toString('hex');
    if(sessions.size>=256)sessions.delete(sessions.keys().next().value);
    sessions.set(id,{expires:Date.now()+7200000, maps:new Set(), jobs:new Set()});
    res.setHeader('Set-Cookie',cookie+'='+id+'; Path=/; Max-Age=7200; HttpOnly; SameSite=Lax'+(loop?'':'; Secure'));
    return res.end('ok');
  }
  const id=(req.headers.cookie||'').split(/;\s*/).find(x=>x.startsWith(cookie+'='))?.slice(cookie.length+1);
  const session=sessions.get(id);
  const valid=session?.expires>Date.now();
  if(!post && ['/', '/index.html'].includes(p)){
    res.setHeader('Content-Type','text/html; charset=utf-8');
    return res.end(valid?html:entry);
  }
  if(!valid)return fail(res,401);
  let target,body;
  const sdk=p.startsWith('/_AMapService/');
  const chat=p==='/v1/agent/chat';
  if(sdk){
    const path=p.slice('/_AMapService'.length);
    if(post||!/^\/v[345]\/[a-zA-Z0-9_/-]+$/.test(path))return fail(res,404);
    if(!take('sdk',450))return fail(res,429);
    target=new URL((path==='/v4/map/styles'?'https://webapi.amap.com':'https://restapi.amap.com')+path);
    for(const [k,v] of u.searchParams)if(!/^(key|jscode)$/i.test(k))target.searchParams.append(k,v);
    target.searchParams.set('key',env.AMAP_JS_KEY);
    target.searchParams.set('jscode',env.AMAP_JS_CODE);
  }else{
    if(!routes.has(req.method+' '+p))return fail(res,404);
    if(!take('api',360))return fail(res,429);
    if(p==='/agent/map'&&!session.maps.has(u.searchParams.get('id')))return fail(res,404);
    if(p==='/agent/qy-job'&&!session.jobs.has(u.searchParams.get('id')))return fail(res,404);
    target=internal+p+u.search;
    if(post){
      const data=await read(req);
      if(chat){
        if(!Array.isArray(data?.messages)||!data.messages.length||data.messages.length>80 ||
          !data.messages.every(m=>['user','system','assistant'].includes(m?.role)&&typeof m.content==='string')
          ||data.messages.at(-1).role!=='user')return fail(res,400);
        if(active>=3||!take('chat',12)||!take('daily',150,86400000))return fail(res,429);
        data.model='deepseek-chat';data.stream=true;
      }else{
        const coord=a=>Array.isArray(a)&&a.length===2&&a.every(Number.isFinite);
        if(!data || (data.center!=null&&!coord(data.center)) ||
          (data.ring!=null&&(!Array.isArray(data.ring)||data.ring.length>100||!data.ring.every(coord))))return fail(res,400);
        if(!take('aoi',40))return fail(res,429);
      }
      body=JSON.stringify(data);
    }
  }
  if(chat)active++;
  try{
    const r=await fetch(target,{method:req.method,body,redirect:'error',signal:AbortSignal.timeout(chat?120000:20000),
      headers:sdk?{Referer:origin+'/'}:{'Content-Type':'application/json','X-Locus-Bridge':bridge}});
    if(!r.ok)return fail(res,r.status===429?429:502);
    const buf=Buffer.from(await r.arrayBuffer());
    if([...required.slice(1),'AMAP_WEB_KEY'].some(k=>env[k]&&buf.includes(env[k])))return fail(res,502);
    const type=r.headers.get('content-type')||'application/octet-stream';
    if(/text\/html/i.test(type))return fail(res,502);
    if(chat){
      const map=r.headers.get('x-locus-map')?.split(':')[0];
      if(map)session.maps.add(map);
      for(const ev of JSON.parse(r.headers.get('x-locus-trace')||'[]'))if(ev.j)session.jobs.add(ev.j);
    }
    if(p==='/agent/qy-job'){
      const map=JSON.parse(buf).layer_id;
      if(map)session.maps.add(map);
    }
    // Some JS API responses contain JSONP without a JavaScript MIME type.
    // Only return a valid SDK callback wrapping re-serialized JSON.
    const cb=sdk&&u.searchParams.get('callback');
    if(cb){
      const raw=buf.toString().trim().replace(/;$/, '');
      if(!/^jsonp_[0-9_]+$/.test(cb)||!raw.startsWith(cb+'(')||!raw.endsWith(')'))return fail(res,502);
      const data=JSON.parse(raw.slice(cb.length+1,-1));
      res.setHeader('Content-Type','application/javascript; charset=utf-8');
      return res.end(cb+'('+JSON.stringify(data)+');');
    }
    res.setHeader('Content-Type',type);
    for(const [k,v] of r.headers)if(k.startsWith('x-locus-')&&!sdk)res.setHeader(k,v);
    res.end(buf);
  }finally{if(chat)active--}
}
http.createServer((req,res)=>handle(req,res).catch(()=>{if(!res.headersSent)fail(res,502);else res.destroy()}))
 .listen(port,host,()=>console.log('Locus is ready at '+(origin||('auto :'+port))));
