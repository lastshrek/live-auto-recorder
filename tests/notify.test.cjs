const {test}=require('node:test');
const assert=require('node:assert/strict');
const {notify,APPLE_SCRIPT}=require('../src/util/notify');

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

test('non-macOS platforms keep using Electron notification',()=>{
  const {N,shown}=fakeNotification();
  notify('t','b',{platform:'win32',spawn:()=>{throw Error('should not spawn');},Notification:N});
  assert.equal(shown.length,1);
  assert.equal(shown[0].body,'b');
});
