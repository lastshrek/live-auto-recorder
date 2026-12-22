const {evaluateNow,attachEvaluation}=require('./page-eval');
const log=require('../util/log');

// 隐藏采集页只负责"拿签名/Cookie 上下文 + 页内 fetch"，不需要任何媒体播放。
// 抖音首页/个人主页里自动预览的 MP4/VOD、动图、字体会把 Chromium 的
// GPU 进程拉到 ~50% CPU，并触发 Video Wake Lock / Playing audio 断言，
// 导致后台一直解码、系统无法自动息屏。
// 注意：不能用 CDP Network.setBlockedURLs 的通配符（如 *vod*）整串匹配，
// 否则随机 msToken/a_bogus 里一旦撞中 "vod" 三个字母就会把 enter API 全部误杀。
// 改由 session.webRequest 按 webContentsId 隔离，仅检查 protocol/resourceType/hostname/pathname。
const MEDIA_EXT_RE=/\.(?:flv|m3u8|m4s|mp4|webm|gif|webp|avif|woff2?|ttf|otf)(?:$|~)/i;
const _guardedSessions=new WeakMap();

function shouldBlockBackgroundRequest(rawUrl,resourceType=''){
  if(resourceType==='mainFrame'||resourceType==='subFrame'||resourceType==='script'||resourceType==='stylesheet')return false;
  let u;
  try{u=new URL(rawUrl);}catch{return false;}
  if(u.protocol!=='http:'&&u.protocol!=='https:')return false;
  if(resourceType==='media'||resourceType==='font')return true;
  const host=u.hostname.toLowerCase();
  const pathname=u.pathname.toLowerCase();
  // 绝不拦截抖音业务 API（哪怕 query 里的 msToken/a_bogus 含有 vod/.mp4 等字符）
  if(pathname.startsWith('/webcast/')||pathname.startsWith('/aweme/'))return false;
  if(host.startsWith('pull-')||host.includes('douyinvod'))return true;
  return MEDIA_EXT_RE.test(pathname);
}

function attachSessionBlocker(wc){
  const wr=wc?.session?.webRequest;
  if(!wr||typeof wr.onBeforeRequest!=='function'||typeof wc.id!=='number')return ()=>{};
  let ids=_guardedSessions.get(wc.session);
  if(!ids){
    ids=new Set();
    _guardedSessions.set(wc.session,ids);
    wr.onBeforeRequest((details,callback)=>{
      if(!ids.has(details.webContentsId))return callback({});
      return callback({cancel:shouldBlockBackgroundRequest(details.url,details.resourceType)});
    });
  }
  ids.add(wc.id);
  return ()=>ids.delete(wc.id);
}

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
  const releaseBlocker=attachSessionBlocker(wc);
  if(!wc.getURL()){let timer;try{await Promise.race([win.loadURL('about:blank'),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('后台空白页初始化超时')),5000))]);}catch(error){log.warn('[background]',error.message);}finally{clearTimeout(timer);}}
  wc.setAudioMuted(true);let installing=false,closed=false,injected=false;
  const command=async(method,params)=>{let timer;try{return await Promise.race([wc.debugger.sendCommand(method,params),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('后台限制安装超时')),3000))]);}finally{clearTimeout(timer);}};
  const apply=async()=>{if(closed||installing||win.isDestroyed())return;installing=true;
    try{
      attachEvaluation(wc);
      if(!injected){await command('Page.addScriptToEvaluateOnNewDocument',{source:NO_VIDEO_SCRIPT});injected=true;}
      // 节流由各页面自行在首屏渲染完成后开启（主页监控已有 8s 后开启逻辑），
      // 这里不提前开，避免打断 SPA 首屏渲染和开播入口链接的生成。
      if(wc.getURL()&&wc.getURL()!=='about:blank')await evaluateNow(wc,NO_VIDEO_SCRIPT,5000);
    }
    catch(error){if(!closed&&!win.isDestroyed())log.warn('[background] 媒体限制暂未安装:',error.message);}finally{installing=false;}};
  wc.on('did-finish-load',apply);wc.on('media-started-playing',()=>{if(!closed)evaluateNow(wc,NO_VIDEO_SCRIPT,5000).catch(()=>{});});
  wc.debugger.on?.('detach',()=>{injected=false;if(!closed){const timer=setTimeout(apply,500);timer.unref?.();}});
  win.once('closed',()=>{closed=true;releaseBlocker();});return apply();
}
module.exports={guardBackgroundPage,shouldBlockBackgroundRequest,attachSessionBlocker,NO_VIDEO_SCRIPT};
