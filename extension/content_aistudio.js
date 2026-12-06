/**
 * InkLoom Studio v2.2 — AI Studio ISOLATED World Content Script.
 *
 * ZERO MAIN-world `window.fetch` / `XMLHttpRequest` monkey-patching (100% BotGuard safe)!
 * Features:
 * 1. Top-right floating InkLoom capsule: 1-click fill staged Compare instructions + 1-click clean Markdown writeback to InkLoom.
 * 2. Dual-Project Anti-Billing Badge Guard: reads current Cloud Project badge and warns if a Paid project is active.
 * 3. Block-level `\n\n` paragraph extractor (prevents `el.textContent` single-line brick prose collapse & strips `<ms-thought-chunk>`).
 * 4. Instant 0-retry freeze detector if `/verify-account` or 429/403 quota banner appears.
 */

let selectorsConfig = null;
let currentStaging = null;

async function loadSelectors() {
  if (selectorsConfig) return selectorsConfig;
  try {
    const url = chrome.runtime.getURL('aistudio_selectors.json');
    const resp = await fetch(url);
    selectorsConfig = await resp.json();
  } catch {
    selectorsConfig = {
      projectBadgeSelectors: ["button[aria-label*='Project']", 'ms-project-selector'],
      modelTurnContainers: ["ms-chat-turn[data-turn-role='Model']", 'ms-cmark-node'],
      thoughtChunkSelectors: ['ms-thought-chunk', '.thought-panel'],
      rateLimitOrVerifyIndicators: ['429', 'Resource has been exhausted', 'Quota exceeded', '/verify-account'],
    };
  }
  return selectorsConfig;
}

function queryFirst(selectors = []) {
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function detectCurrentProjectBadge(cfg) {
  const el = queryFirst(cfg.projectBadgeSelectors || []);
  return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48) : '';
}

/**
 * Extracts clean prose from the latest Model turn WITHOUT collapsing `<p>` blocks into a single line!
 * Clones the DOM subtree, removes `<ms-thought-chunk>` thinking panels, and joins block elements with `\n\n`.
 */
function extractLatestModelProse(cfg) {
  const turns = document.querySelectorAll("ms-chat-turn[data-turn-role='Model'], .model-prompt-container");
  const targetRoot = turns.length ? turns[turns.length - 1] : document.querySelector('ms-cmark-node');
  if (!targetRoot) return '';

  const clone = targetRoot.cloneNode(true);
  for (const thoughtSel of cfg.thoughtChunkSelectors || ['ms-thought-chunk']) {
    clone.querySelectorAll(thoughtSel).forEach((n) => n.remove());
  }
  // Remove UI buttons / toolbars inside turn
  clone.querySelectorAll('button, mat-icon, .turn-footer, .actions-container').forEach((n) => n.remove());

  const blocks = [];
  const blockEls = clone.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, pre');
  if (blockEls.length > 0) {
    blockEls.forEach((b) => {
      const txt = (b.innerText || b.textContent || '').trim();
      if (!txt) return;
      if (/^H[1-4]$/.test(b.tagName) && !txt.startsWith('#')) {
        blocks.push(`# ${txt}`);
      } else {
        blocks.push(txt);
      }
    });
  } else {
    const fallback = (clone.innerText || clone.textContent || '').trim();
    if (fallback) blocks.push(fallback);
  }

  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

function watchSecurityAndQuotaSignals(cfg) {
  if (window.location.pathname.includes('/verify-account')) {
    chrome.runtime.sendMessage({
      action: 'TRIGGER_FREEZE',
      reason: '检测到 AI Studio 跳转 /verify-account 验证页，已毫秒级冻结轨道 B 并切回轨道 A',
    });
    return;
  }

  const obs = new MutationObserver(() => {
    if (window.location.pathname.includes('/verify-account')) {
      chrome.runtime.sendMessage({ action: 'TRIGGER_FREEZE', reason: '触发 /verify-account 账号验证' });
      return;
    }
    const alerts = document.querySelectorAll("[role='alert'], .error-message, mat-snack-bar-container");
    for (const a of alerts) {
      const txt = a.textContent || '';
      if ((cfg.rateLimitOrVerifyIndicators || []).some((kw) => txt.includes(kw))) {
        chrome.runtime.sendMessage({
          action: 'TRIGGER_FREEZE',
          reason: `AI Studio 限流/验证告警: ${txt.trim().slice(0, 80)}`,
        });
        break;
      }
    }
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });
}

function mountInkLoomTopCapsule(cfg) {
  if (document.getElementById('inkloom-aistudio-capsule')) return;

  const bar = document.createElement('div');
  bar.id = 'inkloom-aistudio-capsule';
  bar.style.cssText = [
    'position:fixed',
    'top:10px',
    'right:160px',
    'z-index:99999',
    'display:flex',
    'align-items:center',
    'gap:8px',
    'padding:6px 12px',
    'border-radius:999px',
    'background:rgba(15,23,42,0.92)',
    'border:1px solid rgba(56,189,248,0.55)',
    'color:#f8fafc',
    'font-family:"Segoe UI","Microsoft YaHei",sans-serif',
    'font-size:12px',
    'box-shadow:0 8px 24px rgba(0,0,0,0.45)',
    'backdrop-filter:blur(6px)',
  ].join(';');

  const statusSpan = document.createElement('span');
  statusSpan.textContent = '🔮 墨枢 v2.2';
  statusSpan.style.fontWeight = '600';

  const btnCopySys = document.createElement('button');
  btnCopySys.textContent = '📋 复制待精修指令';
  btnCopySys.style.cssText =
    'padding:3px 9px;border-radius:99px;border:1px solid rgba(56,189,248,0.4);background:rgba(2,132,199,0.28);color:#e0f2fe;cursor:pointer;font-size:11.5px;';

  const btnWriteback = document.createElement('button');
  btnWriteback.textContent = '📥 一键回传墨枢';
  btnWriteback.style.cssText =
    'padding:3px 10px;border-radius:99px;border:1px solid rgba(16,185,129,0.55);background:rgba(16,185,129,0.25);color:#6ee7b7;cursor:pointer;font-size:11.5px;font-weight:600;';

  btnCopySys.addEventListener('click', async () => {
    const stored = await chrome.storage.local.get('inkloomCompareStaging');
    const stg = stored?.inkloomCompareStaging;
    if (!stg) {
      statusSpan.textContent = '⚠️ 墨枢暂无待精修包';
      return;
    }
    currentStaging = stg;
    await navigator.clipboard.writeText(`【System Instructions】\n${stg.systemInstructions}\n\n【本章输入】\n${stg.userDynamicInput}`);
    statusSpan.textContent = `✅ 已复制 ${stg.chapterId} 指令`;
  });

  btnWriteback.addEventListener('click', async () => {
    const prose = extractLatestModelProse(cfg);
    if (!prose || prose.length < 150) {
      statusSpan.textContent = '⚠️ 未检测到有效模型正文';
      return;
    }
    const stored = await chrome.storage.local.get('inkloomCompareStaging');
    const stg = currentStaging || stored?.inkloomCompareStaging;
    const bookId = stg?.bookId || window.prompt('输入回传目标书目 ID (如 my_novel_01):', 'my_novel_01');
    const chapterId = stg?.chapterId || window.prompt('输入回传目标章节号 (如 ch_0086):', '');
    if (!bookId || !chapterId) return;

    btnWriteback.disabled = true;
    btnWriteback.textContent = '回传中…';
    chrome.runtime.sendMessage(
      {
        action: 'WRITEBACK_COMPARE',
        bookId,
        chapterId,
        title: stg?.title || '',
        content: prose,
        modelUsed: 'AI Studio Compare (ISOLATED Extract)',
      },
      (resp) => {
        btnWriteback.disabled = false;
        btnWriteback.textContent = '📥 一键回传墨枢';
        statusSpan.textContent = resp?.ok ? `🎉 已落盘 ${chapterId} (${prose.length}字)` : `❌ 回传失败: ${resp?.error || ''}`;
      }
    );
  });

  bar.append(statusSpan, btnCopySys, btnWriteback);
  document.body.appendChild(bar);

  setInterval(() => {
    const badge = detectCurrentProjectBadge(cfg);
    if (badge) {
      chrome.runtime.sendMessage({ action: 'REPORT_PROJECT_BADGE', projectBadge: badge });
    }
  }, 6000);
}

function setAngularTextareaValue(el, text) {
  if (!el) return false;
  el.focus();
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
  if (nativeSetter) nativeSetter.call(el, text);
  else el.value = text;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

async function waitForSelector(selectors, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = queryFirst(selectors);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 350));
  }
  return null;
}

async function executePendingAutoJobIfAny(cfg) {
  const stored = await chrome.storage.local.get('inkloomActiveAutoJob');
  const job = stored?.inkloomActiveAutoJob;
  if (!job || !job.jobId) return;

  // Claim job immediately so no second tab executes it twice
  await chrome.storage.local.remove('inkloomActiveAutoJob');

  const statusEl = document.querySelector('#inkloom-aistudio-capsule span');
  const setStatus = (t) => {
    if (statusEl) statusEl.textContent = t;
  };

  try {
    setStatus(`⚡ 正在装填 ${job.chapterId} (${job.modelId || '4a'})…`);
    const promptBox = await waitForSelector(cfg.promptInputSelectors || ['textarea'], 18000);
    if (!promptBox) {
      throw new Error('未在 AI Studio 页面找到主输入框');
    }

    // Optional project badge guard if user configured allow/block keywords
    const badge = detectCurrentProjectBadge(cfg);
    if (job.forbidPaidProjectKeyword && badge && badge.includes(job.forbidPaidProjectKeyword)) {
      throw new Error(`当前选中的项目 (${badge}) 命中黑名单关键词 ${job.forbidPaidProjectKeyword}`);
    }
    if (job.requireFreeProjectKeyword && badge && !badge.includes(job.requireFreeProjectKeyword)) {
      throw new Error(`当前选中的项目 (${badge}) 未匹配白名单关键词 ${job.requireFreeProjectKeyword}`);
    }

    // Try filling System Instructions box if visible; otherwise merge cleanly into prompt input
    const sysBox = queryFirst(cfg.systemInstructionSelectors || []);
    if (sysBox && job.systemInstructions) {
      setAngularTextareaValue(sysBox, job.systemInstructions);
      setAngularTextareaValue(promptBox, job.userDynamicInput);
    } else {
      const combined = job.systemInstructions
        ? `${job.systemInstructions}\n\n${job.userDynamicInput}`
        : job.userDynamicInput;
      setAngularTextareaValue(promptBox, combined);
    }

    await new Promise((r) => setTimeout(r, 450));
    const runBtn = queryFirst(cfg.runButtonSelectors || ["button[aria-label*='Run']", 'ms-run-button button']);
    if (runBtn && !runBtn.disabled) {
      runBtn.click();
    } else {
      promptBox.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, metaKey: true, bubbles: true })
      );
    }

    setStatus(`✍️ 4a 正在创作 ${job.chapterId}…`);

    // Poll until model prose appears and settles for >= 3.6 seconds with no Stop button active
    const maxWaitMs = 210000;
    const startAt = Date.now();
    let lastLen = 0;
    let stableSince = 0;

    while (Date.now() - startAt < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 1200));
      const isGenerating = Boolean(
        document.querySelector("button[aria-label*='Stop'], ms-run-button button.stop, .generating-indicator")
      );
      const prose = extractLatestModelProse(cfg);
      if (prose.length > 300) {
        if (prose.length !== lastLen || isGenerating) {
          lastLen = prose.length;
          stableSince = Date.now();
          setStatus(`✍️ 生成中 (${prose.length} 字)…`);
        } else if (stableSince && Date.now() - stableSince >= 3600) {
          setStatus(`✅ ${job.chapterId} 完成 (${prose.length} 字)，正在回传…`);
          chrome.runtime.sendMessage({
            action: 'REPORT_AUTO_JOB_RESULT',
            jobId: job.jobId,
            content: prose,
            statusCode: 200,
          });
          return;
        }
      }
    }

    throw new Error('等待 AI Studio 生成完成超时');
  } catch (err) {
    setStatus(`❌ 自动任务中断: ${err.message}`);
    chrome.runtime.sendMessage({
      action: 'REPORT_AUTO_JOB_RESULT',
      jobId: job.jobId,
      error: err.message,
      statusCode: 500,
    });
  }
}

(async function init() {
  const cfg = await loadSelectors();
  mountInkLoomTopCapsule(cfg);
  watchSecurityAndQuotaSignals(cfg);
  void executePendingAutoJobIfAny(cfg);
})();
