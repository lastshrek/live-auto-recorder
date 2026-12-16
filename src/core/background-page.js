const {evaluateNow,attachEvaluation}=require('./page-eval');
const log=require('../util/log');

// 隐藏采集页只负责"拿签名/Cookie 上下文 + 页内 fetch"，不需要任何媒体播放。
// 抖音首页/个人主页里自动预览的 MP4/VOD、动图、字体会把 Chromium 的
// GPU 进程拉到 ~50% CPU，并触发 Video Wake Lock / Playing audio 断言，
// 导致后台一直解码、系统无法自动息屏。
// 只拦静态资源与直播拉流：绝对不能拦 script / xhr / fetch / document，
// 否则会破坏签名脚本、enter API 和 DOM 扫描。
const BLOCKED_URLS=[
  '*://pull-*/*',
  '*.flv*','*.m3u8*','*.m4s*',
  '*.mp4*','*.webm*','*douyinvod*','*vod*',
  '*.gif*','*.webp*','*.avif*',
  '*.woff*','*.woff2*','*.ttf*','*.otf*',
];

const NO_VIDEO_SCRIPT=`(()=>{
  if(window.__lrNoVideo)return;
  window.__lrNoVideo=true;
  const stop=el=>{try{el.pause();el.removeAttribute('src');el.srcObject=null;el.load();}catch(e){}};
  HTMLMediaElement.prototype.play=function(){stop(this);return Promise.resolve();};
  document.addEventListener('play',e=>{if(e.target instanceof HTMLMediaElement)stop(e.target);},true);
  document.querySelectorAll('video,audio').forEach(stop);
  // 拦截 MSE / AudioContext / 屏幕唤醒锁：即便页面漏过资源拦截，也不会起解码管线。
  try{Object.defineProperty(window,'MediaSource',{value:undefined,configurable:true});Object.defineProperty(window,'SourceBuffer',{value:undefined,configurable:true});}catch(e){}
  try{Object.defineProperty(window,'AudioContext',{value:undefined,configurable:true});Object.defineProperty(window,'webkitAudioContext',{value:undefined,configurable:true});}catch(e){}
  try{if(navigator.wakeLock&&navigator.wakeLock.request)navigator.wakeLock.request=()=>Promise.reject(new Error('disabled by live recorder'));}catch(e){}
  // 隐藏页不需要动画/过渡；rAF 降到 1Hz 但保证回调一定会触发（避免页面 await 挂死）。
  const noAnim=()=>{try{const s=document.createElement('style');s.textContent='*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important;}';(document.head||document.documentElement).appendChild(s);}catch(e){}};
  noAnim();document.addEventListener('DOMContentLoaded',noAnim,{once:true});
  try{window.requestAnimationFrame=cb=>setTimeout(()=>cb(Date.now()),1000);}catch(e){}
})()`;

async function guardBackgroundPage(win){
  const wc=win.webContents;if(!wc?.on||!wc.debugger)return;
  if(!wc.getURL()){let timer;try{await Promise.race([win.loadURL('about:blank'),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('后台空白页初始化超时')),5000))]);}catch(error){log.warn('[background]',error.message);}finally{clearTimeout(timer);}}
  wc.setAudioMuted(true);let installing=false,closed=false,injected=false;
  const command=async(method,params)=>{let timer;try{return await Promise.race([wc.debugger.sendCommand(method,params),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('后台限制安装超时')),3000))]);}finally{clearTimeout(timer);}};
  const apply=async()=>{if(closed||installing||win.isDestroyed())return;installing=true;
    try{
      attachEvaluation(wc);
      if(!injected){await command('Page.addScriptToEvaluateOnNewDocument',{source:NO_VIDEO_SCRIPT});injected=true;}
      await command('Network.enable');
      await command('Network.setBlockedURLs',{urls:BLOCKED_URLS});
      // 节流由各页面自行在首屏渲染完成后开启（主页监控已有 8s 后开启逻辑），
      // 这里不提前开，避免打断 SPA 首屏渲染和开播入口链接的生成。
      if(wc.getURL()&&wc.getURL()!=='about:blank')await evaluateNow(wc,NO_VIDEO_SCRIPT,5000);
    }
    catch(error){if(!closed&&!win.isDestroyed())log.warn('[background] 媒体限制暂未安装:',error.message);}finally{installing=false;}};
  wc.on('did-finish-load',apply);wc.on('media-started-playing',()=>{if(!closed)evaluateNow(wc,NO_VIDEO_SCRIPT,5000).catch(()=>{});});
  wc.debugger.on?.('detach',()=>{injected=false;if(!closed){const timer=setTimeout(apply,500);timer.unref?.();}});
  win.once('closed',()=>{closed=true;});return apply();
}
module.exports={guardBackgroundPage,BLOCKED_URLS,NO_VIDEO_SCRIPT};
