import test from "node:test";
import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { createHash, createHmac } from "node:crypto";
import WebSocket from "ws";
import { buildApp, makeCRM, newCall, makeWriter, identify, voiceCheckEnabled } from "./server.js";

// Las pruebas ordinarias usan datos ficticios y conexiones de bucle local.
const ID = n => String(100000000000000000n + BigInt(n));
const sid = "CA" + "a".repeat(32);
const env = {OPENAI_API_KEY:"fake",LAURA_CRM_DRAFTS:"true",ZOHO_OWNER_ID:ID(9),
  LAURA_PUBLIC_ORIGIN:"https://laura.example.invalid",TWILIO_AUTH_TOKEN:"local-only",
  ZOHO_CLIENT_ID:"local",ZOHO_CLIENT_SECRET:"local",ZOHO_REFRESH_TOKEN:"local",
  ZOHO_ACCOUNTS_URL:"https://accounts.zoho.eu",ZOHO_API_URL:"https://www.zohoapis.eu"};
const who = {empresa:"Taller Prueba SL",nombre:"Ana María",apellidos:"López Ruiz",
  email:"ana@example.invalid",telefono:"+34600000000"};
const account = {id:ID(1),Account_Name:"TALLER PRUEBA, S.L."};
const person = {id:ID(2),Account_Name:{id:ID(1)},First_Name:"ANA M.",Last_Name:"LOPEZ RUIZ",Email:who.email,Mobile:"0034 600 00 00 00"};
function product(n, Product_Name, Ref_Proveedor, Product_Active=true, Unit_Price=1234.56) {
  return {id:ID(n),Product_Name,Ref_Proveedor,Product_Code:"MAQUINA",Product_Active,Unit_Price};
}
const machine = product(3,"TRONZADORA DOBLE CABEZAL 500","DS-501");
const addon = product(4,"OPT DS-501 IMPRESORA DE ETIQUETAS","OPT DS-501 LABEL");
const saw = product(5,"JUNQUILLADORA","BS-400");
const manual = product(6,"JUNQUILLADORA + TOPE MANUAL","BS-400 + MK");
const unavailable = product(7,"JUNQUILLADORA + TOPE MANUAL","BS-400 + MK 400",false);
const blade = product(8,"DISCO PARA BS-400",null);
function database(options={}) {
  const db = {Accounts:[structuredClone(account)],Contacts:[structuredClone(person)],
    Products:[machine,addon,saw,manual,unavailable,blade].map(x=>structuredClone(x)),Quotes:[],...options};
  const writes=[], queries=[];
  const crm = {
    async search(module,criteria,fields) {
      queries.push({module,criteria,fields});
      let rows=db[module];
      if (module==="Products") {
        assert.match(criteria,/Ref_Proveedor:equals/);
        const key=criteria.match(/Ref_Proveedor:equals:([^)]+)/)[1];
        rows=rows.filter(p=>[p.Product_Name,p.Ref_Proveedor,p.Product_Code].some(x=>x?.includes(key)));
      }
      if (module==="Quotes") rows=rows.filter(q=>criteria.includes(q.Subject.split(" | ")[0]) ||
        (q.Laura_Key && criteria.includes(q.Laura_Key)));
      return structuredClone(rows);
    },
    async get(module,id) {
      const row = db[module].find(x=>x.id===id);
      assert.ok(row);
      return structuredClone(row);
    },
    async insert(module,row) {
      const id=ID(100+writes.length);
      writes.push(module);
      db[module].push({id,...structuredClone(row)});
      return id;
    }
  };
  return {db,crm,writes,queries};
}
const turn = (number=1,yes=true) => ({number,current:()=>true,affirmative:async()=>yes});
function make(ctx,options={}) {
  return newCall({crm:ctx.crm,writer:makeWriter(ctx.crm,env),writable:true,sid,...options});
}
const find = (c,nombre="DS-501",tipo="maquina") => c.invoke("buscar_producto",{nombre,tipo},turn());
const prepare = (c,lineas=[{opcion:"P1",cantidad:2}]) => c.invoke("preparar_borrador",{lineas},turn());
const confirm = (c,t=turn(2),args={confirmado:true}) => c.invoke("guardar_borrador",args,t);
async function ready(c) {
  assert.equal((await c.invoke("identificar_cliente",who,turn())).estado,"datos_validados");
  assert.equal((await find(c)).productos.length,1);
  assert.equal((await prepare(c)).estado,"pendiente_confirmacion");
  c.summaryPlayed(1);
}
for (const [label,options,expected] of [
  ["empresa y contacto existentes",{},["Quotes"]],
  ["cliente nuevo",{Accounts:[],Contacts:[]},["Accounts","Contacts","Quotes"]],
  ["contacto nuevo en cuenta existente",{Contacts:[]},["Contacts","Quotes"]]
]) test(label,async()=>{
  const ctx=database(options), c=make(ctx);
  await ready(c);
  assert.deepEqual(ctx.writes,[]);
  const result=await confirm(c);
  assert.equal(result.estado,"borrador_verificado");
  assert.deepEqual(ctx.writes,expected);
  const q=ctx.db.Quotes[0];
  assert.equal(q.Quote_Stage,"Borrador");
  assert.equal(q.COMERCIAL_RESPONSABLE,"FRANCISCO JIMENEZ");
  assert.equal(q.Owner.id,env.ZOHO_OWNER_ID);
  assert.equal(q.Contact_Name.id,ctx.db.Contacts[0].id);
  assert.equal(q.Account_Name.id,ctx.db.Accounts[0].id);
  assert.equal(ctx.db.Contacts[0].Account_Name.id,q.Account_Name.id);
  assert.deepEqual(q.Quoted_Items,[{Product_Name:{id:machine.id},Quantity:2,List_Price:1234.56}]);
  assert.doesNotMatch(JSON.stringify(result),/1234|@|1000000000/);
});
test("prioriza razón social y correo frente a nombres comerciales compartidos",async()=>{
  const ctx=database({Accounts:[account,{id:ID(40),Account_Name:"Otra",NOMBRE_COMERCIAL:"Taller Prueba SL"}]});
  assert.deepEqual(await identify(ctx.crm,who),{accountId:account.id,contactId:person.id});
});
test("DS-501 y DW-241 por Ref_Proveedor sin accesorios ni importes. BS-400 distingue variantes",async()=>{
  const ctx=database(),c=make(ctx);
  ctx.db.Products.push(product(32,"SOLDADORA DE DOBLE CABEZAL","DW-241"),
    product(33,"BS-400",null,true,0),product(34,"MÁQUINA 54 €","BS-400 ADV"));
  const ds=await find(c,"DS 501"), bs=await find(c,"BS400"), dw=await find(c,"DW-241");
  assert.deepEqual(ds.productos,[{opcion:"P1",nombre:machine.Product_Name,referencia:"DS-501"}]);
  assert.deepEqual(bs.productos.map(x=>x.referencia),["BS-400","BS-400 + MK"]);
  assert.deepEqual(dw.productos.map(x=>x.referencia),["DW-241"]);
  assert.doesNotMatch(JSON.stringify([ds,bs,dw]),/1234|Unit_Price|1000000000/);
  const spare=await find(c,"DISCO","repuesto");
  assert.equal(spare.productos[0].nombre,blade.Product_Name);
  await c.invoke("identificar_cliente",who,turn());
  assert.equal((await prepare(c,[{opcion:"P3",cantidad:1},{opcion:"P1",cantidad:2}])).estado,"pendiente_confirmacion");
  c.summaryPlayed(1);
  assert.equal((await confirm(c)).estado,"borrador_verificado");
  assert.deepEqual(ctx.db.Quotes[0].Quoted_Items.map(i=>i.Product_Name.id),[manual.id,machine.id]);
});
for(const [label,options] of [
  ["contacto de otra cuenta",{Contacts:[{...person,Account_Name:{id:ID(21)}}]}],
  ["varios contactos",{Contacts:[person,{...person,id:ID(45)}]}],
  ["nombres o razón social ambiguos",{Contacts:[],Accounts:[account,{...account,id:ID(46)}]}],
  ["nombre distinto con mismo correo",{Contacts:[{...person,First_Name:"Otra"}]}],
  ["coincidencia parcial de empresa",{Contacts:[],Accounts:[{...account,Account_Name:"Taller Prueba Industrial"}]}],
  ["teléfono ya usado, correo diferente",{Contacts:[{...person,Email:"otro@example.invalid",Phone:who.telefono}]}]
]) test("rechaza "+label, async()=>{
  const ctx=database(options), c=make(ctx);
  assert.equal((await c.invoke("identificar_cliente",who,turn())).estado,"revision");
  assert.notEqual((await confirm(c)).estado,"borrador_verificado");
  assert.equal(ctx.writes.length,0);
});
test("datos, opciones, cantidades e intentos de inyectar precios no válidos",async()=>{
  const ctx=database(), c=make(ctx);
  for (const change of [{email:"sin-arroba"},{telefono:""},{apellidos:""},{empresa:"<script>"}]) {
    assert.equal((await c.invoke("identificar_cliente",{...who,...change},turn())).estado,"datos_invalidos");
  }
  await ready(c);
  for (const line of [{opcion:"P1",cantidad:1,List_Price:0},{opcion:ID(3),cantidad:1},
      ...[1.2,-1,0,101,"1"].map(cantidad=>({opcion:"P1",cantidad}))]) {
    assert.equal((await prepare(c,[line])).estado,"precisar");
  }
  assert.notEqual((await confirm(c)).estado,"borrador_verificado");
  assert.equal(ctx.writes.length,0);
});
test("no hay alta si el resumen no se oyó, el sí llega en el turno incorrecto o hubo rectificación",async()=>{
  for (const mode of ["sin_marcar","mismo_turno","tarde","no","cambio","falso","extra","interrumpido"]) {
    const ctx=database(), c=make(ctx);
    await ready(c);
    if(mode==="sin_marcar") await prepare(c);
    if(mode==="cambio") await find(c,"BS-400");
    const t=turn(mode==="mismo_turno"?1:mode==="tarde"?3:2,mode!=="no");
    if(mode==="interrumpido") t.current=()=>false;
    const out=await confirm(c,t,mode==="extra"?{confirmado:true,precio:1}:{confirmado:mode!=="falso"});
    assert.equal(out.estado,"sin_confirmar",mode);
    assert.deepEqual(ctx.writes,[]);
  }
});
test("producto inactivo, renombrado o sin tarifa impide incluso el alta de cliente",async()=>{
  for (const patch of [{Product_Active:false},{Unit_Price:0},{Unit_Price:null},{Ref_Proveedor:"OTRO"},{Product_Name:"Cambio"}]) {
    const ctx=database({Accounts:[],Contacts:[]}),c=make(ctx);
    await ready(c);
    Object.assign(ctx.db.Products[0],patch);
    assert.equal((await confirm(c)).estado,"revision");
    assert.deepEqual(ctx.writes,[]);
  }
});
test("si la lectura posterior difiere del pedido nunca anuncia éxito",async()=>{
  for(const patch of [{Quote_Stage:"Negociación"},{Owner:{id:ID(77)}},{COMERCIAL_RESPONSABLE:"OTRO"},
    {Quoted_Items:[]},{Account_Name:null},{Contact_Name:null},{Discount:10},
    {Quoted_Items:[{Product_Name:{id:machine.id},Quantity:1,List_Price:1234.56}]}]){
    const ctx=database(),c=make(ctx),get=ctx.crm.get;
    await ready(c);
    ctx.crm.get=async(m,id)=>({...await get(m,id),...(m==="Quotes" && patch)});
    assert.equal((await confirm(c)).estado,"revision");
    assert.deepEqual(ctx.writes,["Quotes"]);
  }
});
test("doble confirmación, reinicio y reintento de la misma llamada",async()=>{
  for (const unique of ["","Laura_Key"]) {
    const ctx=database(), build=()=>make(ctx,{writer:makeWriter(ctx.crm,{...env,ZOHO_LAURA_UNIQUE_FIELD:unique})});
    const c=build(); await ready(c);
    const results=await Promise.all([confirm(c),confirm(c)]);
    assert.equal(results.filter(x=>x.estado==="borrador_verificado").length,2);
    const again=build(); await ready(again);
    assert.equal((await confirm(again)).estado,"borrador_verificado");
    assert.deepEqual(ctx.writes,["Quotes"]);
  }
});
test("dos llamadas simultáneas con el mismo pedido no duplican altas",async()=>{
  const ctx=database({Accounts:[],Contacts:[]}), writer=makeWriter(ctx.crm,env);
  const c=make(ctx,{writer}), d=make(ctx,{writer,sid:"CA"+"b".repeat(32)});
  await Promise.all([ready(c),ready(d)]);
  const results=await Promise.all([confirm(c),confirm(d)]);
  assert.equal(results.filter(x=>x.estado==="borrador_verificado").length,1);
  assert.deepEqual(ctx.writes,["Accounts","Contacts","Quotes"]);
});
test("error incierto tras POST, sin reintento ni alta adicional",async()=>{
  const ctx=database(), c=make(ctx), insert=ctx.crm.insert;
  ctx.crm.insert=async(m,row)=>{await insert(m,row);throw Error("timeout");};
  await ready(c);
  assert.equal((await confirm(c)).estado,"revision");
  assert.equal((await confirm(c)).estado,"revision");
  assert.deepEqual(ctx.writes,["Quotes"]);
});
test("OAuth compartido, 204, criterios escapados, 401 solo se reintenta al leer, POST sin automatismos",async()=>{
  let refresh=0, reads=0, writes=0;
  const crm=makeCRM(env,async(url,params)=>{
    if(url.endsWith("/token")) return Response.json({access_token:"test"+(++refresh)});
    if(params.method==="POST") {
      const b=JSON.parse(params.body); writes++;
      assert.deepEqual(b.trigger,[]);
      assert.deepEqual(b.skip_feature_execution,[{name:"cadences"}]);
      assert.match(url,/\/crm\/v8\/Quotes$/);
      return new Response(null,{status:401});
    }
    reads++;
    if(reads===1) return new Response(null,{status:401});
    if(url.includes("Accounts")) assert.ok(new URL(url).searchParams.get("criteria").includes("A\\, B \\(Sur\\)"));
    return new Response(null,{status:204});
  });
  assert.deepEqual(await identify(crm,{...who,empresa:"A, B (Sur) SL"}),{accountId:undefined,contactId:undefined});
  assert.equal(refresh,2);
  assert.equal(reads,3);
  await assert.rejects(crm.insert("Quotes",{Quote_Stage:"Borrador",COMERCIAL_RESPONSABLE:"FRANCISCO JIMENEZ"}),/http_401/);
  assert.equal(writes,1);
  await assert.rejects(crm.insert("Quotes",{Quote_Stage:"Otro"}),/bloqueado/);
  await assert.rejects(crm.insert("Products",{}),/bloqueado/);
});
test("página incompleta o error interno Zoho con HTTP 200 bloquea la operación",async()=>{
  const crm=makeCRM(env,async url=>url.endsWith("/token")?Response.json({access_token:"local"}):
    url.includes("/search")?Response.json({data:[],info:{more_records:true}}):Response.json({data:[{status:"error",code:"DUPLICATE_DATA"}]}));
  await assert.rejects(crm.search("Contacts","(Email:equals:x)","Email"),/incompleto/);
  await assert.rejects(crm.insert("Contacts",{}),/alta/);
});

class FakeRealtime extends EventEmitter {
  readyState=1;
  sent=[];
  index=0;
  send(s){
    const packet=JSON.parse(s);
    this.sent.push(packet);
    if(packet.type==="response.create") this.nextMetadata=packet.response.metadata;
  }
  close(){this.readyState=3; this.emit("close");}
  event(type,data={}){this.emit("message",Buffer.from(JSON.stringify({type,...data})));}
  input(transcript) {
    this.nextMetadata=undefined;
    const item_id="in_"+(++this.index);
    this.event("input_audio_buffer.speech_started",{item_id});
    this.event("input_audio_buffer.committed",{item_id});
    this.event("conversation.item.input_audio_transcription.completed",{item_id,transcript});
  }
  response(output,audio,status="completed",metadata=this.nextMetadata) {
    if(metadata===this.nextMetadata) this.nextMetadata=undefined;
    const id="r_"+(++this.index);
    this.event("response.created",{response:{id,metadata}});
    if(audio) this.event("response.output_audio.delta",{response_id:id,delta:audio});
    this.event("response.done",{response:{id,output,status}});
  }
  speak(transcript,raw="QUJD",status="completed"){
    this.response([{type:"message",content:[{type:"audio",transcript}]}],raw,status);
  }
  async tool(name,args,ref="tool_"+(++this.index)){
    this.response([{type:"function_call",name,arguments:JSON.stringify(args),call_id:ref}]);
    const msg=await waitFor(()=>this.sent.find(x=>x.item?.call_id===ref));
    return JSON.parse(msg.item.output);
  }
}
async function waitFor(fn){
  for(let n=0;n<200;n++) {
    const value=fn();
    if(value) return value;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.fail("Tiempo de espera agotado");
}
async function setup(t,config=env,initial={},route={From:"+34000000000"},checkedReading) {
  const ctx=database(initial), sockets=[], clients=[];
  const app=await buildApp({env:config,logger:false,crm:ctx.crm,checkedReading,makeSocket:()=>{
    const rt=new FakeRealtime();
    sockets.push(rt);
    setImmediate(()=>{rt.emit("open");rt.event("session.updated");});
    return rt;
  }});
  const base=await app.listen({host:"127.0.0.1",port:0});
  t.after(async()=>{for(const socket of clients) socket.terminate();await app.close();});
  const post=async(sign=true,details=route)=>{
    const form=new URLSearchParams({CallSid:sid,...details});
    const body=[...form.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>k+v).join("");
    const signature=createHmac("sha1",env.TWILIO_AUTH_TOKEN)
      .update(env.LAURA_PUBLIC_ORIGIN+"/incoming-call"+body).digest("base64");
    return app.inject({method:"POST",url:"/incoming-call",headers:{
      "content-type":"application/x-www-form-urlencoded","x-forwarded-host":"untrusted.invalid",
      ...(sign&&{"x-twilio-signature":signature})
    },payload:form.toString()});
  };
  const hook=await post();
  assert.equal(hook.statusCode,200);
  assert.match(hook.body,/wss:\/\/laura\.example\.invalid\/media-stream/);
  const grant=hook.body.match(/name="grant" value="(\w+)"/)?.[1];
  async function connect(token=grant,expect=true) {
    const ws=new WebSocket(base.replace("http","ws")+"/media-stream");
    clients.push(ws);
    const messages=[];
    ws.on("message",raw=>messages.push(JSON.parse(raw.toString())));
    await once(ws,"open");
    const start=sockets.length;
    const send=e=>ws.send(JSON.stringify(e));
    const closed=once(ws,"close");
    send({event:"start",start:{streamSid:"MS1",callSid:sid,customParameters:{grant:token}}});
    if(!expect) {await closed; assert.equal(sockets.length,start);return;}
    send({event:"media",media:{payload:"AAAB"}});
    const rt=await waitFor(()=>sockets[start]);
    await waitFor(()=>rt.sent.some(x=>x.type==="input_audio_buffer.append"));
    return {ws,send,messages,rt};
  }
  return {...ctx,connect,post,sockets,app,grant};
}
test("firma de Twilio, origen fijo y permiso de un solo uso",{timeout:5000}, async t=>{
  const ctx=await setup(t);
  assert.equal((await ctx.post(false)).statusCode,403);
  assert.equal((await ctx.app.inject({url:"/"})).statusCode,200);
  assert.equal((await ctx.app.inject({url:"/incoming-call"})).statusCode,403);
  assert.ok(ctx.grant);
  await ctx.connect("incorrecto",false);
  await ctx.connect();
  await ctx.connect(ctx.grant,false);
  assert.equal(ctx.sockets.length,1);
});
test("sin activación explícita o firma configurada solo hay herramientas de consulta",{timeout:5000},async t=>{
  for(const config of [{...env,LAURA_CRM_DRAFTS:"false"},{...env,TWILIO_AUTH_TOKEN:""}]) {
    const ctx=await setup(t,config);
    const {rt}=await ctx.connect();
    assert.deepEqual(rt.sent[0].session.tools.map(x=>x.name),["buscar_producto","identificar_cliente"]);
    assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"solo_consulta");
    assert.deepEqual(ctx.writes,[]);
  }
});
const trialRoute={From:"+34600000000",To:"+34951000000",Direction:"inbound"};
const trialEnv={...env, LAURA_CRM_DRAFTS:"prueba", LAURA_TRIAL_ROUTE_SHA256:
  createHash("sha256").update(trialRoute.From+"|"+trialRoute.To).digest("hex")};
test("la prueba concede borradores únicamente al par de números del POST firmado",{timeout:7000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const other=await ctx.post(true,{...trialRoute,To:"+12025550123"});
  const otherGrant=other.body.match(/name="grant" value="(\w+)"/)[1];
  const reader=await ctx.connect(otherGrant);
  assert.deepEqual(reader.rt.sent[0].session.tools.map(x=>x.name),["buscar_producto","identificar_cliente"]);
  const authorized=await ctx.connect();
  assert.equal(authorized.rt.sent[0].session.tools.length,4);
  assert.deepEqual(authorized.rt.sent[0].session.tools[1].parameters.required,["nombre","empresa"]);
  assert.deepEqual(Object.keys(authorized.rt.sent[0].session.tools[1].parameters.properties),["nombre","empresa"]);
  assert.deepEqual(reader.rt.sent[0].session.tools[1].parameters.required,["empresa","nombre","apellidos","email","telefono"]);
  assert.ok(authorized.rt.sent[0].session.audio.input.transcription);
  assert.doesNotMatch(JSON.stringify(authorized.rt.sent),/34600000000|34951000000/);
  await ctx.connect(ctx.grant,false);
  assert.deepEqual(ctx.writes,[]);
});
test("otra línea, número oculto, desvíos y permisos incompletos mantienen la consulta sin altas",{timeout:7000},async t=>{
  for (const [changes,settings] of [
    [{From:"+34600000001"}],[{From:"anonymous"}],[{Direction:"outbound-api"}],
    [{ForwardedFrom:"+34600000001"}],[{To:""}],[{From:""}],[{Direction:""}],
    [{},{LAURA_TRIAL_ROUTE_SHA256:""}],[{},{LAURA_CRM_DRAFTS:"true"}],[{},{TWILIO_AUTH_TOKEN:""}]
  ]) {
    const ctx=await setup(t,{...trialEnv,...settings},{},{...trialRoute,...changes});
    const {rt}=await ctx.connect();
    assert.equal(rt.sent[0].session.tools.length,2);
    assert.equal(rt.sent[0].session.audio.input.transcription,undefined);
    assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"solo_consulta");
    assert.deepEqual(ctx.writes,[]);
  }
});
test("en pruebas una ficha ausente no se crea ni permite preparar un presupuesto",{timeout:5000},async t=>{
  for(const initial of [{Accounts:[],Contacts:[]},{Contacts:[]}]) {
    const ctx=await setup(t,trialEnv,initial,trialRoute);
    const {rt}=await ctx.connect();
    rt.input("Un presupuesto");
    await rt.tool("buscar_producto",{nombre:"BS-400",tipo:"maquina"});
    assert.equal((await rt.tool("identificar_cliente",who)).estado,"revision");
    assert.notEqual((await rt.tool("preparar_borrador",{lineas:[{opcion:"P2",cantidad:1}]})).estado,"pendiente_confirmacion");
    assert.deepEqual(ctx.writes,[]);
  }
  const crm=makeCRM(trialEnv,()=>assert.fail("no se permite POST"));
  for(const module of ["Accounts","Contacts"]) await assert.rejects(crm.insert(module,{}),/bloqueado/);
  await assert.rejects(crm.insert("Quotes",{Quote_Stage:"Entregado Comercial",COMERCIAL_RESPONSABLE:"FRANCISCO JIMENEZ"}),/bloqueado/);
});
test("llamada de prueba con BS-400 y tope manual, resumen oído, consentimiento y un único borrador",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt,send,messages}=await ctx.connect();
  rt.input("Quiero la junquilladora de tope manual, una unidad.");
  assert.equal((await rt.tool("buscar_producto",{nombre:"BS-400",tipo:"maquina"})).productos.length,2);
  assert.equal((await rt.tool("identificar_cliente",who)).estado,"datos_validados");
  assert.equal((await rt.tool("preparar_borrador",{lineas:[{opcion:"P2",cantidad:1}]})).estado,"pendiente_confirmacion");
  rt.speak("Para Taller Prueba, una unidad de junquilladora más tope manual be ese cuatrocientos más eme ka. ¿Autorizas registrar tus datos y el borrador? Di sí, confirmo.");
  const mark=await waitFor(()=>messages.find(x=>x.event==="mark"));
  send(mark);
  send({event:"media",media:{payload:"AAAT"}});
  await waitFor(()=>rt.sent.some(x=>x.audio==="AAAT"));
  assert.deepEqual(ctx.writes,[]);
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.deepEqual(ctx.writes,["Quotes"]);
  assert.equal(ctx.db.Quotes[0].Quote_Stage,"Borrador");
  assert.equal(ctx.db.Quotes[0].Quoted_Items[0].Product_Name.id,manual.id);
  assert.doesNotMatch(JSON.stringify(rt.sent),/1234\.56|List_Price|Unit_Price/);
});
const summary="Para Taller Prueba, dos unidades de tronzadora doble cabezal quinientos, DS quinientos uno. ¿Autorizas registrar tus datos y el borrador? Di sí, confirmo.";
const spokenBS="Para Taller Prueba, una unidad de junquilladora con tope manual, be ese cuatrocientos más eme ka.\n¿Me autorizas a registrar tus datos y el borrador?\r\nDi: «Sí, confirmo».";
test("pedido completo por voz con datos posteriores: pasa al resumen sin pedir un código ni volver a elegir",{timeout:6000},async t=>{
  const ctx=await setup(t,trialEnv,{Products:[blade,manual,saw,unavailable]},trialRoute);
  const line=await ctx.connect();
  const {rt}=line;
  rt.input("Quiero un presupuesto de una BS-400 con tope manual.");
  const matches=await rt.tool("buscar_producto",{nombre:"B S 400 con tope medidor manual",tipo:"maquina"});
  assert.equal(matches.frase,undefined);
  assert.deepEqual(matches.productos.map(x=>x.referencia),["BS-400 + MK","BS-400"]);
  rt.input("Ana María López Ruiz, de Taller Prueba.");
  rt.input("El teléfono es 600 000 000.");
  rt.input("Te deletreo el correo.");
  const result=await rt.tool("identificar_cliente",who);
  assert.equal(result.estado,"pendiente_confirmacion");
  assert.deepEqual(result.resumen,[{nombre:manual.Product_Name,referencia:manual.Ref_Proveedor,cantidad:1}]);
  assert.match(rt.sent.at(-1).response.instructions,/una junquilladora be ese cuatrocientos con tope manual/);
  assert.doesNotMatch(rt.sent.at(-1).response.instructions,/detalles|opci[oó]n|P[12]|referencia|importe/);
  rt.speak("Para Taller Prueba, una junquilladora BS-400 con tope manual. ¿Autorizas registrar tus datos y el borrador? Di sí, confirmo.");
  await played({...ctx,...line});
  rt.input("Sí, confirmo.");
  rt.speak("Vale.");
  await waitFor(()=>rt.sent.at(-1).response?.instructions?.includes("queda en borrador"));
  assert.deepEqual(ctx.writes,["Quotes"]);
  const [quote]=ctx.db.Quotes;
  assert.equal(quote.Quote_Stage,"Borrador");
  assert.equal(quote.COMERCIAL_RESPONSABLE,"FRANCISCO JIMENEZ");
  assert.deepEqual(quote.Quoted_Items.map(i=>[i.Product_Name.id,i.Quantity]),[[manual.id,1]]);
});
test("si falta decidir el tope, pregunta en lenguaje normal y conserva el resto del pedido",{timeout:6000},async t=>{
  for (const [answer,product] of [["Con tope manual",manual],["Sin tope manual",saw]]) {
    const ctx=await setup(t,trialEnv,{},trialRoute);
    const {rt}=await ctx.connect();
    rt.input("¿Me haces un presupuesto de una be ese cuatrocientos?");
    const r=await rt.tool("buscar_producto",{nombre:"BS-400",tipo:"maquina"});
    assert.equal(r.frase,"¿Quieres la BS-400 con tope manual o sin él?");
    assert.ok(rt.sent.at(-1).response.instructions.endsWith(r.frase));
    rt.input(answer);
    rt.input("Mis datos.");
    const result=await rt.tool("identificar_cliente",who);
    assert.equal(result.resumen[0].referencia,product.Ref_Proveedor);
    assert.equal(result.resumen[0].cantidad,1);
    assert.ok(rt.sent.at(-1).response.instructions.includes(product===manual?"con tope manual":"sin tope manual"));
    assert.deepEqual(ctx.writes,[]);
  }
});
test("presupuesto sin cantidad: pregunta solo por las unidades y descarta la petición de detalles",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt,messages}=await ctx.connect();
  rt.input("Quiero presupuesto de la BS-400 con tope manual.");
  await rt.tool("buscar_producto",{nombre:"BS-400",tipo:"maquina"});
  assert.equal((await rt.tool("identificar_cliente",who)).estado,"datos_validados");
  rt.speak("Necesito más detalles específicos para la referencia.","REFORE8=");
  await waitFor(()=>rt.sent.at(-1).response?.instructions?.includes("Cuántas unidades"));
  assert.ok(!messages.some(x=>x.media?.payload==="REFORE8="));
  rt.input("Dos unidades");
  const r=await rt.tool("preparar_borrador",{lineas:[{opcion:"BS-400 + MK",cantidad:"2"}]});
  assert.equal(r.resumen[0].cantidad,2);
  assert.equal(r.resumen[0].referencia,manual.Ref_Proveedor);
  assert.deepEqual(ctx.writes,[]);
});
test("la variante se puede resolver por denominación exacta y la clave es estable aunque cambie el orden",async()=>{
  const ctx=database(), c=make(ctx);
  const initial=await find(c,"Junquillera BS‑400 con tope medidor manual");
  ctx.db.Products.reverse();
  const again=await find(c,"B.S. 400 + MK");
  assert.deepEqual(again.productos,[...initial.productos].reverse());
  await c.invoke("identificar_cliente",who,turn());
  for (const opcion of ["p2","BS-400 + MK","BS400 con tope manual","JUNQUILLADORA + TOPE MANUAL","con tope manual"]) {
    const r=await prepare(c,[{opcion,cantidad:1}]);
    assert.equal(r.resumen?.[0].referencia,manual.Ref_Proveedor,opcion);
  }
  for (const opcion of ["BS-400","BS-4000","BS400 con tope digital","P88",ID(6),"MK 400"]) {
    const r=await prepare(c,[{opcion,cantidad:1}]);
    assert.equal(r.estado,"precisar",opcion);
    assert.doesNotMatch(r.frase,/más detalles|más específic|P[12]|código interno/);
  }
  assert.deepEqual(ctx.writes,[]);
});
test("una búsqueda sin resultados se recupera con el modelo pronunciado y no combina la máquina y el accesorio",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt}=await ctx.connect();
  rt.input("Quisiera presupuesto para una junquilladora BS 400 con tope manual.");
  const found=await rt.tool("buscar_producto",{nombre:"Junquilladora de junquillos con tope manual",tipo:"maquina"});
  assert.equal(found.productos.length,2);
  assert.equal(ctx.queries.filter(q=>q.module==="Products").length,2);
  const result=await rt.tool("identificar_cliente",who);
  assert.equal(result.resumen.length,1);
  assert.equal(result.resumen[0].referencia,manual.Ref_Proveedor);
  assert.deepEqual(ctx.writes,[]);
});
test("no hay selección automática si la variante falta, la petición se anula o cambia el artículo",{timeout:6000},async t=>{
  for (const [change,products] of [
    ["Quería decir la DS-501."],["No quiero el presupuesto."],["¿Con tope manual o sin él?"],
    ["También quiero un disco."],["Lo quiero digital."],["Estos son mis datos.",[saw,unavailable]]
  ]) {
    const ctx=await setup(t,trialEnv,products?{Products:products}:{},trialRoute);
    const {rt}=await ctx.connect();
    rt.input("Necesito presupuesto para una BS-400 con tope manual.");
    await rt.tool("buscar_producto",{nombre:"BS400",tipo:"maquina"});
    rt.input(change);
    assert.equal((await rt.tool("identificar_cliente",who)).estado,"datos_validados",change);
    rt.input("Sí, confirmo.");
    assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
    assert.deepEqual(ctx.writes,[]);
  }
});
test("una rectificación de cantidad o variante prevalece sobre la elección inicial",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt}=await ctx.connect();
  rt.input("Un presupuesto de una BS-400 con tope manual");
  await rt.tool("buscar_producto",{nombre:"BS-400",tipo:"maquina"});
  rt.input("Mejor dos unidades sin tope manual.");
  const proposal=await rt.tool("identificar_cliente",who);
  assert.deepEqual(proposal.resumen,[{nombre:saw.Product_Name,referencia:saw.Ref_Proveedor,cantidad:2}]);
  assert.match(rt.sent.at(-1).response.instructions,/dos junquilladoras be ese cuatrocientos sin tope manual/);
  assert.deepEqual(ctx.writes,[]);
});
test("el resumen corto exige las cantidades, el modelo, la variante y la pregunta de autorización",async()=>{
  const ctx=database(), c=make(ctx);
  await find(c,"BS-400");
  await c.invoke("identificar_cliente",who,turn());
  await prepare(c,[{opcion:"P2",cantidad:1}]);
  const exact=c.spokenSummary(1);
  assert.ok(c.matchesSummary(1,exact));
  for(const other of [exact.replace("con tope manual","sin tope manual"),exact.replace("con tope manual",""),
      exact.replace("cuatrocientos","quinientos"),exact.replace("una junquilladora","dos junquilladoras"),
      exact.split("¿")[0],exact.replace("Taller Prueba","Otro"),exact+" Son cien euros."]) {
    assert.ok(!c.matchesSummary(1,other));
  }
  assert.deepEqual(ctx.writes,[]);
});
test("sin una elección clara no se toma la primera ficha ni se repite indefinidamente la pregunta",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt}=await ctx.connect();
  rt.input("Quiero un presupuesto de una BS-400");
  const options=await rt.tool("buscar_producto",{nombre:"BS400",tipo:"maquina"});
  assert.match(options.frase,/con tope manual o sin/);
  rt.input("No estoy seguro.");
  await rt.tool("identificar_cliente",who);
  const result=await rt.tool("preparar_borrador",{lineas:[{opcion:"P1",cantidad:1}]});
  assert.equal(result.estado,"precisar");
  assert.match(result.frase,/revisión comercial/);
  assert.deepEqual(ctx.writes,[]);
});
test("una búsqueda fallida da una pregunta concreta sin exponer códigos, fichas ni importes",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt}=await ctx.connect();
  rt.input("Una máquina modelo ZZ nueve nueve nueve");
  const result=await rt.tool("buscar_producto",{nombre:"ZZ999",tipo:"maquina"});
  assert.equal(result.estado,"sin_coincidencia");
  assert.match(rt.sent.at(-1).response.instructions,/letras y los números del modelo/);
  assert.doesNotMatch(rt.sent.at(-1).response.instructions,/999|más detalles|más específic|P[12]/);
  assert.deepEqual(ctx.writes,[]);
});
test("la selección por voz también exige que se oiga el resumen completo antes del consentimiento",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt}=await ctx.connect();
  rt.input("Quiero presupuesto de una BS cuatrocientos con tope manual");
  await rt.tool("buscar_producto",{nombre:"BS400",tipo:"maquina"});
  assert.equal((await rt.tool("identificar_cliente",who)).estado,"pendiente_confirmacion");
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
  assert.deepEqual(ctx.writes,[]);
});
async function bsTrial(t,initial={},customer=who) {
  const ctx=await setup(t,trialEnv,initial,trialRoute);
  const line=await ctx.connect();
  const {rt}=line;
  rt.input("Una BS cuatrocientos con tope manual.");
  const matches=await rt.tool("buscar_producto",{nombre:"Junquilladora BS-400 con tope manual",tipo:"maquina"});
  assert.deepEqual(matches.productos.map(p=>p.referencia),["BS-400","BS-400 + MK"]);
  assert.equal((await rt.tool("identificar_cliente",customer)).estado,"datos_validados");
  assert.equal((await rt.tool("preparar_borrador",{lineas:[{opcion:"P2",cantidad:1}]})).estado,"pendiente_confirmacion");
  assert.match(rt.sent.at(-1).response.instructions,/una junquilladora be ese cuatrocientos con tope manual/);
  return {...line,...ctx};
}
async function played(line) {
  const mark=await waitFor(()=>line.messages.find(x=>x.event==="mark"));
  line.send(mark);
  line.send({event:"media",media:{payload:"AAAR"}});
  await waitFor(()=>line.rt.sent.some(x=>x.audio==="AAAR"));
  assert.deepEqual(line.writes,[]);
}
const mobileContact={...person,Mobile:"600 00 00 00"};
const shortName={...who,nombre:"Ana",telefono:"600000000"};
const splitName={...who,nombre:"Ana",apellidos:"María López Ruiz"};
for (const [label,customer] of [
  ["segundo nombre transcrito junto a los apellidos",splitName],
  ["segunda inicial omitida desde el móvil autorizado",shortName]
]) test(label+" valida dos veces y crea solo el borrador confirmado",{timeout:5000},async t=>{
  const line=await bsTrial(t,{Contacts:[mobileContact]},customer);
  const {rt,writes,db,queries}=line;
  rt.speak(spokenBS);
  await played(line);
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.equal(queries.filter(q=>q.module==="Contacts" && q.criteria.includes("Email:equals")).length,2);
  assert.equal(queries.filter(q=>q.module==="Contacts" && q.criteria.includes("Mobile:equals")).length,2);
  assert.ok(queries.every(q=>!q.fields.includes("Last_Name")));
  assert.deepEqual(writes,["Quotes"]);
  assert.equal(db.Quotes[0].Contact_Name.id,person.id);
  assert.equal(db.Quotes[0].Quote_Stage,"Borrador");
  assert.equal(db.Quotes[0].COMERCIAL_RESPONSABLE,"FRANCISCO JIMENEZ");
  assert.equal(db.Quotes[0].Quoted_Items[0].Product_Name.id,manual.id);
  assert.deepEqual(db.Contacts,[mobileContact]);
  assert.doesNotMatch(JSON.stringify(rt.sent),/callerKey|600000000|@example|LOPEZ RUIZ|Unit_Price|List_Price/i);
});
test("inicial sin punto, guion y campos separados conservan las palabras en orden",async()=>{
  const ctx=database({Contacts:[{...person,First_Name:"ANA M"}]});
  for (const data of [splitName,{...who,nombre:"Ana-María"},{...who,nombre:"Ana María López",apellidos:"Ruiz"}]) {
    assert.equal((await identify(ctx.crm,data)).contactId,person.id);
  }
  for (const data of [shortName,{...who,nombre:"Ana Isabel"},{...who,apellidos:"Ruiz López"}]) {
    await assert.rejects(identify(ctx.crm,data),/conflicto/);
  }
  assert.deepEqual(ctx.writes,[]);
});
test("si se omite una inicial, el número dictado o pasado como argumento no sustituye al origen firmado",{timeout:7000},async t=>{
  const forged={...shortName,trialCallerKey:createHash("sha256").update(shortName.telefono).digest("hex")};
  for (const [config,route,contact,customer,company] of [
    [env,trialRoute,mobileContact,forged],
    [trialEnv,{...trialRoute,From:"+34611111111"},mobileContact,forged],
    [trialEnv,trialRoute,{...person,Mobile:"611111111"},{...shortName,telefono:"611111111"}],
    [trialEnv,trialRoute,mobileContact,{...shortName,telefono:"611111111"}],
    [trialEnv,trialRoute,{...person,Mobile:null},shortName],
    [trialEnv,trialRoute,mobileContact,shortName,{...account,Account_Name:"Distinta",NOMBRE_COMERCIAL:who.empresa}]
  ]) {
    const ctx=await setup(t,config,{Contacts:[contact],Accounts:[company||account]},route);
    const {rt}=await ctx.connect();
    assert.equal((await rt.tool("identificar_cliente",customer)).estado,"revision");
    assert.deepEqual(ctx.writes,[]);
  }
});
test("en general se mantiene la comprobación completa de nombre y apellidos",async()=>{
  const ctx=database();
  for (const data of [{...who,apellidos:"López Ruis"},shortName,{...who,nombre:"Ana Isabel"},{...who,apellidos:"López"}]) {
    await assert.rejects(identify(ctx.crm,data),/conflicto/);
  }
  assert.deepEqual(ctx.writes,[]);
});
test("el móvil del piloto no basta con otro nombre, correo duplicado o empresa errónea",{timeout:7000},async t=>{
  for (const [customer,contacts] of [
    [{...shortName,nombre:"Otra"}],
    [{...shortName,nombre:"Anabel"}],
    [shortName,[{...mobileContact,Email:null}]],
    [shortName,[{...mobileContact,Email:"sin-arroba"}]],
    [{...shortName,empresa:"Talleres Diferentes SL"}],
    [shortName,[mobileContact,{...mobileContact,id:ID(30)}]],
    [shortName,[mobileContact,{...mobileContact,id:ID(30),Email:"otra@example.invalid"}]],
    [shortName,[mobileContact,{...mobileContact,id:ID(30),Mobile:"611111111",Email:"otra@example.invalid",Secondary_Email:who.email}]],
    [shortName,[{...mobileContact,First_Name:"A."}]],
    [shortName,[{...mobileContact,Account_Name:{id:ID(20)}}]],
    [who,[{...mobileContact,Mobile:"611111111"}]]
  ]) {
    const ctx=await setup(t,trialEnv,{Contacts:contacts||[mobileContact]},trialRoute);
    const {rt}=await ctx.connect();
    const out=await rt.tool("identificar_cliente",customer);
    assert.equal(out.estado,"revision");
    assert.deepEqual(ctx.writes,[]);
  }
});
test("si cambia el móvil antes de confirmar se cancela la excepción y no hay escritura",{timeout:5000},async t=>{
  const line=await bsTrial(t,{Contacts:[{...mobileContact}]},shortName);
  line.rt.speak(spokenBS);
  await played(line);
  line.db.Contacts[0].Mobile="611111111";
  line.rt.input("Sí, confirmo.");
  assert.equal((await line.rt.tool("guardar_borrador",{confirmado:true})).estado,"revision");
  assert.deepEqual(line.writes,[]);
});
const pilotData={nombre:"Ana",empresa:who.empresa};
const pilotReading="Para Ventitec Soluciones, una junquilladora B ese 400 con tope manual.\n¿Me autorizas a guardar tus datos y el borrador? Di «sí, confirmo».";
async function pilotSummary(t,checkedReading) {
  const legal={...account,Account_Name:"VENTYTEC SOLUCIONES, S.L."};
  const caller={...person,Account_Name:{id:legal.id,name:legal.Account_Name}};
  const ctx=await setup(t,trialEnv,{Accounts:[legal],Contacts:[caller],
    Products:[{...saw,Product_Code:null},unavailable,{...manual,Product_Code:null}]},trialRoute,checkedReading);
  const line=await ctx.connect();
  const {rt}=line;
  rt.input("Quiero un presupuesto de una BS cuatrocientos con tope manual.");
  await rt.tool("buscar_producto",{nombre:"BS-400",tipo:"maquina"});
  rt.input("Soy Ana de Ventytec Soluciones.");
  const result=await rt.tool("identificar_cliente",{nombre:"Ana",empresa:"Ventytec Soluciones"});
  assert.equal(result.estado,"pendiente_confirmacion");
  return {...ctx,...line};
}
test("lectura aislada de la BS-400, segundo intento y confirmación de un solo borrador",async t=>{
  const line=await pilotSummary(t);
  const {rt,messages,writes,db}=line;
  const first=rt.sent.at(-1).response;
  assert.equal(first.conversation,"none");
  assert.deepEqual(first.tools,[]);
  assert.equal(first.tool_choice,"none");
  assert.equal(first.input.length,1);
  assert.doesNotMatch(JSON.stringify(first),/Ana|@|Unit_Price|P2|guardar_borrador/);
  rt.speak("Todos los datos son correctos. ¿Confirmas?","REFORE8=");
  const retry=await waitFor(()=>rt.sent.at(-1).response!==first && rt.sent.at(-1).response);
  assert.notEqual(first.metadata.lectura,retry.metadata.lectura);
  assert.notEqual(first.instructions,retry.instructions);
  assert.equal(retry.conversation,"none");
  rt.response([{type:"message",content:[{type:"output_audio",transcript:pilotReading}]}],"T0s=");
  await played(line);
  assert.deepEqual(messages.filter(m=>m.event==="media").map(m=>m.media.payload),["T0s="]);
  rt.input("Sí, confirmo.");
  for(let n=0;n<3;n++) assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.deepEqual(writes,["Quotes"]);
  const [q]=db.Quotes;
  assert.equal(q.Quote_Stage,"Borrador");
  assert.equal(q.COMERCIAL_RESPONSABLE,"FRANCISCO JIMENEZ");
  assert.equal(q.Quoted_Items[0].Product_Name.id,manual.id);
  assert.equal(q.Quoted_Items[0].Quantity,1);
});
test("una lectura antigua, incluso con las palabras correctas, jamás valida un pedido nuevo",async t=>{
  const line=await pilotSummary(t);
  const {rt,writes,messages}=line;
  const request=rt.sent.at(-1);
  rt.event("error",{error:{event_id:request.event_id}});
  const retry=rt.sent.at(-1);
  assert.notEqual(request.event_id,retry.event_id);
  rt.response([{type:"message",content:[{type:"output_audio",transcript:pilotReading}]}],"REFORE8=","completed",request.response.metadata);
  rt.speak(pilotReading.replace("con tope","sin tope"));
  await waitFor(()=>rt.sent.at(-1).response?.instructions?.includes("sigue sin registrar"));
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
  assert.ok(!messages.some(m=>["mark","media"].includes(m.event)));
  assert.deepEqual(writes,[]);
});
for(const name of ["identificar_cliente","preparar_borrador"]) test("el sí literal tras la marca conserva el pedido si el modelo repite "+name,async t=>{
  const line=await pilotSummary(t);
  const {rt,writes,db}=line;
  rt.speak(pilotReading);
  await played(line);
  rt.input("¡Sí, confirmo!");
  assert.equal((await rt.tool(name,name==="identificar_cliente"?{nombre:"Ana",empresa:"Ventytec Soluciones"}:
    {lineas:[{opcion:"P2",cantidad:1}]})).estado,"borrador_verificado");
  assert.deepEqual(writes,["Quotes"]);
  assert.equal(db.Quotes[0].Quoted_Items[0].Product_Name.id,manual.id);
});
test("el cambio de variante después de la lectura anula el permiso aunque se vuelva a preparar",async t=>{
  const line=await pilotSummary(t);
  const {rt,writes}=line;
  rt.speak(pilotReading);
  await played(line);
  rt.input("Sí, confirmo, pero sin tope manual.");
  assert.notEqual((await rt.tool("preparar_borrador",{lineas:[{opcion:"P1",cantidad:1}]})).estado,"borrador_verificado");
  assert.deepEqual(writes,[]);
});
test("no se acepta una autorización omitida, negada o a la que se añaden otras gestiones",async t=>{
  const {rt,writes,messages}=await pilotSummary(t);
  const n=rt.sent.length;
  rt.speak(pilotReading.replace("guardar tus datos","no guardar tus datos"));
  await waitFor(()=>rt.sent.length>n);
  rt.speak(pilotReading.replace("y el borrador","y enviar el borrador"));
  await waitFor(()=>rt.sent.at(-1).response?.instructions?.includes("sigue sin registrar"));
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
  assert.ok(!messages.some(m=>["mark","media"].includes(m.event)));
  assert.deepEqual(writes,[]);
});
test("un pedido por voz llega al borrador usando solo nombre de pila y empresa",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const line=await ctx.connect();
  const {rt}=line;
  rt.input("Me gustaría un presupuesto de una BS-400 con tope manual");
  await rt.tool("buscar_producto",{nombre:"BS-400",tipo:"maquina"});
  rt.input("Soy Ana, de Taller Prueba.");
  const result=await rt.tool("identificar_cliente",pilotData);
  assert.equal(result.estado,"pendiente_confirmacion");
  assert.match(rt.sent.at(-1).response.instructions,/cuatrocientos con tope manual/);
  rt.speak("Para Taller Prueba, una junquilladora be ese cuatrocientos con tope manual. ¿Autorizas registrar tus datos y el borrador? Di sí, confirmo.");
  await played({...ctx,...line});
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.deepEqual(ctx.writes,["Quotes"]);
  assert.equal(ctx.db.Quotes[0].Quote_Stage,"Borrador");
  assert.equal(ctx.db.Quotes[0].COMERCIAL_RESPONSABLE,"FRANCISCO JIMENEZ");
  assert.equal(ctx.db.Quotes[0].Contact_Name.id,person.id);
  assert.equal(ctx.db.Quotes[0].Quoted_Items[0].Product_Name.id,manual.id);
  assert.deepEqual(ctx.db.Contacts,[person]);
  const lookups=ctx.queries.filter(q=>q.module==="Contacts");
  assert.deepEqual(lookups.map(q=>q.criteria.startsWith("(Mobile:equals:600000000)")),[true,false,true,false]);
  assert.doesNotMatch(JSON.stringify(rt.sent),/600 00|600000000|@example|LOPEZ RUIZ|Unit_Price|List_Price/i);
});
test("el correo reconocido por voz no interviene en la búsqueda ni puede desviar el pedido a otra ficha",{timeout:5000},async t=>{
  const other={...person,id:ID(30),Email:"otra@example.invalid",Mobile:"611111111"};
  const ctx=await setup(t,trialEnv,{Contacts:[person,other]},trialRoute);
  const {rt}=await ctx.connect();
  for (const email of ["ana arroba example punto invalid",other.Email,"",undefined]) {
    const r=await rt.tool("identificar_cliente",{...pilotData,email});
    assert.equal(r.estado,"datos_validados");
  }
  assert.equal(ctx.queries.filter(q=>q.criteria.includes("Email:equals:"+person.Email)).length,4);
  assert.ok(!ctx.queries.some(q=>q.criteria.includes("arroba")||q.criteria.includes(other.Email)));
  assert.deepEqual(ctx.writes,[]);
});
test("el móvil de origen y el identificador de empresa mandan aunque el cliente diga una marca homófona",{timeout:5000},async t=>{
  const legal={...account,Account_Name:"VENTYTEC SOLUCIONES, S.L."};
  const caller={...person,Account_Name:{id:legal.id,name:legal.Account_Name}};
  const ctx=await setup(t,trialEnv,{Accounts:[legal],Contacts:[caller]},trialRoute);
  const {rt}=await ctx.connect();
  for (const empresa of ["Ventytec Soluciones","Ventitec Soluciones SL","Venti Tec Soluciones"]) {
    assert.equal((await rt.tool("identificar_cliente",{...pilotData,empresa})).estado,"datos_validados");
  }
  assert.equal((await rt.tool("identificar_cliente",{...pilotData,empresa:"Ventitec Aluminio"})).estado,"revision");
  assert.deepEqual(ctx.writes,[]);
});
test("no hay alternativa por correo cuando el origen no identifica exactamente una ficha",{timeout:6000},async t=>{
  for (const contacts of [[],[{...person,Mobile:null}],[{...person,Mobile:"611111111"}],
    [person,{...person,id:ID(88),Mobile:"+34 600 000 000",Email:"otra@example.invalid"}]]) {
    const ctx=await setup(t,trialEnv,{Contacts:contacts},trialRoute);
    const {rt}=await ctx.connect();
    const r=await rt.tool("identificar_cliente",{...who,signedLookup:"inventado",From:who.telefono});
    assert.equal(r.estado,"revision");
    assert.doesNotMatch(r.frase,/correo|equipo comercial|deletre|@/i);
    assert.equal(ctx.queries.length,1);
    assert.equal(ctx.queries[0].criteria,"(Mobile:equals:600000000)");
    assert.deepEqual(ctx.writes,[]);
  }
});
test("la verificación no permite sustituir empresa o contacto entre la consulta por móvil y la de correo",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const search=ctx.crm.search;
  ctx.crm.search=async(m,c,f)=>m==="Contacts"&&c.includes("Email:equals")?[{...person,id:ID(33)}]:search(m,c,f);
  const {rt}=await ctx.connect();
  assert.equal((await rt.tool("identificar_cliente",pilotData)).estado,"revision");
  assert.deepEqual(ctx.writes,[]);
});
test("el piloto usa solo el primer nombre aunque lleguen apellidos mal transcritos",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt}=await ctx.connect();
  for (const input of [pilotData,{...pilotData,nombre:"Ana María López Ruis"},{...who,apellidos:"López Ruis"}]) {
    const r=await rt.tool("identificar_cliente",input);
    assert.equal(r.estado,"datos_validados");
    assert.ok(!r.frase);
  }
  assert.deepEqual(ctx.writes,[]);
});
test("si el nombre no coincide solo pide el de pila y admite una corrección",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{Contacts:[mobileContact]},trialRoute);
  const {rt}=await ctx.connect();
  rt.input("Andrea.");
  const out=await rt.tool("identificar_cliente",{...pilotData,nombre:"Andrea"});
  assert.match(out.frase,/nombre de pila/);
  assert.doesNotMatch(JSON.stringify(out),/López|Ruiz|@|600000000|apellidos|deletre/i);
  rt.input("Ana");
  assert.equal((await rt.tool("identificar_cliente",pilotData)).estado,"datos_validados");
  assert.deepEqual(ctx.writes,[]);
});
test("la prueba descarta una petición de deletreo de apellidos antes de enviar audio",{timeout:5000},async t=>{
  const ctx=await setup(t,trialEnv,{},trialRoute);
  const {rt,messages}=await ctx.connect();
  for (const phrase of ["¿Me deletreas los apellidos?","Dime tu nombre completo","Dime tu teléfono","¿Me lo dices letra por letra?",
      "¿Cuál es tu correo electrónico?","¿Me repites el email?","¿Me puedes decir tu e-mail?","¿Me lo deletreas?"]) {
    rt.input("Ana");
    const n=rt.sent.length;
    rt.speak(phrase,"REFORE8=");
    await waitFor(()=>rt.sent.length>n);
    assert.match(rt.sent.at(-1).response.instructions,/nombre de pila y empresa/);
  }
  assert.ok(!messages.some(x=>x.media?.payload==="REFORE8="));
  assert.deepEqual(ctx.writes,[]);
});
test("no se admite un contacto alternativo ni una empresa ambigua al confirmar",{timeout:5000},async t=>{
  for(const field of ["empresa","contacto","correo","nuevo"]) {
    const line=await bsTrial(t,{},pilotData);
    line.rt.speak(spokenBS);
    await played(line);
    if(field==="empresa") line.db.Accounts.push({...account,id:ID(29)});
    if(field==="contacto") line.db.Contacts[0].id=ID(22);
    if(field==="correo") line.db.Contacts[0].Email="otro@example.invalid";
    if(field==="nuevo") line.db.Contacts.push({...person,id:ID(22),Email:"otro@example.invalid"});
    line.rt.input("Sí, confirmo.");
    assert.equal((await line.rt.tool("guardar_borrador",{confirmado:true})).estado,"revision");
    assert.deepEqual(line.writes,[]);
  }
});
test("no basta con dictar el móvil o inyectar una clave en el piloto sin firma",async()=>{
  const ctx=database(), c=make(ctx,{existingOnly:true});
  const result=await c.invoke("identificar_cliente",{...who,signedLookup:"simulado",trialCallerKey:createHash("sha256").update("600000000").digest("hex")},turn());
  assert.equal(result.estado,"revision");
  assert.equal(ctx.queries.length,0);
  assert.deepEqual(ctx.writes,[]);
});
test("resumen hablado con saltos de línea, marca y sí literal permiten un único borrador verificado",{timeout:5000}, async t=>{
  const line=await bsTrial(t);
  const {rt,db,writes}=line;
  rt.speak(spokenBS);
  await played(line);
  rt.input("¡Sí, confirmo!");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.deepEqual(writes,["Quotes"]);
  assert.equal(db.Quotes[0].Quoted_Items[0].Product_Name.id,manual.id);
  assert.equal(db.Quotes[0].Quoted_Items[0].Quantity,1);
});
test("un sí confirmado con respuesta solo de voz pasa por Zoho antes de anunciar éxito y no se duplica",{timeout:5000}, async t=>{
  const line=await bsTrial(t);
  const {rt,writes,messages}=line;
  rt.speak(spokenBS.replace("una unidad","1 unidad").replace("be ese cuatrocientos más eme ka","BS-400 + MK"));
  await played(line);
  rt.input("Sí, confirmo.");
  rt.speak("Ya está todo guardado.","REFORE8=");
  await waitFor(()=>rt.sent.at(-1).response?.instructions?.includes("queda en borrador"));
  assert.ok(!messages.some(x=>x.media?.payload==="REFORE8="));
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.deepEqual(writes,["Quotes"]);
});
test("sin petición de herramienta una respuesta imprecisa no permite registrar nada",{timeout:5000},async t=>{
  const line=await bsTrial(t);
  const {rt,messages,writes}=line;
  rt.speak(spokenBS);
  await played(line);
  rt.input("Confirmo.");
  rt.speak("¿Me lo puedes repetir?","T0s=");
  await waitFor(()=>messages.some(x=>x.media?.payload==="T0s="));
  assert.deepEqual(writes,[]);
});
test("si falla la escritura, una respuesta vocal de éxito se descarta y no se reintenta",{timeout:5000},async t=>{
  const line=await bsTrial(t);
  const {rt,crm,writes,messages}=line;
  rt.speak(spokenBS);
  await played(line);
  let attempts=0;
  crm.insert=async()=>{attempts++;throw Error("http_403")};
  rt.input("Sí, confirmo.");
  rt.speak("El pedido se ha registrado.","REFORE8=");
  await waitFor(()=>rt.sent.at(-1).response?.instructions?.includes("No puedo confirmar el registro"));
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"revision");
  assert.equal(attempts,1);
  assert.ok(!messages.some(x=>x.media?.payload==="REFORE8="));
  assert.deepEqual(writes,[]);
});
test("una corrección hablada invalida el resumen, aunque el siguiente turno sea afirmativo",{timeout:5000},async t=>{
  const line=await bsTrial(t);
  const {rt,messages,writes}=line;
  rt.speak(spokenBS);
  await played(line);
  rt.input("Sí, confirmo, pero cambia a dos unidades.");
  rt.speak("¿Revisamos la cantidad?","T0s=");
  await waitFor(()=>messages.some(x=>x.media?.payload==="T0s="));
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
  assert.deepEqual(writes,[]);
});
test("segunda lectura fallida informa de que no se registró y nunca permite guardar",{timeout:5000},async t=>{
  const {rt,writes,messages}=await bsTrial(t);
  for (const transcript of [spokenBS.replace("con tope manual","sin tope manual"),spokenBS.replace("más eme ka","")]) {
    const n=rt.sent.length;
    rt.speak(transcript,"REFORE8=");
    await waitFor(()=>rt.sent.length>n);
  }
  assert.match(rt.sent.at(-1).response.instructions,/sigue sin registrar/);
  assert.ok(!messages.some(x=>x.event==="mark"||x.event==="media"));
  rt.input("Sí, confirmo");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
  assert.deepEqual(writes,[]);
});
test("no se admite un importe entre líneas ni una frase de consentimiento omitida",{timeout:5000}, async t=>{
  const {rt,messages,writes}=await bsTrial(t);
  for(const transcript of [spokenBS.replace("\n","\nSon 500 euros.\n"),spokenBS.split("\n")[0]]) {
    const n=rt.sent.length;
    rt.speak(transcript,"REFORE8=");
    await waitFor(()=>rt.sent.length>n);
  }
  assert.ok(!messages.some(x=>x.event==="mark"||x.event==="media"));
  assert.deepEqual(writes,[]);
});
async function prepareCall(ctx){
  const line=await ctx.connect(),{rt,messages}=line;
  const session=rt.sent[0].session;
  assert.equal(session.audio.input.turn_detection.type,"server_vad");
  assert.equal(session.audio.input.format.type,"audio/pcmu");
  assert.equal(session.audio.output.voice,"marin");
  assert.equal(session.audio.output.format.type,"audio/pcmu");
  assert.match(rt.sent[1].response.instructions,/Hola, soy Laura/);
  rt.speak("Hola, soy Laura.");
  await waitFor(()=>messages.find(x=>x.event==="media"));
  rt.input("Me gustaría pedir una DS quinientos uno.");
  assert.equal((await rt.tool("buscar_producto",{nombre:"DS-501",tipo:"maquina"})).productos.length,1);
  rt.input("Estos son mis datos.");
  assert.equal((await rt.tool("identificar_cliente",who)).estado,"datos_validados");
  assert.equal((await rt.tool("preparar_borrador",{lineas:[{opcion:"P1",cantidad:2}]})).estado,"pendiente_confirmacion");
  assert.match(rt.sent.at(-1).response.instructions,/dos unidades de TRONZADORA DOBLE CABEZAL 500 DS-501/);
  rt.speak(summary);
  const mark=await waitFor(()=>messages.find(x=>x.event==="mark"));
  assert.deepEqual(ctx.writes,[]);
  return {...line,mark};
}
test("llamada local completa con Fastify, WebSocket, OAuth simulado aparte y cuenta nueva",{timeout:6000},async t=>{
  const ctx=await setup(t,env,{Accounts:[],Contacts:[]});
  const {rt,send,mark,messages}=await prepareCall(ctx);
  send(mark);
  send({event:"media",media:{payload:"AAAA"}});
  await waitFor(()=>rt.sent.some(x=>x.audio==="AAAA"));
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.deepEqual(ctx.writes,["Accounts","Contacts","Quotes"]);
  rt.speak("El presupuesto queda en borrador para revisión de Francisco. No se ha enviado.","T0s=");
  await waitFor(()=>messages.some(x=>x.media?.payload==="T0s="));
  assert.doesNotMatch(JSON.stringify(rt.sent),/1234\.56|1000000000|Unit_Price|List_Price|@example|local-only/);
  send({event:"stop"});
  await waitFor(()=>rt.readyState===3);
});
test("una interrupción invalida la marca aunque Twilio la devuelva después del clear",{timeout:5000},async t=>{
  const ctx=await setup(t);
  const {rt,send,mark}=await prepareCall(ctx);
  rt.input("Sí, confirmo");
  send(mark);
  send({event:"media",media:{payload:"AAAC"}});
  await waitFor(()=>rt.sent.some(x=>x.audio==="AAAC"));
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
  assert.deepEqual(ctx.writes,[]);
});
test("ni una negativa transcrita ni una función cancelada autorizan escrituras",{timeout:5000},async t=>{
  const ctx=await setup(t);
  const {rt,send,mark}=await prepareCall(ctx);
  send(mark);send({event:"media",media:{payload:"AAAD"}});
  await waitFor(()=>rt.sent.some(x=>x.audio==="AAAD"));
  rt.input("Sí, confirmo, pero cambia el modelo.");
  rt.response([{type:"function_call",call_id:"cancelled",name:"guardar_borrador",arguments:'{"confirmado":true}'}],null,"cancelled");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
  assert.deepEqual(ctx.writes,[]);
});
test("no se reproduce audio con importes, descuentos, éxito ficticio o sin transcripción",{timeout:6000},async t=>{
  const ctx=await setup(t);
  const {rt,messages}=await ctx.connect();
  for(const transcript of ["1234,56 €","El precio son cien euros","Te ofrezco un cinco por ciento","20%","Sale por mil",
      "Serían 7395","Vale cincuenta","Son 45","Ya está guardado","He registrado tu solicitud.","","Te lo envío."]) {
    rt.input("consulta");
    const count=rt.sent.length;
    rt.speak(transcript,"REFORE8=");
    await waitFor(()=>rt.sent.length>count);
    const recovery=rt.sent.at(-1).response;
    assert.equal(recovery.tool_choice,"none");
    const played=messages.filter(x=>x.media?.payload==="T0s=").length;
    rt.speak(recovery.instructions.includes("condiciones comerciales") ?
      "Las condiciones comerciales las revisa Francisco." :
      "¿Me lo puedes aclarar, por favor?","T0s=");
    await waitFor(()=>messages.filter(x=>x.media?.payload==="T0s=").length===played+1);
  }
  assert.ok(!messages.some(x=>x.media?.payload==="REFORE8="));
  assert.deepEqual(ctx.writes,[]);
});
test("una petición económica no vuelve a ofrecer el presupuesto y un número sin verificar no cambia de tema",{timeout:5000}, async t=>{
  const ctx=await setup(t,{...env,LAURA_CRM_DRAFTS:"false"});
  const {rt,messages}=await ctx.connect();
  for (const [phrase,commercial] of [["Cuesta 950 euros.",true],["¿Me confirmas el número 612345678?",false]]) {
    rt.input("Consulta");
    const count=rt.sent.length;
    rt.speak(phrase,"REFORE8=");
    await waitFor(()=>rt.sent.length>count);
    const recovery=rt.sent.at(-1).response.instructions;
    assert.equal(recovery.includes("condiciones comerciales"),commercial);
    assert.doesNotMatch(recovery,/solicitar un presupuesto|950|612345678/);
  }
  assert.ok(!messages.some(x=>x.event==="media"));
  assert.deepEqual(ctx.writes,[]);
});

test("solo consulta permite el aviso negativo exacto, nunca un registro fingido ni importes añadidos",()=>{
  const c=make(database(),{writable:false});
  for (const phrase of ["No se ha registrado nada.","No he guardado nada.",
    "Esta línea está en pruebas. No se ha registrado nada. Para tramitar la solicitud, contacta con el equipo comercial."]) {
    assert.ok(c.canPlay(phrase));
    for (const extra of [" He registrado el pedido."," El precio es de 100 euros."," Te lo envío."," Descuento del 3%."]) {
      assert.equal(c.canPlay(phrase+extra),false);
    }
  }
  assert.equal(c.canPlay("He guardado el pedido."),false);
  assert.equal(c.canPlay("Se ha registrado todo."),false);
});

test("un nombre incompleto se aclara antes de validar y los registros técnicos omiten datos",async()=>{
  const ctx=database(), events=[], c=make(ctx,{writable:false,log:e=>events.push(e)});
  await find(c,"BS-400");
  const out=await c.invoke("identificar_cliente",{...who,nombre:"Ana"},turn());
  assert.equal(out.estado,"revision");
  assert.match(out.frase,/nombre completo/);
  assert.doesNotMatch(JSON.stringify(out),/ANA|LOPEZ|TALLER|@|1000000/i);
  assert.equal((await c.invoke("identificar_cliente",who,turn(2))).estado,"datos_validados");
  assert.deepEqual(events,["catalogo_resultados_2","consulta_conflicto_nombre","cliente_validado"]);
  assert.equal((await confirm(c)).estado,"solo_consulta");
  assert.deepEqual(ctx.writes,[]);
});
for(const [field,change,phrase] of [
  ["empresa",{empresa:"Taller Incompleto"},/razón social/],
  ["correo",{email:"otra@example.invalid"},/deletrear el correo/],
  ["nombre",{apellidos:"López"},/apellidos/]
]) test("aclara una vez el dato dudoso de "+field+" sin elegir ni crear otra ficha",async()=>{
  const ctx=database(), c=make(ctx);
  await ready(c);
  const changed={...who,...change};
  const first=await c.invoke("identificar_cliente",changed,turn(2));
  assert.equal(first.estado,"revision");
  assert.match(first.frase,phrase);
  assert.ok(c.canPlay(first.frase));
  const second=await c.invoke("identificar_cliente",changed,turn(3));
  assert.equal(second.estado,"revision");
  assert.match(second.frase,/equipo comercial/);
  assert.ok(c.canPlay(second.frase));
  assert.notEqual((await prepare(c)).estado,"pendiente_confirmacion");
  assert.notEqual((await confirm(c)).estado,"borrador_verificado");
  assert.deepEqual(ctx.writes,[]);
});
test("en voz, las aclaraciones y el cierre en consulta no disparan el mensaje sobre condiciones comerciales",{timeout:5000}, async t=>{
  const ctx=await setup(t,{...env,LAURA_CRM_DRAFTS:"false"});
  const {rt,messages}=await ctx.connect();
  rt.input("Me gustaría pedir una junquilladora.");
  assert.equal((await rt.tool("buscar_producto",{nombre:"BS-400",tipo:"maquina"})).productos.length,2);
  rt.input("Estos son mis datos.");
  const out=await rt.tool("identificar_cliente",{...who,nombre:"Ana"});
  assert.match(rt.sent.at(-1).response.instructions,/nombre completo/);
  rt.speak(out.frase,"QUJD");
  await waitFor(()=>messages.some(x=>x.media?.payload==="QUJD"));
  rt.input("Ana María López Ruiz.");
  assert.equal((await rt.tool("identificar_cliente",who)).estado,"datos_validados");
  const count=rt.sent.length;
  rt.speak("Ya está guardado.","REFORE8=");
  await waitFor(()=>rt.sent.length>count);
  assert.match(rt.sent.at(-1).response.instructions,/No se ha registrado nada/);
  rt.speak("Esta línea está en pruebas. No se ha registrado nada. Para tramitar la solicitud, contacta con el equipo comercial.","T0s=");
  await waitFor(()=>messages.some(x=>x.media?.payload==="T0s="));
  assert.ok(!messages.some(x=>x.media?.payload==="REFORE8="));
  assert.deepEqual(ctx.writes,[]);
});

for (const [label,body] of [
  ["cantidad errónea",summary.replace("dos unidades","tres unidades")],
  ["variante errónea",summary.replace("DS quinientos uno","BS-400")],
  ["resumen omitido","¿Autorizas el borrador? Di sí, confirmo."],
  ["empresa equivocada",summary.replace("Taller Prueba","Taller Otro")]
]) test("bloquea lectura con "+label,{timeout:5000}, async t=>{
  const ctx=await setup(t);
  const {rt,messages}=await ctx.connect();
  rt.input("Quiero un presupuesto.");
  await rt.tool("buscar_producto",{nombre:"DS-501",tipo:"maquina"});
  await rt.tool("identificar_cliente",who);
  await rt.tool("preparar_borrador",{lineas:[{opcion:"P1",cantidad:2}]});
  const count=rt.sent.length;
  rt.speak(body);
  await waitFor(()=>rt.sent.length>count);
  assert.match(rt.sent.at(-1).response.instructions,/dos unidades de TRONZADORA DOBLE CABEZAL 500 DS-501/);
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"sin_confirmar");
  assert.deepEqual(ctx.writes,[]);
  assert.equal(messages.some(x=>x.event==="mark"||x.event==="media"),false);
});
test("la variante con tope manual aparece en la locución y se guarda únicamente la opción elegida",async()=>{
  const ctx=database(), c=make(ctx);
  await find(c,"BS-400");
  await c.invoke("identificar_cliente",who,turn());
  await prepare(c,[{opcion:"P2",cantidad:1}]);
  assert.match(c.summary(1),/una unidad de JUNQUILLADORA \+ TOPE MANUAL BS-400 \+ MK/);
  c.summaryPlayed(1);
  assert.equal((await confirm(c)).estado,"borrador_verificado");
  assert.equal(ctx.db.Quotes[0].Quoted_Items[0].Product_Name.id,manual.id);
});
test("contrato REST simulado de una llamada con cliente nuevo, lecturas posteriores y permisos mínimos",async()=>{
  const ctx=database({Accounts:[],Contacts:[]});
  const routeLog=[];
  const crm=makeCRM(env,async(url,params)=>{
    if(url.endsWith("/token")) return Response.json({access_token:"local_token"});
    const u=new URL(url);
    const [,root,version,m,action]=u.pathname.split("/");
    assert.equal(root,"crm");
    assert.equal(version,"v8");
    assert.equal(params.headers.Authorization,"Zoho-oauthtoken local_token");
    assert.ok(["Accounts","Contacts","Products","Quotes"].includes(m));
    routeLog.push([m,action,params.method]);
    if (params.method==="POST") {
      const body=JSON.parse(params.body);
      assert.equal(action,undefined);
      assert.deepEqual(body.trigger,[]);
      assert.deepEqual(body.skip_feature_execution,[{name:"cadences"}]);
      const id=await ctx.crm.insert(m,body.data[0]);
      return Response.json({data:[{status:"success",code:"SUCCESS",details:{id}}]},{status:201});
    }
    assert.equal(params.method,"GET");
    assert.ok(u.searchParams.get("fields"));
    const rows=action==="search"?await ctx.crm.search(m,u.searchParams.get("criteria"),u.searchParams.get("fields")):
      [await ctx.crm.get(m,action)];
    return rows.length?Response.json({data:rows}):new Response(null,{status:204});
  });
  const c=make({crm});
  await ready(c);
  assert.equal((await confirm(c)).estado,"borrador_verificado");
  assert.deepEqual(ctx.writes,["Accounts","Contacts","Quotes"]);
  assert.deepEqual(routeLog.at(-1),["Quotes",ctx.db.Quotes[0].id,"GET"]);
});

test("una lectura ya verificada exige el mismo pedido, autorización y reproducción completa",async t=>{
  const script="Para Ventytec Soluciones, una junquilladora be ese cuatrocientos con tope manual. ¿Autorizas registrar tus datos y el borrador? Di sí, confirmo.";
  const audio={script,transcript:pilotReading.replace("\n"," "),chunks:["QUJD","T0s="]};
  const line=await pilotSummary(t,audio);
  await played(line);
  assert.deepEqual(line.messages.filter(m=>m.event==="media").map(m=>m.media.payload),audio.chunks);
  line.rt.input("Sí, confirmo.");
  assert.equal((await line.rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.deepEqual(line.writes,["Quotes"]);
  for(const other of [{...audio,script:script.replace("con tope","sin tope")},
      {...audio,transcript:audio.transcript.replace("con tope","sin tope")},{...audio,transcript:audio.transcript+" Son cien euros."}]) {
    const {rt,messages,writes}=await pilotSummary(t,other);
    assert.ok(rt.sent.at(-1).response.metadata.lectura);
    assert.ok(!messages.some(m=>["mark","media"].includes(m.event)));
    assert.deepEqual(writes,[]);
  }
});
test("la prueba opcional de voz está desactivada salvo autorización para esa revisión de pruebas",()=>{
  const config={...trialEnv,RENDER_SERVICE_NAME:"ventytec-laura-pruebas",RENDER_GIT_COMMIT:"f".repeat(40)};
  assert.equal(voiceCheckEnabled(config),false);
  config.LAURA_VERIFICAR_VOZ_SHA=config.RENDER_GIT_COMMIT;
  assert.equal(voiceCheckEnabled(config),true);
  assert.equal(voiceCheckEnabled({...config,RENDER_GIT_COMMIT:"a".repeat(40)}),false);
  assert.equal(voiceCheckEnabled({...config,RENDER_SERVICE_NAME:"otra"}),false);
  assert.equal(voiceCheckEnabled({...config,LAURA_CRM_DRAFTS:"true"}),false);
});

// Prueba opcional de la voz de Laura durante la compilación. Solo la lectura
// del guion fijo usa OpenAI. El teléfono y el CRM siguen siendo simulados.
if (voiceCheckEnabled(process.env)) test("comprobar la voz de la versión autorizada",{timeout:35000},async t=>{
  const {writeFile}=await import("node:fs/promises");
  const {OPENAI_API_KEY,OPENAI_REALTIME_MODEL,RENDER_GIT_COMMIT:commit}=process.env;
  assert.ok(OPENAI_API_KEY);
  const line=await pilotSummary(t);
  const {rt}=line;
  const first=rt.sent.at(-1);
  const script=first.response.instructions.split("\n").at(-1);
  assert.match(script,/^Para Ventytec Soluciones, una junquilladora be ese cuatrocientos con tope manual\./);
  const socket=new WebSocket("wss://api.openai.com/v1/realtime?model="+encodeURIComponent(OPENAI_REALTIME_MODEL||"gpt-realtime"),
    {headers:{Authorization:"Bearer "+OPENAI_API_KEY},handshakeTimeout:8000});
  t.after(()=>socket.terminate());
  const send=message=>socket.send(JSON.stringify(message));
  const audio=await new Promise((resolve,reject)=>{
    const failed=()=>reject(Error("No se pudo verificar la locución de prueba"));
    socket.on("error",failed);
    socket.on("close",failed);
    socket.on("open",()=>send({type:"session.update",session:{type:"realtime",audio:{output:rt.sent[0].session.audio.output}}}));
    let request=first, chunks=[], id;
    socket.on("message",async raw=>{
      try {
        const e=JSON.parse(raw.toString());
        if(e.type==="error") return failed();
        if(e.type==="session.updated") send(first);
        if(e.type==="response.created"){
          if(e.response.metadata?.lectura!==request.event_id) return failed();
          id=e.response.id;
        }
        if(e.type==="response.output_audio.delta" && e.response_id===id) chunks.push(e.delta);
        if(e.type==="response.done" && id && e.response.id===id){
          const transcript=e.response.output.flatMap(o=>o.content||[]).map(p=>p.transcript).join(" ").replace(/\s+/g," ").trim();
          rt.response(e.response.output,chunks[0],e.response.status,e.response.metadata);
          await waitFor(()=>line.messages.some(m=>m.event==="mark") || rt.sent.at(-1)!==request);
          if(line.messages.some(m=>m.event==="mark") && chunks.length && transcript) return resolve({commit,script,transcript,chunks});
          if(request!==first || !rt.sent.at(-1).response?.metadata?.lectura) return failed();
          request=rt.sent.at(-1);chunks=[];id=undefined;
          send(request);
        }
      } catch { failed(); }
    });
  });
  socket.close();
  await played(line);
  rt.input("Sí, confirmo.");
  assert.equal((await rt.tool("guardar_borrador",{confirmado:true})).estado,"borrador_verificado");
  assert.deepEqual(line.writes,["Quotes"]);
  await writeFile(new URL("./.lectura.json",import.meta.url),JSON.stringify(audio),{mode:0o600});
  console.log(JSON.stringify({event:"voz_previa_verificada"}));
});


import { installAlerts } from "./avisos.js";
test("aviso: reproducción completa antes de escuchar, saludo no confirma y permite reintento",async()=>{
  const now=()=>Date.parse("2027-01-02T10:00:00Z");
  const origin="https://ventytec-laura-pruebas.onrender.com";
  const mobile="+34600000000",line="+34951000000",token="local-alert-only";
  const account="AC"+"a".repeat(32),call="CA"+"b".repeat(32),secret="b".repeat(64);
  const hash=x=>createHash("sha256").update(x).digest("hex");
  const routes=new Map(),events=[],requests=[];
  const app={log:{info:e=>events.push(e)},get:(p,h)=>routes.set(p,{handler:h}),
    post:(p,opts,h)=>routes.set(p,h?{...opts,handler:h}:{handler:opts})};
  installAlerts(app,{RENDER_SERVICE_NAME:"ventytec-laura-pruebas",OPENAI_API_KEY:"fake",
    TWILIO_AUTH_TOKEN:token,LAURA_CRM_DRAFTS:"prueba",TWILIO_ACCOUNT_SID:account,
    LAURA_AVISO_CONTROL_SHA256:hash(secret),LAURA_AVISO_MOVIL:mobile,LAURA_AVISO_DESDE:line,
    LAURA_TRIAL_ROUTE_SHA256:hash(mobile+"|"+line),LAURA_AVISO_HASTA:"2027-01-02T22:00:00Z"},origin,{
    now,request:async(url,opts)=>{
      requests.push({url,body:opts.body});
      if(url.includes("/audio/speech")) return new Response(new Uint8Array(12000),{headers:{"Content-Type":"audio/mpeg"}});
      assert.match(url,/api\.twilio\.com/);
      return new Response(JSON.stringify({sid:call}),{headers:{"Content-Type":"application/json"}});
    }
  });
  const invoke=async(path,req={})=>{
    const r=routes.get(path);assert.ok(r,path);
    let status=200,sent=false,body;
    const rep={code:n=>{status=n;return rep},header:()=>rep,type:()=>rep,send:x=>{sent=true;body=x;return rep}};
    req={headers:{authorization:"Bearer "+secret},url:path,...req};
    if(r.preHandler)await r.preHandler(req,rep);
    if(!sent){const result=await r.handler(req,rep);if(!sent)body=result;}
    return {status,body};
  };
  const base="/avisos/prueba";
  const prep=await invoke(base+"/preparar",{body:{tipo:"prueba"}});
  assert.ok(prep.body.challenge);
  assert.equal((await invoke(base+"/llamar",{body:{challenge:prep.body.challenge}})).body.stage,"solicitada");
  const xml=requests[1].body.get("Twiml");
  assert.match(xml,/<Response><Play>[^<]+<\/Play><Gather/);
  assert.doesNotMatch(xml,/<Gather[^>]*><Play>/);
  const media=xml.match(/<Play>[^<]+?(\/avisos\/voz\/[^<]+)<\/Play>/)[1];
  assert.equal((await invoke(media)).status,200);
  const callback=async(fields,valid=true)=>{
    const params=new URLSearchParams({AccountSid:account,CallSid:call,To:mobile,From:line,...fields});
    const payload=[...params.keys()].sort().map(k=>k+params.get(k)).join("");
    const path=base+"/respuesta";
    return invoke(path,{body:params.toString(),headers:{"x-twilio-signature":valid?createHmac("sha1",token).update(origin+path+payload).digest("base64"):"invalid"}});
  };
  assert.equal((await callback({SpeechResult:"recibido"},false)).status,403);
  const first=await callback({SpeechResult:"Hola"});
  assert.match(first.body,/<Response><Play>[^<]+<\/Play><Gather/);
  let state=(await invoke(base+"/estado")).body;
  assert.equal(state.ack,false);
  assert.equal(state.played,true);
  const second=await callback({SpeechResult:"Sí, recibido."});
  assert.match(second.body,/aviso confirmado/);
  state=(await invoke(base+"/estado")).body;
  assert.equal(state.ack,true);
  assert.equal(requests.length,2);
  assert.ok(events.find(e=>e.event==="aviso_confirmado"));
});
test("aviso: silencio y respuesta no válida nunca se confirman",async()=>{
  const now=()=>Date.parse("2027-01-02T10:00:00Z"), origin="https://ventytec-laura-pruebas.onrender.com";
  const mobile="+34600000000",line="+34951000000",token="local-alert-only",account="AC"+"a".repeat(32),call="CA"+"b".repeat(32),secret="c".repeat(64);
  const hash=x=>createHash("sha256").update(x).digest("hex");
  const routes=new Map();
  installAlerts({log:{info:()=>{}},get:(p,h)=>routes.set(p,h),post:(p,o,h)=>routes.set(p,h||o)},
    {RENDER_SERVICE_NAME:"ventytec-laura-pruebas",OPENAI_API_KEY:"fake",TWILIO_AUTH_TOKEN:token,LAURA_CRM_DRAFTS:"prueba",
    TWILIO_ACCOUNT_SID:account,LAURA_AVISO_CONTROL_SHA256:hash(secret),LAURA_AVISO_MOVIL:mobile,LAURA_AVISO_DESDE:line,
    LAURA_TRIAL_ROUTE_SHA256:hash(mobile+"|"+line),LAURA_AVISO_HASTA:"2027-01-02T22:00:00Z"},origin,{
      now,request:async url=>url.includes("/audio/speech")?new Response(new Uint8Array(12000),{headers:{"Content-Type":"audio/mpeg"}}):new Response(JSON.stringify({sid:call}))});
  const base="/avisos/prueba";
  const invoke=async(path,req)=>{let result;const rep={code:()=>rep,type:()=>rep,header:()=>rep,send:x=>{result=x;return rep}};
    const returned=await routes.get(path)({url:path,headers:{},...req},rep);return result??returned;};
  const prep=await invoke(base+"/preparar",{body:{tipo:"prueba"}});
  await invoke(base+"/llamar",{body:{challenge:prep.challenge}});
  const callback=async(fields)=>{const path=base+"/respuesta";
    const p=new URLSearchParams({AccountSid:account,CallSid:call,To:mobile,From:line,...fields});
    const signature=createHmac("sha1",token).update(origin+path+[...p.keys()].sort().map(k=>k+p.get(k)).join("")).digest("base64");
    return invoke(path,{body:p.toString(),headers:{"x-twilio-signature":signature}});};
  assert.match(await callback({}),/<Play>[^<]+<\/Play><Gather/);
  assert.match(await callback({Digits:"2"}),/No he podido confirmar/);
  assert.equal((await invoke(base+"/estado",{})).ack,false);
});
