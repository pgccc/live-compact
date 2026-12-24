// Consume a complete response before dispatch. Never yield a partial tool
// call, a model error, or multiple actions for a single inference.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {meter} from "./dsh-strategy-ab.mjs";

export async function readResponse(stream,model,onFrame){
  const decoder=new TextDecoder();
  let pending="";
  for await(const chunk of stream){
    pending+=decoder.decode(chunk,{stream:true});
    if(pending.length>4*1024*1024)throw Error("SSE frame too large");
    let i;
    while((i=pending.indexOf("\n"))>=0){
      const line=pending.slice(0,i).trimEnd();
      pending=pending.slice(i+1);
      if(!line.startsWith("data:"))continue;
      const value=line.slice(5).trim();
      if(!value||value==="[DONE]")continue;
      const event=JSON.parse(value);
      onFrame?.(event.type,line);
      if(event.type==="error"||event.type==="response.failed"||event.type==="response.incomplete")throw Error("inference failed");
      if(event.type!=="response.completed")continue;
      const data=event.response;
      assert.equal(data.model===model,true,"model mismatch");
      assert.equal(data.status,"completed");
      const tools=data.output.filter(x=>x.type==="function_call");
      assert.ok(tools.length<=1);
      const answer=data.output.find(x=>x.type==="message")?.content?.find(c=>c.type==="output_text")?.text?.trim()??"";
      return {fn:tools[0],answer,usage:meter(data.usage)};
    }
  }
  throw Error("unfinished stream");
}

// Faults are injected on an isolated local TCP hop. Drain the real first
// stream for billing, even when the downstream client has disconnected.
export async function transportProbe(base,model,payload,mode){
  assert.ok(["reset","stream"].includes(mode));
  assert.equal(payload.tool_choice,"auto");
  const body=JSON.stringify({...payload,stream:true});
  const post=url=>fetch(url,{method:"POST",redirect:"error",signal:AbortSignal.timeout(180000),
    headers:{"Content-Type":"application/json"},body});
  let dropped=false,received=false,discarded,drain;
  const bridge=createServer((req,res)=>{
    drain=(async()=>{
      let request="";
      for await(const chunk of req)request+=chunk;
      assert.ok(request===body);
      if(mode==="reset"){
        dropped=true;
        return res.destroy();
      }
      const upstream=await post(base+"/v1/responses");
      assert.ok(upstream.ok);
      res.writeHead(200,{"content-type":"text/event-stream"});
      // Forward an actual non-terminal SSE frame, then tear down the
      // connection. Even if the whole answer arrived in one packet, keep
      // the terminal frame off the interrupted socket.
      const response=await readResponse(upstream.body,model,(type,line)=>{
        if(dropped||type==="response.completed")return;
        dropped=true;
        res.write(line+"\n\n",()=>setTimeout(()=>res.destroy(),30));
      });
      discarded=response.usage;
      if(!dropped)res.end();
    })();
    drain.catch(()=>res.destroy());
  });
  bridge.listen(0,"127.0.0.1");
  await once(bridge,"listening");
  try{
    let disconnected=false;
    try{
      const r=await post("http://127.0.0.1:"+bridge.address().port);
      await readResponse(r.body,model,()=>{received=true;});
    }catch(e){
      if(e.cause?.code!=="UND_ERR_SOCKET"&&e.cause?.code!=="ECONNRESET"&&e.message!=="unfinished stream")throw e;
      disconnected=true;
    }
    await drain;
    assert.ok(disconnected&&dropped&&received===(mode==="stream"));
    const r=await post(base+"/v1/responses");
    assert.ok(r.ok);
    const result=await readResponse(r.body,model);
    return {...result,transport:{mode,received,discarded,retried:true}};
  }finally{bridge.close();}
}
