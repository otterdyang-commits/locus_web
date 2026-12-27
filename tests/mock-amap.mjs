// Used only by the isolated test process. No off-machine SDK requests.
const actual=globalThis.fetch;
globalThis.fetch=async(url,options)=>{
 const u=new URL(url);
 if(u.hostname==='127.0.0.1')return actual(url,options);
 if(!['webapi.amap.com','restapi.amap.com'].includes(u.hostname) ||
    u.searchParams.getAll('jscode').length!==1 || u.searchParams.get('jscode')!==process.env.AMAP_JS_CODE ||
    u.searchParams.get('key')!==process.env.AMAP_JS_KEY)throw Error('incorrect forwarding');
 if(u.searchParams.has('callback'))return new Response(u.searchParams.get('callback')+'({"status":"1"})',{headers:{'Content-Type':'application/octet-stream'}});
 return Response.json({host:u.hostname,path:u.pathname,echo:u.searchParams.has('echo')?process.env.AMAP_JS_CODE:null});
};
