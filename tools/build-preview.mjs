import fs from 'node:fs';
import {getOpeningInfo} from '../mcp/src/tools.mjs';
const db=JSON.parse(fs.readFileSync(new URL('../mcp/data/venue.json', import.meta.url)));
const rows=db.items.map(v=>[v.name,v.aliases||[],getOpeningInfo({id:v.id,date:db.data_as_of}).hours_detail||v.access.mode,v.access.note||'',v.source?.title||'',v.source?.url||'',v.amap_poi_id||'']);
fs.writeFileSync(new URL('../体验入口.html', import.meta.url),`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Locus 校园地点速查</title>
<style>
body{background:#f2f6fa;color:#142d47;margin:8vh auto;width:min(90%,720px);font:16px/1.75 system-ui}
header{color:#12635f;font-weight:650}h1{font-size:clamp(24px,5vw,38px);margin:14px 0}
input,article,button{border:1px solid #cfdae6;border-radius:12px;background:white;padding:14px;font:inherit;color:inherit}
input{width:100%;box-sizing:border-box}button{cursor:pointer;padding:4px 14px;margin:12px 8px 0 0}
article{margin:16px 0;padding:22px}h2{font-size:20px;margin:0 0 8px}a{color:#075aa6}small{display:block;color:#536579}p{margin:8px 0}
</style>
<header>LOCUS　浙江大学玉泉校区</header><h1>这个场地，什么时候能去？</h1>
<input aria-label="地点名称或别名" value="永谦" placeholder="输入地点名称或别名">
<nav></nav><main aria-live="polite"></main>
<small>离线资料截至 ${db.data_as_of}，共 ${rows.length} 条场地记录。开放与入校安排以最新公告为准。本页不调用 AI 或在线地图。</small>
<p><a href="index.html">打开完整地图与 AI 助手 →</a>　请按 README 配置服务和密钥。</p>
<script>
const data=${JSON.stringify(rows).replaceAll('<','\\u003c')};
const input=document.querySelector('input'),main=document.querySelector('main');
function add(parent,tag,text){const el=document.createElement(tag);el.textContent=text;parent.append(el);return el}
function show(){
 main.replaceChildren();
 for(const [name,aliases,hours,note,title,url,poi] of data){
 if(![name,...aliases].some(x=>x.includes(input.value.trim())))continue;
 const a=add(main,'article','');add(a,'h2',name);add(a,'p',hours);add(a,'p',note);
 if(poi)add(a,'small','高德 POI ID　'+poi);
 if(/^https?:/.test(url))add(a,'a',title||'查看资料来源').href=url;
 }
 if(!main.children.length)add(main,'p','资料中未匹配到场地，请缩短关键词或清空查看全部。')
}
for(const x of ['永谦','教三','图书馆','游泳池','全部'])add(document.querySelector('nav'),'button',x).onclick=()=>{input.value=x==='全部'?'':x;show()};
input.oninput=show;show();
</script></html>`);
