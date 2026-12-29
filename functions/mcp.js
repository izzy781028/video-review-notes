// 片語 as an MCP server for Claude Code: `claude mcp add --transport http clipnote https://<site>/mcp`
// with the Cloudflare Access service-token headers. Stateless Streamable HTTP: every POST is one JSON-RPC
// message answered with JSON. Each tool calls the owner API in-process with the caller's Access JWT,
// so the API's own checks (service token = owner) apply unchanged.
import { onRequest as ownerApi } from './api/[[path]].js';
import { db, getKv, setKv } from '../lib/db.js';
import { ownerEmail } from '../lib/auth.js';
import { HttpError } from '../lib/http.js';
import { timecode } from '../lib/timecode.js';
import { versionOf } from '../lib/core.js';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const STATUS = { review: '待審', changes: '需要修改', approved: '已核准' };
const DECISION = { accept: '照改', adjust: '改法調整', reject: '不改' };
const SHAPES = { arrow: '箭頭', box: '方框', pen: '手繪線' };

const INSTRUCTIONS = `片語（Clipnote）是阿湯的線上審片工具：阿湯和客戶在影片上留時間碼意見，這些工具讓你讀意見、看截圖和參考圖、記錄處理結果。
- 意見分兩種：「你」（阿湯自己）的意見直接照做；「客戶」的意見要逐則問使用者：照改、改法調整（問怎麼改）或不改，再用 record_decision 記下。不要自己替客戶意見做決定。
- 要開始修改時先用 get_worklist：只列已經確定要改的意見，依類型分組、照時間排好，有畫面標記的直接附截圖；同一類的一起改，不用在時間軸上跳來跳去。還沒決定的客戶意見列在最後，先問使用者。
- 每則意見有編號 #1、#2…（和片語畫面上的編號一樣），工具的 note / notes 可以填編號或 id。使用者說「#5 不改」就是那一則。
- 類型（字幕／聲音／調色…）是照文字推測的，只用來分組；以意見內容為準。一則意見講了好幾件事時，get_worklist 會拆成 #5.1、#5.2… 分到各自的類型；那一則的每一點都改完，才把 #5 標成已修改。
- 標著「同一時間點還有 #x」的意見可能在講同一件事：一起看，合成一個改法，不要改兩次或改出兩種版本；說法互相矛盾時問使用者。
- 有畫面標記（箭頭、方框、手繪、畫面位置）或「附了參考圖」的意見，先看圖再判斷指的是哪裡（get_notes / get_worklist 會附截圖，參考圖用 get_note_images 看）。參考圖是想要的樣子（風格、字型、配色、構圖），照意見文字判斷要參考哪一部分，不要整張照抄。
- 改好就用 set_done 標記，可以一次傳多則（notes）；record_decision 也一樣。reply_to_note 的回覆客戶看得到，送出前先給使用者看內容並得到同意。
- 時間碼格式 時:分:秒:格。「從 X 帶入」的意見是上一版延續下來的，時間碼可能已隨剪接變動。
- 使用者要分享連結時用 get_share_link：有能用的舊連結就給舊的（連結會自動開最新版，不用每版重做），沒有才產生新的。使用者沒要求就不要自己產生；get_notes / get_worklist 開頭會列出現有的連結。
- 連結分「客戶」和「內部」：內部連結看得到所有人的意見，不能給客戶。回報連結時說清楚是哪一種、到期日；有密碼的話提醒使用者分開傳。連結只交給使用者，不要自己傳給別人。
- 看新動態用 get_inbox；使用者確認看過後用 ack_inbox，下次 get_inbox 就只列之後的新意見。`;

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const VIDEO = str('影片 id，或檔名的一部分（例如「夏日新品」「B Copy」）');
const NOTE = str('意見編號（#5）或 id（get_notes / get_inbox 列出的 id=…）');
const NOTES = { type: 'array', items: { type: 'string' }, description: '多則意見的編號或 id，例如 ["#3", "#5", "#8"]' };
const TOOLS = [
  { name: 'list_videos', description: '列出審片資料夾裡的影片（最新的在前）：審核狀態、意見數、新的客戶意見數。',
    inputSchema: { type: 'object', properties: { query: str('只列檔名包含這段文字的影片（選填）') } } },
  { name: 'get_inbox', description: '有新動態的影片和未完成的意見。預設只列上次 ack_inbox 之後新增或修改的意見；all=true 列出所有未完成意見。',
    inputSchema: { type: 'object', properties: { all: { type: 'boolean', description: '列出所有未完成的意見' } } } },
  { name: 'ack_inbox', description: '記下：這次 get_inbox 看到的意見都確認過了。下次 get_inbox 只列這之後的新意見。',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'get_worklist', description: '開工用的待辦清單：一支影片裡確定要改的意見（你的意見＋客戶意見決定照改／改法調整的），依類型分組、照時間排，一行一則；有畫面標記的附截圖。還沒決定的客戶意見列在最後。',
    inputSchema: { type: 'object', properties: { video: VIDEO, order: str('type = 依類型分組（預設）、time = 全部照時間排', { enum: ['type', 'time'] }),
      images: { type: 'boolean', description: '附上有畫面標記的截圖，預設 true' } }, required: ['video'] } },
  { name: 'get_notes', description: '一支影片的所有意見（含編號、時間碼、誰留的、回覆、處理狀態、是否附參考圖）；有畫面標記的附截圖。',
    inputSchema: { type: 'object', properties: { video: VIDEO, open_only: { type: 'boolean', description: '只列還沒完成的' },
      images: { type: 'boolean', description: '附上有畫面標記的截圖，預設 true' } }, required: ['video'] } },
  { name: 'get_note_images', description: '看一則意見的畫面截圖（含審片人畫的標記）和附的參考圖。',
    inputSchema: { type: 'object', properties: { video: VIDEO, note: NOTE }, required: ['video', 'note'] } },
  { name: 'set_done', description: '把意見標成「已修改」（done=false 改回未完成）。一則用 note，多則用 notes 一次標完。',
    inputSchema: { type: 'object', properties: { video: VIDEO, note: NOTE, notes: NOTES, done: { type: 'boolean', description: '預設 true' } }, required: ['video'] } },
  { name: 'record_decision', description: '記下使用者對客戶意見的決定。只有阿湯看得到，客戶看不到。同一個決定套用到多則時用 notes。',
    inputSchema: { type: 'object', properties: { video: VIDEO, note: NOTE, notes: NOTES,
      decision: str('accept = 照改、adjust = 改法調整、reject = 不改', { enum: ['accept', 'adjust', 'reject'] }),
      comment: str('改法或不改的原因（選填）') }, required: ['video', 'decision'] } },
  { name: 'reply_to_note', description: '在一則意見下面回覆。客戶看得到這則回覆，送出前先讓使用者確認內容。',
    inputSchema: { type: 'object', properties: { video: VIDEO, note: NOTE, text: str('回覆內容') }, required: ['video', 'note', 'text'] } },
  { name: 'get_share_link', description: '拿一支影片的分享連結：有能用的就給現有的，沒有就產生一條。使用者要連結時才用。',
    inputSchema: { type: 'object', properties: { video: VIDEO,
      audience: str('client = 給客戶（預設）、internal = 內部審片（看得到所有人的意見，不能給客戶）。檔名有「內部」的影片只能 internal', { enum: ['client', 'internal'] }),
      label: str('這條連結給誰，例如「陳小姐（ABC 公司）」（選填；不填就是每個人打開時自己填名字）'),
      days: { type: 'integer', minimum: 1, maximum: 90, description: '新連結的有效天數，預設 14' },
      due: str('希望對方回覆的期限 YYYY-MM-DD（選填，對方看得到）'),
      pin: { type: 'boolean', description: '要 6 位數密碼，預設 false' },
      new: { type: 'boolean', description: '就算有現成的也產生一條新的，預設 false' } }, required: ['video'] } },
  { name: 'set_review_status', description: '改一支影片的審核狀態：review 待審、changes 需要修改、approved 已核准。',
    inputSchema: { type: 'object', properties: { video: VIDEO, status: str('review / changes / approved', { enum: ['review', 'changes', 'approved'] }) }, required: ['video', 'status'] } },
];

// ---------- helpers ----------
const isClient = n => String(n.origAuthor || n.author || 'owner').startsWith('share:');
// what a note is about, guessed from its words (the category picker is gone; old notes may still carry one)
const KINDS = [
  ['字幕／字卡', /字幕|字卡|錯字|錯別字|文案|標題|字體|字型|字級|字太|subtitle|caption|title/i],
  ['聲音', /音樂|配樂|音效|聲音|音量|旁白|配音|人聲|噪音|雜音|收音|混音|bgm|music|sound|vo\b/i],
  ['調色', /顏色|色調|調光|調色|太暗|太亮|再亮|再暗|亮一點|暗一點|亮度|對比|曝光|飽和|膚色|色溫|偏(黃|綠|藍|紅|紫)|color|grading/i],
  ['圖像／動畫', /logo|動畫|特效|圖示|icon|貼圖|去背|馬賽克|打碼|模糊|浮水印|圖卡|motion/i],
  ['剪接', /剪|節奏|轉場|順序|拿掉|刪掉|刪除|縮短|太長|太短|太快|太慢|換成|換掉|換一|鏡頭|片段|停留|停久|久一點|拉長|秒數|cut/i],
];
const KIND_ORDER = [...KINDS.map(k => k[0]), '其他'];
const kindsIn = text => KINDS.filter(([, re]) => re.test(text)).map(k => k[0]);
const kindsOf = n => n.cat ? [n.cat] : (k => k.length ? k : ['其他'])(kindsIn(n.text || ''));
// one note often says several things: split it into points (the AI polish writes "1. 2. …"; otherwise by line,
// or by sentence when one paragraph covers several types), each point with its own type
const partsMemo = new WeakMap();
const partsOf = n => partsMemo.get(n) || partsMemo.set(n, splitParts(n)).get(n);
function splitParts(n) {
  const text = String(n.text || '').trim();
  let parts = [];
  const lines = text.split(/\n+/).map(l => l.trim()).filter(Boolean);
  if (lines.length > 1) for (const l of lines) {
    if (/^(\d{1,2}[.、)）]|[-•・*])\s*/.test(l) || !parts.length) parts.push(l.replace(/^(\d{1,2}[.、)）]|[-•・*])\s*/, ''));
    else parts[parts.length - 1] += ' ' + l; // a continuation line belongs to the point above
  }
  if (parts.length < 2 && kindsIn(text).length > 1) {
    parts = [];
    for (const sent of text.split(/(?<=[。；;！!？?])\s*|\n+/).map(x => x.trim()).filter(Boolean))
      if (!parts.length || kindsIn(sent).length) parts.push(sent); else parts[parts.length - 1] += sent; // a sentence with no type sticks to the one before
  }
  if (parts.length < 2) return [{ text, kind: kindsOf(n)[0] }];
  return parts.map(t => ({ text: t, kind: n.cat || kindsIn(t)[0] || '其他' }));
}
const hasMarks = n => !!(n.pt || n.shapes?.length);
const isOpen = n => !n.done && n.decision !== 'reject';
// the same order and numbers as the list in 片語 (general notes first, then by frame)
const byTime = (a, b) => (a.general ? -1 : a.frame ?? a.t ?? -1) - (b.general ? -1 : b.frame ?? b.t ?? -1);
const numbered = notes => { const list = [...notes].sort(byTime), no = new Map(list.map((n, i) => [n.id, i + 1])); return { list, no }; };
// open timed notes within a second of each other (or overlapping ranges): maybe the same point said twice
function nearby(notes, no) {
  const open = notes.filter(n => isOpen(n) && !n.general && n.t != null), out = new Map();
  for (const a of open) {
    const hits = open.filter(b => b !== a && (Math.abs(b.t - a.t) <= 1 || (a.t2 != null && b.t >= a.t && b.t <= a.t2) || (b.t2 != null && a.t >= b.t && a.t <= b.t2)));
    if (hits.length) out.set(a.id, hits.map(b => '#' + no.get(b.id)));
  }
  return out;
}
// screenshots of the notes that have marks drawn on them, kept small enough for one reply
function thumbs(notes, no) {
  const out = []; let total = 0, skipped = 0;
  for (const n of notes) {
    const m = hasMarks(n) && String(n.thumb || '').match(/^data:(image\/\w+);base64,(.+)$/);
    if (!m) continue;
    if (out.length >= 24 || (total += m[2].length) > 3_000_000) { skipped++; continue; }
    out.push({ type: 'text', text: `${no ? '#' + no.get(n.id) + ' ' : ''}的畫面（含標記）：` }, { type: 'image', mimeType: m[1], data: m[2] });
  }
  if (skipped) out.push({ type: 'text', text: `（還有 ${skipped} 則有標記的截圖沒附上，用 get_note_images 看）` });
  return out;
}
function noteText(n, fps, start, showNew, no, near) {
  const who = isClient(n) ? `客戶：${n.by || '外部審片'}${n.group && n.group !== n.by ? `（${n.group}）` : ''}` : '你';
  const marks = [n.pt ? `畫面位置 x${Math.round(n.pt.x * 100)}% y${Math.round(n.pt.y * 100)}%` : '',
    n.shapes?.length ? '畫面上有' + [...new Set(n.shapes.map(s => SHAPES[s.type] || '標記'))].join('、') : ''].filter(Boolean).join('，');
  const at = Date.parse(n.created) || n.updated, when = at ? new Date(at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const lines = [`- ${showNew && n.new ? '🆕 ' : ''}${no ? `#${no.get(n.id)} ` : ''}[${timecode(n, fps, start)}] 〔${[...new Set(partsOf(n).map(p => p.kind))].join('＋')}〕 ${who}${when ? `・${when}` : ''}${marks ? `（${marks}）` : ''}  id=${n.id}`,
    ...String(n.text || '').split('\n').map(l => '    ' + l)];
  if (n.raw && n.raw !== n.text) lines.push(`    （原始口述：${n.raw.replace(/\n/g, ' ')}）`);
  if (n.refs?.length) lines.push(`    （附了 ${n.refs.length} 張參考圖，用 get_note_images 看）`);
  if (near?.get(n.id)) lines.push(`    （同一時間點還有 ${near.get(n.id).join('、')}，可能在講同一件事，一起看）`);
  if (n.carried) lines.push(`    （從 ${n.carried.label || 'v' + (n.carried.v ?? '?')} 帶入，時間碼可能已隨剪接變動）`);
  if (n.decision) lines.push(`    → 你的決定：${DECISION[n.decision] || n.decision}${n.decisionNote ? '：' + n.decisionNote : ''}`);
  for (const r of n.replies || []) lines.push(`    ↳ ${r.by || '你'}：${String(r.text).replace(/\n/g, ' ')}`);
  if (n.done) lines.push('    ✓ 已修改');
  return lines.join('\n');
}
const b64 = buf => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };

// ---------- the tools ----------
async function callTool(name, args, call, d, origin) {
  const video = async key => {
    const { files } = await call('/videos');
    const k = String(key || '').trim().toLowerCase();
    const hits = files.filter(f => f.id === key);
    const found = hits.length ? hits : files.filter(f => f.name.toLowerCase().includes(k));
    if (!k || !found.length) throw new HttpError(404, `找不到影片「${key}」，先用 list_videos 看清單`);
    if (found.length > 1) throw new HttpError(400, '有多支影片符合，請寫得更完整或用 id：\n' + found.slice(0, 20).map(f => `- ${f.name}  id=${f.id}`).join('\n'));
    return found[0];
  };
  // notes by number (#5, 5) or id
  const notesOf = async (v, refs) => {
    const res = await call(`/videos/${encodeURIComponent(v.id)}`), { list, no } = numbered(res.notes);
    refs = [...new Set(refs.map(r => String(r ?? '').trim()).filter(Boolean))];
    if (!refs.length) throw new HttpError(400, '請指定意見：note（一則）或 notes（多則），填編號 #5 或 id');
    const found = refs.map(r => {
      const part = r.match(/^#?(\d{1,4})\.\d+$/);
      if (part) throw new HttpError(400, `${r} 是第 ${part[1]} 則意見裡的一點。那一則的每一點都改完後，再把 #${part[1]} 整則標完成`);
      const m = r.match(/^#?(\d{1,4})$/), n = res.notes.find(n => n.id === r) || (m ? list[+m[1] - 1] : null);
      if (!n) throw new HttpError(404, `「${v.name}」裡沒有這則意見（${r}），先用 get_notes 看編號`);
      return n;
    });
    return { found, res, no };
  };
  const noteOf = async (v, ref) => { const { found: [n], res, no } = await notesOf(v, [ref]); return { n, res, no }; };
  const patchAll = async (v, ns, json) => { for (const n of ns) await call(`/videos/${encodeURIComponent(v.id)}/notes/${encodeURIComponent(n.id)}`, { method: 'PATCH', json }); };
  // ---- share links ----
  const linksOf = async v => (await call(`/videos/${encodeURIComponent(v.id)}/shares`)).shares.filter(x => x.expires > Date.now());
  const day = t => new Date(t).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' });
  const linkText = (x, v) => `${x.internal ? '【內部，不要給客戶】' : '【客戶】'}${x.label || '每個人自己填名字（可跳過）'}・到 ${day(x.expires)}`
    + `${x.due ? `・回覆期限 ${x.due}` : ''}${x.pin ? `・密碼 ${x.pin}（請和連結分開傳）` : ''}${x.lockDevice ? '・限一台裝置' : ''}`
    + `${x.opens == null ? '' : x.opens ? `・打開過 ${x.opens} 次` : '・還沒打開'}`
    + `${x.progress && x.progress.current.name !== v.name ? `・會打開最新版 ${x.progress.current.name}` : ''}\n  ${origin}/s/#t=${x.token}`;
  // the links that already work, shown above the notes; reading never makes one, and never fails because of them
  const linkLines = async v => {
    const live = await linksOf(v).catch(() => null);
    if (!live) return '';
    if (!live.length) return '分享連結：還沒有（使用者要的話用 get_share_link 產生）\n';
    return '分享連結：\n' + live.slice(0, 5).map(x => '- ' + linkText(x, v)).join('\n') + (live.length > 5 ? `\n（另有 ${live.length - 5} 條）` : '') + '\n';
  };
  const short = (n, no) => `#${no.get(n.id)}「${String(n.text).replace(/\s+/g, ' ').slice(0, 24)}」`;
  switch (name) {
    case 'list_videos': {
      const { files } = await call('/videos'), q = String(args.query || '').toLowerCase();
      const list = files.filter(f => !q || f.name.toLowerCase().includes(q));
      if (!list.length) return q ? `沒有檔名包含「${args.query}」的影片。` : '審片資料夾裡沒有影片。';
      return `共 ${list.length} 支${list.length > 60 ? '（只列最新 60 支，可用 query 篩選）' : ''}：\n` + list.slice(0, 60).map(f =>
        `- ${f.name}  [${STATUS[f.status] || '待審'}]  ${f.notes || 0} 則意見${f.fresh ? `，${f.fresh} 則新的客戶意見` : ''}  id=${f.id}`).join('\n');
    }
    case 'get_inbox': {
      const since = await getKv(d, 'mcp_since', 0);
      const res = await call('/inbox?since=' + since);
      await setKv(d, 'mcp_pending', res.now);
      const vids = args.all ? res.videos : res.videos.filter(v => v.new || (v.statusAt || 0) > since);
      const when = since ? new Date(since).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }) : '第一次檢查';
      if (!vids.length) return `沒有新的審片意見（上次確認：${when}）。`;
      const out = [args.all ? `所有未完成的意見（🆕 = ${when} 之後新增或修改）：` : `上次確認：${when}。有新動態的影片 ${vids.length} 支：`];
      for (const v of vids) {
        out.push(`\n■ ${v.name}  [${STATUS[v.status] || '待審'}${v.statusBy ? `（${v.statusBy}）` : ''}]  未完成 ${v.open} 則，新 ${v.new} 則  id=${v.id}`);
        const shown = v.notes.filter(n => args.all || n.new), mine = shown.filter(n => !isClient(n)), theirs = shown.filter(isClient);
        if (mine.length) out.push('  你的意見（直接照做）：', ...mine.map(n => noteText(n, v.fps, v.startTc, args.all)));
        if (theirs.length) out.push('  客戶意見（請使用者逐則決定：照改／改法調整／不改）：', ...theirs.map(n => noteText(n, v.fps, v.startTc, args.all)));
      }
      out.push('\n→ 使用者確認看過後呼叫 ack_inbox。要開始改某一支時，用 get_worklist 拿有編號、依類型分好的待辦清單。');
      return out.join('\n');
    }
    case 'ack_inbox': {
      const p = await getKv(d, 'mcp_pending', 0);
      if (!p) throw new HttpError(400, '還沒呼叫過 get_inbox');
      await setKv(d, 'mcp_since', p);
      return '已記下：這次之前的意見都確認過了。';
    }
    case 'get_notes': {
      const v = await video(args.video), res = await call(`/videos/${encodeURIComponent(v.id)}`);
      const { list, no } = numbered(res.notes), near = nearby(res.notes, no);
      const notes = list.filter(n => !args.open_only || isOpen(n));
      const text = `■ ${v.name}  [${STATUS[res.info.status] || '待審'}]  共 ${res.notes.length} 則，未完成 ${res.notes.filter(isOpen).length} 則  id=${v.id}\n` + await linkLines(v)
        + (notes.length ? notes.map(n => noteText(n, res.info.fps, res.info.startTc, false, no, near)).join('\n') : '（沒有意見）');
      return [{ type: 'text', text }, ...(args.images === false ? [] : thumbs(notes, no))];
    }
    case 'get_worklist': {
      const v = await video(args.video), res = await call(`/videos/${encodeURIComponent(v.id)}`), { fps, startTc } = res.info;
      const { list, no } = numbered(res.notes), near = nearby(res.notes, no), open = list.filter(isOpen);
      const todo = open.filter(n => !isClient(n) || n.decision === 'accept' || n.decision === 'adjust'), undecided = open.filter(n => isClient(n) && !n.decision);
      const line = (n, part) => {
        const extra = [
          isClient(n) ? `客戶 ${n.by || ''}`.trim() : '',
          hasMarks(n) ? '有畫面標記，見截圖' : '',
          n.refs?.length ? `附 ${n.refs.length} 張參考圖，用 get_note_images 看` : '',
          n.carried ? '上一版帶入，時間碼可能變了' : '',
          near.get(n.id) ? `同一時間點還有 ${near.get(n.id).join('、')}` : '',
        ].filter(Boolean);
        const ps = partsOf(n), i = part ? ps.indexOf(part) : -1;
        if (i >= 0 && ps.length > 1) extra.push(`這則共 ${ps.length} 點，其他點在${[...new Set(ps.filter(p => p !== part).map(p => p.kind))].join('、')}，全部改完才標完成`);
        const label = i >= 0 && ps.length > 1 ? `#${no.get(n.id)}.${i + 1}` : `#${no.get(n.id)}`;
        const body = i >= 0 && ps.length > 1 ? part.text : String(n.text).replace(/\s*\n\s*/g, ' ／ ');
        const out = [`${label} [${timecode(n, fps, startTc)}] ${body}${extra.length ? `（${extra.join('；')}）` : ''}`];
        if (n.decision === 'adjust') out.push(`    → 改法：${n.decisionNote || '（使用者還沒寫改法，先問）'}`);
        for (const r of n.replies || []) out.push(`    ↳ ${r.by || '你'}：${String(r.text).replace(/\n/g, ' ')}`);
        return out.join('\n');
      };
      const out = [`■ ${v.name}  待改 ${todo.length} 則${undecided.length ? `，另有 ${undecided.length} 則客戶意見還沒決定` : ''}  id=${v.id}`, (await linkLines(v)).trimEnd()].filter(Boolean);
      if (!todo.length) out.push('\n目前沒有確定要改的意見。');
      else if (args.order === 'time') out.push('\n照時間：', ...todo.map(n => line(n)));
      else for (const k of [...new Set([...KIND_ORDER.slice(0, -1), ...todo.flatMap(n => partsOf(n).map(p => p.kind)), '其他'])]) {
        const group = todo.flatMap(n => partsOf(n).filter(p => p.kind === k).map(p => [n, p]));
        if (group.length) out.push(`\n## ${k}（${group.length}）`, ...group.map(([n, p]) => line(n, p)));
      }
      if (undecided.length) out.push(`\n## 待使用者決定的客戶意見（${undecided.length}）— 先逐則問：照改／改法調整／不改，再用 record_decision 記下`, ...undecided.map(n => line(n)));
      out.push('\n→ 改完一批就用 set_done 的 notes 一次標完成，例如 notes: ["#3", "#5"]。');
      return [{ type: 'text', text: out.join('\n') }, ...(args.images === false ? [] : thumbs([...todo, ...undecided], no))];
    }
    case 'get_note_images': {
      const v = await video(args.video), { n, res, no } = await noteOf(v, args.note);
      const content = [{ type: 'text', text: noteText(n, res.info.fps, res.info.startTc, false, no) }];
      const shot = String(n.thumb || '').match(/^data:(image\/\w+);base64,(.+)$/);
      if (shot) content.push({ type: 'text', text: '畫面截圖（含審片人畫的標記）：' }, { type: 'image', mimeType: shot[1], data: shot[2] });
      let total = 0;
      for (const [i, r] of (n.refs || []).entries()) {
        const resp = await call(`/images/${encodeURIComponent(r.id)}`, {}, true);
        const buf = await resp.arrayBuffer();
        if ((total += buf.byteLength) > 4_000_000) { content.push({ type: 'text', text: `（參考圖 ${i + 1} 之後太大，先看到這裡）` }); break; }
        content.push({ type: 'text', text: `參考圖 ${i + 1}：` }, { type: 'image', mimeType: resp.headers.get('content-type') || 'image/jpeg', data: b64(buf) });
      }
      if (content.length === 1) content.push({ type: 'text', text: '這則意見沒有截圖或參考圖。' });
      return content;
    }
    case 'set_done': {
      const v = await video(args.video), done = args.done !== false;
      const { found, no } = await notesOf(v, [...(args.notes || []), ...(args.note ? [args.note] : [])]);
      await patchAll(v, found, { done });
      return `已把 ${found.length} 則標成${done ? '已修改' : '未完成'}：\n` + found.map(n => '- ' + short(n, no)).join('\n');
    }
    case 'record_decision': {
      const v = await video(args.video);
      if (!DECISION[args.decision]) throw new HttpError(400, 'decision 要是 accept / adjust / reject');
      const { found, no } = await notesOf(v, [...(args.notes || []), ...(args.note ? [args.note] : [])]);
      await patchAll(v, found, { decision: args.decision, decisionNote: args.comment || '' });
      return `已記下決定：${DECISION[args.decision]}${args.comment ? '：' + args.comment : ''}\n` + found.map(n => '- ' + short(n, no)).join('\n');
    }
    case 'reply_to_note': {
      const v = await video(args.video), { n } = await noteOf(v, args.note);
      if (!String(args.text || '').trim()) throw new HttpError(400, '回覆內容是空的');
      await call(`/videos/${encodeURIComponent(v.id)}/notes/${encodeURIComponent(n.id)}/replies`, { method: 'POST', json: { text: args.text } });
      return '已回覆（對方看得到）。';
    }
    case 'get_share_link': {
      const v = await video(args.video), cut = !!versionOf(v.name)?.internal, label = String(args.label || '').trim().slice(0, 40);
      if (cut && args.audience === 'client') throw new HttpError(400, `「${v.name}」是內部版本，不能分享給客戶。要給客戶看請用檔名沒有「內部」的版本`);
      const internal = cut || args.audience === 'internal';
      if (args.due && !/^\d{4}-\d{2}-\d{2}$/.test(args.due)) throw new HttpError(400, 'due 要寫成 YYYY-MM-DD');
      if (!args.new) {
        // a link locked to one device only works for the person it was made for, so it must be asked for by name
        const fit = (await linksOf(v)).filter(x => x.internal === internal && (label ? x.label === label : !x.lockDevice) && (!args.pin || x.pin));
        if (fit.length > 1) return `「${v.name}」有 ${fit.length} 條能用的連結，請使用者選一條（要新的就用 new: true）：\n` + fit.map(x => '- ' + linkText(x, v)).join('\n');
        if (fit.length) {
          if (args.due) { await call(`/shares/${encodeURIComponent(fit[0].id)}`, { method: 'PATCH', json: { due: args.due } }); fit[0].due = args.due; }
          return `現有的連結可以繼續用：\n- ${linkText(fit[0], v)}${args.days ? '\n（沿用舊連結，到期日沒有變；要照新的天數就用 new: true）' : ''}`;
        }
      }
      const r = await call(`/videos/${encodeURIComponent(v.id)}/shares`, { method: 'POST', json: { label, days: args.days, due: args.due || null, pin: !!args.pin, internal } });
      return `已產生新的分享連結：\n- ${linkText({ ...r, label, internal, due: args.due }, v)}\n（之後的新版本也用同一條連結；可以在片語的「分享」裡取消）`;
    }
    case 'set_review_status': {
      const v = await video(args.video);
      await call(`/videos/${encodeURIComponent(v.id)}`, { method: 'PATCH', json: { status: args.status } });
      return `「${v.name}」改成${STATUS[args.status]}。`;
    }
  }
  throw new HttpError(400, '沒有這個工具：' + name);
}

const rpc = (id, result) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
const rpcError = (id, code, message, status = 200) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }), { status, headers: { 'content-type': 'application/json' } });

export async function onRequest(ctx) {
  const { request, env, waitUntil } = ctx;
  if (request.headers.get('sec-fetch-site') === 'cross-site') return rpcError(null, -32001, '不接受從其他網站送出的請求', 403);
  if (request.method !== 'POST') return new Response('POST JSON-RPC messages here (MCP Streamable HTTP).', { status: 405, headers: { allow: 'POST' } });
  try { await ownerEmail(request, env); } catch (err) { return rpcError(null, -32001, err.message, err.status || 401); }
  let msg;
  try { msg = await request.json(); } catch { return rpcError(null, -32700, 'Parse error', 400); }
  if (Array.isArray(msg)) return rpcError(null, -32600, '一次送一則訊息', 400);
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return new Response(null, { status: 202 }); // notifications need no answer

  if (method === 'initialize') return rpc(id, {
    protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
    capabilities: { tools: {} }, serverInfo: { name: 'clipnote', title: '片語 Clipnote', version: '1.0.0' }, instructions: INSTRUCTIONS });
  if (method === 'ping') return rpc(id, {});
  if (method === 'tools/list') return rpc(id, { tools: TOOLS });
  if (method !== 'tools/call') return rpcError(id, -32601, 'Method not found: ' + method);

  // run the owner API in-process, with the caller's Access credentials
  const origin = new URL(request.url).origin, jwt = request.headers.get('cf-access-jwt-assertion') || '';
  const call = async (path, opts = {}, raw = false) => {
    const url = new URL('/api' + path, origin);
    const headers = { 'cf-access-jwt-assertion': jwt, ...(opts.json ? { 'content-type': 'application/json' } : {}) };
    const res = await ownerApi({ request: new Request(url, { method: opts.method || 'GET', headers, body: opts.json ? JSON.stringify(opts.json) : undefined }),
      env, waitUntil, params: { path: url.pathname.slice(5).split('/').filter(Boolean) } });
    if (raw && res.ok) return res;
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(res.status, j.error || `HTTP ${res.status}`);
    return j;
  };
  try {
    const out = await callTool(params.name, params.arguments || {}, call, await db(env), origin);
    return rpc(id, { content: typeof out === 'string' ? [{ type: 'text', text: out }] : out });
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    return rpc(id, { content: [{ type: 'text', text: '失敗：' + (err.message || err) }], isError: true });
  }
}
