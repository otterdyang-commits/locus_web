import {events,venues} from './data.js';
import {shanghaiDay,distKm,phaseOf} from './hotspots.js';
const $=id=>document.getElementById(id);
const centers=new Map(events.map(e=>[e.place,e]));
const place=$('place'),search=$('search'),out=$('results');
for(const name of centers.keys())place.add(new Option(name,name));
place.value='天目里';
let radius=10, period='全部', service=false;
const originalHint=$('hint').textContent;
function add(parent,tag,text=''){
 const el=document.createElement(tag);el.textContent=text;parent.append(el);return el;
}
function link(parent,title,url){
 if(!/^https?:\/\//.test(url))return;
 const a=add(parent,'a',title+' ↗');a.target='_blank';a.rel='noopener noreferrer';a.href=url;
}
function options(id,values,selected,action){
 for(const value of values){
  const el=add($(id),'button',typeof value==='number'?value+' km':value);
  if(value===selected)el.className='on';
  el.onclick=()=>{for(const x of $(id).querySelectorAll('button'))x.classList.toggle('on',x===el);action(value);render()};
 }
}
options('range',[1,3,5,10,'全市'],10,x=>radius=x);
options('period',['全部','今天','近两周','下周','已结束'],'全部',x=>period=x);
function tab(isService){
 service=isService;search.value='';
 search.placeholder=service?'搜索场地或别名，如「图书馆」':'搜索活动、地点，如「天目里」';
 $('filters').hidden=service;
 $('service').classList.toggle('on',service);$('activity').classList.toggle('on',!service);
 render();
}
$('activity').onclick=()=>tab(false);
$('service').onclick=()=>tab(true);
place.onchange=()=>{$('hint').textContent=originalHint;tab(false)};
search.oninput=render;
$('locate').onclick=()=>{
 const fail=()=>{$('hint').textContent='未能定位，请选择杭州的探索中心。'};
 if(!navigator.geolocation)return fail();
 $('hint').textContent='正在定位，位置仅用于本机估算距离…';
 navigator.geolocation.getCurrentPosition(({coords})=>{
  const name='我的位置';
  if(!centers.has(name))place.add(new Option(name,name));
  centers.set(name,{lng:coords.longitude,lat:coords.latitude});
  place.value=name;tab(false);
  $('hint').textContent='定位只在本机使用。坐标系和定位精度可能影响距离，当前活动仅覆盖杭州。';
 },fail,{timeout:9000});
};
function render(){
 out.replaceChildren();$('points').replaceChildren();
 const term=search.value.trim().toLowerCase();
 if(service){
  const matches=venues.filter(([name,aliases])=>[name,...aliases].join(' ').toLowerCase().includes(term));
  $('info').textContent='场地资料库 · 杭州玉泉校区 · '+matches.length+' 条 · 独立于活动半径';
  for(const [name,,hours,note,url] of matches){
   const a=add(out,'article');add(a,'h2',name);add(a,'p',hours);add(a,'p',note);link(a,'资料来源',url);
  }
  if(!matches.length)add(out,'p','未收录该场地，试试“图书馆”或“永谦”。');
  return;
 }
 const now=Date.now(),day=86400000,today=Date.parse(shanghaiDay(now)+'T00:00:00+08:00');
 const monday=today+(7-(new Date(today+8*3600000).getUTCDay()+6)%7)*day;
 const [from,to]=({'今天':[today,today+day],'近两周':[today-13*day,today+day],'下周':[monday,monday+7*day]})[period]||[];
 const center=centers.get(place.value);
 const rows=events.map(e=>({...e,d:distKm(center,e)})).filter(e=>
  (radius==='全市'||e.d<=radius)&&(e.place+e.title).toLowerCase().includes(term)&&
  (period==='全部'||(period==='已结束'?Date.parse(e.endAt)<now:Date.parse(e.startAt)<to&&Date.parse(e.endAt)>=from))
 ).sort((a,b)=>a.d-b.d);
 const scale=radius==='全市'?Math.max(1,...rows.map(e=>e.d)):radius;
 const dates=from?shanghaiDay(from).slice(5)+' 至 '+shanghaiDay(to-1).slice(5):period;
 $('info').textContent=place.value+' · '+dates+' · '+rows.length+' 条活动 · 按距离排序';
 for(const e of rows){
  const dot=add($('points'),'em');
  const angle=Math.atan2(e.lat-center.lat,(e.lng-center.lng)*Math.cos(center.lat*Math.PI/180));
  dot.style.left=50+46*Math.cos(angle)*e.d/scale+'%';
  dot.style.top=50-46*Math.sin(angle)*e.d/scale+'%';
  const a=add(out,'article'),head=add(a,'div');head.className='meta';
  add(head,'small',({now:'进行中',future:'即将开始',today:'今天稍后',past:'已结束'})[phaseOf(e,now)]);
  add(head,'span',e.d<0.05?'探索中心附近':'约 '+e.d.toFixed(1)+' km');
  add(a,'h2',e.title);add(a,'p',e.place);
  const foot=add(a,'div');foot.className='meta';
  add(foot,'span',e.startAt.slice(0,10)+' 至 '+e.endAt.slice(0,10));
  link(foot,'来源',e.source.url);
  link(foot,'高德地图','https://uri.amap.com/marker?position='+e.lng+','+e.lat+'&name='+encodeURIComponent(e.place)+'&src=Locus&coordinate=gaode&callnative=0');
 }
 if(!rows.length)add(out,'p','当前条件下没有收录的活动。试试「全市」和「全部」，或换一个关键词。');
}
render();
