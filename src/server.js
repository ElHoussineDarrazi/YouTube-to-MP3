const express = require('express');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');
const archiver = require('archiver');

const app = express();
const PORT = process.env.PORT || 3000;
const DOWNLOADS_DIR = path.join(__dirname, '..', 'downloads');
const MAX_CONCURRENCY = parseInt(process.env.MAX_CONCURRENCY || '3', 10);

// In-memory tracking of active conversions
const activeJobs = new Map(); // jobId -> { url, status, startedAt, proc }

['downloads', 'uploads'].forEach(dir => {
  const p = path.join(__dirname, '..', dir);
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
});

const upload = multer({
  dest: path.join(__dirname, '..', 'uploads'),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/json' || file.originalname.endsWith('.json')) cb(null, true);
    else cb(new Error('Only JSON files are allowed'), false);
  }
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/downloads', express.static(DOWNLOADS_DIR));

function getBitrate(q) { return q === '0' ? '320k' : q === '5' ? '256k' : '192k'; }
const YT_REGEX = /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\/.+/;

// ---------- HEALTH ----------
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ---------- SINGLE CONVERT ----------
app.post('/api/convert', async (req, res) => {
  const { url, quality } = req.body;
  if (!url) return res.status(400).json({ error: 'YouTube URL is required' });
  if (!YT_REGEX.test(url.trim())) return res.status(400).json({ error: 'Invalid YouTube URL format' });

  const jobId = uuidv4();
  const outputDir = path.join(DOWNLOADS_DIR, jobId);
  fs.mkdirSync(outputDir, { recursive: true });

  try {
    const bitrate = getBitrate(quality || '0');
    res.json({ jobId, status: 'converting', message: 'Download in progress...' });

    const outputTemplate = path.join(outputDir, '%(title)s.%(ext)s');
    const logFile = path.join(outputDir, 'convert.log');
    fs.writeFileSync(logFile, `[${new Date().toISOString()}] Starting conversion: ${url}\n`);

    // Track in active jobs
    activeJobs.set(jobId, { url, status: 'converting', startedAt: new Date().toISOString() });

    const proc = spawn('yt-dlp', [
      '-f', 'bestaudio', '--extract-audio', '--audio-format', 'mp3',
      '--audio-quality', bitrate, '-o', outputTemplate,
      '--embed-thumbnail', '--convert-thumbnail', 'jpg',
      '--no-colors', '--newline', url.trim()
    ], { timeout: 600000 });

    activeJobs.get(jobId).proc = proc;

    const logStream = fs.createWriteStream(logFile, { flags: 'a' });
    proc.stdout.on('data', (data) => logStream.write(data.toString()));
    proc.stderr.on('data', (data) => logStream.write(data.toString()));

    proc.on('close', (code) => {
      activeJobs.delete(jobId);
      logStream.end();
      if (code !== 0) {
        const logContent = fs.readFileSync(logFile, 'utf8');
        const errorMsg = logContent.slice(-500).split('\n').slice(-5).join('\n');
        fs.writeFileSync(path.join(outputDir, 'status.json'), JSON.stringify({ status: 'error', url, error: errorMsg }));
        return;
      }
      const files = fs.readdirSync(outputDir).filter(f => f.endsWith('.mp3'));
      if (files.length === 0) {
        fs.writeFileSync(path.join(outputDir, 'status.json'), JSON.stringify({ status: 'error', url, error: 'No MP3 file generated' }));
        return;
      }
      const mp3File = files[0];
      const stats = fs.statSync(path.join(outputDir, mp3File));
      fs.writeFileSync(path.join(outputDir, 'status.json'), JSON.stringify({
        status: 'completed', url, filename: mp3File,
        downloadUrl: `/downloads/${jobId}/${encodeURIComponent(mp3File)}`,
        size: stats.size, sizeFormatted: (stats.size / (1024 * 1024)).toFixed(2) + ' MB'
      }));
    });

    proc.on('error', () => activeJobs.delete(jobId));

  } catch (err) {
    activeJobs.delete(jobId);
    fs.rmSync(outputDir, { recursive: true, force: true });
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// ---------- BATCH CONVERT (PARALLEL) ----------
app.post('/api/batch-convert', upload.single('file'), async (req, res) => {
  let urls = [];
  if (req.file) {
    try { urls = JSON.parse(fs.readFileSync(req.file.path, 'utf8')); fs.unlinkSync(req.file.path); }
    catch (err) { return res.status(400).json({ error: 'Invalid JSON file: ' + err.message }); }
  } else if (req.body && req.body.urls) {
    try { urls = typeof req.body.urls === 'string' ? JSON.parse(req.body.urls) : req.body.urls; }
    catch (err) { return res.status(400).json({ error: 'Invalid URLs format: ' + err.message }); }
  } else { return res.status(400).json({ error: 'No file uploaded or URLs provided.' }); }

  if (!Array.isArray(urls) || urls.length === 0)
    return res.status(400).json({ error: 'The JSON must contain an array of YouTube URLs' });

  const quality = req.body.quality || '0';
  const batchId = uuidv4();
  const bitrate = getBitrate(quality);
  const total = urls.length;

  const batchState = { batchId, total, processed: 0, active: 0, status: 'running', startedAt: new Date().toISOString(), results: [] };
  fs.writeFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), JSON.stringify(batchState, null, 2));
  res.json({ batchId, total, status: 'started', message: `Batch started for ${total} URL(s) with concurrency ${MAX_CONCURRENCY}` });

  let index = 0;

  const processOne = (url) => new Promise((resolve) => {
    if (!url || !YT_REGEX.test(url.trim())) {
      const s = JSON.parse(fs.readFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), 'utf8'));
      s.processed++; s.active = Math.max(0, s.active - 1);
      s.results.push({ url, status: 'error', error: 'Invalid YouTube URL format' });
      fs.writeFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), JSON.stringify(s, null, 2));
      resolve(); return;
    }

    const jobId = uuidv4();
    const outputDir = path.join(DOWNLOADS_DIR, jobId);
    fs.mkdirSync(outputDir, { recursive: true });
    const logFile = path.join(outputDir, 'convert.log');
    const outputTemplate = path.join(outputDir, '%(title)s.%(ext)s');

    fs.writeFileSync(logFile, `[${new Date().toISOString()}] Starting conversion: ${url}\n`);

    // Track active
    activeJobs.set(jobId, { url, status: 'converting', batchId, startedAt: new Date().toISOString() });

    const proc = spawn('yt-dlp', [
      '-f', 'bestaudio', '--extract-audio', '--audio-format', 'mp3',
      '--audio-quality', bitrate, '-o', outputTemplate,
      '--embed-thumbnail', '--convert-thumbnail', 'jpg',
      '--no-colors', '--progress-template', 'download:[download] %(progress._default_template)s',
      '--newline', url
    ], { timeout: 600000 });

    activeJobs.get(jobId).proc = proc;

    const logStream = fs.createWriteStream(logFile, { flags: 'a' });
    proc.stdout.on('data', (d) => logStream.write(d.toString()));
    proc.stderr.on('data', (d) => logStream.write(d.toString()));

    proc.on('close', (code) => {
      activeJobs.delete(jobId);
      logStream.end();
      const s = JSON.parse(fs.readFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), 'utf8'));
      s.processed++; s.active = Math.max(0, s.active - 1);

      if (code !== 0) {
        const lc = fs.readFileSync(logFile, 'utf8');
        s.results.push({ url, jobId, status: 'error', error: lc.slice(-500).split('\n').slice(-5).join('\n') });
      } else {
        const files = fs.readdirSync(outputDir).filter(f => f.endsWith('.mp3'));
        if (files.length === 0) s.results.push({ url, jobId, status: 'error', error: 'No MP3 file generated' });
        else {
          const mp3File = files[0];
          const stats = fs.statSync(path.join(outputDir, mp3File));
          s.results.push({ url, jobId, status: 'completed', filename: mp3File,
            downloadUrl: `/downloads/${jobId}/${encodeURIComponent(mp3File)}`,
            size: stats.size, sizeFormatted: (stats.size / (1024 * 1024)).toFixed(2) + ' MB' });
        }
      }
      const last = s.results[s.results.length - 1];
      if (last && last.jobId) fs.writeFileSync(path.join(DOWNLOADS_DIR, last.jobId, 'status.json'), JSON.stringify(last, null, 2));
      fs.writeFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), JSON.stringify(s, null, 2));
      resolve();
    });
    proc.on('error', () => activeJobs.delete(jobId));
  });

  const launcher = async () => {
    while (index < urls.length) {
      const s = JSON.parse(fs.readFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), 'utf8'));
      if (s.active >= MAX_CONCURRENCY) { await new Promise(r => setTimeout(r, 500)); continue; }
      const url = urls[index++].trim();
      s.active++;
      fs.writeFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), JSON.stringify(s, null, 2));
      processOne(url).catch(() => {});
    }
    while (true) {
      const s = JSON.parse(fs.readFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), 'utf8'));
      if (s.active === 0 && s.processed >= urls.length) break;
      await new Promise(r => setTimeout(r, 500));
    }
    const final = JSON.parse(fs.readFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), 'utf8'));
    final.status = 'completed';
    fs.writeFileSync(path.join(DOWNLOADS_DIR, `${batchId}-results.json`), JSON.stringify(final, null, 2));
  };
  launcher();
});

// ---------- ACTIVE CONVERSIONS ----------
app.get('/api/active', (req, res) => {
  const jobs = [];
  activeJobs.forEach((info, jobId) => {
    const elapsed = Math.floor((new Date() - new Date(info.startedAt)) / 1000);
    const logFile = path.join(DOWNLOADS_DIR, jobId, 'convert.log');
    let lastLog = '';
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(l => l.trim());
      lastLog = lines.slice(-3).join('\n');
    }
    jobs.push({ jobId, url: info.url, status: info.status, batchId: info.batchId, startedAt: info.startedAt, elapsed, lastLog });
  });
  res.json(jobs);
});

// ---------- DELETE ----------
app.delete('/api/delete/:jobId', (req, res) => {
  const { jobId } = req.params;
  const dir = path.join(DOWNLOADS_DIR, jobId);

  // Check if this job is currently converting - kill it
  if (activeJobs.has(jobId)) {
    const info = activeJobs.get(jobId);
    if (info.proc) { try { info.proc.kill('SIGKILL'); } catch(e) {} }
    activeJobs.delete(jobId);
  }

  if (!fs.existsSync(dir)) return res.status(404).json({ error: 'Job not found' });

  try {
    // Also clean up batch results if this was part of a batch
    const resultsFiles = fs.readdirSync(DOWNLOADS_DIR).filter(f => f.endsWith('-results.json'));
    for (const rf of resultsFiles) {
      try {
        const batchData = JSON.parse(fs.readFileSync(path.join(DOWNLOADS_DIR, rf), 'utf8'));
        if (batchData.results) {
          // Remove from batch results too
          batchData.results = batchData.results.filter(r => r.jobId !== jobId);
          batchData.processed = batchData.processed > 0 ? batchData.processed - 1 : 0;
          fs.writeFileSync(path.join(DOWNLOADS_DIR, rf), JSON.stringify(batchData, null, 2));
        }
      } catch(e) { /* skip */ }
    }

    fs.rmSync(dir, { recursive: true, force: true });
    res.json({ success: true, message: 'Job deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete: ' + err.message });
  }
});

// ---------- BATCH STATUS ----------
app.get('/api/batch-status/:batchId', (req, res) => {
  const file = path.join(DOWNLOADS_DIR, `${req.params.batchId}-results.json`);
  if (!fs.existsSync(file)) return res.json({ batchId: req.params.batchId, status: 'unknown' });
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    let results = [], total = 0;
    if (Array.isArray(data)) { results = data; total = data.length; }
    else if (data.results) { results = data.results; total = data.total || results.length; }
    const completed = results.filter(r => r.status === 'completed').length;
    const errors = results.filter(r => r.status === 'error').length;
    res.json({ batchId: data.batchId, status: data.status, total, processed: data.processed || results.length,
      active: data.active || 0, completed, errors, results });
  } catch (err) { res.json({ batchId: req.params.batchId, status: 'in_progress', total: 0, completed: 0, errors: 0, results: [] }); }
});

// ---------- LOGS ----------
app.get('/api/logs/:jobId', (req, res) => {
  const logFile = path.join(DOWNLOADS_DIR, req.params.jobId, 'convert.log');
  if (!fs.existsSync(logFile)) return res.json({ logs: '', status: 'waiting' });
  const tailLines = parseInt(req.query.tail || '50', 10);
  const content = fs.readFileSync(logFile, 'utf8');
  const lines = content.split('\n').filter(l => l.trim());
  const tailed = lines.slice(-tailLines).join('\n');
  const statusFile = path.join(DOWNLOADS_DIR, req.params.jobId, 'status.json');
  const isComplete = fs.existsSync(statusFile);
  res.json({ logs: tailed, status: isComplete ? 'completed' : 'running', totalLines: lines.length });
});

// ---------- SINGLE STATUS ----------
app.get('/api/status/:jobId', (req, res) => {
  const statusFile = path.join(DOWNLOADS_DIR, req.params.jobId, 'status.json');
  if (!fs.existsSync(statusFile)) return res.json({ status: 'converting', jobId: req.params.jobId });
  res.json({ ...JSON.parse(fs.readFileSync(statusFile, 'utf8')), jobId: req.params.jobId });
});

// ---------- HISTORY ----------
app.get('/api/history', (req, res) => {
  try {
    const jobs = fs.readdirSync(DOWNLOADS_DIR)
      .filter(f => fs.existsSync(path.join(DOWNLOADS_DIR, f, 'status.json')) && !f.endsWith('-results.json'))
      .map(f => ({ jobId: f, ...JSON.parse(fs.readFileSync(path.join(DOWNLOADS_DIR, f, 'status.json'), 'utf8')) }))
      .filter(j => j.status === 'completed')
      .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
      .slice(0, 50);
    res.json(jobs);
  } catch (err) { res.json([]); }
});

// ---------- DOWNLOAD ALL AS ZIP ----------
app.get('/api/download-all', (req, res) => {
  try {
    const jobs = fs.readdirSync(DOWNLOADS_DIR)
      .filter(f => fs.existsSync(path.join(DOWNLOADS_DIR, f, 'status.json')) && !f.endsWith('-results.json'))
      .map(f => ({ jobId: f, ...JSON.parse(fs.readFileSync(path.join(DOWNLOADS_DIR, f, 'status.json'), 'utf8')) }))
      .filter(j => j.status === 'completed');
    if (!jobs.length) return res.status(404).json({ error: 'Aucun fichier MP3 à télécharger' });

    const zipName = `youtube-mp3-${new Date().toISOString().slice(0,10)}.zip`;
    const zipPath = path.join(DOWNLOADS_DIR, zipName);

    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    output.on('close', () => {
      res.download(zipPath, zipName, (err) => {
        if (err) return res.status(500).json({ error: err.message });
        setTimeout(() => fs.unlink(zipPath, () => {}), 10000);
      });
    });
    output.on('error', (err) => res.status(500).json({ error: err.message }));
    archive.pipe(output);

    jobs.forEach((job) => {
      const src = path.join(DOWNLOADS_DIR, job.jobId, job.filename);
      if (fs.existsSync(src)) archive.file(src, { name: job.filename });
    });

    archive.finalize();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎵 YouTube to MP3 Converter running on http://0.0.0.0:${PORT}`);
  console.log(`⚡ Max concurrency: ${MAX_CONCURRENCY}`);
  console.log(`📁 Downloads: ${DOWNLOADS_DIR}`);
});