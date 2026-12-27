import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
const dir=path.join(os.homedir(),'.config','locus');
const file=path.join(dir,'competition.env');
const action=process.argv[2]||'check';
if(action==='init'){
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if(!fs.existsSync(file))fs.writeFileSync(file,
    '# Local only. Do not send or commit. Leave DeepSeek blank if already exported.\n'+
    'AMAP_JS_KEY=\nAMAP_JS_CODE=\nQIANYU_API_KEY=\nAMAP_WEB_KEY=\nDEEPSEEK_API_KEY=\nLOCUS_INVITE='+randomBytes(32).toString('hex')+'\n',
    {flag:'wx',mode:0o600});
  console.log(file);
}
if(fs.existsSync(file)){
  if(process.platform!=='win32'&&(fs.statSync(file).mode&0o077))throw Error('请将配置文件权限设为 600');
  for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
    const pair=/^(AMAP_JS_KEY|AMAP_JS_CODE|QIANYU_API_KEY|AMAP_WEB_KEY|DEEPSEEK_API_KEY|LOCUS_INVITE)=(.+)$/.exec(line);
    if(pair?.[2].trim())process.env[pair[1]]=pair[2].trim();
  }
}
const env=process.env;
if(action==='start')await import('./hosted.mjs');
else if(action==='link'){
  if(!env.LOCUS_INVITE)throw Error('请先 init');
  console.log((env.LOCUS_ORIGIN||'http://127.0.0.1:'+(env.PORT||8088))+'/#invite='+env.LOCUS_INVITE);
}else{
  const required=['AMAP_JS_KEY','AMAP_JS_CODE','QIANYU_API_KEY','DEEPSEEK_API_KEY','LOCUS_INVITE'];
  for(const k of [...required,'AMAP_WEB_KEY'])console.log(k,env[k]?'已填写，未验证':k==='AMAP_WEB_KEY'?'未填，可选':'待填写');
  if(action==='live'){
    if(required.some(k=>!env[k])||env.LOCUS_QIANYU_MOCK==='1')throw Error('请补全配置并关闭模拟模式');
    const {createQianyuClient}=await import('./qianyu-lbs.mjs');
    const q=await createQianyuClient().selfcheck({probe:true});
    for(const step of q.steps)console.log(step.name,step.ok?'成功':step.reason||'未通过',step.total??'');
    let ok=q.ok&&!q.mock&&q.steps[3]?.ok;
    if(env.AMAP_WEB_KEY){
      const {createAoiCounter}=await import('./amap-aoi.mjs');
      const result=await createAoiCounter().count({center:[120.15,30.26],radius:500});
      console.log('Web 服务',result.ok?'通过':result.reason);ok&&=result.ok;
    }
    const origin='http://127.0.0.1:'+(env.PORT||8088);
    const headers={origin,'content-type':'application/json'};
    const auth=await fetch(origin+'/session',{method:'POST',headers,body:JSON.stringify({invite:env.LOCUS_INVITE}),redirect:'error'});
    if(!auth.ok)throw Error('本机评审入口未就绪');
    headers.cookie=auth.headers.get('set-cookie').split(';')[0];
    const r=await fetch(origin+'/v1/agent/chat',{method:'POST',headers,redirect:'error',body:JSON.stringify({
      messages:[{role:'user',content:'请调用高德千舆，统计以当前位置为中心500米内有多少家咖啡店，说明统计范围。'}],
      center:[120.15,30.26],city:'杭州',radius_m:500,scope_mode:'point+radius',scope:'z_outside'
    }),signal:AbortSignal.timeout(125000)});
    const trace=JSON.parse(r.headers.get('x-locus-trace')||'[]');
    const text=await r.text();
    const measured=trace.some(t=>t.t==='qy_nearby'&&t.s==='ok'&&Number(t.r)===500);
    const good=r.ok&&text.includes('[DONE]')&&measured&&/"content":"[^"]+/.test(text);
    console.log('助手与千舆 500 米联合调用',good?'通过':'未通过',trace.map(t=>[t.t,t.s,t.r]));
    if(!good||!ok)process.exitCode=1;
    console.log('地图加载、检索和图层回显请在浏览器单独核验。');
  }
}
