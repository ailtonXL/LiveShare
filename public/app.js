'use strict';

const $ = id => document.getElementById(id);
const codecNames = {AV1:'AV1',H265:'H.265 / HEVC',H264:'H.264 / AVC',VP9:'VP9',VP8:'VP8'};
const codecMime = {AV1:'video/AV1',H265:'video/H265',H264:'video/H264',VP9:'video/VP9',VP8:'video/VP8'};
// As opções de CPU/GPU são preferências de codec; WebRTC não fornece uma API
// universal para obrigar o navegador a usar determinado encoder de hardware.
const codecPriority = ['AV1','H265','H264','VP9','VP8'];
const codecPolicy = globalThis.LiveForgeCodecPolicy;
const encoderModeOrder = {
  auto: codecPriority,
  gpu: codecPriority,
  cpu: ['AV1','VP9','VP8','H264','H265']
};
const qualityNames = {auto:'Automático',native:'Nativa',2160:'4K (2160p)',1440:'1440p',1080:'1080p',720:'720p',480:'480p'};
const params = new URLSearchParams(location.search);
const watchId = params.get('watch') || params.get('sala');
const wantsNewRoom = params.has('nova');
let iceServers = [{urls:'stun:stun.l.google.com:19302'}];
let publicBaseUrl = ''; // Definido pelo instalador; nunca usa localhost no link do espectador.
let toastTimeout = 0;
const supportedVideo = typeof RTCRtpSender !== 'undefined' ? (RTCRtpSender.getCapabilities?.('video')?.codecs || []) : [];
const receiveVideo = typeof RTCRtpReceiver !== 'undefined' ? (RTCRtpReceiver.getCapabilities?.('video')?.codecs || []) : [];
const localCodecs = new Set(supportedVideo.map(c=>c.mimeType.toLowerCase()));
const remoteCodecs = new Set(receiveVideo.map(c=>c.mimeType.toLowerCase()));
// Cada pessoa na sala é um participante: pode assistir e transmitir ao mesmo tempo.
// host.peers = conexões em que EU envio vídeo; incoming = conexões em que recebo de outro participante.
const host = {roomId:null,memberId:null,token:null,name:'',owner:false,events:null,stream:null,members:new Map(),peers:new Map(),live:false,startTime:0,starting:false,statsTimer:null,clockTimer:null,analysisAbort:false,autoRecommendation:null,benchmarkResults:[]};
const incoming = new Map();

function notify(message,error=false) { const el=$('toast');el.textContent=message;el.className='toast show'+(error?' error':'');clearTimeout(toastTimeout);toastTimeout=setTimeout(()=>el.classList.remove('show'),4500); }
async function api(url, data) {
  const opts = data===undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)};
  let resp; try { resp=await fetch(url,opts); } catch { throw new Error('Servidor indisponível. Confira sua conexão.'); }
  const json=await resp.json().catch(()=>({}));
  if(!resp.ok) throw new Error(json.error||`Erro HTTP ${resp.status}`);
  return json;
}
function topLive(live) { $('topStatus').className='pill '+(live?'pill-live':'pill-idle');$('statusText').textContent=live?'AO VIVO':'OFFLINE'; }
function formatTime(total) { total=Math.max(0,Math.floor(total));const h=String(Math.floor(total/3600)).padStart(2,'0'),m=String(Math.floor(total/60)%60).padStart(2,'0'),s=String(total%60).padStart(2,'0');return `${h}:${m}:${s}`; }
function prettyCodec(mime) { if (!mime) return '—';return mime.split('/').pop().toUpperCase().replace('H265','H.265').replace('H264','H.264'); }
function shareOrigin() {return publicBaseUrl || globalThis.liveForgeDesktop?.shareOrigin || location.origin;}
function hostLink() {return `${shareOrigin()}/?watch=${encodeURIComponent(host.roomId)}`;}
function memberName(id) {return host.members.get(id)?.name || 'Participante';}
function maxHeight() { const q=$('qualitySelect').value;return q==='auto'?(host.autoRecommendation?.height||Infinity):q==='native'?Infinity:Number(q); }
function targetFps() {return $('fpsSelect').value==='auto'?(host.autoRecommendation?.fps||60):Number($('fpsSelect').value);}
function estimateBitrate(height,fps,codec) {
  const h=Math.min(height||1080,4320), area=(h*h*16/9)/(1920*1080);
  const factor=({AV1:.66,H265:.77,VP9:.85,H264:1.08,VP8:1.20})[codec]||.90;
  return Math.max(550_000,Math.min(48_000_000,Math.round(6_000_000*area*(fps/30)*factor)));
}
function chosenOrder() {
  const selected=$('codecSelect').value;
  const preferred=encoderModeOrder[$('encoderModeSelect').value]||codecPriority;
  const tested=host.autoRecommendation?.codec;
  const approvedOrder=host.autoRecommendation?.order;
  const ranked=approvedOrder?.length?approvedOrder:(tested?[tested,...preferred.filter(x=>x!==tested)]:['H264','VP8','VP9','H265','AV1']);
  return selected==='auto'?ranked:[selected,...ranked.filter(x=>x!==selected)];
}
function modeDescription() {
  const mode=$('encoderModeSelect').value;
  const msg={
    auto:'Perfil pronto: verifica AV1 → H.265 → H.264 na GPU reconhecida. Sem identificação confiável, utiliza H.264.',
    gpu:'Prioridade de codec: AV1 → H.265 → H.264, conforme modelo da GPU e suporte WebRTC.',
    cpu:'Prefere VP9/VP8, sem garantia de uso de CPU. Use codec manual se quiser controle adicional.'
  };
  $('encoderModeNote').textContent=msg[mode]||msg.auto;
  $('hardwareSummary').textContent=mode==='auto'?'Hardware First · eficiência e compatibilidade':
    mode==='gpu'?'Preferência: aceleração por hardware':'Preferência: codificação por software';
}
// Nunca inferir GPU apenas pelo codec, nem software apenas pelo nome da placa.
function classifyEncoder(implementation, powerEfficient) {
  const raw=String(implementation||'').trim();
  if (raw) {
    if (/nvenc|\bamf\b|\bqsv\b|vaapi|video\s*toolbox|videotoolbox|gpu.*video.*accelerator|mediafoundationvideoencodeaccelerator|hardware.*encod|intel.*hardware|d3d11.*encod/i.test(raw))
      return {kind:'gpu', label:'GPU / hardware',detail:raw};
    if (/libaom|libvpx|libsvt|svt.av1|openh264|x264|software|\blibaom\b|rav1e/i.test(raw))
      return {kind:'cpu',label:'CPU / software',detail:raw};
    return {kind:'unknown',label:'Não identificado',detail:raw};
  }
  if (powerEfficient===true) return {kind:'unknown',label:'Eficiente (GPU não confirmada)',detail:'Indicador de eficiência energética; não comprova o uso da GPU'};
  if (powerEfficient===false) return {kind:'unknown',label:'Não identificado',detail:'Indicador de eficiência baixa; não confirma uso da CPU'};
  return {kind:'unknown',label:'Não informado pelo navegador',detail:'Consulte chrome://webrtc-internals para dados adicionais'};
}
function renderEncoderStats() {
  const box=$('encoderDetails');
  if(!box) return;
  box.replaceChildren();
  const readings=[...host.peers.entries()].filter(([,p])=>p.pc.signalingState!=='closed').map(([id,p])=>({id,...(p.encoderStats||{})}));
  const known=readings.filter(r=>r.encoder?.kind&&r.encoder.kind!=='unknown');
  const labels=[...new Set(known.map(r=>r.encoder.kind))];
  $('metricEncoder').textContent=!host.live?'—':!readings.length?'Aguardando':
    known.length!==readings.length?'Não identificado':labels.length===1?(labels[0]==='gpu'?'GPU':'CPU'):'Misto';
  $('encoderActualNote').textContent=!host.live?'Inicie uma live e conecte um espectador':
    !readings.length?'Conecte um espectador para medir':known.length===readings.length?'Detectado pela implementação do encoder':'O navegador não informou o suficiente para confirmar';
  if(!readings.length) {
    const empty=document.createElement('p');empty.className='encoder-empty';empty.textContent=host.live?'Aguardando outro participante entrar na sala para ler a codificação real.':'Inicie a transmissão com outra pessoa na sala para verificar CPU/GPU.';box.append(empty);return;
  }
  for(let i=0;i<readings.length;i++) {
    const r=readings[i],enc=r.encoder||{label:'Aguardando estatísticas',detail:''};
    const item=document.createElement('div');item.className='encoder-viewer';
    const title=document.createElement('div');title.className='encoder-viewer-title';
    const person=document.createElement('strong');person.textContent=memberName(r.id);
    const kind=document.createElement('span');kind.className='encoder-badge '+(enc.kind||'unknown');kind.textContent=enc.label;
    title.append(person,kind);
    const summary=document.createElement('p');summary.textContent=[r.codec||'Codec pendente',r.width&&r.height?`${r.width}×${r.height}`:null,Number.isFinite(r.fps)?`${r.fps.toFixed(0)} FPS`:null,Number.isFinite(r.encodeMs)?`${r.encodeMs.toFixed(1)} ms/quadro` : null].filter(Boolean).join(' · ');
    const detail=document.createElement('small');detail.textContent=enc.detail||'Aguardando informações do encoder';
    item.append(title,summary,detail);
    if(r.limitation==='cpu'||r.limitation==='bandwidth'){
      const warning=document.createElement('small');warning.className='encoder-warning';warning.textContent=r.limitation==='cpu'?'Limitação atual: processamento/CPU':'Limitação atual: banda de rede';item.append(warning);
    }
    box.append(item);
  }
}
function codecLabels() { return codecPriority.filter(c=>localCodecs.has(codecMime[c].toLowerCase())); }
function videoSettings() {return host.stream?.getVideoTracks()[0]?.getSettings()||{};}
function updateCaptureUi() {
  const s=videoSettings();
  $('metricResolution').innerHTML=s.width&&s.height?`${s.width}×${s.height}`:'—';
  $('metricResolutionNote').textContent=s.width&&s.height?'Resolução da fonte selecionada':'Aguardando fonte';
  $('previewMeta').textContent=host.live?`${s.width||'?'} × ${s.height||'?'} · CAPTURANDO`:'SEM FONTE';
  const q=$('qualitySelect').value;
  $('videoQualityLabel').textContent=q==='auto'?'Melhor resolução disponível':(qualityNames[q]||q);
  $('videoFpsLabel').textContent=$('fpsSelect').value==='auto'?'FPS adaptativo':`${targetFps()} FPS`;
  $('qualityTag').textContent=q==='auto'?'INTELIGENTE':q==='native'?'SEM LIMITE':'MANUAL';
}
function hardwareUi() {
  const platform=navigator.userAgentData?.platform||navigator.platform||'Navegador';
  $('platformName').textContent=platform.replace('Win32','Windows').replace('MacIntel','macOS');
  modeDescription();
  const chips=$('codecChips');
  chips.replaceChildren();
  for(const code of ['AV1','H265','H264','VP9','VP8']) {
    const supported=localCodecs.has(codecMime[code].toLowerCase());
    const span=document.createElement('span');span.className='compat-chip'+(supported?' active':'');
    span.textContent=codecNames[code]+(supported?' ✓':' —');span.title=supported?'Codec anunciado pelo navegador':'Codec não anunciado pelo navegador';chips.append(span);
    const option=$('codecSelect').querySelector(`option[value="${code}"]`);
    if(option) { option.disabled=!supported; if(!supported) option.textContent=codecNames[code]+' (indisponível)'; }
  }
  const refreshInfo=()=>{$('codecInfo').textContent=codecLabels().length ? 'Disponíveis para envio: '+codecLabels().map(c=>codecNames[c]).join(', ') : 'Navegador sem suporte a WebRTC detectado';};
  hardwareUi.refreshInfo=refreshInfo;refreshInfo();
  $('bitrateRange').addEventListener('input',()=> {$('bitrateValue').textContent=Number($('bitrateRange').value)===0?'Auto':`${$('bitrateRange').value} Mbps`;});
}
function showHostUi() {
  renderStage();
  $('videoPlaceholder').hidden=Boolean(host.stream);
  $('preview').classList.toggle('visible',Boolean(host.stream));
  $('liveOverlay').hidden=!host.live;
  $('startBtn').hidden=host.live;
  $('stopBtn').hidden=!host.live;
  $('audioToggle').disabled=host.live;
  $('startText').textContent=host.starting?'Preparando transmissão...':'Iniciar transmissão';
  $('startBtn').disabled=host.starting;
  $('cancelAnalysisBtn').hidden=true;
  updateCaptureUi();
}
function auth() {return {roomId:host.roomId,memberId:host.memberId,token:host.token};}
async function sendHostStatus() {
  if(!host.memberId) return;
  try { await api('/api/status',{...auth(),live:host.live,quality:qualityNames[$('qualitySelect').value]||'Auto',codec:codecNames[$('codecSelect').value]||'Automático'}); }
  catch(e) {console.warn(e);}
}
function storageGet(key) {try {return JSON.parse(sessionStorage.getItem(key)||'null');} catch {return null;}}
function storageSet(key,value) {try {sessionStorage.setItem(key,JSON.stringify(value));} catch { /* navegação privada */ }}
function adoptCredentials(c) {
  host.roomId=c.roomId;host.memberId=c.memberId;host.token=c.token;host.name=c.name;host.owner=c.owner;
  storageSet('liveforge-member:'+c.roomId,{memberId:c.memberId,token:c.token});
}
async function joinRoom(roomId) {
  const cached=storageGet('liveforge-member:'+roomId)||{};
  adoptCredentials(await api('/api/join',{roomId,memberId:cached.memberId,token:cached.token,codecs:[...remoteCodecs]}));
}
function roomTexts() {
  const guest=!host.owner && Boolean(watchId);
  if(guest) {
    $('pageTitle').innerHTML='Você está na sala. <span class="gradient-text">Assista ou transmita.</span>';
    $('pageSubtitle').textContent='As telas compartilhadas aparecem abaixo. Para mostrar a sua, clique em Iniciar transmissão.';
    $('roomTitle').textContent=`Sala compartilhada · você é ${host.name}`;
    $('newRoomLink').hidden=false;
  } else $('roomTitle').textContent='Sua sala de transmissão';
}
async function initHost() {
  try {
    const config=await api('/api/config');iceServers=config.iceServers;publicBaseUrl=config.publicBaseUrl||'';
    let roomId=watchId || (wantsNewRoom?null:storageGet('liveforge-own-room'));
    if(roomId) {
      try {await joinRoom(roomId);}
      catch(e) {
        if(watchId) {$('roomUrlText').textContent='Sala não encontrada';$('stageEmpty').querySelector('strong').textContent=e.message;$('newRoomLink').hidden=false;$('startBtn').disabled=true;notify(e.message,true);return;}
        roomId=null;
      }
    }
    if(!roomId) {
      adoptCredentials(await api('/api/rooms',{codecs:[...remoteCodecs]}));
      storageSet('liveforge-own-room',host.roomId);
      if(wantsNewRoom) history.replaceState(null,'','/');
    }
    roomTexts();
    $('roomUrlText').textContent=hostLink();
    connectHostEvents();
  } catch(e) {notify(e.message,true);$('roomUrlText').textContent='Servidor indisponível';}
}
function updateRoomMetrics(online,liveCount) {
  if(Number.isFinite(online)) $('metricViewers').innerHTML=`${online} <small>na sala</small>`;
  if(Number.isFinite(liveCount)) $('metricLiveNote').textContent=liveCount===0?'Ninguém transmitindo':liveCount===1?'1 transmitindo':`${liveCount} transmitindo`;
}
function connectHostEvents() {
  host.events?.close();
  const url=`/api/events?roomId=${encodeURIComponent(host.roomId)}&memberId=${encodeURIComponent(host.memberId)}&token=${encodeURIComponent(host.token)}`;
  host.events=new EventSource(url);
  host.events.onmessage=async ({data}) => {
    let ev;try {ev=JSON.parse(data);}catch{return;}
    try {
      if(ev.type==='hello') {
        // Estado completo após (re)conexão: refaz todas as conexões de vídeo.
        for(const id of [...host.peers.keys()]) closeHostPeer(id);
        for(const id of [...incoming.keys()]) closeIncoming(id);
        host.members.clear();
        for(const m of ev.members) host.members.set(m.id,m);
        updateRoomMetrics(ev.online,ev.live);renderStage();
        await sendHostStatus();
        if(host.live) for(const m of host.members.values()) await ensureHostPeer(m.id,m.codecs);
      } else if(ev.type==='member-joined') {
        closeHostPeer(ev.member.id);closeIncoming(ev.member.id);
        host.members.set(ev.member.id,ev.member);renderStage();
        if(host.live) await ensureHostPeer(ev.member.id,ev.member.codecs);
      } else if(ev.type==='member-left') {
        host.members.delete(ev.id);closeHostPeer(ev.id);closeIncoming(ev.id);renderStage();
      } else if(ev.type==='member-live') {
        host.members.set(ev.member.id,{...host.members.get(ev.member.id),...ev.member});
        if(!ev.member.live) closeIncoming(ev.member.id);
        renderStage();
      } else if(ev.type==='signal') {
        if(ev.pub===host.memberId) await handleHostSignal({viewerId:ev.from,kind:ev.kind,payload:ev.payload});
        else if(ev.pub===ev.from) await handleIncomingSignal(ev);
      } else if(ev.type==='status') updateRoomMetrics(ev.online,ev.live);
    } catch(e) {console.error('Sinalização:',e);}
  };
  host.events.onerror=()=> {if(host.live||incoming.size) notify('Reconectando o canal de sinalização...');};
}
async function hostSignal(to,kind,payload) {
  return api('/api/signal',{...auth(),to,pub:host.memberId,kind,payload});
}
function closeHostPeer(id) {const peer=host.peers.get(id);if(!peer)return;peer.pc.onconnectionstatechange=null;peer.pc.close();host.peers.delete(id);renderEncoderStats();}
function preferVideoCodec(peer) {
  const transceiver=peer.pc.getTransceivers().find(t=>t.sender===peer.videoSender);
  if(!transceiver?.setCodecPreferences || !supportedVideo.length) return;
  const viewerAvailable=new Set((peer.viewerCodecs||[]).map(c=>c.toLowerCase()));
  const priority=chosenOrder().filter(k=>localCodecs.has(codecMime[k].toLowerCase()));
  const usable=priority.filter(k=>!viewerAvailable.size||viewerAvailable.has(codecMime[k].toLowerCase()));
  // Inclui alternativas para negociação caso um perfil específico não seja compatível.
  const sorted=usable.flatMap(k=>supportedVideo.filter(c=>c.mimeType.toLowerCase()===codecMime[k].toLowerCase()));
  const remaining=supportedVideo.filter(c=>!sorted.includes(c));
  try {transceiver.setCodecPreferences([...sorted,...remaining]);} catch(e) {console.warn('Preferência de codec não aplicada:',e.message);}
}
async function ensureHostPeer(id,viewerCodecs) {
  if(!host.live||!host.stream) return;
  if(host.peers.has(id)) return;
  const pc=new RTCPeerConnection({iceServers});
  const entry={pc,viewerCodecs:viewerCodecs||[],videoSender:null,factor:1,lastBytes:null,lastTimestamp:null,negotiating:false,pendingOffer:false,pendingIce:[],statsCodec:'',encoderStats:null};
  host.peers.set(id,entry);
  try {
    for(const track of host.stream.getTracks()) {const sender=pc.addTrack(track,host.stream);if(track.kind==='video') entry.videoSender=sender;}
    pc.onicecandidate=e=>{if(e.candidate) hostSignal(id,'ice',e.candidate.toJSON()).catch(()=>{});};
    pc.onconnectionstatechange=()=>{if(pc.connectionState==='failed') {notify(`Falha na conexão com ${memberName(id)}. Verifique STUN/TURN.`,true);}};
    preferVideoCodec(entry);
    await offerPeer(id,entry);
    await applySenderSettings(entry);
  } catch(e) {console.warn(e);closeHostPeer(id);}
}
async function offerPeer(id,peer) {
  if(!peer || peer.pc.signalingState==='closed') return;
  if(peer.negotiating || peer.pc.signalingState!=='stable') {peer.pendingOffer=true;return;}
  peer.negotiating=true;
  try {
    preferVideoCodec(peer);
    const offer=await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    await hostSignal(id,'offer',{type:offer.type,sdp:offer.sdp});
  } finally {peer.negotiating=false;}
}
async function handleHostSignal(ev) {
  const peer=host.peers.get(ev.viewerId);if(!peer)return;
  if(ev.kind==='answer') {
    if(peer.pc.signalingState==='have-local-offer') await peer.pc.setRemoteDescription(ev.payload);
    while(peer.pc.remoteDescription && peer.pendingIce.length) {
      try {await peer.pc.addIceCandidate(peer.pendingIce.shift());} catch(e) {console.debug('ICE host:',e.message);} 
    }
    if(peer.pendingOffer && peer.pc.signalingState==='stable') {peer.pendingOffer=false;await offerPeer(ev.viewerId,peer);}
  } else if(ev.kind==='ice') {
    if(peer.pc.remoteDescription) {
      try {await peer.pc.addIceCandidate(ev.payload);} catch(e){console.debug('ICE host:',e.message);} 
    } else peer.pendingIce.push(ev.payload);
  }
}
async function applySenderSettings(peer) {
  if(!peer.videoSender || peer.pc.signalingState==='closed')return;
  const track=host.stream?.getVideoTracks()[0];if(!track)return;
  const settings=track.getSettings();const h=settings.height||1080;
  const selectedHeight=Math.min(maxHeight(),h);
  const extra=$('adaptiveToggle').checked&&peer.factor<.45?1.35:1;
  const scale=Math.max(1,h/selectedHeight)*extra;
  const viewerAvailable=new Set((peer.viewerCodecs||[]).map(c=>String(c).toLowerCase()));
  const code=chosenOrder().find(c=>localCodecs.has(codecMime[c].toLowerCase()) && (!viewerAvailable.size||viewerAvailable.has(codecMime[c].toLowerCase())))||'H264';
  const bitrateOverride=Number($('bitrateRange').value);
  const target=bitrateOverride?bitrateOverride*1_000_000:((code===host.autoRecommendation?.codec?host.autoRecommendation.bitrate:null)||estimateBitrate(selectedHeight,targetFps(),code));
  const params=peer.videoSender.getParameters();
  if(!params.encodings?.length) return;
  params.encodings[0].maxBitrate=Math.max(200_000,Math.round(target*peer.factor));
  params.encodings[0].maxFramerate=targetFps();
  params.encodings[0].scaleResolutionDownBy=Math.max(1,Number(scale.toFixed(3)));
  params.degradationPreference='maintain-resolution';
  try {await peer.videoSender.setParameters(params);}
  catch(e) {
    // Alguns navegadores rejeitam propriedades opcionais. Repetir só com bitrate e FPS.
    try {const fallback=peer.videoSender.getParameters();if(fallback.encodings?.[0]) {fallback.encodings[0].maxBitrate=Math.max(200_000,Math.round(target*peer.factor));fallback.encodings[0].maxFramerate=targetFps();await peer.videoSender.setParameters(fallback);}}
    catch(err){console.warn('Parâmetros de transmissão:',err.message);}
  }
}
async function applyAllSettings(renegotiate=false) {
  updateCaptureUi();if(!host.live)return;
  await Promise.allSettled([...host.peers.values()].map(p=>applySenderSettings(p)));
  if(renegotiate) for(const [id,peer] of host.peers) await offerPeer(id,peer).catch(console.warn);
  sendHostStatus();
}

// Pré-live v1.6: somente checagem de capacidades. Não codifica vídeo de teste,
// não mede FPS e não reduz resolução com base em benchmark instável.
function preflightLog(message, progress) {
  const box=$('preflightStatus');
  if(box){box.textContent=message;box.hidden=false;}
  if(progress!==undefined && $('preflightProgress'))$('preflightProgress').value=progress;
}
// A detecção da GPU roda UMA vez, ao abrir a página, fora da captura de tela.
// Abrir contextos WebGL "high-performance", WebGPU ou consultas de encoder
// durante a captura derrubava a aba ("Ah, não!") em alguns drivers.
let gpuModelCache=null;
function gpuModelFromWebGl(){
  if(gpuModelCache!==null)return gpuModelCache;
  gpuModelCache='';
  try {
    const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
    const gl=canvas.getContext('webgl',{failIfMajorPerformanceCaveat:false,preserveDrawingBuffer:false,antialias:false});
    if(!gl)return gpuModelCache;
    const dbg=gl.getExtension('WEBGL_debug_renderer_info');
    gpuModelCache=dbg?String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)||''):'';
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }catch{}
  return gpuModelCache;
}
async function detectGpuModel(){return gpuModelFromWebGl();}
function preflightRows(rows){
  const container=$('preflightResults');if(!container)return;
  container.replaceChildren();
  for(const r of rows){
    const row=document.createElement('div');row.className='bench-result';
    const name=document.createElement('strong');name.textContent=codecNames[r.codec]||r.codec;
    const summary=document.createElement('span');
    const description=!r.webRtc?'Indisponível no navegador':r.hint?.supported===false?'Codificação não disponível segundo o navegador':
      r.gpu==='sim'?'GPU compatível pelo modelo · WebRTC disponível':
      r.gpu==='não'?'Sem encoder dedicado nesse modelo (pode existir software)':'GPU não identificada · sem confirmação de hardware';
    summary.textContent=description;
    row.append(name,summary);container.append(row);
  }
}
async function analyzePreflight(){
  host.autoRecommendation=null;host.benchmarkResults=[];
  const track=host.stream?.getVideoTracks()[0];
  if(!track)throw new Error('Selecione uma tela para preparar a transmissão.');
  const s=track.getSettings(),sourceH=s.height||1080,sourceW=s.width||1920;
  const automaticQuality=$('qualitySelect').value;
  const maxH=automaticQuality==='auto'?1080:automaticQuality==='native'?sourceH:Number(automaticQuality);
  const height=Math.max(240,Math.min(sourceH,maxH));
  const frameRate=Number(s.frameRate)||60;
  const fps=$('fpsSelect').value==='auto'?(frameRate>=50?60:30):Number($('fpsSelect').value);
  // Sem MediaCapabilities.encodingInfo aqui: a consulta de encoder durante a captura
  // podia travar a aba. A escolha usa o modelo da GPU e os codecs anunciados.
  const hints={};
  preflightLog('Verificando compatibilidade AV1 → H.265 → H.264 (sem benchmark)…',20);
  const gpuModel=await detectGpuModel();
  const send=codecLabels();
  // Para o apresentador, a transmissão exige codecs de ENVIO.
  // Cada espectador envia sua lista de decodificação separadamente.
  const receive=send;
  const decision=codecPolicy.choosePreset({gpu:gpuModel,send,receive,hints,manualCodec:$('codecSelect').value,mode:$('encoderModeSelect').value});
  const bitrate=Number($('bitrateRange').value)*1e6||estimateBitrate(height,fps,decision.codec);
  host.autoRecommendation={codec:decision.codec,order:decision.order,height,fps,bitrate,evidence:decision.proof,
    gpuName:decision.gpu.name,reason:decision.reason,source:'preset',confidence:'compatibilidade'};
  host.benchmarkResults=decision.items;
  preflightRows(decision.items);
  preflightLog('Compatibilidade verificada. Perfil pré-definido aplicado sem medir FPS.',100);
  showRecommendation();
}

function showRecommendation(){
  const r=host.autoRecommendation;if(!r)return;
  const el=$('preflightRecommendation');el.hidden=false;
  $('recommendationText').textContent=`${codecNames[r.codec]} · até ${r.height}p · ${r.fps} FPS · ${(r.bitrate/1e6).toFixed(1)} Mbps`;
  $('recommendationNote').textContent=`GPU: ${r.gpuName}. ${r.reason} Perfil predefinido, não benchmark. Codec efetivo mostrado quando um espectador conectar.`;
  updateCaptureUi();
}

// Proteção contra travamento da aba: enquanto transmite, a aba renova um aviso no
// localStorage. Fechar/recarregar normalmente apaga o aviso (pagehide); se a aba
// travar, o aviso fica, e na próxima abertura ativamos o modo seguro.
const GUARD_KEY='liveforge-live-guard', SAFE_KEY='liveforge-safe-mode';
const tabId=Math.random().toString(36).slice(2);
let guardTimer=0;
function lsGet(k){try{return localStorage.getItem(k);}catch{return null;}}
function lsSet(k,v){try{v===null?localStorage.removeItem(k):localStorage.setItem(k,v);}catch{}}
function armCrashGuard(){
  const beat=()=>lsSet(GUARD_KEY,JSON.stringify({tab:tabId,at:Date.now()}));
  beat();clearInterval(guardTimer);guardTimer=setInterval(beat,2000);
}
function disarmCrashGuard(){
  clearInterval(guardTimer);guardTimer=0;
  try{const g=JSON.parse(lsGet(GUARD_KEY)||'null');if(!g||g.tab===tabId)lsSet(GUARD_KEY,null);}catch{lsSet(GUARD_KEY,null);}
}
function applySafeMode(){
  $('codecSelect').value='H264';$('preflightToggle').checked=false;
  $('codecInfo').textContent='Modo seguro ativo: H.264 e sem verificação automática, porque a última transmissão travou a aba. Troque o codec ou reative a verificação para sair.';
}
function checkPreviousCrash(){
  let g=null;try{g=JSON.parse(lsGet(GUARD_KEY)||'null');}catch{}
  // Batida recente = outra aba ainda transmitindo; não é travamento.
  if(g && Date.now()-g.at>6000){
    lsSet(GUARD_KEY,null);lsSet(SAFE_KEY,'1');
    setTimeout(()=>notify('A aba travou na última transmissão. Ativamos o modo seguro (H.264, sem verificação automática).',true),400);
  }
  if(lsGet(SAFE_KEY)==='1')applySafeMode();
  const leaveSafe=()=>{if(lsGet(SAFE_KEY)==='1'&&($('codecSelect').value!=='H264'||$('preflightToggle').checked)){lsSet(SAFE_KEY,null);hardwareUi.refreshInfo?.();notify('Modo seguro desativado.');}};
  $('codecSelect').addEventListener('change',leaveSafe);
  $('preflightToggle').addEventListener('change',leaveSafe);
  window.addEventListener('pagehide',disarmCrashGuard);
}
async function startLive() {
  if(host.starting||host.live)return;
  if(!host.roomId) {notify('A sala ainda não está disponível.',true);return;}
  if(!navigator.mediaDevices?.getDisplayMedia) {notify('Compartilhamento de tela exige HTTPS ou localhost e navegador compatível.',true);return;}
  host.analysisAbort=false;host.starting=true;showHostUi();
  armCrashGuard();
  try {
    // Sempre capturar em resolução nativa. A redução ocorre no RTCRtpSender,
    // preservando a possibilidade de elevar a qualidade sem nova permissão.
    const stream=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:{ideal:60}},audio:$('audioToggle').checked});
    const video=stream.getVideoTracks()[0];if(!video)throw new Error('Nenhuma fonte de vídeo selecionada.');
    host.stream=stream;
    $('preview').srcObject=stream;
    $('preview').play().catch(()=>{});
    video.addEventListener('ended',()=>stopLive());
    showHostUi();
    if($('preflightToggle').checked) await analyzePreflight();
    else {host.autoRecommendation=null;preflightLog('Verificação desativada: usando H.264 por padrão para compatibilidade.',0);}
    host.live=true;host.startTime=Date.now();
    showHostUi();
    await sendHostStatus();
    for(const m of host.members.values()) await ensureHostPeer(m.id,m.codecs);
    clearInterval(host.clockTimer);host.clockTimer=setInterval(()=>{$('timecode').textContent=formatTime((Date.now()-host.startTime)/1000);},1000);
    clearInterval(host.statsTimer);host.statsTimer=setInterval(pollHostStats,4000);
    if($('audioToggle').checked&&!stream.getAudioTracks().length) notify('A captura começou sem áudio: o navegador ou a fonte não oferecem áudio do sistema.');
    else notify('Transmissão iniciada! Todos na sala já podem ver sua tela.');
  } catch(e) {
    if(e.name!=='NotAllowedError') notify(e.message||'Falha ao compartilhar a tela.',true);
    else notify('Compartilhamento cancelado pelo usuário.');
    if(host.stream&&!host.live) {host.stream.getTracks().forEach(t=>t.stop());host.stream=null;$('preview').srcObject=null;}
  } finally {host.starting=false;if(!host.live)disarmCrashGuard();showHostUi();}
}
async function stopLive() {
  if(!host.live && !host.stream) return;
  host.analysisAbort=true;host.live=false;
  disarmCrashGuard();
  clearInterval(host.statsTimer);clearInterval(host.clockTimer);
  for(const id of [...host.peers.keys()]) closeHostPeer(id);
  host.stream?.getTracks().forEach(t=>t.stop());host.stream=null;
  $('preview').srcObject=null;
  $('metricBitrate').innerHTML='0.0 <small>Mbps</small>';
  $('metricCodec').textContent='—';
  $('codecActualNote').textContent='Definido por negociação';
  $('timecode').textContent='00:00:00';
  renderEncoderStats();
  showHostUi();await sendHostStatus();notify('Transmissão encerrada. Você continua na sala.');
}
async function pollHostStats() {
  let totalBps=0;
  const actualCodecs=new Set();
  for(const peer of host.peers.values()) {
    if(peer.pc.signalingState==='closed'||!peer.videoSender) continue;
    try {
      const stats=await peer.videoSender.getStats();
      for(const item of stats.values()) {
        if(item.type!=='outbound-rtp'||(item.kind!=='video'&&item.mediaType!=='video')) continue;
        if(peer.lastTimestamp!==null&&item.timestamp>peer.lastTimestamp)
          totalBps+=Math.max(0,(item.bytesSent-peer.lastBytes)*8*1000/(item.timestamp-peer.lastTimestamp));
        peer.lastBytes=item.bytesSent;peer.lastTimestamp=item.timestamp;
        const codec=item.codecId&&stats.get(item.codecId)?prettyCodec(stats.get(item.codecId).mimeType):'';
        if(codec)actualCodecs.add(codec);
        const implementation=typeof item.encoderImplementation==='string'?item.encoderImplementation:'';
        const powerEfficient=typeof item.powerEfficientEncoder==='boolean'?item.powerEfficientEncoder:undefined;
        peer.encoderStats={
          codec:codec||peer.encoderStats?.codec||'',
          encoder:classifyEncoder(implementation,powerEfficient),
          width:item.frameWidth,height:item.frameHeight,
          fps:Number.isFinite(item.framesPerSecond)?item.framesPerSecond:null,
          encodeMs:Number.isFinite(item.totalEncodeTime)&&item.framesEncoded>0?item.totalEncodeTime*1000/item.framesEncoded:null,
          limitation:item.qualityLimitationReason||'none'
        };
        if($('adaptiveToggle').checked){
          const bandwidthLimited=item.qualityLimitationReason==='bandwidth';
          const prior=peer.factor;
          if(bandwidthLimited)peer.factor=Math.max(.22,peer.factor*.84);
          else peer.factor=Math.min(1,peer.factor*1.06);
          if(Math.abs(prior-peer.factor)>.015)applySenderSettings(peer).catch(()=>{});
        }else if(peer.factor!==1){peer.factor=1;applySenderSettings(peer).catch(()=>{});}
      }
    }catch(e){console.debug(e.message);}
  }
  $('metricBitrate').innerHTML=`${(totalBps/1e6).toFixed(1)} <small>Mbps</small>`;
  if(actualCodecs.size){
    $('metricCodec').textContent=actualCodecs.size===1?[...actualCodecs][0]:'Múltiplos';
    $('codecActualNote').textContent='Codec realmente negociado';
  }
  renderEncoderStats();
}
async function copyLink() {
  if(!host.roomId) {notify('Sala ainda não foi criada.',true);return;}
  const url=hostLink();
  try {await navigator.clipboard.writeText(url);notify('Link copiado para a área de transferência!');}
  catch {const tmp=document.createElement('textarea');tmp.value=url;tmp.style.position='fixed';document.body.append(tmp);tmp.select();const copied=document.execCommand('copy');tmp.remove();notify(copied?'Link copiado!':'Não foi possível copiar. Selecione o endereço exibido.',!copied);}
}
function setupStudio() {
  hardwareUi();checkPreviousCrash();updateCaptureUi();showHostUi();
  (globalThis.requestIdleCallback||setTimeout)(()=>gpuModelFromWebGl());
  $('copyPreflightBtn').addEventListener('click',async()=>{
    const report={version:'1.7.1',capturedAt:new Date().toISOString(),
      recommendation:host.autoRecommendation,checks:host.benchmarkResults,
      note:'A identificação da GPU é estimada a partir do modelo exposto pelo navegador; o encoder efetivo pode ser diferente.'};
    try{await navigator.clipboard.writeText(JSON.stringify(report,null,2));notify('Relatório de compatibilidade copiado!');}
    catch{notify('Não foi possível copiar o relatório.',true);}
  });
  setupSettingsDrawer();
  $('startBtn').addEventListener('click',startLive);
  $('stopBtn').addEventListener('click',stopLive);
  $('copyLinkBtn').addEventListener('click',copyLink);
  $('fullscreenPreview').addEventListener('click',()=>{$('videoFrame').requestFullscreen?.().catch(()=>{});});
  for(const id of ['qualitySelect','fpsSelect','adaptiveToggle','bitrateRange']) $(id).addEventListener('change',()=>applyAllSettings());
  $('codecSelect').addEventListener('change',()=>applyAllSettings(true));
  $('encoderModeSelect').addEventListener('change',()=>{
    modeDescription();
    applyAllSettings(true);
  });
  renderEncoderStats();
  setInterval(pollIncomingStats,4000);
  initHost();
}

// Configurações: abrem somente pela engrenagem (gaveta lateral).
function setupSettingsDrawer() {
  const drawer=$('settingsDrawer'),backdrop=$('settingsBackdrop'),gear=$('settingsBtn');
  const focusable=()=>[...drawer.querySelectorAll('button,select,input,[href],[tabindex]:not([tabindex="-1"])')].filter(el=>!el.disabled&&!el.hidden);
  const open=()=>{drawer.hidden=false;backdrop.hidden=false;gear.setAttribute('aria-expanded','true');$('settingsClose').focus();};
  const close=()=>{if(drawer.hidden)return;drawer.hidden=true;backdrop.hidden=true;gear.setAttribute('aria-expanded','false');gear.focus();};
  gear.addEventListener('click',()=>drawer.hidden?open():close());
  $('settingsClose').addEventListener('click',close);
  backdrop.addEventListener('click',close);
  document.addEventListener('keydown',e=>{
    if(drawer.hidden)return;
    if(e.key==='Escape'){e.preventDefault();close();return;}
    if(e.key==='Tab'){
      const items=focusable();if(!items.length)return;
      const first=items[0],last=items[items.length-1];
      if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
      else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
    }
  });
}

// Recepção: uma conexão por participante que está transmitindo.
function closeIncoming(id) {
  const entry=incoming.get(id);if(!entry)return;
  entry.pc.onconnectionstatechange=null;entry.pc.ontrack=null;entry.pc.close();
  incoming.delete(id);
  const tile=stageTile(id,false);
  if(tile){tile.classList.remove('has-video');tile.querySelector('video').srcObject=null;}
}
function stageTile(id,create=true) {
  let tile=$('stageGrid').querySelector(`.tile[data-id="${CSS.escape(id)}"]`);
  if(tile||!create) return tile;
  tile=document.createElement('div');tile.className='tile';tile.dataset.id=id;tile.tabIndex=0;
  tile.setAttribute('role','button');tile.setAttribute('aria-label',`Ampliar tela de ${memberName(id)}`);
  const video=document.createElement('video');video.autoplay=true;video.playsInline=true;video.muted=true;
  const wait=document.createElement('div');wait.className='tile-wait';wait.textContent='Conectando à transmissão…';
  const label=document.createElement('div');label.className='tile-label';
  const name=document.createElement('strong');const info=document.createElement('span');info.className='tile-info';info.textContent='ao vivo';
  label.append(name,info);
  const actions=document.createElement('div');actions.className='tile-actions';
  const sound=document.createElement('button');sound.type='button';sound.className='tile-btn';sound.textContent='🔇 Som';sound.title='Ativar ou silenciar o som desta tela';
  sound.addEventListener('click',async e=>{e.stopPropagation();video.muted=!video.muted;sound.textContent=video.muted?'🔇 Som':'🔊 Silenciar';try{await video.play();}catch{notify('Clique novamente para permitir o áudio.',true);}});
  const full=document.createElement('button');full.type='button';full.className='tile-btn';full.textContent='⛶';full.title='Tela cheia';full.setAttribute('aria-label','Tela cheia');
  full.addEventListener('click',e=>{e.stopPropagation();tile.requestFullscreen?.().catch(()=>{});});
  actions.append(sound,full);
  tile.append(video,wait,label,actions);
  const toggle=()=>{const on=!tile.classList.contains('focused');for(const t of $('stageGrid').children)t.classList.remove('focused');tile.classList.toggle('focused',on);if(on)tile.scrollIntoView({block:'nearest',behavior:'smooth'});};
  tile.addEventListener('click',toggle);
  tile.addEventListener('keydown',e=>{if(e.target===tile&&(e.key==='Enter'||e.key===' ')){e.preventDefault();toggle();}});
  $('stageGrid').append(tile);
  return tile;
}
function renderStage() {
  const live=[...host.members.values()].filter(m=>m.live);
  const ids=new Set(live.map(m=>m.id));
  for(const tile of [...$('stageGrid').children]) if(!ids.has(tile.dataset.id)) tile.remove();
  for(const m of live) {
    const tile=stageTile(m.id);
    tile.querySelector('.tile-label strong').textContent=m.name;
    tile.setAttribute('aria-label',`Ampliar tela de ${m.name}`);
  }
  $('stageEmpty').hidden=live.length>0;
  $('stageMeta').textContent=live.length===0?'NINGUÉM AO VIVO':live.length===1?'1 TELA AO VIVO':`${live.length} TELAS AO VIVO`;
  topLive(host.live||live.length>0);
  if(host.live) $('statusText').textContent='AO VIVO';
  else if(live.length) $('statusText').textContent='ASSISTINDO';
}
async function incomingSignal(pub,kind,payload) {
  return api('/api/signal',{...auth(),to:pub,pub,kind,payload});
}
async function handleIncomingSignal(ev) {
  const pub=ev.from;
  if(ev.kind==='offer') {
    let entry=incoming.get(pub);
    if(!entry || entry.pc.signalingState==='closed') {
      const pc=new RTCPeerConnection({iceServers});
      entry={pc,pendingIce:[],stream:null};incoming.set(pub,entry);
      pc.onicecandidate=e=>{if(e.candidate) incomingSignal(pub,'ice',e.candidate.toJSON()).catch(()=>{});};
      pc.ontrack=e=>{
        const tile=stageTile(pub);const video=tile.querySelector('video');
        if(e.streams[0]) entry.stream=e.streams[0];
        else {entry.stream=entry.stream||new MediaStream();entry.stream.addTrack(e.track);}
        if(video.srcObject!==entry.stream) video.srcObject=entry.stream;
        video.play().catch(()=>{});
        if(e.track.kind==='video') tile.classList.add('has-video');
      };
      pc.onconnectionstatechange=()=>{
        if(pc.connectionState==='failed') notify(`Não foi possível receber a tela de ${memberName(pub)}. Em redes restritas, configure um servidor TURN.`,true);
      };
    }
    const pc=entry.pc;
    if(pc.signalingState==='have-remote-offer') return;
    if(pc.signalingState==='have-local-offer') await pc.setLocalDescription({type:'rollback'});
    await pc.setRemoteDescription(ev.payload);
    while(entry.pendingIce.length) {try {await pc.addIceCandidate(entry.pendingIce.shift());}catch{}}
    const answer=await pc.createAnswer();await pc.setLocalDescription(answer);
    await incomingSignal(pub,'answer',{type:answer.type,sdp:answer.sdp});
  } else if(ev.kind==='ice') {
    const entry=incoming.get(pub);
    if(entry?.pc.remoteDescription) {try {await entry.pc.addIceCandidate(ev.payload);}catch(e){console.debug('ICE recepção',e.message);}}
    else if(entry) entry.pendingIce.push(ev.payload);
  }
}
async function pollIncomingStats() {
  for(const [id,entry] of incoming) {
    if(entry.pc.signalingState==='closed') continue;
    try {
      const stats=await entry.pc.getStats();
      for(const item of stats.values()) {
        if(item.type!=='inbound-rtp' || (item.kind!=='video'&&item.mediaType!=='video')) continue;
        const tile=stageTile(id,false);if(!tile) continue;
        const video=tile.querySelector('video');
        const w=item.frameWidth||video.videoWidth,h=item.frameHeight||video.videoHeight;
        const codec=item.codecId&&stats.get(item.codecId)?prettyCodec(stats.get(item.codecId).mimeType):'';
        tile.querySelector('.tile-info').textContent=[w&&h?`${w}×${h}`:null,item.framesPerSecond?`${Math.round(item.framesPerSecond)} FPS`:null,codec||null].filter(Boolean).join(' · ')||'ao vivo';
      }
    } catch(e) {console.debug(e.message);}
  }
}
setupStudio();
