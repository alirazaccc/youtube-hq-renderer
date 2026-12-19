const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execSync } = require('child_process');
const { google } = require('googleapis');
const WebSocket = require('ws');

// Local Three.js (r158 UMD build, three.min.js in repo root). 3D scenes that
// load Three.js from a CDN get the local copy inlined instead, so headless
// renders never wait on (or fail because of) an external CDN. 2D scenes are
// untouched: only <script src=".../three(.min).js"> tags are replaced.
let THREE_JS_INLINE = null;
try {
  THREE_JS_INLINE = fs.readFileSync(path.join(__dirname, 'three.min.js'), 'utf8')
    .replace(/<\/script/gi, '<\\/script');
} catch { /* three.min.js missing: CDN scenes still load over the network */ }

function inlineThreeJs(html) {
  if (!THREE_JS_INLINE) return html;
  let replaced = 0;
  const out = html.replace(
    /<script\b[^>]*\bsrc\s*=\s*(["'])(?:[^"']*\/)?three(?:\.min)?\.js\1[^>]*>\s*<\/script>/gi,
    () => { replaced++; return '<script>\n' + THREE_JS_INLINE + '\n</script>'; }
  );
  if (replaced) console.log(`  Inlined local three.min.js (r158), replaced ${replaced} CDN tag(s)`);
  return out;
}

const HQ_FOLDER_ID = process.env.HQ_FOLDER_ID;
const SA_JSON = process.env.GDRIVE_SERVICE_ACCOUNT_JSON;

if (!HQ_FOLDER_ID || !SA_JSON) {
  console.error('Missing HQ_FOLDER_ID or GDRIVE_SERVICE_ACCOUNT_JSON secret.');
  process.exit(1);
}

function findChrome() {
  const candidates = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chromium binary not found.');
}

async function getDriveClient() {
  const credentials = JSON.parse(SA_JSON);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/drive']
  });
  return google.drive({ version: 'v3', auth });
}

async function listSubfolders(drive, parentId) {
  const res = await drive.files.list({
    q: `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
    pageSize: 50
  });
  return res.data.files || [];
}

async function findFileInFolder(drive, folderId, name) {
  const res = await drive.files.list({
    q: `'${folderId}' in parents and name = '${name.replace(/'/g, "\\'")}' and trashed = false`,
    fields: 'files(id, name, mimeType, size)',
    pageSize: 5
  });
  return (res.data.files || [])[0] || null;
}

async function downloadFile(drive, fileId, destPath) {
  const dest = fs.createWriteStream(destPath);
  const res = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'stream' });
  await new Promise((resolve, reject) => {
    dest.on('finish', resolve);
    dest.on('error', reject);
    res.data.on('error', reject).pipe(dest);
  });
}

async function readJsonFile(drive, fileObj) {
  const tmp = `/tmp/read_${fileObj.id}.json`;
  if (fileObj.mimeType === 'application/vnd.google-apps.document') {
    const res = await drive.files.export({ fileId: fileObj.id, mimeType: 'text/plain' });
    return JSON.parse(res.data);
  }
  await downloadFile(drive, fileObj.id, tmp);
  return JSON.parse(fs.readFileSync(tmp, 'utf8'));
}

async function uploadOrUpdateFile(drive, folderId, name, localPath, mimeType) {
  const existing = await findFileInFolder(drive, folderId, name);
  const media = { mimeType, body: fs.createReadStream(localPath) };
  if (existing) {
    await drive.files.update({ fileId: existing.id, media });
    return existing.id;
  }
  const res = await drive.files.create({
    requestBody: { name, parents: [folderId] },
    media,
    fields: 'id'
  });
  return res.data.id;
}

function extractRmsEnvelope(wavPath, fps) {
  const dur = parseFloat(execSync(`ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${wavPath}"`).toString().trim());
  const rawPcm = '/tmp/vo_pcm.raw';
  execSync(`ffmpeg -y -i "${wavPath}" -f s16le -acodec pcm_s16le -ar 24000 -ac 1 "${rawPcm}" 2>/dev/null`);
  const buf = fs.readFileSync(rawPcm);
  const totalSamples = Math.floor(buf.length / 2);
  const nFrames = Math.ceil(dur * fps);
  const spf = Math.max(1, Math.floor(24000 / fps));
  const env = [];
  for (let f = 0; f < nFrames; f++) {
    let sum = 0, cnt = 0;
    const start = f * spf;
    for (let i = start; i < Math.min(totalSamples, start + spf); i += 6) {
      const s = buf.readInt16LE(i * 2) / 32768;
      sum += s * s; cnt++;
    }
    env.push(Math.min(1, Math.sqrt(sum / Math.max(1, cnt)) * 3.8));
  }
  return { dur, nFrames, env };
}

function waitCDP(port) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    (function loop() {
      http.get(`http://127.0.0.1:${port}/json`, r => {
        let s = ''; r.on('data', c => s += c);
        r.on('end', () => {
          try {
            const p = JSON.parse(s).find(x => x.type === 'page' && x.webSocketDebuggerUrl);
            if (p) return resolve(p.webSocketDebuggerUrl);
          } catch {}
          Date.now() - t0 > 20000 ? reject(new Error('CDP timeout')) : setTimeout(loop, 150);
        });
      }).on('error', () => Date.now() - t0 > 20000 ? reject(new Error('CDP error')) : setTimeout(loop, 150));
    })();
  });
}

async function renderSceneToMp4({ htmlPath, audioPath, outMp4, width, height, fps }) {
  const { dur, nFrames, env } = extractRmsEnvelope(audioPath, fps);
  console.log(`Rendering ${width}x${height} @ ${fps}fps | dur=${dur.toFixed(2)}s | frames=${nFrames}`);
  const port = 9333;
  const chromeBin = findChrome();
  const proc = spawn(chromeBin, [
    '--headless=new', '--no-sandbox', '--disable-gpu-sandbox', '--disable-dev-shm-usage',
    // WebGL on CPU (SwiftShader) for 3D / Three.js scenes; 2D Canvas/SVG unaffected.
    '--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl',
    '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${port}`, `--window-size=${width},${height}`,
    '--hide-scrollbars', '--force-device-scale-factor=1', 'about:blank'
  ], { stdio: 'ignore' });

  try {
    const ws = new WebSocket(await waitCDP(port), { maxPayload: 50 * 1024 * 1024 });
    await new Promise(r => ws.once('open', r));
    let seq = 0; const map = new Map();
    ws.on('message', m => {
      const o = JSON.parse(m);
      if (o.id && map.has(o.id)) {
        const { res, rej } = map.get(o.id); map.delete(o.id);
        o.error ? rej(new Error(o.error.message)) : res(o.result);
      }
    });
    const call = (method, params = {}) => new Promise((res, rej) => {
      const id = ++seq; map.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await call('Page.enable');
    const { frameTree } = await call('Page.getFrameTree');
    await call('Page.setDocumentContent', { frameId: frameTree.frame.id, html: inlineThreeJs(fs.readFileSync(htmlPath, 'utf8')) });
    await new Promise(r => setTimeout(r, 400));
    // 3D scenes may need a moment to initialise; wait (bounded) for renderAt.
    for (let i = 0; i < 60; i++) {
      const chk = await call('Runtime.evaluate', { expression: 'typeof window.renderAt', returnByValue: true });
      if (chk && chk.result && chk.result.value === 'function') break;
      if (i === 59) console.log('  WARNING: window.renderAt not found after 15s, proceeding anyway');
      await new Promise(r => setTimeout(r, 250));
    }

    const enc = spawn('ffmpeg', [
      '-y', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', String(fps), '-i', 'pipe:0',
      '-i', audioPath, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-shortest', outMp4
    ], { stdio: ['pipe', 'ignore', 'pipe'] });
    let errLog = '';
    enc.stderr.on('data', c => errLog += c.toString());

    for (let f = 0; f < nFrames; f++) {
      await call('Runtime.evaluate', { expression: `window.renderAt(${(f / fps).toFixed(4)}, ${env[f].toFixed(4)})` });
      const { data } = await call('Page.captureScreenshot', { format: 'jpeg', quality: 94 });
      if (!enc.stdin.write(Buffer.from(data, 'base64'))) await new Promise(r => enc.stdin.once('drain', r));
      if (f % 600 === 0) console.log(`  frame ${f}/${nFrames}`);
    }
    enc.stdin.end();
    await new Promise((res, rej) => enc.on('close', c => c === 0 ? res() : rej(new Error(errLog.slice(-500)))));
    ws.close();
  } finally {
    proc.kill('SIGKILL');
  }
}

async function processChannelFolder(drive, folder) {
  const jobFile = await findFileInFolder(drive, folder.id, 'render_job.json');
  if (!jobFile) return;
  let job;
  try {
    job = await readJsonFile(drive, jobFile);
  } catch (e) {
    console.log(`[${folder.name}] Skipping invalid render_job.json:`, e.message);
    return;
  }
  if (!job || job.status !== 'READY_TO_RENDER') return;

  console.log(`\n=== [${folder.name}] Found READY_TO_RENDER job: ${job.title} ===`);
  const workDir = `/tmp/work_${folder.id}`;
  fs.mkdirSync(workDir, { recursive: true });

  const sceneFile = await findFileInFolder(drive, folder.id, job.sceneFileName || 'scene.html');
  if (!sceneFile) throw new Error('scene.html not found in folder');
  const localHtml = path.join(workDir, 'scene.html');
  await downloadFile(drive, sceneFile.id, localHtml);

  // Support single audioFileName OR multi-part audioFiles array
  const audioNames = Array.isArray(job.audioFiles) ? job.audioFiles : [job.audioFileName];
  const localAudios = [];
  for (let i = 0; i < audioNames.length; i++) {
    const af = await findFileInFolder(drive, folder.id, audioNames[i]);
    if (!af) throw new Error('Audio file not found: ' + audioNames[i]);
    const lp = path.join(workDir, `audio_${i}${path.extname(audioNames[i]) || '.mp3'}`);
    await downloadFile(drive, af.id, lp);
    localAudios.push(lp);
  }

  let finalAudio = localAudios[0];
  if (localAudios.length > 1) {
    finalAudio = path.join(workDir, 'stitched_vo.wav');
    const listTxt = path.join(workDir, 'alist.txt');
    fs.writeFileSync(listTxt, localAudios.map(p => `file '${p}'`).join('\n'));
    execSync(`ffmpeg -y -f concat -safe 0 -i "${listTxt}" -ar 24000 -ac 1 "${finalAudio}" 2>/dev/null`);
  }

  const outName = job.outputVideoFileName || `Rendered_${Date.now()}.mp4`;
  const outMp4 = path.join(workDir, outName);
  await renderSceneToMp4({
    htmlPath: localHtml,
    audioPath: finalAudio,
    outMp4,
    width: Number(job.width || 1920),
    height: Number(job.height || 1080),
    fps: Number(job.fps || 24)
  });

  console.log(`[${folder.name}] Uploading full-quality MP4 (${(fs.statSync(outMp4).size / 1024 / 1024).toFixed(2)} MB) to Drive...`);
  await uploadOrUpdateFile(drive, folder.id, outName, outMp4, 'video/mp4');

  // Create upload_job.json (READY_TO_UPLOAD) for the channel's existing Apps Script trigger!
  const uploadJob = {
    status: 'PENDING_MANAGER_REVIEW',
    videoFileName: outName,
    thumbFileName: job.thumbFileName || '',
    title: job.title,
    description: job.description || '',
    tags: job.tags || [],
    categoryId: String(job.categoryId || '27'),
    privacyStatus: String(job.privacyStatus || 'unlisted'),
    madeForKids: Boolean(job.madeForKids || false),
    firstComment: job.firstComment || ''
  };
  const upJobPath = path.join(workDir, 'upload_job.json');
  fs.writeFileSync(upJobPath, JSON.stringify(uploadJob, null, 2));
  await uploadOrUpdateFile(drive, folder.id, 'upload_job.json', upJobPath, 'application/json');

  // Mark render_job.json as DONE
  job.status = 'DONE';
  job.renderedAt = new Date().toISOString();
  job.outputVideoFileName = outName;
  const donePath = path.join(workDir, 'render_job.json');
  fs.writeFileSync(donePath, JSON.stringify(job, null, 2));
  await uploadOrUpdateFile(drive, folder.id, 'render_job.json', donePath, 'application/json');
  console.log(`[${folder.name}] DONE! Waiting for Manager HQ approval (PENDING_MANAGER_REVIEW).`);
}

(async () => {
  const drive = await getDriveClient();
  const folders = await listSubfolders(drive, HQ_FOLDER_ID);
  console.log(`Scanning ${folders.length} channel folders inside HQ...`);
  let hadError = false;
  for (const f of folders) {
    try {
      await processChannelFolder(drive, f);
    } catch (e) {
      hadError = true;
      console.error(`[${f.name}] ERROR:`, e.message);
    }
  }
  if (hadError) process.exit(1);
})();
