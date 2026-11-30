'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const LOCAL_ONLY_STUDIO = process.env.LOCAL_ONLY_STUDIO === '1';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
function localStudioRequest(req) {
  const socketAddress = req.socket.remoteAddress || '';
  const localSocket = socketAddress === '127.0.0.1' || socketAddress === '::1' || socketAddress === '::ffff:127.0.0.1';
  // O Caddy encaminha o Host publico; o painel deve ser acessado no localhost.
  const localHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host || '');
  return localSocket && localHost && !req.headers['x-forwarded-for'];
}
const MAX_MEMBERS = Number(process.env.MAX_MEMBERS || process.env.MAX_VIEWERS || 12);
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 100);
const ROOT = path.resolve(__dirname, 'public');
const rooms = new Map();
const MIME = {'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon'};
const uid = (bytes = 6) => crypto.randomBytes(bytes).toString('base64url');

function send(res, status, obj) {
  if (res.writableEnded) return;
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(obj));
}
function push(res, obj) {
  if (!res || res.destroyed || res.writableEnded) return false;
  try { res.write(`data: ${JSON.stringify(obj)}\n\n`); return true; } catch { return false; }
}
function postBody(req) {
  return new Promise((resolve,reject) => {
    let data = ''; let len = 0;
    req.on('data', c => { len += c.length; if (len > 256*1024) { reject(new Error('Dados muito grandes')); req.destroy(); } else data += c.toString(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('JSON inválido')); } });
    req.on('error', reject);
  });
}
function memberPublic(m) { return {id:m.id, name:m.name, owner:m.owner, live:m.live, codecs:m.codecs, quality:m.quality, codec:m.codec}; }
function connected(r) { return [...r.members.values()].filter(m=>m.response); }
function roomPublic(r) {
  const online=connected(r);
  return {id:r.id, online:online.length, live:online.filter(m=>m.live).length, maxMembers:MAX_MEMBERS, createdAt:r.createdAt};
}
function others(r,id) { return connected(r).filter(m=>m.id!==id); }
function broadcast(r,obj,exceptId) { for(const m of connected(r)) if(m.id!==exceptId) push(m.response,obj); }
function broadcastStatus(r) { broadcast(r,{type:'status',...roomPublic(r)}); }
function codecList(x) { return Array.isArray(x)?x.filter(c=>typeof c==='string').slice(0,20):[]; }
function addMember(r,{owner=false,codecs=[]}={}) {
  r.seq+=1;
  const m={id:uid(10),token:uid(24),name:owner?'Anfitrião':`Participante ${r.seq}`,owner,codecs:codecList(codecs),
    response:null,seen:Date.now(),live:false,quality:'Automático',codec:'Automático',liveTimer:null};
  r.members.set(m.id,m);
  return m;
}
function removeMember(r,id) {
  const m=r.members.get(id); if(!m) return;
  r.members.delete(id);
  clearTimeout(m.liveTimer);
  if(m.response && !m.response.writableEnded) m.response.end();
  broadcast(r,{type:'member-left',id});
  broadcastStatus(r);
}
function auth(r,data) { const m=r.members.get(data.memberId); return m && m.token===data.token ? m : null; }
function credentials(r,m) { return {roomId:r.id,memberId:m.id,token:m.token,name:m.name,owner:m.owner,...roomPublic(r)}; }
function serveStatic(req,res,url) {
  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  try { rel = decodeURIComponent(rel); } catch { send(res,400,{error:'URL inválida'}); return; }
  const filepath = path.resolve(ROOT, '.' + rel);
  if (filepath !== ROOT && !filepath.startsWith(ROOT + path.sep)) { send(res,403,{error:'Bloqueado'}); return; }
  fs.stat(filepath,(err,stat) => {
    if (err || !stat.isFile()) { send(res,404,{error:'Página não encontrada'}); return; }
    res.writeHead(200,{'Content-Type':MIME[path.extname(filepath)] || 'application/octet-stream','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Permissions-Policy':'display-capture=(self), microphone=(self), camera=()'});
    if(req.method==='HEAD') res.end(); else fs.createReadStream(filepath).pipe(res);
  });
}
async function handler(req,res) {
  const url = new URL(req.url,'http://localhost');
  if (req.method === 'GET' && url.pathname === '/api/config') {
    const iceServers = [{urls: 'stun:stun.l.google.com:19302'}];
    if(process.env.TURN_URL) iceServers.push({urls:process.env.TURN_URL.split(','),username:process.env.TURN_USERNAME||'',credential:process.env.TURN_CREDENTIAL||''});
    return send(res,200,{iceServers,maxMembers:MAX_MEMBERS,publicBaseUrl:PUBLIC_BASE_URL,studioLocalOnly:LOCAL_ONLY_STUDIO});
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/rooms/')) {
    const room=rooms.get(url.pathname.split('/').pop());
    return room ? send(res,200,roomPublic(room)) : send(res,404,{error:'Sala não encontrada ou encerrada'});
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
    const r=rooms.get(url.searchParams.get('roomId'));
    if (!r) return send(res,404,{error:'Sala não encontrada'});
    const m=auth(r,{memberId:url.searchParams.get('memberId'),token:url.searchParams.get('token')});
    if (!m) return send(res,403,{error:'Acesso não autorizado'});
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});
    res.write(': connected\n\n');
    if(m.response && m.response!==res) { const old=m.response; m.response=null; old.end(); }
    const first=!m.response;
    clearTimeout(m.liveTimer);
    m.response=res; m.seen=Date.now();
    push(res,{type:'hello',self:memberPublic(m),members:others(r,m.id).map(memberPublic),...roomPublic(r)});
    if(first) broadcast(r,{type:'member-joined',member:memberPublic(m)},m.id);
    broadcastStatus(r);
    const ping=setInterval(()=> { if(res.destroyed) return clearInterval(ping); res.write(': ping\n\n'); m.seen=Date.now(); },20000);
    res.on('close',()=> {
      clearInterval(ping);
      if(m.response!==res) return;
      m.response=null; m.seen=Date.now();
      broadcast(r,{type:'member-left',id:m.id});
      broadcastStatus(r);
      // Permite reconexões breves sem encerrar a transmissão deste participante.
      if(m.live) m.liveTimer=setTimeout(()=>{ if(!m.response && m.live){ m.live=false; broadcastStatus(r); } },5000).unref();
    });
    return;
  }
  if(req.method === 'POST' && url.pathname.startsWith('/api/')) {
    let data; try { data=await postBody(req); } catch(e) { return send(res,400,{error:e.message}); }
    if(url.pathname==='/api/rooms') {
      if(LOCAL_ONLY_STUDIO && !localStudioRequest(req)) return send(res,403,{error:'Por seguranca, crie a sala neste PC em http://localhost:3000'});
      if(rooms.size>=MAX_ROOMS) return send(res,503,{error:'Limite de salas alcançado'});
      const r={id:uid(9),members:new Map(),seq:0,createdAt:Date.now()};
      rooms.set(r.id,r);
      const m=addMember(r,{owner:true,codecs:data.codecs});
      return send(res,201,credentials(r,m));
    }
    const r=rooms.get(data.roomId);
    if(!r) return send(res,404,{error:'Sala não encontrada'});
    if(url.pathname==='/api/join') {
      // Retoma a mesma vaga após recarregar a página, se ainda existir.
      const resumed=auth(r,data);
      if(resumed) { if(data.codecs) resumed.codecs=codecList(data.codecs); return send(res,200,credentials(r,resumed)); }
      if(r.members.size>=MAX_MEMBERS) return send(res,429,{error:'Sala cheia. Limite de participantes simultâneos atingido.'});
      const m=addMember(r,{codecs:data.codecs});
      return send(res,201,credentials(r,m));
    }
    const m=auth(r,data);
    if(!m) return send(res,403,{error:'Acesso negado'});
    m.seen=Date.now();
    if(url.pathname==='/api/status') {
      m.live=Boolean(data.live);
      m.quality=String(data.quality||'Automático').slice(0,30);
      m.codec=String(data.codec||'Automático').slice(0,24);
      broadcast(r,{type:'member-live',member:memberPublic(m)},m.id);
      broadcastStatus(r);
      return send(res,200,{ok:true});
    }
    if(url.pathname==='/api/signal') {
      if(!['offer','answer','ice'].includes(data.kind) || typeof data.payload!=='object' || data.payload===null) return send(res,400,{error:'Sinalização inválida'});
      const target=r.members.get(data.to);
      if(!target || target.id===m.id) return send(res,404,{error:'Participante desconectado'});
      // "pub" identifica quem envia o vídeo nessa conexão: o remetente ou o destinatário.
      if(data.pub!==m.id && data.pub!==target.id) return send(res,400,{error:'Conexão inválida'});
      push(target.response,{type:'signal',from:m.id,pub:data.pub,kind:data.kind,payload:data.payload});
      return send(res,200,{ok:true});
    }
    if(url.pathname==='/api/leave') { removeMember(r,m.id); return send(res,200,{ok:true}); }
    return send(res,404,{error:'API desconhecida'});
  }
  if(req.method==='GET'||req.method==='HEAD') return serveStatic(req,res,url);
  send(res,405,{error:'Método não permitido'});
}
const server=http.createServer((req,res)=> { handler(req,res).catch(e=> {console.error(e);send(res,500,{error:'Erro interno'});}); });
server.keepAliveTimeout=65_000;
if (require.main === module) {
  server.listen(PORT,HOST,()=>console.log(`LiveForge disponivel em http://${HOST}:${PORT}`));
}
module.exports = server;
setInterval(()=>{
  const now=Date.now();
  for(const [id,r] of rooms) {
    for(const m of [...r.members.values()]) if(!m.response && now-m.seen>45000) removeMember(r,m.id);
    // Sala vazia por 30 minutos é encerrada.
    if(r.members.size>0) r.emptySince=null;
    else if(!r.emptySince) r.emptySince=now;
    else if(now-r.emptySince>30*60*1000) rooms.delete(id);
  }
},30000).unref();
