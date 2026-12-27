import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createAoiCounter} from '../tools/amap-aoi.mjs';
const secret=()=>randomBytes(24).toString('hex');
const inviteA=secret(),inviteB=secret();
const env={PATH:process.env.PATH,AMAP_JS_KEY:secret(),AMAP_JS_CODE:secret(),AMAP_WEB_KEY:secret(),QIANYU_API_KEY:secret(),DEEPSEEK_API_KEY:secret(),LOCUS_INVITE:inviteA+','+inviteB,PORT:'18628'};
const origin='http://127.0.0.1:'+env.PORT;
const proc=spawn(process.execPath,['--import','./tests/mock-amap.mjs','tools/hosted.mjs'],{env,stdio:['ignore','pipe','inherit']});
let cookie='',count=0;
async function request(path,status,body,source=origin){
 const r=await fetch(origin+path,{method:body?'POST':'GET',headers:{origin:source,cookie,'content-type':'application/json'},body:body&&JSON.stringify(body)});
 assert.equal(r.status,status,path);
 const text=await r.text();
 for(const k of ['DEEPSEEK_API_KEY','AMAP_WEB_KEY','AMAP_JS_CODE','LOCUS_INVITE','QIANYU_API_KEY'])assert(!text.includes(env[k]));
 for(const k of [inviteA,inviteB])assert(!text.includes(k));
 if(r.headers.has('set-cookie')){
   const h=r.headers.get('set-cookie');assert(h.includes('HttpOnly'));cookie=h.split(';')[0];
 }
 count++;return text;
}
try{
 await once(proc.stdout,'data',{signal:AbortSignal.timeout(15000)});
 assert(!(await request('/',200)).includes(env.AMAP_JS_KEY));
 await request('/agent/scope',401);
 await request('/session',401,{invite:'wrong'});
 await request('/session',403,{invite:inviteB},'https://other.invalid');
 await request('/session',401,{invite:env.LOCUS_INVITE});
 await request('/session',401,{invite:inviteA.slice(0,-1)});
 await request('/session',200,{invite:inviteB});
 assert((await request('/',200)).includes(env.AMAP_JS_KEY));
 for(const path of ['/amap/key','/qianyu/key','/agent/reload','/v1/chat/completions','/qianyu/selfcheck'])await request(path,404,{});
 for(const path of ['/.git/config','/.env','/tools/hosted.mjs','/agent/status','/agent/map?id=x','/agent/qy-job?id=x'])await request(path,404);
 await request('/v1/agent/chat',400,{messages:[]});
 await request('/agent/scope',200);
 const scan=JSON.parse(await request('/agent/hotscan?lng=120.124075&lat=30.265205&ring=10',200));
 assert.equal(scan.demo,false);
 assert.equal(scan.ringKm,10);
 assert(scan.items.every(item=>!item.demo && item.source?.url?.startsWith('http')));
 for(const [path,host] of [['/v4/map/styles','webapi.amap.com'],['/v3/place/text','restapi.amap.com']])
   assert.equal(JSON.parse(await request('/_AMapService'+path+'?key=a&jscode=bad&jscode=b',200)).host,host);
 await request('/_AMapService/v3/place/text?echo=1',502);
 await request('/_AMapService//other.invalid',404);
 assert.equal(await request('/_AMapService/v3/place/text?callback=jsonp_12_345_',200),'jsonp_12_345_({"status":"1"});');
 await request('/_AMapService/v3/place/text?callback=invalid',502);
 globalThis.fetch=async()=>Response.json({status:'1',count:'0'});
 const result=await createAoiCounter({key:'test'}).count({center:[120,30],radius:300});
 assert.equal(result.count,0);
 console.log(count,'gateway checks passed and valid zero preserved');
}finally{proc.kill()}
const {questionRadius}=await import('../mcp/src/agent-host.mjs');
for(const [q,v] of [['500米内咖啡店',500],['1.5km',1500],['2平方公里',0],['5min',0],['附近【附件 1】500米',0],['500米和1公里',0]])assert.equal(questionRadius(q),v);
