// Prueba manual o aviso único autorizado en Render. Nunca toma el destino ni el texto de una URL.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const digest = s => createHash('sha256').update(s).digest('hex');
const nonce = () => randomBytes(24).toString('hex');
const isAccount = s => /^AC[a-f0-9]{32}$/i.test(s);
const isCall = s => /^CA[a-f0-9]{32}$/i.test(s);
const hora = new Intl.DateTimeFormat('es-ES',{timeZone:'Europe/Madrid', hour:'2-digit',hourCycle:'h23'});
const testScript = 'Hola, Francisco. Soy Laura, la asistente virtual de Ventytec. Esta es una prueba de los avisos por teléfono. Si me escuchas bien, di recibido o pulsa uno.';
const same = (a,b) => typeof b === 'string' && Buffer.byteLength(b) === Buffer.byteLength(a) &&
  timingSafeEqual(Buffer.from(a),Buffer.from(b));

function signed(req, origin, token) {
  if (typeof req.body !== 'string' || req.url.includes('?')) return;
  const fields = new URLSearchParams(req.body);
  const keys = [...fields.keys()].sort();
  if (new Set(keys).size !== keys.length) return;
  const payload = keys.map(k => k + fields.get(k)).join('');
  const mac = createHmac('sha1',token).update(origin + req.url + payload).digest('base64');
  if (same(mac,req.headers['x-twilio-signature'])) return fields;
}

export function installAlerts(app, env, origin, {request=fetch, now=Date.now, schedule}={}) {
  const {TWILIO_AUTH_TOKEN:token, LAURA_AVISO_CONTROL_SHA256:key,
    LAURA_AVISO_MOVIL:mobile, LAURA_AVISO_DESDE:line, LAURA_TRIAL_ROUTE_SHA256:route} = env;
  const until = Date.parse(env.LAURA_AVISO_HASTA);
  const manual = /^[0-9a-f]{64}$/.test(key) && Number.isFinite(until);
  const plan = parsePlan(env.LAURA_AVISO_UNICO,now());
  if (!manual && !plan) return;
  const script=plan?.text || testScript;
  if (env.RENDER_SERVICE_NAME !== 'ventytec-laura-pruebas' ||
      origin !== 'https://ventytec-laura-pruebas.onrender.com' ||
      env.LAURA_CRM_DRAFTS !== 'prueba' || !token || !env.OPENAI_API_KEY) return;
  // Ruta inversa de la autorización de entrada ya configurada, sin parámetros de destino externos.
  const paired = /^\+34[67]\d{8}$/.test(mobile) && /^\+34951\d{6}$/.test(line) &&
    digest(mobile+'|'+line) === route;
  let account = isAccount(env.TWILIO_ACCOUNT_SID) ? env.TWILIO_ACCOUNT_SID : null;
  let call=null, audio=null, challenge=null, error=null, stage='pendiente', ack=false;
  let audioUntil=0, played=false, answered=false, responses=0;
  const media='/avisos/voz/'+nonce()+'.mp3';
  const base='/avisos/prueba';
  const withinHours=()=>{const h=Number(hora.format(now()));return h>=8 && h<22};
  const active=()=> manual && !plan && now()<until;
  const denied=reply=>reply.code(403).send({error:'denegado'});
  const control=async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    const a=req.headers.authorization;
    if (!active() || !/^Bearer [a-f0-9]{64}$/.test(a) || !same(key,digest(a.slice(7)))) return denied(reply);
  };
  app.post(base+'/estado',{preHandler:control},async()=>({
    paired, linked:!!account, stage, played, answered, ack, error, withinHours:withinHours()
  }));
  // El identificador de cuenta no es el token. Solo permite configurar Render tras el enlace firmado.
  app.post(base+'/cuenta',{preHandler:control},async(_req,reply)=>{
    if (!paired || !account) return denied(reply);
    return {account};
  });
  app.post(base+'/preparar',{preHandler:control},async(req,reply)=>{
    if (!paired || !withinHours() || stage!=='pendiente' || req.body?.tipo!=='prueba')
      return reply.code(409).send({error:'no_disponible'});
    if (!await prepare()) return reply.code(502).send({error});
    return {challenge};
  });
  async function prepare(){
    stage='voz';
    try {
      const res=await request('https://api.openai.com/v1/audio/speech',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
        headers:{Authorization:'Bearer '+env.OPENAI_API_KEY,'Content-Type':'application/json'},
        body:JSON.stringify({model:'gpt-4o-mini-tts',voice:'marin',input:script,response_format:'mp3',
          instructions:'Habla en español de España con naturalidad, claridad y tono cercano. Lee únicamente el texto.'})
      });
      if (!res.ok || !res.headers.get('content-type')?.startsWith('audio/')) throw Error();
      const buf=Buffer.from(await res.arrayBuffer());
      if (buf.length<10000 || buf.length>1000000) throw Error();
      audio=buf; challenge=nonce(); stage='lista'; error=null;
      return true;
    } catch {
      stage='pendiente';error='voz';return false;
    }
  }
  app.get(media,async(_req,reply)=>{
    if (!audio || now()>=audioUntil) return reply.code(404).send();
    if (!played) app.log.info({event:'aviso_audio_servido'},'LAURA');
    played=true;
    return reply.header('Cache-Control','private, no-store').type('audio/mpeg').send(audio);
  });
  const result=base+'/respuesta', status=base+'/resultado';
  app.post(base+'/llamar',{preHandler:control},async(req,reply)=>{
    if (!paired || !account || !withinHours() || !audio || stage!=='lista' || !challenge ||
        !same(challenge,req.body?.challenge) || Object.keys(req.body).length!==1)
      return reply.code(409).send({error:'no_disponible'});
    await dial();
    return stage==='solicitada'?{stage}:reply.code(502).send({stage,error});
  });
  const endpoint = ()=>'https://api.twilio.com/2010-04-01/Accounts/'+account+'/Calls.json';
  const headers = ()=>({Authorization:'Basic '+Buffer.from(account+':'+token).toString('base64')});
  const playback=()=>audio?'<Play>'+origin+media+'</Play>':
    '<Say language="es-ES">'+script.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')+'</Say>';
  // El aviso completo se reproduce fuera de Gather. Hablar al descolgar no corta el mensaje.
  const gather=()=>'<Gather input="speech dtmf" language="es-ES" numDigits="1" '+
    'timeout="6" speechTimeout="auto" actionOnEmptyResult="true" action="'+origin+result+
    '" method="POST"><Say language="es-ES">Para confirmar, di recibido o pulsa uno.</Say></Gather><Hangup/>';
  const messageAndConfirmation=()=>'<Response>'+playback()+gather()+'</Response>';
  async function dial(){
    // Consumir el permiso antes del POST. Un fallo de red no implica que Twilio no haya marcado.
    call=null; answered=false; played=false; error=null; responses=0;
    challenge=null; stage='enviando';audioUntil=now()+180000;
    const xml=messageAndConfirmation();
    const body=new URLSearchParams({From:line,To:mobile,Twiml:xml,Timeout:'22',TimeLimit:'90',
      Record:'false',StatusCallback:origin+status,StatusCallbackMethod:'POST',StatusCallbackEvent:'completed'});
    try {
      const res=await request(endpoint(),{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),body,
        headers:headers()
      });
      const data=await res.json();
      if (!res.ok || !isCall(data.sid)) {
        error=Number.isInteger(data.code)?data.code:'twilio';
        stage=res.status>=400 && res.status<500?'rechazada':'incierta';
        return;
      }
      call=data.sid;stage='solicitada';
    } catch {
      stage='incierta';
    }
  }
  for(const path of [result,status]) app.post(path,async(req,reply)=>{
    const p=signed(req,origin,token);
    if (!call || now()>=audioUntil || !p || p.get('AccountSid')!==account || p.get('CallSid')!==call ||
        p.get('To')!==mobile || p.get('From')!==line) return denied(reply);
    if (path===status) {
      const s=p.get('CallStatus');
      if (['completed','busy','no-answer','failed','canceled'].includes(s)) {
        stage=s;
        app.log.info({event:'aviso_fin',status:s,ack},'LAURA');
      }
      if (/^\d{4,6}$/.test(p.get('ErrorCode'))) error=Number(p.get('ErrorCode'));
      return reply.code(204).send();
    }
    const phrase=(p.get('SpeechResult')||'').toLowerCase().normalize('NFD')
      .replace(/\p{M}/gu,'').replace(/[.!¡,¿?]+/g,'').trim().replace(/\s+/g,' ');
    const confirmed=p.get('Digits')==='1' || ['recibido','si recibido','aviso recibido','mensaje recibido','de acuerdo recibido'].includes(phrase);
    answered=true;
    if (ack) return reply.type('text/xml').send('<Response><Hangup/></Response>');
    responses++;
    if (confirmed) {
      ack=true;
      app.log.info({event:'aviso_confirmado'},'LAURA');
      return reply.type('text/xml').send('<Response><Say language="es-ES">Gracias, aviso confirmado.</Say><Hangup/></Response>');
    }
    app.log.info({event:'aviso_no_confirmado',intento:responses},'LAURA');
    // Repite el aviso una vez si no hay confirmación. Nunca confirma un saludo ni un silencio.
    if (responses===1) return reply.type('text/xml').send(messageAndConfirmation());
    return reply.type('text/xml').send('<Response><Say language="es-ES">No he podido confirmar que hayas recibido el aviso.</Say><Hangup/></Response>');
  });
  if (plan && account && paired) {
    // El control manual queda cerrado. El temporizador se crea una vez por proceso al escuchar.
    const log=event=>app.log.info({event},'LAURA');
    const recent=async()=>{
      const url=endpoint()+'?'+new URLSearchParams({From:line,To:mobile,PageSize:'50'});
      const res=await request(url,{method:'GET',headers:headers(),redirect:'error',signal:AbortSignal.timeout(7000)});
      if (!res.ok) throw Error();
      const data=await res.json();
      if(!Array.isArray(data.calls)) throw Error();
      return data.calls.some(c=>!Number.isFinite(Date.parse(c.date_created)) || Date.parse(c.date_created)>=plan.at-2000);
    };
    let stop, validated=false;
    // Lectura de disponibilidad sin contenido del aviso, hora, teléfonos ni controles.
    app.get('/avisos/disponible',async(_req,reply)=>{
      reply.header('Cache-Control','no-store');
      if(!validated || now()>plan.at+90000) return reply.code(503).send({status:'unavailable'});
      return {status:'ok'};
    });
    app.addHook('onListen',async()=>{
      stop=runPlan(plan,{now,log,schedule,recent,prepare,confirmed:()=>ack,send:async()=>{
        await dial();log('aviso_'+stage);
      }});
      if (now()<plan.at) {
        try {validated=!await recent();} catch {validated=false;}
        log(validated?'aviso_linea_validada':'aviso_linea_pendiente');
      }
    });
    app.addHook('onClose',async()=>stop?.());
    return;
  }
  // Se invoca exclusivamente tras validar la firma Twilio en gate.issue. Nunca marca al recibir una llamada.
  return function observeVerifiedInbound(body) {
    if (!paired || account || !active() || typeof body!=='string') return;
    const p=new URLSearchParams(body);
    if (['AccountSid','From','To','Direction'].every(k=>p.getAll(k).length===1) &&
        p.get('From')===mobile && p.get('To')===line && p.get('Direction')==='inbound' &&
        !p.get('ForwardedFrom') && isAccount(p.get('AccountSid'))) account=p.get('AccountSid');
  };
}

export function parsePlan(raw,now){
  try {
    const {date,text,retry}=JSON.parse(raw);
    if (typeof date!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00(?:Z|[+-]\d\d:\d\d)$/.test(date) ||
        typeof text!=='string' || text.length<5 || text.length>260 || /[\x00-\x1f]/.test(text) ||
        ![0,5].includes(retry)) return;
    const at=Date.parse(date);
    if (!Number.isFinite(at) || now>at+90000 || at-now>20*86400000) return;
    const h=Number(hora.format(at));
    if(h<8 || h>=22) return;
    return {at,text,retry};
  } catch { return; }
}

// Un único proceso de Render. El arranque tardío consulta primero las llamadas ya creadas.
// Nunca se reconstruye un reintento tras reiniciar si no se puede saber si se confirmó.
export function runPlan(plan,{now,log,recent,prepare,confirmed,send,
  schedule=(fn,ms)=>setTimeout(fn,ms).unref()}) {
  let stopped=false, sent=false, retried=false, preparation;
  const timers=[];
  function at(time,fn){
    timers.push(schedule(async()=>{
      if(stopped) return;
      try {await fn();} catch { log('aviso_error'); }
    },Math.max(0,time-now())));
  }
  const voice=()=>preparation ??= prepare().then(ok=>log(ok?'aviso_audio_listo':'aviso_voz_alternativa'));
  const allowed=time=>!stopped && !confirmed() && now()>=time && now()<=time+90000 &&
    Number(hora.format(now()))>=8 && Number(hora.format(now()))<22;
  log('aviso_programado');
  at(plan.at-120000,voice);
  at(plan.at,async()=>{
    if(sent || !allowed(plan.at)) return;
    sent=true;
    let prior;
    try { prior=await recent(); } catch { prior=await recent(); }
    if (prior) return log('aviso_ya_solicitado');
    await voice();
    if(!allowed(plan.at)) return;
    log('aviso_intento_1');
    await send();
    if(plan.retry!==5) return;
    const next=plan.at+300000;
    at(next,async()=>{
      if(retried || !allowed(next)) return;
      retried=true;
      log('aviso_intento_2');
      await send();
    });
  });
  return ()=>{stopped=true;timers.forEach(clearTimeout)};
}

