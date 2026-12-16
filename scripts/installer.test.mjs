// Test the actual release artifact. The only commands on PATH are our temporary
// service manager stubs. No host launch agent, unit, or client config is used.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const artifact = resolve("dist/live-compact.mjs");
const installed = ".live-compact/live-compact.mjs";
const platform = process.platform;
const supported = ["darwin","linux"].includes(platform);

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "lc install "));
  const bin = join(home,"bin");
  const config = join(home,".codex","config.toml");
  const pidFile = join(home,"child.pid");
  const file = join(home,"download.mjs");
  const dest = join(home,installed);
  const unit = join(home, platform === "darwin" ? "Library/LaunchAgents/com.live-compact.proxy.plist"
    : ".config/systemd/user/live-compact.service");
  mkdirSync(bin);
  mkdirSync(join(home,".codex"));
  copyFileSync(artifact,file);
  const stub = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.HOME;
const pidFile = path.join(home,'child.pid');
const action = process.argv[2] === '--user' ? process.argv[3] : process.argv[2];
if (['print','is-active','is-enabled'].includes(action)) process.exit(fs.existsSync(pidFile)?0:1);
if (['bootout','unload','disable','stop','restart'].includes(action) && fs.existsSync(pidFile)) {
  process.kill(Number(fs.readFileSync(pidFile,'utf8')), 'SIGTERM');
  fs.unlinkSync(pidFile);
}
if (['bootstrap','load','restart'].includes(action)) {
  if (process.env.SIMULATE_FAILURE) process.exit(1);
  const dir = path.join(home,'.live-compact');
  const child = require('node:child_process').spawn(process.execPath,
    [path.join(dir,'live-compact.mjs'),'start','--config',path.join(dir,'proxy.json')],
    {detached:true, stdio:'ignore'});
  fs.writeFileSync(pidFile,String(child.pid));
  child.unref();
}
`;
  for (const cmd of ["launchctl","systemctl"]) writeFileSync(join(bin,cmd),stub,{mode:0o700});
  t.after(()=>{
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile,"utf8")),"SIGTERM"); } catch {}
    }
    rmSync(home,{recursive:true,force:true});
  });
  const env = { HOME:home, USERPROFILE:home, PATH:bin };
  const run = async (entry,args=[],extra={}) => (await exec(process.execPath,[entry,...args],
    {env:{...env,...extra},timeout:20000})).stdout;
  return {home,env,config,file,dest,unit,run};
}

it("bundled CLI reports the npm version and starts exactly one MCP server",()=>{
  const version = JSON.parse(readFileSync("package.json","utf8")).version;
  assert.equal(execFileSync(process.execPath,[artifact,"--version"],{encoding:"utf8"}).trim(),version);
  const result=execFileSync(process.execPath,[artifact,"mcp"],{
    input:'{"jsonrpc":"2.0","method":"initialize","id":1}\n',encoding:"utf8",timeout:5000,
  });
  assert.equal(JSON.parse(result).result.serverInfo.version,version);
});

it("installs from one file, routes a real request, survives reinstall and restores the original", {skip:!supported}, async t=>{
  const {home,config,file,dest,unit,run}=fixture(t);
  const gateway=createServer((req,res)=>{
    res.setHeader("Content-Type","application/json");
    req.resume();
    res.end(JSON.stringify({path:req.url}));
  });
  await new Promise(resolve=>gateway.listen(0,"127.0.0.1",resolve));
  t.after(()=>{gateway.closeAllConnections();gateway.close();});
  const port=gateway.address().port;
  const original=`# existing RTK settings\nmodel = "keep-me"\nopenai_base_url = "http://127.0.0.1:${port}/backend-api/codex"\n[model_providers.magpie]\nbase_url = "http://127.0.0.1:${port}/v1"\n`;
  writeFileSync(config,original);
  assert.match(await run(file,["--dry-run"]),/dry-run/);
  assert.equal(existsSync(join(home,".live-compact")),false);
  assert.equal(existsSync(unit),false);
  assert.equal(readFileSync(config,"utf8"),original);
  // Simulate a busy preferred port without binding any fixed port on the host.
  mkdirSync(join(home,".live-compact"));
  writeFileSync(join(home,".live-compact/proxy.json"),JSON.stringify({version:1,port}));
  assert.match(await run(file),/安装完成/);
  const changed=readFileSync(config,"utf8");
  assert.ok(changed.includes(dest) && !changed.includes(file));
  assert.ok(changed.includes('model = "keep-me"'));
  assert.ok(readFileSync(unit,"utf8").includes(dest));
  const settings=JSON.parse(readFileSync(join(home,".live-compact/proxy.json"),"utf8"));
  assert.notEqual(settings.port,port);
  const response=await fetch("http://127.0.0.1:"+settings.port+"/backend-api/codex/responses",{
    method:"POST",headers:{"content-type":"application/json"},body:'{"model":"example","input":[]}',
  });
  assert.equal((await response.json()).path,"/backend-api/codex/responses");
  await run(file);
  assert.equal(readFileSync(config,"utf8"),changed);
  unlinkSync(file);
  assert.equal(JSON.parse(await run(dest,["status","--json"])).healthy,true);
  await run(dest,["uninstall"]);
  assert.equal(readFileSync(config,"utf8"),original);
  assert.equal(existsSync(unit),false);
  assert.equal(existsSync(dest),false);
  assert.equal(existsSync(join(home,".claude")),false);
  assert.equal(existsSync(join(home,".gemini")),false);
});

it("rolls back an unsuccessful service start, and ignores unrelated files", {skip:!supported},async t=>{
  const {home,config,file,dest,unit,run}=fixture(t);
  const original='model = "keep-me"\n';
  writeFileSync(config,original);
  await assert.rejects(run(file,[],{SIMULATE_FAILURE:"yes"}));
  assert.equal(readFileSync(config,"utf8"),original);
  assert.equal(existsSync(unit),false);
  assert.equal(existsSync(dest),false);
  assert.equal(existsSync(join(home,".live-compact/proxy.json")),false);
  writeFileSync(dest,"unmanaged");
  await assert.rejects(run(file),/未覆盖/);
  assert.equal(readFileSync(dest,"utf8"),"unmanaged");
});
