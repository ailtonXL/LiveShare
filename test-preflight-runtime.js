'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');

function browser(gpu='AMD Radeon RX 6750 XT',webRtcs=['video/AV1','video/H265','video/H264','video/VP9','video/VP8']){
  const elements=new Map();
  const values={codecSelect:'auto',encoderModeSelect:'auto',qualitySelect:'auto',fpsSelect:'auto',bitrateRange:'0'};
  function el(id){
    if(!elements.has(id))elements.set(id,{value:values[id]||'',textContent:'',hidden:false,
      replaceChildren(){this.items=[];},append(...children){this.items=(this.items||[]).concat(children);}});
    return elements.get(id);
  }
  const policy=require('./public/codec-policy.js');
  const codecs=webRtcs.map(mimeType=>({mimeType}));
  const sandbox={console,
    navigator:{userAgent:'Test browser',mediaCapabilities:{encodingInfo:async()=>({supported:true,smooth:true,powerEfficient:true})}},
    document:{getElementById:el,createElement:(tag)=>({tagName:tag,textContent:'',className:'',append(){},title:''})},
    RTCRtpSender:{getCapabilities:()=>({codecs})},RTCRtpReceiver:{getCapabilities:()=>({codecs})},
    location:{search:'',origin:'http://localhost:3000'},URLSearchParams,
    setTimeout,clearTimeout,Date,Math,Number,Map,Set,Promise,
    LiveForgeCodecPolicy:policy
  };
  const ctx=vm.createContext(sandbox);
  const source=fs.readFileSync(path.join(__dirname,'public/app.js'),'utf8');
  const init='if(watchId) setupViewer(); else setupStudio();';
  assert.ok(source.includes(init));
  vm.runInContext(source.replace(init,''),ctx,{filename:'app.js'});
  vm.runInContext(`host.stream={getVideoTracks:()=>[{getSettings:()=>({width:1920,height:1080,frameRate:60})}]};gpuModelFromWebGl=()=>${JSON.stringify(gpu)};`,ctx);
  return {ctx,el};
}

test('pre-live sem benchmark escolhe H265 para RX6750XT e mantém 1080p60',async()=>{
  const {ctx,el}=browser();
  await vm.runInContext('analyzePreflight()',ctx);
  const r=vm.runInContext('host.autoRecommendation',ctx);
  assert.equal(r.codec,'H265');assert.equal(r.height,1080);assert.equal(r.fps,60);
  assert.deepEqual(Array.from(r.order).slice(0,2),['H265','H264']);
  assert.match(el('preflightStatus').textContent,/sem medir FPS/);
  assert.match(el('recommendationNote').textContent,/RX 6750 XT/);
});
test('pre-live escolhe AV1 para placa AV1 encode e reduz para H265 se AV1 não anunciado',async()=>{
  const {ctx}=browser('NVIDIA RTX 4060');
  await vm.runInContext('analyzePreflight()',ctx);
  assert.equal(vm.runInContext('host.autoRecommendation.codec',ctx),'AV1');
  const other=browser('NVIDIA RTX 4060',['video/H265','video/H264']);
  await vm.runInContext('analyzePreflight()',other.ctx);
  assert.equal(vm.runInContext('host.autoRecommendation.codec',other.ctx),'H265');
});
test('GPU oculta: usa H264 sem suspeitar de hardware AV1',async()=>{
  const {ctx}=browser('SwiftShader');
  await vm.runInContext('analyzePreflight()',ctx);
  const r=vm.runInContext('host.autoRecommendation',ctx);
  assert.equal(r.codec,'H264');assert.equal(r.evidence,'browser');
});
test('manual H264 prevalece sobre recomendação AV1; manual 4K respeita captura',async()=>{
  const {ctx,el}=browser('NVIDIA RTX 4060');
  el('codecSelect').value='H264';el('qualitySelect').value='2160';
  await vm.runInContext('analyzePreflight()',ctx);
  const r=vm.runInContext('host.autoRecommendation',ctx);
  assert.equal(r.codec,'H264');assert.equal(r.height,1080);
});
test('código de benchmark foi removido do pipeline pré-live',()=>{
  const s=fs.readFileSync(path.join(__dirname,'public/app.js'),'utf8');
  assert.doesNotMatch(s,/function testWebRtcCodec\(/);
  assert.doesNotMatch(s,/function benchmarkSource\(/);
  assert.doesNotMatch(s,/cacheFingerprint/);
});
