// 渲染进程: 仪表盘逻辑(纯原生JS, 无框架)
// 稳定性原则: 所有事件回调/渲染函数经 safe() 包裹 — 单点异常不拖垮整个界面
const $ = (id) => document.getElementById(id);
let state = null;

// ---- 防崩工具 ----
function uiFail(tag, e) {
  console.error('[ui]', tag || '', e && e.message);
  toast('界面处理出错[' + (tag || '?') + ']: ' + (e && e.message));
}
function safe(fn, tag) {
  return (...args) => {
    try {
      const r = fn(...args);
      if (r && typeof r.catch === 'function') r.catch((e) => uiFail(tag, e));
      return r;
    } catch (e) {
      uiFail(tag, e);
    }
  };
}
function toast(text) {
  try {
    const m = $('actionStatus');
    m.textContent = text;
    m.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { m.hidden = true; }, 10000);
  } catch {}
}
function checked(result) {
  if (!result || result.ok !== true) throw new Error(result?.error || '操作未完成，请查看日志后重试');
  return result;
}
const pendingActions = new Map();
async function buttonAction(button, key, operation, working = '处理中…', success = '') {
  if (pendingActions.has(key)) { toast('该操作仍在处理中，请稍候'); return; }
  const label = button.textContent;
  pendingActions.set(key, true);
  button.dataset.busy = 'true'; button.disabled = true; button.textContent = working;
  const slow = setTimeout(() => toast('操作仍在进行，请稍候；无需重复点击。'), 15000);
  try {
    const result = checked(await operation());
    if (success) toast(typeof success === 'function' ? success(result) : success);
    return result;
  } finally {
    clearTimeout(slow); pendingActions.delete(key);
    delete button.dataset.busy; button.disabled = false; button.textContent = label;
  }
}
// 保留行和按钮本身，只更新内容。鼠标按下到松开、键盘焦点和等待状态不会被刷新丢弃。
function reconcile(parent, incoming) {
  const old = [...parent.childNodes];
  const keyed = new Map(old.filter(n => n.dataset?.key).map(n => [n.dataset.key, n]));
  const kept = new Set();
  [...incoming.childNodes].forEach((fresh, index) => {
    let current = fresh.dataset?.key ? keyed.get(fresh.dataset.key) : old[index];
    if (!current || kept.has(current) || current.nodeName !== fresh.nodeName ||
        (current.dataset?.key || '') !== (fresh.dataset?.key || '')) current = fresh;
    if (current !== fresh) {
      if (current.nodeType === Node.TEXT_NODE) {
        if (current.textContent !== fresh.textContent) current.textContent = fresh.textContent;
      } else if (!current.dataset.busy) {
        for (const attr of [...current.attributes]) if (!fresh.hasAttribute(attr.name)) current.removeAttribute(attr.name);
        for (const attr of [...fresh.attributes]) if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
        current.onclick = fresh.onclick;
        reconcile(current, fresh);
      }
    }
    kept.add(current);
    if (parent.childNodes[index] !== current) parent.insertBefore(current, parent.childNodes[index] || null);
  });
  for (const node of old) if (!kept.has(node) && node.parentNode === parent) node.remove();
}
window.addEventListener('error', (e) => {
  console.error('[ui:global]', e.message);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[ui:unhandled]', (e.reason && e.reason.message) || String(e.reason));
});

function fmtBytes(b) {
  if (!b) return '-';
  if (b > 1024 ** 3) return (b / 1024 ** 3).toFixed(2) + ' GB';
  if (b > 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + ' MB';
  return (b / 1024).toFixed(0) + ' KB';
}
function fmtDur(ms) {
  if (!ms) return '-';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
}

// 每秒一次的状态刷新不该整表重建。结构(谁在录、什么状态、有哪些按钮)没变时
// 只更新时长/大小/磁盘这三个数字, 其余节点原样留着 —— 省掉每秒几百个节点的
// 创建与属性比对, 也不会把滚动位置、悬停和选中状态每秒冲掉一次。
let lastTableSig = '';
let lastHistorySig = '';

function tableSig(s) {
  const tasks = (s.tasks || []).map((t) => [
    t.rid, t.secWatch, t.name, t.dispName, t.titleFilter, t.hours, t.state, t.live,
    t.paused, t.monitorPaused, t.manualStopped, t.error, t.notice, t.pollFails, t.title,
    t.parts,
  ]);
  // 搜索词/筛选值也算结构的一部分: 变了必须重算哪些行可见
  return JSON.stringify([tasks, s.writing, $('listSearch').value, $('listStatus').value]);
}

function historySig(s) {
  return JSON.stringify((s.history || []).map((h) => [
    h.at, h.rid, h.nickname, h.title, h.secs, (h.files || []).length, h.missing, h.status, h.error,
    h.transcribeStatus?.status, h.transcribeStatus?.label, h.transcribeStatus?.percent,
    h.summaryStatus?.status, h.uploadStatus?.status,
  ]));
}

// 只改会变的数字: 时长、大小、磁盘剩余
function tickNumbers() {
  if (!state || !state.tasks) return;
  const di = $('diskInfo');
  if (di) {
    di.textContent = state.diskFreeGB === null || state.diskFreeGB === undefined
      ? '磁盘剩余 —'
      : `磁盘剩余 ${state.diskFreeGB} GB`;
  }
  const tb = $('tbody');
  if (!tb) return;
  const rows = new Map();
  for (const tr of tb.children) if (tr.dataset && tr.dataset.key) rows.set(tr.dataset.key, tr);
  for (const t of state.tasks) {
    const tr = rows.get(String(t.rid));
    if (!tr) continue;
    const dur = tr.querySelector('.tick-dur');
    if (dur) dur.textContent = t.state === 'recording' ? fmtDur(Date.now() - t.startedAt) : '-';
    const size = tr.querySelector('.tick-size');
    if (size) size.textContent = t.state === 'recording' ? fmtBytes(t.bytes) : '-';
  }
}

function renderSmart() {
  if (!state || !state.tasks) return;
  const sig = tableSig(state);
  if (sig === lastTableSig) { tickNumbers(); return; }
  lastTableSig = sig;
  render();
}

function renderHistorySmart() {
  const sig = historySig(state || {});
  if (sig === lastHistorySig) return;
  lastHistorySig = sig;
  renderHistory();
}

// ---- 列表筛选(搜索 + 状态) ----
function rowMatches(t) {
  const query = ($('listSearch').value || '').trim().toLocaleLowerCase();
  const status = $('listStatus').value;
  const hit = !query || [t.dispName, t.name, t.rid, t.title].some((v) => String(v || '').toLocaleLowerCase().includes(query));
  if (!hit) return false;
  if (status === 'recording') return t.state === 'recording';
  if (status === 'profile') return !!t.secWatch;
  if (status === 'warning') return !!(t.error || t.pollFails > 5);
  if (status === 'offline') return !t.secWatch && !t.live && t.state === 'idle';
  return true;
}
function applyListFilter(body) {
  const total = state.tasks.length;
  const rec = state.tasks.filter((t) => t.state === 'recording').length;
  let visible = 0;
  for (const t of state.tasks) {
    const row = body.querySelector(`tr[data-key="${CSS.escape(String(t.rid))}"]`);
    if (!row) continue;
    const ok = rowMatches(t);
    row.hidden = !ok;
    if (ok) visible++;
  }
  $('listTotals').textContent = total
    ? `${total} 位主播 · ${rec} 位录制中` + (visible !== total ? ` · 显示 ${visible}` : '')
    : '';
  let empty = body.querySelector('tr[data-key="no-matches"]');
  if (total && !visible) {
    if (!empty) {
      empty = document.createElement('tr');
      empty.dataset.key = 'no-matches';
      const td = document.createElement('td');
      td.className = 'sub';
      td.colSpan = 7;
      td.textContent = '没有匹配的主播，请调整搜索词或筛选条件。';
      empty.appendChild(td);
    }
    body.appendChild(empty);
  } else if (empty) empty.remove();
}
function initListFilter() {
  $('listSearch').oninput = safe(renderSmart, 'list-search');
  $('listStatus').onchange = safe(renderSmart, 'list-filter');
}

// ---- 主表渲染 ----
function render() {
  if (!state || !state.tasks) return;
  // 录制开始/结束会改变"能否改保存位置"，每次状态刷新都同步一次锁。
  // 否则抽屉开着时录到一半，控件还停在解锁状态，点了才被后端拒。
  try { applyDirLock(); } catch {}
  // diskFreeGB 为 null 表示查询失败（不是 0），不要渲染成 "null GB"
  $('diskInfo').textContent = state.diskFreeGB === null || state.diskFreeGB === undefined
    ? '磁盘剩余 —'
    : `磁盘剩余 ${state.diskFreeGB} GB`;

  const tb = document.createElement('tbody');
  $('empty').hidden = state.tasks.length > 0;
  for (const t of state.tasks) {
    const tr = document.createElement('tr');
    tr.dataset.key = String(t.rid);
    // 行状态类: 录制中红条、在播蓝条, 配合 CSS 让"谁在录"一眼可见
    if (t.state === 'recording') tr.classList.add('row-rec');
    else if (t.live) tr.classList.add('row-live');

    const tdName = document.createElement('td');
    // 全部 textContent 构建: 主播昵称/备注是远端可控字符串, innerHTML 拼接可注入标签
    const displayName = t.dispName || (t.secWatch ? '待开播后识别' : '识别中…');
    const nameMain = document.createElement('div');
    nameMain.className = 'display-name';
    nameMain.textContent = displayName;
    tdName.appendChild(nameMain);
    const subs = [];
    if (t.name && t.name !== displayName) subs.push('备注:' + t.name);
    if (t.titleFilter) subs.push('过滤:' + t.titleFilter);
    if (t.hours) subs.push('时段:' + t.hours);
    for (const s of subs) {
      const d = document.createElement('div');
      d.className = 'sub';
      d.textContent = s;
      tdName.appendChild(d);
    }

    const tdRid = document.createElement('td');
    tdRid.className = 'sub';
    tdRid.textContent = t.secWatch ? '主页监控' : t.rid;

    const tdState = document.createElement('td');
    let badge;
    if (t.monitorPaused) {
      badge = '<span class="badge paused">监控已暂停</span>';
    } else if (t.secWatch) {
      badge = '<span class="badge off">👤 主页监控中</span><div class="sub">首次识别房间后自动转秒级</div>';
    } else if (t.state === 'stopping') {
      badge = '<span class="badge">正在封存</span>';
    } else if (t.manualStopped && t.state === 'idle') {
      badge = '<span class="badge paused">本场已停录</span>';
    } else if (t.state === 'recording' && t.paused) {
      badge = '<span class="badge paused">⏸ 已暂停</span>';
    } else if (t.state === 'recording') {
      badge = '<span class="badge rec">● 录制中</span>';
    } else if (t.live) {
      badge = '<span class="badge live">直播中</span>';
    } else {
      badge = '<span class="badge off">离线</span>';
    }
    if (t.pollFails > 5) badge += `<div class="sub">轮询异常${t.pollFails}次</div>`;
    tdState.innerHTML = badge; // badge 全部为本文件内常量字面量, 无远端内容
    if (t.error) {
      const error = document.createElement('div'); error.className = 'sub'; error.textContent = t.error;
      tdState.appendChild(error);
    }
    if(t.notice){const notice=document.createElement('div');notice.className='sub';notice.textContent=t.notice;tdState.appendChild(notice);}

    const tdTitle = document.createElement('td');
    tdTitle.className = 'title-cell';
    tdTitle.textContent = t.title || '-';
    tdTitle.title = t.title || '';

    const tdDur = document.createElement('td');
    tdDur.className = 'tick-dur';
    tdDur.textContent = t.state === 'recording' ? fmtDur(Date.now() - t.startedAt) : '-';

    const tdSize = document.createElement('td');
    // 大小文字单独放一层, 秒级刷新时只改这个 span, 不会把下面的"分片N"一起冲掉
    const sizeText = document.createElement('span');
    sizeText.className = 'tick-size';
    sizeText.textContent = t.state === 'recording' ? fmtBytes(t.bytes) : '-';
    tdSize.appendChild(sizeText);
    if (t.parts > 1) {
      const pd = document.createElement('div');
      pd.className = 'sub';
      pd.textContent = '分片' + t.parts;
      tdSize.appendChild(pd);
    }

    const tdOps = document.createElement('td');
    // 注意: .ops 的 display:flex 只能加在内层 div 上。若直接加在 <td> 上,
    // 单元格会脱离 table-cell 布局, 高度塌陷, 行分隔线与左侧错位
    const opsBox = document.createElement('div');
    opsBox.className = 'ops';
    if (!t.secWatch && t.live) {
      const bw = document.createElement('button');
      bw.className = 'mini'; bw.textContent = '观看';
      bw.dataset.key = 'watch';
      bw.onclick = safe((e) => {
        return buttonAction(e.currentTarget, 'watch:' + t.rid, () => window.api.watch(t.rid), '打开中…', '观看窗口已打开');
      }, 'watch');
      opsBox.appendChild(bw);
    }
    if ((t.state === 'recording' && t.paused) || (t.state === 'idle' && t.manualStopped)) {
      const br = document.createElement('button');
      br.className = 'mini primary'; br.textContent = '⏵ 继续';
      br.dataset.key = 'resume';
      br.onclick = safe((e) => {
        return buttonAction(e.currentTarget, 'record:' + t.rid, () => window.api.resumeRecording(t.rid), '继续中…', '已继续录制');
      }, 'resume');
      opsBox.appendChild(br);
    } else if (t.state === 'recording') {
      const bp = document.createElement('button');
      bp.className = 'mini'; bp.textContent = '⏸ 暂停';
      bp.dataset.key = 'pause';
      bp.onclick = safe((e) => {
        return buttonAction(e.currentTarget, 'record:' + t.rid, () => window.api.pauseRecording(t.rid), '暂停中…', '已暂停录制');
      }, 'pause');
      opsBox.appendChild(bp);
    }
    if (t.state === 'recording') {
      const bs = document.createElement('button');
      bs.className = 'mini danger'; bs.textContent = t.paused ? '结束' : '停录';
      bs.dataset.key = 'stop';
      bs.onclick = safe((e) => {
        return buttonAction(e.currentTarget, 'record:' + t.rid, () => window.api.stopRecording(t.rid), '封存中…', '本场已停录，后续处理请查看任务栏');
      }, 'stop');
      opsBox.appendChild(bs);
    }
    const monitor = document.createElement('button');
    monitor.className = 'mini' + (t.monitorPaused ? ' primary' : '');
    monitor.textContent = t.monitorPaused ? '恢复监控' : '暂停监控';
    monitor.dataset.key = 'monitor';
    monitor.title = t.monitorPaused ? '恢复检测和自动录制' : '停止检测和自动录制，正在录制的本场会结束并保存';
    monitor.onclick = safe(e => {
      const button=e.currentTarget;
      if(!t.monitorPaused && t.state==='recording' && !confirm('暂停监控会结束当前录制并保存已录内容，确定暂停？'))return;
      return buttonAction(button,'monitor:'+t.rid,()=>window.api.setMonitorPaused(t.rid,!t.monitorPaused),t.monitorPaused?'恢复中…':'暂停中…',t.monitorPaused?'监控已恢复':'监控已暂停');
    }, 'monitor');
    opsBox.appendChild(monitor);
    const bd = document.createElement('button');
    bd.className = 'mini danger'; bd.textContent = '删除';
    bd.dataset.key = 'remove';
    bd.onclick = safe(async (e) => {
      const button = e.currentTarget;
      if (!confirm(`删除对「${t.dispName || t.rid}」的监控? (已有录像文件保留)`)) return;
      return buttonAction(button, 'remove:' + t.rid, () => window.api.removeStreamer(t.rid), '删除中…', '已删除监控，录像保留');
    }, 'remove');
    opsBox.appendChild(bd);

    const bc = document.createElement('button');
    bc.className = 'mini'; bc.textContent = '⚙';
    bc.dataset.key = 'config';
    bc.title = '标题过滤 / 值守时段';
    bc.onclick = safe(() => configRoom(t), 'config');
    opsBox.appendChild(bc);

    tdOps.appendChild(opsBox);
    tr.append(tdName, tdRid, tdState, tdTitle, tdDur, tdSize, tdOps);
    tb.appendChild(tr);
  }
  applyListFilter(tb);
  reconcile($('tbody'), tb);
}

// ---- 后处理任务面板(可折叠, 逐项进度) ----
let postPanelOpen = false;
function overallPct(v) {
  if (!v) return 0;
  if (['done', 'skipped','recovered'].includes(v.status)) return 100;
  if (['warning','waiting','failed'].includes(v.status)) return 0;
  const total = Math.max(1, v.partsTotal);
  const cur = (v.partsDone || 0) + (v.status === 'burning' ? (v.partPct || 0) / 100 : 0);
  return Math.min(100, Math.round((cur / total) * 100));
}

// ---- 字幕转写进度条(嵌在后处理面板顶部) ----
function renderTranscribe() {
  const strip = $('transcribeStrip');
  if (!strip) return null;
  const enabled = state?.settings?.transcribeEnabled !== false;
  const anyTime = state?.settings?.transcribeAnyTime === true;
  $('btnTranscribeNow').textContent = anyTime ? '恢复夜间模式' : '立即转写';
  $('btnTranscribeNow').title = anyTime ? '恢复仅在夜间空闲时转写' : '开启转写并跳过夜间限制，仍等待所有直播和录制结束';
  $('btnTranscribeEnabled').textContent = enabled ? '关闭转写' : '开启转写';
  $('btnTranscribeEnabled').setAttribute('aria-pressed', String(enabled));
  $('btnTranscribeEnabled').title = enabled ? '停止字幕识别并保留队列' : '按所选运行模式启用字幕识别';
  const t = state?.transcribe;
  const run = t?.running;
  const pendingItems = (t?.items || []).filter(i => ['queued', 'waiting', 'paused'].includes(i.status));
  if (!run) strip.querySelector?.('.ts-run-toggle')?.remove();

  // 排队任务清单：录制让路期间也能看到排了什么，并可逐个取消
  let pend = typeof strip.querySelector === 'function' ? strip.querySelector('.ts-pending') : null;
  if (!pend) {
    pend = document.createElement('div');
    pend.className = 'ts-pending';
    strip.appendChild(pend);
  }
  if (pendingItems.length) {
    pend.hidden = false;
    const pendSig = JSON.stringify(pendingItems.map(i => [i.id, i.name, i.file, i.stage, i.status]));
    if (typeof pend.replaceChildren === 'function' && (!pend.dataset || pend.dataset.sig !== pendSig)) {
      pend.replaceChildren(...pendingItems.map(i => {
        const row = document.createElement('div'); row.className = 'ts-prow';
        const label = document.createElement('span'); label.className = 'ts-plabel';
        label.textContent = `${i.status === 'paused' ? '已暂停' : '排队'} · ${i.name || i.file || ''} · ${i.stage || '等待转写'}`;
        label.title = i.file || '';
        const toggle = document.createElement('button'); toggle.className = 'mini';
        toggle.textContent = i.status === 'paused' ? '继续' : '暂停';
        toggle.title = i.status === 'paused' ? '继续此字幕任务' : '暂停此字幕任务';
        toggle.onclick = safe(async e => {
          const resume = i.status === 'paused';
          const r = await buttonAction(e.currentTarget, (resume ? 'tresume:' : 'tpause:') + i.id,
            () => window.api[resume ? 'transcribeResume' : 'transcribePause'](i.id), resume ? '继续中…' : '暂停中…');
          if (r && r.ok === false) throw new Error(r.error || (resume ? '无法继续' : '无法暂停'));
        }, 'transcribeToggle');
        const btn = document.createElement('button'); btn.className = 'mini'; btn.textContent = '取消';
        btn.title = '从转写队列移除该任务，不影响录像文件';
        btn.onclick = safe(async e => {
          const r = await buttonAction(e.currentTarget, 'tcancel:' + i.id, () => window.api.transcribeCancel(i.id), '取消中…');
          if (r && r.ok === false) throw new Error(r.error || '无法取消');
        }, 'transcribeCancel');
        row.append(label, toggle, btn);
        return row;
      }));
      if (pend.dataset) pend.dataset.sig = pendSig;
    }
  } else if (pend.hidden !== true) {
    pend.hidden = true;
    if (pend.dataset) pend.dataset.sig = '';
  }

  if (!run) {
    // 录制让路期间有排队任务：展示排队状态而不是误导性的「上次结果」
    if (pendingItems.length) {
      strip.classList.remove('failed');
      strip.hidden = false;
      const pausedCount = pendingItems.filter(i => i.status === 'paused').length;
      $('tsName').textContent = !enabled ? '字幕转写已关闭' : pausedCount === pendingItems.length ? '字幕转写已暂停' : '字幕转写排队';
      $('tsMeta').textContent = `${pendingItems.length} 个任务排队或暂停中 · ${anyTime ? '手动全天模式（等待直播结束）' : '夜间自动模式'}`;
      $('tsMeta').title = '';
      $('tsEta').textContent = '';
      $('tsBar').style.width = '0%';
      const track0 = strip.querySelector?.('.ts-track');
      if (track0) track0.setAttribute('aria-valuenow', '0');
      return null;
    }
    // 空闲时也展示最近一次结果，重装后能看到之前的转写去哪了
    const recentItem = (t?.items || []).find(i => i.status === 'done' || i.status === 'failed');
    if (!recentItem) { strip.hidden = true; return null; }
    strip.hidden = false;
    strip.classList.toggle('failed', recentItem.status === 'failed');
    $('tsName').textContent = '字幕转写';
    $('tsMeta').textContent = (recentItem.status === 'failed' ? '上次失败 · ' : '上次完成 · ')
      + (recentItem.name || '') + (recentItem.segments ? ` · ${recentItem.segments} 段` : '')
      + (recentItem.error ? ` · ${recentItem.error}` : '');
    $('tsMeta').title = $('tsMeta').textContent;
    $('tsMeta').textContent = $('tsMeta').textContent.slice(0, 110);
    $('tsEta').textContent = '';
    $('tsBar').style.width = '100%';
    const track = strip.querySelector?.('.ts-track');
    if (track) track.setAttribute('aria-valuenow', '100');
    return null;
  }
  strip.classList.remove('failed');
  strip.hidden = false;
  const pct = Math.max(0, Math.min(100, Number(run.percent) || 0));
  $('tsName').textContent = run.name || '字幕转写';
  $('tsMeta').textContent = (run.stage || '正在识别')
    + (run.total > 0 ? ` · ${run.done || 0}/${run.total} 段` : '')
    + ` · ${pct}%`;
  let toggle = strip.querySelector?.('.ts-run-toggle');
  if (!toggle) {
    toggle = document.createElement('button');
    toggle.className = 'mini ts-run-toggle';
    $('tsMeta').after(toggle);
  }
  toggle.textContent = '暂停';
  toggle.title = '暂停当前字幕识别；继续时从头识别此视频';
  toggle.onclick = safe(async e => {
    const r = await buttonAction(e.currentTarget, 'tpause:' + run.id, () => window.api.transcribePause(run.id), '暂停中…');
    if (r && r.ok === false) throw new Error(r.error || '无法暂停');
  }, 'transcribePause');
  $('tsBar').style.width = pct + '%';
  const track = strip.querySelector?.('.ts-track');
  if (track) track.setAttribute('aria-valuenow', String(pct));
  let eta = '预计完成时间：正在估算';
  if (run.startedAt && run.done > 0 && run.total > run.done) {
    const elapsed = (Date.now() - run.startedAt) / 1000;
    if (elapsed > 5) {
      const remain = Math.max(0, Math.round(elapsed / run.done * (run.total - run.done)));
      const finish = new Date(Date.now() + remain * 1000);
      const clock = finish.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
      eta = `约剩 ${remain >= 60 ? Math.ceil(remain / 60) + '分钟' : remain + '秒'} · 预计 ${clock} 完成`;
    }
  }
  $('tsEta').textContent = eta;
  return { run, pending: t?.pending || 0, pct };
}

function renderPost() {
  const trans = renderTranscribe();
  if($('postUpdated'))$('postUpdated').textContent=state?.post?.updatedAt||state?.time?'状态更新：'+new Date(state.post?.updatedAt||state.time).toLocaleTimeString('zh-CN',{hour12:false}):'正在连接任务状态';
  const items = ((state && state.post && state.post.items) || []).map(v=>v.status==='quiet'&&!state?.post?.quiet?.active?{...v,status:'queued',stage:'排队等待处理'}:v);
  const active = items.filter((v) => ['processing', 'burning'].includes(v.status));
  const queued = items.filter((v) => v.status === 'queued');
  const paused=items.filter(v=>v.status==='paused');
  const quiet = items.filter(v=>v.status==='quiet');
  const attention=items.filter(v=>['waiting','failed','warning'].includes(v.status));
  const pb = $('postBadge');
  if(state?.recoveryError){pb.textContent='任务状态保存异常 ▸';pb.title=state.recoveryError;pb.classList.add('busy');}
  else if (active.length) {
    pb.textContent = `${active[0].stage || '正在处理'} · ${active.length}个任务${queued.length ? ' · 排队' + queued.length : ''} ${postPanelOpen ? '▾' : '▸'}`;
    pb.classList.add('busy');
  } else if(state?.post?.quiet?.active){
    pb.textContent=`后处理静音时段${quiet.length?' · 等待'+quiet.length+'个任务':''} ${postPanelOpen?'▾':'▸'}`;pb.classList.remove('busy');
  } else if (queued.length) {
    pb.textContent = `后处理排队 ${queued.length} ${postPanelOpen ? '▾' : '▸'}`;
    pb.classList.add('busy');
  } else if(attention.length){
    pb.textContent=`后处理待恢复 ${attention.length} ${postPanelOpen?'▾':'▸'}`;pb.classList.add('busy');
  } else if(paused.length){
    pb.textContent=`后处理已暂停 ${paused.length} ${postPanelOpen?'▾':'▸'}`;pb.classList.remove('busy');
  } else {
    pb.textContent = `后处理空闲 ${postPanelOpen ? '▾' : '▸'}`;
    pb.classList.remove('busy');
  }
  // 转写进度优先显示在折叠条上：面板收起时也能看到"字幕转写 42%"
  if (trans) {
    pb.textContent = `字幕转写 ${trans.pct}%${trans.pending ? ' · 排队' + trans.pending : ''} ${postPanelOpen ? '▾' : '▸'}`;
    pb.classList.add('busy');
  } else if ((state?.transcribe?.pending || 0) > 0) {
    pb.textContent = `字幕转写排队 ${state.transcribe.pending} ${postPanelOpen ? '▾' : '▸'}`;
    pb.classList.add('busy');
  }

  const panel = $('postPanel');
  if (!postPanelOpen) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const box = document.createElement('div');
  const pending=[...queued,...paused,...quiet,...attention].sort((a,b)=>(a.queuePosition||1e9)-(b.queuePosition||1e9));
  const recent = [...active, ...pending, ...items.filter(v => !['processing', 'burning', 'queued','paused','quiet','waiting','failed','warning'].includes(v.status)).slice(-8).reverse()];
  $('postEmpty').hidden = recent.length > 0 || !!trans;
  for (const v of recent) {
    const row = document.createElement('div');
    row.dataset.key = String(v.id || v.name + ':' + recent.indexOf(v));
    row.className = 'pi-row';
    const running = ['processing', 'burning'].includes(v.status);
    const progress = v.progress;
    const known = running && Number.isFinite(progress?.percent);
    const pct = running ? (known ? progress.percent : 0) : v.status==='paused'&&Number.isFinite(progress?.percent)?progress.percent:overallPct(v);
    let dotCls = 'q';
    let label = '';
    if (['processing', 'burning'].includes(v.status)) { dotCls = 'b'; label = v.stage || '正在处理'; }
    else if (v.status === 'queued') { label = '排队'; }
    else if (v.status === 'failed') { dotCls = 'f'; label = '失败'; }
    else if(v.status==='waiting'){dotCls='q';label='等待恢复';}
    else if(v.status==='paused'){dotCls='q';label='已暂停';}
    else if(v.status==='quiet'){dotCls='q';label='静音时段等待';}
    else if (v.status === 'skipped') { dotCls = 'd'; label = '原片完成'; }
    else if (v.status === 'warning') { dotCls = 'f'; label = '需检查'; }
    else if(v.status==='recovered'){dotCls='d';label='已修复';}
    else { dotCls = 'd'; label = '完成'; }
    // 全 textContent 构建(v.name 来自主播昵称, 远端可控)
    const dot = document.createElement('span'); dot.className = 'pi-dot ' + dotCls;
    const nm = document.createElement('span'); nm.className = 'pi-name'; nm.textContent = (v.queuePosition?'#'+v.queuePosition+' ':'')+(v.name || ''); nm.title = [v.error,v.title,v.startedAt?new Date(v.startedAt).toLocaleString('zh-CN'):null].filter(Boolean).join('\n');
    const lb = document.createElement('span'); lb.className = 'pi-label'; lb.textContent = label;
    const bar = document.createElement('div'); bar.className = 'pi-bar' + (running && !known ? ' indeterminate' : '');
    bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', (v.name || '') + ' ' + label);
    bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
    if (!running || known) bar.setAttribute('aria-valuenow', String(pct));
    const fill = document.createElement('div'); fill.className = 'pi-fill' + (v.status === 'failed' ? ' fail' : '');
    fill.style.width = pct + '%';
    bar.appendChild(fill);
    const pc = document.createElement('span'); pc.className = 'pi-pct'; pc.textContent = running ? (known ? pct + '%' : '处理中') : v.status==='quiet'?'已排队':['warning','waiting','failed'].includes(v.status) ? '未完成' : pct + '%';
    row.append(dot, nm, lb, bar, pc);
    const controls=document.createElement('div');controls.className='pi-actions';controls.dataset.key='actions';
    if (running) {
      const eta = document.createElement('span'); eta.className = 'pi-eta';
      const fresh = progress && Date.now() - progress.updatedAt < 10000;
      if (fresh && Number.isFinite(progress.remainingSec)) {
        const remaining = Math.max(1, Math.ceil(progress.remainingSec - (Date.now() - progress.updatedAt) / 1000));
        const finish = new Date(progress.updatedAt + progress.remainingSec * 1000);
        const clock = finish.toLocaleTimeString('zh-CN', { hour12: false, hour:'2-digit', minute:'2-digit', second:'2-digit' });
        eta.textContent = `本阶段约剩${remaining >= 60 ? Math.ceil(remaining / 60) + '分钟' : remaining + '秒'} · 预计 ${clock} 完成`;
      } else eta.textContent = known && pct >= 99 ? '正在收尾，预计时间更新中' : '预计完成时间：正在估算';
      eta.title = '按当前阶段的实际处理速度估算，后续阶段会重新计算；并非整场收尾全部完成时间。';
      row.appendChild(eta);
    } else if(v.status==='quiet') {
      const eta=document.createElement('span');eta.className='pi-eta';
      eta.textContent=state?.post?.quiet?.end?`${state.post.quiet.end} 静音结束后自动处理`:'静音结束后自动处理';row.appendChild(eta);
    }
    if(v.id&&['waiting','failed','warning'].includes(v.status)){
      const retry=document.createElement('button');retry.className='mini';retry.textContent='重试';
      retry.dataset.key='retry';
      retry.onclick=safe(e=>buttonAction(e.currentTarget,'retry:'+v.id,()=>window.api.retryPost(v.id),'恢复中…','恢复请求已提交'),'retryPost');controls.appendChild(retry);
    }
    // 单任务控制: 暂停(运行中/排队) · 继续(已暂停) · 上移/下移(排队)
    if(v.postId&&(v.controls?.pause??['processing','burning','queued','quiet','waiting'].includes(v.status))){
      const pp=document.createElement('button');pp.className='mini';pp.textContent='暂停';pp.title='暂停该任务并保留当前处理进度';
      pp.dataset.key='pp';
      pp.onclick=safe(e=>buttonAction(e.currentTarget,'pp:'+v.postId,()=>window.api.postPause(v.postId),'暂停中…','已暂停'),'postPause');controls.appendChild(pp);
    }
    if(v.postId&&(v.controls?.resume??v.status==='paused')){
      const rs=document.createElement('button');rs.className='mini primary';rs.textContent='继续';rs.title='继续该任务(从已完成处续烧)';
      rs.dataset.key='rs';
      rs.onclick=safe(e=>buttonAction(e.currentTarget,'rs:'+v.postId,()=>window.api.postResume(v.postId),'继续中…','已提交继续请求'),'postResume');controls.appendChild(rs);
    }
    if(v.postId&&(v.controls?.move??['queued','quiet','paused','waiting'].includes(v.status))){
      const top=document.createElement('button');top.className='mini';top.textContent='置顶';top.dataset.key='top';
      top.onclick=safe(e=>buttonAction(e.currentTarget,'move:'+v.postId,()=>window.api.postMove(v.postId,'top'),'移动中…','已置顶'),'postTop');controls.appendChild(top);
      const up=document.createElement('button');up.className='mini';up.textContent='▲';up.title='提前处理';
      up.dataset.key='up';
      up.onclick=safe(e=>buttonAction(e.currentTarget,'move:'+v.postId,()=>window.api.postMove(v.postId,'up'),'移动中…','已上移'),'postUp');controls.appendChild(up);
      const dn=document.createElement('button');dn.className='mini';dn.textContent='▼';dn.title='延后处理';
      dn.dataset.key='dn';
      dn.onclick=safe(e=>buttonAction(e.currentTarget,'move:'+v.postId,()=>window.api.postMove(v.postId,'down'),'移动中…','已下移'),'postDown');controls.appendChild(dn);
    }
    if(v.postId&&v.controls?.runNow){const now=document.createElement('button');now.className='mini primary';now.textContent='立即处理';now.dataset.key='now';now.onclick=safe(e=>buttonAction(e.currentTarget,'now:'+v.postId,()=>window.api.postNow(v.postId),'提交中…','已优先提交处理'),'postNow');controls.appendChild(now);}
    if(v.id && ['processing','burning','queued','paused','quiet','waiting','failed','warning'].includes(v.status)){
      const cancel=document.createElement('button');cancel.className='mini danger';cancel.textContent='删除';cancel.dataset.key='cancel';cancel.title='取消该后处理项目，保留已录制文件';
      cancel.onclick=safe(e=>{const button=e.currentTarget;if(!confirm(`取消「${v.name || '该项目'}」的后处理？已录制文件会保留。`))return;return buttonAction(button,'cancel:'+v.id,()=>window.api.postCancel(v.id),'取消中…','已取消后处理，已录文件保留');},'postCancel');controls.appendChild(cancel);
    }
    if(v.postId&&['done','recovered','skipped'].includes(v.status)){
      const remove=document.createElement('button');remove.className='mini';remove.textContent='删除';remove.title='仅从后处理列表移除记录，不删除录像文件';remove.dataset.key='remove';
      remove.onclick=safe(e=>buttonAction(e.currentTarget,'remove:'+v.postId,()=>window.api.postRemove(v.postId),'删除中…','记录已移除，录像保留'),'postRemove');controls.appendChild(remove);
    }
    row.appendChild(controls);
    box.appendChild(row);
  }
  reconcile($('postItems'), box);
}
$('postBadge').onclick = safe(() => { postPanelOpen = !postPanelOpen; renderPost(); }, 'postToggle');

// ---- 历史录制 ----
// 转录/推送状态单元格：全 textContent 构建，状态标签按状态着色
function statusCell(s, kind) {
  const td = document.createElement('td');
  td.className = 'sub status-cell';
  if (!s || !s.status || s.status === 'none') { td.textContent = '—'; return td; }
  const badge = document.createElement('span');
  badge.className = 'status-badge st-' + s.status;
  badge.textContent = s.label || s.status;
  if (s.detail) badge.title = s.detail;
  td.appendChild(badge);
  // 转录中在标签下补一条细进度条，和顶部转写进度条呼应
  if (kind === 'transcribe' && s.status === 'processing' && s.percent > 0) {
    const bar = document.createElement('span');
    bar.className = 'status-minibar';
    const fill = document.createElement('span');
    fill.style.width = Math.max(0, Math.min(100, s.percent)) + '%';
    bar.appendChild(fill);
    td.appendChild(bar);
  }
  return td;
}
function renderHistory() {
  const hist = (state && state.history) || [];
  const incoming = document.createElement('tbody');
  hist.forEach((h, idx) => {
    const tr = document.createElement('tr');
    tr.dataset.key = `${h.at || 0}:${h.rid || ''}:${idx}`;
    const d = new Date(h.at || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    const when = `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    // 全 textContent 构建(标题/昵称为远端可控字符串)
    const td1 = document.createElement('td'); td1.className = 'sub'; td1.textContent = when;
    const td2 = document.createElement('td'); td2.textContent = h.nickname || h.rid || '';
    const td3 = document.createElement('td'); td3.className = 'title-cell'; td3.textContent = h.title || '-'; td3.title = h.title || '';
    const td4 = document.createElement('td'); td4.textContent = fmtDur((h.secs || 0) * 1000);
    const td5 = document.createElement('td'); td5.className = 'sub';
    // 文件已被删除时不能还显示"2 个": 引用早已失效, 显示数量会误导
    td5.textContent = h.missing ? '文件已删除' : (h.files || []).length + ' 个';
    if (h.missing) td5.title = '录像文件已不在磁盘上（可能被手动删除或已过保留期）';
    if(h.status||h.error){const detail=document.createElement('div');detail.className='sub';detail.textContent=h.error||({processing:'处理中',queued:'排队',quiet:'静音时段，等待自动处理',waiting:'等待恢复',failed:'处理失败',warning:'需检查',done:'完成',recovered:'已修复',skipped:'原片完成',canceled:'已取消'}[h.status]||h.status);detail.title=h.error||h.recoveryNotice||'';td5.appendChild(detail);}
    const td6=statusCell(h.transcribeStatus, 'transcribe');
    const td7=statusCell(h.summaryStatus, 'summary');
    const td8=statusCell(h.uploadStatus, 'upload');
    tr.append(td1, td2, td3, td4, td5, td6, td7, td8);
    incoming.appendChild(tr);
  });
  reconcile($('historyBody'), incoming);
  $('historyEmpty').hidden = hist.length > 0;
  $('btnClearHistory').hidden = hist.length === 0;
  const hc = $('historyCount');
  if (hc) hc.textContent = hist.length ? `(${hist.length})` : '';
}
$('btnClearHistory').onclick = safe(async (e) => {
  const button=e.currentTarget;
  if (!confirm('清空历史记录列表？(只清列表显示，不删除录像文件)')) return;
  return buttonAction(button,'history:clear',()=>window.api.clearHistory(),'清空中…','历史列表已清空，录像保留');
}, 'clearHistory');

// ---- 监测模式切换 ----
let addMode = 'fast';
function setAddMode(m) {
  addMode = m;
  $('segFast').classList.toggle('on', m === 'fast');
  $('segProfile').classList.toggle('on', m === 'profile');
  $('inpRid').placeholder = m === 'fast'
    ? '直播间链接 / 房间号（在播秒级触发录制）'
    : '个人主页链接（首次开播识别房间号，以后自动使用秒级监控）';
}
$('segFast').onclick = safe(() => setAddMode('fast'), 'segFast');
$('segProfile').onclick = safe(() => setAddMode('profile'), 'segProfile');

// ---- 添加 ----
$('btnAdd').onclick = safe(async () => {
  const btn = $('btnAdd');
  if (btn.disabled) return;
  const input = $('inpRid').value.trim();
  const name = $('inpName').value.trim();
  const msg = $('addMsg');
  if (!input) { msg.textContent = '请输入链接或房间号'; msg.className = 'msg'; return; }
  btn.disabled = true;
  msg.textContent = '解析中…(正在获取主播信息)'; msg.className = 'msg';
  try {
    const r = await window.api.addStreamer(input, name, addMode);
    if (r && r.ok) {
      const tag = r.mode === 'profile' ? '主页监控' : '秒级监控';
      msg.textContent = `已添加 ✓ ${tag}${r.nickname ? ' · ' + r.nickname : ''}`;
      msg.className = 'msg ok';
      $('inpRid').value = ''; $('inpName').value = '';
      clearTimeout(toast._t);
      toast._t = setTimeout(() => { if (msg.className === 'msg ok') msg.textContent = ''; }, 4000);
    } else {
      msg.textContent = (r && r.error) || '添加失败'; msg.className = 'msg';
    }
  } catch (e) {
    msg.textContent = '添加异常: ' + (e && e.message); msg.className = 'msg';
  } finally {
    btn.disabled = false;
  }
}, 'add');

// ---- 设置抽屉 ----
const drawer = $('settingsPanel');
const backdrop = $('drawerBackdrop');

// 保存路径的即时反馈。用户改完路径最怕的是"看起来保存成功、开录才发现存不进去"，
// 所以输入停顿后就去实测一次可写性，把问题在保存前暴露。
let dirCheckSeq = 0;
function setDirHint(text, cls) {
  const el = $('setOutDirHint');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'dir-hint' + (cls ? ' ' + cls : '');
}
async function checkOutDir(value) {
  const raw = String(value || '').trim();
  if (!raw) { setDirHint('', ''); return { ok: false }; }
  // 录制期间不允许改，此时不该再去探测——否则会显示"可用 ✓"，
  // 让用户以为能改，点了保存才被拒。
  if (state && state.writing) return { ok: false, error: '正在录制，暂不能修改' };
  const seq = ++dirCheckSeq;
  setDirHint('正在检查该目录…', 'checking');
  let r;
  try {
    r = await window.api.checkOutputDir(raw);
  } catch (e) {
    r = { ok: false, error: (e && e.message) || String(e) };
  }
  // 用户可能在等待期间又改了输入，旧结果直接丢弃，避免结论串台
  if (seq !== dirCheckSeq) return r;
  if (r && r.ok) {
    const free = r.freeGB === null || r.freeGB === undefined ? '' : `，剩余 ${r.freeGB} GB`;
    setDirHint(`可用 ✓\n${r.path}${free}`, 'ok');
  } else {
    setDirHint((r && r.error) || '该目录不可用', 'bad');
  }
  return r;
}

$('btnPickOutDir').onclick = safe(async () => {
  const btn = $('btnPickOutDir');
  btn.disabled = true;
  try {
    const r = await window.api.pickOutputDir();
    if (!r || r.canceled) return;
    if (!r.ok) { setDirHint(r.error || '选择目录失败', 'bad'); return; }
    $('setOutDir').value = r.path;
    await checkOutDir(r.path);
  } finally {
    btn.disabled = false;
  }
}, 'pickOutDir');

let dirTimer = null;
$('setOutDir').oninput = safe(() => {
  clearTimeout(dirTimer);
  dirTimer = setTimeout(() => { checkOutDir($('setOutDir').value).catch(() => {}); }, 600);
}, 'outDirInput');

$('setOutDir').onblur = safe(() => {
  clearTimeout(dirTimer);
  checkOutDir($('setOutDir').value).catch(() => {});
}, 'outDirBlur');

// 有场次正在写文件时锁住保存路径。
//
// 后端本来就会拒绝（updateSettings 抛 LR_RECORDING_ACTIVE），但如果只在保存时
// 才报错，用户已经点过「浏览…」、挑完目录，白忙一场。这里提前把控件禁掉，
// 并把原因直接写在控件位置，不用去别处找提示。
function applyDirLock() {
  const locked = !!(state && state.writing);
  const input = $('setOutDir');
  const btn = $('btnPickOutDir');
  if (!input || !btn) return;
  if (input.disabled !== locked) input.disabled = locked;
  if (btn.disabled !== locked) btn.disabled = locked;
  input.title = locked ? '正在录制，不能修改保存位置' : '';
  btn.title = locked ? '正在录制，不能修改保存位置' : '选择文件夹';
  // 已锁且没有别的提示时，说明原因；解锁时清掉，避免残留
  const hint = $('setOutDirHint');
  if (locked && hint && !hint.dataset.keep) {
    setDirHint('录制进行中，暂不能修改（正在写的文件不会跟着目录走）。停止录制后即可修改。', 'bad');
  } else if (!locked && hint && hint.className.includes('bad')) {
    setDirHint('', '');
  }
}
window.applyDirLock = applyDirLock;
function openDrawer() {
  closeBatch();
  const s = (state && state.settings) || {};
  $('setPoll').value = s.pollIntervalSec ?? 3;
  $('setMax').value = s.maxConcurrentRecordings ?? 6;
  $('setQuality').value = s.quality || 'highest';
  $('setOutDir').value = s.outputDir || 'recordings';
  setDirHint('', '');
  applyDirLock();
  $('setDisk').value = s.minFreeGB ?? 5;
  $('setSeg').value = s.segment ?? '0';
  $('setMinSize').value = s.minSizeMB ?? 0;
  $('setPostConc').value = String(Math.max(1, Math.min(4, Number(s.postConcurrency) || 1)));
  $('setKeep').value = s.keepDays ?? 0;
  $('setMerge').checked = s.autoPartMerge !== false;
  $('setPostQuiet').checked=!!s.postQuietEnabled;
  $('setPostQuietStart').value=s.postQuietStart||'23:00';
  $('setPostQuietEnd').value=s.postQuietEnd||'08:00';
  $('setNoSleep').checked = !!s.preventSleep;
  $('setTranscribeEnabled').checked = s.transcribeEnabled !== false;
  $('setAutoTranscribe').checked = !!s.autoTranscribe;
  $('setAsrLanguage').value = s.asrLanguage ?? 'Tianjin';
  $('setTeamHotwords').checked = s.teamHotwords !== false;
  $('setTeamHotwordsLimit').value = s.teamHotwordsLimit ?? 6;
  $('setUpload115').checked = !!s.upload115;
  $('setUpload115Keep').value = s.upload115RetentionDays ?? 7;
  $('setAutoStart').checked = !!s.autoStart;
  $('setWebhook').value = s.webhookUrl || '';
  backdrop.hidden = false;
  drawer.classList.add('open');
}
function closeDrawer() {
  drawer.classList.remove('open');
  backdrop.hidden = true;
}
$('btnSettings').onclick = safe(() => (drawer.classList.contains('open') ? closeDrawer() : openDrawer()), 'settings');
backdrop.onclick = safe(() => { closeDrawer(); closeBatch(); }, 'backdrop');
$('btnCloseSettings').onclick = safe(closeDrawer, 'closeSettings');
$('btnSaveSettings').onclick = safe(async () => {
  const btn = $('btnSaveSettings');
  if (btn.disabled) return;
  if($('setPostQuiet').checked&&(!$('setPostQuietStart').value||!$('setPostQuietEnd').value||$('setPostQuietStart').value===$('setPostQuietEnd').value)){
    alert('后处理静音时段需填写不同的开始和结束时间');return;
  }
  btn.disabled = true;
  try {
    // 保存路径换了就先验证一次，不要等到开录才发现存不进去
    const prevDir = String((state && state.settings && state.settings.outputDir) || 'recordings');
    const nextDir = String($('setOutDir').value || '').trim();
    if (nextDir !== prevDir) {
      // 录制期间后端会拒绝。这里提前拦一次，把话说清楚，而不是让用户对着
      // 一句 LR_RECORDING_ACTIVE 猜。
      if (state && state.writing) {
        alert('正在录制，不能修改保存位置。\n\n'
          + '正在写的文件路径在开录时就定了，改目录不会让它跟着走，\n'
          + '结果会散落在两个地方。请等录制结束后再改。');
        return;
      }
      const chk = await checkOutDir(nextDir);
      if (!chk || !chk.ok) {
        alert('保存路径不可用，请先修正：\n\n' + ((chk && chk.error) || '未知原因'));
        return;
      }
    }
    const r = await window.api.saveSettings({
      pollIntervalSec: +$('setPoll').value,
      maxConcurrentRecordings: +$('setMax').value,
      quality: $('setQuality').value,
      outputDir: $('setOutDir').value,
      minFreeGB: +$('setDisk').value,
      segment: $('setSeg').value.trim(),
      minSizeMB: +$('setMinSize').value,
      postConcurrency: +$('setPostConc').value,
      keepDays: +$('setKeep').value,
      autoPartMerge: $('setMerge').checked,
      postQuietEnabled: $('setPostQuiet').checked,
      postQuietStart: $('setPostQuietStart').value,
      postQuietEnd: $('setPostQuietEnd').value,
      preventSleep: $('setNoSleep').checked,
      transcribeEnabled: $('setTranscribeEnabled').checked,
      autoTranscribe: $('setAutoTranscribe').checked,
      asrLanguage: $('setAsrLanguage').value,
      teamHotwords: $('setTeamHotwords').checked,
      teamHotwordsLimit: Math.max(0, Math.min(25, +$('setTeamHotwordsLimit').value || 0)),
      upload115: $('setUpload115').checked,
      upload115RetentionDays: +$('setUpload115Keep').value || 0,
      autoStart: $('setAutoStart').checked,
      webhookUrl: $('setWebhook').value.trim(),
    });
    if (r && r.ok) { closeDrawer(); toast('设置已保存'); }
    else alert((r && r.error) || '保存失败');
  } finally {
    btn.disabled = false;
  }
}, 'saveSettings');

// ---- 批量导入 / 导出 / 登录 ----
const batchModal = $('batchModal');
function closeBatch() { batchModal.classList.remove('open'); batchModal.hidden = true; if (!drawer.classList.contains('open')) backdrop.hidden = true; }
$('btnBatch').onclick = safe(() => { closeDrawer(); batchModal.hidden = false; batchModal.classList.add('open'); backdrop.hidden = false; $('batchText').focus(); }, 'batch');
$('btnBatchClose').onclick = safe(closeBatch, 'batchClose');
window.addEventListener('keydown', e => { if (e.key === 'Escape') { closeDrawer(); closeBatch(); } });
$('btnBatchGo').onclick = safe(async () => {
  const btn = $('btnBatchGo');
  if (btn.disabled) return;
  if (!$('batchText').value.trim()) { $('batchResult').textContent='请输入至少一个链接或房间号'; return; }
  btn.disabled = true;
  btn.textContent = '导入中…(每个约5-10秒)';
  try {
    const r = checked(await window.api.batchAdd($('batchText').value));
    $('batchResult').textContent =
      `成功 ${(r && r.added) || 0} 个` + (r && r.failed && r.failed.length ? `\n失败 ${r.failed.length} 个:\n` + r.failed.join('\n') : '');
  } catch (e) {
    $('batchResult').textContent = '导入异常: ' + (e && e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始导入';
  }
}, 'batchGo');
$('btnExport').onclick = safe((e) => {
  return buttonAction(e.currentTarget,'export',()=>window.api.exportList(),'导出中…',r=>`已导出 ${r.count} 个监控项到：${r.path}${r.warning ? '；'+r.warning : ''}`);
}, 'export');
$('btnLogin').onclick = safe((e) => {
  return buttonAction(e.currentTarget,'login',()=>window.api.openLogin(),'打开中…','登录窗口已打开，请自行扫码');
}, 'login');

// ---- 日志面板 ----
let logTimer = null;
let directoryView = null;
let directoryLoading = false;
async function browseRecordings(relative, initial = false) {
  if (directoryLoading) return;
  directoryLoading = true;
  $('recordingsStatus').textContent='正在读取录像目录…';
  try {
    const result=checked(await (initial?window.api.openRecordings():window.api.listRecordings(relative)));
    directoryView=result;
    $('recordingsPath').textContent=result.path;
    $('recordingsUp').disabled=!result.relative;
    $('recordingsEntries').replaceChildren();
    for(const entry of result.entries || []) {
      const row=document.createElement('div');row.className='recordings-entry';
      const name=document.createElement('span');name.textContent=(entry.directory?'📁 ':'')+entry.name;row.appendChild(name);
      if(entry.directory||entry.playable){
        const button=document.createElement('button');button.className='mini';button.textContent=entry.directory?'进入':'播放';
        button.onclick=safe(async e=>{
          if(entry.directory)return browseRecordings(entry.relative);
          try{await buttonAction(e.currentTarget,'play:'+entry.relative,()=>window.api.playRecording(entry.relative),'打开中…');$('recordingsStatus').textContent='已请求播放器打开视频';}
          catch(error){$('recordingsStatus').textContent=error.message;}
        },'recordingEntry');row.appendChild(button);

        // 视频额外提供「转字幕」：只对可播放的视频文件显示，目录不显示
        if(!entry.directory&&entry.playable){
          const tbtn=document.createElement('button');tbtn.className='mini';tbtn.textContent='转字幕';
          tbtn.onclick=safe(async e=>{
            const btn=e.currentTarget;
            try{
              const r=await buttonAction(btn,'transcribe:'+entry.relative,()=>window.api.transcribe(entry.relative),'排队中…');
              if(r&&r.ok===false)throw new Error(r.error||'无法开始转写');
              $('recordingsStatus').textContent='已加入转写队列，完成后在同目录生成 .srt 与 .txt';
            }catch(error){$('recordingsStatus').textContent='转写失败：'+error.message;}
          },'transcribeEntry');
          row.appendChild(tbtn);
        }
      }
      $('recordingsEntries').appendChild(row);
    }
    $('recordingsStatus').textContent=result.truncated?'文件较多，仅显示前2000项。可用系统文件管理器查看全部。':result.entries?.length?'选择文件夹查看录像，视频可直接播放。':'此目录暂无文件';
  } catch(error){$('recordingsStatus').textContent='读取失败：'+error.message;}
  finally{directoryLoading=false;}
}
$('btnOpenRec').onclick=safe(()=>{
  if(!$('recordingsDialog').open)$('recordingsDialog').showModal();
  return browseRecordings('',true);
},'openRec');
$('recordingsClose').onclick=safe(()=>$('recordingsDialog').close(),'recordingsClose');
$('recordingsRefresh').onclick=safe(()=>browseRecordings(directoryView?.relative||'',!directoryView),'recordingsRefresh');
$('recordingsUp').onclick=safe(()=>browseRecordings(directoryView?.parent||''),'recordingsUp');
for(const [id,method,message] of [['recordingsCopy','copyRecordingsPath','目录路径已复制'],['recordingsSystem','openRecordingsSystem','已请求打开系统文件管理器；若窗口未显示，仍可在此查看录像或复制路径。']]){
  $(id).onclick=safe(async e=>{if(!directoryView){$('recordingsStatus').textContent='请先成功读取录像目录';return;}
    try{await buttonAction(e.currentTarget,id,()=>window.api[method](directoryView.relative),'处理中…');$('recordingsStatus').textContent=message;}
    catch(error){$('recordingsStatus').textContent=error.message;}
  },id);
}
$('btnLog').onclick = safe(() => {
  const p = $('logPanel');
  if (p.hidden) {
    p.hidden = false;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const r = checked(await window.api.logsTail());
        const box = $('logBox');
        const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
        box.textContent = (r && r.lines || []).join('\n');
        if (stick) box.scrollTop = box.scrollHeight;
      } catch (e) { $('logBox').textContent = '日志读取失败：' + e.message; }
      finally { refreshing = false; }
    };
    refresh();
    logTimer = setInterval(safe(refresh, 'logRefresh'), 3000);
  } else {
    p.hidden = true;
    clearInterval(logTimer);
  }
}, 'logToggle');
$('btnCloseLog').onclick = safe(() => {
  $('logPanel').hidden = true;
  clearInterval(logTimer);
}, 'logClose');

// ---- 单房间配置 ----
let editingRoom = null;
function configRoom(t) {
  editingRoom = t;
  $('roomConfigTitle').textContent = '主播设置：' + (t.dispName || t.rid);
  $('roomFilter').value = t.titleFilter || '';
  $('roomHours').value = t.hours || '';
  $('roomConfigError').textContent = '';
  if (!$('roomConfigDialog').open) $('roomConfigDialog').showModal();
  $('roomFilter').focus();
}
$('roomConfigCancel').onclick = safe(() => $('roomConfigDialog').close(), 'configCancel');
$('roomConfigForm').onsubmit = safe(async (event) => {
  event.preventDefault();
  if ($('roomConfigSave').disabled) return;
  if (!editingRoom) return;
  const room = editingRoom;
  const titleFilter = $('roomFilter').value.trim(), hours = $('roomHours').value.trim();
  try { if (titleFilter) new RegExp(titleFilter); } catch { $('roomConfigError').textContent = '标题过滤正则无效'; return; }
  if (hours && !/^(?:[01]?\d|2[0-3]):[0-5]\d-(?:[01]?\d|2[0-3]):[0-5]\d$/.test(hours)) {
    $('roomConfigError').textContent = '请输入有效时段，例如 19:00-23:00'; return;
  }
  $('roomConfigSave').disabled = true;
  $('roomConfigError').textContent = '';
  try {
    const r = await window.api.streamerConfig(room.rid, { titleFilter, hours });
    if (!r || !r.ok) { $('roomConfigError').textContent = (r && r.error) || '保存失败'; return; }
    $('roomConfigDialog').close(); toast('已保存: ' + (room.dispName || room.rid));
  } catch(error) { $('roomConfigError').textContent=error.message; }
  finally { $('roomConfigSave').disabled = false; }
}, 'configRoom');

// ---- 初始化 ----
initListFilter();
let lastStateAt=0,stateFetching=false;
function acceptState(s){if(!s||s.ok===false)throw Error(s?.error||'状态尚未就绪');lastStateAt=Date.now();state=s;renderSmart();renderPost();renderHistorySmart();}
// 平台相关文案: macOS 的托盘位于菜单栏, 不叫"托盘"
(function applyPlatformText(){
  const p = window.platformInfo || {};
  const footer = $('appFooter');
  if (footer) {
    footer.textContent = p.isMac
      ? '关闭窗口 = 后台继续录制 · 退出请点菜单栏图标 → 退出'
      : '关闭窗口 = 后台继续录制 · 退出请用托盘图标 → 退出';
  }
})();
window.api.onState(safe(acceptState, 'onState'));
window.api.getState().then(safe(acceptState,'getState')).catch(e=>uiFail('getState',e));
setInterval(safe(async()=>{
  if(stateFetching||Date.now()-lastStateAt<8000)return;stateFetching=true;let timer;
  try{acceptState(await Promise.race([window.api.getState(),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('后台状态暂不可用，正在重连')),5000))]));}
  catch(error){if($('postUpdated'))$('postUpdated').textContent=error.message;}
  finally{clearTimeout(timer);stateFetching=false;}
},'stateReconnect'),5000);
$('postBadge').onkeydown = safe((e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('postBadge').click(); }
}, 'postBadgeKey');
setInterval(safe(() => {
  if (Date.now() - lastStateAt < 900) { tickNumbers(); return; }
  renderSmart();
  renderPost();
}, 'tick'), 1000);

$('btnTranscribeEnabled').onclick = safe(async e => {
  const enabled = state?.settings?.transcribeEnabled === false;
  await buttonAction(e.currentTarget, 'transcribeEnabled', () => window.api.saveSettings({ transcribeEnabled: enabled }),
    '保存中…', enabled ? '转写已开启，按所选模式等待空闲时运行' : '转写已关闭，任务保留在队列中');
}, 'transcribeEnabled');

$('btnTranscribeNow').onclick = safe(async e => {
  const anyTime = state?.settings?.transcribeAnyTime !== true;
  await buttonAction(e.currentTarget, 'transcribeNow',
    () => window.api.saveSettings({ transcribeAnyTime: anyTime, ...(anyTime ? { transcribeEnabled: true } : {}) }),
    '保存中…', anyTime ? '已开启手动全天模式，直播及录制结束后转写；可点击恢复夜间模式' : '已恢复夜间自动模式');
}, 'transcribeNow');
