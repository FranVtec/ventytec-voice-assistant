import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import Fastify from 'fastify';
import {installAlerts} from './avisos.js';
import {buildApp} from './server.js';
const origin='https://ventytec-laura-pruebas.onrender.com';
const key='a'.repeat(64), token='test', account='AC'+'1'.repeat(32), sid='CA'+'2'.repeat(32);
const hash=s=>createHash('sha256').update(s).digest('hex');
const mobile='+34600000000',line='+34951000000', base='/avisos/prueba/';
const env={RENDER_SERVICE_NAME:'ventytec-laura-pruebas',RENDER_EXTERNAL_URL:origin,
  TWILIO_AUTH_TOKEN:token,OPENAI_API_KEY:'fake',LAURA_TRIAL_ROUTE_SHA256:hash(mobile+'|'+line),
  LAURA_CRM_DRAFTS:'prueba',LAURA_AVISO_CONTROL_SHA256:hash(key),LAURA_AVISO_DESDE:line,
  LAURA_AVISO_MOVIL:mobile,LAURA_AVISO_HASTA:'2099-01-01T00:00:00Z'};
const inb={From:mobile,To:line,AccountSid:account,CallSid:'CA'+'0'.repeat(32),Direction:'inbound'};
const out={From:line,To:mobile,AccountSid:account,CallSid:sid};
function hook(app,url,data,bad=false){
  const mac=createHmac('sha1',token).update(origin+url+Object.keys(data).sort().map(k=>k+data[k]).join('')).digest('base64');
  return app.inject({method:'POST',url,headers:{'content-type':'application/x-www-form-urlencoded',
    'x-twilio-signature':bad?'bad':mac},payload:new URLSearchParams(data).toString()});
}
const post=(app,op,payload={},secret=key)=>app.inject({method:'POST',url:base+op,payload,headers:{authorization:'Bearer '+secret}});
test('Solo vincula cuenta con firma, móvil y línea válidos. El XML entrante no cambia',async t=>{
  const app=await buildApp({env,crm:{},logger:false});t.after(()=>app.close());
  assert.equal((await hook(app,'/incoming-call',inb,true)).statusCode,403);
  for (const patch of [{From:'+34699999999'},{ForwardedFrom:'X'},{Direction:'outbound-api'}]){
    assert.equal((await hook(app,'/incoming-call',{...inb,...patch})).statusCode,200);
    assert.equal((await post(app,'estado')).json().linked,false);
  }
  assert.match((await hook(app,'/incoming-call',inb)).body,/media-stream/);
  assert.equal((await post(app,'cuenta')).json().account,account);
  assert.equal((await post(app,'cuenta',{},'')).statusCode,403);
  assert.equal((await post(app,'estado')).json().stage,'pendiente');
});
function setup(t,vars={},failure=false){
  const app=Fastify();t.after(()=>app.close());
  app.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string'},(_r,b,cb)=>cb(null,b));
  const calls=[];
  let time=Date.parse('2026-12-30T17:15:00Z');
  installAlerts(app,{...env,TWILIO_ACCOUNT_SID:account,...vars},origin,{now:()=>time,request:async (url,opt)=>{
    if (url==='https://api.openai.com/v1/audio/speech'){
      assert.equal(JSON.parse(opt.body).voice,'marin');
      return new Response(Buffer.alloc(18000),{headers:{'content-type':'audio/mpeg'}});
    }
    assert.equal(url,'https://api.twilio.com/2010-04-01/Accounts/'+account+'/Calls.json');
    calls.push(Object.fromEntries(opt.body));
    if (failure) throw Error();
    return Response.json({sid},{status:201});
  }});
  return {app,calls,at:s=>time=Date.parse(s)};
}
const prep=async app=>(await post(app,'preparar',{tipo:'prueba'})).json();
test('Bloquea control ajeno, horario nocturno, caducidad y número diferente',async t=>{
  const {app,calls,at}=setup(t);
  assert.equal((await post(app,'preparar',{tipo:'prueba'},'b'.repeat(64))).statusCode,403);
  at('2026-07-01T20:00:00Z'); assert.ok((await prep(app)).error);
  at('2026-12-31T06:59:00Z'); assert.ok((await prep(app)).error);
  at('2026-12-31T07:00:00Z');const proof=await prep(app);assert.ok(proof.challenge);
  at('2026-12-31T21:00:00Z');assert.equal((await post(app,'llamar',proof)).statusCode,409);
  at('2099-01-02T12:00:00Z');assert.equal((await post(app,'estado')).statusCode,403);
  assert.equal(calls.length,0);
  assert.ok((await prep(setup(t,{LAURA_AVISO_MOVIL:'+34600000001'}).app)).error);
  assert.equal((await post(setup(t,{RENDER_SERVICE_NAME:'otro'}).app,'estado')).statusCode,404);
});
test('Una sola solicitud, destino fijo, audio efímero, confirmación firmada y buzón sin confirmar',async t=>{
  const {app,calls,at}=setup(t);
  const proof=await prep(app);
  assert.equal((await post(app,'llamar',{...proof,to:'+34600000001'})).statusCode,409);
  const both=await Promise.all([post(app,'llamar',proof),post(app,'llamar',proof)]);
  assert.deepEqual(both.map(r=>r.statusCode).sort(),[200,409]);
  assert.equal(calls.length,1);
  const x=calls[0];assert.equal(x.To,mobile);assert.equal(x.From,line);assert.equal(x.Record,'false');
  const media=new URL(x.Twiml.match(/<Play>([^<]+)/)[1]).pathname;
  assert.equal((await app.inject(media)).statusCode,200);
  assert.equal((await hook(app,base+'resultado',{...out,CallStatus:'completed'})).statusCode,204);
  assert.equal((await post(app,'estado')).json().ack,false);
  for(const [extra,bad] of [[{},true],[{CallSid:inb.CallSid},false],[{To:line},false]]){
    assert.equal((await hook(app,base+'respuesta',{...out,Digits:'1',...extra},bad)).statusCode,403);
  }
  assert.equal((await hook(app,base+'respuesta',{...out,SpeechResult:'Recibido.'})).statusCode,200);
  assert.equal((await post(app,'estado')).json().ack,true);
  at('2026-12-30T17:19:00Z');assert.equal((await app.inject(media)).statusCode,404);
});
test('No repite al perder la respuesta de Twilio o reiniciar el servicio',async t=>{
  const {app,calls}=setup(t,{},true);const proof=await prep(app);
  assert.equal((await post(app,'llamar',proof)).json().stage,'incierta');
  assert.equal((await post(app,'llamar',proof)).statusCode,409);assert.equal(calls.length,1);
  const fresh=setup(t);await prep(fresh.app);assert.equal((await post(fresh.app,'llamar',proof)).statusCode,409);
  assert.equal(fresh.calls.length,0);
});
for(const [field,ack] of [[{Digits:'1'},true],[{SpeechResult:'no lo he recibido'},false],[{},false]]){
  test('Acuse solo explícito '+JSON.stringify(field),async t=>{
    const {app}=setup(t);await post(app,'llamar',await prep(app));
    await hook(app,base+'respuesta',{...out,...field});
    assert.equal((await post(app,'estado')).json().ack,ack);
  });
}

import {parsePlan} from './avisos.js';
const date='2026-12-31T08:00:00+01:00', due=Date.parse(date);
const plan={date,text:'Soy Laura. Ejemplo de aviso <uno> & dos.',retry:5};
test('Fecha exacta de Madrid, caducidad, horario y máximo un reintento',()=>{
  const parse=(patch={},time=due-86400000)=>parsePlan(JSON.stringify({...plan,...patch}),time);
  assert.equal(new Date(parse().at).toISOString(),'2026-12-31T07:00:00.000Z');
  for(const patch of [{date:'2026-12-31T07:59:00+01:00'},{date:'2026-12-31T22:00:00+01:00'},
    {date:'2026-12-31T08:00:00'},{retry:10},{text:''}]) assert.equal(parse(patch),undefined);
  assert.equal(parse({},due+91000),undefined);
});
async function bootPlan(t,{prior=false,voiceError=false,retry=5}={}){
  const app=Fastify();t.after(()=>app.close());
  app.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string'},(_r,b,cb)=>cb(null,b));
  let time=due-360000, voice=0;const queue=[],calls=[];
  const schedule=(fn,ms)=>{queue.push({fn,time:time+ms});};
  const request=async(url,opt)=>{
    if(opt.method==='GET'){
      assert.equal(new URL(url).searchParams.get('To'),mobile);
      return Response.json({calls:[{date_created:new Date(prior?due:due-86400000).toUTCString()}]});
    }
    if(url.startsWith('https://api.openai.com/')){
      voice++;assert.equal(JSON.parse(opt.body).input,plan.text);
      if(voiceError) throw Error();
      return new Response(Buffer.alloc(18000),{headers:{'content-type':'audio/mpeg'}});
    }
    calls.push({time, ...Object.fromEntries(opt.body)});
    return Response.json({sid});
  };
  installAlerts(app,{...env,LAURA_AVISO_UNICO:JSON.stringify({...plan,retry}),TWILIO_ACCOUNT_SID:account,
    LAURA_AVISO_CONTROL_SHA256:'',LAURA_AVISO_HASTA:''},origin,{request,now:()=>time,schedule});
  await app.listen({host:'127.0.0.1',port:0});
  await new Promise(r=>setImmediate(r));
  const advance=async target=>{
    while(queue.length && queue[0].time<=target){
      const item=queue.shift(); time=item.time; await item.fn();
    }
    time=target;
  };
  assert.equal((await post(app,'llamar',{})).statusCode,403);
  assert.equal((await app.inject('/avisos/disponible')).statusCode,prior?503:200);
  assert.equal(calls.length,0);
  await advance(due-1);assert.equal(voice,1);assert.equal(calls.length,0);
  await advance(due);
  return {app,calls,advance};
}
test('Aviso a las 8, reintento a las 8:05 sin respuesta, ningún tercer intento',async t=>{
  const {calls,advance,app}=await bootPlan(t);
  assert.equal(calls[0].time,due);assert.equal(calls[0].To,mobile);
  assert.match(calls[0].Twiml,/<Play>/);
  await hook(app,base+'resultado',{...out,CallStatus:'completed'});
  await advance(due+299999);assert.equal(calls.length,1);
  await advance(due+86400000);assert.deepEqual(calls.map(x=>x.time),[due,due+300000]);
});
test('La confirmación firmada cancela la segunda llamada',async t=>{
  const {app,calls,advance}=await bootPlan(t);
  await hook(app,base+'respuesta',{...out,SpeechResult:'Recibido.'});
  await advance(due+86400000);assert.equal(calls.length,1);
});
test('Al reiniciar no se repite un envío que consta en Twilio',async t=>{
  const {calls,advance}=await bootPlan(t,{prior:true});
  await advance(due+86400000);assert.equal(calls.length,0);
});
test('Locución de respaldo con XML escapado si falla la voz principal',async t=>{
  const {calls,advance}=await bootPlan(t,{voiceError:true,retry:0});
  await advance(due+86400000);assert.equal(calls.length,1);
  assert.match(calls[0].Twiml,/&lt;uno&gt; &amp; dos/);
});
