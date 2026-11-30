(function () {
  'use strict';

  function createRegistry(defaultKey) {
    const impls = new Map();
    return {
      register(key, impl) {
        impls.set(key, Object.assign({ key: key, label: key }, impl));
      },
      list() {
        return Array.from(impls.values()).map(function (i) { return { key: i.key, label: i.label }; });
      },
      get(key) {
        return impls.get(key) || impls.get(defaultKey) || impls.values().next().value;
      },
      async run(key) {
        const impl = this.get(key);
        const args = Array.prototype.slice.call(arguments, 1);
        return impl.run.apply(impl, args);
      }
    };
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      const old = document.querySelector('script[src="' + src + '"]');
      if (old && old.dataset.loaded === '1') return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = function () { s.dataset.loaded = '1'; resolve(); };
      s.onerror = function () { reject(new Error('无法加载脚本：' + src)); };
      document.head.appendChild(s);
    });
  }

  async function pdfToImages(file, onProgress) {
    const base = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/';
    const pdfjs = await import(base + 'pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';
    const buffer = await file.arrayBuffer();
    const pdf = await pdfjs.getDocument({ data: buffer }).promise;
    const limit = Math.min(pdf.numPages, 30);
    const images = [];
    for (let i = 1; i <= limit; i++) {
      if (onProgress) onProgress({ stage: 'render', page: i, total: pdf.numPages });
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1.6 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport: viewport }).promise;
      const blob = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/png'); });
      images.push(blob);
    }
    return images;
  }

  function dataUrlToBlob(url) {
    return fetch(url).then(function (r) { return r.blob(); });
  }

  // 把 Blob / File 转成 data URL，供 DeepSeek 视觉模型内联传图
  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result)); };
      fr.onerror = function () { reject(new Error('图片读取失败')); };
      fr.readAsDataURL(blob);
    });
  }

  function deepseekConfig(opts) {
    opts = opts || {};
    const key = String(opts.deepseekKey || '').trim();
    if (!key) throw new Error('请先在「接口与设置 → DeepSeek 账户」中填写你自己的 API Key');
    const base = String(opts.deepseekBase || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
    return { key: key, base: base };
  }

  // 统一调用 DeepSeek Chat Completions（OpenAI 兼容），返回 message.content 字符串
  async function callDeepSeek(opts, messages, extraBody) {
    const cfg = deepseekConfig(opts);
    const body = Object.assign({
      model: 'deepseek-chat',
      messages: messages,
      stream: false
    }, extraBody || {});
    let res;
    try {
      res = await fetch(cfg.base + '/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + cfg.key
        },
        body: JSON.stringify(body)
      });
    } catch (e) {
      throw new Error('无法连接 DeepSeek：' + (e.message || String(e)));
    }
    if (!res.ok) {
      let detail = '';
      try {
        const j = await res.json();
        detail = (j.error && j.error.message) || '';
      } catch (e) {}
      throw new Error('DeepSeek API 返回 HTTP ' + res.status + (detail ? '：' + detail : ''));
    }
    const data = await res.json();
    const choice = data.choices && data.choices[0];
    const content = choice && choice.message && choice.message.content;
    if (!content) throw new Error('DeepSeek API 未返回内容');
    return content;
  }

  const EOCR = createRegistry('deepseek');

  EOCR.register('deepseek', {
    label: 'DeepSeek 视觉 OCR（deepseek-flash）',
    async run(blob, opts) {
      const dataUrl = await blobToDataUrl(blob);
      const model = String((opts && opts.ocrModel) || 'deepseek-flash').trim() || 'deepseek-flash';
      const system = [
        '你是一个高精度的 OCR 引擎。请完整提取图片中的所有文字。',
        '严格遵守：',
        '1. 只输出识别出的文字，不要任何解释、标题、前后缀或 Markdown 代码块。',
        '2. 保留原有的题号、行、段落与换行结构。',
        '3. 数学公式用 $行内公式$ 或 $$独立公式$$ 表示，保留 LaTeX 符号（如 \\frac、\\le）。',
        '4. 选择题选项按原行原样输出；答案与解析按原文保留。',
        '5. 无法辨认的字用 □ 代替，不要凭猜测补全。'
      ].join('\n');
      const text = await callDeepSeek(opts, [
        { role: 'system', content: system },
        { role: 'user', content: [
          { type: 'text', text: '请识别这张图片中的全部文字。' },
          { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }
        ]}
      ], { model: model });
      return { text: String(text).trim(), status: 'done', engine: 'deepseek' };
    }
  });

  EOCR.register('manual', {
    label: '手工录入 / 粘贴识别结果',
    async run(blob, opts) {
      return { text: '', status: 'manual', engine: 'manual' };
    }
  });

  EOCR.register('tesseract', {
    label: 'Tesseract.js（浏览器端识别）',
    async run(blob, opts) {
      await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js');
      if (!window.Tesseract) throw new Error('Tesseract.js 加载失败');
      const result = await window.Tesseract.recognize(blob, 'chi_sim+eng', {
        logger: function (m) {
          if (opts && opts.onProgress) opts.onProgress(m);
        }
      });
      return { text: (result.data && result.data.text) || '', status: 'done', engine: 'tesseract' };
    }
  });

  EOCR.register('http', {
    label: '自定义 HTTP OCR 接口',
    async run(blob, opts) {
      if (!opts || !opts.ocrUrl) throw new Error('尚未配置自定义 OCR 接口地址');
      const form = new FormData();
      form.append('file', blob, blob.name || 'ocr-input.png');
      const res = await fetch(opts.ocrUrl, { method: 'POST', body: form });
      if (!res.ok) throw new Error('OCR 接口返回 HTTP ' + res.status);
      const data = await res.json();
      return { text: data.text || '', status: 'done', engine: 'http' };
    }
  });

  EOCR.recognize = function (blob, opts) {
    const key = opts && (opts.engine || opts.ocrEngine);
    return EOCR.run(key, blob, opts);
  };

  EOCR.documentToImages = async function (file, opts) {
    const name = (file.name || '').toLowerCase();
    const isPdf = name.endsWith('.pdf') || file.type === 'application/pdf';
    if (isPdf) {
      return pdfToImages(file, opts && opts.onProgress);
    }
    if (!opts || !opts.docUrl) {
      throw new Error('未配置文档转图片接口。请在「接口与设置」中填写转换地址；或在该源输入中手工粘贴识别文本。');
    }
    const form = new FormData();
    form.append('file', file, file.name || 'document');
    const res = await fetch(opts.docUrl, { method: 'POST', body: form });
    if (!res.ok) throw new Error('文档转换接口返回 HTTP ' + res.status);
    const data = await res.json();
    const list = data.images || [];
    if (!list.length) throw new Error('文档转换接口未返回图片');
    return Promise.all(list.map(function (item) {
      if (item instanceof Blob) return item;
      if (typeof item === 'string') return dataUrlToBlob(item);
      if (item && item.url) return dataUrlToBlob(item.url);
      throw new Error('无法识别转换接口返回的图片格式');
    }));
  };

  const KP_RULES = [
    { re: /二次函数|抛物线|顶点坐标|f\(x\)\s*=\s*x\^2|x\^2\s*-/, kp: '数学 > 函数 > 二次函数' },
    { re: /指数函数|对数函数|log\s*|e\^/, kp: '数学 > 函数 > 指数与对数函数' },
    { re: /导数|极值|单调性|切线/, kp: '数学 > 导数 > 导数应用' },
    { re: /三角函数|sin|cos|tan|周期|弧度|\\pi/, kp: '数学 > 三角函数 > 三角函数性质' },
    { re: /数列|等差|等比|通项/, kp: '数学 > 数列 > 数列通项与求和' },
    { re: /概率|期望|方差|分布|排列组合/, kp: '数学 > 概率统计 > 概率与统计' },
    { re: /不等式|均值|柯西|基本不等式|\\frac|\\le/, kp: '数学 > 不等式 > 不等式证明' },
    { re: /立体几何|空间向量|二面角|棱柱|棱锥/, kp: '数学 > 立体几何 > 空间向量与几何' },
    { re: /圆锥曲线|椭圆|双曲线|离心率/, kp: '数学 > 圆锥曲线 > 圆锥曲线性质' },
    { re: /牛顿|受力|加速度|摩擦力|动量/, kp: '物理 > 力学 > 牛顿运动定律' },
    { re: /电场|磁场|洛伦兹|电磁感应|安培力/, kp: '物理 > 电磁学 > 电磁场与感应' },
    { re: /能量守恒|动能|势能|机械能|功/, kp: '物理 > 能量 > 功能关系' },
    { re: /氧化还原|摩尔|物质的量|化学平衡|电离/, kp: '化学 > 化学反应原理 > 物质与反应' },
    { re: /有机|烃|醇|酯|官能团/, kp: '化学 > 有机化学 > 有机物性质' },
    { re: /定语从句|虚拟语气|时态|非谓语|倒装/, kp: '英语 > 语法 > 语法专题' },
    { re: /文言文|古诗|成语|病句|阅读理解|修辞/, kp: '语文 > 基础与阅读 > 语言运用' },
    { re: /北京|上海|历史|朝代|改革开放/, kp: '历史 > 通史 > 历史专题' }
  ];

  function inferKnowledge(text) {
    for (let i = 0; i < KP_RULES.length; i++) {
      if (KP_RULES[i].re.test(text)) return KP_RULES[i].kp;
    }
    return '未分类 > 待人工归类';
  }

  function parseQuestionBlock(block) {
    const ansRe = /^\s*(?:【答案】|答案\s*[:：]|答\s*[:：])\s*(.*)$/;
    const expRe = /^\s*(?:【解析】|【详解】|解析\s*[:：]|详解\s*[:：]|分析\s*[:：])\s*(.*)$/;
    const optRe = /^\s*([A-Da-d])\s*[.、．)）:：]\s*(.*)$/;
    const stem = [];
    const options = [];
    let answer = '';
    let explanation = '';
    let mode = 'stem';

    block.lines.forEach(function (line) {
      let m = line.match(ansRe);
      if (m) { answer = (answer + ' ' + m[1]).trim(); mode = 'answer'; return; }
      m = line.match(expRe);
      if (m) { explanation = (explanation + ' ' + m[1]).trim(); mode = 'explain'; return; }
      const multi = Array.from(line.matchAll(/(?:^|\s)([A-Da-d])\s*[.、．)）:：]\s*/g));
      if (multi.length > 1) {
        multi.forEach(function (hit, k) {
          const start = hit.index + hit[0].length;
          const end = k + 1 < multi.length ? multi[k + 1].index : line.length;
          options.push({ key: hit[1].toUpperCase(), text: line.slice(start, end).trim() });
        });
        mode = 'option';
        return;
      }
      m = line.match(optRe);
      if (m) {
        options.push({ key: m[1].toUpperCase(), text: m[2].trim() });
        mode = 'option';
        return;
      }
      if (mode === 'answer' || mode === 'explain') {
        if (line.trim()) {
          if (mode === 'answer') answer = (answer + ' ' + line.trim()).trim();
          else explanation = (explanation + ' ' + line.trim()).trim();
        }
        return;
      }
      stem.push(line);
    });

    const stemText = stem.join('\n').trim();
    const kp = inferKnowledge(stemText + ' ' + explanation);
    const subject = kp.split(' > ')[0];
    let qtype = '主观题';
    if (options.length >= 2) qtype = '选择题';
    else if (/填空|横线上/.test(stemText)) qtype = '填空题';
    else if (/证明/.test(stemText)) qtype = '证明题';
    else if (/求|计算|求[出解]/.test(stemText)) qtype = '计算题';

    return {
      stem: stemText,
      options: options,
      answer: answer,
      explanation: explanation,
      knowledgePoints: [kp],
      subject: subject,
      chapter: kp.split(' > ')[1] || '',
      qtype: qtype,
      difficulty: '中等',
      errorReason: ''
    };
  }

  function heuristicSplit(text) {
    const lines = String(text || '').replace(/\r/g, '').split('\n');
    const topRe = /^\s*(?:#{1,4}\s*)?(?:第\s*)?(\d{1,3})\s*[、．.)）:：]\s*(.*)$/;
    const blocks = [];
    let cur = null;
    lines.forEach(function (line) {
      const m = line.match(topRe);
      if (m && +m[1] >= 1 && +m[1] <= 300) {
        if (cur) blocks.push(cur);
        cur = { lines: [m[2]] };
      } else if (/^\s*#{1,6}\s/.test(line)) {
        return;
      } else if (!cur) {
        if (line.trim()) cur = { lines: [line] };
      } else {
        cur.lines.push(line);
      }
    });
    if (cur) blocks.push(cur);
    return blocks.map(parseQuestionBlock).filter(function (q) { return q.stem.length > 0; });
  }

  function normalizeQuestion(raw, index) {
    const kpRaw = raw.knowledgePoints || raw.knowledge_points || raw.knowledge || raw['知识点'] || [];
    const points = Array.isArray(kpRaw) ? kpRaw.map(String) : String(kpRaw).split(/[,，;；]/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!points.length) points.push('未分类 > 待人工归类');
    let options = raw.options || raw['选项'] || [];
    if (Array.isArray(options)) {
      options = options.map(function (o, i) {
        if (typeof o === 'string') return { key: String.fromCharCode(65 + i), text: o };
        return { key: String(o.key || String.fromCharCode(65 + i)).toUpperCase(), text: String(o.text || o.content || '') };
      });
    } else {
      options = String(options).split('\n').filter(Boolean).map(function (o, i) {
        const m = o.match(/^\s*([A-Da-d])\s*[.、．)）:：]\s*(.*)$/);
        return m ? { key: m[1].toUpperCase(), text: m[2] } : { key: String.fromCharCode(65 + i), text: o };
      });
    }
    return {
      stem: String(raw.stem || raw.question || raw.content || raw['题干'] || ''),
      options: options,
      answer: String(raw.answer || raw['答案'] || ''),
      explanation: String(raw.explanation || raw.analysis || raw['解析'] || ''),
      knowledgePoints: points,
      subject: String(raw.subject || raw['学科'] || points[0].split(' > ')[0]),
      chapter: String(raw.chapter || raw['章节'] || ''),
      qtype: String(raw.qtype || raw['题型'] || '主观题'),
      difficulty: String(raw.difficulty || raw['难度'] || '中等'),
      errorReason: String(raw.errorReason || raw['错因'] || '')
    };
  }

  const EAI = createRegistry('deepseek');

  EAI.register('deepseek', {
    label: 'DeepSeek AI 分题（deepseek-chat）',
    async run(text, opts) {
      const model = String((opts && opts.aiModel) || 'deepseek-chat').trim() || 'deepseek-chat';
      const system = [
        '你是一个中文题库结构化助手。把用户给出的文本拆成一道道题，输出严格的 JSON 对象。',
        '根字段必须是 questions，值为数组。每道题对象包含以下字段：',
        'stem（题干字符串）、options（选项数组，每项形如 {"key":"A","text":"选项内容"}）、',
        'answer（答案字符串）、explanation（解析字符串）、',
        'knowledgePoints（知识点数组，每项形如 "数学 > 函数 > 二次函数"）、',
        'subject（学科）、chapter（章节）、qtype（选择题/填空题/计算题/证明题/主观题）、',
        'difficulty（容易/中等/较难）、errorReason（错因）。',
        '没有的字段用空字符串或空数组。只输出 JSON，不要任何解释文字或 Markdown 代码块。'
      ].join('\n');
      const content = await callDeepSeek(opts, [
        { role: 'system', content: system },
        { role: 'user', content: String(text || '').slice(0, 60000) }
      ], { model: model, response_format: { type: 'json_object' } });
      let data;
      try {
        data = JSON.parse(content);
      } catch (e) {
        const m = String(content).match(/\{[\s\S]*\}/);
        if (!m) throw new Error('DeepSeek 返回的不是合法 JSON：' + String(content).slice(0, 200));
        data = JSON.parse(m[0]);
      }
      const list = Array.isArray(data) ? data : (data.questions || []);
      return list.map(normalizeQuestion);
    }
  });

  EAI.register('heuristic', {
    label: '内置启发式分题（离线可用）',
    async run(text, opts) {
      return heuristicSplit(text);
    }
  });

  EAI.register('http', {
    label: '自定义 HTTP AI 接口',
    async run(text, opts) {
      if (!opts || !opts.aiUrl) throw new Error('尚未配置自定义 AI 分题接口地址');
      const res = await fetch(opts.aiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text })
      });
      if (!res.ok) throw new Error('AI 分题接口返回 HTTP ' + res.status);
      const data = await res.json();
      const list = Array.isArray(data) ? data : (data.questions || []);
      return list.map(normalizeQuestion);
    }
  });

  window.EOCR = EOCR;
  window.EAI = EAI;
})();
