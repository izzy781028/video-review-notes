// Share links for outside reviewers: /s/#t=<token> serves the app in guest mode, /s/api/* is its API.
// Cloudflare Access is bypassed for /s; the share token (plus optional PIN / device lock) is the gate.
import { HttpError, json, handle, body } from '../../lib/http.js';
import { db, getConfig } from '../../lib/db.js';
import { videoInFolder, streamVideo, listVideos, fileModified } from '../../lib/google.js';
import { transcribe, polish } from '../../lib/ai.js';
import { resolveShare, who, whoLabel } from '../../lib/share.js';
import { saveImage, imageResponse, deleteImage, inShareFamily, spendImage } from '../../lib/images.js';
import { dueOf } from '../../lib/ops.js';
import { listNotes, putNote, deleteNote, getVideo, patchVideo, STATUSES, notify, spend, dailyLimit, usedToday, addReply, deleteReply,
  rememberNames, followLatest, earlierNotes, submitNotes, noteActivity, sendDigests, nameGuest } from '../../lib/core.js';

const forGuest = notes => notes.map(({ decision, decisionNote, carried, origAuthor, ...n }) => n);

const api = handle(async ({ request, env, params, waitUntil }) => {
  const url = new URL(request.url);
  const path = '/' + [].concat(params.path || []).slice(1).join('/');
  const method = request.method;
  const opening = path === '/info';
  const { share, d, setCookies } = await resolveShare(request, env, url, { opening });
  const me = who(share, request);
  // earlier bursts that have gone quiet (on the page's periodic sync, not on every video range request)
  if (method === 'GET' && (path === '/notes' || path === '/info')) waitUntil(sendDigests(d, env).catch(err => console.error('digest', err)));
  const withCookies = res => { setCookies.forEach(c => res.headers.append('set-cookie', c)); return res; };
  let m;

  if (path === '/info' && method === 'GET') {
    // the link opens the newest version of its video
    const files = await listVideos(env).catch(() => null);
    let followed = false;
    if (files) { await rememberNames(d, files); followed = await followLatest(d, share, files); }
    const meta = await videoInFolder(env, share.video);
    const config = await getConfig(d);
    await d.prepare('INSERT INTO opens (share, at, ua, place) VALUES (?, ?, ?, ?)')
      .bind(share.id, Date.now(), (request.headers.get('user-agent') || '').slice(0, 300),
        [request.cf?.city, request.cf?.country].filter(Boolean).join(', ')).run();
    return withCookies(json({
      role: 'guest', name: share.label, expires: share.expires, due: await dueOf(d, share.id),
      video: { id: share.video, name: meta.name }, info: await getVideo(d, share.video),
      config: { autoPolish: config.autoPolish, polishImage: config.polishImage },
      limit: await dailyLimit(d, env, share.id), used: await usedToday(d, share.id),
      notes: forGuest(await listNotes(d, share.video, share.internal ? undefined : me.author)),
      internal: share.internal, me: me.author, uploaded: files?.find(f => f.id === share.video)?.modifiedTime ? Date.parse(files.find(f => f.id === share.video).modifiedTime) : null,
      previous: await earlierNotes(d, share, me.author), newer: followed || share.video !== share.origVideo,
    }));
  }
  if (path === '/media') return withCookies(await streamVideo(env, share.video, request));

  if (path === '/notes' && method === 'GET') return json({ notes: forGuest(await listNotes(d, share.video, share.internal ? undefined : me.author)) });
  if (path === '/name' && method === 'POST') { await nameGuest(d, me, (await body(request)).code); return json({ ok: true }); }
  if ((m = path.match(/^\/notes\/([\w-]+)$/))) {
    if (method === 'PUT') {
      await putNote(d, share.video, m[1], await body(request), me);
      if (!share.internal) waitUntil(noteActivity(d, env, share, me, share.video, m[1], url.origin).catch(err => console.error('note alert', err)));
      return json({ ok: true });
    }
    if (method === 'DELETE') { await deleteNote(d, share.video, m[1], me); return json({ ok: true }); }
  }
  if ((m = path.match(/^\/notes\/([\w-]+)\/replies$/)) && method === 'POST') {
    const reply = await addReply(d, share.video, m[1], (await body(request)).text, { ...me, team: share.internal });
    if (!share.internal) waitUntil(notify(d, env, 'reply', `${whoLabel(me)} 在「${share.video_name}」回覆：${reply.text.slice(0, 60)}`, share.id));
    return json({ reply });
  }
  if ((m = path.match(/^\/replies\/([\w-]+)$/)) && method === 'DELETE') { await deleteReply(d, share.video, m[1], me); return json({ ok: true }); }

  // reference images: upload to this share's video; view images on it and its earlier versions; delete only your own
  if (path === '/images' && method === 'POST') { await spendImage(d, share); return json(await saveImage(d, share.video, me.author, request)); }
  if ((m = path.match(/^\/images\/([\w-]+)$/))) {
    if (method === 'GET') return withCookies(await imageResponse(d, m[1], row => inShareFamily(d, share, row.video)));
    if (method === 'DELETE') { await deleteImage(d, m[1], me); return json({ ok: true }); }
  }

  if (path === '/submit' && method === 'POST') {
    const { total, sent } = await submitNotes(d, share.video, me.author, me.rid);
    if (!total) throw new HttpError(400, '還沒有任何意見。沒有要修改的話，請按「核准」。');
    if (!sent) throw new HttpError(400, '意見都已經送出了。');
    const info = await patchVideo(d, share.video, { status: 'changes', statusBy: whoLabel(me), statusAt: Date.now() });
    waitUntil(notify(d, env, 'submit', `${whoLabel(me)} 送出 ${sent} 則修改意見：「${share.video_name}」`, share.id));
    return json({ info, sent, notes: forGuest(await listNotes(d, share.video, me.author)) });
  }

  if (path === '/status' && method === 'POST') {
    const { status } = await body(request);
    if (!(status in STATUSES) || status === 'review') throw new HttpError(400, '狀態錯誤');
    const info = await patchVideo(d, share.video, { status, statusBy: whoLabel(me), statusAt: Date.now() });
    if (!share.internal) waitUntil(notify(d, env, 'status', `${whoLabel(me)} 把「${share.video_name}」標為「${STATUSES[status]}」`, share.id));
    return json({ info });
  }

  if (path === '/stt' && method === 'POST') {
    await spend(d, env, share, waitUntil);
    const form = await request.formData(), config = await getConfig(d);
    return json({ text: await transcribe(env, form.get('file'), config.terms.split('\n').map(s => s.trim()).filter(Boolean)) });
  }
  if (path === '/polish' && method === 'POST') {
    await spend(d, env, share, waitUntil);
    return json({ text: await polish(env, await getConfig(d), await body(request)) });
  }
  throw new HttpError(404, '找不到這個功能');
});

// the clipnote-ai Worker's schedule calls this every few minutes (same secret as the AI relay)
const same = (a, b) => { if (!a || !b || a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };
async function digestHook({ request, env }) {
  if (request.method !== 'POST' || !same(request.headers.get('x-clipnote-proxy') || '', env.AI_PROXY_TOKEN || '')) return json({ error: 'forbidden' }, 403);
  await sendDigests(await db(env), env);
  return json({ ok: true });
}

export async function onRequest(context) {
  const segs = [].concat(context.params.path || []);
  if (segs[0] === 'hook' && segs[1] === 'digest') return digestHook(context);
  if (segs[0] === 'api') return api(context);
  // icons and the manifest are referenced relatively, so /s/icons/... must serve the real files
  if (segs[0] === 'icons' || segs[0] === 'manifest.webmanifest')
    return context.env.ASSETS.fetch(new URL('/' + segs.map(encodeURIComponent).join('/'), context.request.url));
  // Any other /s/... path is the app itself; it switches to guest mode on its own.
  return context.env.ASSETS.fetch(new URL('/', context.request.url));
}
