'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const p=require('./public/codec-policy.js');
const codecs=['AV1','H265','H264','VP9','VP8'];
function pick(gpu,send=codecs,receive=send,hints={},manualCodec='auto',mode='auto'){
  return p.choosePreset({gpu,send,receive,hints,manualCodec,mode});
}
test('RX 6750 XT: AV1 decodificado não autoriza AV1 encode; escolhe H.265',()=>{
  const x=pick('ANGLE (AMD, AMD Radeon RX 6750 XT Direct3D11 vs_5_0)');
  assert.equal(x.codec,'H265');assert.equal(x.gpu.AV1,false);assert.equal(x.gpu.H265,true);
  assert.deepEqual(x.order.slice(0,2),['H265','H264']);
});
test('RX 6750 XT: sem HEVC WebRTC usa H264',()=>{
  assert.equal(pick('Radeon RX 6750 XT',['AV1','H264']).codec,'H264');
});
test('RX 7600: AV1 por modelo e WebRTC disponível',()=>{
  assert.equal(pick('AMD Radeon RX 7600').codec,'AV1');
});
test('RX 580: H265 e H264 compatíveis',()=>{
  assert.equal(pick('Radeon RX 580').codec,'H265');
});
test('RX 6500 XT sem HEVC/H264 hardware: alternativa H264 do navegador',()=>{
  const x=pick('AMD Radeon RX 6500 XT');assert.equal(x.codec,'H264');assert.equal(x.proof,'browser');
});
test('RTX 4060 AV1; RTX 3060 HEVC; GTX 1050 HEVC',()=>{
  assert.equal(pick('NVIDIA GeForce RTX 4060').codec,'AV1');
  assert.equal(pick('NVIDIA GeForce RTX 3060').codec,'H265');
  assert.equal(pick('NVIDIA GeForce GTX 1050 Ti').codec,'H265');
});
test('Intel Arc AV1; UHD 770 HEVC',()=>{
  assert.equal(pick('Intel Arc A380 Graphics').codec,'AV1');
  assert.equal(pick('Intel UHD Graphics 770').codec,'H265');
});
test('GPU não identificada não escolhe AV1 CPU: H264 conservador',()=>{
  const x=pick('ANGLE (Google SwiftShader Device)');assert.equal(x.codec,'H264');assert.equal(x.proof,'browser');
});
test('MediaCapabilities supported false veta codec, mesmo com GPU identificada',()=>{
  const x=pick('Radeon RX 7600',codecs,codecs,{AV1:{supported:false},H265:{supported:true}});
  assert.equal(x.codec,'H265');
});
test('Codec não anunciado pelo navegador é ignorado e vai para o próximo',()=>{
  assert.equal(pick('Radeon RX 7600',['H264']).codec,'H264');
  assert.equal(pick('Radeon RX 7600',['VP8']).codec,'VP8');
});
test('Codec manual pode pedir AV1 mesmo sem hardware; relatório deixa claro',()=>{
  const x=pick('Radeon RX 6750 XT',codecs,codecs,{},'AV1');
  assert.equal(x.codec,'AV1');assert.equal(x.proof,'manual');
});
test('Codificação por CPU como preferência explícita não se confunde com hardware detectado',()=>{
  assert.equal(pick('Radeon RX 6750 XT',codecs,codecs,{},'auto','cpu').codec,'VP9');
});
test('Sem codec em comum resulta em erro claro',()=>{
  assert.throws(()=>pick('RX 7600',['H264'],['AV1']),/Nenhum codec/);
});
