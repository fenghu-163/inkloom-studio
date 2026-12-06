chrome.runtime.sendMessage({ action: 'GET_BRIDGE_STATE' }, (st) => {
  const box = document.getElementById('status-box');
  if (!st || !st.connected) {
    box.innerHTML = `<div class="warn">● 未连接本地墨枢守护进程</div><div class="tip" style="margin-top:4px;">${st?.lastError || '请先启动墨枢工作台或运行 npm run install-bridge'}</div>`;
    return;
  }
  const stg = st.compareStaging;
  box.innerHTML = `
    <div class="ok">● 已连接墨枢常驻守护进程</div>
    <div style="margin-top:5px;">当前项目徽标：<code>${st.activeProjectBadge || '待打开 AI Studio 检测'}</code></div>
    <div style="margin-top:4px;">待精修包：${stg ? `${stg.bookId} · ${stg.chapterId}` : '无'}</div>
  `;
});
