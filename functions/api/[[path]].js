// Owner API. Reachable only through Cloudflare Access, and every request's Access JWT is verified again here.
import { HttpError, json, handle, body, randomId } from '../../lib/http.js';
import { db, getConfig, setKv, getKv, DEFAULT_CONFIG } from '../../lib/db.js';
import { ownerEmail } from '../../lib/auth.js';
import { folderId, listVideos, videoInFolder, streamVideo, canTrash, trashVideo, fileModified, startUpload, uploadChunk, cancelUpload } from '../../lib/google.js';
import { transcribe, polish, summarize } from '../../lib/ai.js';
import { saveImage, imageResponse, deleteImage } from '../../lib/images.js';
import { health, sawService, shareProgress, dueOf, setDue, dueAlerts, exportAll, orphans, cleanup, todo } from '../../lib/ops.js';
import { listNotes, putNote, deleteNote, getVideo, patchVideo, STATUSES, usedToday, addAllowance, dailyLimit,
  cleanLimit, sendDigests, addReply, deleteReply, rememberNames, previousVersions, carryNotes, versionOf, followLatest } from '../../lib/core.js';

const OWNER = { author: 'owner' };

export const onRequest = handle(async ({ request, env, params, waitUntil }) => {
  const url = new URL(request.url);
  const path = '/' + [].concat(params.path || []).join('/');
  const method = request.method;
  // browsers say where a request came from; scripts (clipnote.py, Claude Code) send nothing and are not affected
  if (method !== 'GET' && request.headers.get('sec-fetch-site') === 'cross-site') throw new HttpError(403, '不接受從其他網站送出的請求');
  const email = await ownerEmail(request, env);
  const d = await db(env);
  if (email === 'local-claude') waitUntil(sawService(d));
  let m;

  // ---------- uploading a video into the review folder ----------
  const kv = { get: (k, f) => getKv(d, k, f), set: (k, v) => setKv(d, k, v), del: k => d.prepare('DELETE FROM kv WHERE k = ?').bind(k).run() };
  if (path === '/upload/start' && method === 'POST') return json(await startUpload(env, d, kv, await body(request)));
  if ((m = path.match(/^\/upload\/(\w{32})$/))) {
    if (method === 'GET') return json(await uploadChunk(kv, m[1], 0, null)); // where to carry on after a broken piece
    if (method === 'DELETE') { await cancelUpload(kv, m[1]); return json({ ok: true }); }
    if (method === 'PUT') {
      const buf = await request.arrayBuffer(), start = Math.round(+url.searchParams.get('start'));
      if (!buf.byteLength || buf.byteLength > 16 * 1024 * 1024 || !(start >= 0)) throw new HttpError(400, '上傳的片段不對');
      return json(await uploadChunk(kv, m[1], start, buf));
    }
  }

  // ---------- 系統狀態, backup, cleanup ----------
  if (path === '/health' && method === 'GET') return json(await health(env, d, await getConfig(d)));
  if (path === '/export' && method === 'GET') return json(await exportAll(d));
  if (path === '/todo' && method === 'GET') return json({ videos: await todo(env, d) });
  if (path === '/cleanup' && method === 'GET') return json({ orphans: await orphans(env, d) });
  if (path === '/cleanup' && method === 'POST') return json({ cleared: await cleanup(env, d, (await body(request)).ids) });

  if (path === '/me' && method === 'GET')
    return json({ role: 'owner', email, config: await getConfig(d), drive: !!folderId(env), limit: await dailyLimit(d, env) });

  if (path === '/config' && method === 'PUT') {
    const input = await body(request), config = await getConfig(d);
    for (const k of Object.keys(DEFAULT_CONFIG)) if (k in input) config[k] = typeof DEFAULT_CONFIG[k] === 'boolean' ? !!input[k] : String(input[k]).slice(0, 20000);
    if ('guestLimit' in input) config.guestLimit = cleanLimit(input.guestLimit) ? String(cleanLimit(input.guestLimit)) : '';
    await setKv(d, 'config', config);
    return json({ config });
  }

  // Drive folder listing, with note counts, new guest notes since the owner last looked, and review status.
  if (path === '/videos' && method === 'GET') {
    const files = await listVideos(env);
    await rememberNames(d, files);
    const seen = await getKv(d, 'seen', {});
    const { results } = await d.prepare('SELECT video, author, updated FROM notes').all();
    const { results: infos } = await d.prepare("SELECT k, v FROM kv WHERE k LIKE 'video:%'").all();
    const status = Object.fromEntries(infos.map(r => [r.k.slice(6), JSON.parse(r.v).status]));
    for (const f of files) {
      const rows = results.filter(r => r.video === f.id);
      f.notes = rows.length;
      f.fresh = rows.filter(r => r.author !== 'owner' && r.updated > (seen[f.id] || 0)).length;
      f.status = status[f.id] || 'review';
    }
    return json({ files, canDelete: canTrash(env), canUpload: canTrash(env) });
  }

  if ((m = path.match(/^\/videos\/([\w-]+)\/media$/))) {
    await videoInFolder(env, m[1]);
    return streamVideo(env, m[1], request);
  }

  if ((m = path.match(/^\/videos\/([\w-]+)$/))) {
    const id = m[1];
    if (method === 'GET') {
      const meta = await videoInFolder(env, id);
      await rememberNames(d, [{ id, name: meta.name }]);
      const seen = await getKv(d, 'seen', {});
      seen[id] = Date.now();
      await setKv(d, 'seen', seen);
      return json({ id, name: meta.name, info: await getVideo(d, id), notes: await listNotes(d, id), uploaded: await fileModified(env, id) });
    }
    if (method === 'PATCH') {
      const input = await body(request), patch = {};
      // auto: detected from the file; otherwise the owner set it by hand
      if (input.fps) Object.assign(patch, { fps: String(input.fps).slice(0, 10), fpsAuto: !!input.auto });
      if (input.startTc) Object.assign(patch, { startTc: String(input.startTc).slice(0, 12), startTcAuto: !!input.auto });
      if (input.status in STATUSES) Object.assign(patch, { status: input.status, statusBy: '你', statusAt: Date.now() });
      return json({ info: await patchVideo(d, id, patch) });
    }
    // to the Drive trash via the owner's helper; notes stay in the database
    if (method === 'DELETE') return json({ ok: true, ...await trashVideo(env, id) });
  }

  if ((m = path.match(/^\/videos\/([\w-]+)\/notes$/)) && method === 'GET') return json({ notes: await listNotes(d, m[1]) });

  // reference images on notes
  if ((m = path.match(/^\/videos\/([\w-]+)\/images$/)) && method === 'POST') {
    await videoInFolder(env, m[1]);
    return json(await saveImage(d, m[1], 'owner', request));
  }
  if ((m = path.match(/^\/images\/([\w-]+)$/))) {
    if (method === 'GET') return imageResponse(d, m[1]);
    if (method === 'DELETE') { await deleteImage(d, m[1], { author: 'owner' }); return json({ ok: true }); }
  }

  // earlier versions of the same video (same name, lower _vN), and carrying their open notes over
  if ((m = path.match(/^\/videos\/([\w-]+)\/versions$/)) && method === 'GET') {
    const meta = await videoInFolder(env, m[1]);
    const inFolder = new Set((await listVideos(env)).map(f => f.id));
    return json({ current: versionOf(meta.name), previous: await previousVersions(d, m[1], meta.name, inFolder) });
  }
  if ((m = path.match(/^\/videos\/([\w-]+)\/carry$/)) && method === 'POST') {
    const meta = await videoInFolder(env, m[1]);
    const { from } = await body(request), names = await getKv(d, 'names', {});
    const a = versionOf(meta.name), b = versionOf(names[from]);
    if (!a || !b || a.family !== b.family || b.v >= a.v) throw new HttpError(400, '只能從同一支影片的舊版本帶入意見');
    const added = await carryNotes(d, m[1], from, names[from]);
    return json({ added, notes: await listNotes(d, m[1]) });
  }

  if ((m = path.match(/^\/videos\/([\w-]+)\/notes\/([\w-]+)\/replies$/)) && method === 'POST') {
    const config = await getConfig(d);
    return json({ reply: await addReply(d, m[1], m[2], (await body(request)).text, { author: 'owner', name: config.reviewer || '你' }) });
  }
  if ((m = path.match(/^\/videos\/([\w-]+)\/replies\/([\w-]+)$/)) && method === 'DELETE') {
    await deleteReply(d, m[1], m[2], OWNER);
    return json({ ok: true });
  }

  // Every open (not done) note across the folder's videos, flagged new when changed after `since`.
  // Screenshots are left out unless thumbs=1, so the local Claude helper gets a small, readable payload.
  if (path === '/inbox' && method === 'GET') {
    const since = +url.searchParams.get('since') || 0, thumbs = url.searchParams.get('thumbs') === '1';
    const files = await listVideos(env);
    const { results: infos } = await d.prepare("SELECT k, v FROM kv WHERE k LIKE 'video:%'").all();
    const info = Object.fromEntries(infos.map(r => [r.k.slice(6), JSON.parse(r.v)]));
    const videos = [];
    for (const f of files) {
      const open = (await listNotes(d, f.id)).filter(n => !n.done && n.decision !== 'reject')
        .sort((a, b) => (a.general ? -1 : a.t) - (b.general ? -1 : b.t))
        .map(({ thumb, ...n }) => ({ ...n, new: n.updated > since, ...(thumbs ? { thumb } : {}) }));
      const i = info[f.id] || {};
      if (open.length || (i.statusAt || 0) > since)
        videos.push({ id: f.id, name: f.name, status: i.status || 'review', statusBy: i.statusBy || null, statusAt: i.statusAt || null,
          fps: i.fps || '29.97', startTc: i.startTc || '00:00:00:00', open: open.length, new: open.filter(n => n.new).length, notes: open });
    }
    return json({ now: Date.now(), since, videos });
  }
  if ((m = path.match(/^\/videos\/([\w-]+)\/notes\/([\w-]+)$/))) {
    if (method === 'PUT') { await putNote(d, m[1], m[2], await body(request), OWNER); return json({ ok: true }); }
    if (method === 'DELETE') { await deleteNote(d, m[1], m[2], OWNER); return json({ ok: true }); }
    if (method === 'PATCH') {
      const note = (await listNotes(d, m[1])).find(n => n.id === m[2]);
      if (!note) throw new HttpError(404, '找不到這則意見');
      const input = await body(request);
      if ('done' in input) note.done = !!input.done;
      // the owner's call on a client's note: accept (as written), adjust (do it differently), reject (won't change)
      if ('decision' in input) {
        if (input.decision && !['accept', 'adjust', 'reject'].includes(input.decision)) throw new HttpError(400, '決定只能是 accept、adjust 或 reject');
        note.decision = input.decision || null;
        note.decisionNote = String(input.decisionNote || '').slice(0, 2000) || null;
      }
      await putNote(d, m[1], m[2], note, OWNER);
      return json({ ok: true, done: note.done, decision: note.decision || null });
    }
  }

  // ---------- share links ----------
  if ((m = path.match(/^\/videos\/([\w-]+)\/shares$/))) {
    const video = m[1];
    if (method === 'GET') {
      // links made for any version of this video (they all follow to the newest one)
      const names = await getKv(d, 'names', {}), me = versionOf(names[video]);
      const ids = [...new Set([video, ...(me ? Object.keys(names).filter(id => versionOf(names[id])?.family === me.family) : [])])];
      const { results } = await d.prepare(`SELECT s.*, (SELECT COUNT(*) FROM opens o WHERE o.share = s.id) AS opens
        FROM shares s WHERE s.video IN (${ids.map(() => '?').join(',')}) AND s.revoked = 0 ORDER BY s.created DESC`).bind(...ids).all();
      const shares = [], files = await listVideos(env).catch(() => null);
      for (const s of results) {
        // move the link to the newest version now, so the message names the version the client will see
        if (files) { const cur = await getKv(d, 'sharecur:' + s.id, null);
          await followLatest(d, { id: s.id, origName: s.video_name, video: cur?.id || s.video, video_name: cur?.name || s.video_name }, files); }
        const last = await d.prepare('SELECT at, ua, place FROM opens WHERE share = ? ORDER BY at DESC LIMIT 5').bind(s.id).all();
        const { results: ppl } = await d.prepare("SELECT DISTINCT json_extract(data, '$.by') AS by FROM notes WHERE author = ?").bind('share:' + s.id).all();
        shares.push({ id: s.id, label: s.label, people: ppl.map(p => p.by).filter(Boolean), token: s.token, pin: s.pin, lockDevice: !!s.lock_device, created: s.created,
          limit: await dailyLimit(d, env, s.id), ownLimit: cleanLimit(await getKv(d, 'sharelimit:' + s.id, 0)),
          madeFor: s.video_name, follows: !!me, internal: !!(await getKv(d, 'shareinternal:' + s.id, false)), due: await dueOf(d, s.id), progress: await shareProgress(d, s),
          expires: s.expires, opens: s.opens, recent: last.results, used: await usedToday(d, s.id) });
      }
      return json({ shares, limit: await dailyLimit(d, env) });
    }
    if (method === 'POST') {
      const meta = await videoInFolder(env, video);
      const input = await body(request);
      const label = String(input.label || '').trim().slice(0, 40);
      // the label is optional: an open link where everyone types their own name
      const days = Math.min(90, Math.max(1, +input.days || 14));
      const share = { id: randomId(9), token: randomId(24), label, pin: input.pin ? String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0') : null,
        lock: input.lockDevice ? 1 : 0, created: Date.now(), expires: Date.now() + days * 86400e3 };
      await d.prepare(`INSERT INTO shares (id, token, video, video_name, label, pin, lock_device, created, expires)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(share.id, share.token, video, meta.name, label, share.pin, share.lock, share.created, share.expires).run();
      if (input.due) await setDue(d, share.id, String(input.due));
      // a file named …_內部 is an internal cut: its links are always internal, whatever the form said
      if (input.internal || versionOf(meta.name)?.internal) await setKv(d, 'shareinternal:' + share.id, true);
      if (cleanLimit(input.limit)) await setKv(d, 'sharelimit:' + share.id, cleanLimit(input.limit));
      return json({ id: share.id, token: share.token, pin: share.pin, expires: share.expires });
    }
  }
  if ((m = path.match(/^\/shares\/([\w-]+)$/)) && method === 'PATCH') {
    const input = await body(request);
    if ('due' in input) await setDue(d, m[1], input.due ? String(input.due) : null);
    if ('limit' in input) {
      if (cleanLimit(input.limit)) await setKv(d, 'sharelimit:' + m[1], cleanLimit(input.limit));
      else await d.prepare('DELETE FROM kv WHERE k = ?').bind('sharelimit:' + m[1]).run();
    }
    return json({ ok: true, due: await dueOf(d, m[1]) });
  }
  if ((m = path.match(/^\/shares\/([\w-]+)$/)) && method === 'DELETE') {
    await d.prepare('UPDATE shares SET revoked = 1 WHERE id = ?').bind(m[1]).run();
    return json({ ok: true });
  }
  if ((m = path.match(/^\/shares\/([\w-]+)\/more$/)) && method === 'POST') {
    await addAllowance(d, m[1], await dailyLimit(d, env, m[1]));
    return json({ ok: true });
  }

  // ---------- notifications ----------
  if (path === '/alerts' && method === 'GET') {
    await dueAlerts(d, env).catch(err => console.error('due alerts', err));
    waitUntil(sendDigests(d, env).catch(err => console.error('digest', err)));
    const { results } = await d.prepare('SELECT id, at, kind, share, text FROM alerts WHERE seen = 0 ORDER BY at DESC LIMIT 20').all();
    // the video each alert is about: the one its share link shows now
    const where = {};
    for (const id of new Set(results.map(a => a.share).filter(Boolean))) {
      const cur = await getKv(d, 'sharecur:' + id, null);
      where[id] = cur?.id || (await d.prepare('SELECT video FROM shares WHERE id = ?').bind(id).first())?.video || null;
    }
    return json({ alerts: results.map(a => ({ ...a, video: where[a.share] || null })) });
  }
  if (path === '/alerts/seen' && method === 'POST') {
    await d.prepare('UPDATE alerts SET seen = 1 WHERE seen = 0').run();
    return json({ ok: true });
  }

  // ---------- speech and AI (owner: no daily cap) ----------
  if (path === '/stt' && method === 'POST') {
    const form = await request.formData(), config = await getConfig(d);
    return json({ text: await transcribe(env, form.get('file'), config.terms.split('\n').map(s => s.trim()).filter(Boolean)) });
  }
  if (path === '/polish' && method === 'POST')
    return json({ text: await polish(env, await getConfig(d), await body(request)) });
  if (path === '/summary' && method === 'POST')
    return json({ summary: await summarize(env, await getConfig(d), await body(request)) });

  throw new HttpError(404, '找不到這個功能');
});
