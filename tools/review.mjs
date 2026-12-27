import http from 'node:http';
import fs from 'node:fs';
const page=fs.readFileSync(new URL('../index.html',import.meta.url));
const server=http.createServer((req,res)=>{
  if(!['/','/index.html'].includes(req.url.split('?')[0])){
    res.writeHead(404);res.end();return;
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end(page);
});
server.on('error',e=>{console.error('页面服务启动失败', e.message);process.exitCode=1});
server.listen(8080,'127.0.0.1',()=>console.log('Locus 地图 http://127.0.0.1:8080/index.html'));
