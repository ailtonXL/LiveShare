/* LiveForge v1.6 — seleção simples de codec por recursos conhecidos da GPU.
   WebGL pode expor um nome aproximado; não há API web universal capaz de
   confirmar hardware encoder real. O navegador ainda decide a implementação. */
(function(root, factory) {
  const policy=factory();
  if(typeof module==='object' && module.exports)module.exports=policy;
  if(root)root.LiveForgeCodecPolicy=policy;
})(typeof globalThis!=='undefined'?globalThis:null,function(){
  'use strict';
  const mainOrder=['AV1','H265','H264'];
  const backup=['H264','VP8','VP9','H265','AV1'];
  const unique=a=>[...new Set(a)];
  function gpuCapabilities(raw){
    const s=String(raw||'').replace(/\s+/g,' ').trim();
    const v=s.toLowerCase().replace(/\((?:tm|r|c)\)/g,' ').replace(/\s+/g,' ');
    const base={name:s||'Não identificada pelo navegador',recognized:false,AV1:null,H265:null,H264:null,reason:'O navegador não revelou um modelo confiável de GPU.'};
    if(!v)return base;
    // AMD RX 4xx/5xx/5xxx/6xxx (com exceções conhecidas); RX 7xxx/9xxx suportam AV1 encode.
    const amd=v.match(/\b(?:radeon\s+)?rx\s*(\d{3,4})\b/);
    if(amd){
      const n=Number(amd[1]);
      if([6300,6400,6500].includes(n))return {...base,recognized:true,AV1:false,H265:false,H264:false,reason:'Modelo Radeon de entrada sem encoder dedicado (RX 6300/6400/6500).'};
      if(n>=7000 && n<10000)return {...base,recognized:true,AV1:true,H265:true,H264:true,reason:'Família AMD RDNA 3/4: AV1, HEVC e AVC por hardware.'};
      if(n>=4000 && n<7000 || n>=400 && n<600)return {...base,recognized:true,AV1:false,H265:true,H264:true,reason:'Família AMD Polaris/RDNA/RDNA 2: HEVC e AVC, sem AV1 encode.'};
    }
    if(/radeon\s*(?:pro\s*)?(?:vega\s*(?:56|64)|vii)\b/.test(v))return {...base,recognized:true,AV1:false,H265:true,H264:true,reason:'AMD Vega: HEVC e H.264 por hardware.'};
    // RTX 40/50: AV1; RTX 20/30 + GTX Pascal/Turing: HEVC/H.264.
    const rtx=v.match(/\brtx\s*(\d{4})\b/);
    if(rtx){const n=Number(rtx[1]);
      if(n>=4000 && n<6000)return {...base,recognized:true,AV1:true,H265:true,H264:true,reason:'NVIDIA RTX 40/50: NVENC AV1, HEVC e H.264.'};
      if(n>=2000 && n<4000)return {...base,recognized:true,AV1:false,H265:true,H264:true,reason:'NVIDIA RTX 20/30: NVENC HEVC e H.264, sem AV1 encode.'};
    }
    const gtx=v.match(/\bgtx\s*(\d{3,4})\b/);
    if(gtx){const n=Number(gtx[1]);
      if(n>=1000 && n<1700 || n>=950 && n<=999)return {...base,recognized:true,AV1:false,H265:true,H264:true,reason:'NVIDIA GTX Maxwell 2/Pascal/Turing: NVENC HEVC e H.264.'};
      if(n<=900)return {...base,recognized:true,AV1:false,H265:false,H264:true,reason:'GPU NVIDIA anterior ao HEVC encode moderno.'};
    }
    if(/\bgt\s*1030\b/.test(v))return {...base,recognized:true,AV1:false,H265:false,H264:false,reason:'GT 1030 sem NVENC.'};
    if(/\b(?:intel\s*)?arc\s*(?:a\d{3}|b\d{3}|\d{3}[vh]|graphics)/i.test(s))return {...base,recognized:true,AV1:true,H265:true,H264:true,reason:'Intel Arc: encode AV1, HEVC e H.264.'};
    if(/intel.*(?:iris\s*xe|uhd\s*graphics\s*(?:6\d\d|7\d\d)|hd\s*graphics\s*(?:5\d\d|6\d\d))/.test(v))return {...base,recognized:true,AV1:false,H265:true,H264:true,reason:'Intel Quick Sync com suporte HEVC; disponibilidade varia por geração/drivers.'};
    return base;
  }
  function choosePreset({gpu='',send=[],receive=[],hints={},manualCodec='auto',mode='auto'}={}){
    const g=typeof gpu==='object'?gpu:gpuCapabilities(gpu);
    const supported=unique(send).filter(c=>receive.includes(c));
    const available=(c)=>supported.includes(c) && hints[c]?.supported!==false;
    const items=mainOrder.map(codec=>({codec,webRtc:supported.includes(codec),hint:hints[codec]||null,gpu:g[codec]===true?'sim':g[codec]===false?'não':'desconhecido'}));
    if(manualCodec!=='auto'){
      if(!available(manualCodec))throw new Error('Codec manual não disponível para envio/recebimento neste navegador.');
      return {codec:manualCodec,order:unique([manualCodec,...backup.filter(available)]),gpu:g,items,proof:'manual',reason:'Codec selecionado manualmente. O navegador decide CPU/GPU.'};
    }
    // Preferir CPU é apenas uma preferência, nunca uma garantia do encoder escolhido.
    if(mode==='cpu'){
      const codec=['VP9','VP8','H264','AV1','H265'].find(available);
      if(codec)return {codec,order:unique([codec,...backup.filter(available)]),gpu:g,items,proof:'cpu-preference',reason:'Preferência por software: não é possível forçar CPU no navegador.'};
    }
    // Seleção estritamente Hardware First: escolher apenas codecs que a GPU
    // reconhecida SABE codificar, não codecs apenas anunciados pelo navegador.
    const winner=mainOrder.find(c=>g[c]===true && available(c));
    if(winner){
      return {codec:winner,order:unique([winner,...mainOrder.filter(c=>c!==winner && g[c]===true && available(c)),...backup.filter(available)]),gpu:g,items,proof:'model',reason:`${g.reason} Compatibilidade de envio WebRTC verificada; o encoder real será definido pelo navegador.`};
    }
    // GPU desconhecida ou sem encoder: H.264 é a escolha segura.
    const fallback=backup.find(available);
    if(!fallback)throw new Error('Nenhum codec compatível disponível neste navegador.');
    return {codec:fallback,order:unique([fallback,...backup.filter(available)]),gpu:g,items,proof:'browser',reason:g.recognized?'A GPU identificada não apresentou codec de hardware utilizável no navegador; usando alternativa compatível.':'GPU não identificada: H.264 é o padrão de compatibilidade, sem presumir aceleração por hardware.'};
  }
  return Object.freeze({gpuCapabilities,choosePreset,mainOrder,backup});
});
