'use strict';
const $ = id => document.getElementById(id);
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest'];
const MAX_SEC = 5 * 60 + 30;
let segs = [], file = null, videoUrl = null;

$('key').value = localStorage.getItem('gkey') || '';
if (!$('key').value) $('keybox').open = true;
$('savekey').onclick = () => { localStorage.setItem('gkey', $('key').value.trim()); $('keybox').open = false; status('تم حفظ المفتاح'); };
$('f').onchange = () => { file = $('f').files[0]; if (file) { $('pn').textContent = file.name; $('go').disabled = false; } };
const status = (t, err) => { $('st').className = err ? 'err' : ''; $('st').textContent = t; };
const prog = v => { const p = $('pg'); p.hidden = v === null; if (v !== null && v >= 0) p.value = v; else if (v < 0) p.removeAttribute('value'); };

// ---- 1. audio -> 16 kHz mono WAV
async function audioToWav(f) {
  const buf = await f.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC({ sampleRate: 16000 });
  let ab;
  try { ab = await ctx.decodeAudioData(buf); } catch (e) { throw new Error('الموبايل مش قادر يقرأ صوت الفيديو ده'); }
  await ctx.close();
  if (ab.duration > MAX_SEC) throw new Error('الفيديو أطول من 5 دقايق');
  const n = ab.length, ch = ab.numberOfChannels, mono = new Float32Array(n);
  for (let c = 0; c < ch; c++) { const d = ab.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / ch; }
  const out = new DataView(new ArrayBuffer(44 + n * 2));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); out.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true);
  out.setUint16(22, 1, true); out.setUint32(24, 16000, true); out.setUint32(28, 32000, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true);
  w(36, 'data'); out.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const s = Math.max(-1, Math.min(1, mono[i])); out.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return { blob: new Blob([out], { type: 'audio/wav' }), duration: ab.duration };
}
const toB64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });

// ---- 2. Gemini
const PROMPT = 'Listen to the speech in this audio (it may switch between languages). Translate everything that is said into natural Modern Standard Arabic subtitles. EVERY "text" value MUST be written in Arabic script, never in the original language. ' +
  'Return ONLY JSON: {"source_language":"<name>","segments":[{"start":<seconds>,"end":<seconds>,"text":"<Arabic, max ~80 chars>"}]}. Segments in order, non-overlapping, timed to when the speech is heard. Skip music and silence. If there is no speech return empty segments.';
const isAr = t => (t.match(/[\u0600-\u06FF]/g) || []).length > t.replace(/\s/g, '').length / 2;
async function gemini(b64, duration, key) {
  let lastErr = '';
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ contents: [{ parts: [{ inline_data: { mime_type: 'audio/wav', data: b64 } }, { text: PROMPT }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } })
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 429) throw new Error('وصلت للحد المجاني من جوجل. جرب بعد شوية.');
      if (r.status === 400 && /API key/i.test(JSON.stringify(j))) throw new Error('المفتاح غلط. اتأكد منه.');
      if (!r.ok) { lastErr = (j.error && j.error.message) || r.status; break; } // try next model
      let o; try { o = JSON.parse(j.candidates[0].content.parts.map(p => p.text || '').join('')); } catch (e) { lastErr = 'رد غير مفهوم'; continue; }
      const all = (o.segments || []).filter(s => s && s.text && +s.end > +s.start)
        .map(s => ({ start: +s.start, end: Math.min(+s.end, duration), text: String(s.text).trim() }));
      const ok = all.filter(s => isAr(s.text));
      if (all.length && ok.length < all.length * 0.8 && attempt === 0) continue;
      return { lang: o.source_language || '', segs: ok };
    }
  }
  throw new Error('Gemini: ' + lastErr);
}

// ---- 3. subtitles helpers
const ts = s => { const ms = Math.round(s * 1000), p = (n, l = 2) => String(n).padStart(l, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
const srtOf = ss => ss.map((s, i) => `${i + 1}\n${ts(s.start)} --> ${ts(s.end)}\n\u200F${s.text}\n`).join('\n');
const segAt = t => segs.find(s => t >= s.start && t <= s.end);

// ---- 4. burn in: canvas + MediaRecorder
function wrapLines(ctx, text, maxW) {
  const words = text.split(/\s+/), lines = []; let cur = '';
  for (const w of words) { const t = cur ? cur + ' ' + w : w; if (ctx.measureText(t).width > maxW && cur) { lines.push(cur); cur = w; } else cur = t; }
  if (cur) lines.push(cur); return lines;
}
async function burn(videoEl) {
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight, scale = Math.min(1, 960 / Math.max(vw, vh));
  const cv = document.createElement('canvas'); cv.width = Math.round(vw * scale / 2) * 2; cv.height = Math.round(vh * scale / 2) * 2;
  const ctx = cv.getContext('2d');
  const AC = window.AudioContext || window.webkitAudioContext, ac = new AC();
  const src = ac.createMediaElementSource(videoEl), dest = ac.createMediaStreamDestination(); src.connect(dest); // not connected to speakers: silent
  const stream = new MediaStream([...cv.captureStream(30).getVideoTracks(), ...dest.stream.getAudioTracks()]);
  const types = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const mime = types.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t));
  if (!mime) throw new Error('المتصفح مش بيدعم تسجيل الفيديو');
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2500000 }), chunks = [];
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  let wl = null; try { wl = await navigator.wakeLock.request('screen'); } catch (e) {}
  videoEl.controls = false; videoEl.currentTime = 0; await ac.resume();
  const fs = Math.round(cv.height * 0.05), lh = fs * 1.35;
  const draw = () => {
    ctx.drawImage(videoEl, 0, 0, cv.width, cv.height);
    const s = segAt(videoEl.currentTime);
    if (s) {
      ctx.font = `bold ${fs}px "Noto Naskh Arabic","Noto Sans Arabic",Tahoma,Arial,sans-serif`; ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      ctx.lineJoin = 'round'; ctx.lineWidth = fs / 5; ctx.strokeStyle = '#000'; ctx.fillStyle = '#fff';
      const lines = wrapLines(ctx, s.text, cv.width * 0.9);
      lines.forEach((l, i) => { const y = cv.height * 0.93 - (lines.length - 1 - i) * lh; ctx.strokeText(l, cv.width / 2, y); ctx.fillText(l, cv.width / 2, y); });
    }
  };
  return new Promise((resolve, reject) => {
    let raf; const loop = () => { draw(); if (videoEl.duration) prog(videoEl.currentTime / videoEl.duration * 100); raf = requestAnimationFrame(loop); };
    const done = () => { cancelAnimationFrame(raf); if (rec.state !== 'inactive') rec.stop(); };
    videoEl.onended = done; videoEl.onerror = () => { cancelAnimationFrame(raf); reject(new Error('فشل تشغيل الفيديو')); };
    rec.onstop = () => { if (wl) wl.release().catch(() => {}); videoEl.controls = true; resolve({ blob: new Blob(chunks, { type: mime.split(';')[0] }), mime }); };
    rec.start(1000); videoEl.play().then(loop).catch(e => reject(new Error('الموبايل منع تشغيل الفيديو. جرب تاني.')));
  });
}

// ---- main
const dl = (blob, name, label, alt) => { const a = document.createElement('a'); a.className = 'btn' + (alt ? ' alt' : ''); a.href = URL.createObjectURL(blob); a.download = name; a.textContent = label; $('res').appendChild(a); };
$('go').onclick = async () => {
  const key = $('key').value.trim(); localStorage.setItem('gkey', key);
  if (!key) { $('keybox').open = true; return status('الصق مفتاح Gemini الأول', true); }
  $('go').disabled = true; $('res').innerHTML = ''; $('vwrap').hidden = true; $('cap').textContent = '';
  try {
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    status('بستخرج الصوت...'); prog(-1);
    const { blob, duration } = await audioToWav(file);
    status('بكتب الكلام وبترجمه...');
    const r = await gemini(await toB64(blob), duration, key);
    if (!r.segs.length) throw new Error('مفيش كلام في الفيديو');
    segs = r.segs;
    videoUrl = URL.createObjectURL(file); const v = $('v'); v.src = videoUrl; $('vwrap').hidden = false; prog(null);
    v.ontimeupdate = () => { const s = segAt(v.currentTime); $('cap').textContent = s ? s.text : ''; };
    status('الترجمة جاهزة' + (r.lang ? ' (اللغة الأصلية: ' + r.lang + ')' : '') + '. تقدر تشغل الفيديو وتشوفها.');
    dl(new Blob([srtOf(segs)], { type: 'text/plain;charset=utf-8' }), 'arabic-subtitles.srt', 'تحميل ملف الترجمة SRT', true);
    const b = document.createElement('button'); b.textContent = 'اكتب الترجمة على الفيديو وحمله'; $('res').prepend(b);
    b.onclick = async () => {
      let okBurn = false; b.disabled = true; $('cap').hidden = true; status('بكتب الترجمة على الفيديو. سيب الشاشة مفتوحة، هياخد نفس مدة الفيديو.');
      try {
        await new Promise(res => { if (v.readyState >= 2) res(); else v.onloadeddata = res; });
        const out = await burn(v); prog(null);
        const ext = out.mime.startsWith('video/mp4') ? 'mp4' : 'webm';
        okBurn = true; status('خلص. الفيديو جاهز.'); dl(out.blob, 'arabic-subtitled.' + ext, 'تحميل الفيديو بالترجمة', false);
        v.src = URL.createObjectURL(out.blob);
      } catch (e) { status(e.message, true); } finally { $('cap').hidden = okBurn; b.disabled = okBurn; prog(null); }
    };
  } catch (e) { status(e.message, true); prog(null); }
  $('go').disabled = false;
};
