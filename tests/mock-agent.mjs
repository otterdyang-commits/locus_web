// Test worker preload. Return deterministic vendor responses, never use the network.
globalThis.fetch=async(url,opts)=>{
  const u=new URL(url), b=JSON.parse(opts.body);
  if(u.hostname==='api.deepseek.com'){
    const done=b.messages.some(m=>m.role==='tool');
    const message=done?{role:'assistant',content:'在500米内查询到1家咖啡店。'}:
      {role:'assistant',content:null,tool_calls:[{id:'test1',type:'function',function:{name:'qy_nearby',arguments:JSON.stringify({radius_m:3000,keywords:'咖啡'})}}]};
    return Response.json({choices:[{message,finish_reason:done?'stop':'tool_calls'}]});
  }
  if(u.hostname!=='aicloud.amap.com')throw Error('No external access');
  const {name,arguments:args}=b.params;
  let payload;
  if(name==='poi_category_stats'){
    if(args.request.area.radius!==500)throw Error('incorrect radius');
    payload={records:[{categoryId:'coffee',poiCount:1,poiList:[{poiId:'MATCH',poiName:'模拟咖啡'}]}]};
  }else if(name==='text_search'){
    payload={results:[{result:{pois:[{name:'模拟咖啡',location:'120,31',id:'OTHER'},{name:'模拟咖啡',location:'120.15,30.26',id:'MATCH'}]}}]};
  }else throw Error('unexpected tool');
  return Response.json({jsonrpc:'2.0',id:b.id,result:{content:[{type:'text',text:JSON.stringify(payload)}]}});
};
