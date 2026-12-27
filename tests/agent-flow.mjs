import {fork} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const child=fork('./tools/llm-proxy.mjs',[],{execArgv:['--import','./tests/mock-agent.mjs'],env:{
 PATH:process.env.PATH,LOCUS_PORT:'0',LOCUS_WEBSEARCH_OFF:'1',DEEPSEEK_API_KEY:'fixture',QIANYU_API_KEY:'fixture'
}});
try{
 const [{port}]=await once(child,'message',{signal:AbortSignal.timeout(12000)});
 const base='http://127.0.0.1:'+port;
 const r=await fetch(base+'/v1/agent/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
  scope:'z_outside',center:[120.15,30.26],radius_m:1000,city:'杭州',messages:[{role:'user',content:'附近500米内有多少家咖啡店？'}],stream:true
 })});
 const body=await r.text();
 assert(body.includes('[DONE]'));
 const trace=JSON.parse(r.headers.get('x-locus-trace'));
 assert(trace.some(t=>t.t==='qy_nearby'&&t.s==='ok'&&t.r===500),JSON.stringify(trace));
 const id=r.headers.get('x-locus-map').split(':')[0];
 const layer=await (await fetch(base+'/agent/map?id='+id)).json();
 assert.equal(layer.points.length,1);
 assert.equal(layer.points[0].x,120.15);
 console.log('Mock agent → 500 m statistics → correct branch → map passed');
}finally{child.kill()}
