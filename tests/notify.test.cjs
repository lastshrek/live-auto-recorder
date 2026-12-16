const {test}=require('node:test');
const assert=require('node:assert/strict');
const {notify,APPLE_SCRIPT,WIN_TOAST_SCRIPT}=require('../src/util/notify');

function fakeNotification(){
  const shown=[];
  class N{constructor(o){shown.push(o);}show(){shown[shown.length-1].shown=true;}}
  N.isSupported=()=>true;
  return {N,shown};
}

test('macOS passes user text as argv, never interpolated into AppleScript',()=>{
  let args;
  const spawn=(cmd,argv)=>{args={cmd,argv};return {once(){}};};
  const {N,shown}=fakeNotification();
  notify('主播"标题"\n换行',"正文'引号",{platform:'darwin',spawn,Notification:N});
  assert.equal(args.cmd,'osascript');
  assert.deepEqual(args.argv.slice(0,2),['-e',APPLE_SCRIPT]);
  assert.equal(args.argv[2],'主播"标题"\n换行');
  assert.equal(args.argv[3],"正文'引号");
  assert.equal(shown.length,0,'osascript 成功路径不应再弹 Electron 通知');
});

test('macOS falls back to Electron notification when osascript is unavailable',()=>{
  const {N,shown}=fakeNotification();
  notify('t','b',{platform:'darwin',spawn:()=>{throw Error('ENOENT');},Notification:N});
  assert.equal(shown.length,1);
  assert.equal(shown[0].title,'t');
  assert.equal(shown[0].body,'b');
});

test('macOS falls back when the osascript child emits an error',()=>{
  const {N,shown}=fakeNotification();
  const spawn=()=>({once:(ev,cb)=>{if(ev==='error')cb();}});
  notify('t','b',{platform:'darwin',spawn,Notification:N});
  assert.equal(shown.length,1);
  assert.equal(shown[0].shown,true);
});

test('Windows passes title and body via env and uses UTF-16LE EncodedCommand',()=>{
  let call;
  const spawn=(cmd,argv,opts)=>{call={cmd,argv,opts};return {once(){}};};
  const {N,shown}=fakeNotification();
  const ok=notify('主播<开播>&"测试"','内容\n换行',{platform:'win32',spawn,Notification:N,env:{SYSTEMROOT:'C:\\Windows'}});
  assert.equal(ok,true);
  assert.equal(call.cmd,'powershell.exe');
  assert.equal(call.argv[call.argv.length-2],'-EncodedCommand');
  assert.equal(Buffer.from(call.argv[call.argv.length-1],'base64').toString('utf16le'),WIN_TOAST_SCRIPT);
  assert.equal(call.opts.env.LR_TOAST_TITLE,'主播<开播>&"测试"');
  assert.equal(call.opts.env.LR_TOAST_BODY,'内容\n换行');
  assert.equal(shown.length,0,'PowerShell Toast 成功路径不应再弹 Electron 通知');
});

test('Windows falls back once to Electron notification when PowerShell fails or exits non-zero',()=>{
  const {N,shown}=fakeNotification();
  const spawn=()=>({once:(ev,cb)=>{if(ev==='error'||ev==='exit')cb(1);}});
  notify('t','b',{platform:'win32',spawn,Notification:N});
  assert.equal(shown.length,1);
  assert.equal(shown[0].shown,true);
});

test('Windows falls back when spawning powershell.exe throws synchronously',()=>{
  const {N,shown}=fakeNotification();
  const ok=notify('t','b',{platform:'win32',spawn:()=>{throw Error('ENOENT');},Notification:N});
  assert.equal(ok,false);
  assert.equal(shown.length,1);
  assert.equal(shown[0].body,'b');
});

test('other platforms keep using Electron notification directly',()=>{
  const {N,shown}=fakeNotification();
  notify('t','b',{platform:'linux',spawn:()=>{throw Error('should not spawn');},Notification:N});
  assert.equal(shown.length,1);
  assert.equal(shown[0].body,'b');
});
