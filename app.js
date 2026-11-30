(function () {
  'use strict';

  const DB_NAME = 'ai-wrongbook-db';
  const SETTINGS_KEY = 'ai-wrongbook-settings';
  let db = null;
  let toastTimer = null;
  let activeObjectUrls = [];

  const state = {
    sources: [],
    questions: [],
    settings: {},
    filters: { search: '', subject: '', kp: '', diff: '', status: '' }
  };

  const $ = function (sel, root) { return (root || document).querySelector(sel); };
  const $$ = function (sel, root) { return Array.from((root || document).querySelectorAll(sel)); };

  function uid() {
    return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2));
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function toast(message, type) {
    const root = $('#toast-root');
    root.innerHTML = '<div class="toast ' + (type || '') + '">' + esc(message) + '</div>';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { root.innerHTML = ''; }, 4500);
  }

  function openDB() {
    return new Promise(function (resolve, reject) {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        const d = req.result;
        if (!d.objectStoreNames.contains('sources')) d.createObjectStore('sources', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('questions')) d.createObjectStore('questions', { keyPath: 'id' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function txDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error); };
    });
  }

  function getAll(store) {
    return new Promise(function (resolve, reject) {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = function () { resolve(req.result || []); };
      req.onerror = function () { reject(req.error); };
    });
  }

  async function put(store, obj) {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(obj);
    await txDone(tx);
  }

  async function remove(store, id) {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(id);
    await txDone(tx);
  }

  async function clearStore(store) {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).clear();
    await txDone(tx);
  }

  async function refresh() {
    state.sources = await getAll('sources');
    state.questions = await getAll('questions');
    state.sources.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    state.questions.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  }

  function loadSettings() {
    const defaults = {
      ocrEngine: 'deepseek', ocrUrl: '', docUrl: '', aiEngine: 'deepseek', aiUrl: '',
      deepseekKey: '', deepseekBase: 'https://api.deepseek.com',
      ocrModel: 'deepseek-flash', aiModel: 'deepseek-chat'
    };
    try {
      return Object.assign(defaults, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
    } catch (e) {
      return defaults;
    }
  }

  function saveSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  }

  function renderMath(root) {
    if (!root) return;
    if (window.renderMathInElement && window.katex) {
      try {
        window.renderMathInElement(root, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '\\[', right: '\\]', display: true },
            { left: '$', right: '$', display: false },
            { left: '\\(', right: '\\)', display: false }
          ],
          throwOnError: false,
          ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code']
        });
        return;
      } catch (e) { /* fall through to plain fallback */ }
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(function (node) {
      const value = node.nodeValue || '';
      if (value.indexOf('$') < 0) return;
      const frag = document.createDocumentFragment();
      const re = /\$\$?[\s\S]+?\$\$?/g;
      let last = 0;
      let m;
      while ((m = re.exec(value)) !== null) {
        frag.appendChild(document.createTextNode(value.slice(last, m.index)));
        const code = document.createElement('code');
        code.className = 'math-fallback';
        code.textContent = m[0];
        frag.appendChild(code);
        last = m.index + m[0].length;
      }
      frag.appendChild(document.createTextNode(value.slice(last)));
      if (node.parentNode) node.parentNode.replaceChild(frag, node);
    });
  }

  function openModal(title, bodyHtml, footHtml, onMount) {
    closeModal();
    const root = $('#modal-root');
    root.innerHTML = '<div class="modal-backdrop"><div class="modal">' +
      '<div class="modal-head"><h3>' + esc(title) + '</h3><button class="modal-close" aria-label="关闭">×</button></div>' +
      '<div class="modal-body">' + bodyHtml + '</div>' +
      (footHtml ? '<div class="modal-foot">' + footHtml + '</div>' : '') +
      '</div></div>';
    $('.modal-close', root).onclick = closeModal;
    $('.modal-backdrop', root).addEventListener('click', function (e) {
      if (e.target.classList.contains('modal-backdrop')) closeModal();
    });
    if (onMount) onMount(root);
  }

  function closeModal() {
    activeObjectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    activeObjectUrls = [];
    $('#modal-root').innerHTML = '';
  }

  function confirmModal(title, message, onYes, yesLabel) {
    openModal(title,
      '<p>' + esc(message) + '</p>',
      '<button class="btn" data-x>取消</button><button class="btn danger" data-y>' + esc(yesLabel || '确定') + '</button>',
      function (root) {
        $('[data-x]', root).onclick = closeModal;
        $('[data-y]', root).onclick = async function () {
          closeModal();
          try { await onYes(); } catch (e) { toast(e.message || String(e), 'err'); }
        };
      });
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  const VIEW_TITLES = {
    import: ['导入中心', '所有格式统一进入识别流程，题目自动拆分并归类'],
    questions: ['错题库', '按知识点、学科、难度筛选与手工编辑'],
    knowledge: ['知识点地图', '学科 › 章节 › 知识点的自动分类树'],
    sources: ['源输入库', '原始文件与识别原文留底，随时调取'],
    stats: ['复习与统计', '定位薄弱知识点，安排复习优先级'],
    settings: ['接口与设置', 'OCR 与 AI 均为可插拔接口，随时接入真实服务']
  };

  function switchView(view) {
    $$('.nav-item').forEach(function (b) { b.classList.toggle('active', b.dataset.view === view); });
    $$('.view').forEach(function (v) { v.classList.toggle('active', v.id === 'view-' + view); });
    const t = VIEW_TITLES[view] || VIEW_TITLES.import;
    $('#page-title').textContent = t[0];
    $('#page-desc').textContent = t[1];
    if (view === 'stats') renderStats();
  }

  function detectType(name, mime) {
    const n = String(name || '').toLowerCase();
    if (n.endsWith('.pdf') || mime === 'application/pdf') return 'pdf';
    if (/\.(ppt|pptx)$/.test(n)) return 'ppt';
    if (/\.(doc|docx)$/.test(n)) return 'word';
    if (/\.(png|jpe?g|webp|bmp|gif)$/.test(n)) return 'image';
    if (/\.(md|markdown)$/.test(n)) return 'markdown';
    return 'text';
  }

  const TYPE_LABEL = { pdf: 'PDF', ppt: 'PPT', word: 'Word', image: '图片', markdown: 'Markdown', text: '文字' };
  const OCR_STATUS = {
    pending: ['待识别', 'gray'], processing: ['识别中', 'amber'], done: ['已识别', 'green'],
    manual: ['待人工粘贴', 'amber'], direct: ['直接分题', 'green'], error: ['识别失败', 'red']
  };

  function renderCounts() {
    $('#nav-q-count').textContent = state.questions.length;
    $('#nav-s-count').textContent = state.sources.length;
    $('#top-stat').textContent = state.questions.length + ' 道题 · ' + state.sources.length + ' 份源输入';
  }

  function renderQueue() {
    const box = $('#import-queue');
    if (!state.sources.length) {
      box.innerHTML = '<div class="empty">还没有导入记录</div>';
      return;
    }
    box.innerHTML = state.sources.slice(0, 8).map(function (s) {
      const st = OCR_STATUS[s.ocrStatus] || ['未知', 'gray'];
      return '<div class="queue-item">' +
        '<span class="tag">' + esc(TYPE_LABEL[s.type] || s.type) + '</span>' +
        '<span class="name" title="' + esc(s.name) + '">' + esc(s.name) + '</span>' +
        '<span class="tag ' + st[1] + '">' + st[0] + '</span>' +
        '<button class="icon-btn" data-act="review" data-id="' + s.id + '">查看文本</button>' +
        '<button class="icon-btn" data-act="ai" data-id="' + s.id + '">分题</button>' +
        '</div>';
    }).join('');
  }

  async function addFileSource(file) {
    const type = detectType(file.name, file.type);
    const source = {
      id: uid(), name: file.name || '未命名文件', type: type,
      route: (type === 'text' || type === 'markdown') ? 'direct' : 'ocr',
      mime: file.type || '', size: file.size, blob: file, rawText: '',
      ocrStatus: (type === 'text' || type === 'markdown') ? 'direct' : 'pending',
      createdAt: Date.now(), updatedAt: Date.now()
    };
    await put('sources', source);
    return source;
  }

  async function handleFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    const created = [];
    for (const file of list) {
      try { created.push(await addFileSource(file)); }
      catch (e) { toast('保存失败：' + file.name + ' ' + e.message, 'err'); }
    }
    await refresh();
    renderAll();
    toast('已保存 ' + created.length + ' 份源输入，开始识别');
    for (const source of created) {
      if (source.route === 'ocr') await runOCR(source.id, true);
    }
    await refresh();
    renderAll();
  }

  async function runOCR(id, silent) {
    const source = state.sources.find(function (s) { return s.id === id; });
    if (!source) return;
    source.ocrStatus = 'processing';
    source.ocrError = '';
    await put('sources', source);
    await refresh();
    renderAll();
    try {
      if (!source.blob) throw new Error('源输入未随导出保存，无法识别；请重新上传原件或在文本中粘贴识别结果。');
      const opts = Object.assign({}, state.settings, {
        onProgress: function (m) {
          if (m && m.stage === 'render' && !silent) toast('正在渲染第 ' + m.page + '/' + m.total + ' 页');
        }
      });
      let images = [];
      if (source.route === 'ocr') {
        if (source.type === 'image') images = [source.blob];
        else images = await EOCR.documentToImages(source.blob, opts);
        const texts = [];
        for (const img of images) {
          const result = await EOCR.recognize(img, opts);
          texts.push(result.text || '');
        }
        source.rawText = texts.join('\n\n');
        source.pageCount = images.length;
        source.ocrEngine = opts.ocrEngine;
        source.ocrStatus = texts.some(function (t) { return t.trim(); }) ? 'done' : 'manual';
      } else {
        source.ocrStatus = 'direct';
      }
    } catch (e) {
      source.ocrStatus = 'error';
      source.ocrError = e.message || String(e);
      if (!silent) toast('识别失败：' + source.ocrError, 'err');
    }
    source.updatedAt = Date.now();
    await put('sources', source);
    await refresh();
    renderAll();
    return source;
  }

  function openOcrReview(id) {
    const source = state.sources.find(function (s) { return s.id === id; });
    if (!source) return;
    const st = OCR_STATUS[source.ocrStatus] || ['未知', 'gray'];
    const body =
      '<div class="card-head"><h2>' + esc(source.name) + '</h2><span class="tag ' + st[1] + '">' + st[0] + '</span></div>' +
      (source.ocrError ? '<p class="hint" style="color:var(--red)">' + esc(source.ocrError) + '</p>' : '') +
      '<label class="field-label">识别文本（可直接修改；修改后保存即作为分题输入）</label>' +
      '<textarea class="textarea tall" id="ocr-text" placeholder="若引擎为手工录入，请在此粘贴 OCR 识别结果">' + esc(source.rawText || '') + '</textarea>' +
      '<div class="route-row">' +
      '<span class="route-chip">路线：' + (source.route === 'ocr' ? 'OCR 识别' : '直接分题') + '</span>' +
      (source.pageCount ? '<span class="route-chip">页面/图片数：' + source.pageCount + '</span>' : '') +
      '<span class="route-chip">关联题目：' + state.questions.filter(function (q) { return q.sourceId === id; }).length + ' 道</span>' +
      '</div>';
    const foot =
      '<button class="btn" data-act="rerun">重新识别</button>' +
      '<button class="btn" data-act="save">仅保存文本</button>' +
      '<button class="btn primary" data-act="saveai">保存并 AI 分题</button>';
    openModal('源输入 · ' + TYPE_LABEL[source.type], body, foot, function (root) {
      $('[data-act="rerun"]', root).onclick = async function () {
        closeModal();
        await runOCR(id, false);
        openOcrReview(id);
      };
      $('[data-act="save"]', root).onclick = async function () {
        source.rawText = $('#ocr-text', root).value;
        source.ocrStatus = source.rawText.trim() ? 'done' : 'manual';
        source.updatedAt = Date.now();
        await put('sources', source);
        await refresh();
        renderAll();
        closeModal();
        toast('识别文本已保存');
      };
      $('[data-act="saveai"]', root).onclick = async function () {
        const text = $('#ocr-text', root).value;
        source.rawText = text;
        source.ocrStatus = text.trim() ? 'done' : 'manual';
        await put('sources', source);
        await refresh();
        closeModal();
        await runAI(id, text);
      };
    });
    renderMath($('#modal-root'));
  }

  async function runAI(id, textOverride) {
    const source = state.sources.find(function (s) { return s.id === id; });
    if (!source) return;
    const text = textOverride == null ? source.rawText : textOverride;
    if (!text || !text.trim()) {
      toast('该源输入还没有可用文本，请先完成 OCR 或粘贴识别结果', 'err');
      openOcrReview(id);
      return;
    }
    try {
      const questions = await EAI.run(state.settings.aiEngine, text, state.settings);
      if (!questions || !questions.length) {
        toast('没有识别到题目，请检查文本中的题号格式', 'err');
        return;
      }
      for (const q of questions) {
        if (!q.stem || !q.stem.trim()) continue;
        await put('questions', {
          id: uid(),
          stem: q.stem.trim(),
          options: q.options || [],
          answer: q.answer || '',
          explanation: q.explanation || '',
          knowledgePoints: q.knowledgePoints && q.knowledgePoints.length ? q.knowledgePoints : ['未分类 > 待人工归类'],
          subject: q.subject || '未分类',
          chapter: q.chapter || '',
          qtype: q.qtype || '主观题',
          difficulty: q.difficulty || '中等',
          errorReason: q.errorReason || '',
          sourceId: id,
          sourceRef: { name: source.name, page: '', excerpt: q.stem.slice(0, 60) },
          mastered: false,
          reviewCount: 0,
          createdAt: Date.now() + Math.random(),
          updatedAt: Date.now()
        });
      }
      source.aiStatus = 'done';
      source.updatedAt = Date.now();
      await put('sources', source);
      await refresh();
      renderAll();
      toast('已从该源输入生成 ' + questions.length + ' 道错题草稿，请校对知识点');
    } catch (e) {
      toast('AI 分题失败：' + (e.message || String(e)), 'err');
    }
  }

  function pasteImport() {
    const title = $('#paste-title').value.trim() || ('文字输入 ' + new Date().toLocaleString('zh-CN'));
    const text = $('#paste-text').value;
    if (!text.trim()) { toast('请先粘贴题目内容', 'err'); return; }
    const source = {
      id: uid(), name: title, type: 'markdown', route: 'direct',
      mime: 'text/plain', size: text.length, blob: new Blob([text], { type: 'text/plain' }),
      rawText: text, ocrStatus: 'direct', createdAt: Date.now(), updatedAt: Date.now()
    };
    (async function () {
      await put('sources', source);
      await refresh();
      renderAll();
      $('#paste-title').value = '';
      $('#paste-text').value = '';
      await runAI(source.id, text);
      switchView('questions');
    })();
  }

  const SAMPLE = String.raw`## 二次函数与三角函数专项练习
1. 已知二次函数 $f(x)=x^2-2x+3$，求 $f(x)$ 的最小值，并写出取得最小值时 $x$ 的值。
A. 1   B. 2   C. 3   D. 4
答案：B
解析：$f(x)=(x-1)^2+2$，当 $x=1$ 时取得最小值 $2$。
2. 设 $a>0,\ b>0$，且 $a+b=1$，求 $\frac{1}{a}+\frac{1}{b}$ 的最小值。
答案：$4$
解析：$\frac{1}{a}+\frac{1}{b}=\frac{a+b}{ab}=\frac{1}{ab}$，又 $ab\le \frac{1}{4}$，故最小值为 $4$。
3. 已知函数 $f(x)=\sin x+\cos x$，求 $f(x)$ 的最大值及最小正周期。
答案：最大值 $\sqrt{2}$，最小正周期 $2\pi$
解析：$f(x)=\sqrt{2}\sin\left(x+\frac{\pi}{4}\right)$。
`;

  async function loadSample() {
    const source = {
      id: uid(), name: '示例：二次函数与三角函数.md', type: 'markdown', route: 'direct',
      mime: 'text/markdown', size: SAMPLE.length, blob: new Blob([SAMPLE], { type: 'text/markdown' }),
      rawText: SAMPLE, ocrStatus: 'direct', createdAt: Date.now(), updatedAt: Date.now()
    };
    await put('sources', source);
    await refresh();
    renderAll();
    await runAI(source.id, SAMPLE);
    switchView('questions');
  }

  function filteredQuestions() {
    const f = state.filters;
    return state.questions.filter(function (q) {
      if (f.subject && q.subject !== f.subject) return false;
      if (f.kp && (q.knowledgePoints || []).indexOf(f.kp) < 0) return false;
      if (f.diff && q.difficulty !== f.diff) return false;
      if (f.status === 'mastered' && !q.mastered) return false;
      if (f.status === 'todo' && q.mastered) return false;
      if (f.search) {
        const src = state.sources.find(function (s) { return s.id === q.sourceId; });
        const hay = [q.stem, q.answer, q.explanation, (q.knowledgePoints || []).join(' '), src ? src.name : ''].join(' ');
        if (hay.toLowerCase().indexOf(f.search.toLowerCase()) < 0) return false;
      }
      return true;
    });
  }

  function questionCard(q, index) {
    const options = (q.options || []).map(function (o) {
      return '<div class="q-option"><b>' + esc(o.key) + '.</b><span>' + esc(o.text) + '</span></div>';
    }).join('');
    const tags = (q.knowledgePoints || []).map(function (k) {
      return '<span class="tag">' + esc(k) + '</span>';
    }).join('');
    const source = state.sources.find(function (s) { return s.id === q.sourceId; });
    const diffClass = q.difficulty === '较难' ? 'red' : (q.difficulty === '容易' ? 'green' : 'amber');
    return '<article class="q-card" data-id="' + esc(q.id) + '">' +
      '<div class="q-top"><span class="q-no">#' + (index + 1) + '</span>' +
      '<span class="tag gray">' + esc(q.subject || '未分类') + '</span>' +
      '<span class="tag ' + diffClass + '">' + esc(q.difficulty || '中等') + '</span>' +
      (q.mastered ? '<span class="tag green">已掌握</span>' : '') + tags + '</div>' +
      '<div class="q-stem">' + esc(q.stem) + '</div>' +
      (options ? '<div class="q-options">' + options + '</div>' : '') +
      '<details class="q-detail"><summary>查看答案与解析</summary><div class="detail-body">' +
      '<div><span class="detail-label">答案：</span>' + esc(q.answer || '—') + '</div>' +
      '<div><span class="detail-label">解析：</span>' + esc(q.explanation || '—') + '</div>' +
      (q.errorReason ? '<div><span class="detail-label">错因：</span>' + esc(q.errorReason) + '</div>' : '') +
      '</div></details>' +
      '<div class="q-foot"><span class="muted">' + (source ? '来源：' + esc(source.name) : '手工添加') + '</span><span class="spacer"></span>' +
      (source ? '<button class="icon-btn" data-act="source" data-id="' + esc(q.sourceId) + '">调取源输入</button>' : '') +
      '<button class="icon-btn" data-act="master" data-id="' + esc(q.id) + '">' + (q.mastered ? '取消掌握' : '标记掌握') + '</button>' +
      '<button class="icon-btn" data-act="edit" data-id="' + esc(q.id) + '">编辑</button>' +
      '<button class="icon-btn danger" data-act="delete" data-id="' + esc(q.id) + '">删除</button>' +
      '</div></article>';
  }

  function renderQuestions() {
    const list = filteredQuestions();
    $('#q-count').textContent = '共 ' + list.length + ' 道题';
    const box = $('#question-list');
    box.innerHTML = list.length ? list.map(questionCard).join('') : '<div class="card"><div class="empty">没有符合条件的题目。可导入材料或手工添加。</div></div>';
    renderMath(box);
  }

  function populateFilterOptions() {
    const subjects = Array.from(new Set(state.questions.map(function (q) { return q.subject || '未分类'; }))).sort();
    const points = Array.from(new Set(state.questions.reduce(function (acc, q) { return acc.concat(q.knowledgePoints || []); }, []))).sort();
    [['#q-subject', '全部学科', subjects, 'subject'], ['#q-kp', '全部知识点', points, 'kp']].forEach(function (cfg) {
      const el = $(cfg[0]);
      const current = state.filters[cfg[3]];
      el.innerHTML = '<option value="">' + cfg[1] + '</option>' + cfg[2].map(function (v) {
        return '<option value="' + esc(v) + '"' + (v === current ? ' selected' : '') + '>' + esc(v) + '</option>';
      }).join('');
    });
  }

  function renderKnowledge() {
    const tree = {};
    state.questions.forEach(function (q) {
      (q.knowledgePoints || []).forEach(function (kp) {
        const parts = kp.split(' > ');
        const subject = parts[0] || '未分类';
        const chapter = parts[1] || '其他';
        const point = parts.slice(2).join(' > ') || kp;
        tree[subject] = tree[subject] || {};
        tree[subject][chapter] = tree[subject][chapter] || {};
        tree[subject][chapter][point] = (tree[subject][chapter][point] || 0) + 1;
      });
    });
    const keys = Object.keys(tree).sort();
    const box = $('#knowledge-tree');
    if (!keys.length) { box.innerHTML = '<div class="empty">还没有知识点，导入题目后会自动生成</div>'; return; }
    box.innerHTML = keys.map(function (subject) {
      const chapters = Object.keys(tree[subject]).sort().map(function (chapter) {
        const points = Object.keys(tree[subject][chapter]).sort().map(function (point) {
          return '<button class="kp-point" data-kp="' + esc([subject, chapter, point].join(' > ')) + '">' + esc(point) + ' · ' + tree[subject][chapter][point] + '</button>';
        }).join('');
        return '<div class="kp-chapter"><div class="kp-title">' + esc(chapter) + '</div><div class="kp-points">' + points + '</div></div>';
      }).join('');
      const total = Object.keys(tree[subject]).reduce(function (a, c) {
        return a + Object.keys(tree[subject][c]).reduce(function (b, p) { return b + tree[subject][c][p]; }, 0);
      }, 0);
      return '<div class="kp-subject"><div class="kp-title">' + esc(subject) + ' · ' + total + ' 题</div>' + chapters + '</div>';
    }).join('');
  }

  function renderSources() {
    const box = $('#source-list');
    if (!state.sources.length) {
      box.innerHTML = '<div class="empty">还没有源输入。文件、文字与 Markdown 导入后都会留底在这里。</div>';
      return;
    }
    box.innerHTML = state.sources.map(function (s) {
      const st = OCR_STATUS[s.ocrStatus] || ['未知', 'gray'];
      const linked = state.questions.filter(function (q) { return q.sourceId === s.id; }).length;
      const routeTag = s.route === 'ocr' ? '<span class="tag amber">OCR 路径</span>' : '<span class="tag green">直接分题</span>';
      return '<div class="source-item" data-id="' + esc(s.id) + '">' +
        '<div class="source-icon">' + esc(TYPE_LABEL[s.type] || '文件') + '</div>' +
        '<div class="source-main"><div class="source-name">' + esc(s.name) + '</div>' +
        '<div class="source-meta">' + new Date(s.createdAt || Date.now()).toLocaleString('zh-CN') + ' · ' +
        ((s.size || 0) / 1024).toFixed(1) + ' KB · 关联 ' + linked + ' 道题</div>' +
        '<div class="source-actions">' + routeTag + '<span class="tag ' + st[1] + '">' + st[0] + '</span>' +
        '<button class="icon-btn" data-act="preview">查看原文</button>' +
        '<button class="icon-btn" data-act="text">识别文本</button>' +
        (s.route === 'ocr' ? '<button class="icon-btn" data-act="rerun">重新识别</button>' : '') +
        '<button class="icon-btn" data-act="ai">AI 分题</button>' +
        (s.blob ? '<button class="icon-btn" data-act="download">下载原件</button>' : '') +
        '<button class="icon-btn danger" data-act="delete">删除</button>' +
        '</div></div></div>';
    }).join('');
  }

  function renderStats() {
    const total = state.questions.length;
    const mastered = state.questions.filter(function (q) { return q.mastered; }).length;
    const todo = total - mastered;
    $('#stat-cards').innerHTML = [
      ['题目总数', total], ['已掌握', mastered], ['待复习', todo], ['源输入', state.sources.length]
    ].map(function (row) {
      return '<div class="stat-card"><div class="stat-num">' + row[1] + '</div><div class="stat-label">' + row[0] + '</div></div>';
    }).join('');

    const counts = {};
    state.questions.forEach(function (q) {
      if (q.mastered) return;
      (q.knowledgePoints || []).forEach(function (k) { counts[k] = (counts[k] || 0) + 1; });
    });
    const weak = Object.keys(counts).map(function (k) { return { k: k, n: counts[k] }; }).sort(function (a, b) { return b.n - a.n; }).slice(0, 8);
    const max = weak.length ? weak[0].n : 1;
    $('#weak-list').innerHTML = weak.length ? weak.map(function (w) {
      return '<div class="bar-row"><div class="bar-head"><span>' + esc(w.k) + '</span><span>' + w.n + ' 题</span></div>' +
        '<div class="bar-track"><div class="bar-fill" style="width:' + Math.round(w.n / max * 100) + '%"></div></div></div>';
    }).join('') : '<div class="empty">暂无待复习题目</div>';

    const queue = state.questions.filter(function (q) { return !q.mastered; }).slice(0, 10);
    $('#review-list').innerHTML = queue.length ? queue.map(function (q) {
      return '<div class="review-item"><span class="tag gray">' + esc(q.subject || '未分类') + '</span>' +
        '<span class="t" title="' + esc(q.stem) + '">' + esc(q.stem.slice(0, 46)) + '</span>' +
        '<button class="link-btn" data-act="review" data-id="' + esc(q.id) + '">复习</button></div>';
    }).join('') : '<div class="empty">全部题目已掌握</div>';
  }

  function renderAll() {
    renderCounts();
    renderQueue();
    populateFilterOptions();
    renderQuestions();
    renderKnowledge();
    renderSources();
    renderStats();
  }

  function openEditor(question) {
    const isNew = !question;
    const q = question || {
      stem: '', options: [], answer: '', explanation: '', knowledgePoints: [],
      subject: '', chapter: '', qtype: '选择题', difficulty: '中等', errorReason: '',
      sourceId: '', sourceRef: {}
    };
    const sourceOptions = '<option value="">无源输入</option>' + state.sources.map(function (s) {
      return '<option value="' + esc(s.id) + '"' + (s.id === q.sourceId ? ' selected' : '') + '>' + esc(s.name) + '</option>';
    }).join('');
    const optionsText = (q.options || []).map(function (o) { return o.key + '. ' + o.text; }).join('\n');
    const body =
      '<div class="modal-grid">' +
      '<div><label class="field-label">题干（支持 $公式$）</label><textarea class="textarea" id="f-stem" rows="6">' + esc(q.stem) + '</textarea></div>' +
      '<div><label class="field-label">选项（每行一个，如 A. 内容）</label><textarea class="textarea" id="f-options" rows="6">' + esc(optionsText) + '</textarea></div>' +
      '<div><label class="field-label">答案</label><textarea class="textarea" id="f-answer" rows="3">' + esc(q.answer) + '</textarea></div>' +
      '<div><label class="field-label">解析</label><textarea class="textarea" id="f-explain" rows="3">' + esc(q.explanation) + '</textarea></div>' +
      '<div><label class="field-label">知识点（多个用逗号分隔）</label><input class="input" id="f-kp" value="' + esc((q.knowledgePoints || []).join('，')) + '" placeholder="数学 > 函数 > 二次函数"></div>' +
      '<div><label class="field-label">错因</label><input class="input" id="f-reason" value="' + esc(q.errorReason) + '"></div>' +
      '<div><label class="field-label">学科</label><input class="input" id="f-subject" value="' + esc(q.subject) + '"></div>' +
      '<div><label class="field-label">章节</label><input class="input" id="f-chapter" value="' + esc(q.chapter) + '"></div>' +
      '<div><label class="field-label">题型</label><select class="select" id="f-type">' +
      ['选择题', '填空题', '计算题', '证明题', '简答题', '主观题'].map(function (t) {
        return '<option' + (t === q.qtype ? ' selected' : '') + '>' + t + '</option>';
      }).join('') + '</select></div>' +
      '<div><label class="field-label">难度</label><select class="select" id="f-diff">' +
      ['容易', '中等', '较难'].map(function (t) {
        return '<option' + (t === q.difficulty ? ' selected' : '') + '>' + t + '</option>';
      }).join('') + '</select></div>' +
      '<div><label class="field-label">关联源输入</label><select class="select" id="f-source">' + sourceOptions + '</select></div>' +
      '<div><label class="field-label">来源页码 / 位置</label><input class="input" id="f-loc" value="' + esc((q.sourceRef || {}).page || '') + '"></div>' +
      '</div>' +
      '<div class="form-actions">' +
      '<button type="button" class="btn sm" data-ins="$">插入 $…$</button>' +
      '<button type="button" class="btn sm" data-ins="$$">插入 $$…$$</button>' +
      '<button type="button" class="btn sm" data-ins="frac">插入 \\frac{}{}</button>' +
      '<button type="button" class="btn sm" data-ins="sqrt">插入 \\sqrt{}</button>' +
      '<span class="muted small">公式按钮插入到最近编辑的文本框</span></div>' +
      '<div class="preview-box" id="editor-preview"></div>';
    const foot =
      '<button class="btn" data-x>取消</button><button class="btn primary" data-y>' + (isNew ? '添加题目' : '保存修改') + '</button>';

    openModal(isNew ? '手工添加题目' : '编辑题目', body, foot, function (root) {
      let lastTextarea = $('#f-stem', root);
      $$('textarea', root).forEach(function (t) {
        t.addEventListener('focus', function () { lastTextarea = t; });
        t.addEventListener('input', updatePreview);
      });
      function updatePreview() {
        const stem = $('#f-stem', root).value || '（题干为空）';
        const opts = $('#f-options', root).value.split('\n').filter(Boolean).map(function (o) {
          return '<div class="q-option">' + esc(o) + '</div>';
        }).join('');
        $('#editor-preview', root).innerHTML = '<div class="q-stem">' + esc(stem) + '</div><div class="q-options">' + opts + '</div>' +
          '<div class="detail-body"><span class="detail-label">答案：</span>' + esc($('#f-answer', root).value) + '</div>' +
          '<div class="detail-body"><span class="detail-label">解析：</span>' + esc($('#f-explain', root).value) + '</div>';
        renderMath($('#editor-preview', root));
      }
      $$('[data-ins]', root).forEach(function (btn) {
        btn.onclick = function () {
          const mode = btn.dataset.ins;
          let text = '';
          if (mode === '$') text = '$x^2$';
          else if (mode === '$$') text = '$$\\frac{a}{b}$$';
          else if (mode === 'frac') text = '\\frac{}{}';
          else text = '\\sqrt{}';
          const t = lastTextarea;
          const start = t.selectionStart;
          const end = t.selectionEnd;
          t.value = t.value.slice(0, start) + text + t.value.slice(end);
          t.focus();
          t.selectionStart = t.selectionEnd = start + text.length;
          updatePreview();
        };
      });
      $('[data-x]', root).onclick = closeModal;
      $('[data-y]', root).onclick = async function () {
        const stem = $('#f-stem', root).value.trim();
        if (!stem) { toast('题干不能为空', 'err'); return; }
        const optionLines = $('#f-options', root).value.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
        const options = optionLines.map(function (line, i) {
          const m = line.match(/^\s*([A-Da-d])\s*[.、．)）:：]\s*(.*)$/);
          return m ? { key: m[1].toUpperCase(), text: m[2] } : { key: String.fromCharCode(65 + i), text: line };
        });
        const kps = $('#f-kp', root).value.split(/[,，;；]/).map(function (s) { return s.trim(); }).filter(Boolean);
        if (!kps.length) kps.push('未分类 > 待人工归类');
        const sourceId = $('#f-source', root).value;
        const oldRef = (q.sourceRef || {});
        const source = state.sources.find(function (s) { return s.id === sourceId; });
        const record = {
          id: q.id || uid(),
          stem: stem,
          options: options,
          answer: $('#f-answer', root).value,
          explanation: $('#f-explain', root).value,
          knowledgePoints: kps,
          subject: $('#f-subject', root).value.trim() || kps[0].split(' > ')[0],
          chapter: $('#f-chapter', root).value.trim(),
          qtype: $('#f-type', root).value,
          difficulty: $('#f-diff', root).value,
          errorReason: $('#f-reason', root).value,
          sourceId: sourceId,
          sourceRef: { name: source ? source.name : '', page: $('#f-loc', root).value, excerpt: oldRef.excerpt || stem.slice(0, 60) },
          mastered: !!q.mastered,
          reviewCount: q.reviewCount || 0,
          createdAt: q.createdAt || Date.now(),
          updatedAt: Date.now()
        };
        await put('questions', record);
        await refresh();
        renderAll();
        closeModal();
        toast(isNew ? '题目已添加' : '题目已更新');
      };
      updatePreview();
    });
  }

  function openSourcePreview(id) {
    const s = state.sources.find(function (x) { return x.id === id; });
    if (!s) return;
    let media = '';
    if (s.blob && s.type === 'image') {
      const url = URL.createObjectURL(s.blob);
      activeObjectUrls.push(url);
      media = '<img src="' + url + '" style="max-width:100%;border-radius:8px;border:1px solid var(--border)">';
    } else if (s.blob && s.type === 'pdf') {
      const url = URL.createObjectURL(s.blob);
      activeObjectUrls.push(url);
      media = '<a class="btn ghost" href="' + url + '" target="_blank" rel="noopener">在新标签打开 PDF 原件</a>';
    } else if (s.blob) {
      media = '<button class="btn ghost" data-act="download">下载原件（' + esc(TYPE_LABEL[s.type]) + '）</button>';
    } else {
      media = '<p class="hint">该源输入未包含原始附件（可能来自 JSON 导入）。</p>';
    }
    const linked = state.questions.filter(function (q) { return q.sourceId === id; });
    const body = '<div class="card-head"><h2>' + esc(s.name) + '</h2><span class="tag">' + esc(TYPE_LABEL[s.type]) + '</span></div>' +
      '<div class="source-meta">导入时间：' + new Date(s.createdAt).toLocaleString('zh-CN') + ' · ' +
      '处理路径：' + (s.route === 'ocr' ? 'OCR（不解析文档文本）' : '直接分题') + ' · 关联题目：' + linked.length + '</div>' +
      '<div style="margin-top:14px">' + media + '</div>' +
      '<label class="field-label">留底文本</label><pre style="white-space:pre-wrap;word-break:break-word;background:#fbfcff;border:1px solid var(--border);border-radius:8px;padding:12px">' + esc(s.rawText || '（暂无文本）') + '</pre>';
    const foot = '<button class="btn" data-act="close">关闭</button><button class="btn primary" data-act="goto">查看关联题目</button>';
    openModal('源输入原文', body, foot, function (root) {
      $('[data-act="close"]', root).onclick = closeModal;
      $('[data-act="goto"]', root).onclick = function () {
        closeModal();
        state.filters.kp = '';
        state.filters.search = s.name;
        $('#q-search').value = s.name;
        renderQuestions();
        switchView('questions');
      };
      const d = $('[data-act="download"]', root);
      if (d) d.onclick = function () { downloadBlob(s.blob, s.name); };
    });
  }

  function populateSettingsUI() {
    const ocrSelect = $('#set-ocr-engine');
    const aiSelect = $('#set-ai-engine');
    ocrSelect.innerHTML = EOCR.list().map(function (o) {
      return '<option value="' + o.key + '"' + (o.key === state.settings.ocrEngine ? ' selected' : '') + '>' + esc(o.label) + '</option>';
    }).join('');
    aiSelect.innerHTML = EAI.list().map(function (o) {
      return '<option value="' + o.key + '"' + (o.key === state.settings.aiEngine ? ' selected' : '') + '>' + esc(o.label) + '</option>';
    }).join('');
    $('#set-ocr-url').value = state.settings.ocrUrl || '';
    $('#set-doc-url').value = state.settings.docUrl || '';
    $('#set-ai-url').value = state.settings.aiUrl || '';
    $('#set-deepseek-key').value = state.settings.deepseekKey || '';
    $('#set-deepseek-base').value = state.settings.deepseekBase || 'https://api.deepseek.com';
    $('#set-ocr-model').value = state.settings.ocrModel || 'deepseek-flash';
    $('#set-ai-model').value = state.settings.aiModel || 'deepseek-chat';
  }

  function exportJson() {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      note: '为控制体积，导出不包含源附件 Blob；原文文本保留。附件请从源输入库单个下载。',
      questions: state.questions,
      sources: state.sources.map(function (s) {
        const copy = Object.assign({}, s);
        delete copy.blob;
        return copy;
      })
    };
    downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), 'AI错题本-导出.json');
  }

  function exportMarkdown() {
    const groups = {};
    state.questions.forEach(function (q) {
      (q.knowledgePoints || ['未分类']).forEach(function (kp) {
        groups[kp] = groups[kp] || [];
        groups[kp].push(q);
      });
    });
    let md = '# AI 智能错题本\n\n导出时间：' + new Date().toLocaleString('zh-CN') + '\n\n';
    Object.keys(groups).sort().forEach(function (kp) {
      md += '## ' + kp + '\n\n';
      groups[kp].forEach(function (q, i) {
        md += '### ' + (i + 1) + '. ' + q.stem + '\n\n';
        if ((q.options || []).length) md += q.options.map(function (o) { return '- ' + o.key + '. ' + o.text; }).join('\n') + '\n\n';
        md += '**答案**：' + (q.answer || '—') + '\n\n**解析**：' + (q.explanation || '—') + '\n\n';
        if (q.errorReason) md += '**错因**：' + q.errorReason + '\n\n';
      });
    });
    downloadBlob(new Blob([md], { type: 'text/markdown;charset=utf-8' }), 'AI错题本.md');
  }

  async function importJson(file) {
    try {
      const data = JSON.parse(await file.text());
      const questions = data.questions || [];
      const sources = data.sources || [];
      for (const s of sources) {
        if (!state.sources.some(function (x) { return x.id === s.id; })) {
          await put('sources', Object.assign({}, s, { blob: null }));
        }
      }
      for (const q of questions) {
        if (!state.questions.some(function (x) { return x.id === q.id; })) await put('questions', q);
      }
      await refresh();
      renderAll();
      toast('已导入 ' + questions.length + ' 道题、' + sources.length + ' 份源输入记录');
    } catch (e) {
      toast('导入失败：' + (e.message || String(e)), 'err');
    }
  }

  function bindEvents() {
    $$('.nav-item').forEach(function (b) { b.onclick = function () { switchView(b.dataset.view); }; });
    $('#btn-quick-add').onclick = function () { openEditor(null); };
    $('#btn-sample').onclick = loadSample;
    $('#btn-paste-import').onclick = pasteImport;

    const dropzone = $('#dropzone');
    const fileInput = $('#file-input');
    dropzone.onclick = function () { fileInput.click(); };
    fileInput.onchange = function () { handleFiles(fileInput.files); fileInput.value = ''; };
    ['dragenter', 'dragover'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) { e.preventDefault(); dropzone.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) { e.preventDefault(); dropzone.classList.remove('drag'); });
    });
    dropzone.addEventListener('drop', function (e) { handleFiles(e.dataTransfer.files); });

    $('#import-queue').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      if (btn.dataset.act === 'review') openOcrReview(btn.dataset.id);
      if (btn.dataset.act === 'ai') runAI(btn.dataset.id);
    });

    [['#q-search', 'search'], ['#q-subject', 'subject'], ['#q-kp', 'kp'], ['#q-diff', 'diff'], ['#q-status', 'status']].forEach(function (cfg) {
      $(cfg[0]).addEventListener('input', function () {
        state.filters[cfg[1]] = this.value;
        renderQuestions();
      });
      $(cfg[0]).addEventListener('change', function () {
        state.filters[cfg[1]] = this.value;
        renderQuestions();
      });
    });
    $('#btn-clear-filter').onclick = function () {
      state.filters = { search: '', subject: '', kp: '', diff: '', status: '' };
      $('#q-search').value = '';
      ['#q-subject', '#q-kp', '#q-diff', '#q-status'].forEach(function (s) { $(s).value = ''; });
      renderQuestions();
    };

    $('#question-list').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const card = btn.closest('.q-card');
      const id = btn.dataset.id || (card && card.dataset.id);
      const q = state.questions.find(function (x) { return x.id === id; });
      const act = btn.dataset.act;
      if (act === 'edit' && q) openEditor(q);
      if (act === 'source') openSourcePreview(btn.dataset.id);
      if (act === 'master' && q) {
        q.mastered = !q.mastered;
        q.updatedAt = Date.now();
        put('questions', q).then(function () { renderAll(); });
      }
      if (act === 'delete' && q) {
        confirmModal('删除题目', '确定删除这道题吗？此操作不可撤销。', async function () {
          await remove('questions', q.id);
          await refresh();
          renderAll();
          toast('题目已删除');
        }, '删除');
      }
    });

    $('#knowledge-tree').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-kp]');
      if (!btn) return;
      state.filters.kp = btn.dataset.kp;
      $('#q-kp').value = btn.dataset.kp;
      renderQuestions();
      switchView('questions');
    });

    $('#source-list').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const id = btn.closest('.source-item').dataset.id;
      const s = state.sources.find(function (x) { return x.id === id; });
      if (!s) return;
      const act = btn.dataset.act;
      if (act === 'preview') openSourcePreview(id);
      if (act === 'text') openOcrReview(id);
      if (act === 'rerun') runOCR(id, false);
      if (act === 'ai') runAI(id);
      if (act === 'download' && s.blob) downloadBlob(s.blob, s.name);
      if (act === 'delete') {
        confirmModal('删除源输入', '删除这份源输入不会删除已生成的题目，但题目将无法再调取原文。确定继续？', async function () {
          await remove('sources', id);
          await refresh();
          renderAll();
          toast('源输入已删除');
        }, '删除');
      }
    });

    $('#review-list').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-act="review"]');
      if (!btn) return;
      const q = state.questions.find(function (x) { return x.id === btn.dataset.id; });
      if (q) openEditor(q);
    });

    $('#btn-save-settings').onclick = function () {
      state.settings.ocrEngine = $('#set-ocr-engine').value;
      state.settings.aiEngine = $('#set-ai-engine').value;
      state.settings.ocrUrl = $('#set-ocr-url').value.trim();
      state.settings.docUrl = $('#set-doc-url').value.trim();
      state.settings.aiUrl = $('#set-ai-url').value.trim();
      state.settings.deepseekKey = $('#set-deepseek-key').value.trim();
      state.settings.deepseekBase = $('#set-deepseek-base').value.trim() || 'https://api.deepseek.com';
      state.settings.ocrModel = $('#set-ocr-model').value.trim() || 'deepseek-flash';
      state.settings.aiModel = $('#set-ai-model').value.trim() || 'deepseek-chat';
      saveSettings();
      toast('接口设置已保存到本机');
    };
    $('#btn-export-json').onclick = exportJson;
    $('#btn-export-md').onclick = exportMarkdown;
    $('#import-json').onchange = function () {
      if (this.files[0]) importJson(this.files[0]);
      this.value = '';
    };
    $('#btn-clear-all').onclick = function () {
      confirmModal('清空全部数据', '将删除本机所有源输入与题目，且不可恢复。建议先导出 JSON 备份。', async function () {
        await clearStore('sources');
        await clearStore('questions');
        await refresh();
        renderAll();
        toast('全部数据已清空');
      }, '确认清空');
    };

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && $('#modal-root').innerHTML) closeModal();
    });
  }

  async function init() {
    try {
      db = await openDB();
    } catch (e) {
      toast('本地存储打开失败：' + (e.message || String(e)), 'err');
      return;
    }
    state.settings = loadSettings();
    populateSettingsUI();
    await refresh();
    bindEvents();
    renderAll();
    if (!window.katex) {
      toast('公式渲染库未加载，当前以文本形式显示 LaTeX；联网后自动使用 KaTeX 渲染', 'err');
    }
  }

  init();
})();
